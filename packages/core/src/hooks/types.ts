/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import type { ChildProcess } from 'child_process';
import type { ToolArtifact } from '../tools/tools.js';
import type { TaskStatus } from '../agents/tasks/types.js';
import { createDebugLogger } from '../utils/debugLogger.js';

// 【補足】このファイルの役割: フック（hooks）システム全体で共有する型・列挙・出力クラスを定義する。
// フックとは、ツール実行前後やプロンプト送信時などのイベントで、ユーザー設定のコマンド/HTTP/関数/LLM プロンプトを
// 実行し、その結果（JSON）で処理をブロック・許可・追加コンテキスト注入などに使う仕組み。
// - 設定の型: CommandHookConfig / HttpHookConfig / FunctionHookConfig / PromptHookConfig（hookRegistry.ts が読む）
// - イベントごとの入力型: PreToolUseInput など（hookEventHandler.ts が組み立ててフックへ渡す）
// - 出力クラス: DefaultHookOutput とイベント別サブクラス（主に createHookOutput() で生成。hookSystem.ts、
//   user-prompt-submit.ts、core/toolHookTriggers.ts などが判定メソッドを使う。hookAggregator.ts は直接 new する）
// - プロセス実行管理: AsyncHookRegistry 等の非同期フック用の型
// 入出力の JSON フィールド名が snake_case（session_id 等）なのは、外部スクリプトとの互換（Claude Code の
// フック仕様に合わせた形式）のため【推測】。

const debugLogger = createDebugLogger('TRUSTED_HOOKS');

// 【補足】フック設定がどこから来たか（プロジェクト設定 / ユーザー設定 / システム / 拡張機能 / セッション内登録）。
// TypeScript の文字列 enum は Java の enum と違い、実体は「名前→文字列値」のオブジェクトになる。
export enum HooksConfigSource {
  Project = 'project',
  User = 'user',
  System = 'system',
  Extensions = 'extensions',
  Session = 'session',
}

/**
 * Event names for the hook system
 *
 * 日本語
 * フックシステムのイベント名。設定ファイルの hooks キー（例: "PreToolUse": [...]）と一致する。
 */
export enum HookEventName {
  // PreToolUse - Before tool execution
  // PreToolUse - ツール実行の前
  PreToolUse = 'PreToolUse',
  // PostToolUse - After tool execution
  // PostToolUse - ツール実行の後
  PostToolUse = 'PostToolUse',
  // PostToolUseFailure - After tool execution fails
  // PostToolUseFailure - ツール実行が失敗した後
  PostToolUseFailure = 'PostToolUseFailure',
  // PostToolBatch - After a batch of tool calls resolves
  // PostToolBatch - 一まとまりのツール呼び出しがすべて完了した後
  PostToolBatch = 'PostToolBatch',
  // Notification - When notifications are sent
  // Notification - 通知が送られるとき
  Notification = 'Notification',
  // UserPromptSubmit - When the user submits a prompt
  // UserPromptSubmit - ユーザーがプロンプトを送信したとき
  UserPromptSubmit = 'UserPromptSubmit',
  // UserPromptExpansion - When a slash command expands into a prompt
  // UserPromptExpansion - スラッシュコマンドがプロンプトに展開されるとき
  UserPromptExpansion = 'UserPromptExpansion',
  // SessionStart - When a new session is started
  // SessionStart - 新しいセッションが開始されたとき
  SessionStart = 'SessionStart',
  // Stop - Right before Claude concludes its response
  // Stop - アシスタント（原文では Claude）が応答を終える直前
  Stop = 'Stop',
  // MessageDisplay - Fires repeatedly as the assistant's reply streams, before Stop
  // MessageDisplay - アシスタントの応答がストリーミングされる間、Stop より前に繰り返し発火する
  MessageDisplay = 'MessageDisplay',
  // SubagentStart - When a subagent (Task tool call) is started
  // SubagentStart - サブエージェント（Task ツール呼び出し）が開始されたとき
  SubagentStart = 'SubagentStart',
  // SubagentStop - Right before a subagent (Task tool call) concludes its response
  // SubagentStop - サブエージェント（Task ツール呼び出し）が応答を終える直前
  SubagentStop = 'SubagentStop',
  // PreCompact - Before conversation compaction
  // PreCompact - 会話の圧縮（compaction）の前
  PreCompact = 'PreCompact',
  // PostCompact - After conversation compaction
  // PostCompact - 会話の圧縮の後
  PostCompact = 'PostCompact',
  // SessionEnd - When a session is ending
  // SessionEnd - セッションが終了するとき
  SessionEnd = 'SessionEnd',
  // SessionDelete - After an explicitly selected session is deleted
  // SessionDelete - 明示的に選択されたセッションが削除された後
  SessionDelete = 'SessionDelete',
  // When a permission dialog is displayed
  // 権限確認ダイアログが表示されるとき
  PermissionRequest = 'PermissionRequest',
  // When AUTO-mode classification denies a tool call
  // AUTO モードの分類器がツール呼び出しを拒否したとき
  PermissionDenied = 'PermissionDenied',
  // StopFailure - When the turn ends due to an API error (instead of Stop)
  // StopFailure - API エラーでターンが終了したとき（Stop の代わりに発火）
  StopFailure = 'StopFailure',
  // TodoCreated - When a new todo item is added to the list (Qwen Code specific)
  // TodoCreated - Todo リストに新しい項目が追加されたとき（Qwen Code 独自）
  TodoCreated = 'TodoCreated',
  // TodoCompleted - When a todo item's status changes to 'completed' (Qwen Code specific)
  // TodoCompleted - Todo 項目の状態が 'completed' に変わったとき（Qwen Code 独自）
  TodoCompleted = 'TodoCompleted',
  // InstructionsLoaded - When an instruction or context file is loaded
  // InstructionsLoaded - 指示ファイルやコンテキストファイル（QWEN.md 等）が読み込まれたとき
  InstructionsLoaded = 'InstructionsLoaded',
  // 【補足】FileChanged - 監視対象ファイルが追加・変更・削除されたとき（hookSystem.ts のファイル監視から発火）
  FileChanged = 'FileChanged',
}

/**
 * Hook execution phase for todo events
 * Used to split validation from side effects for atomic updates
 *
 * 日本語
 * Todo イベント用のフック実行フェーズ。
 * 原子的（atomic）な更新のため、検証と副作用を分けるのに使う。
 * 【補足】検証フェーズでブロックされれば Todo は保存されず、保存後に PostWrite フェーズで副作用系フックを走らせる。
 */
export enum HookPhase {
  /** Validation phase - hooks should only check and return block/approve decisions, no side effects （検証フェーズ: フックはチェックして block/approve を返すだけで、副作用を起こしてはならない） */
  Validation = 'validation',
  /** PostWrite phase - hooks can perform side effects (logging, HTTP sync, etc.) after data is persisted （書き込み後フェーズ: データ永続化の後に副作用（ログ記録、HTTP 同期など）を実行できる） */
  PostWrite = 'postWrite',
}

/**
 * Fields in the hooks configuration that are not hook event names
 *
 * 日本語
 * hooks 設定のうち、フックのイベント名ではないフィールド。hookRegistry.ts が設定を走査する際に読み飛ばす。
 */
export const HOOKS_CONFIG_FIELDS = ['enabled', 'disabled', 'notifications'];

/**
 * Hook configuration entry for command hooks
 *
 * 日本語
 * コマンドフック（シェルコマンドを子プロセスで実行し、stdin に JSON 入力を渡して stdout の JSON を結果とする）の設定項目。
 * 【補足】async: true なら結果を待たずにバックグラウンド実行（AsyncHookRegistry で管理）。
 * type: HookType.Command のようにリテラル型を持つことで、HookConfig ユニオン型の判別（discriminated union）ができる。
 */
export interface CommandHookConfig {
  type: HookType.Command;
  command: string;
  name?: string;
  description?: string;
  timeout?: number;
  source?: HooksConfigSource;
  env?: Record<string, string>;
  async?: boolean;
  shell?: 'bash' | 'powershell';
  /** Custom status message to display while hook is executing （フック実行中に表示するカスタムのステータスメッセージ） */
  statusMessage?: string;
}

/**
 * Hook configuration entry for HTTP hooks
 *
 * 日本語
 * HTTP フック（指定 URL へ JSON を POST し、レスポンスを結果とする）の設定項目。
 * 【補足】allowedEnvVars はヘッダー等で展開してよい環境変数の許可リスト（秘密情報の漏えい防止）。
 * URL の安全性は urlValidator.ts で検証される。once は一度だけ実行するフラグ。
 */
export interface HttpHookConfig {
  type: HookType.Http;
  url: string;
  headers?: Record<string, string>;
  allowedEnvVars?: string[];
  timeout?: number;
  if?: string;
  name?: string;
  description?: string;
  statusMessage?: string;
  once?: boolean;
  source?: HooksConfigSource;
}

