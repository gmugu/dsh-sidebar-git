/**
 * The one diff renderer every file-change surface shares (the changes tab's
 * inline preview pane and the diff tab): fold-capable hunk rows with old/new
 * line gutters, rewrite (mod) tinting with intra-line character highlights,
 * lightweight syntax coloring, and long-line folding. Presentational — the
 * segments arrive precomputed (session ops via buildDiffSegments, git diffs
 * via unifiedSegments) so both producers render identically; the one
 * exception is git gap folds, whose rows git never emitted and a caller
 * supplies on demand through resolveFold (first click fetches, then they
 * toggle like any fold).
 */
import { useEffect, useMemo, useRef, useState, type ReactElement, type ReactNode } from 'react'
import { t } from '../locales.ts'
import {
  coalesceInline, MIN_FOLD, modInlineDiffs, splitDiffRows,
  type DiffRow, type DiffSegment, type FoldSegment, type SplitDiffRow,
} from './rows.ts'
import { hasBlockComment, isColored, scanLine, type CodeToken, type TokenType } from './highlight.ts'
import css from './diff.module.css'

/** Long diff lines expand by default; beyond this char count a row can fold
 *  to one ellipsized line (click to toggle). */
const FOLD_THRESHOLD = 120

/** Rendered hunk rows per file capped at this count; expand reveals the rest. */
const MAX_ROWS = 600

/** Token class -> CSS color class ('' inherits the row's diff color). */
const TOKEN_CLASS: Readonly<Record<TokenType, string>> = {
  plain: '',
  comment: css.tokComment ?? '',
  string: css.tokString ?? '',
  keyword: css.tokKeyword ?? '',
  number: css.tokNumber ?? '',
  type: css.tokType ?? '',
  function: css.tokFunction ?? '',
  macro: css.tokMacro ?? '',
}

/** One token span's class list: its color class, plus the change tint. */
function tokenSpanClass(type: TokenType, changed: boolean): string {
  const color = TOKEN_CLASS[type]
  return changed ? `${color} ${css.inlineChange}` : color
}

/** Render scanned tokens as colored nodes; uncolored runs stay text. */
function tokensToNodes(tokens: readonly CodeToken[], changed = false): ReactNode[] {
  const nodes: ReactNode[] = []
  for (const token of tokens) {
    if (!changed && !isColored(token)) nodes.push(token.text)
    else nodes.push(<span key={String(nodes.length)} className={tokenSpanClass(token.type, changed)}>{token.text}</span>)
  }
  return nodes
}

/**
 * Per-row block-comment entry state for a diff: the old side threads along
 * old-line order and the new side along new-line order (the row order
 * preserves both), so multi-line comments color correctly on each side.
 */
function diffBlockEntries(segments: readonly DiffSegment[], lang: string | undefined): Map<DiffRow, boolean> {
  const entries = new Map<DiffRow, boolean>()
  if (!hasBlockComment(lang)) return entries
  let oldIn = false
  let newIn = false
  for (const segment of segments) {
    if (segment.kind !== 'hunk') continue
    for (const row of segment.rows) {
      const isOld = row.oldLine !== undefined
      const isNew = row.newLine !== undefined
      entries.set(row, isOld ? oldIn : newIn)
      if (isOld) oldIn = scanLine(row.text, lang, oldIn).inBlock
      if (isNew) newIn = scanLine(row.text, lang, newIn).inBlock
    }
  }
  return entries
}

export interface DiffRowsProps {
  /** Precomputed segments (hunks and folds) for one file's diff. */
  segments: readonly DiffSegment[]
  /** Syntax language id (langOfPath); undefined renders plain text. */
  lang?: string
  /** Draw deletions and additions in two columns instead of one unified list. */
  split?: boolean
  /** Fetch a git gap fold's hidden rows on demand (both sides' contents
   *  sliced by the fold's line ranges). Absent folds without `rows` — git's
   *  unemitted gaps without a resolver — stay non-expandable markers. */
  resolveFold?: (segment: FoldSegment) => Promise<readonly DiffRow[]>
}

