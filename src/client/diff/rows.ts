/**
 * The one diff engine every file-change surface shares (the changes tab's
 * git and session lenses, the diff tab): a unified DiffRow model fed by two
 * producers — a line LCS over known contents (session file ops) and git's
 * own unified-diff text (worktree/commit diffs, via `parseUnifiedDiff` +
 * `unifiedSegments`) — collapsed into hunk/fold segments for the shared
 * renderer. Pure functions only — no React, no DOM.
 */

/** One rendered diff row. */
export interface DiffRow {
  /** Change class: 'context' shared, 'del' removed, 'add' added, 'mod'
   *  rewritten (paired del+add), 'meta' an attached marker row. */
  readonly kind: 'context' | 'del' | 'add' | 'mod' | 'meta'
  /** Old-side 1-based line number; absent on pure additions. */
  readonly oldLine?: number
  /** New-side 1-based line number; absent on pure deletions. */
  readonly newLine?: number
  /** The line's text without its terminator. */
  readonly text: string
  /** Rewrite-pair identity: both rows of a 'mod' pair carry the same id, so
   *  their intra-line diffs pair by identity instead of by row order (content
   *  matching can pair a deletion with an addition that sits further down the
   *  run). Ids are unique within the producer call that minted them. */
  readonly pair?: number
}

/** Common leading and trailing characters of two lines — the edges a rewrite
 *  highlight leaves unmarked. */
function commonEdges(oldText: string, newText: string): { prefix: number; suffix: number } {
  const minLen = Math.min(oldText.length, newText.length)
  let prefix = 0
  while (prefix < minLen && oldText[prefix] === newText[prefix]) prefix += 1
  let suffix = 0
  while (suffix < minLen - prefix && oldText[oldText.length - 1 - suffix] === newText[newText.length - 1 - suffix]) suffix += 1
  return { prefix, suffix }
}

/** Share of the longer line that two rows have in common (0..1): the part
 *  `diffInline` would leave unmarked. */
function sharedRatio(oldText: string, newText: string): number {
  const maxLen = Math.max(oldText.length, newText.length)
  if (maxLen === 0) return 1
  const { prefix, suffix } = commonEdges(oldText, newText)
  return (prefix + suffix) / maxLen
}

/** Minimum common share for two rows to be drawn as a rewrite pair. Below it
 *  the highlight would mark nearly the whole line, claiming a rewrite that is
 *  not there (e.g. a deleted list entry paired with an unrelated added one);
 *  such rows stay a pure deletion and a pure addition instead. */
const MOD_PAIR_MIN_SHARED = 0.5

/** Candidate comparisons per run pair before falling back to positional
 *  matching, so a huge replaced block cannot cost runA × runB line scans. */
const MOD_PAIR_SCAN_LIMIT = 4096

/** One content match inside a del/add run pair: indexes into both runs. */
type RowMatch = [del: number, add: number]

/**
 * Content matching inside one del-run/add-run block: greedily take the most
 * similar pairs that clear {@link MOD_PAIR_MIN_SHARED}, each row used once.
 * Ties prefer the pair closest to the old positional alignment, so repeated
 * identical lines (a brace, a blank row) keep their natural order. A block too
 * large to score exhaustively falls back to positional candidates under the
 * same threshold.
 */
function matchRows(dels: readonly DiffRow[], adds: readonly DiffRow[]): RowMatch[] {
  const matched: RowMatch[] = []
  if (dels.length === 0 || adds.length === 0) return matched
  if (dels.length * adds.length > MOD_PAIR_SCAN_LIMIT) {
    for (let i = 0; i < Math.min(dels.length, adds.length); i += 1) {
      if (sharedRatio(dels[i]!.text, adds[i]!.text) >= MOD_PAIR_MIN_SHARED) matched.push([i, i])
    }
    return matched
  }
  const candidates: Array<{ del: number; add: number; score: number; distance: number }> = []
  for (let del = 0; del < dels.length; del += 1) {
    for (let add = 0; add < adds.length; add += 1) {
      const score = sharedRatio(dels[del]!.text, adds[add]!.text)
      if (score < MOD_PAIR_MIN_SHARED) continue
      candidates.push({ del, add, score, distance: Math.abs(del - add) })
    }
  }
  candidates.sort((left, right) =>
    right.score - left.score || left.distance - right.distance || left.del - right.del || left.add - right.add)
  const usedDel = new Set<number>()
  const usedAdd = new Set<number>()
  for (const candidate of candidates) {
    if (usedDel.has(candidate.del) || usedAdd.has(candidate.add)) continue
    usedDel.add(candidate.del)
    usedAdd.add(candidate.add)
    matched.push([candidate.del, candidate.add])
  }
  return matched
}