/**
 * Hook execution outcome - describes the result of hook execution
 *
 * 日本語
 * フック実行の結果区分。
 * 【補足】文字列リテラルのユニオン型（union type）で、Java の enum のように取りうる値を限定する。
 */
export type HookExecutionOutcome =
  | 'success' // Hook executed successfully （正常に実行された）
  | 'blocking' // Hook blocked the operation （フックが操作をブロックした）
  | 'non_blocking_error' // Hook failed but doesn't block （フックは失敗したがブロックはしない）
  | 'cancelled' // Hook was cancelled/aborted by the caller （呼び出し側によりキャンセル/中断された）
  | 'timeout'; // Hook ran past its timeout; distinct from a user cancel （タイムアウトを超過した。ユーザーによるキャンセルとは区別する）

/**
 * Context provided to function hooks for state access
 *
 * 日本語
 * 関数フックに状態参照用として渡されるコンテキスト。
 */
export interface FunctionHookContext {
  /** Optional messages for conversation context （会話コンテキストとしてのメッセージ。任意） */
  messages?: Array<Record<string, unknown>>;
  /** Optional tool use ID for关联 to specific tool call （特定のツール呼び出しと関連付けるためのツール使用 ID。任意。原文に中国語「关联（関連付け）」が混在） */
  toolUseID?: string;
  /** Optional abort signal for cancellation （キャンセル用の中断シグナル（AbortSignal）。任意） */
  signal?: AbortSignal;
}

/**
 * Function hook callback type
 * Supports both simple boolean semantics and complex HookOutput semantics
 * - Return boolean: true=success, false=blocking error
 * - Return HookOutput: for advanced control over hook behavior
 * - Return undefined: treated as {continue: true} (success)
 *
 * 日本語
 * 関数フックのコールバック型。単純な boolean の意味づけと、より複雑な HookOutput の意味づけの両方に対応する。
 * - boolean を返す: true=成功、false=ブロッキングエラー
 * - HookOutput を返す: フックの挙動を細かく制御したい場合
 * - undefined を返す: {continue: true}（成功）として扱う
 * 【補足】関数フックは設定ファイルではなくコード（SDK やセッション内登録）から登録されるフック。
 */
export type FunctionHookCallback = (
  input: HookInput,
  context?: FunctionHookContext,
) => Promise<HookOutput | boolean | undefined>;

/**
 * Hook configuration entry for function hooks (Session Hook specific)
 *
 * 日本語
 * 関数フックの設定項目（セッションフック専用）。
 */
export interface FunctionHookConfig {
  type: HookType.Function;
  id?: string;
  name?: string;
  description?: string;
  timeout?: number;
  callback: FunctionHookCallback;
  errorMessage: string;
  statusMessage?: string;
  /** Optional callback invoked on successful hook execution （フック実行成功時に呼ばれるコールバック。任意） */
  onHookSuccess?: (result: HookExecutionResult) => void;
}

/**
 * LLM Hook response format - used by prompt hooks
 *
 * 日本語
 * LLM フックの応答形式。プロンプトフックで使う（LLM にこの JSON 形式で答えさせる）。
 */
export interface LLMHookResponse {
  /** true = allow operation, false = block operation （true = 操作を許可、false = 操作をブロック） */
  ok: boolean;
  /** Decision reason (required when ok=false, shown to user) （判断理由。ok=false のとき必須で、ユーザーに表示される） */
  reason?: string;
  /** Optional additional context to add to conversation （会話に追加するコンテキスト。任意） */
  additionalContext?: string;
}

/**
 * Hook configuration entry for prompt hooks
 * Sends hook input to LLM for single-turn evaluation
 *
 * 日本語
 * プロンプトフックの設定項目。フック入力を LLM に送り、1 ターンで評価させる。
 */
export interface PromptHookConfig {
  type: HookType.Prompt;
  /** Prompt template with $ARGUMENTS placeholder for hook input JSON （プロンプトのテンプレート。$ARGUMENTS がフック入力 JSON に置換される） */
  prompt: string;
  /** Optional model override (defaults to the user's current model) （使用モデルの上書き。省略時はユーザーの現在のモデル） */
  model?: string;
  /** Timeout in seconds (default 30) （タイムアウト秒数。既定 30） */
  timeout?: number;
  name?: string;
  description?: string;
  source?: HooksConfigSource;
  statusMessage?: string;
}

/**
 * Messages provider callback type for automatically passing conversation history
 * to function hooks during execution
 *
 * 日本語
 * 関数フックの実行時に会話履歴を自動で渡すための、メッセージ提供コールバックの型。
 */
export type MessagesProvider = () => Array<Record<string, unknown>> | undefined;

// 【補足】4 種類のフック設定のユニオン型。`hook.type` で switch すると、各 case 内で
// TypeScript が型を自動で絞り込む（型の narrowing）。getHookKey() がその例。
export type HookConfig =
  | CommandHookConfig
  | HttpHookConfig
  | FunctionHookConfig
  | PromptHookConfig;

/**
 * Hook definition with matcher
 *
 * 日本語
 * matcher 付きのフック定義。
 * 【補足】matcher はツール名などに対するパターン（例: "Bash|Edit"）で、一致したときだけ hooks を実行する。
 * sequential: true ならフックを並列ではなく順番に実行する。
 */
export interface HookDefinition {
  matcher?: string;
  sequential?: boolean;
  hooks: HookConfig[];
}

/**
 * Hook implementation types
 *
 * 日本語
 * フックの実装種別。
 */
export enum HookType {
  Command = 'command',
  Http = 'http',
  Function = 'function',
  Prompt = 'prompt',
}

/**
 * Generate a unique key for a hook configuration
 *
 * 日本語
 * フック設定の一意キーを生成する。
 * 【補足】hookPlanner.ts が同じフックの重複実行を除くのに使う（name があれば "name:本体" 形式）。
 */
export function getHookKey(hook: HookConfig): string {
  const name = hook.name ?? '';
  switch (hook.type) {
    case HookType.Command:
      return name ? `${name}:${hook.command}` : hook.command;
    case HookType.Http:
      return name ? `${name}:${hook.url}` : hook.url;
    case HookType.Function:
      return name
        ? `${name}:${hook.id ?? 'function'}`
        : (hook.id ?? 'function');
    case HookType.Prompt:
      return name ? `${name}:${hook.prompt}` : hook.prompt;
    default:
      return name || 'unknown';
  }
}

/**
 * Decision types for hook outputs
 *
 * 日本語
 * フック出力の判断（decision）の種類。'block' と 'deny'、'approve' と 'allow' は実質同義（互換のため両方受け付ける）。
 */
export type HookDecision = 'ask' | 'block' | 'deny' | 'approve' | 'allow';

/**
 * Base hook input - common fields for all events
 *
 * 日本語
 * フック入力の基底。全イベント共通のフィールド（フックのプロセスへ JSON で渡される）。
 */
export interface HookInput {
  session_id: string;
  source_type?: string;
  source_id?: string;
  transcript_path: string;
  cwd: string;
  hook_event_name: string;
  timestamp: string;
  /**
   * Approval mode of the session. Tool and subagent events report the mode
   * that applied to them instead.
   *
   * 日本語
   * セッションの承認モード。ツール/サブエージェントのイベントでは、代わりにそれらに適用されたモードを報告する。
   */
  permission_mode?: PermissionMode;
  /** Present only when the event fires inside a subagent. （サブエージェント内で発火したときだけ存在する） */
  agent_id?: string;
  /** Prompt id of the model turn the event belongs to, when known. （イベントが属するモデルターンのプロンプト ID。分かる場合のみ） */
  prompt_id?: string;
}

// 【補足】指示ファイルの種別（ユーザー全体 / プロジェクト / ローカル / 拡張機能）と、読み込み理由
// （セッション開始時 / @include による取り込み / 再読み込み）。InstructionsLoaded フックの入力に使う。
export type InstructionMemoryType = 'user' | 'project' | 'local' | 'extension';

export type InstructionLoadReason = 'session_start' | 'include' | 'refresh';

/**
 * Input for InstructionsLoaded hook events
 *
 * 日本語
 * InstructionsLoaded フックイベントの入力。`extends HookInput` で共通フィールドを継承する（インターフェースの継承）。
 */
export interface InstructionsLoadedInput extends HookInput {
  file_path: string;
  memory_type: InstructionMemoryType;
  load_reason: InstructionLoadReason;
  trigger_file_path?: string;
  parent_file_path?: string;
}

// 【補足】ファイル変更の種別（追加 / 変更 / 削除）。FileChanged フックの入力に使う。
export type FileChangeEvent = 'add' | 'change' | 'unlink';

export interface FileChangedInput extends HookInput {
  file_path: string;
  event: FileChangeEvent;
}

