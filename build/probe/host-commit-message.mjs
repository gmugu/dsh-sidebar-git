/**
 * Probe: the host half's `/git-panel/api/git.commit-message` route.
 *
 * Mounts the built host entry with a fake Cordis context and a fake LLM
 * service, then drives the registered route against a scratch repository. It
 * pins the model-visible contract the panel relies on: the staged-only
 * snapshot, the session route / deployment-default fallback, the least
 * reasoning effort selected through `prepareCall`, the multi-line commit-message
 * cleanup, and the `ai-unavailable` / `bad-request` / `ai-error` envelopes.
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { execFileSync } from 'node:child_process'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { createProbe } from './harness.mjs'

const { apply } = await import(new URL('../../lib/index.js', import.meta.url))

const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' })

/** One fake LLM runtime that records the prepared and streamed request. */
function fakeLlm(observed, { text = 'feat: add generated commit drafts', fail } = {}) {
  return {
    async prepareCall(config, signal, configure) {
      observed.prepare = { config, signal }
      const model = { reasoning: { efforts: [{ id: 'low' }, { id: 'high' }] } }
      const callConfig = configure === undefined ? { ...config } : { ...config, ...configure({}, model) }
      observed.callConfig = callConfig
      return {
        config: callConfig,
        stream(options) {
          observed.stream = options
          return (async function* () {
            yield { type: 'block-start', index: 0, blockType: 'text' }
            if (fail !== undefined) {
              yield { type: 'finish', reason: { kind: 'error', failure: fail } }
              return
            }
            yield { type: 'text-delta', index: 0, text }
            yield { type: 'finish', reason: { kind: 'stop' } }
          })()
        },
      }
    },
  }
}

/** Mount the host entry with the given optional services; return the route. */
function mount({ session, llm, defaultSelection }) {
  let route
  apply({
    sessions: { get: id => (id === 'probe' ? session : undefined) },
    webServer: { register: (value) => { route = value; return () => {} } },
    effect: (fn) => fn(),
    inject(names, callback) {
      const name = names[0]
      if (name === 'llm' && llm !== undefined) callback({ llm, effect: fn => fn() })
      if (name === 'agentDefaultModel' && defaultSelection !== undefined) {
        callback({
          agentDefaultModel: { currentSelection: () => defaultSelection },
          effect: fn => fn(),
        })
      }
      return {}
    },
  })
  return route
}

/** POST one JSON payload to the captured route and parse its envelope. */
async function call(route, path, payload) {
  const body = JSON.stringify(payload)
  const req = {
    method: 'POST',
    url: `/git-panel/api/${path}`,
    async *[Symbol.asyncIterator]() { yield Buffer.from(body, 'utf8') },
  }
  const res = { status: 0, body: '' }
  res.writeHead = (status) => { res.status = status }
  res.end = (value) => { res.body = value }
  await route.handler(req, res)
  return { status: res.status, json: JSON.parse(res.body) }
}

