/* eslint-disable react/no-unknown-property */
/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */
/** @jsxImportSource @opentui/react */

/**
 * Shared message-rendering helpers for the OpenTUI backend, aligned with the
 * original ink rendering semantics (packages/cli/src/ui/components/
 * HistoryItemDisplay.tsx → UserMessage / AssistantMessage / ThinkMessage /
 * ToolMessage). The ink components render:
 *
 *  - user turns as `> text` in theme.text.accent;
 *  - assistant turns behind a `◆` (ICON.DIAMOND) accent prefix with a
 *    markdown body;
 *  - thinking turns as dim-italic `∵`/`∴` (BECAUSE/THEREFORE) lines that
 *    collapse to a one-line hint when done;
 *  - tool turns with a fixed-width TOOL_STATUS glyph (✓/o/⊷/?/-/x) colored by
 *    status, a bold tool name and a dim description, result below.
 *
 * The pure `*-Meta` helpers below compute the exact glyph/color/label the ink
 * components produce so they can be unit-tested; TodoRows and AnsiRows are
 * the shared sub-renderers the backend's tool cards embed.
 *
 * 日本語
 * OpenTUI バックエンド共通のメッセージ描画ヘルパー。元の Ink 版の描画仕様
 * （packages/cli/src/ui/components/HistoryItemDisplay.tsx → UserMessage / AssistantMessage /
 * ThinkMessage / ToolMessage）に合わせている。Ink のコンポーネントは次のように描画する:
 *
 *  - ユーザーのターン: theme.text.accent 色で `> text`
 *  - アシスタントのターン: アクセント色の `◆`（ICON.DIAMOND）の後ろに Markdown 本文
 *  - 思考（thinking）のターン: 暗色・斜体の `∵`/`∴`（BECAUSE/THEREFORE）行。完了すると
 *    1 行のヒントに折りたたまれる
 *  - ツールのターン: 状態ごとに色分けされた固定幅の TOOL_STATUS 記号（✓/o/⊷/?/-/x）、
 *    太字のツール名、暗色の説明、その下に結果
 *
 * 下にある純粋関数の `*-Meta` ヘルパーは、Ink のコンポーネントが出すのと全く同じ記号・色・ラベルを
 * 計算するので単体テストできる。TodoRows と AnsiRows は、バックエンドのツールカードが埋め込む
 * 共通のサブレンダラー。
 */
// 【補足】このファイルの役割: 主な利用元は transcript-view.tsx（トランスクリプト＝会話履歴の描画）と
// dialogs-confirm.tsx（ツール実行確認ダイアログ）。内容は大きく 3 種類:
//  1) 行数・表示幅の計算（tailWindow / headWindowPhysical / pendingCardMaxRows など）
//     — 画面に収まるよう長い出力を切り詰める
//  2) ツールカードの表示名・説明・状態記号の決定（toolCardName / toolCardDescription / toolStatusMeta）
//  3) 小さな描画コンポーネント（TodoRows / AnsiRows）
// 「論理行」は改行区切りの 1 行、「物理行」はターミナル幅で折り返された後の実際の表示行を指す。
// 表示幅は UTF-16 の文字数ではなく、全角文字を 2 列と数える表示列数（getCachedStringWidth）で測る。

import { C } from './theme.js';
import { TOOL_DISPLAY_BY_NAME } from '../utils/tool-display-map.js';
import { ICON, TOOL_STATUS } from '../constants.js';
import {
  getCachedStringWidth,
  sanitizeMultilineForDisplay,
  toCodePoints,
} from '../utils/textUtils.js';
import { formatMemoryUsage } from '../utils/formatters.js';
import { formatDuration } from '../utils/displayUtils.js';
import type { AnsiToken } from '@qwen-code/qwen-code-core';
import type { LiveToolItem } from './live-session-model.js';
import type { TodoItem } from '../components/TodoDisplay.js';

/** Width the ink ToolStatusIndicator reserves for the glyph column. （Ink の ToolStatusIndicator が状態記号の列として確保する幅） */
export const STATUS_INDICATOR_WIDTH = 2;

/**
 * Theme-aware mouse-selection colors. OpenTUI's default invert fallback
 * (selection bg = cell fg, fg = black) is unreadable on light themes, so
 * every selectable text/code renderable gets explicit colors.
 *
 * 日本語
 * テーマに応じたマウス選択時の色。OpenTUI 既定の反転フォールバック（選択背景 = セルの文字色、
 * 文字色 = 黒）はライトテーマでは読めないため、選択可能なテキスト/コードの描画要素すべてに
 * 明示的な色を与える。
 * 【補足】JSX で `{...selectionProps()}` とスプレッドして使う。関数にしているのはテーマ切替後の色を読むため。
 */
export const selectionProps = () => ({
  selectionBg: C.selectionBg,
  selectionFg: C.selectionFg,
});

/** TextAttributes bitmask (1 << 7) for the canceled strikethrough. （取り消し線用の TextAttributes ビットマスク（1 << 7）） */
const STRIKETHROUGH_ATTR = 128;