/**
 * Pair each del-run with the add-run that follows it, matching rows by their
 * text: pairs that share enough of the line become 'mod' (rewrite tint plus an
 * intra-line highlight) and carry a shared pair id; unmatched rows stay pure
 * deletions/additions. Pairing by content rather than by position is what lets
 * a renumbered list pair "7. barrier" with "1. barrier" (highlighting only the
 * number) instead of pairing it with whatever sits at the same index. Pure —
 * returns a new array when anything changed. Shared by the LCS walk and the
 * unified-diff converter so git hunks rewrite-pair exactly like session ops.
 */
export function pairMods(rows: readonly DiffRow[]): DiffRow[] {
  const out = rows.slice()
  let k = 0
  let nextPair = 0
  while (k < out.length) {
    if (out[k]!.kind !== 'del') { k += 1; continue }
    const delStart = k
    while (k < out.length && out[k]!.kind === 'del') k += 1
    const addStart = k
    while (k < out.length && out[k]!.kind === 'add') k += 1
    const matches = matchRows(out.slice(delStart, addStart), out.slice(addStart, k))
    for (const [delIndex, addIndex] of matches) {
      out[delStart + delIndex] = { ...out[delStart + delIndex]!, kind: 'mod', pair: nextPair }
      out[addStart + addIndex] = { ...out[addStart + addIndex]!, kind: 'mod', pair: nextPair }
      nextPair += 1
    }
  }
  return out
}

/** One side-by-side row: the old-side cell, the new-side cell, or a
 *  full-width metadata row. */
export interface SplitDiffRow {
  /** Old-side cell; absent when the run only adds lines. */
  readonly left?: DiffRow
  /** New-side cell; absent when the run only deletes lines. */
  readonly right?: DiffRow
  /** Full-width metadata row (`\ No newline at end of file`), never split. */
  readonly meta?: DiffRow
}

/**
 * Pair a hunk's rows for the side-by-side view. Context rows sit on both
 * sides; each contiguous deletion/addition run aligns its two sides.
 * Rewrite pairs keep their content-based pairing (`pair` ids) even when
 * `pairMods` moved a match within the run; the remaining pure rows pair
 * positionally, and a longer side ends in single-cell rows with an empty
 * counterpart. Pure, so the probe can pin the pairing without React.
 * @param rows - rows of one hunk (or an expanded fold), in display order.
 * @returns rows in the order the split view draws them.
 */
export function splitDiffRows(rows: readonly DiffRow[]): SplitDiffRow[] {
  const out: SplitDiffRow[] = []
  let oldRun: DiffRow[] = []
  let newRun: DiffRow[] = []

  const flush = (): void => {
    if (oldRun.length === 0 && newRun.length === 0) return
    const newByPair = new Map<number, DiffRow>()
    for (const row of newRun) {
      if (row.kind === 'mod' && row.pair !== undefined) newByPair.set(row.pair, row)
    }
    const usedNew = new Set<DiffRow>()
    const partnerOf = new Map<DiffRow, DiffRow>()
    for (const row of oldRun) {
      if (row.kind !== 'mod' || row.pair === undefined) continue
      const partner = newByPair.get(row.pair)
      if (partner === undefined || usedNew.has(partner)) continue
      partnerOf.set(row, partner)
      usedNew.add(partner)
    }
    const remainingNew = newRun.filter(row => !usedNew.has(row))
    let nextNew = 0
    for (const left of oldRun) {
      const partner = partnerOf.get(left)
      if (partner !== undefined) {
        out.push({ left, right: partner })
        continue
      }
      const right = remainingNew[nextNew]
      if (right !== undefined) {
        out.push({ left, right })
        nextNew += 1
      } else {
        out.push({ left })
      }
    }
    while (nextNew < remainingNew.length) {
      out.push({ right: remainingNew[nextNew]! })
      nextNew += 1
    }
    oldRun = []
    newRun = []
  }

  for (const row of rows) {
    if (row.kind === 'meta') {
      flush()
      out.push({ meta: row })
    } else if (row.kind === 'context') {
      flush()
      out.push({ left: row, right: row })
    } else if (row.kind === 'del' || (row.kind === 'mod' && row.oldLine !== undefined)) {
      oldRun.push(row)
    } else if (row.kind === 'add' || (row.kind === 'mod' && row.newLine !== undefined)) {
      newRun.push(row)
    } else {
      // A future row kind with neither side still deserves a place in the
      // document; show it across both columns instead of dropping it.
      flush()
      out.push({ left: row, right: row })
    }
  }
  flush()
  return out
}