/**
 * Base hook output - common fields for all events
 *
 * 日本語
 * フック出力の基底。全イベント共通のフィールド（フックが stdout/HTTP レスポンスで返す JSON）。
 * 【補足】continue=false でエージェントの処理継続を止める、stopReason はその理由、
 * suppressOutput は出力の表示抑制、systemMessage はユーザーへの表示メッセージ、
 * decision/reason はブロック等の判断、hookSpecificOutput はイベント固有の追加情報（additionalContext など）。
 */
export interface HookOutput {
  continue?: boolean;
  stopReason?: string;
  suppressOutput?: boolean;
  systemMessage?: string;
  terminalSequence?: string;
  decision?: HookDecision;
  reason?: string;
  hookSpecificOutput?: Record<string, unknown>;
}

// 【補足】フック出力内の artifacts 配列要素が ToolArtifact の形をしているかを実行時に検査する型ガード。
// 戻り値の `value is ToolArtifact` は「true を返したら value は ToolArtifact 型」とコンパイラに伝える構文
// （Java の instanceof 後のキャストを関数化したもの）。外部フックの出力は信用できないため 1 項目ずつ検証する。
export function isToolArtifactLike(value: unknown): value is ToolArtifact {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const artifact = value as Record<string, unknown>;
  return (
    typeof artifact['title'] === 'string' &&
    isOptionalString(artifact, 'kind') &&
    isOptionalString(artifact, 'storage') &&
    isOptionalString(artifact, 'description') &&
    isOptionalString(artifact, 'workspacePath') &&
    isOptionalString(artifact, 'managedId') &&
    isOptionalString(artifact, 'url') &&
    isOptionalString(artifact, 'mimeType') &&
    (artifact['sizeBytes'] === undefined ||
      (typeof artifact['sizeBytes'] === 'number' &&
        Number.isSafeInteger(artifact['sizeBytes']) &&
        artifact['sizeBytes'] >= 0)) &&
    (artifact['metadata'] === undefined ||
      isToolArtifactMetadataLike(artifact['metadata']))
  );
}

// 【補足】metadata がプリミティブ値（null/文字列/真偽値/有限数）だけを持つ平坦なオブジェクトかを検査する。
function isToolArtifactMetadataLike(value: unknown): boolean {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  return Object.values(value).every(
    (item) =>
      item === null ||
      typeof item === 'string' ||
      typeof item === 'boolean' ||
      (typeof item === 'number' && Number.isFinite(item)),
  );
}

function isOptionalString(
  value: Record<string, unknown>,
  key: string,
): boolean {
  return value[key] === undefined || typeof value[key] === 'string';
}

// 【補足】UserPromptExpansion フックの additionalContext の最大文字数。`10_000` の `_` は数値区切り（Java と同じ）。
export const MAX_USER_PROMPT_EXPANSION_ADDITIONAL_CONTEXT_LENGTH = 10_000;

// 【補足】UserPromptExpansion の追加コンテキストを無害化する。
// 1. & < > を HTML エンティティにエスケープ（タグ注入・プロンプト注入対策）。
// 2. 最大長で切り詰める。
// 3. 切り詰めでエンティティが途中で切れた場合（例: 末尾が "&am"）、その断片を末尾から取り除く。
// 呼び出し元: packages/cli/src/utils/userPromptExpansionHook.ts、本ファイルの UserPromptExpansionHookOutput。
export function sanitizeUserPromptExpansionAdditionalContext(
  raw: string,
): string {
  return raw
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .slice(0, MAX_USER_PROMPT_EXPANSION_ADDITIONAL_CONTEXT_LENGTH)
    .replace(/&(?:a(?:mp?)?|lt?|gt?)?$/, '');
}

/**
 * Factory function to create the appropriate hook output class based on event name
 * Returns specialized HookOutput subclasses for events with specific methods
 *
 * 日本語
 * イベント名に応じて適切なフック出力クラスを生成するファクトリ関数。
 * 固有メソッドを持つイベントには専用の HookOutput サブクラスを返す。
 * 【補足】呼び出し元の例: hookSystem.ts の各 fire*Event()、user-prompt-submit.ts、core/toolHookTriggers.ts、
 * 本ファイルの isBlockingHookOutput()。
 * 戻り値の型は基底クラス DefaultHookOutput なので、サブクラス固有のメソッドを使うには instanceof で絞り込む。
 */
export function createHookOutput(
  eventName: string,
  data: Partial<HookOutput>,
): DefaultHookOutput {
  switch (eventName) {
    case HookEventName.PreToolUse:
      return new PreToolUseHookOutput(data);
    case HookEventName.PostToolUse:
      return new PostToolUseHookOutput(data);
    case HookEventName.PostToolUseFailure:
      return new PostToolUseFailureHookOutput(data);
    case HookEventName.UserPromptExpansion:
      return new UserPromptExpansionHookOutput(data);
    case HookEventName.PostToolBatch:
      return new PostToolBatchHookOutput(data);
    case HookEventName.Stop:
    case HookEventName.SubagentStop:
      return new StopHookOutput(data);
    case HookEventName.PermissionRequest:
      return new PermissionRequestHookOutput(data);
    default:
      return new DefaultHookOutput(data);
  }
}

/**
 * Whether a hook's output is a blocking decision on this event: for PreToolUse
 * the permission decision wins over the generic `decision` field. The HTTP
 * runner and the progress reporting both use this one test, so they report
 * such a decision the same way.
 *
 * It covers decisions only. Output that stops the turn with `continue: false`,
 * or a PreToolUse `ask`, also keeps a tool call from proceeding but is not a
 * blocking decision here, and the function runner applies its own test that
 * counts `continue: false`. Reporting a stop is left to the progress display.
 *
 * 日本語
 * フック出力がこのイベントにおける「ブロックする判断」かどうかを返す。PreToolUse では汎用の `decision`
 * フィールドより権限判断（permissionDecision）が優先される。HTTP ランナー（httpHookRunner.ts）と進捗報告
 * （hookEventHandler.ts）の両方がこの 1 つの判定を使うので、同じ判断を同じように報告できる。
 *
 * 対象は「判断」だけ。`continue: false` でターンを止める出力や PreToolUse の `ask` もツール呼び出しの続行を
 * 妨げるが、ここではブロック判断とはみなさない。関数ランナーは `continue: false` も数える独自の判定を使う。
 * 停止の報告は進捗表示側に任せる。
 */
export function isBlockingHookOutput(
  eventName: string,
  data: Partial<HookOutput>,
): boolean {
  const output = createHookOutput(eventName, data);
  return output instanceof PreToolUseHookOutput
    ? output.isDenied()
    : output.isBlockingDecision();
}

/**
 * Default implementation of HookOutput with utility methods
 *
 * 日本語
 * ユーティリティメソッド付きの HookOutput 既定実装。生の JSON（Partial<HookOutput>）を受け取り、
 * 判定用メソッド（isBlockingDecision 等）を提供する。イベント固有の挙動はサブクラスで上書きする。
 * 【補足】`Partial<T>` は T の全プロパティを省略可能にした型（ユーティリティ型）。
 */
export class DefaultHookOutput implements HookOutput {
  continue?: boolean;
  stopReason?: string;
  suppressOutput?: boolean;
  systemMessage?: string;
  terminalSequence?: string;
  decision?: HookDecision;
  reason?: string;
  hookSpecificOutput?: Record<string, unknown>;

  constructor(data: Partial<HookOutput> = {}) {
    this.continue = data.continue;
    this.stopReason = data.stopReason;
    this.suppressOutput = data.suppressOutput;
    this.systemMessage = data.systemMessage;
    this.terminalSequence = data.terminalSequence;
    this.decision = data.decision;
    this.reason = data.reason;
    this.hookSpecificOutput = data.hookSpecificOutput;
  }

  /**
   * Check if this output represents a blocking decision
   *
   * 日本語
   * この出力がブロック判断（'block' または 'deny'）かを確認する。
   */
  isBlockingDecision(): boolean {
    return this.decision === 'block' || this.decision === 'deny';
  }

  /**
   * Check if this output requests to stop execution
   *
   * 日本語
   * この出力が実行の停止（continue: false）を要求しているかを確認する。
   */
  shouldStopExecution(): boolean {
    return this.continue === false;
  }

  /**
   * Get the effective reason for blocking or stopping
   *
   * 日本語
   * ブロックまたは停止の実効的な理由を返す。stopReason → reason の順で空白以外の文字列を探し、
   * どちらも無ければ固定文言を返す。
   */
  getEffectiveReason(): string {
    for (const reason of [this.stopReason, this.reason]) {
      if (typeof reason === 'string' && reason.trim()) return reason;
    }
    return 'No reason provided';
  }

  // 【補足】hookSpecificOutput.additionalContext を未加工のまま取り出す（文字列以外は無視）。
  // protected なのでサブクラス（UserPromptExpansionHookOutput）から独自の無害化をかけるのに使う。
  protected getRawAdditionalContext(): string | undefined {
    const context = this.hookSpecificOutput?.['additionalContext'];
    return typeof context === 'string' ? context : undefined;
  }

