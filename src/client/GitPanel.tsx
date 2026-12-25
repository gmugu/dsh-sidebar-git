/**
 * The Git panel — the Git lens of dsh-better-sidebar's changes tab
 * (upstream MIT), extracted standalone: repository truth — status list
 * (staged vs unstaged), stage/unstage, commit with a message box, branch
 * switch, and a VSCode-like history with branch decorations, author and
 * relative time. Clicking a changed file or a history row previews it in
 * the shared bottom pane (see {@link GitDiffPane}); rows carry right-click
 * context menus with advanced operations (open file, discard, revert,
 * cherry-pick, copy paths/hashes). Refresh is manual + on mount; while
 * visible it polls lightweight porcelain state so model-authored file
 * changes appear without a manual refresh.
 *
 * Extraction deltas vs upstream: the sidebar-store dependency is gone (the
 * workspace fence is treated as always armed — the "open" menu item shows
 * only for paths inside the session workspace), and the caller supplies the
 * session scope.
 */
import { useCallback, useEffect, useRef, useState, type MouseEvent, type ReactNode } from 'react'
import {
  Button, IconCopyOutlineRegular, IconPlusOutlineMedium,
  IconRefreshOutlineRegular, IconSparkleRegular, Menu, Modal, writeClipboard,
} from '@deepseek-ai/dsh-client-ui-primitives'
import type { GitLogEntry, GitStatusEntry, SessionScope } from './api.ts'
import { api, SidebarApiError } from './api.ts'
import { usePolling } from './use-polling.ts'
import { baseName } from './paths.ts'
import { currentLocale, relativeTime, t } from './locales.ts'
import { pruneSelection, selectionAfterClick } from './selection.ts'
import type { GitStoreActions, GitStoreState, GitUseStore } from './store.ts'
import type { SidebarDiffRef } from './types.ts'
import css from './changes.module.css'

/** The XY status letters a row badge shows (X = index, Y = worktree). */
function badgeOf(entry: GitStatusEntry): string {
  const index = entry.xy[0]
  if (index !== undefined && index !== ' ' && index !== '?') return index
  const worktree = entry.xy[1]
  if (worktree !== undefined && worktree !== ' ' && worktree !== '?') return worktree
  return '?'
}

/** Whether the entry carries STAGED (index) changes — the X letter is set. */
function isStagedEntry(entry: GitStatusEntry): boolean {
  const index = entry.xy[0]
  return index !== undefined && index !== ' ' && index !== '?'
}

/** Whether the entry carries UNSTAGED (worktree) changes — the Y letter is set
 *  (untracked `??` counts as unstaged: it is a worktree-only change). A file
 *  with both letters set ('MM') lands in BOTH sections. */
function isUnstagedEntry(entry: GitStatusEntry): boolean {
  if (entry.xy === '??') return true
  const worktree = entry.xy[1]
  return worktree !== undefined && worktree !== ' ' && worktree !== '?'
}

/** Whether the entry is untracked (`??`): git diff never includes it. */
function isUntracked(entry: GitStatusEntry): boolean {
  return badgeOf(entry) === '?'
}

/** The ref names of one log row's decorations (`HEAD -> main` → `main`), deduped. */
function refNames(refs: string): string[] {
  return [...new Set(
    refs
      .split(',')
      .map(ref => ref.trim())
      .filter(ref => ref !== '')
      .map(ref => (ref.includes(' -> ') ? ref.slice(ref.indexOf(' -> ') + 4) : ref))
      .map(ref => (ref.startsWith('tag: ') ? ref.slice(5) : ref)),
  )]
}

/**
 * The discard glyph: an arrow curving back to the left (the row-level "undo
 * this change"). The primitives package ships no undo/rollback icon, and an
 * import it does not export is `undefined` — rendering that crashes React, so
 * the panel draws this one inline in the inherited text color. The other inline
 * action of a row is its stage/unstage glyph.
 *
 * Its 16-unit box and ~1.4-unit stroke weight match the plus/minus glyphs (a
 * filled 1.3-unit-thick bar), so the three row actions read as one set.
 */
function DiscardGlyph({ size = 16 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.4}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      <path d="M5.6 3.2 2.2 6.6l3.4 3.4" />
      <path d="M2.2 6.6h6.6a4.2 4.2 0 0 1 0 8.4H6.6" />
    </svg>
  )
}

/**
 * The unstage glyph: the plus's horizontal bar on its own, as the exact
 * filled equivalent of `IconPlusOutlineMedium`'s bar (path `M2 8H14` stroked
 * 1.3 units with butt caps → a filled 12-unit-wide bar, 1.3 units thick,
 * x 2→14 at y 7.35→8.65). Drawing it as the same filled shape at the same
 * 16-unit size is what keeps a staged row's minus aligned with an unstaged
 * row's plus — a stroked line of its own length and weight reads as a
 * smaller, different mark. Inline because primitives ships no minus.
 */
function MinusGlyph({ size = 16 }: { size?: number }) {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden="true"
    >
      <path d="M2 7.35H14V8.65H2Z" fill="currentColor" />
    </svg>
  )
}

