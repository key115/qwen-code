import type {
  DaemonMessage,
  DaemonMessageToolCall,
  DaemonMessageToolCallContent,
  DaemonMessageToolCallStatus,
  DaemonMessageToolKind,
  DaemonMessageToolCallLocation,
  DaemonMessageTodoItem,
  DaemonAssistantMessage,
  DaemonInsightErrorMessage,
  DaemonInsightProgressMessage,
  DaemonInsightReadyMessage,
  DaemonPlanMessage,
  DaemonSystemMessage,
  DaemonThinkingMessage,
  DaemonToolGroupMessage,
  DaemonUserMessage,
  DaemonUserShellMessage,
} from './messageTypes.js';
import type { DaemonStreamingState } from '@qwen-code/web-shell/daemon-react-sdk';

// 【補足】このファイルの役割: UI コンポーネントが使う型の窓口。messageTypes.ts の Daemon* 型に
// 短い別名（Message, ACPToolCall など）を付けて再公開するほか、ターン折りたたみ・権限確認ダイアログ・
// スラッシュコマンド一覧・モデル一覧の型を定義する。components/ や hooks/ の多くがここから import する。
// 【補足】`export type A = B` は型の別名（type alias）で、実行時には何も残らない。
export type Message = DaemonMessage;
export type ACPToolCall = DaemonMessageToolCall;
export type ToolCallContent = DaemonMessageToolCallContent;
export type ToolCallStatus = DaemonMessageToolCallStatus;
export type ToolKind = DaemonMessageToolKind;
export type ToolCallLocation = DaemonMessageToolCallLocation;
export type TodoItem = DaemonMessageTodoItem;
export type StreamingState = DaemonStreamingState;

export type UserMessage = DaemonUserMessage;
export type AssistantMessage = DaemonAssistantMessage;
export type ThinkingMessage = DaemonThinkingMessage;
export type InsightErrorMessage = DaemonInsightErrorMessage;
export type InsightProgressMessage = DaemonInsightProgressMessage;
export type InsightReadyMessage = DaemonInsightReadyMessage;
export type ToolGroupMessage = DaemonToolGroupMessage;
export type PlanMessage = DaemonPlanMessage;
export type SystemMessage = DaemonSystemMessage;
export type UserShellMessage = DaemonUserShellMessage;

/**
 * Collapse state attached to a turn's leading user-message row. A "turn" spans
 * one user message up to (but not including) the next, and when collapsed its
 * intermediate steps (thinking, tool calls, mid-turn assistant text) are hidden,
 * leaving only the prompt and the final answer. Carried on the user
 * `DisplayItem` so the row can render its own expand/collapse toggle.
 *
 * 日本語
 * ターン先頭のユーザーメッセージ行に付く「折りたたみ状態」。1 つの「ターン」は、あるユーザーメッセージから
 * 次のユーザーメッセージの直前までを指す。折りたたむと途中のステップ（思考・ツール呼び出し・ターン途中の
 * アシスタント文）が隠れ、プロンプトと最終回答だけが残る。ユーザーの `DisplayItem` に載せて運ぶことで、
 * その行が自分で展開/折りたたみトグルを描画できる。
 */