  /**
   * Get sanitized additional context for adding to responses.
   *
   * 日本語
   * 応答に追加するための、無害化済みの追加コンテキストを返す。
   * 【補足】この値は user-prompt-submit-context.ts でタグに包まれて LLM へのユーザーメッセージに付加される。
   * < > をエスケープしないと、フック出力が閉じタグを含めてタグの外へ文字列を“脱出”させられる。
   */
  getAdditionalContext(): string | undefined {
    const context = this.getRawAdditionalContext();
    if (context !== undefined) {
      // Sanitize by escaping < and > to prevent tag injection
      // タグ注入を防ぐため < と > をエスケープして無害化する
      return context.replace(/</g, '&lt;').replace(/>/g, '&gt;');
    }
    return undefined;
  }

  // 【補足】hookSpecificOutput.artifacts のうち ToolArtifact として妥当なものだけを返す（不正な要素は捨てる）。
  getArtifacts(): ToolArtifact[] {
    const artifacts = this.hookSpecificOutput?.['artifacts'];
    if (!Array.isArray(artifacts)) {
      return [];
    }
    return artifacts.filter(isToolArtifactLike);
  }

  /**
   * Check if execution should be blocked and return error info
   *
   * 日本語
   * 実行をブロックすべきかを確認し、エラー情報（ブロック有無と理由）を返す。
   */
  getBlockingError(): { blocked: boolean; reason: string } {
    if (this.isBlockingDecision()) {
      return {
        blocked: true,
        reason: this.getEffectiveReason(),
      };
    }
    return { blocked: false, reason: '' };
  }

  /**
   * Check if context clearing was requested by hook.
   *
   * 日本語
   * フックがコンテキストのクリアを要求したかを確認する。
   * 【補足】既定実装は常に false。本ファイル内に上書きするサブクラスは無い。
   */
  shouldClearContext(): boolean {
    return false;
  }
}

/**
 * Specific hook output class for PreToolUse events.
 *
 * 日本語
 * PreToolUse イベント専用のフック出力クラス。ツール実行の許可/拒否/確認（ask）と入力の書き換えを扱う。
 */
export class PreToolUseHookOutput extends DefaultHookOutput {
  /**
   * Get permission decision from hook output
   *
   * 日本語
   * フック出力から権限判断を取得する。hookSpecificOutput.permissionDecision を優先し、
   * 無ければ（または不正値なら）汎用 decision フィールドを allow/deny/ask に読み替える。
   * @returns 'allow' | 'deny' | 'ask' | undefined
   */
  getPermissionDecision(): 'allow' | 'deny' | 'ask' | undefined {
    if (
      this.hookSpecificOutput &&
      'permissionDecision' in this.hookSpecificOutput
    ) {
      const decision = this.hookSpecificOutput['permissionDecision'];
      if (decision === 'allow' || decision === 'deny' || decision === 'ask') {
        return decision;
      }
    }
    // Fall back to base decision field
    // 基底の decision フィールドにフォールバックする
    if (this.decision === 'allow' || this.decision === 'approve') {
      return 'allow';
    }
    if (this.decision === 'deny' || this.decision === 'block') {
      return 'deny';
    }
    if (this.decision === 'ask') {
      return 'ask';
    }
    return undefined;
  }

  /**
   * Get permission decision reason
   *
   * 日本語
   * 権限判断の理由を取得する（permissionDecisionReason が無ければ reason）。
   */
  getPermissionDecisionReason(): string | undefined {
    if (
      this.hookSpecificOutput &&
      'permissionDecisionReason' in this.hookSpecificOutput
    ) {
      const reason = this.hookSpecificOutput['permissionDecisionReason'];
      if (typeof reason === 'string') {
        return reason;
      }
    }
    return this.reason;
  }

  /**
   * Check if permission was denied
   *
   * 日本語
   * 権限が拒否されたかを確認する。
   */
  isDenied(): boolean {
    return this.getPermissionDecision() === 'deny';
  }

  /**
   * Check if user confirmation is required
   *
   * 日本語
   * ユーザーの確認が必要か（ask）を確認する。
   */
  isAsk(): boolean {
    return this.getPermissionDecision() === 'ask';
  }

  /**
   * Check if permission was allowed
   *
   * 日本語
   * 権限が許可されたかを確認する。
   */
  isAllowed(): boolean {
    return this.getPermissionDecision() === 'allow';
  }

  /**
   * The canonical `updatedInput` as a detached copy that replaces the whole
   * tool input: `undefined` when absent, `null` when present but not a plain
   * object of transferable values.
   *
   * 日本語
   * ツール入力全体を置き換える正規の `updatedInput` を、元から切り離したコピーとして返す。
   * 存在しなければ `undefined`、存在するが転送可能な値だけから成るプレーンオブジェクトでなければ `null`。
   */
  getUpdatedInput(): Record<string, unknown> | null | undefined {
    return toUpdatedToolInput(this.hookSpecificOutput?.['updatedInput']);
  }
}

// 【補足】オブジェクトリテラル（または Object.create(null)）由来のプレーンオブジェクトかを判定する型ガード。
// 配列・Date・クラスインスタンス等はプロトタイプが異なるので false になる。
function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

/**
 * A hook's replacement tool input as a detached copy: `undefined` when
 * absent, `null` when present but not a plain object of transferable values.
 *
 * 日本語
 * フックが返した置き換え用ツール入力を、切り離したコピーとして返す。存在しなければ `undefined`、
 * 存在するが転送可能な値だけから成るプレーンオブジェクトでなければ `null`。
 * 【補足】structuredClone は深いコピーを作る標準 API で、関数や Symbol など複製できない値を含むと例外を投げる。
 * それを null（不正）として扱い、呼び出し元の hookAggregator.ts が「updatedInput 不正」と判定する。
 * 3 値（undefined / null / オブジェクト）で「指定なし」「指定ありだが不正」「有効」を区別している。
 */
export function toUpdatedToolInput(
  value: unknown,
): Record<string, unknown> | null | undefined {
  if (value === undefined) return undefined;
  if (!isPlainObject(value)) return null;
  try {
    return structuredClone(value);
  } catch {
    return null;
  }
}

/**
 * Specific hook output class for PostToolUse events.
 * Default behavior is to allow tool usage if the hook does not explicitly set a decision.
 * This follows the security model of allowing by default unless explicitly blocked.
 *
 * 日本語
 * PostToolUse イベント専用のフック出力クラス。
 * フックが判断を明示しなければ、既定ではツールの使用を許可する。
 * これは「明示的にブロックされない限り既定で許可する」というセキュリティモデルに従っている。
 * 【補足】PostToolUse はツール実行後なので、ここでの 'block' は実行の取り消しではなく、
 * 結果に対するフィードバック（理由を LLM へ伝える）として扱われる【推測】。
 */
export class PostToolUseHookOutput extends DefaultHookOutput {
  override decision: HookDecision;
  override reason: string;

  constructor(data: Partial<HookOutput> = {}) {
    super(data);
    // Default to allowing tool usage if hook does not provide explicit decision
    // This maintains backward compatibility and follows security model of allowing by default
    // フックが明示的な判断を返さなければ、既定でツール使用を許可する。
    // 後方互換性を保ち、「既定で許可」のセキュリティモデルにも従う。
    // 【補足】`??`（Null 合体演算子）は左辺が null/undefined のときだけ右辺を使う（'' や false はそのまま）。
    this.decision = data.decision ?? 'allow';
    this.reason = data.reason ?? 'No reason provided';

    // Log when default values are used to help with debugging
    // デバッグしやすいよう、既定値を使ったときはログに残す
    if (data.decision === undefined) {
      debugLogger.debug(
        'PostToolUseHookOutput: No explicit decision set, defaulting to "allow"',
      );
    }
    if (data.reason === undefined) {
      debugLogger.debug(
        'PostToolUseHookOutput: No explicit reason set, defaulting to "No reason provided"',
      );
    }
  }
}

/**
 * Specific hook output class for PostToolUseFailure events.
 *
 * 日本語
 * PostToolUseFailure イベント専用のフック出力クラス。
 */
export class PostToolUseFailureHookOutput extends DefaultHookOutput {
  /**
   * Get additional context to provide error handling information
   *
   * 日本語
   * エラー処理の情報を与えるための追加コンテキストを取得する。
   * 【補足】実装は基底クラスと同じ（上書きは意図を明示するためだけ）。
   */
  override getAdditionalContext(): string | undefined {
    return super.getAdditionalContext();
  }
}

/**
 * Specific hook output class for UserPromptExpansion events.
 *
 * 日本語
 * UserPromptExpansion イベント専用のフック出力クラス。
 * 【補足】追加コンテキストの無害化を、< > だけでなく & のエスケープと長さ制限を含む
 * sanitizeUserPromptExpansionAdditionalContext() に差し替えている。
 */