/** ink TodoDisplay STATUS_ICONS (components/TodoDisplay.tsx). （Ink の TodoDisplay の STATUS_ICONS と同じ対応表） */
// 【補足】`as const` は値をリテラル型・読み取り専用として固定する TypeScript 構文（Java の final より強く、型も確定する）。
const TODO_STATUS_ICONS = {
  pending: ICON.CIRCLE_EMPTY,
  in_progress: ICON.CIRCLE_LEFT_HALF,
  completed: ICON.CIRCLE_FILLED,
} as const;

/** ink ToolMessage MAXIMUM_RESULT_DISPLAY_CHARACTERS. （Ink の ToolMessage の MAXIMUM_RESULT_DISPLAY_CHARACTERS と同値） */
export const MAX_RESULT_DISPLAY_CHARACTERS = 1000000;

/** ink AppContainer staticAreaMaxItemHeight: max(terminalHeight * 4, 100). （Ink の AppContainer の staticAreaMaxItemHeight と同じ式: max(ターミナル高さ × 4, 100)） */
// 【補足】履歴 1 項目に許す最大行数。これを超える出力は tailWindow 等で切り詰められる。
export function maxHistoryItemRows(terminalHeight: number): number {
  return Math.max(Math.floor(terminalHeight) * 4, 100);
}

/** ink StringResultRenderer: over-long results keep the trailing content. （Ink の StringResultRenderer と同じく、長すぎる結果は末尾側の内容を残す） */
export function truncateResultDisplayChars(text: string): string {
  return text.length > MAX_RESULT_DISPLAY_CHARACTERS
    ? '...' + text.slice(-MAX_RESULT_DISPLAY_CHARACTERS)
    : text;
}

export interface TailWindow<T> {
  visible: readonly T[];
  hiddenCount: number;
}

/**
 * ink MaxSizedBox (overflowDirection 'top') parity: an item taller than
 * `maxRows` keeps its LAST maxRows-1 rows; the hidden head is summarized by
 * a `... first N lines hidden ...` indicator (hiddenLinesLabel).
 *
 * 日本語
 * Ink の MaxSizedBox（overflowDirection 'top'）と同等: `maxRows` より高い項目は最後の maxRows-1 行を
 * 残し、隠れた先頭部分は `... first N lines hidden ...` 表示（hiddenLinesLabel）で要約する。
 * 【補足】1 行分を「隠れた行数」表示に使うため、見える内容は maxRows-1 行になる。maxRows は最低 2 に丸める。
 * `<T>` はジェネリクス（Java の型パラメータと同じ）で、文字列行にも ANSI トークン行にも使える。
 */
export function tailWindow<T>(
  lines: readonly T[],
  maxRows: number,
): TailWindow<T> {
  const target = Math.max(Math.round(maxRows), 2);
  if (lines.length <= target) return { visible: lines, hiddenCount: 0 };
  const visibleContentHeight = target - 1;
  return {
    visible: lines.slice(lines.length - visibleContentHeight),
    hiddenCount: lines.length - visibleContentHeight,
  };
}

/** ink MaxSizedBox hidden-lines indicator text. （Ink の MaxSizedBox の「隠れた行」表示テキスト） */
export function hiddenLinesLabel(hiddenCount: number): string {
  return `... first ${hiddenCount} line${hiddenCount === 1 ? '' : 's'} hidden ...`;
}

/** Physical rows a logical row occupies when soft-wrapped to `cols` columns. （論理行 1 行を `cols` 列で折り返したときに占める物理行数） */
function physicalRowCount(row: string, cols: number): number {
  return Math.max(1, Math.ceil(getCachedStringWidth(row) / cols));
}

/** Cuts a row to `maxCols` display columns without splitting a surrogate pair. （サロゲートペアを分断せずに、行を `maxCols` 表示列ぶんに切り詰める） */
// 【補足】side='head' なら先頭から、'tail' なら末尾から（逆順に走査して最後に戻す）コードポイント単位で詰める。
function sliceRowToWidth(
  row: string,
  maxCols: number,
  side: 'head' | 'tail',
): string {
  const points = toCodePoints(row);
  const ordered = side === 'head' ? points : [...points].reverse();
  let used = 0;
  let taken = 0;
  for (const cp of ordered) {
    const cpWidth = getCachedStringWidth(cp);
    if (used + cpWidth > maxCols) break;
    used += cpWidth;
    taken += 1;
  }
  const kept = ordered.slice(0, taken);
  return (side === 'tail' ? kept.reverse() : kept).join('');
}

