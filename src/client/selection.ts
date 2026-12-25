/**
 * Windows-Explorer-style selection for the staged/unstaged file lists: a
 * plain click selects one path or toggles an already-selected one off,
 * Ctrl/Cmd-click toggles a path, and Shift-click selects the contiguous range
 * from the previous anchor. Pure functions only, so the probe can pin the
 * semantics without React or a browser.
 */

/** One click's inputs against an ordered section. */
export interface SelectionClick {
  /** Entries of the section in display order; a range walks this list. */
  entries: readonly { path: string }[]
  /** Paths currently selected in the section. */
  current: readonly string[]
  /** The anchor of the last click, or null before any click. */
  anchor: string | null
  /** The clicked row's path. */
  path: string
  /** Ctrl (Windows/Linux) or Cmd (macOS) is held: toggle/add. */
  additive: boolean
  /** Shift is held: extend from the anchor. */
  range: boolean
}

/** The next selected paths and anchor. */
export interface SelectionResult {
  paths: string[]
  anchor: string | null
}

/** Unique paths in first-seen order. */
function unique(paths: readonly string[]): string[] {
  return [...new Set(paths)]
}

/**
 * Resolve one row click. Shift-click extends from the anchor; Shift+Ctrl/Cmd
 * adds that range to the current selection, while Shift alone replaces it.
 * A plain click on an already-selected row removes that row from the current
 * selection (like a single-row toggle). A Shift-click with no usable anchor
 * falls back to selecting just that row.
 * @param input - click and section state.
 * @returns the next selection.
 */
export function selectionAfterClick(input: SelectionClick): SelectionResult {
  const { entries, current, anchor, path, additive, range } = input
  if (range) {
    const anchorIndex = anchor === null ? -1 : entries.findIndex(entry => entry.path === anchor)
    const clickIndex = entries.findIndex(entry => entry.path === path)
    if (anchorIndex !== -1 && clickIndex !== -1) {
      const start = Math.min(anchorIndex, clickIndex)
      const end = Math.max(anchorIndex, clickIndex)
      const paths = entries.slice(start, end + 1).map(entry => entry.path)
      return { paths: additive ? unique([...current, ...paths]) : paths, anchor }
    }
  }
  if (additive) {
    return {
      paths: current.includes(path) ? current.filter(candidate => candidate !== path) : [...current, path],
      anchor: path,
    }
  }
  if (!range && current.includes(path)) {
    return { paths: current.filter(candidate => candidate !== path), anchor: path }
  }
  return { paths: [path], anchor: path }
}

/**
 * Drop paths and an anchor that vanished from the section (a refresh, commit,
 * stage or discard), leaving the surviving selection and anchor untouched.
 * @param current - selected paths.
 * @param anchor - current range anchor.
 * @param entries - the section's current rows.
 * @returns filtered paths and anchor.
 */
export function pruneSelection(
  current: readonly string[],
  anchor: string | null,
  entries: readonly { path: string }[],
): SelectionResult {
  const present = new Set(entries.map(entry => entry.path))
  return {
    paths: current.filter(path => present.has(path)),
    anchor: anchor !== null && present.has(anchor) ? anchor : null,
  }
}
