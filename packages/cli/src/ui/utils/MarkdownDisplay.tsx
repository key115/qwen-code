/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import React from 'react';
import { Text, Box } from 'ink';
import stringWidth from 'string-width';
import { theme } from '../semantic-colors.js';
import { ICON } from '../constants.js';
import { colorizeCode } from './CodeColorizer.js';
import { TableRenderer, type ColumnAlign } from './TableRenderer.js';
import { RenderInline } from './InlineMarkdownRenderer.js';
import { useSettings } from '../contexts/SettingsContext.js';
import { MermaidDiagram } from './MermaidDiagram.js';
import { renderInlineLatex } from './latexRenderer.js';
import { useRenderMode } from '../contexts/RenderModeContext.js';
import { parseCodeFenceInfo } from './markdown-utilities.js';
import { parseInkMarkdownBlocks } from './ink-markdown-blocks.js';
import {
  fitPendingSlice,
  splitMarkdownTableRow,
  TABLE_SEPARATOR_RE,
  CODE_FENCE_RE,
  isClosingCodeFence,
} from './pending-rendered-height.js';
// 【補足】このファイルの役割: モデルの応答などの Markdown テキストを、Ink（React で端末 UI を
// 作るライブラリ）のコンポーネントに変換して描画する中心的なコンポーネント MarkdownDisplay を定義する。
// - ブロック分割は ./ink-markdown-blocks.js の parseInkMarkdownBlocks() が行い、ここは種類ごとに
//   コードブロック・数式・表・見出し・リスト・引用・段落の描画コンポーネントへ振り分ける。
// - インライン記法は ./InlineMarkdownRenderer.tsx、コードの色付けは ./CodeColorizer.tsx、
//   表は ./TableRenderer.tsx、Mermaid 図は ./MermaidDiagram.tsx が担当する。
// - ストリーミング中（isPending）は、描画後の高さが端末の高さを超えないよう行を切り詰める
//   （./pending-rendered-height.js の fitPendingSlice()）。超えると Ink が画面全体を先頭から
//   再描画し続ける「scroll-to-top lock」が起きるため。
// 主な呼び出し元: packages/cli/src/ui/components/messages/ConversationMessages.tsx（会話の応答）、
// HistoryItemDisplay.tsx、ToolMessage.tsx、PlanSummaryDisplay.tsx、ToolConfirmationMessage.tsx など。
// countMarkdownSourceBlocks() は packages/cli/src/ui/components/MainContent.tsx が /copy 番号の
// オフセット計算に使う。
// Minimum content lines to keep in a clipped live preview (own constant — not
// coupled to MaxSizedBox's floor).
// 切り詰めたライブプレビューで最低限残す内容の行数（MaxSizedBox の下限とは連動しない独自の定数）。
const MIN_PENDING_CONTENT_LINES = 1;

// Rows reserved from the viewport when clamping a streaming table's height:
// marginY 2 + one row of wrapped-cell safety headroom. Tables under-estimate
// their rendered height the most (a wrapped cell), so they keep one more
// reserved row than the other blocks. Shared by the render-side clamp
// (RenderTable's `maxHeight`) and the slice-side estimate (`tableClampRows`)
// so the two never diverge and let a table overflow the render cap.
//
// 日本語
// ストリーミング中の表の高さを制限するときに、表示領域（viewport）から差し引いて確保する行数。
// 上下マージン 2 行 + 折り返されたセルに備えた安全余裕 1 行。表は描画後の高さを最も過小評価しやすい
// （セルが折り返すため）ので、他のブロックより 1 行多く確保する。描画側の制限（RenderTable の
// `maxHeight`）と切り詰め側の見積もり（`tableClampRows`）の両方で共有し、両者がずれて表が描画上限を
// はみ出すことがないようにする。
const TABLE_PENDING_RESERVED_ROWS = 3;

// 【補足】MarkdownDisplay の props。
// - text: 描画する Markdown 本文
// - isPending: ストリーミング中（まだ確定していない）なら true。高さ制限や表の保留処理が有効になる
// - availableTerminalHeight: 使える端末の行数（未指定なら高さ制限なし）
// - contentWidth: 描画に使える幅（桁数）
// - textColor: 本文の文字色
// - sourceCopyIndexOffsets: 同じ応答の前の部分にあったコード/数式ブロック数。`/copy mermaid N` の
//   番号を応答全体で通し番号にするために加算する（MainContent.tsx が計算）
// - showSourceCopyHints: Mermaid/LaTeX ブロックに `/copy ...` のヒントを表示するか
interface MarkdownDisplayProps {
  text: string;
  isPending: boolean;
  availableTerminalHeight?: number;
  contentWidth: number;
  textColor?: string;
  sourceCopyIndexOffsets?: MarkdownSourceCopyIndexOffsets;
  /** Original Markdown when the row displays a rewrite. （行が書き換え後の内容を表示している場合の、元の Markdown。） */
  sourceCopyText?: string;
  showSourceCopyHints?: boolean;
  /**
   * When true, enforce the rendered-height budget from `availableTerminalHeight`
   * even for non-pending content. Normally the height-aware pre-slice
   * (`fitPendingSlice`) only engages while streaming (`isPending`), because
   * committed content is rendered by `<Static>` and does not risk the
   * scroll-to-top lock. However, MainContent wraps the live pending region in
   * `maxHeight` + `overflow="hidden"` as an Ink backstop, and Ink clips the
   * BOTTOM (newest content) — so a non-pending item that renders inside that
   * wrapper (e.g. the `exit_plan_mode` confirmation dialog's plan body) gets
   * silently clipped without the pre-slice's clamp/indicator. Callers that
   * render inside such a bounded container should pass `true` so the plan body
   * respects the same viewport budget the outer wrapper enforces. See #6867.
   *
   * 日本語
   * true の場合、確定済み（非ストリーミング）の内容でも `availableTerminalHeight` による描画高さの
   * 予算を適用する。通常、高さを考慮した事前切り詰め（`fitPendingSlice`）はストリーミング中
   * （`isPending`）にしか働かない。確定済みの内容は `<Static>` で描画され、scroll-to-top lock の
   * 危険がないからだ。しかし MainContent は、ライブ（未確定）領域を Ink の最終防衛策として
   * `maxHeight` + `overflow="hidden"` で囲んでおり、Ink は下側（最新の内容）を切り取る。そのため
   * この囲みの中で描画される非ストリーミングの項目（例: `exit_plan_mode` の確認ダイアログの計画本文）は、
   * 事前切り詰めによる制限や省略表示なしに黙って切り取られてしまう。こうした高さ制限付きの
   * コンテナ内で描画する呼び出し元は `true` を渡し、計画本文が外側の囲みと同じ表示領域の予算を守るように
   * すること。#6867 を参照。
   */
  enforceHeightBudget?: boolean;
}

// 【補足】/copy コマンドの番号付けに使う、先行部分のブロック数。
// codeBlockLanguageCounts は「言語名（小文字）→ その言語のコードブロック数」、
// mathBlockCount は $$ 数式ブロックの数。
export interface MarkdownSourceCopyIndexOffsets {
  codeBlockLanguageCounts: Map<string, number>;
  mathBlockCount: number;
}