/**
 * Physical-height head window (ink MaxSizedBox overflowDirection 'bottom'
 * parity): the cap counts WRAPPED rows at width - 2 display columns (not
 * UTF-16 code units — wide-character bodies would otherwise be undercounted
 * ~2x and silently never engage the cap), because a
 * single logical row — e.g. a JSON.stringify'd confirmation payload — can
 * wrap to dozens of physical rows that a logical-row window never bounds.
 * An over-budget tail logical row is sliced to its head display columns; the
 * hidden tail is summarized by hiddenTailLinesLabel.
 *
 * 日本語
 * 物理的な高さに基づく先頭ウィンドウ（Ink の MaxSizedBox overflowDirection 'bottom' と同等）。
 * 上限は width - 2 表示列で折り返した後の行数で数える（UTF-16 のコード単位で数えると全角文字の
 * 本文が約半分に過小評価され、上限が黙って一切効かなくなる）。理由は、論理行 1 行
 * （例: JSON.stringify した確認用ペイロード）が数十の物理行に折り返されることがあり、論理行単位の
 * ウィンドウではそれを抑えられないため。予算を超える最後の論理行は先頭側の表示列だけに切り詰め、
 * 隠れた末尾は hiddenTailLinesLabel で要約する。
 * 【補足】呼び出し元は dialogs-confirm.tsx（確認ダイアログの折りたたみ表示）。
 * 予算は maxRows-1 行（1 行は「last N lines hidden」表示用）。
 */
export function headWindowPhysical(
  rows: readonly string[],
  width: number,
  maxRows: number,
): { visible: string[]; hiddenRows: number } {
  const cols = Math.max(width - 2, 10);
  const height = (row: string) => physicalRowCount(row, cols);
  const total = rows.reduce((sum, row) => sum + height(row), 0);
  if (total <= maxRows) return { visible: [...rows], hiddenRows: 0 };
  const budget = Math.max(maxRows - 1, 1);
  const visible: string[] = [];
  let used = 0;
  for (const row of rows) {
    const h = height(row);
    if (used + h <= budget) {
      visible.push(row);
      used += h;
      continue;
    }
    const remaining = budget - used;
    if (remaining > 0) {
      visible.push(sliceRowToWidth(row, remaining * cols, 'head'));
      used = budget;
    }
    break;
  }
  return { visible, hiddenRows: Math.max(total - used, 1) };
}

/** ink MaxSizedBox bottom-overflow hidden-tail indicator text. （Ink の MaxSizedBox で下側があふれた場合の「末尾が隠れている」表示テキスト） */
export function hiddenTailLinesLabel(hiddenCount: number): string {
  return `... last ${hiddenCount} line${hiddenCount === 1 ? '' : 's'} hidden ...`;
}

/**
 * Physical-height tail window — the expand-side mirror of headWindowPhysical:
 * keeps the LAST rows whose wrapped height fits the budget, slicing an
 * over-budget head logical row to its tail characters. OpenTUI paints a
 * fixed alt-screen viewport, so an expanded dialog body taller than the
 * screen must surface its tail (where the content ends) instead of letting
 * the screen clip it away.
 *
 * 日本語
 * 物理的な高さに基づく末尾ウィンドウ。headWindowPhysical の展開（expand）側の鏡像で、折り返し後の
 * 高さが予算に収まる最後の行群を残し、予算を超える先頭側の論理行は末尾側の文字だけに切り詰める。
 * OpenTUI は固定の代替スクリーン（alt-screen）のビューポートに描画するため、画面より高い展開済み
 * ダイアログ本文は、画面に切り取られるのではなく末尾（内容が終わる位置）を見せる必要がある。
 * 【補足】こちらは予算 = maxRows（隠れ行表示の分を差し引かない）。呼び出し元は dialogs-confirm.tsx。
 */
export function tailWindowPhysical(
  rows: readonly string[],
  width: number,
  maxRows: number,
): { visible: string[]; hiddenRows: number } {
  const cols = Math.max(width - 2, 10);
  const height = (row: string) => physicalRowCount(row, cols);
  const total = rows.reduce((sum, row) => sum + height(row), 0);
  if (total <= maxRows) return { visible: [...rows], hiddenRows: 0 };
  const budget = Math.max(maxRows, 1);
  const visible: string[] = [];
  let used = 0;
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const row = rows[i];
    const h = height(row);
    if (used + h <= budget) {
      visible.unshift(row);
      used += h;
      continue;
    }
    const remaining = budget - used;
    if (remaining > 0) {
      visible.unshift(sliceRowToWidth(row, remaining * cols, 'tail'));
      used = budget;
    }
    break;
  }
  return { visible, hiddenRows: Math.max(total - used, 1) };
}

/**
 * Row budget for a tool card's inline description. Ink bounds an over-tall
 * card through the static-area height distribution (MaxSizedBox); OpenTUI
 * caps the description head here until that distribution exists — without it
 * an MCP tool's whole args JSON (one logical row wrapping to dozens of
 * physical rows) floods the transcript column.
 *
 * 日本語
 * ツールカードのインライン説明に割り当てる行数。Ink では背の高すぎるカードを静的領域の高さ配分
 * （MaxSizedBox）で抑えるが、OpenTUI ではその配分が実装されるまでの間ここで説明の先頭部分を制限する。
 * これが無いと、MCP ツールの引数 JSON 全体（数十の物理行に折り返される論理行 1 行）が
 * トランスクリプト列を埋め尽くしてしまう。
 */
export const TOOL_CARD_DESCRIPTION_ROWS = 5;

