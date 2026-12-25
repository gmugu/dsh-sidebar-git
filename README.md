# dsh-sidebar-git

[English](README.md) · [简体中文](README.zh.md)

Standalone Git panel tab for the DSH native right sidebar — extracted from
[dsh-better-sidebar](https://github.com/omdsh-dev/DSH-better-sidebar)'s
changes-tab Git lens (MIT, upstream sources included under `src/` with
provenance notes; only the route prefix, glue, and locale subset are new).

## Install

Requires DSH `>=0.2.2-rc.5 <0.4.0-0` (declared as `engines.dsh`) and
Node ≥ 20.

- **DSH Web UI**: Plugins page → install a bundle, target
  `https://github.com/gmugu/dsh-sidebar-git`.
- **DeepSeek Desktop**: the same bundle installs through the app's Plugins
  page into its `desktop` profile; the panel and its host routes then run in
  the app's local dsh process.
- **`plugin_manager` tool**: `install_bundle` with the same target.

With HMR enabled the new bundle composes immediately; otherwise it loads on
the next composition. Replacing an already-installed copy requires a dsh
restart before the new client-module generation is served.

## What it provides

- One native right-sidebar page tab (kind `git`, extension band) with a guide
  capsule (its `order` is 15, between the workspace-files and new-terminal
  capsules — a tie there would fall back to plugin activation order and let the
  capsule drift between rows), reachable from the panel's "+" add control.
- A global open/focus command appears in **Settings → Shortcuts**:
  `Ctrl+Alt+D` on Windows and Linux (Desktop and Web), `Cmd+Shift+D` on macOS
  Desktop (where `Cmd+Option+D` belongs to the Dock), and `Cmd+Option+D` on
  macOS Web. Linux Web leaves it unbound because of the browser's default
  allowlist. These profiles follow the **browser's device**, not the operating
  system hosting the DSH server: a Linux-hosted Web UI opened from a
  Windows/macOS browser still gets the Windows/macOS default. If a future DSH
  command claims the same default, the command is
  still registered without a default key so the panel never fails to mount.
- The Git lens feature set: staged/unstaged file lists with a bulk action per
  section (stage all / unstage all, plus **discard all** on the unstaged side,
  which the confirm modal itemises as tracked resets and untracked deletions),
  three inline row actions — discard (a tracked path resets to the index, an
  untracked one is deleted, both behind the confirm modal), stage (`+`) and
  unstage (`−`) — a multi-line commit box with an AI sparkle, push, branch switch,
  worktree + child-repo selectors, and VSCode-like history (lazy paging, ref
  decorations; the commit-history rows keep a right-click menu for
  view/diff/copy/revert/cherry-pick).
- Staged and unstaged rows support VS Code-style selection: a plain click
  selects one row (clicking an already-selected row toggles it off),
  Ctrl/Cmd-click toggles rows, and Shift-click selects the contiguous range
  from the last anchor (Shift+Ctrl/Cmd adds that range). Only one section can
  hold a selection at a time; while multiple rows are selected, clicking the
  stage, unstage, or discard button on any selected row applies that action to
  every selected row. Existing whole-section actions stay available.
- **AI commit-message drafts**: the sparkle button inside the multi-line commit
  message field asks the session's current model — falling back to the deployment
  default — for a commit message: a one-line subject plus an optional short
  body. The auxiliary call sees the staged file list, the last eight commit
  subjects and up to 16,000 characters of the staged diff, selects the route's
  least supported reasoning effort, and the reply is cleaned into plain text
  (subject, blank line, optional body) in the draft before you edit or commit
  it. The composer stays one row; the icon-only AI button sits inside the field
  at every width. Only staged changes are described and the model call
  never enters the conversation log. Without an LLM adapter or a selected
  model, the action reports `ai-unavailable` and the rest of the panel keeps
  working.
- The shared bottom diff pane: half the panel until it is dragged (the store
  keeps `paneHeight: null` until a real resize), staged-side fallback, untracked
  full-addition fallback, hunk-fold expansion, and a one-line notice when a
  document cannot be shown whole (a read capped at 2 MiB, or a binary file).
  Text comparisons open in **side-by-side** mode (old line on the left, new line
  on the right, with rewrite highlights paired by content); the header's split
  button switches back to the unified list, and the choice is kept in the
  session store.
  A commit patch opens fully folded (its headers still carry each file's path,
  badge and ±counts); a worktree preview — always the single change that was
  clicked — opens.
- **Local by default; network only on your action**: status, diffs, history and
  discard run `git` locally and read files. Push sends the current branch to its
  upstream only when you press Push, and the AI sparkle sends the staged excerpt
  above to the model provider configured in DSH. The panel never fetches or
  pulls, and it has no remote UI.
- Host routes under **`/git-panel/api/`** (own prefix; coexists with
  dsh-better-sidebar's `/sidebar/api`): `git.status/diff/stage/unstage/commit/
  commit-message/push/branch/checkout/log/commit-diff/show/worktrees/discard/
  revert/cherry-pick`
  + `fs.read` (untracked fallback; text and binary reads both report the real
  `size` and a `truncated` flag). Every command runs with `-C` on the
  session's working directory; optional worktree/repo targets are validated
  against the authoritative registry. The WebServer admits requests before
  the handler runs: registered routes require authentication by default, so
  the connection service's Host/Origin fence and browser credential check
  apply (including non-loopback bind addresses and configured `trustedHosts`).

## Layout

The repository root **is** the package root — these entries sit directly beside
each other:

- `src/host/` — `git.ts` / `wire.ts` / `session-path.ts`
  (verbatim upstream, type-stripped at build) + `index.js` (new glue).
- `src/client/` — `GitPanel.tsx` (upstream GitLens, store dependency replaced
  by an always-armed workspace fence), `GitDiffPane.tsx` (upstream DiffPane,
  git branch only), `diff/` stack (verbatim), locales subset
  (zh/en/ja/es/fr/de/ru/pt), `index.tsx` (new: native tab registration).
- `build/build.js` — esbuild: type-strips the host modules, bundles the TSX
  client into the DSH `window.__ModuleLoader__` wrapper (react/primitives
  external), compiles `*.module.css` into style-injection + className map.

## Iterate

```
node build/build.js                                # rebuild lib/ (runs the export audit)
node build/dry-run.mjs                             # exported face + registrations + guard-facade + route/locale parity
node build/probe/run.mjs                           # host discard/fs.read/commit-message routes + diff-document model
```

Deployment is **in place**: this repository lives directly at
`<dsh home>/profiles/<profile>/local/dsh-sidebar-git`, resolved by the profile
through a `link:` dependency plus a `node_modules` junction — a successful
build is already deployed. A **client** change needs a page refresh and a
**host** change (`src/host/`) needs a dsh restart. (Historical note: the
source used to live on another drive and was synced as a staging copy by
`build/stage.ps1`; that script was removed when the repository moved into the
profile.)

## Panel state lives in the registration's store

The dock renders **only the active tab's body** (`renderTab(pane.activeTabId)`
in the served front end), so selecting another tab unmounts this panel and
every `useState` inside it is discarded. The body therefore declares a store
(`store: createGitStore()` in its registration, `defineStore({ init, actions })`
from `@deepseek-ai/dsh-client-store`), which the framework mints **per
session** and hands to the component as `useStore`/`actions`. What survives a
tab switch: the checkout view (status, worktrees, branch names, history), the
worktree/repo selection, the commit-message draft, the previewed change and
the preview pane height. A remount renders that snapshot immediately and
refreshes in the background — no "加载中…" flash, no lost draft.

## Two traps this plugin already hit (do not regress)

1. **`ctx.inject(...)` does not exist on the client plugin context.** That
   context is a whitelisting proxy whose verb table is
   `effect | on | once | provide | timeout/interval/…`; every other property
   must be *declared* in the module's `inject` export. The wait form
   `ctx.inject(['sidebarRightTabs'], cb)` is rejected by the guard and kills
   the whole activation. The shipped pattern is: declare the service, then
   read it directly inside `ctx.effect(...)`.
2. **A component imported from a module that does not export it is
   `undefined`, and rendering it crashes React with "element type is
   invalid" (#130).** `IconDiffOutline16` does not exist in
   `@deepseek-ai/dsh-client-ui-primitives` (the branch glyph there is
   `IconBranchOutline16`); the mistake only surfaced in the browser console.
   `build/build.js` now audits every property the bundle reads off the
   primitives package against that package's own `export { … }` list (and
   `defineStore`'s presence in the served store bundle) and fails the build on
   a missing name.

## Extraction deltas vs upstream (dsh-better-sidebar 0.19.0)

- No sidebar store/preferences: the workspace fence is treated as always
  armed.
- No session lens, no diff tab expansion, no markdown/html/pdf preview
  machinery (git diff views only).
- Session cwd resolution: session header → client summary cwd → process cwd
  (the session-persistence fallback is not carried over).
- **The file rows have no right-click menu** (upstream's offered open-editor,
  copy-path, stage and discard there): the actions a row needs are its three
  inline buttons, and opening a file was dropped with the menu — the native
  sidebar's file tab covers browsing. The commit-history rows keep theirs.
- Fixed beyond upstream: the untracked preview (upstream's pane gates the
  document on non-empty diff text and renders nothing for a new file) and the
  untracked discard (upstream's `discard` runs `git checkout --` only, which
  cannot touch a path the index does not know).
- Route prefix `/git-panel/api`; locale reduced to the keys this panel
  uses, shipped in zh, en, ja, es, fr, de, ru and pt.

## License

MIT — see [LICENSE](LICENSE). Portions are derived from
[dsh-better-sidebar](https://github.com/omdsh-dev/DSH-better-sidebar) (MIT); its
notice is reproduced at the end of the same file.