/** One rendered hunk: change rows plus the surrounding context window. */
export interface HunkSegment { readonly kind: 'hunk'; readonly rows: readonly DiffRow[] }

/** One collapsed run of unchanged rows (the "… n 行" fold). */
export interface FoldSegment {
  readonly kind: 'fold'
  /** The rows this fold hides, when the producer knows them (session diffs
   *  re-derive them from full contents; git gaps never emitted the text, so
   *  those folds carry only their line ranges and cannot expand). */
  readonly rows?: readonly DiffRow[]
  /** How many rows the fold hides. */
  readonly count: number
  readonly oldStart: number
  readonly oldEnd: number
  readonly newStart: number
  readonly newEnd: number
}

export type DiffSegment = HunkSegment | FoldSegment

/** Context window (rows around a change) kept visible in a hunk. */
export const HUNK_CONTEXT = 3

/** Folded context runs shorter than this are shown directly, not collapsed. */
export const MIN_FOLD = 3

/**
 * Group a line diff into hunks and folded context runs. Consecutive changes
 * whose gap fits within the context window merge into one hunk; unchanged
 * regions between hunks (and any surrounding the whole diff) become fold
 * segments that default collapsed. This yields the file-hunk presentation
 * familiar from terminal diffs (Claude Code / git hunk headers).
 * @param rows - the flat diff rows.
 * @param context - how many unchanged rows around a change stay visible.
 * @returns ordered segments (hunks and folds).
 */
export function buildDiffSegments(rows: readonly DiffRow[], context = HUNK_CONTEXT): DiffSegment[] {
  if (rows.length === 0) return []
  const changeIndexes = rows.flatMap((row, index) => (row.kind === 'context' || row.kind === 'meta' ? [] : [index]))
  if (changeIndexes.length === 0) {
    // Whole diff is unchanged (or a pure no-op): hide it all behind one fold.
    return [{
      kind: 'fold', rows: [...rows], count: rows.length,
      oldStart: 1, oldEnd: rows.length, newStart: 1, newEnd: rows.length,
    }]
  }
  // Cluster changes into runs whose gaps fit within 2*context+1 rows.
  const hunks: { start: number; end: number }[] = []
  for (const ci of changeIndexes) {
    const start = Math.max(0, ci - context)
    const end = Math.min(rows.length - 1, ci + context)
    const last = hunks[hunks.length - 1]
    if (last !== undefined && start <= last.end + 1) {
      last.end = Math.max(last.end, end)
    } else {
      hunks.push({ start, end })
    }
  }
  const segments: DiffSegment[] = []
  let cursor = 0
  for (const hunk of hunks) {
    if (hunk.start > cursor) segments.push(foldOf(rows.slice(cursor, hunk.start)))
    segments.push({ kind: 'hunk', rows: rows.slice(hunk.start, hunk.end + 1) })
    cursor = hunk.end + 1
  }
  if (cursor < rows.length) segments.push(foldOf(rows.slice(cursor)))
  return segments
}

function foldOf(rows: readonly DiffRow[]): FoldSegment {
  return {
    kind: 'fold',
    rows,
    count: rows.length,
    oldStart: firstOldLine(rows) ?? 1,
    oldEnd: lastOldLine(rows) ?? 0,
    newStart: firstNewLine(rows) ?? 1,
    newEnd: lastNewLine(rows) ?? 0,
  }
}