/**
 * Rows reserved below a pending tool card so the inline confirmation's
 * COLLAPSED body (padding + body margins + question + 20-row body +
 * hidden-tail and ctrl-s labels + outcome list + waiting row ≈ 33 rows)
 * still ends inside the viewport. Excludes any payload the confirmation only
 * reveals on ctrl-s expansion — that bound lives in pendingCardMaxRows.
 *
 * 日本語
 * 確認待ち（pending）のツールカードの下に確保する行数。インライン確認の折りたたみ時の本文
 * （パディング + 本文の余白 + 質問 + 20 行の本文 + 末尾隠れ表示と ctrl-s ラベル + 選択肢リスト +
 * 待機行 ≈ 33 行）がビューポート内に収まるようにする。ctrl-s で展開したときだけ見えるペイロードは
 * 含まない（その上限は pendingCardMaxRows 側で扱う）。
 */
export const PENDING_CARD_VIEWPORT_RESERVE_ROWS = 43;

/**
 * Rows a pending card's expanded confirmation does not own. Above the card's
 * description rows: the banner (6), the startup notices a fresh session shows
 * (≈ 3), the prompt echo with its turn margin (2), and the card's own
 * hidden-tail row (1) — the awaiting marker is inline on the card row. In the
 * confirmation itself, around the body: the question row (1), the outcome list
 * (2), and the waiting row the loading indicator takes (1). The sum (≈ 16) is
 * padded to 18 against notice timing; the frame border, title and footer hint
 * an earlier revision reserved are gone with the bordered dialog. 80 rows is
 * the viewport that bounds this: the expanded tail plus the outcome list must
 * end above the bottom edge (mem0 e2e regression).
 *
 * 日本語
 * 確認待ちカードの展開済み確認表示が使えない（他の要素が占める）行数。カードの説明行より上には、
 * バナー（6）、新規セッションで表示される起動時の通知（≈ 3）、ターン余白付きのプロンプトのエコー（2）、
 * カード自身の末尾隠れ表示行（1）がある（確認待ちマーカーはカード行にインライン表示）。
 * 確認表示の本文の周囲には、質問行（1）、選択肢リスト（2）、ローディング表示が使う待機行（1）がある。
 * 合計（≈ 16）に通知の表示タイミングのずれを見込んで 18 としている。以前の版で確保していた
 * フレームの枠線・タイトル・フッターのヒントは、枠付きダイアログの廃止とともに無くなった。
 * これを制約するのは 80 行のビューポートで、展開された末尾と選択肢リストが下端より上で
 * 終わる必要がある（mem0 の E2E 回帰テスト）。
 */
export const DIALOG_EXPANDED_RESERVE_ROWS = 18;

/**
 * Measured at a 110-column terminal the card's flex row gives the
 * description ~79 of the 108 columns capToolCardDescription budgets with
 * (the name column takes the rest), so a budget of B rows renders about
 * B / 0.73 rows. Budgeting at 0.7 keeps the estimate on the safe side of
 * that inflation across plausible name lengths.
 *
 * 日本語
 * 110 列のターミナルで実測すると、capToolCardDescription が予算計算に使う 108 列のうち、カードの
 * flex 行が説明に割り当てるのは約 79 列（残りは名前の列）だった。そのため B 行の予算は実際には
 * 約 B / 0.73 行で描画される。0.7 で見積もることで、ありそうな名前の長さ全般でこの膨張に対して
 * 安全側の見積もりになる。
 */
const CARD_DESC_WRAP_RATIO = 0.7;

/**
 * Description budget for a pending tool card, bounded three ways: never
 * past the ink-parity history cap, never so tall that the confirmation
 * dialog's collapsed body overflows the viewport, and — when the payload
 * is wide enough that the dialog will render it expanded (hook-forced
 * confirmations duplicate the card's description) — shrunk so the expanded
 * body plus chrome still fits. `descriptionWidth` is the display width of
 * the text the card would print; short terminals fall back to the settled
 * cap.
 *
 * 日本語
 * 確認待ちツールカードの説明に割り当てる行数の予算。3 つの上限で制限する:
 *  1) Ink 互換の履歴項目の上限（maxHistoryItemRows）を超えない
 *  2) 確認ダイアログの折りたたみ本文がビューポートからあふれるほど高くしない
 *  3) ペイロードが広くダイアログが展開表示される場合（フックが強制する確認ではカードの説明が
 *     重複表示される）は、展開本文と周辺 UI（chrome）がまだ収まるよう縮める
 * `descriptionWidth` はカードが表示するテキストの表示幅。背の低いターミナルでは確定済みの
 * 上限（TOOL_CARD_DESCRIPTION_ROWS）にフォールバックする。
 * 【補足】外側の Math.max により、どの上限が小さくても最低 TOOL_CARD_DESCRIPTION_ROWS（5 行）は確保される。
 * 呼び出し元は transcript-view.tsx。
 */
export function pendingCardMaxRows(
  terminalHeight: number,
  descriptionWidth: number,
  width: number,
): number {
  const h = Math.floor(terminalHeight);
  const payloadRows = Math.ceil(
    descriptionWidth / Math.max(width - STATUS_INDICATOR_WIDTH, 10),
  );
  return Math.max(
    TOOL_CARD_DESCRIPTION_ROWS,
    Math.min(
      maxHistoryItemRows(terminalHeight),
      h - PENDING_CARD_VIEWPORT_RESERVE_ROWS,
      Math.floor(
        (h - DIALOG_EXPANDED_RESERVE_ROWS - payloadRows) * CARD_DESC_WRAP_RATIO,
      ),
    ),
  );
}

