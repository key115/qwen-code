/* eslint-disable react/no-unknown-property */
/** @jsxImportSource @opentui/react */
/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Transcript renderer for the OpenTUI backend (Batch 6): maps the folded
 * {@link LiveHistoryItem} list onto screen rows, reusing the ink-parity
 * helpers in messages.tsx (glyphs, colors, tail windows, todo/ansi rows) and
 * the native `<markdown>` renderable for assistant bodies.
 *
 * Every history kind renders something — a kind that fell through would be a
 * silent no-op, which the composition-root contract forbids.
 *
 * 日本語
 * OpenTUI バックエンド用のトランスクリプト（会話履歴）描画部（Batch 6）: 畳み込み済みの
 * {@link LiveHistoryItem} リストを画面の行へ写像する。messages.tsx にある Ink 同等のヘルパー
 * （記号、色、末尾ウィンドウ、todo/ANSI 行）と、アシスタント本文用のネイティブ `<markdown>`
 * 描画要素を再利用する。
 *
 * 履歴の種類（kind）はすべて何かを描画する — 取りこぼされた種類があると黙って何もしないことになり、
 * それはコンポジションルート（composition root）の契約で禁止されている。
 */

// 【補足】このファイルの役割: OpenTUI 版 UI の会話履歴表示コンポーネント OpenTuiTranscriptView と、
// 履歴項目の種類ごとの行コンポーネント（UserRow / AssistantRow / ThinkingRow / ToolCard / GoalCard /
// ArenaAgentRow など）をまとめたファイル。
// 呼び出し元: ./start-opentui-ui.tsx（メイン画面の履歴）、./session-picker.tsx（セッション選択時のプレビュー）。
// 主な仕組み:
//   - useTranscriptWindow(): ./transcript-window.ts の計算で、ビューポートに見える項目だけをマウントする
//     仮想スクロール（ネイティブ TextBuffer の枯渇によるクラッシュ回避のため）。
//   - 項目ごとに OpenTuiErrorBoundary で囲み、1 項目の描画エラーで画面全体が消えないようにする。
//   - projectCompactToolGroups(): 連続するツール呼び出しを 1 行の要約にまとめるコンパクト表示。
// 冒頭の `@jsxImportSource @opentui/react` は、このファイルの JSX を React DOM ではなく
// OpenTUI のレンダラー用要素（<box> / <text> / <markdown> など）として解釈させる指定。

import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ErrorInfo,
} from 'react';
import { useRenderer } from '@opentui/react';
import type { Renderable, ScrollBoxRenderable } from '@opentui/core';
import { AgentStatus } from '@qwen-code/qwen-code-core';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import { C, SYNTAX, SYNTAX_DIM, type Palette } from './theme.js';
import {
  AnsiRows,
  TOOL_CARD_DESCRIPTION_ROWS,
  TodoRows,
  assistantMessageMeta,
  capToolCardDescription,
  hiddenLinesLabel,
  hiddenTailLinesLabel,
  maxHistoryItemRows,
  pendingCardMaxRows,
  selectionProps,
  STATUS_INDICATOR_WIDTH,
  tailWindow,
  thinkingMeta,
  toolCardDescription,
  toolCardName,
  toolCardSummarySuffix,
  toolCardText,
  toolStatusMeta,
  truncateResultDisplayChars,
  userMessageMeta,
} from './messages.js';
import {
  describeGoalCard,
  describeLegacyGoalCard,
  type GoalCardColor,
  type LiveGoalLegacyData,
  type LiveHistoryItem,
  type LiveThinkingItem,
  type LiveToolItem,
  type LiveArenaSessionItem,
} from './live-session-model.js';
import { renderDiffBody } from './diff-render.js';
import {
  ESTIMATED_FIRST_ITEM_ROWS,
  ESTIMATED_ITEM_ROWS,
  computeTranscriptWindow,
  itemOffsets,
  type TranscriptWindow,
} from './transcript-window.js';
import { assistantMarkdownForRender } from './markdown-heal.js';
import { wrappedRows } from './dialogs-core.js';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import type {
  ModAssistantMessageInput,
  ModThinkingInput,
} from '@qwen-code/qwen-code-core/mods/render-tree.js';
import { useModRow } from '../hooks/use-mod-row.js';
import { OpenTuiErrorBoundary } from './opentui-error-boundary.js';
import { formatInlineToolArgsJson } from '../components/messages/ToolMessage.js';
import {
  getCachedStringWidth,
  sanitizeTerminalText,
} from '../utils/textUtils.js';
import { getCompressionStatusText } from '../utils/compression-text.js';
import { ICON } from '../constants.js';
import { formatClockTime, formatDuration } from '../utils/formatters.js';
import { getArenaStatusLabel } from '../utils/displayUtils.js';
import { ToolCallStatus, type ArenaAgentCardData } from '../types.js';
import { isHistoryItemVisibleAfterRestore } from '../types.js';
import { t } from '../../i18n/index.js';
import {
  buildToolSummary,
  isCollapsibleTool,
  isSubagentToolEntry,
} from '../utils/tool-group-summary.js';

/** ink HistoryItemDisplay picks between two hints by whether the card is
 *  clickable; `ui.mouseTracking: false` hands the pointer back to the
 *  terminal, so only the key hint is offered.
 *
 *  日本語
 *  Ink の HistoryItemDisplay は、カードがクリック可能かどうかで 2 つのヒントを使い分ける。
 *  `ui.mouseTracking: false` ではポインタ操作をターミナルに返すので、キー操作のヒントだけを出す。 */
function expandHint(clickable: boolean): string {
  return clickable ? 'click to expand' : 'ctrl+o to expand';
}

/** Keys, not colours: `C` is mutated in place when the theme is applied,
 *  which happens after this module is imported.
 *
 *  日本語
 *  色そのものではなくキー（パレットのプロパティ名）を持つ: `C` はテーマ適用時にその場で書き換えられ、
 *  それはこのモジュールの import より後に起こるため（色値をここでコピーすると古い色のままになる）。
 *  【補足】`as const satisfies Record<GoalCardColor, keyof Palette>` は、リテラル型を保ったまま
 *  （as const）、全 GoalCardColor を網羅し値が Palette のキーであることをコンパイル時に検査する（satisfies）。 */
const GOAL_COLOR_KEY = {
  accent: 'accent',
  warning: 'yellow',
  error: 'red',
  success: 'green',
  secondary: 'dim',
} as const satisfies Record<GoalCardColor, keyof Palette>;

function goalColor(color: GoalCardColor): string {
  return C[GOAL_COLOR_KEY[color]];
}

// 【補足】OpenTuiTranscriptView の props。多くは設定（settings）の値をそのまま受け取り、
// Ink 版と同じ表示オプションを再現するためのもの。
export interface TranscriptViewProps {
  screenReader?: boolean;
  items: readonly LiveHistoryItem[];
  /** Width budget for ANSI grids / wrapping (defaults to a safe 80). （ANSI グリッドや折り返しに使える幅（既定は安全な 80）） */
  availableWidth?: number;
  /** Terminal height; per-item row caps follow ink staticAreaMaxItemHeight. （ターミナルの高さ。項目ごとの行数上限は Ink の staticAreaMaxItemHeight に従う） */
  availableTerminalHeight?: number;
  /** ink's app-wide ctrl+O toggle: forces every committed thought open. （Ink のアプリ全体の ctrl+O 切り替え: 確定済みの思考をすべて展開表示する） */
  thoughtsExpanded?: boolean;
  /** `ui.showToolCallArgs`: ink draws each call's raw arguments on their own
   * line under the card header.
   *
   * 日本語
   * `ui.showToolCallArgs`: Ink は各ツール呼び出しの生の引数を、カードのヘッダーの下に独立した行で描く。 */
  showToolCallArgs?: boolean;
  /** `output.showTimestamps`: ink stamps `[HH:MM:SS]` above each assistant row. （`output.showTimestamps`: Ink は各アシスタント行の上に `[HH:MM:SS]` を付ける） */
  showTimestamps?: boolean;
  /** `ui.showToolCallDetails`: false collapses every tool card to its header
   * plus an expand hint, the way ink's CollapsibleToolGroupMessage does.
   *
   * 日本語
   * `ui.showToolCallDetails`: false なら、Ink の CollapsibleToolGroupMessage と同様に、
   * すべてのツールカードをヘッダーと展開ヒントだけに折りたたむ。 */
  showToolCallDetails?: boolean;
  /** `ui.mouseTracking`: false means the renderer takes no pointer events, so
   * the expand hints must not offer a click.
   *
   * 日本語
   * `ui.mouseTracking`: false はレンダラーがポインタイベントを受け取らないことを意味するので、
   * 展開ヒントでクリックを案内してはいけない。 */
  mouseTracking?: boolean;
  /** The call whose confirmation is on screen. ink's trailing marker points at
   * the call the user can answer, and only the waiting queue knows which that
   * is: a PreToolUse `ask` hook re-arms an already approved call by appending it
   * *behind* another waiting call, while its card goes back to pending in place,
   * so transcript order and queue order disagree.
   *
   * 日本語
   * 確認（承認）ダイアログが画面に出ているツール呼び出し。Ink の末尾マーカーはユーザーが応答できる
   * 呼び出しを指すが、それがどれかを知っているのは待ち行列だけ: PreToolUse の `ask` フックは、
   * 承認済みの呼び出しを別の待機中呼び出しの *後ろ* に追加して再度承認待ちにする一方、そのカードは
   * その場で pending に戻るので、トランスクリプトの順序と待ち行列の順序が食い違う。 */
  awaitingCallId?: string;
  activeShellCallId?: string;
  focusedShellCallId?: string;
  /**
   * Which end of the transcript is on screen before the first frame reports a
   * real scroll position. The app shell pins its scroll region to the bottom,
   * so it wants the tail; the session preview is a clipped, non-scrolling pane
   * that reads from the first turn down.
   *
   * 日本語
   * 最初のフレームが実際のスクロール位置を報告する前に、トランスクリプトのどちらの端を表示するか。
   * アプリ本体はスクロール領域を下端に固定するので末尾を表示したい。セッションのプレビューは
   * 切り取られたスクロールしないペインで、最初のターンから下へ読む。
   */
  initialAnchor?: 'top' | 'bottom';
  /**
   * The main transcript's Mod rows: the config whose Mods may rewrite a
   * complete reply block, and the session the items belong to. Left out by
   * the session preview.
   *
   * 日本語
   * メイントランスクリプトの Mod 行: 完了した応答ブロックを Mod が書き換えうる config と、
   * 項目が属するセッション。セッションのプレビューでは省略される。
   */
  modRows?: { config: Config; sessionId: string };
}