// 【補足】countMarkdownSourceBlocks() の戻り値。構造は上と同じだが用途（集計結果）が違うので別名にしている。
export interface MarkdownSourceBlockCounts {
  codeBlockLanguageCounts: Map<string, number>;
  mathBlockCount: number;
}

// 【補足】/copy でソースをコピーできるブロックの種類と、ブロックの中身から `/copy ...` のヒント文字列を
// 引く関数の型。undefined はヒントを出さない（同じ内容のブロックが複数あり位置を特定できない等）。
type SourceCopyKind = 'mermaid' | 'latex';
type OriginalCopyHint = (
  kind: SourceCopyKind,
  content: string[],
) => string | undefined;

// 【補足】Markdown テキストを 1 行ずつ走査し、言語ごとのコードブロック数と数式ブロック（$$ … $$）数を数える。
// onCopyableBlock が渡されると、Mermaid コードブロックと数式ブロックが閉じるたびに
// （種類, 中身のソース, その種類での通し番号）で呼ばれる。
// 状態遷移: 通常 →（``` 等のフェンス）→ コードブロック内 →（同じ種類で同じ長さ以上の閉じフェンス）→ 通常。
// 数式も同様に `$$` 単独行で開閉する。コードブロック内の `$$` は数式として扱わない。
export function countMarkdownSourceBlocks(
  text: string,
  onCopyableBlock?: (
    kind: SourceCopyKind,
    source: string,
    index: number,
  ) => void,
): MarkdownSourceBlockCounts {
  const codeBlockLanguageCounts = new Map<string, number>();
  const lines = text.split(/\r?\n/);
  const codeFenceRegex = CODE_FENCE_RE;
  const mathFenceRegex = /^ *\$\$ *$/;
  let activeCodeFence: string | null = null;
  let codeLanguage: string | undefined;
  let inMathBlock = false;
  let mathBlockCount = 0;
  let sourceStart = 0;

  for (let index = 0; index < lines.length; index++) {
    const line = lines[index];
    const codeFenceMatch = line.match(codeFenceRegex);
    if (activeCodeFence) {
      if (isClosingCodeFence(codeFenceMatch, activeCodeFence)) {
        activeCodeFence = null;
        // 【補足】`!`（非 null アサーション）は「必ず値がある」とコンパイラに伝える記法。
        // 開きフェンスの時点で mermaid のカウントを設定済みなので undefined にはならない。
        if (codeLanguage === 'mermaid') {
          onCopyableBlock?.(
            'mermaid',
            lines.slice(sourceStart, index).join('\n'),
            codeBlockLanguageCounts.get(codeLanguage)!,
          );
        }
      }
      continue;
    }

    if (inMathBlock) {
      if (mathFenceRegex.test(line)) {
        inMathBlock = false;
        onCopyableBlock?.(
          'latex',
          lines.slice(sourceStart, index).join('\n'),
          mathBlockCount,
        );
      }
      continue;
    }

    if (codeFenceMatch) {
      activeCodeFence = codeFenceMatch[1];
      sourceStart = index + 1;
      codeLanguage = parseCodeFenceInfo(codeFenceMatch[2]).lang?.toLowerCase();
      if (codeLanguage) {
        codeBlockLanguageCounts.set(
          codeLanguage,
          (codeBlockLanguageCounts.get(codeLanguage) ?? 0) + 1,
        );
      }
      continue;
    }

    if (mathFenceRegex.test(line)) {
      inMathBlock = true;
      sourceStart = index + 1;
      mathBlockCount += 1;
    }
  }

  return { codeBlockLanguageCounts, mathBlockCount };
}

// 【補足】元の Markdown（書き換え前の sourceCopyText）からブロックの中身 → `/copy 種類 番号` の対応表を作り、
// それを引く関数を返す。表示中の内容が書き換え後でも、中身が一致するブロックの元の番号でヒントを出せる。
// 番号は offsets（同じ応答の先行部分のブロック数）を加えた通し番号。
function originalCopyHint(
  text: string,
  offsets: MarkdownSourceCopyIndexOffsets | undefined,
): OriginalCopyHint {
  const hints = {
    mermaid: new Map<string, string | undefined>(),
    latex: new Map<string, string | undefined>(),
  };
  countMarkdownSourceBlocks(text, (kind, source, index) => {
    const offset =
      kind === 'mermaid'
        ? offsets?.codeBlockLanguageCounts.get(kind)
        : offsets?.mathBlockCount;
    const bySource = hints[kind];
    // A repeated source does not identify a unique position in the reply.
    // 同じソースが繰り返し現れる場合、応答内の位置を一意に特定できない（そのためヒントは undefined にする）。
    bySource.set(
      source,
      bySource.has(source)
        ? undefined
        : `/copy ${kind} ${index + (offset ?? 0)}`,
    );
  });
  return (kind, content) => hints[kind].get(content.join('\n'));
}

// Constants for Markdown parsing and rendering
// Markdown の解析と描画に使う定数（空行の高さ、各ブロックの左余白など）

const EMPTY_LINE_HEIGHT = 1;
const CODE_BLOCK_PREFIX_PADDING = 1;
const LIST_ITEM_PREFIX_PADDING = 1;
const LIST_ITEM_TEXT_FLEX_GROW = 1;
const BLOCKQUOTE_PREFIX_PADDING = 1;
const MATH_BLOCK_PREFIX_PADDING = 1;