/**
 * Keeps the head of a description that would wrap past `maxRows` at the
 * given width; the hidden tail is summarized by hiddenTailLinesLabel. Rows
 * are measured in terminal display columns (not UTF-16 code units) so
 * wide-character payloads engage the cap (name + description wrap inside
 * width - STATUS_INDICATOR_WIDTH columns).
 *
 * 日本語
 * 指定幅で `maxRows` 行を超えて折り返しそうな説明は先頭部分だけを残し、隠れた末尾は
 * hiddenTailLinesLabel で要約する。行は（UTF-16 のコード単位ではなく）ターミナルの表示列で測るので、
 * 全角文字のペイロードでも上限が効く（名前 + 説明は width - STATUS_INDICATOR_WIDTH 列の中で折り返す）。
 * 【補足】戻り値の hiddenRows は隠れた行数で、呼び出し側（transcript-view.tsx）がラベル表示に使う。
 */
export function capToolCardDescription(
  description: string,
  name: string,
  width: number,
  maxRows: number,
): { description: string; hiddenRows: number } {
  const cols = Math.max(width - STATUS_INDICATOR_WIDTH, 10);
  const nameCols = getCachedStringWidth(name) + 1;
  const rows = Math.ceil((nameCols + getCachedStringWidth(description)) / cols);
  if (rows <= maxRows) return { description, hiddenRows: 0 };
  const descRows = Math.max(maxRows - 1, 1);
  const visibleCols = Math.max(descRows * cols - nameCols, 0);
  return {
    description: sliceRowToWidth(description, visibleCols, 'head'),
    hiddenRows: Math.max(rows - descRows, 1),
  };
}

/**
 * Tool-card naming/status parity with the original ToolMessage: a card line
 * is `{glyph} {DisplayName} {description}`, where the display name comes
 * from the shared internal-name → display-name map
 * (`run_shell_command` → `Shell`, ui/utils/tool-display-map.ts) and the
 * description reproduces the tool invocation's own `getDescription()` — a
 * shell card renders `echo PARITY-OK (Echo PARITY-OK)`. The status glyph
 * alone carries the outcome; the original appends no `· ok` / `· skipped`
 * suffix, so generic summaries are suppressed (custom ones like a line
 * count stay).
 *
 * 日本語
 * ツールカードの名前・状態表示を元の ToolMessage に合わせる。カードの行は
 * `{記号} {表示名} {説明}` の形式で、表示名は共通の「内部名 → 表示名」対応表
 * （`run_shell_command` → `Shell`、ui/utils/tool-display-map.ts）から取り、説明はツール呼び出し自身の
 * `getDescription()` を再現する — シェルのカードなら `echo PARITY-OK (Echo PARITY-OK)` と表示される。
 * 結果は状態記号だけで表し、元の実装は `· ok` / `· skipped` のような接尾辞を付けないため、汎用的な
 * 要約は表示しない（行数のような独自の要約は残す）。
 * 【補足】対応表に無い名前（MCP ツールなど）は内部名をそのまま表示する（`??` は null/undefined のときだけ右辺を使う）。
 */
export function toolCardName(rawName: string): string {
  return TOOL_DISPLAY_BY_NAME[rawName] ?? rawName;
}

/** Tool summaries that carry no information beyond the status glyph. （状態記号以上の情報を持たないツール要約の一覧） */
export const GENERIC_TOOL_SUMMARIES: ReadonlySet<string> = new Set([
  'ok',
  'error',
  'cancelled',
  'canceled',
  'interrupted',
  'skipped',
]);

// 【補足】完了済みで、かつ汎用的でない要約があるときだけ ` · 要約` 接尾辞を返す（それ以外は空文字）。
export function toolCardSummarySuffix(
  done: boolean,
  summary: string | undefined,
): string {
  if (!done || !summary || GENERIC_TOOL_SUMMARIES.has(summary)) return '';
  return ` · ${summary}`;
}

/**
 * Reconstructs the invocation description from the tool-call args for
 * streams that carry no scheduler invocation (scripted/demo replay): parity
 * of the common getDescription() shapes for the built-in tools. Live
 * sessions instead carry the real description (tool-description event) and
 * never read this fallback.
 *
 * 日本語
 * スケジューラーの呼び出し情報を持たないストリーム（スクリプト化された再生 / デモ再生）向けに、
 * ツール呼び出しの引数から呼び出し説明を再構成する。組み込みツールのよくある getDescription() の
 * 形を再現する。ライブのセッションは本物の説明（tool-description イベント）を持っているので、
 * このフォールバックは読まない。
 * 【注意: 実装との差異】この JSDoc は直下の toolCardText ではなく、その次の toolCardDescription の説明。
 * 間に toolCardText が挟まったため位置がずれている。
 */