export class UserPromptExpansionHookOutput extends DefaultHookOutput {
  override getAdditionalContext(): string | undefined {
    const raw = this.getRawAdditionalContext();
    if (raw === undefined) {
      return undefined;
    }
    return sanitizeUserPromptExpansionAdditionalContext(raw);
  }
}

/**
 * Specific hook output class for PostToolBatch events.
 *
 * 日本語
 * PostToolBatch イベント専用のフック出力クラス。
 */
export class PostToolBatchHookOutput extends DefaultHookOutput {
  /**
   * Check if batch processing should stop after the resolved tool calls.
   *
   * 日本語
   * 完了したツール呼び出しの後で、バッチ処理を止めるべきかを確認する。
   * 【補足】基底と違い、continue: false に加えてブロック判断（block/deny）でも停止扱いにする。
   */
  override shouldStopExecution(): boolean {
    return super.shouldStopExecution() || this.isBlockingDecision();
  }
}

/**
 * Specific hook output class for Stop events.
 *
 * 日本語
 * Stop イベント専用のフック出力クラス（SubagentStop でも使う）。
 * 【補足】Stop フックはエージェントが応答を終えようとする時点で走り、block を返すと
 * その理由を新たな指示としてエージェントに作業を続けさせられる。
 */
export class StopHookOutput extends DefaultHookOutput {
  override stopReason?: string;

  constructor(data: Partial<HookOutput> = {}) {
    super(data);
    this.stopReason = data.stopReason;
  }

  /**
   * Get the stop reason if provided
   *
   * 日本語
   * 停止理由があれば、見出し付きの文字列にして返す。
   */
  getStopReason(): string | undefined {
    if (!this.stopReason) {
      return undefined;
    }
    return `Stop hook feedback:\n${this.stopReason}`;
  }

  /**
   * The instruction that keeps the agent working, if any: the reason of a
   * block, or else `additionalContext` unless `continue: false` ends the turn.
   *
   * 日本語
   * エージェントに作業を続けさせる指示（あれば）を返す: ブロック判断ならその理由、そうでなければ
   * `continue: false` でターンを終えない限り `additionalContext`。
   * 【補足】undefined が返ればエージェントはそのまま停止する。`?.trim() || undefined` で空文字も undefined に寄せる。
   */
  getContinuationReason(): string | undefined {
    if (this.isBlockingDecision()) {
      return this.getEffectiveReason();
    }
    if (this.shouldStopExecution()) {
      return undefined;
    }
    return this.getAdditionalContext()?.trim() || undefined;
  }
}

/**
 * Permission suggestion type
 *
 * 日本語
 * 権限の提案（「今後このツールを常に許可」等の選択肢）の型。
 */
export interface PermissionSuggestion {
  type: string;
  tool?: string;
}

/**
 * Input for PermissionRequest hook events
 *
 * 日本語
 * PermissionRequest フックイベントの入力（権限確認ダイアログを出す直前に発火）。
 */
export interface PermissionRequestInput extends HookInput {
  permission_mode: PermissionMode;
  tool_name: string;
  tool_input: Record<string, unknown>;
  permission_suggestions?: PermissionSuggestion[];
}

// 【補足】PermissionDenied の拒否理由。
export type PermissionDeniedReason =
  /** AUTO classifier evaluated the request and actively blocked it. （AUTO 分類器がリクエストを評価し、能動的にブロックした） */
  | 'classifier_blocked'
  /** AUTO classifier could not return a verdict, so AUTO mode denied it. （AUTO 分類器が判定を返せなかったため、AUTO モードが拒否した） */
  | 'classifier_unavailable';

/**
 * Input for PermissionDenied hook events
 *
 * 日本語
 * PermissionDenied フックイベントの入力。
 */
export interface PermissionDeniedInput extends HookInput {
  tool_name: string;
  tool_input: Record<string, unknown>;
  tool_use_id: string;
  tool_call_id?: string; // Original API call ID from the LLM provider (e.g., call_xxx for OpenAI/Qwen) （LLM プロバイダーが付けた元の API 呼び出し ID。例: OpenAI/Qwen の call_xxx）
  reason: PermissionDeniedReason;
}

/**
 * Decision object for PermissionRequest hooks
 *
 * 日本語
 * PermissionRequest フックの判断オブジェクト。
 * 【補足】behavior で許可/拒否、updatedInput でツール入力の書き換え、updatedPermissions で権限ルールの更新、
 * message は拒否時のメッセージ、interrupt は拒否後に実行全体を中断するかどうか。
 */
export interface PermissionRequestDecision {
  behavior: 'allow' | 'deny';
  updatedInput?: Record<string, unknown>;
  updatedPermissions?: unknown[];
  message?: string;
  interrupt?: boolean;
}

/**
 * Specific hook output class for PermissionRequest events.
 *
 * 日本語
 * PermissionRequest イベント専用のフック出力クラス。ユーザーの代わりにフックが権限ダイアログへ回答できる。
 */
export class PermissionRequestHookOutput extends DefaultHookOutput {
  /**
   * Get the permission decision if provided by hook
   *
   * 日本語
   * フックが返した権限判断（hookSpecificOutput.decision、オブジェクトの場合のみ）を取得する。
   */
  getPermissionDecision(): PermissionRequestDecision | undefined {
    if (this.hookSpecificOutput && 'decision' in this.hookSpecificOutput) {
      const decision = this.hookSpecificOutput['decision'];
      if (
        typeof decision === 'object' &&
        decision !== null &&
        !Array.isArray(decision)
      ) {
        return decision as PermissionRequestDecision;
      }
    }
    return undefined;
  }

  /**
   * Check if the permission was denied
   *
   * 日本語
   * 権限が拒否されたかを確認する。
   */
  isPermissionDenied(): boolean {
    const decision = this.getPermissionDecision();
    return decision?.behavior === 'deny';
  }

  /**
   * Get the deny message if permission was denied
   *
   * 日本語
   * 権限が拒否された場合、その拒否メッセージを取得する。
   */
  getDenyMessage(): string | undefined {
    const decision = this.getPermissionDecision();
    return decision?.message;
  }

  /**
   * Check if execution should be interrupted after denial
   *
   * 日本語
   * 拒否後に実行を中断すべきかを確認する。
   */
  shouldInterrupt(): boolean {
    const decision = this.getPermissionDecision();
    return decision?.interrupt === true;
  }

  /**
   * Get updated tool input if permission was allowed with modifications;
   * `null` when it is present but not a plain object.
   *
   * 日本語
   * 変更付きで許可された場合、更新後のツール入力を取得する。
   * 存在するがプレーンオブジェクトでなければ `null`。
   */
  getUpdatedToolInput(): Record<string, unknown> | null | undefined {
    return toUpdatedToolInput(this.getPermissionDecision()?.updatedInput);
  }

  /**
   * Get updated permissions if permission was allowed with permission updates
   *
   * 日本語
   * 権限ルールの更新付きで許可された場合、更新内容を取得する（配列でなければ undefined）。
   */
  getUpdatedPermissions(): unknown[] | undefined {
    const updates = this.getPermissionDecision()?.updatedPermissions;
    return Array.isArray(updates) ? updates : undefined;
  }
}

/**
 * PreToolUse hook input
 *
 * 日本語
 * PreToolUse フックの入力。
 */
export interface PreToolUseInput extends HookInput {
  permission_mode: PermissionMode;
  tool_name: string;
  tool_input: Record<string, unknown>;
  tool_use_id: string; // Unique identifier for this tool use instance (internal format, e.g., toolu_xxx) （このツール使用インスタンスの一意識別子。内部形式、例: toolu_xxx）
  tool_call_id?: string; // Original API call ID from the LLM provider (e.g., call_xxx for OpenAI/Qwen) （LLM プロバイダーが付けた元の API 呼び出し ID。例: OpenAI/Qwen の call_xxx）
}

/**
 * PreToolUse hook output
 *
 * 日本語
 * PreToolUse フックの出力（期待される JSON の形）。
 */
export interface PreToolUseOutput extends HookOutput {
  hookSpecificOutput: {
    hookEventName: 'PreToolUse';
    permissionDecision: 'allow' | 'deny' | 'ask';
    permissionDecisionReason: string;
    /** Replaces the whole tool input; it is not merged with the original. （ツール入力全体を置き換える。元の入力とはマージされない） */
    updatedInput?: Record<string, unknown>;
  };
}

/**
 * PostToolUse hook input
 *
 * 日本語
 * PostToolUse フックの入力。
 */