// 【補足】MarkdownDisplay の本体。処理の流れ:
//   1. renderMode（'render' なら表・数式・Mermaid を視覚的に描画、それ以外は生の Markdown 寄り）を取得。
//   2. ストリーミング中は末尾の空行を削り、高さ予算に収まる先頭部分だけを残す（fitPendingSlice）。
//   3. ストリーミング中、まだ区切り行の来ていない「作りかけの表」を保留（非表示）にする。
//   4. parseInkMarkdownBlocks() でブロックに分け、種類ごとのコンポーネントで描画する。
//   5. enforceHeightBudget で確定済みの内容を切り詰めた場合は「… N 行省略」を表示する。
const MarkdownDisplayInternal: React.FC<MarkdownDisplayProps> = ({
  text,
  isPending,
  availableTerminalHeight,
  contentWidth,
  textColor = theme.text.primary,
  sourceCopyIndexOffsets,
  sourceCopyText,
  showSourceCopyHints = true,
  enforceHeightBudget = false,
}) => {
  const { renderMode } = useRenderMode();
  // 【補足】useMemo は依存配列の値が変わったときだけ再計算する React のフック（メモ化）。
  // copyHint は 3 通り: ヒント非表示なら常に undefined を返す関数、元テキストが無ければ undefined
  // （この場合は描画時に `/copy latex N` のような単純な番号を使う）、あれば originalCopyHint() の結果。
  // 【補足】フックは早期 return（`if (!text)`）より前に呼ぶ必要がある（React のフックのルール）。
  const copyHint = React.useMemo(() => {
    if (!showSourceCopyHints) return () => undefined;
    return sourceCopyText === undefined
      ? undefined
      : originalCopyHint(sourceCopyText, sourceCopyIndexOffsets);
  }, [showSourceCopyHints, sourceCopyText, sourceCopyIndexOffsets]);
  if (!text) return <></>;

  const renderVisualBlocks = renderMode === 'render';
  // Some models stream long runs of trailing newlines after useful content.
  // Trim them from the live preview so blank rows do not push stable streaming
  // text into scrollback on every repaint. The committed transcript still
  // renders the full message via MarkdownDisplay with isPending=false.
  //
  // 日本語
  // モデルによっては、有用な内容の後に末尾の改行を大量にストリーミングしてくることがある。
  // 空行が再描画のたびに安定したストリーミング中のテキストをスクロールバックへ押し出さないよう、
  // ライブプレビューからはそれらを取り除く。確定後の会話記録は、isPending=false の MarkdownDisplay で
  // メッセージ全体を描画する。
  const displayText = isPending ? text.trimEnd() : text;
  const allLines = displayText.split(/\r?\n/);
  // Bound the live (non-`<Static>`) markdown to the viewport budget. A long
  // streaming message otherwise renders ALL its lines, pushing the dynamic
  // frame past the terminal height — at which point ink clears the terminal and
  // re-streams the whole frame from the top on every repaint (the "scroll-to-
  // top lock"). The rendered-height-aware slice below keeps a CONTIGUOUS head of
  // source lines whose RENDERED height fits the budget; a contiguous slice
  // (rather than ink `overflow="hidden"`) avoids decimating interspersed rows
  // and preserves a code block's own truncation. The full message still
  // renders once it commits to `<Static>`. Only while pending and when a budget
  // is known (constrainHeight on — both non-VP and VP pending items pass one).
  //
  // Reserve 2 rows of headroom below the viewport so the live frame stays bound
  // even when a retained code/math block's own rendered height slightly exceeds
  // the source-line estimate.
  //
  // This is a SAFETY NET on top of incremental scrollback commit: it guarantees
  // the live frame never exceeds the viewport regardless of how the streaming
  // layer chunks content, because rendered height ≠ source-line count (a table
  // renders ~2 rows per data row; a wide/CJK line wraps to multiple rows).
  //
  // Non-pending callers that render inside a bounded parent (e.g. the
  // `exit_plan_mode` confirmation dialog inside MainContent's `maxHeight` +
  // `overflow="hidden"` wrapper) can opt in via `enforceHeightBudget` so their
  // content is pre-sliced the same way, avoiding silent bottom-clipping.
  //
  // 日本語
  // ライブ（`<Static>` でない）Markdown を表示領域の予算内に収める。そうしないと長いストリーミング
  // メッセージは全行を描画し、動的フレームが端末の高さを超える。そうなると Ink は端末を消去し、再描画の
  // たびにフレーム全体を先頭から流し直す（「scroll-to-top lock」）。下の、描画後の高さを考慮した切り詰めは、
  // 描画後の高さが予算に収まるソース行の「連続した先頭部分」を残す。Ink の `overflow="hidden"` ではなく
  // 連続した切り詰めにすることで、途中の行が飛び飛びに欠けることを防ぎ、コードブロック自身の切り詰め
  // 表示も保てる。メッセージ全体は `<Static>` に確定した時点で描画される。これはストリーミング中で、かつ
  // 予算が分かっている場合だけ働く（constrainHeight が有効なとき。非 VP・VP のどちらのストリーミング中
  // 項目も予算を渡す）。
  //
  // 表示領域の下に 2 行の余裕を確保し、残したコード/数式ブロック自身の描画後の高さがソース行数による
  // 見積もりを少し超えても、ライブフレームが範囲内に収まるようにする。
  //
  // これは段階的なスクロールバック確定の上に重ねた安全網（SAFETY NET）である。描画後の高さは
  // ソースの行数と一致しない（表はデータ行 1 つにつき約 2 行で描画され、幅の広い行や CJK の行は複数行に
  // 折り返す）ため、ストリーミング層が内容をどう分割しても、ライブフレームが表示領域を超えないことを
  // 保証する。
  //
  // 高さ制限のある親の中で描画する非ストリーミングの呼び出し元（例: MainContent の `maxHeight` +
  // `overflow="hidden"` の囲み内にある `exit_plan_mode` 確認ダイアログ）は、`enforceHeightBudget` で
  // 明示的に有効化すれば同じ方法で事前に切り詰められ、下側が黙って切り取られるのを避けられる。
  // 【補足】VP は仮想ビューポート（virtual viewport）モード。代替画面（alternate screen）で UI 自身が
  // スクロールを管理する表示方式（components/shared/ScrollableList.tsx 参照）。
  const pendingRenderedBudget =
    (isPending || enforceHeightBudget) && availableTerminalHeight !== undefined
      ? Math.max(MIN_PENDING_CONTENT_LINES, availableTerminalHeight - 2)
      : undefined;
  const codeFenceRegex = CODE_FENCE_RE;
  const mathFenceRegex = /^ *\$\$ *$/;
  const tableSeparatorRegex = TABLE_SEPARATOR_RE;

  // Rendered-height-aware slice of the pending preview (shared with
  // useLlmStream's incremental commit — see pending-rendered-height.ts — so the
  // two agree on how tall the content renders). Guarantees the live frame never
  // exceeds the viewport, so ink cannot fall into its from-top full-redraw path
  // (the scroll-to-top lock). Note keptLines can be 0 when even the first
  // line/table alone overflows (e.g. a single very wide/CJK line that wraps past
  // the budget): render nothing rather than an oversized row.
  //
  // 日本語
  // ストリーミング中プレビューの、描画後の高さを考慮した切り詰め（useLlmStream の段階的確定と共有。
  // pending-rendered-height.ts を参照。両者で描画後の高さの見積もりを一致させるため）。ライブフレームが
  // 表示領域を決して超えないことを保証し、Ink が先頭から全体を再描画する経路（scroll-to-top lock）に
  // 陥らないようにする。最初の 1 行や表だけで予算を超える場合（例: 予算を超えて折り返す非常に幅の広い
  // 1 行や CJK の行）は keptLines が 0 になることがある。その場合は大きすぎる行を描画するより何も描画しない。
  let lines = allLines;
  // Track how many source lines were dropped by the pre-slice so a non-streaming
  // caller (e.g. the `exit_plan_mode` confirmation dialog) can render a visible
  // "N more lines" cue. For streaming content the cue is intentionally omitted:
  // the rest is still on its way. But when the caller opts into the budget for
  // a COMPLETE plan (`enforceHeightBudget && !isPending`), silently dropping the
  // tail means the user is asked to approve a plan whose remainder never
  // appears — a model could hide steps past the budget. See #6867.
  //
  // 日本語
  // 事前の切り詰めで落としたソース行数を記録し、非ストリーミングの呼び出し元（例: `exit_plan_mode` の
  // 確認ダイアログ）が「残り N 行」という目に見える表示を出せるようにする。ストリーミング中の内容では
  // 残りがまだ届く途中なので、この表示は意図的に省く。しかし呼び出し元が「完成した」計画に予算を適用した
  // 場合（`enforceHeightBudget && !isPending`）、末尾を黙って落とすと、ユーザーは残りが表示されない計画の
  // 承認を求められることになる。モデルが予算の外に手順を隠せてしまう（セキュリティ上の懸念）。#6867 を参照。
  let droppedSourceLines = 0;
  if (pendingRenderedBudget !== undefined) {
    const tableClampRows =
      availableTerminalHeight !== undefined
        ? Math.max(2, availableTerminalHeight - TABLE_PENDING_RESERVED_ROWS)
        : Number.MAX_SAFE_INTEGER;
    const { keptLines } = fitPendingSlice(
      allLines,
      contentWidth,
      pendingRenderedBudget,
      tableClampRows,
    );
    if (keptLines < allLines.length) {
      lines = allLines.slice(0, keptLines);
      droppedSourceLines = allLines.length - keptLines;
    }
  }
  const showTruncationCue =
    enforceHeightBudget && !isPending && droppedSourceLines > 0;

  // Hold back a still-forming table at the streaming frontier. A table is only
  // recognized once its separator line (matching the header's column count) has
  // arrived; until then the header — and any partial separator — would render as
  // raw `| a | b |` text and stream in character by character before snapping
  // into a table box. So while pending, trim a trailing run of pipe-lines that
  // does not yet contain a matching separator: nothing renders for it until it
  // can render as a table. (A run that IS a recognizable table is kept — the
  // per-row hold-back below then handles its unterminated frontier row.)
  //
  // 日本語
  // ストリーミングの最前線（frontier）でまだ形になっていない表は表示を保留する。表は、ヘッダーの列数と
  // 一致する区切り行が届いて初めて表として認識される。それまではヘッダー（と途中まで届いた区切り行）が
  // 生の `| a | b |` テキストとして描画され、1 文字ずつ流れてから突然表の枠に切り替わってしまう。
  // そこでストリーミング中は、末尾に連続するパイプ行のうち、まだ対応する区切り行を含まないものを取り除き、
  // 表として描画できるまで何も描画しない。（認識可能な表になっている連続行は残し、その未完了の最前線の
  // 行は下の行単位の保留処理が扱う。）
  // 【補足】手順: (a) 末尾から `|` で始まる行が続く範囲の開始位置 start を求める、
  // (b) その範囲がコードブロックや数式ブロックの中なら対象外、(c) ヘッダーの列数が 2 以上で、
  // まだ表になりうる（区切り行が未着、または入力途中）なら lines を start までに切り詰める。
  if (isPending && renderVisualBlocks && lines.length > 0) {
    let start = lines.length;
    while (start > 0 && /^\s*\|/.test(lines[start - 1]!)) start--;
    if (start < lines.length) {
      // Don't touch pipe-lines that are actually fenced code-block OR display-math
      // (`$$ … $$`) content: the main parser pushes those verbatim, never as a
      // table (a `| a | b |` norm/matrix line inside `$$` would otherwise be held
      // back as a forming table and blank until the block closes). Track the OPEN
      // code fence's delimiter, not a naive toggle: a closing fence must use the
      // same char and be at least as long (mirrors the main parser), or a nested
      // fence (```` inside ```` ) mis-toggles and a real code line like `| A | B |`
      // gets held back. Mirror the main parser's precedence — a code block wins,
      // then a math block — so a `$$` inside a code fence does not open math.
      //
      // 日本語
      // 実際にはフェンス付きコードブロックや数式表示（`$$ … $$`）の中身であるパイプ行には手を出さない。
      // メインのパーサーはそれらを表としてではなく、そのまま出力する（そうしないと `$$` 内の
      // `| a | b |` のようなノルムや行列の行が作りかけの表として保留され、ブロックが閉じるまで空白になる）。
      // 単純な開閉の切り替えではなく、開いているコードフェンスの区切り文字列を記録する。閉じフェンスは
      // 同じ文字で、長さが同じかそれ以上でなければならない（メインのパーサーと同じ規則）。そうしないと
      // 入れ子のフェンス（```` の中の ```）で開閉を取り違え、`| A | B |` のような本物のコード行が保留されてしまう。
      // メインのパーサーと同じ優先順位（コードブロックが先、次に数式ブロック）にし、コードフェンス内の
      // `$$` で数式が始まらないようにする。
      let activeCodeFence = '';
      let insideMathBlock = false;
      for (let i = 0; i < start; i++) {
        const line = lines[i]!;
        if (activeCodeFence) {
          const fenceMatch = line.match(codeFenceRegex);
          if (isClosingCodeFence(fenceMatch, activeCodeFence)) {
            activeCodeFence = '';
          }
          continue;
        }
        if (insideMathBlock) {
          if (mathFenceRegex.test(line)) insideMathBlock = false;
          continue;
        }
        const fenceMatch = line.match(codeFenceRegex);
        if (fenceMatch) {
          activeCodeFence = fenceMatch[1]!;
        } else if (mathFenceRegex.test(line)) {
          insideMathBlock = true;
        }
      }
      const insideCodeFence = activeCodeFence !== '';
      // Only hold back a plausible forming TABLE, not arbitrary pipe text. A
      // table header has ≥2 columns; a single-pipe line (an un-fenced shell
      // pipeline `| grep foo`, a pipe-prefixed log line) has one cell and must
      // render. Count cells on the first line whether or not it is closed yet,
      // so a multi-column header held mid-type does not flash in cell by cell
      // before its separator arrives. (A header still typing its very first
      // cell — one cell so far — is indistinguishable from a single-pipe line,
      // so it renders briefly until the second column appears; that is the
      // narrowest flash we can allow without hiding real non-table text.)
      // Count header cells the way the main table detector does (strip the
      // outer pipes, split WITHOUT dropping empty cells) so an empty-named
      // column like `| A || B |` — which the renderer treats as a real table —
      // agrees between this hold-back and the renderer, instead of being held
      // back for the whole stream. The trailing pipe is stripped only when
      // present, so a still-forming header (`| A | B`) is counted mid-type.
      //
      // 日本語
      // 保留するのは「作りかけの表らしいもの」だけで、任意のパイプを含むテキストは保留しない。表のヘッダーは
      // 2 列以上ある。パイプが 1 つだけの行（フェンスなしのシェルのパイプライン `| grep foo` や、パイプで
      // 始まるログ行）はセルが 1 つなので描画しなければならない。先頭行が閉じているかどうかに関わらずセル数を
      // 数え、入力途中の複数列のヘッダーが区切り行の到着前にセル単位でちらつかないようにする。（最初のセルを
      // 入力中のヘッダー、つまりセルがまだ 1 つの状態は、パイプが 1 つだけの行と区別できない。そのため 2 列目が
      // 現れるまでは一瞬描画される。表でない本物のテキストを隠さずに許容できる、最小限のちらつきである。）
      // ヘッダーのセルはメインの表検出と同じ方法で数える（外側のパイプを取り除き、空のセルを捨てずに分割）。
      // こうすれば `| A || B |` のような名前が空の列（レンダラーは本物の表として扱う）について、この保留処理と
      // レンダラーの判断が一致し、ストリーミングの間ずっと保留され続けることがない。末尾のパイプは存在する
      // 場合だけ取り除くので、作りかけのヘッダー（`| A | B`）も入力途中で数えられる。
      let headerCells = 0;
      if (!insideCodeFence && !insideMathBlock) {
        let hdr = lines[start]!.replace(/^\s*\|/, '');
        if (/\|\s*$/.test(hdr)) hdr = hdr.replace(/\|\s*$/, '');
        headerCells = splitMarkdownTableRow(hdr).length;
      }
      if (headerCells >= 2) {
        const rest = lines.slice(start + 1);
        const hasMatchingSeparator = rest.some((l) => {
          if (!tableSeparatorRegex.test(l)) return false;
          const cols = splitMarkdownTableRow(l).filter(
            (c) => c.length > 0,
          ).length;
          return cols === headerCells;
        });
        // A markdown table's separator is the line IMMEDIATELY after the header.
        // So once a line follows the header and it is not a (possibly still
        // forming) separator row, this pipe run is decided: NOT a forming table —
        // a multi-cell shell pipeline (`| grep foo | wc -l`), a log excerpt
        // (`| 200 | OK | GET /x`), an options table whose first cell starts with
        // a dash (`| --verbose | … |`), or an ASCII-art border. Release it rather
        // than hiding it for the whole stream. `tableSeparatorRegex` matches a
        // partial separator (`|--`) so a real header whose separator is still
        // being typed stays held; it rejects a dash-led data cell like
        // `--verbose` (trailing letters), which a looser "starts with a dash"
        // test would wrongly hold. While only the header exists (no line after it
        // yet) keep holding so a multi-column header does not flash in cell by
        // cell before its separator arrives.
        //
        // 日本語
        // Markdown の表の区切り行は、ヘッダーの「直後」の行である。したがってヘッダーの後に行が続き、それが
        // （作りかけの可能性も含めて）区切り行でなければ、このパイプ行の連続は「作りかけの表ではない」と確定する。
        // 例: 複数セルのシェルのパイプライン（`| grep foo | wc -l`）、ログの抜粋（`| 200 | OK | GET /x`）、
        // 最初のセルがダッシュで始まるオプション表（`| --verbose | … |`）、ASCII アートの枠線。
        // ストリーミングの間ずっと隠すのではなく表示する。`tableSeparatorRegex` は途中まで届いた区切り行
        // （`|--`）にも一致するので、区切り行を入力中の本物のヘッダーは保留されたままになる。一方、
        // `--verbose` のようにダッシュで始まるデータセル（後ろに英字が続く）には一致しない。「ダッシュで
        // 始まる」という緩い判定だと、こちらを誤って保留してしまう。ヘッダーしかない（後続行がまだ無い）間は
        // 保留を続け、複数列のヘッダーが区切り行の到着前にセル単位でちらつかないようにする。
        const lineAfterHeader = rest[0];
        const separatorIsTrailing = rest.length === 1;
        // The separator's first characters may arrive as a bare `|` or `| ` with
        // no dash yet — not matched by tableSeparatorRegex, but a valid separator
        // PREFIX. While it is the trailing line (still being typed) and contains
        // only separator characters, treat it as a still-forming separator so the
        // header does not flash raw for the frame between the header's newline and
        // the separator's first dash.
        //
        // 日本語
        // 区切り行の最初の数文字は、まだダッシュの無い `|` や `| ` だけで届くことがある。これは
        // tableSeparatorRegex には一致しないが、区切り行の正しい「接頭辞」である。それが末尾の行（入力中）で、
        // 区切り行に使う文字だけから成るなら、作りかけの区切り行として扱う。こうすれば、ヘッダーの改行から
        // 区切り行の最初のダッシュまでの間のフレームで、ヘッダーが生のテキストとしてちらつかない。
        const looksLikeSeparatorPrefix =
          lineAfterHeader !== undefined &&
          lineAfterHeader.includes('|') &&
          /^[\s|:-]*$/.test(lineAfterHeader);
        let couldStillBeTable =
          lineAfterHeader === undefined ||
          tableSeparatorRegex.test(lineAfterHeader) ||
          (separatorIsTrailing && looksLikeSeparatorPrefix);
        // A COMPLETE separator whose column count already differs from the header
        // will never become a valid table — the main parser treats it as plain
        // text — so release it instead of holding the run for the rest of the
        // stream. The catch: a separator is typed one group at a time and, BETWEEN
        // groups, momentarily ends with `|` at an intermediate count
        // (`| --- | --- |` on the way to seven columns). "Ends with `|`" alone
        // therefore does NOT mean "complete" while it is still streaming. A
        // streaming separator only ever GAINS columns, so treat it as a final
        // mismatch only when it can no longer become valid: it OVERSHOT the
        // header's column count, or a further line has already committed it (it is
        // not the trailing line, so it will not grow). While it is the trailing
        // line and still short of the header, keep holding — releasing there makes
        // the header flash as raw `| … |` text on every closed-group frame.
        //
        // 日本語
        // 列数がすでにヘッダーと異なる「完成した」区切り行は決して正しい表にならない（メインのパーサーは
        // プレーンテキストとして扱う）ので、ストリーミングの残りの間ずっと保留せずに表示する。ただし注意点がある。
        // 区切り行は 1 グループずつ入力されるため、グループの合間では途中の列数で一時的に `|` で終わる
        // （7 列に向かう途中の `| --- | --- |` など）。したがってストリーミング中は「`|` で終わる」だけでは
        // 「完成」を意味しない。ストリーミング中の区切り行は列が「増える」一方なので、もはや正しくなりえない
        // 場合だけ最終的な不一致とみなす。すなわち、ヘッダーの列数を「超えた」場合か、後続の行がすでに来て
        // 確定した場合（末尾の行ではないので、もう伸びない）である。末尾の行でまだヘッダーより列が少ない間は
        // 保留を続ける。そこで表示してしまうと、グループが閉じるフレームのたびにヘッダーが生の `| … |`
        // テキストとしてちらつく。
        if (
          couldStillBeTable &&
          lineAfterHeader !== undefined &&
          /\|\s*$/.test(lineAfterHeader)
        ) {
          const sepCols = splitMarkdownTableRow(lineAfterHeader).filter(
            (c) => c.length > 0,
          ).length;
          if (
            sepCols !== headerCells &&
            (sepCols > headerCells || !separatorIsTrailing)
          ) {
            couldStillBeTable = false;
          }
        }
        if (!hasMatchingSeparator && couldStillBeTable) {
          lines = lines.slice(0, start);
        }
      }
    }
  }

  // 【補足】ここからブロックの描画。contentBlocks に React 要素を順に積む。
  // codeBlockLanguageCounts / mathBlockIndex は /copy 番号の採番用で、先行部分のオフセットから始める
  // （new Map(既存の Map) でコピーし、props のオブジェクトを書き換えないようにする）。
  // lastLineEmpty は空行の連続を 1 つのスペーサーにまとめるためのフラグ。
  const contentBlocks: React.ReactNode[] = [];
  const codeBlockLanguageCounts = new Map(
    sourceCopyIndexOffsets?.codeBlockLanguageCounts,
  );
  let codeBlockIndex = 0;
  let mathBlockIndex = sourceCopyIndexOffsets?.mathBlockCount ?? 0;
  let lastLineEmpty = true;

  function addContentBlock(block: React.ReactNode) {
    contentBlocks.push(block);
    lastLineEmpty = false;
  }

  for (const block of parseInkMarkdownBlocks(
    lines,
    renderVisualBlocks,
    isPending,
  )) {
    // 【補足】atEnd は「ブロックがテキストの末尾で終わる（ストリーミング中ならまだ伸びる）」ことを示す。
    // 末尾のブロックには固定の key（'line-eof' など）を与え、行が増えて block.index が変わっても React が
    // 同じコンポーネントとして扱い、作り直さない（再マウントによるちらつきを防ぐ）ようにしている【推測】。
    // block.kind は判別可能ユニオンで、switch の各 case では block の型が絞り込まれる。
    const atEnd = block.index === lines.length;
    const key = `line-${block.index}`;
    switch (block.kind) {
      case 'code': {
        const { lang, startLine } = parseCodeFenceInfo(block.info);
        const normalizedLang = lang?.toLowerCase();
        let languageIndex = 0;
        if (normalizedLang) {
          languageIndex =
            (codeBlockLanguageCounts.get(normalizedLang) ?? 0) + 1;
          codeBlockLanguageCounts.set(normalizedLang, languageIndex);
        }
        codeBlockIndex += 1;
        addContentBlock(
          <RenderCodeBlock
            key={atEnd ? 'line-eof' : key}
            content={block.content}
            lang={lang}
            codeBlockIndex={codeBlockIndex}
            codeBlockLangIndex={languageIndex}
            originalCopyHint={copyHint}
            isPending={isPending}
            availableTerminalHeight={availableTerminalHeight}
            contentWidth={contentWidth}
            startLineNumber={startLine}
          />,
        );
        break;
      }
      case 'math':
        mathBlockIndex += 1;
        addContentBlock(
          <RenderMathBlock
            key={atEnd ? 'math-eof' : key}
            content={block.content}
            sourceCopyCommand={
              copyHint
                ? copyHint('latex', block.content)
                : `/copy latex ${mathBlockIndex}`
            }
            contentWidth={contentWidth}
            isPending={isPending}
            availableTerminalHeight={availableTerminalHeight}
          />,
        );
        break;
      case 'table':
        addContentBlock(
          <RenderTable
            key={`table-${contentBlocks.length}`}
            headers={block.headers}
            rows={block.rows}
            aligns={block.aligns}
            contentWidth={contentWidth}
            enableInlineMath={renderVisualBlocks}
            isPending={isPending}
            isFrontier={block.frontier}
            availableTerminalHeight={availableTerminalHeight}
          />,
        );
        break;
      case 'rule':
        addContentBlock(
          <Box key={key}>
            <Text dimColor>---</Text>
          </Box>,
        );
        break;
      case 'quote':
        addContentBlock(
          <RenderBlockquote
            key={key}
            quoteText={block.text}
            textColor={textColor}
            enableInlineMath={renderVisualBlocks}
          />,
        );
        break;
      case 'heading':
        addContentBlock(
          <Box key={key}>
            <Text
              bold={block.level <= 3}
              italic={block.level === 4}
              color={textColor}
            >
              <RenderInline
                text={block.text}
                textColor={textColor}
                enableInlineMath={renderVisualBlocks}
              />
            </Text>
          </Box>,
        );
        break;
      case 'list':
        addContentBlock(
          <RenderListItem
            key={key}
            itemText={block.text}
            ordered={block.ordered}
            marker={block.marker}
            indentation={block.indentation}
            checked={block.checked}
            textColor={textColor}
            renderVisualBlocks={renderVisualBlocks}
          />,
        );
        break;
      case 'text':
        if (block.text.trim().length === 0) {
          if (!lastLineEmpty) {
            contentBlocks.push(
              <Box key={`spacer-${block.index}`} height={EMPTY_LINE_HEIGHT} />,
            );
            lastLineEmpty = true;
          }
          break;
        }
        addContentBlock(
          <Box key={key}>
            <Text
              wrap="wrap"
              color={block.tableFallback ? undefined : textColor}
            >
              <RenderInline
                text={block.text}
                textColor={textColor}
                enableInlineMath={renderVisualBlocks}
              />
            </Text>
          </Box>,
        );
        break;
      // 【補足】`block satisfies never` は網羅性チェック。新しい kind が追加されて case が漏れると、
      // block の型が never でなくなりコンパイルエラーになる（Java の sealed + switch パターンに近い）。
      default:
        block satisfies never;
    }
  }

  // Safety-net clip: when the pending preview exceeds the rendered-height
  // budget, slice it to keep the live frame within the viewport. The clipping
  // still happens (prevents scroll-to-top lock), but we no longer show the
  // "... generating more ..." cue — incremental scrollback commit (PR #6170)
  // already streams content to <Static> in real-time, so clipped content is
  // not "delayed output" but rather "still streaming".
  //
  // For non-streaming callers that opted in via `enforceHeightBudget` (currently
  // the `exit_plan_mode` confirmation dialog), the tail is NOT still on its way
  // — the rest of the plan simply won't render. Show a dim, single-line cue so
  // the approver knows content was cut and cannot be tricked into approving a
  // plan whose dangerous steps sit past the budget. See #6867.
  //
  // 日本語
  // 安全網としての切り取り: ストリーミング中のプレビューが描画高さの予算を超えたら、ライブフレームが
  // 表示領域内に収まるよう切り詰める。切り詰め自体は行う（scroll-to-top lock を防ぐ）が、
  // 「... generating more ...」という表示はもう出さない。段階的なスクロールバック確定（PR #6170）が
  // すでに内容をリアルタイムで <Static> に流しているので、切り取られた内容は「遅れている出力」ではなく
  // 「まだストリーミング中」だからである。
  //
  // `enforceHeightBudget` で明示的に有効化した非ストリーミングの呼び出し元（現在は `exit_plan_mode` の
  // 確認ダイアログ）では、末尾はこれから届くわけではなく、計画の残りが単に描画されないだけである。
  // 薄い色の 1 行の表示を出し、承認者が内容の切り取りに気付けるようにし、予算の外に危険な手順を置いた
  // 計画を承認させられることがないようにする。#6867 を参照。
  if (showTruncationCue) {
    contentBlocks.push(
      <Text
        key={`truncation-cue-${contentBlocks.length}`}
        color={theme.text.secondary}
        wrap="truncate-end"
      >
        {`... ${droppedSourceLines} more line${droppedSourceLines === 1 ? '' : 's'} not shown (viewport too small) ...`}
      </Text>,
    );
  }
  return <>{contentBlocks}</>;
};