function firstOldLine(rows: readonly DiffRow[]): number | undefined {
  for (const row of rows) if (row.oldLine !== undefined) return row.oldLine
  return undefined
}
function lastOldLine(rows: readonly DiffRow[]): number | undefined {
  for (let i = rows.length - 1; i >= 0; i -= 1) if (rows[i]!.oldLine !== undefined) return rows[i]!.oldLine
  return undefined
}
function firstNewLine(rows: readonly DiffRow[]): number | undefined {
  for (const row of rows) if (row.newLine !== undefined) return row.newLine
  return undefined
}
function lastNewLine(rows: readonly DiffRow[]): number | undefined {
  for (let i = rows.length - 1; i >= 0; i -= 1) if (rows[i]!.newLine !== undefined) return rows[i]!.newLine
  return undefined
}

/** One intra-line segment: a run of chars with a changed flag. */
export interface InlineSegment { readonly text: string; readonly changed: boolean }
/** Each side's intra-line segments. */
export interface InlineDiff { readonly old: readonly InlineSegment[]; readonly next: readonly InlineSegment[] }

/**
 * Intra-line diff by common prefix/suffix: the shared leading and trailing
 * characters stay unchanged, and only the differing middle is marked changed
 * on both sides. This never highlights identical characters and keeps a small
 * edit inside a long line immediately visible. Pure, no React/DOM.
 * @param oldText - the old line.
 * @param newText - the new line.
 * @returns per-side segments marking changed runs.
 */
export function diffInline(oldText: string, newText: string): InlineDiff {
  const { prefix, suffix } = commonEdges(oldText, newText)
  const oldMidStart = prefix
  const oldMidEnd = oldText.length - suffix
  const newMidStart = prefix
  const newMidEnd = newText.length - suffix
  const segments = (text: string, midStart: number, midEnd: number): InlineSegment[] => {
    const out: InlineSegment[] = []
    if (midStart > 0) out.push({ text: text.slice(0, midStart), changed: false })
    const mid = text.slice(midStart, midEnd)
    if (mid.length > 0) out.push({ text: mid, changed: true })
    if (midEnd < text.length) out.push({ text: text.slice(midEnd), changed: false })
    return out
  }
  return { old: segments(oldText, oldMidStart, oldMidEnd), next: segments(newText, newMidStart, newMidEnd) }
}

/**
 * Merge adjacent inline segments sharing the same changed flag, so rendering
 * wraps each run — not each character — in one span.
 * @param segments - the raw per-character-heavy inline segments.
 * @returns coalesced segments; identical text joined into runs.
 */
export function coalesceInline(segments: readonly InlineSegment[]): InlineSegment[] {
  const out: InlineSegment[] = []
  for (const seg of segments) {
    const last = out[out.length - 1]
    if (last !== undefined && last.changed === seg.changed) out[out.length - 1] = { text: last.text + seg.text, changed: seg.changed }
    else out.push(seg)
  }
  return out
}

/**
 * Intra-line diffs for every rewrite-paired row, both sides of each pair keyed
 * to the same {@link InlineDiff}. Pairs are joined by their {@link DiffRow.pair}
 * id — content matching can pair a deletion with an addition that sits further
 * down the run, so pairing by row order or by halves of a contiguous mod block
 * would diff the wrong lines. Mod rows without an id (or without a partner)
 * stay out of the map and render verbatim.
 * @param segments - the rendered hunks and folds.
 * @returns mod row -> its paired intra-line diff.
 */
export function modInlineDiffs(segments: readonly DiffSegment[]): Map<DiffRow, InlineDiff> {
  const map = new Map<DiffRow, InlineDiff>()
  for (const segment of segments) {
    if (segment.kind !== 'hunk') continue
    const oldRows = new Map<number, DiffRow>()
    const newRows = new Map<number, DiffRow>()
    for (const row of segment.rows) {
      if (row.kind !== 'mod' || row.pair === undefined) continue
      const target = row.oldLine !== undefined ? oldRows : newRows
      target.set(row.pair, row)
    }
    for (const [id, delRow] of oldRows) {
      const addRow = newRows.get(id)
      if (addRow === undefined) continue
      const inline = diffInline(delRow.text, addRow.text)
      map.set(delRow, inline)
      map.set(addRow, inline)
    }
  }
  return map
}