/** One-line, sanitized card text: fold newlines, then neutralize ANSI
 * sequences and bare control bytes (model-controlled args must not reach
 * the terminal raw).
 * （1 行化・無害化したカード用テキスト: 改行を空白に畳み、ANSI エスケープシーケンスや裸の制御バイトを
 * 無効化する。モデルが制御する引数を生のままターミナルに届けてはならないため。） */
// 【補足】セキュリティ上の意味: LLM が生成した引数に端末制御シーケンスが含まれていても、
// 画面表示を乗っ取られないようにする。
export function toolCardText(v: string): string {
  return sanitizeMultilineForDisplay(v.replace(/\s*\n\s*/g, ' ').trim());
}

// 【補足】上の「Reconstructs the invocation description…」の JSDoc がこの関数の説明。
// args は JSON 文字列。パースに失敗したら空文字を返す。ツール名ごとに主要な引数
// （シェルなら command と description、ファイル系なら file_path 等）を 1 行にして返す。
// 呼び出し元は transcript-view.tsx。
export function toolCardDescription(rawName: string, args?: string): string {
  let parsed: Record<string, unknown> = {};
  try {
    parsed = JSON.parse(args ?? '{}') as Record<string, unknown>;
  } catch {
    return '';
  }
  const str = (v: unknown): string | undefined =>
    typeof v === 'string' && v.length > 0 ? v : undefined;
  const oneLine = toolCardText;
  switch (rawName) {
    case 'run_shell_command': {
      const cmd = str(parsed['command'] ?? parsed['cmd']);
      if (!cmd) return '';
      const desc = str(parsed['description']);
      return desc ? `${oneLine(cmd)} (${oneLine(desc)})` : oneLine(cmd);
    }
    case 'read_file':
    case 'write_file':
    case 'edit':
    case 'notebook_edit': {
      const p = str(
        parsed['file_path'] ?? parsed['path'] ?? parsed['filePath'],
      );
      return p ? oneLine(p) : '';
    }
    case 'list_directory':
    case 'glob': {
      const p = str(parsed['path'] ?? parsed['dir'] ?? parsed['pattern']);
      return p ? oneLine(p) : '';
    }
    case 'grep_search': {
      const pat = str(parsed['pattern']);
      return pat ? oneLine(pat) : '';
    }
    default:
      return '';
  }
}

export function userMessageMeta(): { glyph: string; color: string } {
  // UserMessage → PrefixedTextMessage with theme.text.accent.
  // Ink の UserMessage → PrefixedTextMessage（theme.text.accent 色）に対応。
  return { glyph: '>', color: C.accent };
}

export function assistantMessageMeta(): { glyph: string; color: string } {
  // AssistantMessage → ICON.DIAMOND prefix, theme.text.accent.
  // Ink の AssistantMessage → ICON.DIAMOND の接頭辞、theme.text.accent 色に対応。
  return { glyph: ICON.DIAMOND, color: C.accent };
}

/** ink ConversationMessages: under this a committed thought reads "briefly". （Ink の ConversationMessages と同じ: 確定した思考の所要時間がこれ未満なら「briefly」と表示） */
// 【補足】`1_000` の `_` は数値の桁区切り（Java と同じ書き方）。
const BRIEF_THOUGHT_THRESHOLD_MS = 1_000;

export interface ThinkingMeta {
  icon: string;
  label: string;
  /** Collapsed hint suffix; empty when the block is expanded. （折りたたみ時のヒント接尾辞。ブロックが展開されているときは空） */
  // 【注意: 実装との差異】thinkingMeta() は展開時にも '(ctrl+o to collapse)' を返し、
  // 空になるのは思考中（done=false）のときだけ。
  hint: string;
  color: string;
  collapsed: boolean;
}

/**
 * ThinkMessage semantics: a live thought shows `∵ Thinking…`, a committed
 * thought collapses to `∴ Thought for … (… to expand)` unless expanded. The
 * collapsed hint follows ink's `clickable` branch — `ui.mouseTracking` off
 * hands the pointer back to the terminal, so only the key hint is offered.
 *
 * 日本語
 * ThinkMessage の仕様: 思考中は `∵ Thinking…` を表示し、確定した思考は展開されていなければ
 * `∴ Thought for …（… to expand）` に折りたたむ。折りたたみ時のヒントは Ink の `clickable` 分岐に従う —
 * `ui.mouseTracking` がオフの場合はポインタ操作をターミナルに返すので、キー操作のヒントだけを出す。
 * 【補足】状態は 3 通り: 1) 思考中（done=false） 2) 完了・折りたたみ 3) 完了・展開。
 * durationMs が 1 秒未満なら「Thought briefly」、それ以外は「Thought for 3s」「Thought for 1m 5s」のような表記になる。
 */