// Helper functions (adapted from static methods of MarkdownRenderer)
// 補助関数（MarkdownRenderer の static メソッドを移植したもの）
// 【補足】以下の各 RenderXxx コンポーネントは React.memo で包まれ、props が変わらなければ再描画を省く。

// 【補足】codeBlockIndex はこの Markdown テキスト内の全コードブロックでの通し番号（オフセットなし）、
// codeBlockLangIndex は同じ言語内での番号（先行部分のオフセット込み。言語指定なしなら 0）。Mermaid の `/copy mermaid N` ヒントに使う。
interface RenderCodeBlockProps {
  content: string[];
  lang: string | null;
  codeBlockIndex: number;
  codeBlockLangIndex: number;
  originalCopyHint?: OriginalCopyHint;
  isPending: boolean;
  availableTerminalHeight?: number;
  contentWidth: number;
  /** Gutter number for the first line; >1 when the block continues a block
   * that streaming split across commits (see splitFencedMarkdown).
   * 先頭行に表示する行番号。ストリーミングの確定処理で分割されたブロックの続きの場合は 1 より大きい
   * （splitFencedMarkdown を参照）。 */
  startLineNumber?: number;
}

const RenderCodeBlockInternal: React.FC<RenderCodeBlockProps> = ({
  content,
  lang,
  codeBlockIndex,
  codeBlockLangIndex,
  originalCopyHint,
  isPending,
  availableTerminalHeight,
  contentWidth,
  startLineNumber = 1,
}) => {
  const settings = useSettings();
  const { renderMode } = useRenderMode();
  // Below this many usable rows there is no room for a meaningful code
  // preview, so we fall back to the "... code is being written ..." notice.
  // 使える行数がこれ未満なら意味のあるコードのプレビューを出す余地がないので、
  // 「... code is being written ...」という案内に切り替える。
  const MIN_PREVIEW_LINES = 1;
  // One row of headroom below availableTerminalHeight. This used to also hold a
  // "... generating more ..." cue (removed with PR #6170's incremental commit),
  // so the reclaimed row now shows an extra code line at the same total height.
  //
  // 日本語
  // availableTerminalHeight の下に確保する 1 行の余裕。以前はここに「... generating more ...」の表示も
  // 入っていた（PR #6170 の段階的確定で削除）ので、空いた行には同じ合計の高さでコードを 1 行多く表示する。
  const RESERVED_LINES = 1;

  // 【補足】Mermaid 図（```mermaid）は描画モードが 'render' のときだけ図として描く。
  // ストリーミング中は未完成のソースを図にできないので、ソースのプレビューを表示する。
  if (lang?.toLowerCase() === 'mermaid' && renderMode === 'render') {
    if (isPending) {
      return (
        <RenderPendingMermaidBlock
          content={content}
          availableTerminalHeight={availableTerminalHeight}
          contentWidth={contentWidth}
        />
      );
    }

    return (
      <MermaidDiagram
        source={content.join('\n')}
        sourceCopyCommand={
          originalCopyHint
            ? originalCopyHint('mermaid', content)
            : `/copy mermaid ${codeBlockLangIndex || codeBlockIndex}`
        }
        isPending={isPending}
        availableTerminalHeight={availableTerminalHeight}
        contentWidth={contentWidth}
      />
    );
  }

  const fullContent = content.join('\n');

  // 【補足】ストリーミング中で高さの上限がある場合、収まらないコードは先頭から上限行数まで表示する
  // （確定後の通常表示では colorizeCode が末尾側を残して先頭を省略する点と異なる）。
  if (isPending && availableTerminalHeight !== undefined) {
    const MAX_CODE_LINES_WHEN_PENDING = Math.max(
      0,
      availableTerminalHeight - RESERVED_LINES,
    );

    if (content.length > MAX_CODE_LINES_WHEN_PENDING) {
      if (MAX_CODE_LINES_WHEN_PENDING < MIN_PREVIEW_LINES) {
        // Not enough space to even show a truncated preview meaningfully
        // 切り詰めたプレビューすら意味のある形で表示する余地がない
        return (
          <Box paddingLeft={CODE_BLOCK_PREFIX_PADDING}>
            <Text color={theme.text.secondary}>
              ... code is being written ...
            </Text>
          </Box>
        );
      }
      const truncatedContent = content.slice(0, MAX_CODE_LINES_WHEN_PENDING);
      const colorizedTruncatedCode = colorizeCode(
        truncatedContent.join('\n'),
        lang,
        availableTerminalHeight,
        contentWidth - CODE_BLOCK_PREFIX_PADDING,
        { settings, startLineNumber },
      );
      return (
        <Box paddingLeft={CODE_BLOCK_PREFIX_PADDING} flexDirection="column">
          {colorizedTruncatedCode}
        </Box>
      );
    }
  }

  const colorizedCode = colorizeCode(
    fullContent,
    lang,
    availableTerminalHeight,
    contentWidth - CODE_BLOCK_PREFIX_PADDING,
    { settings, startLineNumber },
  );

  return (
    <Box
      paddingLeft={CODE_BLOCK_PREFIX_PADDING}
      flexDirection="column"
      width={contentWidth}
      flexShrink={0}
    >
      {colorizedCode}
    </Box>
  );
};