/** One thrown value as display text (every error banner/row here normalizes
 *  through this so non-Error rejections never render as '[object Object]'). */
function errorMessage(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason)
}

/** The pending destructive action (discard / revert / cherry-pick), gated by a confirm modal. */
interface ConfirmState {
  title: string
  description: string
  confirmLabel: string
  onConfirm: () => Promise<unknown>
}

/** History batch size: the log loads lazily in pages so a long history never
 *  floods the panel at once (the end of the log is reached by paging). */
const LOG_BATCH = 20
/** Stable empty fallbacks for a store instance created before file selection. */
const NO_FILE_SELECTION: GitStoreState['fileSelection'] = { staged: [], unstaged: [] }
const NO_SELECTION_ANCHOR: GitStoreState['selectionAnchor'] = { staged: null, unstaged: null }

/** Every Nth silent poll re-lists worktrees (and re-runs auto-selection): the
 *  2s tick only needs the selected checkout's STATUS, and re-listing spawned
 *  a second git process per tick for a list that almost never changes — a
 *  linked checkout the agent creates mid-session is picked up within ~30s
 *  instead of 2s. */
const WORKTREE_RECHECK_TICKS = 15

export interface GitPanelProps {
  scope: SessionScope
  /** Preview one change in the shared bottom pane (worktree or commit ref). */
  onPreview: (ref: SidebarDiffRef) => void
  /** The ref currently previewed (row highlight); null when the pane is closed. */
  selectedRef: SidebarDiffRef | null
  /** Poll only while the tab is actually visible. */
  visible: boolean
  /** The registration's store selector hook (state that outlives the body). */
  useStore: GitUseStore
  /** The registration's bound store actions. */
  actions: GitStoreActions
}