// ─────────────────────────────────────────────────────────────────────────────
// Unified-diff text (git) → DiffRow segments
// ─────────────────────────────────────────────────────────────────────────────

/** One parsed diff line of a unified diff (git's own hunk structure). */
export interface DiffLine {
  kind: 'ctx' | 'del' | 'add' | 'meta'
  /** The line content without its diff marker ('' for the no-newline marker). */
  text: string
  /** Old-side line number (null for pure additions / metadata). */
  oldNum: number | null
  /** New-side line number (null for pure deletions / metadata). */
  newNum: number | null
}

/** One parsed hunk. */
export interface DiffHunk {
  /** The old-side start line (`-a[,b]`). */
  oldStart: number
  /** The new-side start line (`+c[,d]`). */
  newStart: number
  /** The section text after the trailing `@@` (may be empty). */
  header: string
  lines: DiffLine[]
}

/** One parsed file section of a unified diff. */
export interface DiffFile {
  /** The `---` path verbatim ('/dev/null' for a new file). */
  oldPath: string
  /** The `+++` path verbatim ('/dev/null' for a deleted file). */
  newPath: string
  /** The file changed with binary content: no hunks to draw. */
  binary: boolean
  hunks: DiffHunk[]
}

/** The parsed unified diff. */
export interface ParsedDiff {
  files: DiffFile[]
}

/** Parse the hunk header `@@ -a[,b] +c[,d] @@ section` (section may contain '@@'). */
function parseHunkHeader(line: string): { oldStart: number; newStart: number; header: string } | null {
  const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(.*)$/.exec(line)
  if (match === null) return null
  return { oldStart: Number(match[1]), newStart: Number(match[3]), header: match[5] ?? '' }
}

/**
 * Parse `git diff --no-color` output into file sections and hunks. Rows
 * outside a file section (leading noise) and metadata rows between the
 * `diff --git`/`---`/`+++` headers and the first hunk (index lines, mode
 * changes, rename/similarity lines) are skipped; a section that never
 * reaches a hunk (a mode/rename-only change) stays hunkless so the caller
 * can still draw its path.
 */
export function parseUnifiedDiff(text: string): ParsedDiff {
  const files: DiffFile[] = []
  let current: DiffFile | null = null
  let inHunk = false
  let hunk: DiffHunk | null = null
  let oldNum = 0
  let newNum = 0
  const flushHunk = (): void => {
    if (current !== null && hunk !== null) current.hunks.push(hunk)
    hunk = null
    inHunk = false
  }
  for (const raw of text.split('\n')) {
    if (raw.startsWith('diff --git ')) {
      flushHunk()
      current = { oldPath: '', newPath: '', binary: false, hunks: [] }
      files.push(current)
      continue
    }
    if (current === null) continue
    if (raw.startsWith('Binary files ') || raw === 'GIT binary patch') {
      flushHunk()
      current.binary = true
      // A binary change has no ---/+++ lines, so the paths would stay empty
      // and the header could show neither the name nor an add/delete state.
      // git names both sides right here: "Binary files a/<old> and b/<new>
      // differ" (a deletion puts /dev/null on the new side). A path with a
      // literal " and " cannot be split reliably — git's own limitation on
      // this line — and stays at the greedy split's mercy like everywhere.
      const sides = /^Binary files (.+) and (.+) differ$/.exec(raw)
      if (sides !== null) {
        current.oldPath = sides[1]!
        current.newPath = sides[2]!
      }
      continue
    }
    if (raw.startsWith('--- ')) {
      flushHunk()
      current.oldPath = raw.slice(4)
      continue
    }
    if (raw.startsWith('+++ ')) {
      current.newPath = raw.slice(4)
      continue
    }
    const header = parseHunkHeader(raw)
    if (header !== null) {
      flushHunk()
      hunk = { oldStart: header.oldStart, newStart: header.newStart, header: header.header, lines: [] }
      oldNum = header.oldStart
      newNum = header.newStart
      inHunk = true
      continue
    }
    if (!inHunk || hunk === null) continue
    const marker = raw[0]
    if (marker === '\\') {
      // `\ No newline at end of file`: metadata attached to the previous row.
      hunk.lines.push({ kind: 'meta', text: raw.slice(1), oldNum: null, newNum: null })
      continue
    }
    if (marker === ' ') {
      hunk.lines.push({ kind: 'ctx', text: raw.slice(1), oldNum, newNum })
      oldNum += 1
      newNum += 1
    } else if (marker === '-') {
      hunk.lines.push({ kind: 'del', text: raw.slice(1), oldNum, newNum: null })
      oldNum += 1
    } else if (marker === '+') {
      hunk.lines.push({ kind: 'add', text: raw.slice(1), oldNum: null, newNum })
      newNum += 1
    } else {
      // Not a diff line (a hunk can never contain one): stop the hunk.
      flushHunk()
    }
  }
  flushHunk()
  return { files }
}