const RenderCodeBlock = React.memo(RenderCodeBlockInternal);

interface RenderPendingMermaidBlockProps {
  content: string[];
  availableTerminalHeight?: number;
  contentWidth: number;
}

const RenderPendingMermaidBlockInternal: React.FC<
  RenderPendingMermaidBlockProps
> = ({ content, availableTerminalHeight, contentWidth }) => {
  // Reserve one row for the "Mermaid diagram is being written..." header. The
  // second reserved row used to hold a "... generating more ..." cue (removed
  // with PR #6170); reclaiming it shows an extra preview line at the same height.
  //
  // 日本語
  // 「Mermaid diagram is being written...」の見出し用に 1 行確保する。2 行目の確保分は以前
  // 「... generating more ...」の表示に使っていた（PR #6170 で削除）。それを取り戻し、同じ高さで
  // プレビューを 1 行多く表示する。
  // 【補足】高さの上限が分からない場合は 6 行まで表示する。
  const maxPreviewLines =
    availableTerminalHeight === undefined
      ? 6
      : Math.max(0, availableTerminalHeight - 1);
  const previewLines = content.slice(0, maxPreviewLines);
  return (
    <Box
      paddingLeft={CODE_BLOCK_PREFIX_PADDING}
      flexDirection="column"
      width={contentWidth}
      flexShrink={0}
    >
      <Text color={theme.text.accent}>Mermaid diagram is being written...</Text>
      {previewLines.map((line, index) => (
        <Text key={index} color={theme.text.secondary} wrap="truncate-end">
          {line || ' '}
        </Text>
      ))}
    </Box>
  );
};

