/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 会話履歴（フィード）に並ぶメッセージの「見た目の配置ルール」を一元管理する。
// - INDENT: ツール結果などの字下げ幅（列数）
// - getSpacingCategory / getSpacingGap: メッセージ同士の間に何行空けるか
// - FoldLevel / getNextFoldLevel: ツール出力の折りたたみ状態と Ctrl+O での切り替え順
// 主に components/messages/ 配下（ToolShared.tsx、ThinkingMessage.tsx、ToolGroupSummary.tsx など）から参照される。
// 数値を各コンポーネントに直書きすると縦線や記号の位置がずれるため、ここに集めている。

/**
 * Unified semantic indentation constants for message layout.
 *
 * Visual alignment rules:
 * - FEED_LEFT_OFFSET (1): Top-level feed glyphs/rails sit off the hard edge
 * - TOOL_HEADER (1): Tool status marker aligns with feed rails
 * - TOOL_CONTENT (3): Tool result connector is nested two columns below header
 * - TOOL_PAYLOAD (5): Tool result body/payload sits after the connector rail
 */
// メッセージの配置に使う、用途別の共通インデント。
// FEED_LEFT_OFFSET（1）で最上位の記号と縦線を左端から離す。
// TOOL_HEADER（1）でツールの状態記号をフィードの縦線にそろえ、TOOL_CONTENT（3）で結果の接続線をそこから 2 列下げる。
// 結果本文は接続線の後ろの TOOL_PAYLOAD（5）に置く。
export const INDENT = {
  /** Shared top-level feed inset for visual rails and status markers. */
  // 最上位のフィードで縦線と状態記号に共通して使う左端からの余白。
  FEED_LEFT_OFFSET: 1,
  /** Tool header indent — top-level status marker aligns with feed rails */
  // ツール見出しのインデント。
  // 最上位の状態記号をフィードの縦線にそろえる。
  TOOL_HEADER: 1,
  /** Tool result connector rail indent */
  // ツール結果をつなぐ縦線のインデント。
  TOOL_CONTENT: 3,
  /** Tool payload/body indent after a two-column rail marker */
  // 2 列幅の接続記号に続くツール結果本文のインデント。
  TOOL_PAYLOAD: 5,
  /** ToolGroup right padding */
  // ToolGroup の右側の内余白。
  TOOL_GROUP_PADDING_RIGHT: 2,
  /** Standard prefix width for "▪ ", "> ", "✕ " */
  // 「▪ 」「> 」「✕ 」の接頭辞に使う標準幅。
  PREFIX_WIDTH_STANDARD: 2,
  /** Status indicator width from ToolShared */
  // ToolShared で定めた状態表示の幅。
  STATUS_INDICATOR_WIDTH: 2,
} as const;
// 【補足】`as const` を付けると各プロパティが readonly かつリテラル型（例: 1 ではなく型も `1`）になる。
// Java の static final 定数の集まりに近く、誤って書き換えるとコンパイルエラーになる。

// ---------------------------------------------------------------------------
// Spacing Category
// ---------------------------------------------------------------------------
// メッセージ間の余白の分類。

/**
 * Every history item type maps to exactly one SpacingCategory.
 * MessageSlot uses this to determine inter-message gap.
 */
// 履歴項目の各種別は一つの SpacingCategory に対応する。
// MessageSlot はこれを使ってメッセージ間の余白を決める。
export type SpacingCategory =
  | 'user-input' // UserMessage, UserShellMessage, HintMessage（ユーザー入力系）
  | 'model-output' // AssistantMessage, AssistantMessageContent（モデル出力系）
  | 'thinking' // ThinkingMessage（モデルの思考の表示）
  | 'tool-group' // ToolGroupMessage（ツール呼び出しのまとまり）
  | 'system-notice' // InfoMessage, WarningMessage, ErrorMessage, CompressionMessage（システム通知系）
  | 'structural' // about, help, stats, model, quit, lists, etc.（about、help、stats、model、quit、各種一覧など。）
  | 'topic'; // TopicMessage (when rendered at top level)（TopicMessage を最上位に描画する場合。）