export interface PostToolUseInput extends HookInput {
  permission_mode: PermissionMode;
  tool_name: string;
  tool_input: Record<string, unknown>;
  tool_response: Record<string, unknown>;
  tool_use_id: string; // Unique identifier for this tool use instance (internal format, e.g., toolu_xxx) （このツール使用インスタンスの一意識別子。内部形式、例: toolu_xxx）
  tool_call_id?: string; // Original API call ID from the LLM provider (e.g., call_xxx for OpenAI/Qwen) （LLM プロバイダーが付けた元の API 呼び出し ID。例: OpenAI/Qwen の call_xxx）
  duration_ms?: number; // Tool execution time in milliseconds, when execution started （ツールの実行時間（ミリ秒）。実行が開始された場合のみ）
}

/**
 * PostToolUse hook output
 *
 * 日本語
 * PostToolUse フックの出力。
 */
export interface PostToolUseOutput extends HookOutput {
  decision: HookDecision;
  reason: string;
  hookSpecificOutput?: {
    hookEventName: 'PostToolUse';
    additionalContext?: string;
    artifacts?: ToolArtifact[];
  };
}

/**
 * PostToolUseFailure hook input
 * Fired when a tool execution fails
 *
 * 日本語
 * PostToolUseFailure フックの入力。
 * ツール実行が失敗したときに発火する。
 */
export interface PostToolUseFailureInput extends HookInput {
  permission_mode: PermissionMode;
  tool_use_id: string; // Unique identifier for the tool use (internal format, e.g., toolu_xxx) （ツール使用の一意識別子。内部形式、例: toolu_xxx）
  tool_call_id?: string; // Original API call ID from the LLM provider (e.g., call_xxx for OpenAI/Qwen) （LLM プロバイダーが付けた元の API 呼び出し ID。例: OpenAI/Qwen の call_xxx）
  tool_name: string;
  tool_input: Record<string, unknown>;
  error: string; // Error message describing the failure （失敗内容を説明するエラーメッセージ）
  is_interrupt?: boolean; // Whether the failure was caused by user interruption （失敗がユーザーの中断によるものか）
  duration_ms?: number; // Tool execution time in milliseconds, when execution started （ツールの実行時間（ミリ秒）。実行が開始された場合のみ）
}

/**
 * PostToolUseFailure hook output
 * Supports all three hook types: command, prompt, and agent
 *
 * 日本語
 * PostToolUseFailure フックの出力。
 * 3 種類のフック（command / prompt / agent）すべてに対応する。
 * 【注意: 実装との差異】HookType 列挙に 'agent' は無く、実際の種別は command / http / function / prompt の 4 つ。
 */
export interface PostToolUseFailureOutput extends HookOutput {
  hookSpecificOutput?: {
    hookEventName: 'PostToolUseFailure';
    additionalContext?: string;
    artifacts?: ToolArtifact[];
  };
}

/**
 * Tool call summary for PostToolBatch hook input
 *
 * 日本語
 * PostToolBatch フック入力に含める、ツール呼び出し 1 件分の要約。
 */
export interface PostToolBatchToolCall {
  tool_name: string;
  tool_input: Record<string, unknown>;
  tool_use_id: string;
  tool_call_id?: string; // Original API call ID from the LLM provider (e.g., call_xxx for OpenAI/Qwen) （LLM プロバイダーが付けた元の API 呼び出し ID。例: OpenAI/Qwen の call_xxx）
  status: 'success' | 'error' | 'cancelled';
  /**
   * Serialized ToolCallResponseInfo fields for the resolved call:
   * response_parts, result_display, error, error_type, execution_status,
   * content_length, and vision_bridge_notice when applicable.
   *
   * 日本語
   * 完了した呼び出しの ToolCallResponseInfo をシリアライズしたフィールド群:
   * response_parts, result_display, error, error_type, execution_status,
   * content_length、および該当する場合は vision_bridge_notice。
   */
  tool_response?: Record<string, unknown>;
}

/**
 * PostToolBatch hook input
 * Fired once after all tool calls in a batch have resolved.
 *
 * 日本語
 * PostToolBatch フックの入力。
 * バッチ内のすべてのツール呼び出しが完了した後に 1 回だけ発火する。
 * 【補足】LLM は 1 回の応答で複数のツール呼び出しを返せるため、それらをまとめて 1 バッチとして扱う。
 */
export interface PostToolBatchInput extends HookInput {
  permission_mode: PermissionMode;
  tool_calls: PostToolBatchToolCall[];
}

/**
 * PostToolBatch hook output
 *
 * 日本語
 * PostToolBatch フックの出力。
 */
export interface PostToolBatchOutput extends HookOutput {
  hookSpecificOutput?: {
    hookEventName: 'PostToolBatch';
    additionalContext?: string;
    artifacts?: ToolArtifact[];
  };
}

/**
 * UserPromptSubmit hook input
 *
 * 日本語
 * UserPromptSubmit フックの入力。
 * 【補足】prompt はモデルに送るプロンプト、submitted_prompt はユーザーが実際に入力した文字列（展開前など、
 * prompt と異なる場合に設定）【推測】。user-prompt-submit.ts の runUserPromptSubmit() が組み立てる。
 */
export interface UserPromptSubmitInput extends HookInput {
  prompt: string;
  submitted_prompt?: string;
  /** The session that sent this prompt from another session. （別のセッションからこのプロンプトを送ってきたセッション） */
  source?: UserPromptSource;
}

// 【補足】プロンプトの送信元セッション（セッション間メッセージング時のみ）の ID と作業ディレクトリ。
export interface UserPromptSource {
  session_id: string;
  cwd: string;
}

/**
 * UserPromptSubmit hook output
 *
 * 日本語
 * UserPromptSubmit フックの出力。additionalContext はプロンプトに添えて LLM へ送られる。
 */
export interface UserPromptSubmitOutput extends HookOutput {
  hookSpecificOutput?: {
    hookEventName: 'UserPromptSubmit';
    additionalContext?: string;
  };
}

/**
 * UserPromptExpansion hook input
 *
 * Field names intentionally follow the JSON hook payload convention rather
 * than TypeScript camelCase, matching UserPromptSubmit and other hook inputs.
 *
 * 日本語
 * UserPromptExpansion フックの入力。
 *
 * フィールド名は TypeScript の camelCase ではなく、意図的に JSON フックペイロードの慣例（snake_case）に従う。
 * UserPromptSubmit など他のフック入力とそろえるため。
 */
export interface UserPromptExpansionInput extends HookInput {
  command_name: string;
  command_args: string;
  prompt: string;
}

/**
 * UserPromptExpansion hook output
 *
 * 日本語
 * UserPromptExpansion フックの出力。
 */
export interface UserPromptExpansionOutput extends HookOutput {
  hookSpecificOutput?: {
    hookEventName: 'UserPromptExpansion';
    additionalContext?: string;
  };
}

/**
 * Notification types
 *
 * 日本語
 * 通知の種類（権限確認 / アイドル / 認証成功 / MCP の情報要求（elicitation）ダイアログ）。
 */
export enum NotificationType {
  PermissionPrompt = 'permission_prompt',
  IdlePrompt = 'idle_prompt',
  AuthSuccess = 'auth_success',
  ElicitationDialog = 'elicitation_dialog',
}

/**
 * Notification hook input
 *
 * 日本語
 * Notification フックの入力。
 */
export interface NotificationInput extends HookInput {
  message: string;
  title?: string;
  notification_type: NotificationType;
}

/**
 * Notification hook output
 *
 * 日本語
 * Notification フックの出力。
 */
export interface NotificationOutput extends HookOutput {
  hookSpecificOutput?: {
    hookEventName: 'Notification';
    additionalContext?: string;
  };
}

/**
 * Context usage data included in Stop hook stdin payload
 *
 * 日本語
 * Stop フックの stdin ペイロードに含めるコンテキスト使用量のデータ。
 * 【補足】コンテキストウィンドウの使用量・上限・入力トークン数。フックが「残り容量が少ないので圧縮を促す」等の判断に使える。
 */
export interface ContextUsageData {
  context_usage: number;
  context_limit: number;
  input_tokens: number;
}

/**
 * Background task info for hook payloads
 *
 * 日本語
 * フックペイロードに含めるバックグラウンドタスクの情報。
 */
export interface BackgroundTaskInfo {
  id: string;
  status: TaskStatus;
  agent_type: string;
  started_at: string;
  description?: string;
}

/**
 * Cron job info for hook payloads
 *
 * 日本語
 * フックペイロードに含める定期実行ジョブ（cron）の情報。
 */
export interface CronJobInfo {
  id: string;
  schedule: string;
  prompt: string;
  recurring: boolean;
  next_run?: string;
  last_run?: string;
  enabled: boolean;
}

/**
 * Stop hook input
 *
 * 日本語
 * Stop フックの入力。
 * 【補足】stop_hook_active は「既に Stop フックの指示で作業を継続中か」を示し、フック側が無限ループを避けるのに使う。
 * `extends HookInput, Partial<ContextUsageData>` のようにインターフェースは複数継承できる（Java の interface と同様）。
 */