const RenderPendingMermaidBlock = React.memo(RenderPendingMermaidBlockInternal);

interface RenderMathBlockProps {
  content: string[];
  sourceCopyCommand?: string;
  contentWidth: number;
  isPending: boolean;
  availableTerminalHeight?: number;
}

const RenderMathBlockInternal: React.FC<RenderMathBlockProps> = ({
  content,
  sourceCopyCommand,
  contentWidth,
  isPending,
  availableTerminalHeight,
}) => {
  const title = sourceCopyCommand
    ? `LaTeX block · source: ${sourceCopyCommand}`
    : 'LaTeX block';
  // One row for the "LaTeX block · source:" header plus one row of headroom.
  // The third row used to hold a "... generating more ..." cue (removed with PR
  // #6170); reclaiming it shows an extra preview line at the same total height.
  //
  // 日本語
  // 「LaTeX block · source:」の見出しに 1 行、余裕に 1 行。3 行目は以前「... generating more ...」の
  // 表示に使っていた（PR #6170 で削除）。それを取り戻し、同じ合計の高さでプレビューを 1 行多く表示する。
  // 【補足】ストリーミング中に収まらない場合は LaTeX ソースのまま表示し、それ以外は
  // renderInlineLatex() で Unicode の数式記号に変換して表示する（複数行は空白で連結）。
  const RESERVED_LINES = 2;
  if (isPending && availableTerminalHeight !== undefined) {
    const maxPreviewLines = Math.max(
      0,
      availableTerminalHeight - RESERVED_LINES,
    );
    if (content.length > maxPreviewLines) {
      const previewLines = content.slice(0, maxPreviewLines);
      return (
        <Box
          paddingLeft={MATH_BLOCK_PREFIX_PADDING}
          flexDirection="column"
          width={contentWidth}
          flexShrink={0}
        >
          <Text bold color={theme.text.accent}>
            {title}
          </Text>
          {previewLines.map((line, index) => (
            <Text key={index} color={theme.text.secondary} wrap="truncate-end">
              {line || ' '}
            </Text>
          ))}
        </Box>
      );
    }
  }

  const rendered = renderInlineLatex(content.join(' '));
  return (
    <Box
      paddingLeft={MATH_BLOCK_PREFIX_PADDING}
      flexDirection="column"
      width={contentWidth}
      flexShrink={0}
    >
      <Text bold color={theme.text.accent}>
        {title}
      </Text>
      <Text color={theme.text.accent} wrap="wrap">
        {rendered}
      </Text>
    </Box>
  );
};