/**
 * Map a HistoryItem.type string to its SpacingCategory.
 */
// HistoryItem.type の文字列から SpacingCategory を求める。
export function getSpacingCategory(itemType: string): SpacingCategory {
  // 【補足】'gemini' / 'gemini_content' はモデル応答の種別名（Gemini CLI からのフォーク由来の名前）で、
  // Qwen を含むどのモデルの応答でもこの名前が使われる。未知の種別は 'structural' 扱いにする。
  switch (itemType) {
    case 'user':
    case 'user_shell':
    case 'hint':
      return 'user-input';

    case 'gemini':
    case 'gemini_content':
    case 'custom_content':
      return 'model-output';

    case 'thinking':
      return 'thinking';

    case 'tool_group':
      return 'tool-group';

    case 'info':
    case 'warning':
    case 'error':
    case 'compression':
    case 'model_queue':
      return 'system-notice';

    case 'about':
    case 'help':
    case 'stats':
    case 'model_stats':
    case 'tool_stats':
    case 'model':
    case 'quit':
    case 'subagent':
      return 'structural';

    default:
      return 'structural';
  }
}

/**
 * Spacing rules table — single source of truth for inter-message gaps.
 *
 * Returns the marginTop value (in lines) for a message of `current` category
 * when preceded by a message of `prev` category.
 */
// メッセージ間の余白はこの表で一元管理する。
// カテゴリ prev の次にカテゴリ current のメッセージが来たとき、その marginTop を行数で返す。
export function getSpacingGap(
  prev: SpacingCategory | undefined,
  current: SpacingCategory,
): number {
  // First message — one line gap after banner
  // 最初のメッセージはバナーの後に 1 行空ける。
  if (prev === undefined) {
    return 1;
  }

  // Thinking is a prelude to the next model action. Attach it directly to the
  // following assistant text or tool group while keeping all other visible
  // top-level feed blocks on the normal one-line rhythm.
  // 思考表示は次のモデルの動作への前置きなので、直後のアシスタントのテキストやツール群と詰めて表示する。
  // それ以外の最上位の表示ブロックでは通常どおり 1 行空ける。
  if (
    prev === 'thinking' &&
    (current === 'model-output' || current === 'tool-group')
  ) {
    return 0;
  }

  // Visible top-level feed blocks keep a consistent one-line rhythm. Internal
  // component rows (tool result connectors, thinking rails, borders) own their
  // own compact spacing and do not go through MessageSlot.
  // 表示中の最上位ブロックは一律 1 行の間隔で並べる。
  // ツール結果の接続線や思考欄の縦線、枠線などの内部行は各コンポーネントで間隔を詰めて配置し、MessageSlot は通さない。
  return 1;
}

// ---------------------------------------------------------------------------
// FoldLevel (Phase 7 prep — defined here for type reference)
// ---------------------------------------------------------------------------
// FoldLevel。
// 第 7 段階の準備として、型を参照できるようここで定義する。

/**
 * Fold state for ToolGroup rendering.
 *
 * Fold levels:
 *   GroupCollapsed    → Entire ToolGroup displays as one summary line
 *   GroupExpandedToolCollapsed → Display tool header list (no output)
 *   FullyExpanded    → Display full tool output
 */
// ToolGroup を表示するときの折りたたみ状態。
// GroupCollapsed はグループ全体を 1 行の概要にし、GroupExpandedToolCollapsed はツールの見出し一覧だけを表示し、FullyExpanded はツールの出力全体を表示する。
export enum FoldLevel {
  /** Entire ToolGroup collapsed to one summary line */
  // ToolGroup 全体を 1 行の概要にまとめる。
  GroupCollapsed = 0,
  /** Group expanded, but internal tools are collapsed (headers only) */
  // グループを展開し、各ツールは見出しだけに折りたたむ。
  GroupExpandedToolCollapsed = 1,
  /** Group expanded, and internal tools also expanded (full output) */
  // グループと各ツールを展開し、出力全体を表示する。
  FullyExpanded = 2,
}

