/**
 * Probe: the Windows-Explorer-style file-list selection model.
 *
 * Bundles the pure `src/client/selection.ts` (the module the panel imports)
 * and pins plain click, Ctrl/Cmd toggle, Shift range extension, Shift+Ctrl
 * additive range, the no-anchor fallback, and stale-row pruning — none of
 * which needs React or a DOM.
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { build as esbuild } from 'esbuild'
import { createProbe } from './harness.mjs'

/** @returns {Promise<number>} this probe's failure count. */
export async function run() {
  const report = createProbe('selection')
  const dir = await mkdtemp(join(tmpdir(), 'dsh-probe-selection-'))
  try {
    const entry = fileURLToPath(new URL('../../src/client/selection.ts', import.meta.url))
    const outfile = join(dir, 'selection.mjs')
    await esbuild({ entryPoints: [entry], bundle: true, format: 'esm', platform: 'node', outfile, logLevel: 'warning' })
    const { selectionAfterClick, pruneSelection } = await import(pathToFileURL(outfile).href)

    const entries = ['a.txt', 'b.txt', 'c.txt', 'd.txt'].map(path => ({ path }))
    const click = overrides => selectionAfterClick({
      entries, current: [], anchor: null, path: 'b.txt', additive: false, range: false, ...overrides,
    })

    const plain = click({})
    report.check(
      'a plain click selects only that row and anchors it',
      plain.paths.length === 1 && plain.paths[0] === 'b.txt' && plain.anchor === 'b.txt',
      JSON.stringify(plain),
    )

    const toggledOff = click({ current: ['a.txt', 'b.txt'], path: 'b.txt' })
    report.check(
      'a plain click on an already-selected row removes it from the selection',
      toggledOff.paths.join(',') === 'a.txt' && toggledOff.anchor === 'b.txt',
      JSON.stringify(toggledOff),
    )

    const cleared = click({ current: ['b.txt'], path: 'b.txt' })
    report.check(
      'toggling the only selected row off leaves no selection',
      cleared.paths.length === 0 && cleared.anchor === 'b.txt',
      JSON.stringify(cleared),
    )

    const added = click({ current: ['a.txt'], additive: true, path: 'c.txt' })
    report.check(
      'Ctrl/Cmd-click adds one row without dropping the others',
      added.paths.join(',') === 'a.txt,c.txt' && added.anchor === 'c.txt',
      JSON.stringify(added),
    )

    const removed = click({ current: ['a.txt', 'c.txt'], additive: true, path: 'a.txt' })
    report.check(
      'Ctrl/Cmd-click on a selected row removes it',
      removed.paths.join(',') === 'c.txt' && removed.anchor === 'a.txt',
      JSON.stringify(removed),
    )

    const forward = click({ anchor: 'b.txt', range: true, path: 'd.txt' })
    report.check(
      'Shift-click selects the forward range from the anchor',
      forward.paths.join(',') === 'b.txt,c.txt,d.txt' && forward.anchor === 'b.txt',
      JSON.stringify(forward),
    )

    const backward = click({ anchor: 'c.txt', range: true, path: 'a.txt' })
    report.check(
      'Shift-click selects the backward range from the anchor',
      backward.paths.join(',') === 'a.txt,b.txt,c.txt' && backward.anchor === 'c.txt',
      JSON.stringify(backward),
    )

    const additiveRange = click({ current: ['d.txt'], anchor: 'a.txt', range: true, additive: true, path: 'c.txt' })
    report.check(
      'Shift+Ctrl/Cmd-click adds the range to the existing selection',
      additiveRange.paths.join(',') === 'd.txt,a.txt,b.txt,c.txt' && additiveRange.anchor === 'a.txt',
      JSON.stringify(additiveRange),
    )

    const noAnchor = click({ range: true, path: 'c.txt' })
    report.check(
      'Shift-click without an anchor falls back to a plain click',
      noAnchor.paths.join(',') === 'c.txt' && noAnchor.anchor === 'c.txt',
      JSON.stringify(noAnchor),
    )

    const pruned = pruneSelection(['a.txt', 'b.txt', 'z.txt'], 'z.txt', entries.slice(0, 2))
    report.check(
      'pruning drops rows and an anchor that vanished from the section',
      pruned.paths.join(',') === 'a.txt,b.txt' && pruned.anchor === null,
      JSON.stringify(pruned),
    )
    const keptAnchor = pruneSelection(['a.txt', 'b.txt'], 'a.txt', entries.slice(0, 2))
    report.check(
      'pruning keeps a surviving anchor',
      keptAnchor.paths.join(',') === 'a.txt,b.txt' && keptAnchor.anchor === 'a.txt',
      JSON.stringify(keptAnchor),
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
  return report.finish()
}