const RenderMathBlock = React.memo(RenderMathBlockInternal);

interface RenderBlockquoteProps {
  quoteText: string;
  textColor?: string;
  enableInlineMath?: boolean;
}

const RenderBlockquoteInternal: React.FC<RenderBlockquoteProps> = ({
  quoteText,
  textColor = theme.text.primary,
  enableInlineMath = true,
}) => (
  <Box paddingLeft={BLOCKQUOTE_PREFIX_PADDING} flexDirection="row">
    <Text color={theme.text.secondary}>│ </Text>
    <Box flexGrow={LIST_ITEM_TEXT_FLEX_GROW}>
      <Text wrap="wrap" color={textColor} italic>
        <RenderInline
          text={quoteText}
          textColor={textColor}
          enableInlineMath={enableInlineMath}
        />
      </Text>
    </Box>
  </Box>
);

const RenderBlockquote = React.memo(RenderBlockquoteInternal);

interface RenderListItemProps {
  itemText: string;
  ordered: boolean;
  marker: string;
  indentation: number;
  checked?: boolean;
  textColor?: string;
  renderVisualBlocks?: boolean;
}

const RenderListItemInternal: React.FC<RenderListItemProps> = ({
  itemText,
  ordered,
  marker,
  indentation,
  checked,
  textColor = theme.text.primary,
  renderVisualBlocks = true,
}) => {
  // 【補足】リスト項目の先頭記号を決める。チェックボックス（- [x] / - [ ]）なら ✓ か空の丸、
  // 番号付きなら「1. 」、それ以外は元の記号（- や *）。記号の表示幅を測って固定幅の Box に入れ、
  // 本文が折り返しても記号の右側でそろうようにする（ぶら下げインデント）。
  const prefix =
    checked !== undefined
      ? `${checked ? '✓' : ICON.CIRCLE_EMPTY} `
      : ordered
        ? `${marker}. `
        : `${marker} `;
  const prefixWidth = stringWidth(prefix);

  return (
    <Box
      paddingLeft={indentation + LIST_ITEM_PREFIX_PADDING}
      flexDirection="row"
    >
      <Box width={prefixWidth}>
        <Text color={textColor}>{prefix}</Text>
      </Box>
      <Box flexGrow={LIST_ITEM_TEXT_FLEX_GROW}>
        <Text wrap="wrap" color={textColor}>
          <RenderInline
            text={itemText}
            textColor={textColor}
            enableInlineMath={renderVisualBlocks}
          />
        </Text>
      </Box>
    </Box>
  );
};