/** One DiffLine row mapped onto the shared DiffRow model. */
function rowOfLine(line: DiffLine): DiffRow {
  if (line.kind === 'meta') return { kind: 'meta', text: line.text }
  const kind: DiffRow['kind'] = line.kind === 'ctx' ? 'context' : line.kind
  if (line.kind === 'del') return { kind, oldLine: line.oldNum ?? undefined, text: line.text }
  if (line.kind === 'add') return { kind, newLine: line.newNum ?? undefined, text: line.text }
  return { kind, oldLine: line.oldNum ?? undefined, newLine: line.newNum ?? undefined, text: line.text }
}

/**
 * Convert one parsed unified-diff file into renderer segments: each hunk's
 * lines become a paired-mod hunk segment, and the unemitted context gaps
 * between hunks (git already trimmed them) become non-expandable folds that
 * still carry their old/new line ranges. The rewrite pairing applies within
 * each hunk, exactly like session-op diffs.
 */
export function unifiedSegments(file: DiffFile): DiffSegment[] {
  const segments: DiffSegment[] = []
  file.hunks.forEach((hunk, index) => {
    const rows = pairMods(hunk.lines.map(rowOfLine))
    const prev = file.hunks[index - 1]
    if (prev !== undefined) {
      // The gap git never emitted: rows are unknown (non-expandable), but
      // the ranges are derivable from the surrounding hunk headers/counts.
      const prevOldEnd = prev.oldStart + prev.lines.filter(line => line.oldNum !== null).length - 1
      const prevNewEnd = prev.newStart + prev.lines.filter(line => line.newNum !== null).length - 1
      const oldGap = hunk.oldStart - prevOldEnd - 1
      const newGap = hunk.newStart - prevNewEnd - 1
      if (oldGap > 0 || newGap > 0) {
        segments.push({
          kind: 'fold',
          count: Math.max(oldGap, newGap, 0),
          oldStart: prevOldEnd + 1,
          oldEnd: Math.max(hunk.oldStart - 1, prevOldEnd),
          newStart: prevNewEnd + 1,
          newEnd: Math.max(hunk.newStart - 1, prevNewEnd),
        })
      }
    } else if (hunk.oldStart > 1 || hunk.newStart > 1) {
      // Leading context git trimmed (e.g. -U0 diffs).
      segments.push({
        kind: 'fold',
        count: Math.max(hunk.oldStart - 1, hunk.newStart - 1, 0),
        oldStart: 1,
        oldEnd: hunk.oldStart - 1,
        newStart: 1,
        newEnd: hunk.newStart - 1,
      })
    }
    segments.push({ kind: 'hunk', rows })
  })
  return segments
}

/** Build the untracked-file shape: one file, one hunk of pure additions. */
export function untrackedFile(path: string, content: string): DiffFile {
  const lines: DiffLine[] = []
  const body = content.endsWith('\n') ? content.slice(0, -1) : content
  if (body !== '') {
    let num = 1
    for (const line of body.split('\n')) {
      lines.push({ kind: 'add', text: line, oldNum: null, newNum: num })
      num += 1
    }
  }
  return { oldPath: '/dev/null', newPath: `b/${path}`, binary: false, hunks: [{ oldStart: 0, newStart: 1, header: '', lines }] }
}

/**
 * Materialize a git gap fold's hidden rows from the two sides' full file
 * contents, by the fold's known line ranges: the old side drives context
 * rows (each mapped onto the new side through the fold's offset — a gap is
 * an unchanged run, so the sides align), and new-side lines the old range
 * never reaches become pure additions. Line numbers clip to the actual
 * content (a no-newline file's ranges can overrun by one); `\r` endings
 * survive verbatim, like git's own context lines.
 */