export function thinkingMeta(
  done: boolean,
  expanded: boolean,
  durationMs?: number,
  clickable = true,
): ThinkingMeta {
  const completedLabel =
    durationMs === undefined
      ? null
      : durationMs < BRIEF_THOUGHT_THRESHOLD_MS
        ? 'Thought briefly'
        : `Thought for ${formatDuration(durationMs)}`;
  if (!done) {
    // ink appends the live elapsed time to the pending label.
    // Ink は思考中のラベルに経過時間を付け足す。
    const pendingLabel =
      durationMs === undefined
        ? 'Thinking…'
        : `Thinking… ${formatDuration(durationMs)}`;
    return {
      icon: ICON.BECAUSE,
      label: pendingLabel,
      hint: '',
      color: C.dim,
      collapsed: false,
    };
  }
  if (!expanded) {
    return {
      icon: ICON.THEREFORE,
      label: completedLabel ?? 'Thinking',
      hint: clickable ? '(click or ctrl+o to expand)' : '(ctrl+o to expand)',
      color: C.dim,
      collapsed: true,
    };
  }
  return {
    icon: ICON.THEREFORE,
    label: completedLabel ?? 'Thinking…',
    hint: '(ctrl+o to collapse)',
    color: C.dim,
    collapsed: false,
  };
}

export interface ToolStatusMeta {
  glyph: string;
  color: string;
  /** Ink renders the tool name struck through when canceled. （キャンセル時、Ink はツール名を取り消し線付きで描画する） */
  strikethrough: boolean;
}

/**
 * ToolStatusIndicator + ToolInfo semantics for one live tool item: pending
 * `o` (green), executing `⊷`, success `✓` (green), confirming `?`, canceled
 * `-`, error `x` (red).
 *
 * 日本語
 * ライブのツール項目 1 件に対する ToolStatusIndicator + ToolInfo の仕様: 待機中 `o`（緑）、
 * 実行中 `⊷`、成功 `✓`（緑）、確認待ち `?`、キャンセル `-`、エラー `x`（赤）。
 * 【補足】判定順: 1) 確認待ちかつ未完了 → `?`（黄） 2) 未完了 → キュー待ちなら `o`、そうでなければ `⊷`
 * 3) 成功 → `✓` 4) 要約がキャンセル系 → `-`（取り消し線） 5) それ以外 → `x`。
 */
export function toolStatusMeta(item: LiveToolItem): ToolStatusMeta {
  if (item.confirm === 'pending' && !item.done) {
    return {
      glyph: TOOL_STATUS.CONFIRMING,
      color: C.yellow,
      strikethrough: false,
    };
  }
  if (!item.done) {
    if (item.queued) {
      return {
        glyph: TOOL_STATUS.PENDING,
        color: C.green,
        strikethrough: false,
      };
    }
    return {
      glyph: TOOL_STATUS.EXECUTING,
      color: C.text,
      strikethrough: false,
    };
  }
  if (item.success) {
    return { glyph: TOOL_STATUS.SUCCESS, color: C.green, strikethrough: false };
  }
  // Both spellings appear in producers: the event adapter and the client
  // tool-run emit 'cancelled' (two Ls); 'canceled' is kept for any other
  // source. 'interrupted' is the ESC-abort summary.
  // 生成元によって両方の綴りが現れる: イベントアダプターとクライアントのツール実行は 'cancelled'
  // （L が 2 つ）を出し、'canceled' はそれ以外の生成元のために残している。'interrupted' は
  // ESC による中断時の要約。
  const canceled =
    item.summary === 'interrupted' ||
    item.summary === 'canceled' ||
    item.summary === 'cancelled';
  if (canceled) {
    return { glyph: TOOL_STATUS.CANCELED, color: C.text, strikethrough: true };
  }
  return { glyph: TOOL_STATUS.ERROR, color: C.red, strikethrough: false };
}

/**
 * ink TodoDisplay parity: status-icon column (width 3) + content column.
 * Completed rows render Foreground struck through, in_progress AccentGreen,
 * pending Foreground — the same color for icon and text.
 *
 * 日本語
 * Ink の TodoDisplay と同等: 状態アイコンの列（幅 3）+ 内容の列。完了行は前景色で取り消し線、
 * 進行中（in_progress）は AccentGreen、待機中（pending）は前景色で描画し、アイコンとテキストは同じ色。
 * 【補足】TODO リスト（todo_write ツール等の結果）をツールカード内に表示するために transcript-view.tsx から使われる。
 */
export function TodoRows({ todos }: { todos: readonly TodoItem[] }) {
  if (todos.length === 0) {
    return null;
  }
  return (
    <box flexDirection="column">
      {todos.map((todo) => (
        <TodoItemRow key={todo.id} todo={todo} />
      ))}
    </box>
  );
}

function TodoItemRow({ todo }: { todo: TodoItem }) {
  const statusIcon = TODO_STATUS_ICONS[todo.status];
  const isCompleted = todo.status === 'completed';
  const isInProgress = todo.status === 'in_progress';
  const itemColor = isCompleted ? C.text : isInProgress ? C.green : C.text;
  return (
    <box flexDirection="row" minHeight={1}>
      <box width={3}>
        <text fg={itemColor} {...selectionProps()}>
          {statusIcon}
        </text>
      </box>
      <box flexGrow={1}>
        <text
          fg={itemColor}
          attributes={isCompleted ? STRIKETHROUGH_ATTR : 0}
          {...selectionProps()}
        >
          {todo.content}
        </text>
      </box>
    </box>
  );
}