const RenderListItem = React.memo(RenderListItemInternal);

interface RenderTableProps {
  headers: string[];
  rows: string[][];
  contentWidth: number;
  aligns?: ColumnAlign[];
  enableInlineMath?: boolean;
  /** True while the whole message is still streaming — drives the height clamp. （メッセージ全体がまだストリーミング中なら true。高さ制限の有無を決める。） */
  isPending?: boolean;
  /**
   * True only for the table at the streaming frontier (end of content, may still
   * gain rows). A completed mid-content table passes false so its format is
   * decided from all rows and does not flip when the message commits. Defaults
   * true so a bare RenderTable behaves like the frontier.
   *
   * 日本語
   * ストリーミングの最前線（内容の末尾にあり、まだ行が増えうる）の表の場合だけ true。内容の途中にある
   * 完成済みの表は false を渡し、全行から表示形式を決めて、メッセージ確定時に形式が切り替わらないようにする。
   * 既定値は true で、単独で使った RenderTable は最前線の表として振る舞う。
   */
  isFrontier?: boolean;
  availableTerminalHeight?: number;
}

const RenderTableInternal: React.FC<RenderTableProps> = ({
  headers,
  rows,
  contentWidth,
  aligns,
  enableInlineMath = false,
  isPending = false,
  isFrontier = true,
  availableTerminalHeight,
}) => {
  // The height clamp tracks whether the MESSAGE is streaming (overflow can grow
  // on any tick). The format anchor tracks whether THIS TABLE is still streaming
  // — only the frontier table anchors its format to the first row; a completed
  // mid-content table measures all rows. Keeping the clamp on isPending (not
  // isFrontier) means a mid-content table is still bounded, so the estimator's
  // clamped cost still matches the render and cannot under-estimate.
  //
  // 日本語
  // 高さ制限は「メッセージ」がストリーミング中かどうかに従う（どの更新でもはみ出しが増えうるため）。
  // 表示形式の固定（anchor）は「この表」がストリーミング中かどうかに従う。最前線の表だけが最初の行で形式を
  // 固定し、内容の途中にある完成済みの表は全行を測る。制限を isFrontier ではなく isPending に基づかせることで、
  // 途中の表にも上限がかかり、見積もり側（fitPendingSlice）の制限後のコストが描画と一致し、過小評価しない。
  const maxHeight =
    isPending && availableTerminalHeight !== undefined
      ? Math.max(2, availableTerminalHeight - TABLE_PENDING_RESERVED_ROWS)
      : undefined;
  return (
    <TableRenderer
      headers={headers}
      rows={rows}
      contentWidth={contentWidth}
      aligns={aligns}
      enableInlineMath={enableInlineMath}
      isStreaming={isPending && isFrontier}
      maxHeight={maxHeight}
    />
  );
};

const RenderTable = React.memo(RenderTableInternal);

// 【補足】外部に公開するのは memo 化した版。text や isPending などの props が変わらない限り、
// 親の再描画（ストリーミング中は頻繁）でも Markdown の再解析を行わない。
export const MarkdownDisplay = React.memo(MarkdownDisplayInternal);