/** ink HistoryItemDisplay getHistoryItemMarginTop: conversation turns and the
 * arena cards get a blank row above them, while status, tool and goal rows stay
 * flush against whatever precedes them. `user` reaches the same total in ink by
 * declaring the margin inside its own message component. `task` and `image`
 * have no ink counterpart; both follow the tool rows they render beside.
 *
 * 日本語
 * Ink の HistoryItemDisplay の getHistoryItemMarginTop と同等: 会話ターンとアリーナのカードは
 * 上に空行を 1 行入れ、ステータス・ツール・ゴールの行は直前の要素に詰めて置く。`user` は Ink では
 * 自身のメッセージコンポーネント内でマージンを宣言して同じ合計になる。`task` と `image` には Ink 側の
 * 対応がなく、どちらも隣に描かれるツール行と同じ扱いにする。 */
function itemMarginTop(kind: LiveHistoryItem['kind']): number {
  switch (kind) {
    case 'user':
    case 'assistant':
    case 'thinking':
    case 'user-shell':
    case 'arena-agent':
    case 'arena-session':
      return 1;
    default:
      return 0;
  }
}

/** Stands in for "pinned to the last row" before the first frame reports a
 *  real offset; `computeTranscriptWindow` clamps it to the bottom.
 *
 *  日本語
 *  最初のフレームが実際のオフセットを報告する前の「最終行に固定」を表す代用値。
 *  `computeTranscriptWindow` がこれを下端にクランプする。 */
const ANCHOR_BOTTOM = Number.MAX_SAFE_INTEGER;

/** The range row the screen-reader transcript paints below its last item. （スクリーンリーダー用トランスクリプトが最後の項目の下に描く範囲表示行のテキスト） */
function historyRangeText(start: string, end: string, total: string): string {
  return t('History items {{start}}-{{end}} of {{total}}', {
    start,
    end,
    total,
  });
}

const transcriptLogger = createDebugLogger('OPEN_TUI_TRANSCRIPT');

/**
 * The whole point of a per-item boundary: @opentui/react's own root boundary
 * answers a render error with a red `text` fallback that calls `jsxDEV`, which
 * the bundled CLI does not provide, so the fallback throws too and React
 * unmounts the entire root, leaving a blank screen with no message. An item
 * that renders nothing costs one row of transcript and keeps the banner, the
 * composer and the exit path alive.
 *
 * 日本語
 * 項目ごとのエラーバウンダリを置く理由そのもの: @opentui/react 自身のルートのバウンダリは、描画エラーに
 * 対して赤い `text` のフォールバックを返すが、それは `jsxDEV` を呼び、バンドル版 CLI にはそれがないので
 * フォールバック自体も例外を投げ、React がルート全体をアンマウントしてメッセージなしの真っ白な画面に
 * なる。何も描かない項目なら、トランスクリプトの 1 行を失うだけで、バナー・入力欄・終了手段は生き残る。
 */
function renderNothing(): null {
  return null;
}

// 【補足】項目の描画失敗をデバッグログに記録する（OpenTuiErrorBoundary の onError から呼ばれる想定）。
function logItemFailure(
  error: Error,
  item: LiveHistoryItem,
  info: ErrorInfo,
): void {
  transcriptLogger.error(
    `[TRANSCRIPT_ITEM_ERROR] kind=${item.kind} id=${item.id} ` +
      `${error.message}\n${info.componentStack ?? ''}\n${error.stack ?? ''}`,
  );
}

// 【補足】描画ノードから親方向へたどり、スクロールボックス（ScrollBoxRenderable）を探す。
// instanceof ではなく「scrollTop / content / viewport / verticalScrollBar を持つか」という
// ダックタイピング（duck typing）で判定している。
function findScrollHost(node: Renderable | null): ScrollBoxRenderable | null {
  for (
    let cur: Renderable | null = node;
    cur;
    cur = cur.parent as Renderable | null
  ) {
    const host = cur as unknown as Partial<ScrollBoxRenderable>;
    if (
      typeof host.scrollTop === 'number' &&
      host.content &&
      host.viewport &&
      host.verticalScrollBar
    ) {
      return cur as unknown as ScrollBoxRenderable;
    }
  }
  return null;
}

function sameWindow(
  a: TranscriptWindow,
  b: TranscriptWindow,
  screenReader: boolean,
): boolean {
  return (
    a.start === b.start &&
    a.end === b.end &&
    a.topPad === b.topPad &&
    a.bottomPad === b.bottomPad &&
    // Only the screen-reader announcement reads the span, so comparing it in
    // graphical mode re-renders the mounted slice on scroll steps that leave
    // the mount itself unchanged.
    // 可視範囲（visibleStart/End）を読むのはスクリーンリーダー向けの読み上げだけなので、グラフィカル
    // モードでそれまで比較すると、マウント範囲が変わらないスクロールでも再描画が起きてしまう。
    (!screenReader ||
      (a.visibleStart === b.visibleStart && a.visibleEnd === b.visibleEnd))
  );
}

/** The model's own item identity, and the one `findToolIndex` uses: a subagent
 *  call mints a tool card and a task card from one call id, so `id` alone is
 *  not unique among live items and two of them would share one height slot.
 *
 *  日本語
 *  モデル自身の項目の識別子で、`findToolIndex` が使うものと同じ: サブエージェント呼び出しは 1 つの
 *  call id からツールカードとタスクカードの両方を作るので、`id` だけではライブ項目の間で一意にならず、
 *  2 つが 1 つの高さ記録枠を共有してしまう。
 *  【補足】例: 'tool:call_123' と 'task:call_123' のように kind を前置して区別する。 */
function itemKey(item: LiveHistoryItem): string {
  return `${item.kind}:${item.id}${item.kind === 'tool' && item.renderId ? `:${item.renderId}` : ''}`;
}

// 【補足】マウント中の項目と、その描画ノード（レイアウト済みの高さを読むため）の組。
interface MountedNode {
  item: LiveHistoryItem;
  node: Renderable;
}

// 【補足】展開表示中の思考（thinking）項目のうち、実際に画面に見えているものの集合と、
// 思考行が自分を登録するための関数。Mod（思考の書き換え拡張）の描画を可視のものに限るために使う。
interface ThoughtVisibility {
  visible: ReadonlySet<ModThinkingInput>;
  register: (input: ModThinkingInput) => () => void;
}

/** The rows Yoga laid out, or `undefined` for a node not laid out yet.
 *  `Renderable.height` is clamped to at least one row, so reading it back would
 *  charge a row to an item that paints nothing — which `renderNothing` and a
 *  hidden goal card both are. Reading Yoga instead is what ink's own
 *  virtualized list does (`VirtualizedList.tsx`, `getComputedHeight()`).
 *
 *  日本語
 *  Yoga（Flexbox レイアウトエンジン）が割り当てた行数。まだレイアウトされていないノードなら `undefined`。
 *  `Renderable.height` は最低 1 行にクランプされるので、それを読み返すと何も描かない項目
 *  （`renderNothing` や非表示のゴールカードがそう）にも 1 行が計上されてしまう。代わりに Yoga を
 *  読むのは、Ink 自身の仮想化リストが行っている方法（`VirtualizedList.tsx` の `getComputedHeight()`）と同じ。 */
function laidOutRows(node: Renderable): number | undefined {
  if (!(node.height > 0)) return undefined;
  const { yogaNode } = node as unknown as {
    yogaNode: { getComputedHeight(): number };
  };
  return yogaNode.getComputedHeight();
}

/**
 * Row-budgeted windowing: only the items near the viewport are mounted, and
 * spacers stand in for the rest so the scroll geometry still spans the whole
 * transcript. See ./transcript-window.ts for why mounting everything blanks the
 * screen on a long session.
 *
 * Two signals, because they fire at the two moments that matter. The scroll
 * bar's `change` event is emitted synchronously as the position moves, before
 * the renderer paints, so an absolute jump — a track click or a thumb drag,
 * which can land anywhere in the transcript — still gets a window that covers
 * it in the same frame. The renderer's `frame` event fires after layout, which
 * is the only moment an item's real row count can be read. Both recompute the
 * window; only the frame measures. Idle costs nothing: neither event fires.
 *
 * 日本語
 * 行数予算に基づくウィンドウ化: ビューポート付近の項目だけをマウントし、残りはスペーサーで代用して、
 * スクロールの形状（全体の高さ）がトランスクリプト全体に及ぶようにする。長いセッションで全項目を
 * マウントすると画面が真っ白になる理由は ./transcript-window.ts を参照。
 *
 * シグナルを 2 つ使うのは、重要な 2 つの瞬間にそれぞれ発火するから。スクロールバーの `change` イベントは
 * 位置が動いたとき、レンダラーが描画する前に同期的に発行されるので、絶対位置へのジャンプ（トラックの
 * クリックやつまみのドラッグ。トランスクリプトのどこにでも着地しうる）でも、同じフレーム内でそこを
 * 覆うウィンドウが得られる。レンダラーの `frame` イベントはレイアウト後に発火し、項目の実際の行数を
 * 読めるのはその瞬間だけ。どちらもウィンドウを再計算するが、計測するのは frame だけ。アイドル時は
 * どちらのイベントも発火しないのでコストはゼロ。
 *
 * 【補足】戻り値: rootRef（ルートノード参照）、nodesRef（マウント中項目のノード表）、win（現在のウィンドウ）、
 * thoughtVisibility（可視の思考項目）。呼び出し元は同ファイルの OpenTuiTranscriptView。
 * 高さは未計測なら見積もり（ESTIMATED_*）を使い、frame イベントで実測して heightsRef に記録し、
 * setRevision で再描画を起こして offsets を再計算する。
 */