export function foldRowsFromContents(fold: FoldSegment, oldContent: string, newContent: string): DiffRow[] {
  const oldLines = oldContent.length === 0 ? [] : oldContent.split('\n')
  const newLines = newContent.length === 0 ? [] : newContent.split('\n')
  const offset = fold.newStart - fold.oldStart
  const rows: DiffRow[] = []
  const oldFrom = Math.max(fold.oldStart, 1)
  const oldTo = Math.min(fold.oldEnd, oldLines.length)
  for (let oldLine = oldFrom; oldLine <= oldTo; oldLine += 1) {
    const text = oldLines[oldLine - 1]!
    const newLine = oldLine + offset
    rows.push(
      newLine >= fold.newStart && newLine <= fold.newEnd && newLine <= newLines.length
        ? { kind: 'context', oldLine, newLine, text }
        : { kind: 'context', oldLine, text },
    )
  }
  // New-side lines beyond what the old range reached (a pure-addition gap):
  // rows carrying only the new-side number, exactly like added lines.
  const newFrom = Math.max(fold.newStart, 1)
  const newTo = Math.min(fold.newEnd, newLines.length)
  for (let newLine = Math.max(newFrom, oldTo + offset + 1); newLine <= newTo; newLine += 1) {
    rows.push({ kind: 'add', newLine, text: newLines[newLine - 1]! })
  }
  return rows
}

/** Decode a git-quoted path body: `\nnn` octal escapes are UTF-8 bytes (a
 *  CJK char is a 3-byte run, so byte-at-a-time String.fromCharCode would
 *  mojibake), assembled and decoded as one UTF-8 sequence. */
function unquoteGitPath(quoted: string): string {
  const body = quoted.slice(1, -1)
  const bytes: number[] = []
  for (let i = 0; i < body.length; i += 1) {
    const ch = body[i]!
    if (ch !== '\\') {
      const code = ch.charCodeAt(0)
      if (code >= 128) return quoted // already-decoded text mixed in: leave as-is
      bytes.push(code)
      continue
    }
    const octal = /^[0-7]{3}/.exec(body.slice(i + 1))
    if (octal !== null) {
      bytes.push(parseInt(octal[0], 8))
      i += 3
    } else if (body[i + 1] !== undefined) {
      bytes.push(body[i + 1]!.charCodeAt(0))
      i += 1
    } else {
      return quoted // dangling backslash: not git quoting after all
    }
  }
  try {
    return new TextDecoder('utf-8').decode(new Uint8Array(bytes))
  } catch {
    return quoted
  }
}

/** Strip the `a/` / `b/` prefix git puts on diff paths (not on /dev/null).
 *  A git-quoted path (`"b/\345\276\256…"` — octal-escaped non-ASCII, what
 *  git's default core.quotePath emits) is unquoted and UTF-8-decoded first;
 *  the host now pins `core.quotePath=false`, so this is belt-and-braces for
 *  diffs that predate the pin or arrive from another producer. */
export function displayPath(path: string): string {
  const value = path.startsWith('"') && path.endsWith('"') && path.length >= 2
    ? unquoteGitPath(path)
    : path
  if (value === '/dev/null') return value
  if (value.startsWith('a/') || value.startsWith('b/')) return value.slice(2)
  return value
}

/**
 * The diff's added/deleted line counts (the "+n −m" header chips), matching
 * git's own numstat: each line is counted once, on the side it belongs to.
 * Counting by the rendered row's kind would count a rewrite pair twice per
 * side — a paired rewrite is two rows (one old-side, one new-side), each
 * carrying only its own line number — so the pairs inflate both totals
 * (e.g. a 14-addition/29-deletion patch read as +28/−43).
 */
export function diffStats(segments: readonly DiffSegment[]): { added: number; deleted: number } {
  let added = 0
  let deleted = 0
  for (const segment of segments) {
    if (segment.kind !== 'hunk') continue
    for (const row of segment.rows) {
      if (row.kind === 'context' || row.kind === 'meta') continue
      if (row.newLine !== undefined) added += 1
      if (row.oldLine !== undefined) deleted += 1
    }
  }
  return { added, deleted }
}