// ---------------------------------------------------------------------------
// Fold Cycle Configuration
// ---------------------------------------------------------------------------
// 折りたたみ状態を切り替える順序の設定。

/**
 * Controls whether Ctrl+O cycles through 2 or 3 fold levels.
 *
 * - `'2-level'`: Cycles between FullyExpanded ↔ GroupExpandedToolCollapsed.
 *    This is the simpler mode — tools are either shown with headers-only
 *    or fully expanded. GroupCollapsed (single summary line) is not reachable
 *    via Ctrl+O, but can still be set programmatically per-group.
 *
 * - `'3-level'`: Cycles through FullyExpanded → GroupCollapsed →
 *    GroupExpandedToolCollapsed → FullyExpanded. This gives users access to
 *    the fully collapsed summary-line view via Ctrl+O.
 *
 * Change this value to switch the global Ctrl+O behavior.
 */
// Ctrl+O で切り替える折りたたみ状態を 2 段階か 3 段階に設定する。
// 2-level は FullyExpanded と GroupExpandedToolCollapsed を切り替え、出力全体か見出しだけを表示する。
// 1 行の概要にする GroupCollapsed には Ctrl+O で移れないが、プログラムからグループごとに指定できる。
// 3-level は FullyExpanded、GroupCollapsed、GroupExpandedToolCollapsed の順に巡って最初に戻り、Ctrl+O でも 1 行の概要を選べる。
// この値で全体の Ctrl+O の動作を切り替える。
export type FoldCycleMode = '2-level' | '3-level';

/**
 * Active fold cycle mode for Ctrl+O.
 * Set to '2-level' for simple expand/collapse, or '3-level' for full tri-state cycling.
 */
// Ctrl+O で使用する切り替え方式。
// 単純に展開と折りたたみを切り替えるなら 2-level、三つの状態を順に巡るなら 3-level を指定する。
// 【補足】現在は '2-level' 固定。コード上の定数なので、ユーザー設定では変更できない。
export const FOLD_CYCLE_MODE: FoldCycleMode = '2-level';

/**
 * Compute the next fold level based on the configured cycle mode.
 *
 * 2-level: FullyExpanded(2) ↔ GroupExpandedToolCollapsed(1)
 * 3-level: FullyExpanded(2) → GroupCollapsed(0) → GroupExpandedToolCollapsed(1) → FullyExpanded(2)
 */
// 設定した方式から次の折りたたみ状態を求める。
// 2 段階では FullyExpanded（2）と GroupExpandedToolCollapsed（1）を往復する。
// 3 段階では FullyExpanded（2）、GroupCollapsed（0）、GroupExpandedToolCollapsed（1）の順で最初に戻る。
export function getNextFoldLevel(
  current: FoldLevel,
  mode: FoldCycleMode = FOLD_CYCLE_MODE,
): FoldLevel {
  if (mode === '2-level') {
    return current === FoldLevel.FullyExpanded
      ? FoldLevel.GroupExpandedToolCollapsed
      : FoldLevel.FullyExpanded;
  }
  // 3-level cycle
  // 3 段階で状態を切り替える。
  switch (current) {
    case FoldLevel.FullyExpanded:
      return FoldLevel.GroupCollapsed;
    case FoldLevel.GroupCollapsed:
      return FoldLevel.GroupExpandedToolCollapsed;
    case FoldLevel.GroupExpandedToolCollapsed:
      return FoldLevel.FullyExpanded;
    default:
      return FoldLevel.FullyExpanded;
  }
}