export function GitPanel(props: GitPanelProps) {
  const { scope, onPreview, selectedRef, visible, useStore, actions } = props
  // The checkout-derived view lives in the registration's store, not in this
  // component: the dock unmounts a tab body when another tab is selected, so
  // component state would be discarded on every switch.
  const view = useStore((state: GitStoreState) => state.view)
  const commitMsg = useStore((state: GitStoreState) => state.commitMsg)
  const fileSelection = useStore((state: GitStoreState) => state.fileSelection) ?? NO_FILE_SELECTION
  const selectionAnchor = useStore((state: GitStoreState) => state.selectionAnchor) ?? NO_SELECTION_ANCHOR
  const { status, worktrees, selectedWorktree, repoRoot, branchNames, logEntries, logEnded, error } = view
  const [busy, setBusy] = useState(false)
  /** A model call is drafting the commit message (kept apart from the shared
   *  busy flag so the sparkle can render its own loading state). */
  const [generating, setGenerating] = useState(false)
  /** The panel's one error banner: commit, checkout, stage/unstage, discard and
   *  the history pager all report through it (there is no per-row error line). */
  const [actionError, setActionError] = useState<string | null>(null)
  /** The last successful push's porcelain summary (one line), shown where the
   *  error line lives; cleared by the next action. */
  const [pushedSummary, setPushedSummary] = useState<string | null>(null)
  const [logLoadingMore, setLogLoadingMore] = useState(false)

  /** The open history-row context menu. */
  const [historyMenu, setHistoryMenu] = useState<{ entry: GitLogEntry; x: number; y: number } | null>(null)
  /** The pending destructive action awaiting confirmation. */
  const [confirm, setConfirm] = useState<ConfirmState | null>(null)
  const refreshInFlight = useRef(false)
  /** Monotonic request id: a manual worktree switch invalidates any older poll
   *  before it can publish state from the previous checkout. */
  const refreshGeneration = useRef(0)
  const worktreeChosenByUser = useRef(false)
  /** selectedWorktree read inside refresh without re-creating the callback:
   *  avoids a spurious full refresh on every auto-select (the very state
   *  change refresh writes back via the store would recreate the callback and
   *  re-trigger the mount effect — an N→N+1 fetch loop). */
  const chosenPathRef = useRef<string | undefined>(undefined)
  useEffect(() => { chosenPathRef.current = selectedWorktree }, [selectedWorktree])
  /** Abort an in-flight AI draft when the tab body unmounts. */
  const generationAbort = useRef<AbortController | null>(null)
  useEffect(() => () => { generationAbort.current?.abort() }, [])
  /** The commit message textarea: grow with its lines (CSS caps the height,
   *  then it scrolls) so a generated subject + body stays readable. */
  const commitInputRef = useRef<HTMLTextAreaElement | null>(null)
  useEffect(() => {
    const fit = (): void => {
      const node = commitInputRef.current
      if (node === null) return
      node.style.height = 'auto'
      node.style.height = `${node.scrollHeight}px`
    }
    fit()
    window.addEventListener('resize', fit)
    return () => { window.removeEventListener('resize', fit) }
  }, [commitMsg])
  // Drop rows that disappeared (stage/unstage/discard/commit or an external
  // git change); rows that survived keep their selection and range anchor.
  useEffect(() => {
    const entries = status?.entries ?? []
    const staged = pruneSelection(fileSelection.staged, selectionAnchor.staged, entries.filter(isStagedEntry))
    const unstaged = pruneSelection(fileSelection.unstaged, selectionAnchor.unstaged, entries.filter(isUnstagedEntry))
    if (staged.paths.length !== fileSelection.staged.length || staged.anchor !== selectionAnchor.staged) {
      actions.setFileSelection('staged', staged.paths, staged.anchor)
    }
    if (unstaged.paths.length !== fileSelection.unstaged.length || unstaged.anchor !== selectionAnchor.unstaged) {
      actions.setFileSelection('unstaged', unstaged.paths, unstaged.anchor)
    }
  }, [status, fileSelection, selectionAnchor, actions])
  /** Silent polls since the last worktree re-list (see WORKTREE_RECHECK_TICKS). */
  const silentTickCount = useRef(0)

  const gitScope: SessionScope = repoRoot === undefined ? scope : { ...scope, repoRoot }

  /** Publish a complete checkout-derived view. Status, branch choices and
   *  history are one consistency unit: never mix rows from two worktrees. */
  const refreshTarget = useCallback(async (
    target: string | undefined,
    options: { generation: number },
  ): Promise<void> => {
    actions.publish({ error: null })
    try {
      const [statusResult, branchResult, logResult] = await Promise.all([
        api.gitStatus(gitScope, target),
        api.gitBranch(gitScope, target).catch(() => ({ current: '', names: [] as string[] })),
        api.gitLog(gitScope, LOG_BATCH, 0, target).catch(() => [] as GitLogEntry[]),
      ])
      if (options.generation !== refreshGeneration.current) return
      // One atomic publish: status, branch choices and history are one
      // consistency unit and must never mix two checkouts.
      actions.publish({
        status: statusResult,
        branchNames: branchResult.names,
        logEntries: logResult,
        logEnded: logResult.length < LOG_BATCH,
        error: null,
        ...(statusResult.root !== undefined && statusResult.root !== repoRoot ? { repoRoot: statusResult.root } : {}),
      })
    } catch (reason) {
      if (options.generation === refreshGeneration.current) {
        actions.publish({ error: errorMessage(reason) })
      }
    }
    // Granular scope fields: the scope object's identity churns, only its
    // sessionId / cwd fields gate the git target.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scope.sessionId, scope.cwd, repoRoot])

  const refresh = useCallback(async (silent = false): Promise<void> => {
    if (refreshInFlight.current) return
    refreshInFlight.current = true
    let generation = refreshGeneration.current
    try {
      // Fast path for the ordinary silent tick: the selected checkout's
      // STATUS is all that changes between worktree re-lists (see
      // WORKTREE_RECHECK_TICKS) — one git process instead of two.
      if (silent && chosenPathRef.current !== undefined && (silentTickCount.current += 1) % WORKTREE_RECHECK_TICKS !== 0) {
        const statusResult = await api.gitStatus(gitScope, chosenPathRef.current)
        if (generation === refreshGeneration.current) actions.publish({ status: statusResult })
        return
      }
      silentTickCount.current = 0
      const listed = await api.gitWorktrees(scope)
      if (generation !== refreshGeneration.current) return
      actions.publish({ worktrees: listed })
      const selectedStillExists = listed.some(entry => entry.path === chosenPathRef.current)
      let target = selectedStillExists ? chosenPathRef.current : listed.find(entry => entry.current)?.path
      // DSH and other coding agents commonly create one linked checkout while
      // the session remains rooted at the clean primary checkout. Select that
      // checkout automatically only when the choice is unambiguous.
      const current = listed.find(entry => entry.current)
      const dirtyLinked = listed.filter(entry => !entry.current && entry.changes > 0)
      if (!worktreeChosenByUser.current) {
        target = (current?.changes ?? 0) === 0 && dirtyLinked.length === 1
          ? dirtyLinked[0]!.path
          : current?.path
      }
      const targetChanged = target !== chosenPathRef.current
      if (targetChanged) {
        // Changing the automatically selected checkout invalidates any direct
        // target refresh that may still be resolving for the previous one.
        generation = refreshGeneration.current += 1
        chosenPathRef.current = target
        // Remove rows owned by the previous checkout immediately: keeping them
        // interactive while the target changes could apply a destructive action
        // to the new checkout with stale history from the old one. One publish
        // keeps the panel from ever rendering a mixed view.
        actions.publish({
          selectedWorktree: target,
          status: null,
          branchNames: [],
          logEntries: [],
          logEnded: false,
        })
        setLogLoadingMore(false)
      }
      // A poll may update status alone only while staying on the same checkout.
      // Any automatic selection change refreshes the complete derived view.
      if (silent && !targetChanged) {
        const statusResult = await api.gitStatus(gitScope, target)
        if (generation === refreshGeneration.current) actions.publish({ status: statusResult })
        return
      }
      await refreshTarget(target, { generation })
    } catch (reason) {
      if (generation === refreshGeneration.current) {
        actions.publish({ error: errorMessage(reason) })
      }
    } finally {
      refreshInFlight.current = false
    }
    // Granular scope fields: the scope object's identity churns, only its
    // sessionId / cwd fields gate the refresh target.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scope.sessionId, scope.cwd, refreshTarget])

  // The applied scope lives in the STORE, not in a component ref (a ref dies
  // with the unmount). A plain remount of the same session therefore keeps its
  // checkout selection; only a real scope change drops it. Clearing it on every
  // mount made the following refresh treat the target as changed, blank the
  // rows and refill them — the visible flicker on returning to this tab.
  const scopeKey = `${scope.sessionId}\u0000${scope.cwd ?? ''}`
  const storedScopeKey = useStore((state: GitStoreState) => state.scopeKey)
  useEffect(() => {
    if (storedScopeKey === scopeKey) return
    refreshGeneration.current += 1
    refreshInFlight.current = false
    worktreeChosenByUser.current = false
    chosenPathRef.current = undefined
    silentTickCount.current = 0
    actions.resetScope(scopeKey)
  }, [scopeKey, storedScopeKey])
  useEffect(() => { void refresh() }, [refresh])

  /** A user choice invalidates any older poll and atomically refreshes every
   *  checkout-derived surface before destructive history actions can run. */
  const chooseWorktree = (target: string): void => {
    worktreeChosenByUser.current = true
    chosenPathRef.current = target
    actions.publish({
      selectedWorktree: target,
      status: null,
      branchNames: [],
      logEntries: [],
      logEnded: false,
    })
    setLogLoadingMore(false)
    const generation = refreshGeneration.current += 1
    void refreshTarget(target, { generation })
  }
  /** Switching the selected child repository must invalidate every
   *  target-derived surface (status/history/log) before the asynchronous
   *  refresh resolves; otherwise stale rows remain actionable while their
   *  handlers already address the new repository. Mirrors chooseWorktree. */
  const chooseRepo = (target: string): void => {
    actions.publish({
      repoRoot: target,
      status: null,
      branchNames: [],
      logEntries: [],
      logEnded: false,
    })
    setLogLoadingMore(false)
    // Re-list worktrees for the selected child (a workspace container's
    // own worktree list is empty); keep the current linked-checkout choice
    // unless it does not belong to the new repository.
    const generation = refreshGeneration.current += 1
    void refreshTarget(chosenPathRef.current ?? '', { generation })
  }
  /** The silent poll tick (the status-only fast path between worktree
   *  re-lists, see refresh) — fixed 2s cadence while visible, no initial
   *  burst (mount and scope changes already refresh above). */
  const pollTick = useCallback((): Promise<void> => refresh(true), [refresh])
  usePolling(visible, pollTick, { intervalMs: 2_000 })

  /** Append the next history page (lazy: only when the user asks for more). */
  const loadMoreLog = async (): Promise<void> => {
    if (logLoadingMore || logEnded) return
    const generation = refreshGeneration.current
    const target = chosenPathRef.current
    setLogLoadingMore(true)
    try {
      const next = await api.gitLog(gitScope, LOG_BATCH, logEntries.length, target)
      // A worktree switch clears the old history and increments generation.
      // Never append a late page from that checkout into the new one.
      if (generation !== refreshGeneration.current || target !== chosenPathRef.current) return
      actions.publish({
        logEntries: [...logEntries, ...next],
        ...(next.length < LOG_BATCH ? { logEnded: true } : {}),
      })
    } catch (reason) {
      if (generation === refreshGeneration.current && target === chosenPathRef.current) {
        setActionError(`${t('historyLoadError')}: ${errorMessage(reason)}`)
      }
    } finally {
      if (generation === refreshGeneration.current && target === chosenPathRef.current) setLogLoadingMore(false)
    }
  }

  /** The preview ref for one changed file (one ref per path+side). */
  const worktreeRefOf = (entry: GitStatusEntry, staged: boolean): SidebarDiffRef => ({
    kind: 'worktree',
    path: entry.path,
    staged,
    untracked: isUntracked(entry),
    worktree: selectedWorktree,
    repoRoot,
  })

  /** The preview ref for one commit. */
  const commitRefOf = (entry: GitLogEntry): SidebarDiffRef => ({
    kind: 'commit',
    hash: entry.hash,
    hashFull: entry.hashFull,
    subject: entry.subject,
    worktree: selectedWorktree,
    repoRoot,
  })

  /** Whether a worktree row is the one currently previewed. */
  const isPreviewedWorktree = (entry: GitStatusEntry, staged: boolean): boolean => {
    if (selectedRef === null || selectedRef.kind !== 'worktree') return false
    return selectedRef.path === entry.path && selectedRef.staged === staged
      && (selectedRef.worktree ?? '') === (selectedWorktree ?? '')
  }

  const stageEntry = async (entry: GitStatusEntry, staged: boolean): Promise<void> => {
    setBusy(true)
    setActionError(null)
    try {
      if (staged) await api.gitUnstage(gitScope, entry.path, selectedWorktree)
      else await api.gitStage(gitScope, entry.path, selectedWorktree)
      await refresh()
    } catch (reason) {
      setActionError(errorMessage(reason))
    } finally {
      setBusy(false)
    }
  }

  const stageAll = async (staged: boolean): Promise<void> => {
    setBusy(true)
    setActionError(null)
    try {
      if (staged) await api.gitUnstage(gitScope, undefined, selectedWorktree)
      else await api.gitStage(gitScope, undefined, selectedWorktree)
      await refresh()
    } catch (reason) {
      setActionError(errorMessage(reason))
    } finally {
      setBusy(false)
    }
  }

  /** Discard one row's worktree change, behind the shared confirm modal (the
   *  one destructive action a single click reaches). A tracked path is reset
   *  from the index; an untracked one has no earlier version, so the modal
   *  says "delete" instead of "discard" before the host removes the file. */
  const discardEntry = (entry: GitStatusEntry): void => {
    const untracked = isUntracked(entry)
    runConfirmed({
      title: untracked ? t('discardUntrackedTitle') : t('discardTitle'),
      description: untracked
        ? t('discardUntrackedDesc', { path: entry.path })
        : t('discardDesc', { path: entry.path }),
      confirmLabel: untracked ? t('deleteFile') : t('discard'),
      onConfirm: () => api.gitDiscard(gitScope, entry.path, selectedWorktree),
    })
  }

  /** Discard every unstaged row — the section's bulk action. Sequential on
   *  purpose: each call takes git's index lock, and a parallel burst of
   *  `git checkout --` / `git clean` on one repository can collide on it. */
  const discardAll = (): void => {
    const tracked = unstagedEntries.filter(entry => !isUntracked(entry)).length
    const untracked = unstagedEntries.filter(entry => isUntracked(entry)).length
    runConfirmed({
      title: t('discardAllTitle'),
      description: t('discardAllDesc', { tracked, untracked }),
      confirmLabel: t('discardAll'),
      onConfirm: async () => {
        for (const entry of unstagedEntries) {
          await api.gitDiscard(gitScope, entry.path, selectedWorktree)
        }
      },
    })
  }

  const commit = async (): Promise<void> => {
    const message = commitMsg.trim()
    if (message === '' || busy) return
    setBusy(true)
    setActionError(null)
    setPushedSummary(null)
    try {
      await api.gitCommit(gitScope, message, selectedWorktree)
      actions.setCommitMsg('')
      await refresh()
    } catch (reason) {
      setActionError(errorMessage(reason))
    } finally {
      setBusy(false)
    }
  }

  /** Push the current branch to its upstream (first push auto-sets
   *  `origin/<branch>`); the porcelain per-ref summary shows where it landed. */
  const push = async (): Promise<void> => {
    if (busy) return
    setBusy(true)
    setActionError(null)
    setPushedSummary(null)
    try {
      const { pushed } = await api.gitPush(gitScope, selectedWorktree)
      setPushedSummary(pushed.split('\n').find(line => line.trim() !== '')?.trim() ?? '')
      await refresh()
    } catch (reason) {
      setActionError(`${t('pushError')}: ${errorMessage(reason)}`)
    } finally {
      setBusy(false)
    }
  }

  const checkout = async (branch: string): Promise<void> => {
    if (branch === status?.branch || busy) return
    setBusy(true)
    setActionError(null)
    try {
      await api.gitCheckout(gitScope, branch, selectedWorktree)
      await refresh()
    } catch (reason) {
      setActionError(`${t('checkoutError')}: ${errorMessage(reason)}`)
    } finally {
      setBusy(false)
    }
  }

  /** Run one destructive operation after the confirm modal, then refresh. */
  const runConfirmed = (confirmState: ConfirmState): void => {
    setConfirm({ ...confirmState, onConfirm: async () => {
      setBusy(true)
      setActionError(null)
      try {
        await confirmState.onConfirm()
        await refresh()
      } catch (reason) {
        setActionError(errorMessage(reason))
      } finally {
        setBusy(false)
      }
    } })
  }

  /** Copy `text` to the clipboard (best-effort; no visual feedback needed — the menu closes). */
  const copy = (text: string): void => {
    void writeClipboard(text)
  }

  const openHistoryMenu = (event: MouseEvent, entry: GitLogEntry): void => {
    event.preventDefault()
    event.stopPropagation()
    setHistoryMenu({ entry, x: event.clientX, y: event.clientY })
  }

  const stagedEntries = (status?.entries ?? []).filter(isStagedEntry)
  const unstagedEntries = (status?.entries ?? []).filter(isUnstagedEntry)
  const stagedSelection = new Set(fileSelection.staged)
  const unstagedSelection = new Set(fileSelection.unstaged)
  const selectedStagedEntries = stagedEntries.filter(entry => stagedSelection.has(entry.path))
  const selectedUnstagedEntries = unstagedEntries.filter(entry => unstagedSelection.has(entry.path))

  /** Row click: plain replaces, Ctrl/Cmd toggles, Shift extends from the
   *  section's anchor. The clicked row is still the preview target. */
  const selectEntry = (event: MouseEvent<HTMLButtonElement>, entry: GitStatusEntry, staged: boolean): void => {
    const side = staged ? 'staged' : 'unstaged'
    const next = selectionAfterClick({
      entries: staged ? stagedEntries : unstagedEntries,
      current: staged ? fileSelection.staged : fileSelection.unstaged,
      anchor: staged ? selectionAnchor.staged : selectionAnchor.unstaged,
      path: entry.path,
      additive: event.ctrlKey || event.metaKey,
      range: event.shiftKey,
    })
    actions.setFileSelection(side, next.paths, next.anchor)
    onPreview(worktreeRefOf(entry, staged))
  }

  /** Stage or unstage every selected row of one section, sequentially (each
   *  git call takes the index lock). */
  const moveSelected = async (staged: boolean): Promise<void> => {
    const entries = staged ? selectedStagedEntries : selectedUnstagedEntries
    if (busy || entries.length === 0) return
    setBusy(true)
    setActionError(null)
    try {
      for (const entry of entries) {
        if (staged) await api.gitUnstage(gitScope, entry.path, selectedWorktree)
        else await api.gitStage(gitScope, entry.path, selectedWorktree)
      }
      actions.setFileSelection(staged ? 'staged' : 'unstaged', [], null)
      await refresh()
    } catch (reason) {
      setActionError(errorMessage(reason))
    } finally {
      setBusy(false)
    }
  }

  /** Discard the selected unstaged rows behind the shared confirm modal. */
  const discardSelected = (): void => {
    const entries = selectedUnstagedEntries
    if (entries.length === 0) return
    const tracked = entries.filter(entry => !isUntracked(entry)).length
    const untracked = entries.length - tracked
    runConfirmed({
      title: t('discardSelectedTitle'),
      description: t('discardAllDesc', { tracked, untracked }),
      confirmLabel: t('discardSelected'),
      onConfirm: async () => {
        for (const entry of entries) {
          await api.gitDiscard(gitScope, entry.path, selectedWorktree)
        }
        actions.setFileSelection('unstaged', [], null)
      },
    })
  }

  const renderEntry = (entry: GitStatusEntry, staged: boolean): ReactNode => {
    const selected = (staged ? stagedSelection : unstagedSelection).has(entry.path)
    const selectedCount = staged ? selectedStagedEntries.length : selectedUnstagedEntries.length
    // A row action on a selected row applies to the whole selection when
    // more than one row is selected (VS Code's SCM-list behavior).
    const bulk = selected && selectedCount > 1
    const previewed = isPreviewedWorktree(entry, staged)
    const discardLabel = bulk ? t('discardSelected') : isUntracked(entry) ? t('deleteFile') : t('discard')
    const stageLabel = bulk
      ? (staged ? t('unstageSelected') : t('stageSelected'))
      : (staged ? t('unstage') : t('stage'))
    return (
      <div
        key={`${staged ? 's' : 'u'}:${entry.path}`}
        className={css.gitRow}
        data-selected={selected ? 'true' : undefined}
        data-preview={previewed ? 'true' : undefined}
      >
        <button
          type="button"
          className={css.gitRowMain}
          title={entry.path}
          onClick={(event) => { selectEntry(event, entry, staged) }}
        >
          <span className={css.gitBadge} data-letter={badgeOf(entry)}>{badgeOf(entry)}</span>
          <span className={css.gitName}>{entry.path}</span>
        </button>
        {/* The unstaged row carries the row-level discard (reset a tracked
            path to the index, delete an untracked one) left of stage. */}
        {!staged && (
          <button
            type="button"
            className={css.iconButton}
            data-danger="true"
            aria-label={discardLabel}
            title={discardLabel}
            disabled={busy}
            onClick={() => {
              if (bulk) discardSelected()
              else discardEntry(entry)
            }}
          >
            <DiscardGlyph />
          </button>
        )}
        <button
          type="button"
          className={css.iconButton}
          aria-label={stageLabel}
          title={stageLabel}
          disabled={busy}
          onClick={() => {
            if (bulk) void moveSelected(staged)
            else void stageEntry(entry, staged)
          }}
        >
          {staged ? <MinusGlyph /> : <IconPlusOutlineMedium />}
        </button>
      </div>
    )
  }

  /** Draft one subject line for the staged changes; the model call is an
   *  auxiliary request and never enters the conversation. */
  const generateCommitMessage = async (): Promise<void> => {
    if (busy || generating || stagedEntries.length === 0) return
    setBusy(true)
    setGenerating(true)
    setActionError(null)
    setPushedSummary(null)
    const controller = new AbortController()
    generationAbort.current = controller
    try {
      const { message } = await api.gitCommitMessage(gitScope, selectedWorktree, currentLocale(), controller.signal)
      if (!controller.signal.aborted) actions.setCommitMsg(message)
    } catch (reason) {
      if (!controller.signal.aborted) {
        setActionError(reason instanceof SidebarApiError && reason.code === 'ai-unavailable'
          ? t('generateCommitMessageUnavailable')
          : `${t('generateCommitMessageFailed')}: ${errorMessage(reason)}`)
      }
    } finally {
      if (generationAbort.current === controller) generationAbort.current = null
      setGenerating(false)
      setBusy(false)
    }
  }

  return (
    <div className={css.git}>
      {worktrees.length > 1 && (
        <div className={css.gitWorktreeRow}>
          <span className={css.gitWorktreeLabel}>{t('worktree')}</span>
          <select
            className={css.gitBranchSelect}
            value={selectedWorktree ?? ''}
            title={selectedWorktree}
            disabled={busy}
            onChange={(event) => { chooseWorktree(event.target.value) }}
          >
            {worktrees.map(entry => (
              <option key={entry.path} value={entry.path}>
                {entry.branch} · {baseName(entry.path)} ({entry.changes})
              </option>
            ))}
          </select>
        </div>
      )}
      <div className={css.gitHeader}>
        {(status?.repositories?.length ?? 0) > 1 && (
          <select
            className={css.gitBranchSelect}
            value={repoRoot ?? ''}
            title={repoRoot}
            onChange={(event) => { chooseRepo(event.target.value) }}
            disabled={busy}
          >
            {status!.repositories!.map(root => <option key={root} value={root}>{baseName(root)}</option>)}
          </select>
        )}
        <select
          className={css.gitBranchSelect}
          value={status?.branch ?? ''}
          onChange={(event) => { void checkout(event.target.value) }}
          disabled={busy || (status !== null && !status.isRepo)}
        >
          {(status?.branch ?? '') !== '' && <option value={status!.branch}>{status!.branch}</option>}
          {branchNames.filter(name => name !== status?.branch).map(name => <option key={name} value={name}>{name}</option>)}
        </select>
        <button
          type="button"
          className={css.iconButton}
          aria-label={t('refresh')}
          title={t('refresh')}
          onClick={() => { void refresh() }}
        >
          <IconRefreshOutlineRegular size={14} />
        </button>
      </div>

      {/*
        No loading placeholder by design: entering this tab must look instant.
        A warm store (or the module-level copy) already has rows; a cold
        session paints the header alone until the first snapshot lands, then
        the sections appear without any "loading" flash.
      */}
      {error !== null && <div className={css.gitError}>{error}</div>}
      {error === null && status !== null && !status.isRepo && (
        <div className={css.gitPlaceholder}>{t('notRepo')}</div>
      )}

      {status !== null && status.isRepo && (
        <>
          {/* The composer sits directly under the branch row: committing is
              the primary action and should not require scrolling past long
              file lists. It still describes only the staged set below. */}
          <div className={css.gitCommit}>
            <div className={css.gitCommitField}>
              <textarea
                ref={commitInputRef}
                className={css.gitCommitInput}
                rows={1}
                placeholder={generating ? t('generatingCommitMessage') : t('commitPlaceholder')}
                value={commitMsg}
                disabled={busy}
                onChange={(event) => { actions.setCommitMsg(event.target.value); setActionError(null) }}
                onKeyDown={(event) => {
                  if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
                    event.preventDefault()
                    void commit()
                  }
                }}
              />
              <button
                type="button"
                className={css.gitGenerateButton}
                data-loading={generating ? 'true' : undefined}
                aria-label={generating ? t('generatingCommitMessage') : t('generateCommitMessageHint')}
                aria-busy={generating}
                title={generating
                  ? t('generatingCommitMessage')
                  : stagedEntries.length === 0
                    ? t('generateNeedsStaged')
                    : t('generateCommitMessageHint')}
                disabled={busy || stagedEntries.length === 0}
                onClick={() => { void generateCommitMessage() }}
              >
                <IconSparkleRegular size={14} />
              </button>
            </div>
            <button
              type="button"
              className={css.gitCommitButton}
              disabled={busy || commitMsg.trim() === '' || stagedEntries.length === 0}
              onClick={() => { void commit() }}
            >
              {t('commit')}
            </button>
            <button
              type="button"
              className={css.gitCommitButton}
              disabled={busy}
              title={t('push')}
              onClick={() => { void push() }}
            >
              {t('push')}
            </button>
          </div>
          {actionError !== null && <div className={css.gitError}>{actionError}</div>}
          {actionError === null && pushedSummary !== null && (
            <div className={css.gitEmpty}>{t('pushSuccess', { summary: pushedSummary })}</div>
          )}
          {status.truncated === true && (
            <div className={css.gitEmpty}>{t('statusTruncated')}</div>
          )}
          <div className={css.gitSection}>
            <div className={css.gitSectionHeader}>
              <span>{t('staged')} ({stagedEntries.length})</span>
              {stagedEntries.length > 0 && (
                <button type="button" className={css.gitLink} disabled={busy} onClick={() => { void stageAll(true) }}>
                  {t('unstageAll')}
                </button>
              )}
            </div>
            {stagedEntries.length === 0 && <div className={css.gitEmpty}>{t('noChanges')}</div>}
            {stagedEntries.map(entry => renderEntry(entry, true))}
          </div>
          <div className={css.gitSection}>
            <div className={css.gitSectionHeader}>
              <span>{t('unstaged')} ({unstagedEntries.length})</span>
              {unstagedEntries.length > 0 && (
                <span className={css.gitSectionActions}>
                  <button type="button" className={css.gitLink} data-danger="true" disabled={busy} onClick={() => { discardAll() }}>
                    {t('discardAll')}
                  </button>
                  <button type="button" className={css.gitLink} disabled={busy} onClick={() => { void stageAll(false) }}>
                    {t('stageAll')}
                  </button>
                </span>
              )}
            </div>
            {unstagedEntries.length === 0 && <div className={css.gitEmpty}>{t('noChanges')}</div>}
            {unstagedEntries.map(entry => renderEntry(entry, false))}
          </div>

          <div className={css.gitSection}>
            <div className={css.gitSectionHeader}><span>{t('history')}</span></div>
            {logEntries.map(entry => (
              <div
                key={entry.hashFull}
                role="button"
                tabIndex={0}
                className={css.gitLogRow}
                data-selected={selectedRef?.kind === 'commit' && selectedRef.hashFull === entry.hashFull ? 'true' : undefined}
                title={`${entry.author} · ${entry.date}\n${entry.hashFull}`}
                onClick={() => { onPreview(commitRefOf(entry)) }}
                onKeyDown={(event) => {
                  if (event.key === 'Enter' || event.key === ' ') {
                    event.preventDefault()
                    onPreview(commitRefOf(entry))
                  }
                }}
                onContextMenu={(event) => { openHistoryMenu(event, entry) }}
              >
                <span className={css.gitLogLine1}>
                  <span className={css.gitLogHash}>{entry.hash}</span>
                  <span className={css.gitLogSubject}>{entry.subject}</span>
                </span>
                <span className={css.gitLogLine2}>
                  {refNames(entry.refs).map(ref => (
                    <span key={ref} className={css.gitLogRef}>{ref}</span>
                  ))}
                  <span className={css.gitLogMeta}>{entry.author} · {relativeTime(entry.date)}</span>
                </span>
              </div>
            ))}
            {!logEnded && (
              <button
                type="button"
                className={css.gitLogMore}
                disabled={logLoadingMore || busy}
                onClick={() => { void loadMoreLog() }}
              >
                {logLoadingMore ? t('loading') : t('loadMore')}
              </button>
            )}
          </div>

          {/* The shared history-row context menu. */}
          <Menu
            open={historyMenu !== null}
            onClose={() => { setHistoryMenu(null) }}
            items={[
              { id: 'view', label: t('viewCommitDiff') },
              { id: 'copyShort', label: t('copyShortHash'), icon: <IconCopyOutlineRegular size={14} /> },
              { id: 'copyFull', label: t('copyFullHash'), icon: <IconCopyOutlineRegular size={14} /> },
              { id: 'copySubject', label: t('copySubject'), icon: <IconCopyOutlineRegular size={14} /> },
              { type: 'separator', id: 'sep2' },
              { id: 'revert', label: t('revertCommit'), danger: true },
              { id: 'cherryPick', label: t('cherryPickCommit'), danger: true },
            ]}
            onSelect={(id) => {
              const target = historyMenu
              if (target === null) return
              setHistoryMenu(null)
              if (id === 'view') {
                onPreview(commitRefOf(target.entry))
                return
              }
              if (id === 'copyShort') {
                copy(target.entry.hash)
                return
              }
              if (id === 'copyFull') {
                copy(target.entry.hashFull)
                return
              }
              if (id === 'copySubject') {
                copy(target.entry.subject)
                return
              }
              if (id === 'revert') {
                runConfirmed({
                  title: t('revertTitle'),
                  description: t('revertDesc', { subject: target.entry.subject }),
                  confirmLabel: t('revertCommit'),
                  onConfirm: () => api.gitRevert(gitScope, target.entry.hashFull, selectedWorktree),
                })
                return
              }
              if (id === 'cherryPick') {
                runConfirmed({
                  title: t('cherryPickTitle'),
                  description: t('cherryPickDesc', { subject: target.entry.subject }),
                  confirmLabel: t('cherryPickCommit'),
                  onConfirm: () => api.gitCherryPick(gitScope, target.entry.hashFull, selectedWorktree),
                })
              }
            }}
            portal
            compact
            align="start"
            anchor={null}
            anchorPoint={historyMenu === null ? undefined : { x: historyMenu.x, y: historyMenu.y }}
          />

          {/* Destructive actions land here first: Cancel / Confirm. */}
          <Modal
            open={confirm !== null}
            onClose={() => { setConfirm(null) }}
            title={confirm?.title ?? ''}
            closeLabel={t('cancel')}
            footer={(
              <>
                <Button variant="outline" onClick={() => { setConfirm(null) }}>{t('cancel')}</Button>
                <Button
                  variant="primary"
                  disabled={busy}
                  onClick={() => {
                    const pending = confirm
                    if (pending === null) return
                    setConfirm(null)
                    void pending.onConfirm()
                  }}
                >
                  {confirm?.confirmLabel ?? ''}
                </Button>
              </>
            )}
          >
            <p className={css.gitConfirmDesc}>{confirm?.description}</p>
          </Modal>
        </>
      )}
    </div>
  )
}