/** One file's diff rows: fold chips between hunks, highlighted code rows. */
export function DiffRows({ segments, lang, split = false, resolveFold }: DiffRowsProps) {
  // Long diff lines expand by default; the set holds folded row keys.
  const [foldedLines, setFoldedLines] = useState<ReadonlySet<string>>(new Set())
  // Hunk-fold segments expanded by index; default collapsed.
  const [expandedFolds, setExpandedFolds] = useState<ReadonlySet<number>>(new Set())
  // Row-count cap expanded: a huge file renders head rows plus this button.
  const [expandedAll, setExpandedAll] = useState(false)
  // On-demand fold expansion (git gaps): resolved rows per segment index,
  // the loading/failed markers, and an epoch that invalidates in-flight
  // resolves when the segments identity changes.
  const [foldData, setFoldData] = useState<ReadonlyMap<number, readonly DiffRow[]>>(new Map())
  const [foldLoading, setFoldLoading] = useState<ReadonlySet<number>>(new Set())
  const [foldFailed, setFoldFailed] = useState<ReadonlySet<number>>(new Set())
  const foldEpoch = useRef(0)
  // Reset all folding when the segments identity changes (new target).
  useEffect(() => {
    setFoldedLines(new Set())
    setExpandedFolds(new Set())
    setExpandedAll(false)
    setFoldData(new Map())
    setFoldLoading(new Set())
    setFoldFailed(new Set())
    foldEpoch.current += 1
  }, [segments])

  const inlineMap = useMemo(() => modInlineDiffs(segments), [segments])
  const blockEntries = useMemo(() => diffBlockEntries(segments, lang), [segments, lang])

  /** The syntax-colored text of one row, including rewrite inline tints. */
  const renderText = (row: DiffRow): ReactNode => {
    if (row.kind !== 'mod') {
      return tokensToNodes(scanLine(row.text, lang, blockEntries.get(row) ?? false).tokens)
    }
    const inline = inlineMap.get(row)
    if (inline === undefined) {
      return tokensToNodes(scanLine(row.text, lang, blockEntries.get(row) ?? false).tokens)
    }
    // Coalesced change runs, each split into syntax tokens with block-comment
    // state threaded across the runs of this line.
    const side = coalesceInline(row.oldLine !== undefined ? inline.old : inline.next)
    const nodes: ReactNode[] = []
    let state = blockEntries.get(row) ?? false
    for (const seg of side) {
      const scan = scanLine(seg.text, lang, state)
      state = scan.inBlock
      nodes.push(...tokensToNodes(scan.tokens, seg.changed))
    }
    return nodes
  }

  /** One diff row: colored sign + syntax-colored text, long-line fold toggle. */
  const renderDiffRow = (row: DiffRow, rowKey: string): ReactElement => {
    if (row.kind === 'meta') {
      return (
        <div key={rowKey} className={css.row} data-kind="meta">
          <span className={css.metaText}>{row.text}</span>
        </div>
      )
    }
    const isLong = row.text.length > FOLD_THRESHOLD
    const isFolded = isLong && foldedLines.has(rowKey)
    return (
      <div
        key={rowKey}
        className={css.row}
        data-kind={row.kind}
        // A mod pair's sides keep their del/add lineage in the line-number
        // fields (old side: oldLine only; new side: newLine only), so the
        // traditional -, + signs and the DSH diff-row tints can split by side.
        data-side={row.kind === 'mod' ? (row.newLine !== undefined ? 'new' : 'old') : undefined}
        data-long={isLong ? 'true' : undefined}
        data-folded={isFolded ? 'true' : undefined}
        onClick={isLong ? () => {
          setFoldedLines(prev => {
            const next = new Set(prev)
            if (next.has(rowKey)) next.delete(rowKey)
            else next.add(rowKey)
            return next
          })
        } : undefined}
        title={isFolded ? row.text : undefined}
      >
        <span className={css.lineNo}>{row.oldLine !== undefined ? String(row.oldLine) : ''}</span>
        <span className={css.lineNo}>{row.newLine !== undefined ? String(row.newLine) : ''}</span>
        <span className={css.sign}>{row.kind === 'del' || (row.kind === 'mod' && row.newLine === undefined) ? '-' : row.kind === 'add' || row.kind === 'mod' ? '+' : ' '}</span>
        <span className={css.text} data-folded={isFolded ? 'true' : undefined}>
          {renderText(row)}
        </span>
      </div>
    )
  }

  /** One cell of a split row: its own line number, sign, and code text. */
  const renderSplitCell = (row: DiffRow | undefined, side: 'old' | 'new'): ReactElement => {
    if (row === undefined) {
      return <div className={css.splitCell} data-empty="true" />
    }
    const lineNo = side === 'old' ? row.oldLine : row.newLine
    const changed = row.kind === 'del' || row.kind === 'add' || row.kind === 'mod'
    return (
      <div
        className={css.splitCell}
        data-kind={row.kind}
        data-side={changed ? side : undefined}
      >
        <span className={css.lineNo}>{lineNo !== undefined ? String(lineNo) : ''}</span>
        <span className={css.sign}>{changed ? (side === 'old' ? '-' : '+') : ' '}</span>
        <span className={css.text}>{renderText(row)}</span>
      </div>
    )
  }

  /** One paired row: two cells, or a full-width metadata row. */
  const renderSplitRow = (pair: SplitDiffRow, rowKey: string): ReactElement => {
    if (pair.meta !== undefined) {
      return (
        <div key={rowKey} className={css.row} data-kind="meta">
          <span className={css.metaText}>{pair.meta.text}</span>
        </div>
      )
    }
    return (
      <div key={rowKey} className={css.splitRow}>
        {renderSplitCell(pair.left, 'old')}
        {renderSplitCell(pair.right, 'new')}
      </div>
    )
  }

  /** Render a hunk (or revealed fold) in the selected layout. */
  const renderRows = (rows: readonly DiffRow[], keyBase: string): ReactNode => {
    if (!split) return rows.map((row, index) => renderDiffRow(row, `${keyBase}-${String(index)}`))
    return splitDiffRows(rows).map((pair, index) => renderSplitRow(pair, `${keyBase}-${String(index)}`))
  }

  let renderedRows = 0
  const renderSegment = (segment: DiffSegment, segIndex: number): ReactNode => {
    if (segment.kind === 'hunk') {
      const capped = !expandedAll && renderedRows + segment.rows.length > MAX_ROWS
      const rows = capped ? segment.rows.slice(0, Math.max(MAX_ROWS - renderedRows, 0)) : segment.rows
      renderedRows += rows.length
      return (
        <div key={`hunk-${String(segIndex)}`}>
          {renderRows(rows, String(segIndex))}
        </div>
      )
    }
    if (foldFailed.has(segIndex)) {
      // The on-demand fetch failed: a quiet, non-clickable marker — the
      // expansion promise is gone, so no interaction is promised either.
      return (
        <div key={`fold-${String(segIndex)}`} className={css.foldRow}>
          <span className={css.foldMarker} title={t('changesContext')}>
            {t('changesFoldUnavailable')}
          </span>
        </div>
      )
    }
    const resolvedRows = foldData.get(segIndex)
    const expandable = (segment.rows !== undefined || resolvedRows !== undefined || resolveFold !== undefined) && segment.count >= MIN_FOLD
    if (!expandable) {
      // A tiny fold (or a git gap with no rows to reveal): a quiet marker.
      return (
        <div key={`fold-${String(segIndex)}`} className={css.foldRow}>
          <span className={css.foldMarker} title={t('changesContext')}>
            {t('changesFold', { count: segment.count })}
          </span>
        </div>
      )
    }
    const loading = foldLoading.has(segIndex)
    const isExpanded = expandedFolds.has(segIndex)
    const revealed = segment.rows ?? resolvedRows
    return (
      <div
        key={`fold-${String(segIndex)}`}
        className={css.foldRow}
        data-expandable={loading ? undefined : 'true'}
        data-expanded={isExpanded ? 'true' : undefined}
        onClick={loading ? undefined : () => {
          if (revealed !== undefined) {
            setExpandedFolds(prev => {
              const next = new Set(prev)
              if (next.has(segIndex)) next.delete(segIndex)
              else next.add(segIndex)
              return next
            })
            return
          }
          // A git gap fold's first click: fetch its rows, then expand.
          if (resolveFold === undefined) return
          const epoch = foldEpoch.current
          setFoldLoading(prev => new Set(prev).add(segIndex))
          resolveFold(segment).then(
            (rows) => {
              if (foldEpoch.current !== epoch) return
              setFoldData(prev => new Map(prev).set(segIndex, rows))
              setFoldLoading(prev => { const next = new Set(prev); next.delete(segIndex); return next })
              setExpandedFolds(prev => new Set(prev).add(segIndex))
            },
            () => {
              if (foldEpoch.current !== epoch) return
              setFoldLoading(prev => { const next = new Set(prev); next.delete(segIndex); return next })
              setFoldFailed(prev => new Set(prev).add(segIndex))
            },
          )
        }}
      >
        {isExpanded && revealed !== undefined
          ? renderRows(revealed, `fold-${String(segIndex)}`)
          : (
            <span className={css.foldMarker} title={t('changesContext')}>
              {loading ? t('changesFoldLoading') : t('changesFold', { count: segment.count })}
            </span>
          )}
      </div>
    )
  }

  const parts = segments.map(renderSegment)
  return (
    <div className={css.rows} data-view={split ? 'split' : 'unified'}>
      {parts}
      {renderedRows >= MAX_ROWS && !expandedAll && (
        <button type="button" className={css.expand} onClick={() => { setExpandedAll(true) }}>
          {t('diffExpand', { count: segments.reduce((sum, s) => sum + (s.kind === 'hunk' ? s.rows.length : 0), 0) - renderedRows })}
        </button>
      )}
    </div>
  )
}