/** ink AnsiOutput DEFAULT_HEIGHT (components/AnsiOutput.tsx). （Ink の AnsiOutput の DEFAULT_HEIGHT と同値） */
const ANSI_DEFAULT_HEIGHT = 24;

/**
 * Line-level truncate (ink Text wrap="truncate" parity — a hard cut, no
 * ellipsis): walks tokens left-to-right keeping whole code points until the
 * visual width budget is spent.
 *
 * 日本語
 * 行単位の切り詰め（Ink の Text wrap="truncate" と同等 — 省略記号なしでばっさり切る）: トークンを
 * 左から右へ走査し、表示幅の予算を使い切るまでコードポイント単位で残す。
 * 【補足】AnsiToken は ANSI 色・装飾付きシェル出力を解析した「同じスタイルの文字列片」。
 * 予算をはみ出したトークンは途中までの部分文字列にして、スタイルを保ったまま追加する。
 */
export function truncateTokenLine(
  line: readonly AnsiToken[],
  maxWidth: number,
): AnsiToken[] {
  if (maxWidth <= 0) return [];
  let width = 0;
  const kept: AnsiToken[] = [];
  for (const token of line) {
    const tokenWidth = getCachedStringWidth(token.text);
    if (width + tokenWidth <= maxWidth) {
      if (tokenWidth > 0 || kept.length === 0) kept.push(token);
      width += tokenWidth;
      continue;
    }
    let partial = '';
    for (const cp of toCodePoints(token.text)) {
      const cpWidth = getCachedStringWidth(cp);
      if (width + cpWidth > maxWidth) break;
      partial += cp;
      width += cpWidth;
    }
    if (partial) kept.push({ ...token, text: partial });
    break;
  }
  return kept;
}

/** ink AnsiToken → opentui text props (BOLD=1 | DIM=2 | ITALIC=4 | UNDERLINE=8). （Ink の AnsiToken を OpenTUI の text の props に変換する。属性はビットフラグ） */
// 【補足】inverse（反転）指定のトークンは前景色と背景色を入れ替えて表現する。
function ansiTokenProps(token: AnsiToken): {
  fg: string | undefined;
  bg: string | undefined;
  attributes: number;
} {
  const fg = token.inverse ? token.bg : token.fg;
  const bg = token.inverse ? token.fg : token.bg;
  return {
    fg: fg || undefined,
    bg: bg || undefined,
    attributes:
      (token.bold ? 1 : 0) |
      (token.dim ? 2 : 0) |
      (token.italic ? 4 : 0) |
      (token.underline ? 8 : 0),
  };
}

/**
 * ink AnsiOutputText + ShellStatsBar parity: keeps the trailing 24 lines of
 * the token grid, truncates each line to `maxWidth`, and appends the
 * "+N lines / KB" stats bar when the shell output exceeded the window.
 *
 * 日本語
 * Ink の AnsiOutputText + ShellStatsBar と同等: トークンのグリッド（行 × トークン）の末尾 24 行を残し、
 * 各行を `maxWidth` に切り詰め、シェル出力がウィンドウを超えた場合は「+N lines / KB」の統計バーを
 * 付け加える。
 * 【補足】実際には tailWindow が 1 行を「first N lines hidden」表示に使うので、超過時に見える内容は 23 行。
 * 呼び出し元は transcript-view.tsx（シェルツールのカード）。
 */
export function AnsiRows({
  grid,
  maxWidth,
  totalLines,
  totalBytes,
}: {
  grid: ReadonlyArray<readonly AnsiToken[]>;
  maxWidth: number;
  totalLines?: number;
  totalBytes?: number;
}) {
  const windowed = tailWindow(grid, ANSI_DEFAULT_HEIGHT);
  const stats: string[] = [];
  if (totalLines && totalLines > ANSI_DEFAULT_HEIGHT) {
    stats.push(`+${totalLines - ANSI_DEFAULT_HEIGHT} lines`);
  }
  if (totalBytes && totalBytes > 0) {
    stats.push(formatMemoryUsage(totalBytes));
  }
  return (
    <box flexDirection="column">
      {windowed.hiddenCount > 0 && (
        <text fg={C.dim} {...selectionProps()}>
          {hiddenLinesLabel(windowed.hiddenCount)}
        </text>
      )}
      {windowed.visible.map((line, i) => (
        <box key={`${i}`} flexDirection="row">
          {truncateTokenLine(line, maxWidth).map((token, j) => {
            const style = ansiTokenProps(token);
            return (
              <text
                key={`${j}`}
                fg={style.fg ?? C.text}
                bg={style.bg}
                attributes={style.attributes}
                {...selectionProps()}
              >
                {token.text}
              </text>
            );
          })}
        </box>
      ))}
      {stats.length > 0 && (
        <box flexDirection="row">
          {stats.map((part, i) => (
            <box key={`${i}`} flexDirection="row">
              {i > 0 && <text> </text>}
              <text fg={C.dim} {...selectionProps()}>
                {part}
              </text>
            </box>
          ))}
        </box>
      )}
    </box>
  );
}
