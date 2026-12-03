import type { Message, PermissionRequest } from '../adapters/types.js';
import type { PromptFile, PromptImage } from '../adapters/promptTypes.js';
import type { ComposerSubmitMetadata } from '../hooks/useComposerCore.js';

// 【補足】このファイルの役割:
// チャット画面（chat-core/ChatSurface.tsx）とバックエンド別コントローラーとの間の「契約（contract）」を
// 型だけで定義する。バックエンドは 2 種類あり、どちらもここの SessionChatController を実装する:
// - daemon 版: client/daemon/chat-controller.ts / useDaemonChatController.ts
// - managed 版: client/components/managed/chat-controller.ts / use-managed-chat-controller.ts
// 画面側はこの型だけに依存するので、バックエンドの種類で分岐せずに同じ UI を描画できる
// （Java でいうインターフェースによる抽象化）。
//
// 【補足】「インテント（intent）」= ユーザー操作（送信・キャンセル・承認など）の要求。結果は 2 段階で表す:
// - Admission（受理）: バックエンドが要求を受け付けたか。'unknown' は通信断などで判定できない状態。
// - Outcome（成立）: 要求の効果が実際に確定したか。'unsettled' はまだ確証が無い状態。
// 「受理された」ことと「効果が確定した」ことは別物として扱う（chat-core/intent.ts の resolveOutcome 参照）。
export type Admission = 'accepted' | 'rejected' | 'unknown';

export type Outcome = 'established' | 'unsettled' | 'failed';

// 【補足】インテントの対象。セッション ID は必須で、ターン／試行／リクエストの ID は分かる範囲で付ける。
export interface IntentTarget {
  readonly sessionId: string;
  readonly turnId?: string;
  readonly attemptId?: string;
  readonly requestId?: string;
}

export interface IntentResult {
  readonly admission: Admission;
  // Absent when admission is rejected; established/failed require an
  // accepted admission, unsettled accompanies accepted or unknown.
  // 日本語: admission が rejected のときは無い。established/failed は accepted のときだけで、
  // unsettled は accepted または unknown に伴う。
  readonly outcome?: Outcome;
  readonly target: IntentTarget;
}

// 【補足】追跡中の操作（ChatOperation）の状態。pending（開始前）→ running（実行中）→
// established（成立）/ failed（失敗）、または確証待ちの unsettled。
export type OperationState =
  | 'pending'
  | 'running'
  | 'established'
  | 'unsettled'
  | 'failed';

// 【補足】インテントの種類: 送信、キャンセル、ツール承認、質問への回答、コンテキスト圧縮、
// セッションのライフサイクル操作（close/archive 等）、MCP 関連。
export type IntentKind =
  | 'submit'
  | 'cancel'
  | 'approval'
  | 'question'
  | 'compression'
  | 'lifecycle'
  | 'mcp';

export interface ChatOperation {
  readonly id: string;
  readonly kind: IntentKind;
  readonly state: OperationState;
  readonly target: IntentTarget;
}

// 【補足】チャット全体の段階。operations から deriveChatPhase()（chat-core/intent.ts）で導出され、
// 送信ボタン／停止ボタンの表示切り替えなどに使われる。
export type ChatPhase =
  | 'idle'
  | 'submitting'
  | 'running'
  | 'cancelling'
  | 'failed';

export interface PendingApproval {
  readonly id: string;
  // Superseded approvals render as superseded, never as applied; they leave
  // this list only when the backend confirms the decision against the
  // still-current request.
  // 日本語: 置き換えられた（superseded）承認は「適用済み」ではなく「置き換え済み」として描画する。
  // この一覧から消えるのは、バックエンドがまだ有効なリクエストに対する決定を確認したときだけ。
  readonly status: 'pending' | 'superseded';
  // Render-ready request for the shared ToolApproval input. Backend-neutral
  // (the shared adapters/types model), so the surface never branches on kind.
  // 日本語: 共有の ToolApproval 入力にそのまま渡せる形のリクエスト。バックエンド非依存
  // （共通の adapters/types のモデル）なので、画面側は kind で分岐しない。
  readonly request: PermissionRequest;
}

export interface PendingQuestion {
  readonly id: string;
  // Render-ready request for the shared AskUserQuestion input.
  // 日本語: 共有の AskUserQuestion 入力にそのまま渡せる形のリクエスト。
  readonly request: PermissionRequest;
}

export interface QuestionAnswer {
  readonly questionId: string;
  readonly value: string;
  // Present when the card carries stable backend option ids or separate free
  // text; `value` remains the rendered, comma-joined legacy representation.
  // 日本語: カードがバックエンドの安定した選択肢 ID や、別枠の自由記述テキストを持つときに付く。
  // `value` は従来どおり、表示用にカンマ区切りで連結した表現のまま。
  readonly optionIds?: readonly string[];
  readonly text?: string;
}

// 【補足】入力欄（composer）から送信される内容: テキスト、添付画像・ファイル、補助メタデータ。
export interface ComposerSubmit {
  readonly text: string;
  readonly images?: readonly PromptImage[];
  readonly files?: readonly PromptFile[];
  readonly metadata?: ComposerSubmitMetadata;
}