/** @returns {Promise<number>} this probe's failure count. */
export async function run() {
  const report = createProbe('host-commit-message')
  const root = await mkdtemp(join(tmpdir(), 'dsh-probe-commit-message-'))
  try {
    git(root, 'init', '-q', '.')
    await writeFile(join(root, 'tracked.txt'), 'v1\n')
    await writeFile(join(root, 'unstaged.txt'), 'base\n')
    git(root, 'add', 'tracked.txt', 'unstaged.txt')
    git(root, '-c', 'user.name=probe', '-c', 'user.email=probe@local', 'commit', '-qm', 'chore: bootstrap')
    await writeFile(join(root, 'tracked.txt'), 'v2\n')
    await writeFile(join(root, 'added.txt'), 'new staged file\n')
    await writeFile(join(root, 'unstaged.txt'), 'not staged\n')
    git(root, 'add', 'tracked.txt', 'added.txt')

    const session = {
      id: 'probe',
      header: { cwd: root },
      requestHeader: () => ({
        config: { provider: 'session-provider', model: 'session-model', reasoningEffort: 'max' },
      }),
    }
    const observed = {}
    const route = mount({ session, llm: fakeLlm(observed) })
    report.check('apply() registers the route table', route !== undefined)
    report.check(
      'route leaves admission to the WebServer (default auth: required)',
      route.auth === undefined || route.auth === 'required',
      `auth=${JSON.stringify(route.auth)}`,
    )

    const answer = await call(route, 'git.commit-message', { sessionId: 'probe', locale: 'zh' })
    report.check('answers 200 ok', answer.status === 200 && answer.json.ok === true)
    report.check(
      'the response carries the cleaned commit message',
      answer.json.value?.message === 'feat: add generated commit drafts',
      JSON.stringify(answer.json.value),
    )
    report.check(
      'the session request route is used when one exists',
      observed.callConfig?.provider === 'session-provider' && observed.callConfig?.model === 'session-model',
      `${observed.callConfig?.provider}/${observed.callConfig?.model}`,
    )
    report.check(
      'prepareCall selects the least supported reasoning effort',
      observed.callConfig?.reasoningEffort === 'low',
      String(observed.callConfig?.reasoningEffort),
    )
    report.check(
      'the request stays an auxiliary bounded call',
      observed.callConfig?.maxTokens === 4096 && observed.stream?.sessionId === 'probe',
      `maxTokens=${String(observed.callConfig?.maxTokens)} sessionId=${String(observed.stream?.sessionId)}`,
    )
    const system = observed.stream?.system ?? ''
    const input = observed.stream?.messages?.[0]?.content?.[0]?.text ?? ''
    report.check('the UI language is the fallback prompt language', system.includes('Chinese'), system.split('\n')[2])
    report.check(
      'the prompt allows an optional subject + body message',
      system.includes('one blank line') && system.includes('short body'),
    )
    report.check(
      'the prompt carries the staged files, diff, and recent subjects',
      input.includes('- M tracked.txt') && input.includes('- A added.txt')
        && input.includes('+v2') && input.includes('chore: bootstrap'),
      input.slice(0, 220),
    )
    report.check('the prompt omits unstaged paths', !input.includes('unstaged.txt'))

    // A response with a fence, label, wrapping quotes, and body still lands as
    // a clean plain-text commit message: outer wrappers go, the body stays.
    const fencedObserved = {}
    const fencedRoute = mount({
      session,
      llm: fakeLlm(fencedObserved, {
        text: '```text\nCommit message: "feat(core): add generated commit drafts."\nDescribe the staged work.\n\n- Keep this bullet.\n```',
      }),
    })
    const fenced = await call(fencedRoute, 'git.commit-message', { sessionId: 'probe', locale: 'zh' })
    report.check(
      'outer fences, labels, and quotes are stripped; the body is kept',
      fenced.status === 200
        && fenced.json.value?.message === 'feat(core): add generated commit drafts\n\nDescribe the staged work.\n\n- Keep this bullet.',
      JSON.stringify(fenced.json.value),
    )

    const labelObserved = {}
    const labelRoute = mount({
      session,
      llm: fakeLlm(labelObserved, { text: 'Commit message:\nfix(core): keep the body\n\nExplain the fix.' }),
    })
    const labeled = await call(labelRoute, 'git.commit-message', { sessionId: 'probe', locale: 'zh' })
    report.check(
      'a label-only preamble is dropped without eating the subject',
      labeled.status === 200
        && labeled.json.value?.message === 'fix(core): keep the body\n\nExplain the fix.',
      JSON.stringify(labeled.json.value),
    )

    // Without a recorded request, the deployment default supplies the route.
    const defaultObserved = {}
    const defaultSession = { id: 'probe', header: { cwd: root }, requestHeader: () => undefined }
    const defaultRoute = mount({
      session: defaultSession,
      llm: fakeLlm(defaultObserved),
      defaultSelection: { provider: 'default-provider', model: 'default-model' },
    })
    const viaDefault = await call(defaultRoute, 'git.commit-message', { sessionId: 'probe', locale: 'en' })
    report.check(
      'the deployment default model is the fallback route',
      viaDefault.status === 200 && defaultObserved.callConfig?.provider === 'default-provider'
        && defaultObserved.callConfig?.model === 'default-model',
      `${defaultObserved.callConfig?.provider}/${defaultObserved.callConfig?.model}`,
    )
    report.check(
      'an English interface falls back to English when history has no language',
      defaultObserved.stream?.system?.includes('English') === true,
    )

    // A missing LLM service is a distinct, actionable failure for the client.
    const routeWithoutLlm = mount({ session, defaultSelection: { provider: 'p', model: 'm' } })
    const unavailable = await call(routeWithoutLlm, 'git.commit-message', { sessionId: 'probe' })
    report.check(
      'a deployment without an LLM service reports ai-unavailable',
      unavailable.status === 503 && unavailable.json.error?.code === 'ai-unavailable',
      `${unavailable.status} ${JSON.stringify(unavailable.json.error)}`,
    )

    // Provider failure messages surface as an ai-error envelope.
    const failingObserved = {}
    const failingRoute = mount({
      session,
      llm: fakeLlm(failingObserved, { fail: { code: 'RATE_LIMIT', message: 'rate limited' } }),
    })
    const failed = await call(failingRoute, 'git.commit-message', { sessionId: 'probe' })
    report.check(
      'a model failure is wrapped as ai-error with the provider message',
      failed.status === 502 && failed.json.error?.code === 'ai-error'
        && failed.json.error?.message === 'rate limited',
      `${failed.status} ${JSON.stringify(failed.json.error)}`,
    )

    // Committing leaves nothing staged, which the route refuses before calling
    // any model.
    git(root, '-c', 'user.name=probe', '-c', 'user.email=probe@local', 'commit', '-qm', 'feat: staged work')
    const emptyObserved = {}
    const emptyRoute = mount({ session, llm: fakeLlm(emptyObserved) })
    const empty = await call(emptyRoute, 'git.commit-message', { sessionId: 'probe' })
    report.check(
      'no staged changes is rejected before the model is called',
      empty.status === 400 && empty.json.error?.code === 'bad-request'
        && Object.keys(emptyObserved).length === 0,
      `${empty.status} ${JSON.stringify(empty.json.error)}`,
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
  return report.finish()
}