function useTranscriptWindow(
  items: readonly LiveHistoryItem[],
  availableTerminalHeight: number,
  initialAnchor: 'top' | 'bottom',
  trackThinkingVisibility: boolean,
  screenReader: boolean,
  trailingRows: number,
) {
  const renderer = useRenderer();
  const rootRef = useRef<Renderable | null>(null);
  /** Measured rows per item identity, kept after the item scrolls out of the
   *  window so an estimate is never re-applied to something already measured. A
   *  resize does not clear it: the mounted items are re-measured on the next
   *  frame, and dropping the whole table would renumber every row offset
   *  underneath a scroll position that is itself counted in rows.
   *
   *  日本語
   *  項目の識別子ごとの計測済み行数。項目がウィンドウ外へスクロールアウトした後も保持し、計測済みの
   *  ものに見積もりが再適用されないようにする。リサイズでもクリアしない: マウント中の項目は次のフレームで
   *  再計測されるし、表全体を捨てると、行単位で数えているスクロール位置の下で全行のオフセットが
   *  振り直されてしまう。 */
  const heightsRef = useRef(new Map<string, number>());
  /** The laid-out node per mounted item identity, written by the item's own ref
   *  callback and dropped when it unmounts. Measuring through this rather than
   *  through the root's child list keeps the JSX child order out of the
   *  arithmetic — the spacers and the error boundary already have to sit
   *  exactly where they do for that order to name an item.
   *
   *  日本語
   *  マウント中の項目の識別子ごとのレイアウト済みノード。項目自身の ref コールバックが書き込み、
   *  アンマウント時に削除される。ルートの子要素リストではなくこれを通して計測することで、JSX の子要素の
   *  順序を計算から切り離せる（スペーサーやエラーバウンダリがその順序で項目を指すには、それぞれ厳密に
   *  決まった位置にある必要があるため）。 */
  const nodesRef = useRef(new Map<string, MountedNode>());
  /** Rows the table charged each item an upward window move pulled in above the
   *  viewport, keyed by identity and dropped once the item is measured. Keyed by
   *  identity rather than index because `task-end` splices the task card out by
   *  index, shifting every index above it. The top spacer is short by whatever
   *  these turn out to cost.
   *
   *  日本語
   *  ウィンドウが上方向へ動いてビューポートの上に引き込んだ各項目に対し、表（offsets）が計上していた
   *  行数。識別子をキーとし、項目が計測された時点で削除する。インデックスではなく識別子をキーにするのは、
   *  `task-end` がタスクカードをインデックス指定で取り除き（splice）、それより上の全インデックスが
   *  ずれるため。上側スペーサーは、これらの実際のコストとの差分だけ不足していることになる。 */
  const enteredRef = useRef(new Map<string, number>());
  const offsetsRef = useRef<number[]>([0]);
  const itemsRef = useRef(items);
  const trailingRowsRef = useRef(trailingRows);
  const mountedRef = useRef<TranscriptWindow>({
    start: 0,
    end: 0,
    topPad: 0,
    bottomPad: 0,
    visibleStart: 0,
    visibleEnd: 0,
  });
  /** `rows: 0` means no scroll host has reported a viewport yet, so the height
   *  prop is the fallback — read every render, which keeps a host-less pane
   *  (the session preview) in step across a resize.
   *
   *  日本語
   *  `rows: 0` はまだどのスクロールホストもビューポートを報告していないことを意味し、その場合は
   *  高さの prop をフォールバックにする（毎回の描画で読むので、ホストを持たないペイン（セッションの
   *  プレビュー）もリサイズに追従する）。 */
  const scrollRef = useRef({
    top: initialAnchor === 'bottom' ? ANCHOR_BOTTOM : 0,
    rows: 0,
  });
  // 【補足】revision は ref 内の高さ・スクロール位置が変わったことを React に知らせて再描画させる
  // ためだけの番号（値そのものには意味がない）。
  const [revision, setRevision] = useState(0);
  const expandedThoughts = useRef(new Map<string, ModThinkingInput>());
  const [visibleThoughts, setVisibleThoughts] = useState<
    ReadonlySet<ModThinkingInput>
  >(() => new Set());
  const registerThought = useCallback(
    (input: ModThinkingInput) => {
      const expanded = expandedThoughts.current;
      expanded.set(input.requestId, input);
      renderer?.requestRender();
      return () => {
        if (expanded.get(input.requestId) === input)
          expanded.delete(input.requestId);
      };
    },
    [renderer],
  );

  const offsets = useMemo(() => {
    const measured = heightsRef.current;
    return itemOffsets(
      items.map(
        (item, index) =>
          measured.get(itemKey(item)) ??
          (index === 0 ? ESTIMATED_FIRST_ITEM_ROWS : ESTIMATED_ITEM_ROWS),
      ),
    );
    // Measured heights live in a ref that the frame handler mutates, so
    // `revision` is what tells this memo one of them changed.
    // 計測済みの高さは frame ハンドラーが書き換える ref の中にあるので、そのどれかが変わったことを
    // この memo に伝えるのは `revision` である。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items, revision]);

  itemsRef.current = items;
  offsetsRef.current = offsets;
  trailingRowsRef.current = trailingRows;

  const win = computeTranscriptWindow({
    itemCount: items.length,
    offsets,
    scrollTop: scrollRef.current.top,
    viewportRows: scrollRef.current.rows || availableTerminalHeight,
    trailingRows,
  });
  // 【補足】上の win は、描画のたびに現在のスクロール位置（scrollRef）から計算したマウント範囲。
  // Recorded here rather than in the frame handler: the render body is what
  // mounts a window, so it is also what can say which items the move pulled in
  // above the viewport.
  // frame ハンドラーではなくここで記録する: ウィンドウをマウントするのは描画本体なので、移動によって
  // ビューポートの上へ引き込まれた項目を言い当てられるのも描画本体である。
  // 【補足】狙い: 上へスクロールして新たにマウントした項目は、それまで見積もり行数でスペーサーに
  // 計上されていた。実測値との差を後で scrollTop に反映（精算）しないと、読んでいた位置がずれる。
  const pulledIn = enteredRef.current;
  const painted = mountedRef.current;
  if (win.end > painted.start && win.start < painted.end) {
    // These were spacer rows charged at whatever the table said, which for an
    // item that was never mounted is the estimate. What they turn out to cost
    // is settled on the frame that measures them.
    // これらは表の値（一度もマウントされていない項目なら見積もり）でスペーサーに計上されていた行。
    // 実際のコストは、それらを計測するフレームで精算する。
    for (let index = win.start; index < painted.start; index++) {
      const key = itemKey(items[index]);
      // An identity the previous commit already mounted is not a pull-in: its
      // rows are painted, not charged to a spacer. Skipping it is what keeps a
      // `task-end` splice above the window — which shifts the index space this
      // loop walks — from charging items that never left the screen.
      // 直前のコミットで既にマウントされていた識別子は引き込みではない: その行は描画済みで、
      // スペーサーには計上されていない。これを飛ばすことで、ウィンドウより上での `task-end` の
      // splice（このループが走査するインデックス空間をずらす）が、画面から一度も出ていない項目を
      // 計上してしまうのを防ぐ。
      if (nodesRef.current.has(key) || pulledIn.has(key)) continue;
      pulledIn.set(key, (offsets[index + 1] ?? 0) - (offsets[index] ?? 0));
    }
  } else {
    // A jump lands somewhere the painted state says nothing about, so there is
    // no reading position to carry over and nothing left to settle.
    // ジャンプは描画済み状態と無関係な場所に着地するので、引き継ぐべき読書位置も精算すべきものもない。
    pulledIn.clear();
  }
  mountedRef.current = win;

  // 【補足】レンダラーの 'frame' イベントとスクロールバーの 'change' イベントを購読する effect。
  // スクロールバーはスクロールホストが見つかった時点（onFrame 内）で遅延的に購読し、
  // ホストが差し替わったら付け替える。クリーンアップで両方とも購読解除する。
  useEffect(() => {
    if (!renderer?.on) return;
    let bar: ScrollBoxRenderable['verticalScrollBar'] | null = null;

    const locate = () => {
      const root = rootRef.current;
      if (!root) return null;
      const host = findScrollHost(root);
      return host ? { root, host } : null;
    };

    /** Samples the host's real position for the render body to read back, and
     *  reports whether it implies a window other than the mounted one.
     *
     *  日本語
     *  ホストの実際の位置を採取して描画本体が読み返せるようにし、それがマウント済みのものと異なる
     *  ウィンドウを意味するかどうかを返す。 */
    const syncWindow = (root: Renderable, host: ScrollBoxRenderable) => {
      // `y` is absolute, so the difference is the offset inside the scroll
      // content and cancels the translation the scroll position applies.
      // `y` は絶対座標なので、その差はスクロール内容の中でのオフセットになり、スクロール位置による
      // 平行移動を打ち消す。
      // 【補足】トランスクリプトの上に別の内容（バナー等）があるとき、その分を scrollTop から差し引いて
      // 「トランスクリプト内の行位置」に換算している。
      const top =
        Math.round(host.scrollTop) - Math.round(root.y - host.content.y);
      const rows = Math.max(1, Math.round(host.viewport.height));
      scrollRef.current = { top, rows };
      // Compared against the painted window rather than adopted here: the
      // render body is what mounts a window, so it is also what records which
      // items the move pulled in.
      // ここで採用するのではなく描画済みのウィンドウと比較するだけ: ウィンドウをマウントするのは
      // 描画本体なので、移動で引き込まれた項目を記録するのも描画本体である。
      const next = computeTranscriptWindow({
        itemCount: itemsRef.current.length,
        offsets: offsetsRef.current,
        scrollTop: top,
        viewportRows: rows,
        trailingRows: trailingRowsRef.current,
      });
      return !sameWindow(next, mountedRef.current, screenReader);
    };

    // The mounted window includes overscan. Use the laid-out rows to decide
    // which thoughts may start a Mod render, even when scrolling leaves the
    // mounted window unchanged.
    // マウント済みウィンドウはオーバースキャンを含む。どの思考が Mod の描画を開始してよいかは、
    // スクロールでマウント済みウィンドウが変わらない場合でも、レイアウト済みの行で判定する。
    const syncVisibleThoughts = (
      host: ScrollBoxRenderable,
      afterLayout: boolean,
    ) => {
      if (!trackThinkingVisibility) return;
      const top = host.viewport.y;
      const bottom = top + (laidOutRows(host.viewport) ?? 0);
      const next = new Set<ModThinkingInput>();
      if (bottom > top) {
        for (const { item, node } of nodesRef.current.values()) {
          if (item.kind !== 'thinking') continue;
          const input = expandedThoughts.current.get(item.id);
          if (!input) continue;
          const height = laidOutRows(node) ?? 0;
          if (height > 0 && node.y < bottom && node.y + height > top) {
            next.add(input);
          }
        }
      }
      setVisibleThoughts((previous) => {
        // A scrollbar change can use the previous layout to withdraw rows.
        // Only a frame can confirm that a newly expanded row is visible.
        // スクロールバーの change は直前のレイアウトを使って行を「取り下げる」ことはできるが、
        // 新たに展開された行が見えていると確認できるのはフレームだけ。
        // 【補足】内容が同じなら previous（同じ参照）を返し、不要な再描画を避けている。
        const visible = afterLayout
          ? next
          : new Set([...previous].filter((input) => next.has(input)));
        return previous.size === visible.size &&
          [...visible].every((input) => previous.has(input))
          ? previous
          : visible;
      });
    };

    // 【補足】スクロールバーの change（描画前・同期）: ウィンドウが変わるなら再描画を要求する。計測はしない。
    const onScroll = () => {
      const found = locate();
      if (!found) return;
      if (syncWindow(found.root, found.host)) setRevision((value) => value + 1);
      syncVisibleThoughts(found.host, false);
    };

    // 【補足】レンダラーの frame（レイアウト後）: 処理の流れ
    //   1. マウント中の各項目の実際の行数（+ 上マージン）を計測し heightsRef を更新。
    //   2. 上へ引き込んだ項目について「見積もり − 実測」の差分（owed）を集計。
    //   3. スクロールホストがあれば、スクロールバーの購読を更新し、owed 分だけ scrollTop を補正（精算）。
    //   4. ウィンドウ・可視思考を同期し、変化があれば setRevision で再描画。
    const onFrame = () => {
      const root = rootRef.current;
      if (!root) return;

      const measured = heightsRef.current;
      const entered = enteredRef.current;
      let revised = false;
      let owed = 0;
      for (const { item, node } of nodesRef.current.values()) {
        const laidOut = laidOutRows(node);
        if (laidOut === undefined) continue;
        const key = itemKey(item);
        const rows = Math.round(laidOut) + itemMarginTop(item.kind);
        // Consumed on every measurement, not only the first: a height recorded
        // before the item left the window can go stale while it is unmounted (a
        // resize, or ctrl+O flipping every card at once), so what says the
        // spacer above the reader was charged wrong is the charge itself.
        // 最初の計測だけでなく、毎回の計測で消費する: 項目がウィンドウを出る前に記録された高さは、
        // アンマウント中に古くなりうる（リサイズや、ctrl+O で全カードを一斉に切り替えた場合）。
        // したがって、読者より上のスペーサーの計上が誤っていたことを示すのは、計上値そのものである。
        const charged = entered.get(key);
        if (charged !== undefined) {
          entered.delete(key);
          // The spacer rows this item replaced, minus the rows it paints.
          // この項目が置き換えたスペーサーの行数から、項目が実際に描く行数を引いたもの。
          owed += charged - rows;
        }
        const known = measured.get(key);
        if (known === rows) continue;
        measured.set(key, rows);
        revised = true;
      }

      // Measuring needs only the root; the settlement and the window sync need
      // a host. Splitting them is what lets the session preview — which mounts
      // outside the shell's scrollbox, so `findScrollHost` never matches —
      // record real heights instead of staying sized from estimates for its
      // whole life.
      // 計測に必要なのはルートだけで、精算とウィンドウ同期にはホストが必要。両者を分けることで、
      // シェルのスクロールボックスの外にマウントされる（`findScrollHost` が決して一致しない）セッション
      // プレビューも、生涯ずっと見積もりの寸法のままではなく、実際の高さを記録できる。
      const found = locate();
      let changed = revised;
      if (found) {
        const { host } = found;
        if (bar !== host.verticalScrollBar) {
          bar?.off('change', onScroll);
          bar = host.verticalScrollBar;
          bar.on('change', onScroll);
        }
        if (owed !== 0) {
          // Measuring an item that was already mounted owes nothing: it is
          // painted at the height just read, and both spacers come from offsets
          // a change inside the window leaves alone. An item the window pulled
          // in above the viewport is different — the spacer rows it replaced
          // were charged at the estimate, which is the only number that exists
          // before it is laid out, so the table under it shrank by the
          // difference and the reader is now that many rows away from the
          // content they were on. Settling it into the scroll position is what
          // makes a three-row wheel tick travel three rows over one-row turns
          // instead of one. See Decision 5.
          // 既にマウントされていた項目の計測は何も借りを作らない: その項目はたった今読んだ高さで描画され、
          // 両スペーサーはウィンドウ内の変化に影響されないオフセットから来るため。ウィンドウがビューポートの
          // 上に引き込んだ項目は事情が異なる — それが置き換えたスペーサー行は見積もり（レイアウト前に存在する
          // 唯一の数値）で計上されていたので、その下の表は差分だけ縮み、読者は読んでいた内容からその行数だけ
          // ずれてしまっている。これをスクロール位置へ精算することで、1 行ずつのターンが並ぶところでも
          // ホイール 1 回の 3 行分の移動が 1 行ではなく 3 行進むようになる。Decision 5 を参照。
          const rows = Math.max(1, Math.round(host.viewport.height));
          const tail = Math.max(0, host.scrollHeight - rows);
          const from = Math.round(host.scrollTop);
          const to = Math.max(0, from - owed);
          // The setter recomputes `_hasManualScroll` from wherever the write
          // lands, and a position one row off the tail takes the shell's bottom
          // pin off for the rest of the session — that was R1-4. Settle only
          // where the reader's own scrolling has already gone, and never onto
          // the tail, so the write cannot change what the pin is doing.
          // セッターは書き込み先の位置から `_hasManualScroll` を再計算し、末尾から 1 行ずれた位置は、
          // その後のセッション中ずっとシェルの下端固定を外してしまう — それが R1-4 だった。精算は読者自身の
          // スクロールが既に到達した範囲でのみ行い、末尾へは決して書き込まないので、この書き込みが
          // 固定の挙動を変えることはない。
          if (from < tail && to < tail) host.scrollTop = to;
        }
        changed = syncWindow(found.root, host) || changed;
        syncVisibleThoughts(host, true);
      }
      if (changed) setRevision((value) => value + 1);
    };

    renderer.on('frame', onFrame);
    return () => {
      renderer.off('frame', onFrame);
      bar?.off('change', onScroll);
    };
  }, [renderer, trackThinkingVisibility, screenReader]);

  const thoughtVisibility: ThoughtVisibility = {
    visible: visibleThoughts,
    register: registerThought,
  };
  return { rootRef, nodesRef, win, thoughtVisibility };
}

// 【補足】Extract<Union, { kind: 'tool' }> は判別可能ユニオン（discriminated union）から
// kind が 'tool' のメンバー型だけを取り出す。`&` は交差型（intersection）で、既存の型に
// compactToolSummary プロパティを追加した型を作る（Java のサブクラス化に近い用途）。
type ToolPresentationRow = Extract<LiveHistoryItem, { kind: 'tool' }>;

type CompactToolPresentation = ToolPresentationRow & {
  compactToolSummary?: string;
};

// 【補足】同じツールグループ（1 回のモデル応答で発行された複数のツール呼び出し）に属し、
// 成功済みかつ折りたたみ可能なツール（読み取り・検索系など）を 1 枚の要約カード
// （例: "Read 3 files, searched 2 patterns" のような buildToolSummary の文字列）にまとめる。
// 次のいずれかに当てはまるグループはまとめずに個別表示する:
//   - fullDetail（ctrl+O で全展開）または showToolCallDetails が false
//   - グループの一部しか見えていない / ユーザー起動 / サブエージェントや PTY（対話シェル）を含む
//   - メモリ読み書きを含む / 実行中・承認待ち / 成功・キャンセル以外の状態がある
//   - 引数表示が有効で、引数を持つツールがある
// まとめられなかった残りのツールは要約カードの後に個別カードとして並べる。
function projectCompactToolGroups(
  items: readonly LiveHistoryItem[],
  fullDetail: boolean,
  showToolCallArgs: boolean,
  showToolCallDetails: boolean,
): readonly LiveHistoryItem[] {
  if (fullDetail || !showToolCallDetails) return items;
  const projected: LiveHistoryItem[] = [];
  for (let index = 0; index < items.length; ) {
    const first = items[index];
    const group = first.canonicalHistoryItem;
    if (first.kind !== 'tool' || group?.type !== 'tool_group') {
      projected.push(first);
      index++;
      continue;
    }
    const rows: ToolPresentationRow[] = [];
    let end = index;
    while (end < items.length) {
      const row = items[end];
      if (row.kind !== 'tool' || row.canonicalHistoryItem?.id !== group.id)
        break;
      rows.push(row);
      end++;
    }
    const completeGroup =
      rows.length === group.tools.length &&
      rows.every((row, position) => row.id === group.tools[position].callId);
    const forceIndividual =
      group.isUserInitiated ||
      group.tools.some(
        (tool) => isSubagentToolEntry(tool) || tool.ptyId !== undefined,
      ) ||
      (group.memoryReadCount ?? 0) > 0 ||
      (group.memoryWriteCount ?? 0) > 0 ||
      rows.some(
        (row) => !row.done || row.confirm === 'pending' || row.canonicalPending,
      ) ||
      group.tools.some(
        (tool) =>
          tool.status !== ToolCallStatus.Success &&
          tool.status !== ToolCallStatus.Canceled,
      ) ||
      (showToolCallArgs &&
        group.tools.some(
          (tool) => tool.args != null && Object.keys(tool.args).length > 0,
        ));
    const compact = group.tools.filter(
      (tool) =>
        tool.status === ToolCallStatus.Success &&
        isCollapsibleTool(tool.name) &&
        !tool.images?.length &&
        !tool.omittedImageCount,
    );
    if (!completeGroup || forceIndividual || compact.length === 0) {
      projected.push(...rows);
      index = end;
      continue;
    }
    const compactIds = new Set(compact.map((tool) => tool.callId));
    const summaryRow = rows.find((row) => compactIds.has(row.id))!;
    const presentation: CompactToolPresentation = {
      ...summaryRow,
      renderId: `${summaryRow.renderId ?? summaryRow.id}:compact-${group.id}`,
      compactToolSummary: buildToolSummary(compact, false),
    };
    projected.push(presentation);
    projected.push(...rows.filter((row) => !compactIds.has(row.id)));
    index = end;
  }
  return projected;
}

// 【補足】トランスクリプト表示のメインコンポーネント。処理の流れ:
//   1. 表示対象の項目を絞り込む（canonicalOnly や復元後に非表示の項目を除外し、スクリーンリーダー以外では
//      ツールグループをコンパクト化）。
//   2. 承認待ちのツール項目（awaitingItem）を特定する。
//   3. useTranscriptWindow でマウントする範囲 win を求める。
//   4. 上スペーサー → 範囲内の各項目（エラーバウンダリ付き）→ 下スペーサー の順で描画する。
//      スクリーンリーダーモードでは末尾に「History items X-Y of N」と操作ヘルプを表示する。
// 引数の `= false` などは分割代入（destructuring）での既定値指定。
export function OpenTuiTranscriptView({
  screenReader = false,
  items,
  availableWidth = 80,
  availableTerminalHeight = 24,
  thoughtsExpanded = false,
  showToolCallArgs = false,
  showTimestamps = false,
  showToolCallDetails = true,
  mouseTracking = true,
  awaitingCallId,
  activeShellCallId,
  focusedShellCallId,
  initialAnchor = 'bottom',
  modRows,
}: TranscriptViewProps) {
  const visibleItems = useMemo(
    () =>
      screenReader
        ? items.filter(
            (item) =>
              !item.canonicalOnly && isHistoryItemVisibleAfterRestore(item),
          )
        : projectCompactToolGroups(
            items.filter(
              (item) =>
                !item.canonicalOnly && isHistoryItemVisibleAfterRestore(item),
            ),
            thoughtsExpanded,
            showToolCallArgs,
            showToolCallDetails,
          ),
    [
      items,
      thoughtsExpanded,
      showToolCallArgs,
      showToolCallDetails,
      screenReader,
    ],
  );
  const maxRows = maxHistoryItemRows(availableTerminalHeight);
  const awaitingItem = visibleItems.findLast(
    (item) =>
      item.kind === 'tool' &&
      item.confirm === 'pending' &&
      !item.done &&
      item.id === awaitingCallId,
  );
  const helpText = t(
    'Shift+Up/Down or PageUp/Down to read history; Ctrl+Home/End for first/latest.',
  );
  // The range and help rows share the scroll content the sticky pin rests at
  // the end of, so the bottom clamp pays for the rows they actually paint at
  // the content budget. The range row's own numbers come out of the window, so
  // its widest form — every number as wide as the total — pays for its wrap.
  // 範囲表示行とヘルプ行は、末尾固定（sticky pin）が止まる位置と同じスクロール内容を共有するので、
  // 下端のクランプは、それらが内容の幅予算で実際に描く行数分を差し引く。範囲表示行の数値はウィンドウから
  // 決まるので、最も幅の広い形（すべての数値が総数と同じ桁数）で折り返し行数を見積もる。
  const total = String(visibleItems.length);
  const trailingRows =
    screenReader && visibleItems.length > 0
      ? wrappedRows(historyRangeText(total, total, total), availableWidth) +
        wrappedRows(helpText, availableWidth)
      : 0;
  const { rootRef, nodesRef, win, thoughtVisibility } = useTranscriptWindow(
    visibleItems,
    availableTerminalHeight,
    initialAnchor,
    modRows !== undefined,
    screenReader,
    trailingRows,
  );
  return (
    <box
      flexDirection="column"
      marginLeft={2}
      marginRight={2}
      ref={(el) => {
        rootRef.current = el as Renderable | null;
      }}
    >
      <box height={win.topPad} flexShrink={0} />
      {visibleItems.slice(win.start, win.end).map((item) => {
        const key = itemKey(item);
        return (
          <box
            key={key}
            id={screenReader ? `screen-reader-item-${key}` : undefined}
            flexDirection="column"
            marginTop={itemMarginTop(item.kind)}
            ref={(el) => {
              if (el) {
                nodesRef.current.set(key, { item, node: el as Renderable });
              } else {
                nodesRef.current.delete(key);
              }
            }}
          >
            <OpenTuiErrorBoundary
              fallback={renderNothing}
              onError={(error, info) => logItemFailure(error, item, info)}
            >
              <TranscriptItem
                item={item}
                maxRows={maxRows}
                terminalHeight={availableTerminalHeight}
                width={availableWidth}
                thoughtsExpanded={thoughtsExpanded}
                thoughtVisibility={thoughtVisibility}
                showToolCallArgs={showToolCallArgs}
                showTimestamps={showTimestamps}
                showToolCallDetails={showToolCallDetails}
                mouseTracking={mouseTracking}
                awaitingApproval={item === awaitingItem}
                modRows={modRows}
                shellFocus={
                  item.kind === 'tool' &&
                  !item.done &&
                  item.id === activeShellCallId
                    ? item.id === focusedShellCallId
                      ? 'focused'
                      : 'available'
                    : undefined
                }
              />
            </OpenTuiErrorBoundary>
          </box>
        );
      })}
      <box height={win.bottomPad} flexShrink={0} />
      {screenReader && visibleItems.length > 0 && (
        <>
          <text id="screen-reader-history-window">
            {historyRangeText(
              String(win.visibleStart + 1),
              String(win.visibleEnd),
              total,
            )}
          </text>
          <text id="screen-reader-history-help">{helpText}</text>
        </>
      )}
    </box>
  );
}

// 【補足】1 つの履歴項目を、その kind に応じた行コンポーネントへ振り分けるディスパッチャー。
// default 節の `const exhaustive: never = item;` は網羅性チェック: 新しい kind がユニオン型に
// 追加されたのにここに case がないと、item が never に代入できずコンパイルエラーになる
// （冒頭コメントの「すべての kind が何かを描く」という契約を型で強制している）。
function TranscriptItem({
  item,
  maxRows,
  terminalHeight,
  width,
  thoughtsExpanded,
  thoughtVisibility,
  showToolCallArgs,
  showTimestamps,
  showToolCallDetails,
  mouseTracking,
  awaitingApproval,
  shellFocus,
  modRows,
}: {
  item: LiveHistoryItem;
  maxRows: number;
  terminalHeight: number;
  width: number;
  thoughtsExpanded: boolean;
  thoughtVisibility: ThoughtVisibility;
  showToolCallArgs: boolean;
  showTimestamps: boolean;
  showToolCallDetails: boolean;
  mouseTracking: boolean;
  awaitingApproval: boolean;
  shellFocus?: 'available' | 'focused';
  modRows?: TranscriptViewProps['modRows'];
}) {
  switch (item.kind) {
    case 'user':
      return <UserRow text={item.text} />;
    case 'assistant':
      return (
        <AssistantRow
          id={item.id}
          text={item.text}
          streaming={item.streaming}
          timestamp={showTimestamps ? item.timestamp : undefined}
          isFirstOfReply={item.canonicalHistoryItem?.type !== 'gemini_content'}
          modRows={modRows}
        />
      );
    case 'thinking':
      return (
        <ThinkingRow
          item={item}
          allExpanded={thoughtsExpanded}
          mouseTracking={mouseTracking}
          modRows={modRows}
          thoughtVisibility={thoughtVisibility}
        />
      );
    case 'tool':
      return (
        <ToolCard
          item={item}
          maxRows={maxRows}
          terminalHeight={terminalHeight}
          width={width}
          fullDetail={thoughtsExpanded}
          showToolCallArgs={showToolCallArgs}
          showToolCallDetails={showToolCallDetails}
          mouseTracking={mouseTracking}
          awaitingApproval={awaitingApproval}
          shellFocus={shellFocus}
        />
      );
    case 'task':
      return <TaskCard item={item} />;
    case 'image':
      return (
        <text fg={C.dim} {...selectionProps()}>
          {`[inline image: ${item.mimeType}]`}
        </text>
      );
    case 'compaction':
      return <CompactionRow compression={item.compression} />;
    case 'info':
      if (item.presentation === 'subscription-success') {
        return (
          <box flexDirection="column">
            {item.text.split('\n').map((line, index) =>
              index < 2 ? (
                <box key={index} flexDirection="row">
                  <text fg={C.green} flexShrink={0}>
                    {'✓ '}
                  </text>
                  <text fg={C.text} {...selectionProps()}>
                    {sanitizeTerminalText(line.slice(2))}
                  </text>
                </box>
              ) : (
                <box key={index} paddingLeft={2}>
                  <text fg={C.dim} {...selectionProps()}>
                    {sanitizeTerminalText(line.trimStart())}
                  </text>
                </box>
              ),
            )}
          </box>
        );
      }
      // 下の JSX コメントの訳: そうしないと（flexShrink={0} がないと）折り返したメッセージが接頭辞を縮め、
      // その末尾の空白が落ちてしまう。
      return (
        <box flexDirection="row">
          {/* A wrapped message would otherwise shrink the prefix and drop its
              trailing space. */}
          <text fg={C.dim} flexShrink={0}>{`${ICON.CIRCLE_FILLED} `}</text>
          <text fg={C.dim} {...selectionProps()}>
            {sanitizeTerminalText(item.text)}
          </text>
        </box>
      );
    case 'error':
      return (
        <ErrorRow
          text={
            item.text ===
            'Your login credentials are no longer valid. Run /auth to sign in again.'
              ? t(item.text)
              : item.text
          }
          hint={item.hint}
        />
      );
    case 'warning':
      return (
        <box flexDirection="row">
          <text fg={C.yellow} flexShrink={0}>{`${ICON.TRIANGLE} `}</text>
          <text fg={C.yellow} {...selectionProps()}>
            {sanitizeTerminalText(item.text)}
          </text>
        </box>
      );
    case 'retry':
      return (
        <RetryRows
          message={item.message}
          attempt={item.attempt}
          maxRetries={item.maxRetries}
          delayMs={item.delayMs}
          startedAt={item.startedAt}
        />
      );
    case 'stop-hook':
      return <StopHookRow message={item.message} />;
    case 'goal':
      return <GoalCard item={item} />;
    case 'away-recap':
      return <AwayRecapRow text={item.text} />;
    case 'user-shell':
      return <UserShellRow text={item.text} />;
    case 'advisor':
      return <AdvisorRow text={item.text} model={item.model} />;
    case 'arena-agent':
      return <ArenaAgentRow agent={item.agent} />;
    case 'arena-session':
      return <ArenaSessionRow item={item} />;
    default: {
      const exhaustive: never = item;
      return exhaustive;
    }
  }
}

function UserRow({ text }: { text: string }) {
  const meta = userMessageMeta();
  // 下の JSX コメントの訳: 記号自身のテキストノード内の末尾空白は、兄弟要素が全幅を必要とした途端に
  // 押し出されてしまうので、隙間は構造（固定幅の box）で作る。
  return (
    <box flexDirection="row">
      {/* A trailing space in the glyph's own text node is squeezed out as soon
          as the sibling needs the full width, so the gap is structural. */}
      <box width={STATUS_INDICATOR_WIDTH}>
        <text fg={meta.color}>{meta.glyph}</text>
      </box>
      <text fg={meta.color} {...selectionProps()}>
        {sanitizeTerminalText(text)}
      </text>
    </box>
  );
}

function AssistantRow({
  id,
  text,
  streaming,
  timestamp,
  isFirstOfReply,
  modRows,
}: {
  id: string;
  text: string;
  streaming: boolean;
  timestamp?: number;
  isFirstOfReply: boolean;
  modRows?: TranscriptViewProps['modRows'];
}) {
  const meta = assistantMessageMeta();
  // The Mods can rewrite how a complete, nonblank block is drawn. The item
  // keeps its original text.
  // Mod は、完了済みで空でないブロックの描き方を書き換えられる。項目自体は元のテキストを保持する。
  // 【補足】Mod はユーザーが追加できる表示拡張（packages/core の mods/ 配下）。useModRow が
  // Mod の結果（書き換え後の text）を非同期に取得し、なければ元の text で描画する。
  const modInput = useMemo<ModAssistantMessageInput | undefined>(
    () =>
      modRows && !streaming && text.trim().length > 0
        ? {
            surface: 'terminal',
            component: 'AssistantMessage',
            requestId: id,
            props: { text, isFirstOfReply },
          }
        : undefined,
    [modRows, streaming, id, text, isFirstOfReply],
  );
  const modProps = useModRow(modRows?.config, modRows?.sessionId, modInput);
  const content = sanitizeTerminalText(
    assistantMarkdownForRender(modProps?.text ?? text, streaming),
  );
  // The two shapes differ, and `output.showTimestamps` is a setting the dialog
  // can flip mid-session: without keys the stamped branch's second child would
  // reuse the unstamped one's and keep the flexGrow it was given (Decision 11).
  // 2 つの形（時刻あり / なし）は構造が異なり、`output.showTimestamps` はセッション途中でダイアログから
  // 切り替えられる設定である: key がないと、時刻ありの分岐の 2 番目の子が時刻なしの分岐の子を再利用し、
  // そこで与えられていた flexGrow を引き継いでしまう（Decision 11）。
  // 【補足】React は同じ位置・同じ型の要素を再利用（reconcile）するため、異なる key を付けて
  // 別物として作り直させている。
  const row = (
    <box key="bare" flexDirection="row">
      <box width={STATUS_INDICATOR_WIDTH}>
        <text fg={meta.color}>{meta.glyph}</text>
      </box>
      <box flexGrow={1}>
        <markdown
          content={content}
          syntaxStyle={SYNTAX}
          streaming={streaming}
        />
      </box>
    </box>
  );
  if (timestamp === undefined) return row;
  return (
    <box key="stamped" flexDirection="column">
      <text fg={C.dim}>{formatClockTime(timestamp)}</text>
      {row}
    </box>
  );
}

function ThinkingRow({
  item,
  allExpanded,
  mouseTracking,
  modRows,
  thoughtVisibility: { register, visible },
}: {
  item: LiveThinkingItem;
  allExpanded: boolean;
  mouseTracking: boolean;
  modRows?: TranscriptViewProps['modRows'];
  thoughtVisibility: ThoughtVisibility;
}) {
  const [clickedOpen, setClickedOpen] = useState(false);
  // ink resolves a thought as the global ctrl+O toggle or its own clicked-open
  // head id, so switching the global back off leaves a hand-opened thought open.
  // Ink は思考の展開状態を「全体の ctrl+O 切り替え」か「その思考自身がクリックで開かれたか」で決めるので、
  // 全体の切り替えをオフに戻しても、手動で開いた思考は開いたままになる。
  const expanded = allExpanded || clickedOpen;
  // A live thought has no stamped duration yet; ink re-derives the elapsed
  // time on every render so the pending label carries it.
  // 進行中の思考にはまだ確定した所要時間がない。Ink は描画のたびに経過時間を計算し直し、
  // 進行中ラベルに表示する。
  const durationMs =
    item.durationMs ??
    (item.startedAt === undefined ? undefined : Date.now() - item.startedAt);
  const meta = thinkingMeta(item.done, expanded, durationMs, mouseTracking);
  const text = item.text.trimEnd();
  // The Mods can rewrite how a complete, expanded block is drawn. The item
  // keeps its original text. Ctrl+O needs a fresh visibility sample even
  // when a clicked-open thought stays expanded, since its neighbors can grow.
  // Mod は、完了済みで展開表示されたブロックの描き方を書き換えられる。項目自体は元のテキストを保持する。
  // クリックで開いた思考が展開されたままでも、Ctrl+O の際には可視性を採取し直す必要がある
  // （周囲の項目が大きくなりうるため）。
  // 【補足】useLayoutEffect で register し、可視の思考の集合（visible）に含まれるときだけ
  // useModRow に Mod の実行を許可する（画面外の思考で無駄に Mod を動かさないため）。
  const modInput = useMemo<ModThinkingInput | undefined>(
    () =>
      modRows && item.done && (allExpanded || clickedOpen) && text.trim()
        ? {
            surface: 'terminal',
            component: 'Thinking',
            requestId: item.id,
            props: { text },
          }
        : undefined,
    [modRows, item.done, item.id, allExpanded, clickedOpen, text],
  );
  useLayoutEffect(
    () => (modInput ? register(modInput) : undefined),
    [modInput, register],
  );
  const modProps = useModRow(
    modRows?.config,
    modRows?.sessionId,
    modInput,
    modInput !== undefined && visible.has(modInput),
  );
  const body = modProps?.text ?? text;
  return (
    <box
      flexDirection="column"
      onMouseUp={() => {
        if (item.done) setClickedOpen((v) => !v);
      }}
    >
      <box flexDirection="row">
        <text fg={meta.color}>
          {meta.icon} {meta.label}
          {meta.hint ? ` ${meta.hint}` : ''}
        </text>
      </box>
      {!meta.collapsed && body ? (
        <box flexDirection="row">
          <box width={STATUS_INDICATOR_WIDTH} />
          <box flexGrow={1}>
            <markdown
              content={sanitizeTerminalText(body)}
              syntaxStyle={SYNTAX_DIM}
              streaming={!item.done}
              fg={C.dim}
            />
          </box>
        </box>
      ) : null}
    </box>
  );
}

// 【補足】ツール呼び出し 1 件のカード。ヘッダー行（状態記号 + ツール名 + 説明 + 要約）と、
// 折りたたまれていなければ本体（引数行・ToolCardBody の出力）を描く。
// compactToolSummary があれば（projectCompactToolGroups でまとめられた場合）要約 1 行だけを描く。
// `attributes={1}` は太字、128 は取り消し線、129 は太字 + 取り消し線（ビットフラグ）。
function ToolCard({
  item,
  maxRows,
  terminalHeight,
  width,
  fullDetail,
  showToolCallArgs,
  showToolCallDetails,
  mouseTracking,
  awaitingApproval,
  shellFocus,
}: {
  item: CompactToolPresentation;
  maxRows: number;
  terminalHeight: number;
  width: number;
  fullDetail: boolean;
  showToolCallArgs: boolean;
  showToolCallDetails: boolean;
  mouseTracking: boolean;
  awaitingApproval: boolean;
  shellFocus?: 'available' | 'focused';
}) {
  const [clickedOpen, setClickedOpen] = useState(false);
  const status = toolStatusMeta(item);
  if (item.compactToolSummary !== undefined) {
    return (
      <box flexDirection="row">
        <box width={STATUS_INDICATOR_WIDTH}>
          <text fg={status.color}>{status.glyph}</text>
        </box>
        <text fg={C.text} attributes={1} flexGrow={1} {...selectionProps()}>
          {item.compactToolSummary}
        </text>
      </box>
    );
  }
  const name = toolCardName(item.tool);
  // ink's CollapsibleToolGroupMessage keeps a call open while it needs an
  // answer: the card is the only surface carrying the payload being approved.
  // Ink の CollapsibleToolGroupMessage は、応答が必要な呼び出しを開いたままにする: 承認対象の
  // 内容（ペイロード）を表示しているのはこのカードだけだから。
  const collapsed =
    !showToolCallDetails &&
    !clickedOpen &&
    !fullDetail &&
    item.confirm !== 'pending';
  const description =
    item.description ?? toolCardDescription(item.tool, item.args);
  // Measure on the same basis the render uses: a live description (e.g. a
  // shell command) can carry newlines that each become a physical row while
  // costing zero columns in the cap math, so fold them first like the
  // fallback path does (R6-2).
  // 描画と同じ基準で計測する: ライブの説明文（例: シェルコマンド）は改行を含みうり、各改行は物理的な 1 行に
  // なるのに上限計算では 0 桁として扱われてしまうので、フォールバック経路と同様に先に折りたたむ（R6-2）。
  const text = toolCardText(description);
  // The description stays visible while a call awaits approval: an MCP
  // confirmation body shows only the server and tool names, so the card is
  // the only surface carrying the arguments (R5-9) — the settled 5-row cap
  // would hide the tail of exactly the payload being approved. The pending
  // budget stays viewport- and payload-aware (pendingCardMaxRows): the
  // confirmation renders in flow below the transcript, and a hook-forced
  // confirmation renders this same payload in its body, so the card must
  // yield rows for it or ctrl-s expansion pushes the options off screen.
  // 呼び出しが承認待ちの間は説明文を表示したままにする: MCP の確認本文はサーバー名とツール名しか
  // 表示しないので、引数を表示しているのはこのカードだけになる（R5-9）— 確定時の 5 行上限では、まさに
  // 承認対象のペイロードの末尾が隠れてしまう。承認待ち時の行数予算はビューポートとペイロードを考慮する
  // （pendingCardMaxRows）: 確認 UI はトランスクリプトの下に流れとして描かれ、フックが強制した確認では
  // 同じペイロードがその本文にも描かれるので、カードはその分の行を譲らなければならない。さもないと
  // ctrl-s での展開が選択肢を画面外へ押し出してしまう。
  const cap = capToolCardDescription(
    text,
    name,
    width,
    item.confirm === 'pending' && !item.done
      ? pendingCardMaxRows(terminalHeight, getCachedStringWidth(text), width)
      : TOOL_CARD_DESCRIPTION_ROWS,
  );
  const suffix = toolCardSummarySuffix(item.done, item.summary);
  // ink measures the args row against the header's own inner width (the status
  // glyph's columns are not available to it), so the wrapped-row cap bounds
  // what actually reaches the screen.
  // Ink は引数行を、ヘッダー自身の内側の幅（状態記号の列は使えない）に対して計測するので、
  // 折り返し行数の上限が実際に画面に出る量を抑える。
  const innerWidth = width - STATUS_INDICATOR_WIDTH;
  const argsRow =
    showToolCallArgs && item.args
      ? formatInlineToolArgsJson(
          item.args,
          description,
          fullDetail,
          innerWidth > 0 ? innerWidth : undefined,
        )
      : undefined;
  // Both states share one tree shape. @opentui/react never clears a prop that a
  // re-render drops, so a collapsed branch of its own shape would leave its
  // glyph box's width stuck on the reconciled header row and clip the title.
  // 両方の状態（折りたたみ / 展開）で同じツリー形状を共有する。@opentui/react は再描画で落とされた
  // prop を決してクリアしないので、折りたたみ用に独自の形状の分岐を作ると、記号用 box の幅が
  // 再利用されたヘッダー行に残ったままになり、タイトルが切れてしまう。
  return (
    <box flexDirection="column">
      <box
        flexDirection="row"
        onMouseUp={() => {
          if (collapsed) setClickedOpen(true);
        }}
      >
        <box width={STATUS_INDICATOR_WIDTH}>
          <text fg={status.color} attributes={status.strikethrough ? 128 : 0}>
            {status.glyph}
          </text>
        </box>
        {collapsed ? (
          <>
            <text
              key="name"
              fg={C.text}
              attributes={status.strikethrough ? 129 : 1}
            >
              {name}
            </text>
            <text
              key="hint"
              fg={C.dim}
            >{` · ${expandHint(mouseTracking)}`}</text>
          </>
        ) : (
          // ink wraps the name and the description as one block, so the
          // continuation rows align under the name and the trailing arrow ends
          // up after the last character. Separate flex siblings cannot do
          // that: they also drop the description's leading space.
          // Ink は名前と説明を 1 つのブロックとして折り返すので、継続行は名前の下に揃い、末尾の矢印は
          // 最後の文字の後ろに来る。別々の flex 兄弟要素ではそうできないうえ、説明の先頭の空白も落ちる。
          <text key="header" flexGrow={1} {...selectionProps()}>
            <span fg={C.text} attributes={status.strikethrough ? 129 : 1}>
              {name}
            </span>
            {cap.description ? (
              <span fg={C.dim}>
                {` ${sanitizeTerminalText(cap.description)}`}
              </span>
            ) : null}
            {suffix ? (
              <span fg={C.dim}>{sanitizeTerminalText(suffix)}</span>
            ) : null}
            {awaitingApproval ? (
              // ink's TrailingIndicator: a primary-coloured arrow at the end of
              // the awaiting call's own row, not a row of its own.
              // Ink の TrailingIndicator と同じ: 承認待ちの呼び出し自身の行末に置く主色の矢印（独立した行ではない）。
              <span fg={C.text}>{' ←'}</span>
            ) : null}
          </text>
        )}
        {shellFocus ? (
          <text fg={C.accent} flexShrink={0}>
            {shellFocus === 'focused' ? ' (Focused)' : ' (ctrl+f to focus)'}
          </text>
        ) : null}
      </box>
      {collapsed ? null : (
        <>
          {cap.hiddenRows > 0 && (
            <text fg={C.dim}>{hiddenTailLinesLabel(cap.hiddenRows)}</text>
          )}
          {argsRow ? (
            <box paddingLeft={STATUS_INDICATOR_WIDTH}>
              <text fg={C.dim} {...selectionProps()}>
                {argsRow}
              </text>
            </box>
          ) : null}
          <ToolCardBody
            item={
              fullDetail && item.detailedDisplay
                ? {
                    ...item,
                    output: sanitizeTerminalText(item.detailedDisplay),
                    diff: undefined,
                    todos: undefined,
                    ansi: undefined,
                    subagentSummary: undefined,
                  }
                : item
            }
            maxRows={maxRows}
            width={width}
          />
        </>
      )}
    </box>
  );
}

// 【補足】ツールカードの本体（結果表示）。優先順位: todo リスト → ANSI グリッド（シェル出力）→
// サブエージェント要約 → diff（ファイル編集）→ プレーンテキスト出力。diff とテキストは
// tailWindow で末尾 maxRows 行だけを表示し、隠れた行数を hiddenLinesLabel()
// （"... first N lines hidden ..."）で示す。
function ToolCardBody({
  item,
  maxRows,
  width,
}: {
  item: LiveToolItem;
  maxRows: number;
  width: number;
}) {
  if (item.todos) {
    return (
      <box paddingLeft={STATUS_INDICATOR_WIDTH}>
        <TodoRows todos={item.todos} />
      </box>
    );
  }
  if (item.ansi) {
    return (
      <box paddingLeft={STATUS_INDICATOR_WIDTH}>
        <AnsiRows
          grid={item.ansi.grid}
          maxWidth={width - STATUS_INDICATOR_WIDTH}
          totalLines={item.ansi.totalLines}
          totalBytes={item.ansi.totalBytes}
        />
      </box>
    );
  }
  if (item.subagentSummary) {
    const summary = item.subagentSummary;
    const toneColor =
      summary.tone === 'success'
        ? C.green
        : summary.tone === 'error'
          ? C.red
          : C.yellow;
    return (
      <box paddingLeft={STATUS_INDICATOR_WIDTH + 1} flexDirection="row">
        <text fg={toneColor}>{`${summary.glyph} `}</text>
        <text fg={C.text} attributes={1}>
          {sanitizeTerminalText(summary.prefix)}
        </text>
        <text fg={C.dim} {...selectionProps()}>
          {sanitizeTerminalText(truncateResultDisplayChars(summary.rest))}
        </text>
      </box>
    );
  }
  if (item.diff) {
    const lines = renderDiffBody(item.diff.fileDiff);
    const window = tailWindow(lines, maxRows);
    return (
      <box paddingLeft={STATUS_INDICATOR_WIDTH} flexDirection="column">
        {window.hiddenCount > 0 && (
          <text fg={C.dim}>{hiddenLinesLabel(window.hiddenCount)}</text>
        )}
        {window.visible.map((line, i) => (
          <box key={`${i}`} flexDirection="row">
            {line.map((span, j) => (
              <text key={`${j}`} fg={span.color} {...selectionProps()}>
                {span.text}
              </text>
            ))}
          </box>
        ))}
      </box>
    );
  }
  const output = truncateResultDisplayChars(item.output);
  if (!output) return null;
  const lines = sanitizeTerminalText(output).split('\n');
  const window = tailWindow(lines, maxRows);
  return (
    <box paddingLeft={STATUS_INDICATOR_WIDTH} flexDirection="column">
      {window.hiddenCount > 0 && (
        <text fg={C.dim}>{hiddenLinesLabel(window.hiddenCount)}</text>
      )}
      {window.visible.map((line, i) => (
        <text key={`${i}`} fg={C.text} {...selectionProps()}>
          {line}
        </text>
      ))}
      {item.visionBridgeNotice ? (
        <text fg={C.dim}>{sanitizeTerminalText(item.visionBridgeNotice)}</text>
      ) : null}
    </box>
  );
}

// 【補足】サブエージェント等のバックグラウンドタスクのカード（名前・説明と進捗行の一覧）。
function TaskCard({
  item,
}: {
  item: Extract<LiveHistoryItem, { kind: 'task' }>;
}) {
  return (
    <box flexDirection="column">
      <box flexDirection="row">
        <text fg={C.text} attributes={1}>
          {TOOL_GLYPH_RUNNING}
        </text>
        <text fg={C.text} attributes={1}>
          {` ${sanitizeTerminalText(item.name)}`}
        </text>
        {item.description ? (
          <text fg={C.dim}> {sanitizeTerminalText(item.description)}</text>
        ) : null}
      </box>
      {item.progress.map((line, i) => (
        <text key={`${i}`} fg={C.dim} {...selectionProps()}>
          {sanitizeTerminalText(line)}
        </text>
      ))}
    </box>
  );
}

const TOOL_GLYPH_RUNNING = ICON.CIRCLE_LEFT_HALF;

// 【補足】会話履歴の圧縮（コンテキストウィンドウ節約のための要約）の状態行。
// 圧縮中はアクセント色の「…」、完了後は緑の記号（ICON.DIAMOND）を付け、本文は
// getCompressionStatusText() の文言（圧縮前後のトークン数など）を表示する。
function CompactionRow({
  compression,
}: {
  compression: Extract<LiveHistoryItem, { kind: 'compaction' }>['compression'];
}) {
  const text = getCompressionStatusText({
    isPending: compression.isPending,
    originalTokenCount: compression.originalTokenCount,
    newTokenCount: compression.newTokenCount,
    compressionStatus: compression.compressionStatus,
    originalTokenCountIsEstimated: compression.originalTokenCountIsEstimated,
    newTokenCountIsEstimated: compression.newTokenCountIsEstimated,
  });
  const color = compression.isPending ? C.accent : C.green;
  return (
    <box flexDirection="row">
      <box width={2}>
        <text fg={color}>{compression.isPending ? '…' : ICON.DIAMOND}</text>
      </box>
      <text fg={color} {...selectionProps()}>
        {text}
      </text>
    </box>
  );
}

function ErrorRow({ text, hint }: { text: string; hint?: string }) {
  // 下の JSX コメントの訳: Ink のエラー接頭辞は共有の ICON.CROSS ではなく、文字そのままの ✕ である。
  return (
    <box flexDirection="row">
      {/* ink's error prefix is a literal ✕, not the shared ICON.CROSS. */}
      <text fg={C.red} flexShrink={0}>
        {'✕ '}
      </text>
      <text fg={C.red} {...selectionProps()}>
        {sanitizeTerminalText(text)}
        {hint ? (
          <span fg={C.dim}>{` (${sanitizeTerminalText(hint)})`}</span>
        ) : null}
      </text>
    </box>
  );
}

// 【補足】API のレート制限等による再試行待ちの表示。setInterval で 1 秒ごとに now を更新して
// 再描画し、残り秒数のカウントダウンを表示する（アンマウント時に clearInterval で停止）。
function RetryRows({
  message,
  attempt,
  maxRetries,
  delayMs,
  startedAt,
}: {
  message?: string;
  attempt: number;
  maxRetries: number;
  delayMs: number;
  startedAt: number;
}) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const remainingSec = Math.max(
    0,
    Math.ceil((delayMs - (now - startedAt)) / 1000),
  );
  return (
    <box flexDirection="column">
      <text fg={C.red} {...selectionProps()}>
        {sanitizeTerminalText(
          message ?? t('Rate limit exceeded. Please wait and try again.'),
        )}
      </text>
      <text fg={C.yellow}>
        {`↻ ${t(
          'Retrying in {{seconds}} seconds… (attempt {{attempt}}/{{maxRetries}})',
          {
            seconds: String(remainingSec),
            attempt: String(attempt),
            maxRetries: String(maxRetries),
          },
        )}`}
      </text>
    </box>
  );
}

function StopHookRow({ message }: { message: string }) {
  return (
    <box flexDirection="column">
      <text fg={C.accent}>{'⎿ Stop says:'}</text>
      <text fg={C.text} {...selectionProps()}>
        {`  ${sanitizeTerminalText(message)}`}
      </text>
    </box>
  );
}

// 【補足】ゴール（/goal で設定する長期目標）の状態カード。表示内容（アイコン・タイトル・色など）は
// ../utils/goal-card-view.ts の describeGoalCard（./live-session-model.ts が再エクスポート）が決め、
// ここは描画だけを行う。旧形式のデータは
// LegacyGoalCard で描く。
function GoalCard({
  item,
}: {
  item: Extract<LiveHistoryItem, { kind: 'goal' }>;
}) {
  if (item.legacy) {
    return <LegacyGoalCard legacy={item.legacy} />;
  }
  const view = describeGoalCard(item.snapshot, item.cause);
  if (view.state === 'hidden') return null;
  if (view.state === 'cleared') {
    return <text fg={C.dim}>Goal cleared</text>;
  }
  const color = goalColor(view.color);
  return (
    <box flexDirection="column">
      <box flexDirection="row">
        <text fg={color}>
          {view.icon} {view.title}
        </text>
        {view.subtitle ? <text fg={C.dim}>{` · ${view.subtitle}`}</text> : null}
      </box>
      <text fg={C.text} {...selectionProps()}>
        {`  ${sanitizeTerminalText(view.objective)}`}
      </text>
      {view.reason ? (
        <text fg={C.dim} {...selectionProps()}>
          {`  ${sanitizeTerminalText(view.reason)}`}
        </text>
      ) : null}
    </box>
  );
}

function LegacyGoalCard({ legacy }: { legacy: LiveGoalLegacyData }) {
  const view = describeLegacyGoalCard(legacy);
  if (view.state === 'hidden') return null;
  if (view.state === 'checking') {
    return (
      <box flexDirection="column">
        <text fg={C.yellow}>{view.title}</text>
        <text fg={C.dim}>{`  ${sanitizeTerminalText(view.condition)}`}</text>
        {view.judgeReason ? (
          <text
            fg={C.dim}
          >{`  ${sanitizeTerminalText(view.judgeReason)}`}</text>
        ) : null}
      </box>
    );
  }
  const color = goalColor(view.color);
  return (
    <box flexDirection="column">
      <box flexDirection="row">
        <text fg={color}>
          {view.icon} {view.title}
        </text>
        {view.subtitle ? <text fg={C.dim}>{` · ${view.subtitle}`}</text> : null}
      </box>
      <text fg={C.dim}>{`  ${sanitizeTerminalText(view.condition)}`}</text>
      {view.lastCheck ? (
        <text fg={C.dim}>{`  ${sanitizeTerminalText(view.lastCheck)}`}</text>
      ) : null}
    </box>
  );
}

// ink AwayRecapMessage parity: `※` gutter + "recap:" label, all dim; the
// recap scrolls with the conversation instead of pinning above the input.
// Ink の AwayRecapMessage と同等: `※` の行頭記号 + "recap:" ラベルで、すべて薄い色。
// 要約（離席中の出来事のまとめ）は入力欄の上に固定せず、会話と一緒にスクロールする。
function AwayRecapRow({ text }: { text: string }) {
  return (
    <box flexDirection="row">
      <text fg={C.dim} flexShrink={0}>{`${ICON.REFERENCE} `}</text>
      <text fg={C.dim} attributes={1} flexShrink={0}>
        {'recap: '}
      </text>
      <text fg={C.dim} attributes={4} {...selectionProps()}>
        {sanitizeTerminalText(text)}
      </text>
    </box>
  );
}

// ink UserShellMessage parity: `$ ` prefix (ink's link color → accent) +
// the command text in the primary color.
// Ink の UserShellMessage と同等: `$ ` 接頭辞（Ink のリンク色 → accent）+ 主色のコマンドテキスト。
function UserShellRow({ text }: { text: string }) {
  return (
    <box flexDirection="row">
      <text fg={C.accent}>{'$ '}</text>
      <text fg={C.text} {...selectionProps()}>
        {sanitizeTerminalText(text)}
      </text>
    </box>
  );
}

// ink AdvisorMessage parity: `/advisor · model` header + the review body as
// markdown. The ink card's border is dropped — the transcript's other cards
// separate with indentation, not boxes.
// Ink の AdvisorMessage と同等: `/advisor · model` のヘッダー + markdown のレビュー本文。
// Ink のカードの枠線は省く — トランスクリプトの他のカードは枠ではなくインデントで区切っているため。
function AdvisorRow({ text, model }: { text: string; model: string }) {
  return (
    <box flexDirection="column">
      <box flexDirection="row">
        <text fg={C.accent} attributes={1}>
          {'/advisor'}
        </text>
        <text fg={C.accent}>{` · ${sanitizeTerminalText(model)}`}</text>
      </box>
      <box paddingLeft={2}>
        <markdown
          content={sanitizeTerminalText(text)}
          syntaxStyle={SYNTAX}
          streaming={false}
        />
      </box>
    </box>
  );
}

// ink getArenaStatusLabel colors mapped onto the live palette (the helper
// returns ink theme hexes, which would not track the OpenTUI theme swap).
// Ink の getArenaStatusLabel の色を、現在のパレットへ対応付けたもの（そのヘルパーは Ink テーマの
// 16 進色を返すので、OpenTUI のテーマ切り替えに追従しない）。
function arenaStatusColor(status: AgentStatus): string {
  switch (status) {
    case AgentStatus.IDLE:
    case AgentStatus.COMPLETED:
      return C.green;
    case AgentStatus.CANCELLED:
      return C.yellow;
    case AgentStatus.FAILED:
      return C.red;
    default:
      return C.dim;
  }
}

// ink ArenaAgentCard parity: status line + tokens + tool calls (+ error).
// Ink の ArenaAgentCard と同等: 状態行 + トークン数 + ツール呼び出し数（+ エラー）。
// 【補足】Arena は同じタスクを複数のエージェント（モデル）に並行実行させて比較する機能。
function ArenaAgentRow({ agent }: { agent: ArenaAgentCardData }) {
  const { icon, text } = getArenaStatusLabel(agent.status);
  const failed = agent.failedToolCalls > 0;
  return (
    <box flexDirection="column">
      <text fg={arenaStatusColor(agent.status)}>
        {`${icon} ${sanitizeTerminalText(agent.label)} · ${text} · ${formatDuration(agent.durationMs)}`}
      </text>
      <text fg={C.dim}>
        {`  Tokens: ${agent.totalTokens.toLocaleString()} (in ${agent.inputTokens.toLocaleString()}, out ${agent.outputTokens.toLocaleString()})`}
      </text>
      <text fg={C.dim}>
        {`  Tool Calls: ${agent.toolCalls}`}
        {failed ? ' (' : null}
        {failed ? (
          <span fg={C.green}>{`✓ ${agent.successfulToolCalls}`}</span>
        ) : null}
        {failed ? (
          <span fg={C.red}>{` ✕ ${agent.failedToolCalls}`}</span>
        ) : null}
        {failed ? ')' : null}
      </text>
      {agent.error ? (
        <text fg={C.red}>{`  ${sanitizeTerminalText(agent.error)}`}</text>
      ) : null}
    </box>
  );
}

// ink ArenaSessionCard parity, mirrored helpers (the ink component keeps
// them module-private): diff counts, file lists, and the common/label-only
// file groups compared across agents.
// Ink の ArenaSessionCard と同等にするための、写し取ったヘルパー群（Ink のコンポーネントはこれらを
// モジュール内に非公開で持っている）: diff の行数集計、ファイル一覧、エージェント間で比較した
// 共通 / 特定エージェントのみのファイルグループ。
function arenaDiffStats(agent: ArenaAgentCardData): {
  additions: number;
  deletions: number;
} {
  if (agent.diffSummary) {
    return {
      additions: agent.diffSummary.additions,
      deletions: agent.diffSummary.deletions,
    };
  }
  if (!agent.diff) return { additions: 0, deletions: 0 };
  let additions = 0;
  let deletions = 0;
  for (const line of agent.diff.split('\n')) {
    if (line.startsWith('+') && !line.startsWith('+++')) additions++;
    else if (line.startsWith('-') && !line.startsWith('---')) deletions++;
  }
  return { additions, deletions };
}

function arenaAgentFiles(agent: ArenaAgentCardData): string[] {
  return (
    agent.modifiedFiles ?? agent.diffSummary?.files.map((f) => f.path) ?? []
  );
}

const ARENA_MAX_FILE_ITEMS = 4;

function arenaFileList(files: string[]): string {
  if (files.length === 0) return 'none';
  const visible = files.slice(0, ARENA_MAX_FILE_ITEMS);
  const suffix =
    files.length > ARENA_MAX_FILE_ITEMS
      ? `, +${files.length - ARENA_MAX_FILE_ITEMS} more`
      : '';
  return `${visible.join(', ')}${suffix}`;
}

// 【補足】全エージェントの変更ファイルを数え、2 つ以上のエージェントが変更したものを 'common'、
// 1 つだけが変更したものを '<label>-only' のグループにまとめる。
function arenaFileGroups(
  agents: ArenaAgentCardData[],
): Array<{ label: string; files: string[] }> {
  const counts = new Map<string, number>();
  for (const agent of agents) {
    for (const file of new Set(arenaAgentFiles(agent))) {
      counts.set(file, (counts.get(file) ?? 0) + 1);
    }
  }
  const common = [...counts.entries()]
    .filter(([, count]) => count > 1)
    .map(([file]) => file)
    .sort();
  const groups = [{ label: 'common', files: common }];
  for (const agent of agents) {
    const unique = arenaAgentFiles(agent)
      .filter((file) => counts.get(file) === 1)
      .sort();
    if (unique.length > 0) {
      groups.push({ label: `${agent.label}-only`, files: unique });
    }
  }
  return groups;
}

// 【補足】Arena セッション全体の結果カード。比較可能な状態（sessionStatus が 'idle' / 'completed'）では
// 「状態・変更ファイル・アプローチ要約・トークン効率」の比較表をツリー記号（├─ / └─）付きで描き、
// 末尾に /arena select の案内を出す。それ以外（キャンセル・失敗）ではタイトルだけを変える。
function ArenaSessionRow({ item }: { item: LiveArenaSessionItem }) {
  const { sessionStatus, agents } = item;
  const comparing = sessionStatus === 'idle' || sessionStatus === 'completed';
  const title = comparing
    ? 'Arena Comparison Summary'
    : sessionStatus === 'cancelled'
      ? 'Arena Cancelled'
      : 'Arena Failed';
  const branch = (index: number, total: number) =>
    index === total - 1 ? '└─' : '├─';
  return (
    <box flexDirection="column">
      <text fg={C.text} attributes={1}>
        {title}
      </text>
      {comparing ? (
        <>
          <text fg={C.text} attributes={1}>
            {'Status Summary:'}
          </text>
          {agents.map((agent, index) => {
            const { text } = getArenaStatusLabel(agent.status);
            return (
              <text key={agent.label} fg={C.dim}>
                {`  ${branch(index, agents.length)} ${sanitizeTerminalText(agent.label)}: `}
                <span fg={arenaStatusColor(agent.status)}>{text}</span>
              </text>
            );
          })}
          <text fg={C.text} attributes={1}>
            {'Files Modified:'}
          </text>
          {arenaFileGroups(agents).map((group, index, groups) => (
            <text key={group.label} fg={C.dim}>
              {`  ${branch(index, groups.length)} ${sanitizeTerminalText(group.label)}: `}
              <span fg={C.text}>
                {sanitizeTerminalText(arenaFileList(group.files))}
              </span>
            </text>
          ))}
          <text fg={C.text} attributes={1}>
            {'Approach Summary:'}
          </text>
          {agents.map((agent, index) => {
            const stats = arenaDiffStats(agent);
            const files = arenaAgentFiles(agent).length;
            const summary =
              agent.approachSummary ?? 'No approach summary available.';
            return (
              <text key={agent.label} fg={C.text}>
                {`  ${branch(index, agents.length)} ${sanitizeTerminalText(agent.label)}: ${sanitizeTerminalText(summary)} `}
                <span fg={C.dim}>
                  {`(${files} ${files === 1 ? 'file' : 'files'}, `}
                </span>
                <span fg={C.green}>{`+${stats.additions}`}</span>
                <span fg={C.dim}> </span>
                <span fg={C.red}>{`-${stats.deletions}`}</span>
                <span fg={C.dim}>{' lines, '}</span>
                <span fg={C.accent}>{agent.toolCalls}</span>
                <span fg={C.dim}>
                  {agent.toolCalls === 1 ? ' tool call)' : ' tool calls)'}
                </span>
              </text>
            );
          })}
          <text fg={C.text} attributes={1}>
            {'Token Efficiency:'}
          </text>
          {agents.map((agent, index) => (
            <text key={agent.label} fg={C.dim}>
              {`  ${branch(index, agents.length)} ${sanitizeTerminalText(agent.label)}: `}
              <span fg={C.text}>
                {`${agent.outputTokens.toLocaleString()} tokens · runtime ${formatDuration(agent.durationMs)}`}
              </span>
            </text>
          ))}
        </>
      ) : null}
      {comparing ? (
        <text fg={C.dim}>
          {'Run '}
          <span fg={C.accent}>{'/arena select'}</span>
          {sessionStatus === 'idle'
            ? ' to view detailed diff or pick a winner.'
            : ' to pick a winner.'}
        </text>
      ) : null}
    </box>
  );
}