// 【補足】以下 3 つは、画面の各領域（モデル選択・承認モード選択・コンテキスト使用量）を操作する
// サブコントローラー。バックエンドが対応していなければ SessionChatController 側で undefined になる。
export interface ModelSelectionController {
  readonly models: readonly { modelId: string; label: string }[];
  readonly selectedModelId?: string;
  select(modelId: string): Promise<IntentResult>;
}

export interface ApprovalSelectionController {
  readonly mode: string;
  readonly availableModes: readonly string[];
  select(mode: string): Promise<IntentResult>;
}

export interface ContextUsageController {
  readonly usageKnown: boolean;
  readonly inputTokens?: number;
  readonly contextWindowSize?: number;
  compress(): Promise<IntentResult>;
}

export type SessionLifecycleAction =
  | 'close'
  | 'archive'
  | 'unarchive'
  | 'delete';

// 【補足】セッション操作（名前変更・エクスポート・ライフサイクル）。`export?()` のように `?` が付いた
// メソッドは任意実装で、バックエンドが対応しない場合は存在しない。
export interface SessionOpsController {
  rename(title: string): Promise<IntentResult>;
  export?(): Promise<IntentResult>;
  lifecycle?(action: SessionLifecycleAction): Promise<IntentResult>;
}

// 【補足】各 UI 領域を表示・有効化できるかのフラグ一覧（chat-core/capabilities.ts で組み立てる）。
export interface ChatCapabilities {
  readonly contextUsage: boolean;
  readonly usageStats: boolean;
  readonly modelSelection: boolean;
  readonly approvalSelection: boolean;
  readonly sessionOps: boolean;
  readonly conversationSearch: boolean;
  readonly goalDisplay: boolean;
  readonly terminal: boolean;
  readonly tasks: boolean;
  readonly diagnostics: boolean;
  readonly artifacts: boolean;
}

// 【補足】ステータス表示用の事実（キューに溜まった送信数、ゴール実行中か）。
export interface ChatStatusFacts {
  readonly queueLength: number;
  readonly goalActive: boolean;
}

export interface SessionChatController {
  // Identity only; the surface never branches on it.
  // 日本語: 識別用のみ。画面側はこれで分岐しない。
  readonly kind: 'daemon' | 'managed';
  readonly sessionId: string;
  readonly storageKey: string;
  // Opaque identifier of the active (FIFO-head) live turn, when known. Lets
  // the surface distinguish a delayed stop settlement for an older turn from a
  // newer turn running in the same session.
  // 日本語: アクティブな（FIFO 先頭の）ライブターンの不透明な識別子（分かる場合）。古いターンに対する
  // 遅れて届いた停止の確定と、同じセッションで実行中の新しいターンとを画面側が区別できるようにする。
  readonly activeTurnId?: string;

  // In-flight and recently settled intents, observable across refresh.
  // Retention is bounded: at most the latest terminal entry per kind and
  // target, readable until acknowledged. Rejected requests carry no outcome
  // and are not tracked as operations.
  // 日本語: 実行中および最近確定したインテント。リフレッシュをまたいでも観測できる。
  // 保持数には上限があり、種類と対象ごとに最新の終端エントリを最大 1 つ、確認（acknowledge）されるまで読める。
  // 拒否されたリクエストは outcome を持たず、操作としては追跡されない。
  readonly operations: readonly ChatOperation[];

  // 【補足】会話メッセージと履歴読み込みの状態。loadOlder() で古い履歴をページング読み込みする。
  readonly messages: readonly Message[];
  readonly transcriptState: 'loading' | 'ready' | 'error';
  readonly hasOlderHistory?: boolean;
  readonly loadingOlderHistory?: boolean;
  readonly historyCapacityReached?: boolean;
  readonly historyPaginationError?: boolean;
  loadOlder?(options?: { force?: boolean }): Promise<void>;

  // `cancelling` is derived from an unestablished cancel operation and
  // persists until settlement evidence arrives.
  // 日本語: `cancelling` は未成立のキャンセル操作から導出され、確定の証拠が届くまで続く。
  readonly phase: ChatPhase;
  submit(input: ComposerSubmit): Promise<IntentResult>;
  cancel(): Promise<IntentResult>;

  readonly pendingApprovals: readonly PendingApproval[];
  readonly pendingQuestions: readonly PendingQuestion[];
  respondApproval(id: string, optionId: string): Promise<IntentResult>;
  respondQuestion(
    id: string,
    answers: readonly QuestionAnswer[],
  ): Promise<IntentResult>;

  // A region renders only when its sub-controller is present; capability
  // flags are derived from the same facts and gate auxiliary controls.
  // 日本語: 各領域は、そのサブコントローラーが存在するときだけ描画される。capability フラグは
  // 同じ事実から導出され、補助的なコントロールの表示可否を決める。
  readonly modelSelection?: ModelSelectionController;
  readonly approvalSelection?: ApprovalSelectionController;
  readonly contextUsage?: ContextUsageController;
  readonly sessionOps?: SessionOpsController;

  readonly statusFacts: ChatStatusFacts;
  readonly capabilities: ChatCapabilities;
}