export interface StopInput extends HookInput, Partial<ContextUsageData> {
  stop_hook_active: boolean;
  last_assistant_message: string;
  background_tasks: BackgroundTaskInfo[];
  crons: CronJobInfo[];
}

/**
 * Stop hook output
 *
 * 日本語
 * Stop フックの出力。
 */
export interface StopOutput extends HookOutput {
  hookSpecificOutput?: {
    hookEventName: 'Stop';
    additionalContext?: string;
  };
}

/**
 * MessageDisplay hook input
 *
 * Fires repeatedly as the assistant's reply streams (before `Stop`, which fires
 * once at the end of the turn). `message_id` is stable for the whole streamed
 * message; `displayed_text` is CUMULATIVE (the full text so far, not a delta),
 * so hook authors never need to reassemble chunks themselves. `is_final` is
 * true on the last firing for this message, so a hook script knows to flush
 * (e.g. speak the tail of a buffered reply) rather than wait for more text
 * that will never arrive.
 *
 * 日本語
 * MessageDisplay フックの入力。
 *
 * アシスタントの応答がストリーミングされる間、繰り返し発火する（ターン終了時に 1 回発火する `Stop` より前）。
 * `message_id` はストリーミングされるメッセージ全体で一定。`displayed_text` は累積値（差分ではなくそれまでの全文）
 * なので、フック作成者がチャンクを自分で組み立て直す必要はない。`is_final` はこのメッセージ最後の発火で true になり、
 * フックスクリプトは来ないテキストを待つのではなく、溜めた分を吐き出す（例: バッファした応答の末尾を読み上げる）べきだと分かる。
 */
export interface MessageDisplayInput extends HookInput {
  message_id: string;
  displayed_text: string;
  is_final: boolean;
}

/**
 * MessageDisplay hook output
 *
 * Fire-and-forget, no control effects (no blocking/permission semantics) —
 * purely observational, like `Notification`/`PostCompact`.
 *
 * 日本語
 * MessageDisplay フックの出力。
 *
 * 撃ちっぱなし（fire-and-forget）で、制御効果は無い（ブロックや権限の意味づけは無い）。
 * `Notification`/`PostCompact` と同じく純粋に観測用。
 */
export interface MessageDisplayOutput extends HookOutput {
  hookSpecificOutput?: {
    hookEventName: 'MessageDisplay';
  };
}

/**
 * SessionStart source types
 *
 * 日本語
 * SessionStart の発生源の種類（起動 / 再開 / クリア / 圧縮 / 分岐）。
 */
export enum SessionStartSource {
  Startup = 'startup',
  Resume = 'resume',
  Clear = 'clear',
  Compact = 'compact',
  Branch = 'branch',
}

// 【補足】承認モード。default: 都度確認 / plan: 計画のみ（変更しない）/ auto_edit: 編集は自動承認 /
// auto: 分類器による自動判定 / yolo: すべて自動承認。フック入力の permission_mode に入る。
export enum PermissionMode {
  Default = 'default',
  Plan = 'plan',
  AutoEdit = 'auto_edit',
  Auto = 'auto',
  Yolo = 'yolo',
}

/**
 * SessionStart hook input
 *
 * 日本語
 * SessionStart フックの入力。
 */
export interface SessionStartInput extends HookInput {
  permission_mode: PermissionMode;
  source: SessionStartSource;
  model: string;
  agent_type?: AgentType;
}

/**
 * SessionStart hook output
 *
 * 日本語
 * SessionStart フックの出力。
 * 【補足】watchPaths（絶対パスの配列）を返すと、hookSystem.ts がそのパスを動的な監視対象に加え、FileChanged フックの発火元になる。
 */
export interface SessionStartOutput extends HookOutput {
  hookSpecificOutput?: {
    hookEventName: 'SessionStart';
    additionalContext?: string;
    watchPaths?: string[];
  };
}

/**
 * SessionEnd reason types
 *
 * 日本語
 * SessionEnd の理由の種類。
 */
export enum SessionEndReason {
  Clear = 'clear',
  Logout = 'logout',
  PromptInputExit = 'prompt_input_exit',
  Bypass_permissions_disabled = 'bypass_permissions_disabled',
  Other = 'other',
}

/**
 * SessionEnd hook input
 *
 * 日本語
 * SessionEnd フックの入力。
 */
export interface SessionEndInput extends HookInput {
  reason: SessionEndReason;
}

/**
 * SessionEnd hook output
 *
 * 日本語
 * SessionEnd フックの出力。
 */
export interface SessionEndOutput extends HookOutput {
  hookSpecificOutput?: {
    hookEventName: 'SessionEnd';
    additionalContext?: string;
  };
}

/**
 * SessionDelete hook input
 *
 * 日本語
 * SessionDelete フックの入力（削除されたセッションの ID を含む）。
 */
export interface SessionDeleteInput extends HookInput {
  deleted_session_id: string;
}

/**
 * PreCompress trigger types
 *
 * 日本語
 * PreCompact（旧称 PreCompress）の発生契機の種類（手動 / 自動）。
 */
export enum PreCompactTrigger {
  Manual = 'manual',
  Auto = 'auto',
}

/**
 * PreCompress hook input
 *
 * 日本語
 * PreCompact フックの入力。custom_instructions は圧縮時に追加で渡された指示。
 */
export interface PreCompactInput extends HookInput {
  trigger: PreCompactTrigger;
  custom_instructions: string;
}

/**
 * PreCompress hook output
 *
 * 日本語
 * PreCompact フックの出力。
 */
export interface PreCompactOutput extends HookOutput {
  hookSpecificOutput?: {
    hookEventName: 'PreCompact';
    additionalContext: string;
  };
}

/**
 * PostCompact trigger types
 *
 * 日本語
 * PostCompact の発生契機の種類（手動 / 自動）。
 */
export enum PostCompactTrigger {
  Manual = 'manual',
  Auto = 'auto',
}

/**
 * PostCompact hook input
 * Fired after conversation compaction completes
 *
 * 日本語
 * PostCompact フックの入力。
 * 会話の圧縮が完了した後に発火する。compact_summary は圧縮で生成された要約。
 */
export interface PostCompactInput extends HookInput {
  trigger: PostCompactTrigger;
  compact_summary: string;
}

/**
 * PostCompact hook output
 * Note: PostCompact is not in the official decision mode supported events list,
 * so hookSpecificOutput / additionalContext do not produce any control effects
 *
 * 日本語
 * PostCompact フックの出力。
 * 注意: PostCompact は公式の「判断モード対応イベント」一覧に含まれないため、
 * hookSpecificOutput / additionalContext は制御上の効果を一切生まない。
 */
export interface PostCompactOutput extends HookOutput {
  // All returned JSON is ignored for control purposes
  // 返された JSON は制御目的にはすべて無視される
  hookSpecificOutput?: {
    hookEventName: 'PostCompact';
    additionalContext?: string;
  };
}

// 【補足】サブエージェントの種別（組み込みの Bash / Explorer / Plan と、ユーザー定義の Custom）。
// 入力型では `AgentType | string` として任意の名前も許している。
export enum AgentType {
  Bash = 'Bash',
  Explorer = 'Explorer',
  Plan = 'Plan',
  Custom = 'Custom',
}

/**
 * SubagentStart hook input
 * Fired when a subagent (Agent tool call) is spawned
 *
 * 日本語
 * SubagentStart フックの入力。
 * サブエージェント（Agent ツール呼び出し）が起動されたときに発火する。
 */
export interface SubagentStartInput extends HookInput {
  permission_mode: PermissionMode;
  agent_id: string;
  agent_type: AgentType | string;
}

/**
 * SubagentStart hook output
 *
 * 日本語
 * SubagentStart フックの出力。
 */
export interface SubagentStartOutput extends HookOutput {
  hookSpecificOutput?: {
    hookEventName: 'SubagentStart';
    additionalContext?: string;
  };
}

/**
 * SubagentStop hook input
 * Fired when a subagent has finished responding
 *
 * 日本語
 * SubagentStop フックの入力。
 * サブエージェントが応答を終えたときに発火する。agent_transcript_path はサブエージェントの会話記録の場所。
 */
export interface SubagentStopInput extends HookInput {
  permission_mode: PermissionMode;
  stop_hook_active: boolean;
  agent_id: string;
  agent_type: AgentType | string;
  agent_transcript_path: string;
  last_assistant_message: string;
  background_tasks: BackgroundTaskInfo[];
  crons: CronJobInfo[];
}

/**
 * SubagentStop hook output
 * Supports all three hook types: command, prompt, and agent
 *
 * 日本語
 * SubagentStop フックの出力。
 * 3 種類のフック（command / prompt / agent）すべてに対応する。
 * 【注意: 実装との差異】HookType 列挙に 'agent' は無く、実際の種別は command / http / function / prompt の 4 つ。
 */