export interface TurnCollapseHead {
  /** id of the turn's user message; the key used to toggle the turn. （ターンのユーザーメッセージ ID。トグル操作のキーになる） */
  turnId: string;
  /** whether the turn's intermediate steps are currently hidden. （途中のステップが現在隠れているか） */
  collapsed: boolean;
  /** number of display rows hidden behind the toggle while collapsed. （折りたたみ中にトグルの裏に隠れている表示行の数） */
  hiddenCount: number;
  /**
   * Wall-clock span from the prompt to the turn's last step, in ms. Derived
   * from block timestamps (so it survives replay); undefined when either end
   * lacks a timestamp. Approximate — a step's own runtime past its start is not
   * captured.
   *
   * 日本語
   * プロンプトからターン最後のステップまでの実時間（ミリ秒）。ブロックのタイムスタンプから導出するので
   * リプレイ後も残る。どちらかの端にタイムスタンプが無ければ undefined。近似値であり、
   * 最後のステップ自身が開始後にかかった実行時間は含まれない。
   */
  elapsedMs?: number;
  /**
   * Per-turn token usage, summed from the main assistant messages and root
   * subagent execution summaries. Both fields are present together or the pair
   * is undefined (older sessions stamp no usage).
   *
   * 日本語
   * ターンごとのトークン使用量。メインのアシスタントメッセージと、ルートのサブエージェント実行サマリーから合算する。
   * 2 つのフィールドは必ず揃って存在するか、揃って undefined（古いセッションは使用量を記録していない）。
   */
  inputTokens?: number;
  outputTokens?: number;
  /** Cached-read tokens — a subset of inputTokens, surfaced only when > 0. （キャッシュから読まれたトークン数。inputTokens の内数で、0 より大きいときだけ表示） */
  cachedTokens?: number;
  /** Number of tool calls shown in this turn. （このターンに表示されるツール呼び出しの数） */
  toolCallCount?: number;
  /** Number of assistant thinking blocks shown in this turn. （このターンに表示されるアシスタントの思考ブロックの数） */
  thinkingCount?: number;
  /**
   * Prompt wall-clock (ms) for a still-running turn. Present only while the turn
   * is active; the row ticks `now - liveStartedAt` once a second so the elapsed
   * advances smoothly instead of jumping per step. Absent once complete, when
   * the frozen `elapsedMs` is shown.
   *
   * 日本語
   * 実行中ターンのプロンプト開始時刻（実時間、ミリ秒）。ターンが動いている間だけ存在し、行は 1 秒ごとに
   * `now - liveStartedAt` を再計算して、経過時間がステップ単位で飛ばずに滑らかに進むようにする。
   * 完了後は無くなり、確定値の `elapsedMs` が表示される。
   */
  liveStartedAt?: number;
}

export interface ContentBlock {
  type: 'text' | 'image' | 'diff';
  text?: string;
  path?: string;
  oldText?: string;
  newText?: string;
  source?: { type: string; media_type: string; data: string };
}

// 【補足】ツール実行の権限確認（「このコマンドを実行してよいか？」）で表示する選択肢の種類:
// 今回だけ許可 / 常に許可 / 今回だけ拒否 / 常に拒否。
export type PermissionOptionKind =
  | 'allow_once'
  | 'allow_always'
  | 'reject_once'
  | 'reject_always';

export interface PermissionOption {
  id: string;
  label: string;
  kind?: PermissionOptionKind;
}

// 【補足】daemon から届く権限確認要求（ACP の session/request_permission に相当）。
// UI はこれを元に確認ダイアログを表示し、選ばれた options[].id を daemon へ返す。
export interface PermissionRequest {
  id: string;
  sessionId?: string;
  toolCallId?: string;
  title?: string;
  toolKind?: string;
  /** Canonical tool name (from the ACP frame's `_meta.toolName`). （正規のツール名（ACP フレームの `_meta.toolName` 由来）） */
  toolName?: string;
  /** Whether this permission includes a diff the host can preview. （この権限要求に、ホストがプレビューできる差分が含まれるか） */
  hasDiffPreview?: boolean;
  todoPlan?: {
    planId: string;
    sourceCallId: string;
  };
  content: ContentBlock[];
  options: PermissionOption[];
  contentIsInput?: boolean;
  rawInput?: Record<string, unknown>;
  kind?: string;
}

// 【補足】入力欄の `/` 補完に出すスラッシュコマンド 1 件分の情報。
export interface CommandInfo {
  name: string;
  description: string;
  completionLabel?: string;
  completionSection?: string;
  completionPriority?: number;
  argumentHint?: string;
  subcommands?: string[];
  source?: string;
  displayCategory?: 'custom' | 'skill' | 'system';
  autoSubmit?: boolean;
}

// 【補足】選択可能なモデル 1 件分。modalities はそのモデルが受け付ける入力（画像・PDF 等）。
export interface ModelInfo {
  id: string;
  baseModelId?: string;
  label?: string;
  authType?: string;
  contextWindow?: number;
  modalities?: {
    image?: boolean;
    pdf?: boolean;
    audio?: boolean;
    video?: boolean;
  };
  isRuntime?: boolean;
}