export interface SubagentStopOutput extends HookOutput {
  hookSpecificOutput?: {
    hookEventName: 'SubagentStop';
    additionalContext?: string;
  };
}

/**
 * StopFailure error types
 * Fires instead of Stop when an API error or loop detection ended the turn
 *
 * 日本語
 * StopFailure のエラー種別。
 * API エラーやループ検出でターンが終わったとき、Stop の代わりに発火する。
 */
export type StopFailureErrorType =
  | 'rate_limit'
  | 'authentication_failed'
  | 'billing_error'
  | 'invalid_request'
  | 'server_error'
  | 'max_output_tokens'
  | 'loop_detected'
  | 'unknown';

/**
 * StopFailure hook input
 * Fired when the turn ends due to an API error (instead of Stop)
 *
 * 日本語
 * StopFailure フックの入力。
 * API エラーでターンが終了したときに（Stop の代わりに）発火する。
 */
export interface StopFailureInput extends HookInput {
  error: StopFailureErrorType;
  error_details?: string;
  last_assistant_message?: string;
}

/**
 * StopFailure hook output
 * Fire-and-forget: hook output and exit codes are ignored
 * This type alias is used instead of an empty interface to satisfy ESLint rules
 *
 * 日本語
 * StopFailure フックの出力。
 * 撃ちっぱなし（fire-and-forget）: フックの出力と終了コードは無視される。
 * ESLint のルール（空インターフェース禁止）を満たすため、空のインターフェースではなく型エイリアスにしている。
 */
export type StopFailureOutput = HookOutput;

/**
 * Todo item status types
 *
 * 日本語
 * Todo 項目の状態の種類。
 */
export type TodoStatus = 'pending' | 'in_progress' | 'completed';

/**
 * TodoCreated hook input
 * Fired when a new todo item is added to the list
 *
 * 日本語
 * TodoCreated フックの入力。
 * Todo リストに新しい項目が追加されたときに発火する。
 */
export interface TodoCreatedInput extends HookInput {
  hook_event_name: 'TodoCreated';
  todo_id: string;
  todo_content: string;
  todo_status: TodoStatus;
  all_todos: TodoItem[];
  /** Execution phase: validation (no side effects) or postWrite (side effects allowed) （実行フェーズ: validation（副作用なし）または postWrite（副作用可）） */
  phase: HookPhase;
}

/**
 * TodoCreated hook output
 *
 * 日本語
 * TodoCreated フックの出力。
 */
export interface TodoCreatedOutput extends HookOutput {
  hookSpecificOutput?: {
    hookEventName: 'TodoCreated';
    additionalContext?: string;
  };
}

/**
 * TodoCompleted hook input
 * Fired when a todo item's status changes to 'completed'
 *
 * 日本語
 * TodoCompleted フックの入力。
 * Todo 項目の状態が 'completed' に変わったときに発火する。
 */
export interface TodoCompletedInput extends HookInput {
  hook_event_name: 'TodoCompleted';
  todo_id: string;
  todo_content: string;
  previous_status: 'pending' | 'in_progress';
  all_todos: TodoItem[];
  /** Execution phase: validation (no side effects) or postWrite (side effects allowed) （実行フェーズ: validation（副作用なし）または postWrite（副作用可）） */
  phase: HookPhase;
}

/**
 * TodoCompleted hook output
 *
 * 日本語
 * TodoCompleted フックの出力。
 */
export interface TodoCompletedOutput extends HookOutput {
  hookSpecificOutput?: {
    hookEventName: 'TodoCompleted';
    additionalContext?: string;
  };
}

/**
 * Todo item structure (mirrors the one in todoWrite.ts)
 *
 * 日本語
 * Todo 項目の構造（todoWrite.ts のものと同じ形）。blockedBy は先行して完了が必要な項目 ID の一覧。
 */
export interface TodoItem {
  id: string;
  content: string;
  status: TodoStatus;
  blockedBy?: string[];
}

/**
 * Changes detected when comparing old and new todo lists
 *
 * 日本語
 * 新旧の Todo リストを比較して検出した変更（新規作成と完了）。
 */
export interface TodoChanges {
  created: TodoItem[];
  completed: TodoItem[];
}

/**
 * Compare old and new todo lists to detect changes
 *
 * 日本語
 * 新旧の Todo リストを比較して変更を検出する。
 * 【補足】ID をキーにした Map で旧リストを引き、(1) 旧に無い ID → 新規作成、(2) 旧で未完了かつ新で completed → 完了、
 * と分類する。削除や他の状態変化は検出対象外。TodoCreated / TodoCompleted フックの発火判定に使われる。
 * @param oldTodos The previous todo list （変更前の Todo リスト）
 * @param newTodos The new todo list （変更後の Todo リスト）
 * @returns TodoChanges containing created and completed items （新規作成と完了の項目を含む TodoChanges）
 */
export function detectTodoChanges(
  oldTodos: TodoItem[],
  newTodos: TodoItem[],
): TodoChanges {
  const oldTodosMap = new Map(oldTodos.map((t) => [t.id, t]));

  const changes: TodoChanges = {
    created: [],
    completed: [],
  };

  for (const newTodo of newTodos) {
    const oldTodo = oldTodosMap.get(newTodo.id);

    if (!oldTodo) {
      // New todo created (ID not found in old todos)
      // 新規作成された Todo（旧リストに ID が無い）
      changes.created.push(newTodo);
    } else if (
      oldTodo.status !== 'completed' &&
      newTodo.status === 'completed'
    ) {
      // Todo completed (status changed to 'completed')
      // 完了した Todo（状態が 'completed' に変わった）
      changes.completed.push(newTodo);
    }
  }

  return changes;
}

/**
 * Hook execution result
 *
 * 日本語
 * フック 1 件の実行結果。
 * 【補足】各ランナー（コマンド/HTTP/関数/プロンプト）が返し、hookAggregator.ts が集約して最終判断を作る。
 * processReceipt / processTreeDrained / httpRequestState は、キャンセル時に子プロセスや HTTP 要求が
 * 確実に止まったか（副作用が残っていないか）を呼び出し側が判断するための情報。
 */
export interface HookExecutionResult {
  processReceipt?: {
    readonly ownerId: string;
    readonly scope: 'process_tree' | 'process_group';
    readonly state: 'stopped' | 'outcome_unknown';
  };
  /** True only if a managed command never starts or its owned cgroup is empty. （管理下のコマンドが一度も起動しなかったか、所有する cgroup が空の場合にのみ true） */
  processTreeDrained?: boolean;
  httpRequestState?: 'not_started' | 'response_received' | 'outcome_unknown';
  hookConfig: HookConfig;
  eventName: HookEventName;
  success: boolean;
  /** Execution outcome for finer-grained result handling （より細かい結果処理のための実行結果区分） */
  outcome?: HookExecutionOutcome;
  output?: HookOutput;
  stdout?: string;
  stderr?: string;
  exitCode?: number;
  duration: number;
  error?: Error;
  isAsync?: boolean; // Indicates if this was an async hook execution （非同期フックとして実行されたかどうか）
}

/**
 * Hook execution plan for an event
 *
 * 日本語
 * イベントに対するフック実行計画（hookPlanner.ts が作り、並列か順次かも決める）。
 */
export interface HookExecutionPlan {
  eventName: HookEventName;
  hookConfigs: HookConfig[];
  hookSources?: HooksConfigSource[];
  sequential: boolean;
}

/**
 * Pending async hook information
 *
 * 日本語
 * 追跡中の非同期フックの情報（status で実行中/完了/失敗/タイムアウトを表す）。AsyncHookRegistry で管理される。
 */
export interface PendingAsyncHook {
  hookId: string;
  hookName: string;
  hookEvent: HookEventName;
  sessionId: string;
  startTime: number;
  timeout: number;
  stdout: string;
  stderr: string;
  status: 'running' | 'completed' | 'failed' | 'timeout';
  output?: HookOutput;
  error?: Error;
  /**
   * Reference to the child process for async command hooks.
   * Used to terminate the process on timeout or cancellation.
   *
   * 日本語
   * 非同期コマンドフックの子プロセスへの参照。
   * タイムアウトやキャンセル時にプロセスを終了させるのに使う。
   */
  process?: ChildProcess;
}

/**
 * Async hook output message
 *
 * 日本語
 * 非同期フックの出力メッセージ（完了後にユーザーへ表示する）。
 */
export interface AsyncHookOutputMessage {
  type: 'system' | 'info' | 'warning' | 'error';
  message: string;
  hookName: string;
  hookId: string;
  timestamp: number;
}

/**
 * Pending async output collection
 *
 * 日本語
 * 未配信の非同期出力の集まり（表示用メッセージと、次ターンで LLM に渡す追加コンテキスト）。
 */
export interface PendingAsyncOutput {
  messages: AsyncHookOutputMessage[];
  contexts: string[];
}
