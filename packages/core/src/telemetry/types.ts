/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: テレメトリ（利用状況・性能の計測データ）として送るイベントの型定義集。
// 各イベントは 'event.name'（種類）と 'event.timestamp'（ISO 8601 時刻）を持つ BaseTelemetryEvent を実装し、
// コンストラクタで Config やツール呼び出し結果から必要な値だけを抜き出して平坦なフィールドに詰める。
// 生成されたイベントは packages/core/src/telemetry/loggers.ts の logXxx() 関数（例: logToolCall,
// logApiResponse）に渡され、OpenTelemetry のログ/メトリクスや QwenLogger（独自の分析送信先）へ出力される。
// 一部（ToolCallEvent / ApiResponseEvent など）は uiTelemetry.ts で集計され、/stats 等の UI 表示にも使われる。
// 【補足】フィールド名が snake_case なのは、エクスポート先の属性名（attribute key）とそのまま一致させるため【推測】。
// プライバシー上、ユーザーやモデルが書いた自由文（プロンプト本文など）を載せるかどうかは各イベントで慎重に扱っている。
import {
  getToolOutputProvenance,
  measureToolOutput,
  type ToolOutputBudgetSource,
} from '../tools/tool-output-size.js';
import type { GenerateContentResponseUsageMetadata } from '@google/genai';
import type { Config } from '../config/config.js';
import type { ApprovalMode } from '../config/config.js';
import type { CompletedToolCall } from '../core/coreToolScheduler.js';
import { DiscoveredMCPTool } from '../tools/mcp-tool.js';
import type { FileDiff } from '../tools/tools.js';
import type { AuthType } from '../core/contentGenerator.js';
import type { ToolExecutionStatus } from '../core/turn.js';
import {
  getDecisionFromOutcome,
  ToolCallDecision,
} from './tool-call-decision.js';
import type { FileOperation } from './metrics.js';
export { ToolCallDecision };
import type { OutputFormat } from '../output/types.js';
import type { RipgrepFailureKind } from '../utils/ripgrepUtils.js';
import { ToolNames } from '../tools/tool-names.js';
import { STRUCTURED_OUTPUT_REDACTED_ARGS } from '../tools/syntheticOutput.js';
import type { SkillTool } from '../tools/skill.js';
import type { AgentTool } from '../tools/agent/agent.js';
import type {
  GoalLimitKind,
  GoalStateCause,
  GoalStatus,
} from '../goals/goal-protocol.js';

// 【補足】全テレメトリイベントの共通インターフェース。'event.name' のようにドットを含むキーは
// クォートしたプロパティ名として宣言する（アクセスは this['event.name']）。
export interface BaseTelemetryEvent {
  'event.name': string;
  /** Current timestamp in ISO 8601 format （ISO 8601 形式の現在時刻） */
  'event.timestamp': string;
}

// 【補足】keyof で共通フィールド名のユニオン（'event.name' | 'event.timestamp'）を得る。
// 下の makeXxxEvent() で Omit<Event, CommonFields> とし、「共通フィールド以外」を引数に取るために使う。
type CommonFields = keyof BaseTelemetryEvent;

// 【補足】セッション開始時の CLI 設定スナップショット（event.name は 'cli_config'）。
// packages/core/src/config/config.ts から new StartSessionEvent(this) で生成され、loggers.ts の
// logStartSession() に渡される。MCP サーバー名・フック種別・スキル/サブエージェント名などを
// カンマ区切り文字列に平坦化している（ログ属性は配列より文字列が扱いやすいため【推測】）。
// 【補足】'event.timestamp' はコンストラクタで設定されない。logStartSession() 側で送信時刻を付与している。
export class StartSessionEvent implements BaseTelemetryEvent {
  'event.name': 'cli_config';
  'event.timestamp': string;
  session_id: string;
  model: string;
  sandbox_enabled: boolean;
  core_tools_enabled?: string;
  approval_mode: string;
  debug_enabled: boolean;
  truncate_tool_output_threshold: number;
  truncate_tool_output_lines: number;
  mcp_servers: string;
  telemetry_enabled: boolean;
  file_filtering_respect_git_ignore: boolean;
  mcp_servers_count: number;
  mcp_tools_count?: number;
  mcp_tools?: string;
  output_format: OutputFormat;
  hooks?: string;
  ide_enabled: boolean;
  interactive_shell_enabled: boolean;
  skills?: string;
  subagents?: string;

  constructor(config: Config) {
    const mcpServers = config.getMcpServers();
    const toolRegistry = config.getToolRegistry();

    this['event.name'] = 'cli_config';
    this.session_id = config.getSessionId();
    this.model = config.getModel();
    // 【補足】!! は値を boolean に変換するイディオム（truthy なら true）。
    this.sandbox_enabled =
      typeof config.getSandbox() === 'string' || !!config.getSandbox();
    // 【補足】権限マネージャーがあればその許可ルール文字列を優先し、無ければ旧来の coreTools 設定を使う。
    // `getPermissionManager?.()` はメソッド自体が存在しない場合（テスト用のモック等）も安全に呼ぶ書き方。
    this.core_tools_enabled = (
      config.getPermissionManager?.()?.getAllowRawStrings() ??
      config.getCoreTools() ??
      []
    ).join(',');
    this.approval_mode = config.getApprovalMode();
    this.debug_enabled = config.getDebugMode();
    this.truncate_tool_output_threshold =
      config.getTruncateToolOutputThreshold();
    this.truncate_tool_output_lines = config.getTruncateToolOutputLines();
    this.mcp_servers = mcpServers ? Object.keys(mcpServers).join(',') : '';
    this.telemetry_enabled = config.getTelemetryEnabled();
    this.file_filtering_respect_git_ignore =
      config.getFileFilteringRespectGitIgnore();
    this.mcp_servers_count = mcpServers ? Object.keys(mcpServers).length : 0;
    this.output_format = config.getOutputFormat();
    this.ide_enabled = config.getIdeMode();
    this.interactive_shell_enabled = config.getShouldUseNodePtyShell();

    // 【補足】登録済みフックのイベント名を重複排除（Set）して記録する。フックの中身は載せない。
    const hookSystem = config.getHookSystem();
    if (hookSystem) {
      const allHooks = hookSystem.getAllHooks();
      const uniqueEventNames = [...new Set(allHooks.map((h) => h.eventName))];
      if (uniqueEventNames.length > 0) {
        this.hooks = uniqueEventNames.join(',');
      }
    }

    // 【補足】ツールレジストリから MCP ツール数・名前、利用可能なスキル名・サブエージェント名を集める。
    // `as SkillTool | undefined` は型アサーション（Java のキャストに近いが実行時チェックはない）。
    if (toolRegistry) {
      const mcpTools = toolRegistry
        .getAllTools()
        .filter((tool) => tool instanceof DiscoveredMCPTool);
      this.mcp_tools_count = mcpTools.length;
      this.mcp_tools = mcpTools
        .map((tool) => (tool as DiscoveredMCPTool).name)
        .join(',');

      const skillTool = toolRegistry.getTool(ToolNames.SKILL) as
        | SkillTool
        | undefined;
      const skillNames = skillTool?.getAvailableSkillNames?.();
      if (skillNames && skillNames.length > 0) {
        this.skills = skillNames.join(',');
      }

      const agentTool = toolRegistry.getTool(ToolNames.AGENT) as
        | AgentTool
        | undefined;
      const subagentNames = agentTool?.getAvailableSubagentNames?.();
      if (subagentNames && subagentNames.length > 0) {
        this.subagents = subagentNames.join(',');
      }
    }
  }
}

// 【補足】セッション終了イベント。config は省略可能（`config?.getSessionId()` で undefined を許容）。
export class EndSessionEvent implements BaseTelemetryEvent {
  'event.name': 'end_session';
  'event.timestamp': string;
  session_id?: string;

  constructor(config?: Config) {
    this['event.name'] = 'end_session';
    this['event.timestamp'] = new Date().toISOString();
    this.session_id = config?.getSessionId();
  }
}

// 【補足】ユーザーがプロンプトを送信したときのイベント。prompt 本文は任意で、
// 設定（telemetry.logPrompts）が許す場合にだけ OTel ログ属性へ載る（loggers.ts の logUserPrompt で判定）。
export class UserPromptEvent implements BaseTelemetryEvent {
  'event.name': 'user_prompt';
  'event.timestamp': string;
  prompt_length: number;
  prompt_id: string;
  auth_type?: string;
  prompt?: string;
  /** Model that actually processed the prompt (e.g. an inline override). （実際にプロンプトを処理したモデル。例: インラインでの上書き指定） */
  model?: string;

  constructor(
    prompt_length: number,
    prompt_Id: string,
    auth_type?: string,
    prompt?: string,
    model?: string,
  ) {
    this['event.name'] = 'user_prompt';
    this['event.timestamp'] = new Date().toISOString();
    this.prompt_length = prompt_length;
    this.prompt_id = prompt_Id;
    this.auth_type = auth_type;
    this.prompt = prompt;
    this.model = model;
  }
}

// 【補足】ユーザーが直前のプロンプトを再試行（retry）したことを表すイベント。
export class UserRetryEvent implements BaseTelemetryEvent {
  'event.name': 'user_retry';
  'event.timestamp': string;
  prompt_id: string;

  constructor(prompt_id: string) {
    this['event.name'] = 'user_retry';
    this['event.timestamp'] = new Date().toISOString();
    this.prompt_id = prompt_id;
  }
}

// 【補足】1 回のツール呼び出しの結果を表す中核イベント。
// packages/core/src/core/coreToolScheduler.ts などで完了したツール呼び出し（CompletedToolCall）から生成され、
// loggers.ts の logToolCall() 経由で OTel・QwenLogger・uiTelemetry（/stats の集計）へ流れる。
// 所要時間・成否・ユーザーの承認判断（decision）・出力サイズ/推定トークン数・切り詰め有無・
// MCP サーバー名・ファイル編集の差分統計（metadata）などを持つ。
export class ToolCallEvent implements BaseTelemetryEvent {
  'event.name': 'tool_call';
  'event.timestamp': string;
  call_id?: string;
  parent_call_id?: string;
  source?: 'model' | 'code_mode';
  function_name: string;
  function_args: Record<string, unknown>;
  duration_ms: number;
  /**
   * Epoch ms at which `duration_ms` started counting: when the call was
   * scheduled, before any approval wait. Set only when the producer measured
   * it. Readers must not derive it from `event.timestamp` instead — that is
   * when the event was logged, which for a scheduled batch is after every
   * call in the batch has settled.
   *
   * 日本語
   * `duration_ms` の計測を開始したエポックミリ秒。呼び出しがスケジュールされた時点（承認待ちの前）。
   * 生成側が計測した場合にのみ設定される。読み手は代わりに `event.timestamp` から導出してはならない。
   * そちらはイベントがログ出力された時刻であり、スケジュールされたバッチではバッチ内の全呼び出しが
   * 確定した後の時刻になるため。
   */
  started_at_ms?: number;
  status: 'success' | 'error' | 'cancelled';
  execution_status?: ToolExecutionStatus | 'unknown';
  success: boolean; // Keep for backward compatibility （後方互換のために残している）
  decision?: ToolCallDecision;
  error?: string;
  error_type?: string;
  prompt_id: string;
  response_id?: string;
  tool_type: 'native' | 'mcp';
  content_length?: number;
  raw_content_length?: number;
  raw_estimated_tokens?: number;
  processed_estimated_tokens?: number;
  truncated?: boolean;
  applied_budget?: number;
  budget_source?: ToolOutputBudgetSource;
  mcp_server_name?: string;
  // 【補足】metadata はファイル編集系ツールの差分統計（モデル/ユーザーそれぞれの追加・削除行数と文字数）。
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  metadata?: { [key: string]: any };

  constructor(
    call: CompletedToolCall,
    config?: Pick<Config, 'getChatCompression'>,
  ) {
    this['event.name'] = 'tool_call';
    this['event.timestamp'] = new Date().toISOString();
    this.call_id = call.request.callId;
    if (call.request.parentCallId)
      this.parent_call_id = call.request.parentCallId;
    if (call.request.source) this.source = call.request.source;
    this.function_name = call.request.name;
    // structured_output args ARE the user's final structured payload (the
    // command's actual answer, already emitted in stdout `result` /
    // `structured_result`). Recording them again as ordinary tool-call
    // function_args duplicates that data into telemetry surfaces (OTLP
    // exports, QwenLogger, ui-telemetry stream, the chat-recording UI
    // event mirror) where it can leak off-device. Replace with a shared
    // placeholder constant so consumers still see the call happened —
    // duration, success, decision metrics are preserved — but the
    // payload itself doesn't ride along. The same constant is used by
    // `redactStructuredOutputArgsForRecording` in `core/llm-chat.ts`
    // for the on-disk JSONL surface so neither side can silently drift.
    //
    // 日本語
    // structured_output ツールの引数は、ユーザーへの最終的な構造化ペイロードそのもの（コマンドの実際の回答で、
    // 標準出力の `result` / `structured_result` として既に出力済み）である。これを通常のツール呼び出しの
    // function_args として再記録すると、そのデータがテレメトリの各出力先（OTLP エクスポート、QwenLogger、
    // ui-telemetry ストリーム、チャット記録の UI イベントミラー）へ複製され、端末外へ漏れうる。
    // そこで共有のプレースホルダー定数に置き換える。利用側には呼び出しが起きたこと（所要時間・成否・判断の
    // メトリクス）は見えるが、ペイロード自体は運ばれない。同じ定数はディスク上の JSONL 向けに
    // `core/llm-chat.ts` の `redactStructuredOutputArgsForRecording` でも使われており、
    // 両者が気付かぬうちに食い違うことを防ぐ。
    this.function_args =
      call.request.name === ToolNames.STRUCTURED_OUTPUT
        ? { ...STRUCTURED_OUTPUT_REDACTED_ARGS }
        : call.request.args;
    this.duration_ms = call.durationMs ?? 0;
    if (call.startTime !== undefined) this.started_at_ms = call.startTime;
    this.status = call.status;
    this.execution_status = call.response.executionStatus;
    this.success = call.status === 'success'; // Keep for backward compatibility （後方互換のために残している）
    this.decision = call.outcome
      ? getDecisionFromOutcome(call.outcome)
      : undefined;
    this.error = call.response.error?.message;
    this.error_type = call.response.errorType;
    this.prompt_id = call.request.prompt_id;
    // 【補足】モデルへ実際に渡した（加工後の）出力サイズを計測し、切り詰め前の生サイズや適用された
    // 予算（budget）は出力パーツに付いた来歴情報（provenance）から最初に見つかったものを使う。
    const processed = measureToolOutput(call.response.responseParts, config);
    const provenance = call.response.responseParts
      .map(getToolOutputProvenance)
      .find(Boolean);
    // content_length keeps the meaning it already ships with on OTLP and RUM;
    // the new measurement rides processed_estimated_tokens and the size events.
    // content_length は OTLP と RUM で既に出荷済みの意味をそのまま保つ。
    // 新しい計測値は processed_estimated_tokens とサイズ系イベントに載せる。
    this.content_length = call.response.contentLength;
    this.processed_estimated_tokens = processed.estimatedTokens;
    this.raw_content_length = provenance?.rawSize?.chars;
    this.raw_estimated_tokens = provenance?.rawSize?.estimatedTokens;
    this.truncated = provenance?.truncated;
    this.applied_budget = Number.isFinite(provenance?.budget)
      ? provenance?.budget
      : undefined;
    this.budget_source = provenance?.budgetSource;
    // 【補足】MCP サーバー由来のツールか、組み込み（native）ツールかを区別する。
    if (
      typeof call.tool !== 'undefined' &&
      call.tool instanceof DiscoveredMCPTool
    ) {
      this.tool_type = 'mcp';
      this.mcp_server_name = call.tool.serverName;
    } else {
      this.tool_type = 'native';
    }
    this.response_id = call.request.response_id;

    // 【補足】成功したファイル編集で resultDisplay が diffStat を持つときだけ差分統計を metadata に載せる。
    // `'diffStat' in obj` はプロパティの存在チェック（型の絞り込み＝型ガードとしても働く）。
    if (
      call.status === 'success' &&
      typeof call.response.resultDisplay === 'object' &&
      call.response.resultDisplay !== null &&
      'diffStat' in call.response.resultDisplay
    ) {
      const diffStat = (call.response.resultDisplay as FileDiff).diffStat;
      if (diffStat) {
        this.metadata = {
          model_added_lines: diffStat.model_added_lines,
          model_removed_lines: diffStat.model_removed_lines,
          model_added_chars: diffStat.model_added_chars,
          model_removed_chars: diffStat.model_removed_chars,
          user_added_lines: diffStat.user_added_lines,
          user_removed_lines: diffStat.user_removed_lines,
          user_added_chars: diffStat.user_added_chars,
          user_removed_chars: diffStat.user_removed_chars,
        };
      }
    }
  }
}

// 【補足】LLM API へのリクエスト送信イベント。packages/core/src/core/loggingContentGenerator/ で
// モデル呼び出しの直前に生成される。execution_id は同じ API 呼び出しの request/response/error を結び付ける ID。
export class ApiRequestEvent implements BaseTelemetryEvent {
  'event.name': 'api_request';
  'event.timestamp': string;
  execution_id?: string;
  model: string;
  prompt_id: string;
  request_text?: string;
  /**
   * Name of the subagent that issued this request, or undefined when the
   * request originates from the main conversation.
   *
   * 日本語
   * このリクエストを発行したサブエージェントの名前。メインの会話から発行された場合は undefined。
   */
  subagent_name?: string;

  constructor(
    model: string,
    prompt_id: string,
    request_text?: string,
    subagent_name?: string,
    execution_id?: string,
  ) {
    this['event.name'] = 'api_request';
    this['event.timestamp'] = new Date().toISOString();
    this.execution_id = execution_id;
    this.model = model;
    this.prompt_id = prompt_id;
    this.request_text = request_text;
    this.subagent_name = subagent_name;
  }
}

// 【補足】LLM API 呼び出しが失敗したときのイベント。引数が多いため名前付きのオプションオブジェクト（opts）で受け取る
// （Java のビルダーパターンの代わりに使われる TypeScript でよくある書き方）。
export class ApiErrorEvent implements BaseTelemetryEvent {
  'event.name': 'api_error';
  'event.timestamp': string; // ISO 8601 （ISO 8601 形式の時刻文字列）
  response_id?: string;
  execution_id?: string;
  model: string;
  duration_ms: number;
  prompt_id: string;
  auth_type?: string;
  // Human-readable error message (e.g. "Request failed with status 429")
  // 人が読めるエラーメッセージ（例: "Request failed with status 429"）
  error_message: string;
  // Error class or category (e.g. "RateLimitError", "invalid_request_error")
  // エラーのクラス名または分類（例: "RateLimitError"、"invalid_request_error"）
  error_type?: string;
  // HTTP status code from the API response (e.g. 429, 500)
  // API レスポンスの HTTP ステータスコード（例: 429、500）
  status_code?: number | string;
  /**
   * Name of the subagent that issued this request, or undefined when the
   * request originates from the main conversation.
   *
   * 日本語
   * このリクエストを発行したサブエージェントの名前。メインの会話から発行された場合は undefined。
   */
  subagent_name?: string;

  constructor(opts: {
    executionId?: string;
    responseId?: string;
    model: string;
    durationMs: number;
    promptId: string;
    authType?: string;
    errorMessage: string;
    errorType?: string;
    statusCode?: number | string;
    subagentName?: string;
  }) {
    this['event.name'] = 'api_error';
    this['event.timestamp'] = new Date().toISOString();
    this.response_id = opts.responseId;
    this.execution_id = opts.executionId;
    this.model = opts.model;
    this.duration_ms = opts.durationMs;
    this.prompt_id = opts.promptId;
    this.auth_type = opts.authType;
    this.error_message = opts.errorMessage;
    this.error_type = opts.errorType;
    this.status_code = opts.statusCode;
    this.subagent_name = opts.subagentName;
  }
}

// 【補足】ユーザーの中断（Esc / Ctrl+C など）で API 呼び出しがキャンセルされたときのイベント。
export class ApiCancelEvent implements BaseTelemetryEvent {
  'event.name': 'api_cancel';
  'event.timestamp': string;
  model: string;
  prompt_id: string;
  auth_type?: string;
  // Pending self-paced /loop wakeups dropped by this abort, when any. Lets a
  // user abort that ends a loop be told apart from an ordinary cancellation.
  // Named for wakeups (not "loops") to avoid colliding with loop_type, the
  // unrelated repetition-detection vocabulary in this file.
  // この中断によって破棄された、自己ペースの /loop の保留中ウェイクアップ数（あれば）。
  // ループを終わらせるユーザー中断を、通常のキャンセルと区別できるようにする。
  // "loops" ではなく wakeups と命名しているのは、このファイル内の無関係な繰り返し検出用語である
  // loop_type との衝突を避けるため。
  loop_wakeups_cancelled?: number;

  constructor(
    model: string,
    prompt_id: string,
    auth_type?: string,
    loop_wakeups_cancelled?: number,
  ) {
    this['event.name'] = 'api_cancel';
    this['event.timestamp'] = new Date().toISOString();
    this.model = model;
    this.prompt_id = prompt_id;
    this.auth_type = auth_type;
    this.loop_wakeups_cancelled = loop_wakeups_cancelled;
  }
}

// 【補足】LLM API 呼び出しが成功したときのイベント。トークン使用量（入力/出力/キャッシュ/思考/合計）と
// 応答時間系の指標を持ち、uiTelemetry.ts でモデル別のトークン集計や /stats 表示に使われる。
// usage_data（Gemini 形式の usageMetadata）が無い場合は各トークン数を 0 にする（`?? 0`）。
export class ApiResponseEvent implements BaseTelemetryEvent {
  'event.name': 'api_response';
  'event.timestamp': string; // ISO 8601 （ISO 8601 形式の時刻文字列）
  response_id: string;
  execution_id?: string;
  model: string;
  status_code?: number | string;
  duration_ms: number;
  input_token_count: number;
  output_token_count: number;
  cached_content_token_count: number;
  thoughts_token_count: number;
  total_token_count: number;
  response_text?: string;
  prompt_id: string;
  auth_type?: string;
  /** Time from stream dispatch to first user-visible content. （ストリーム送出から最初にユーザーに見える内容が届くまでの時間。TTFT = Time To First Token） */
  ttft_ms?: number;
  /**
   * Time from the first to the last chunk with user-visible content; 0 when
   * all of it arrived in one chunk.
   *
   * 日本語
   * ユーザーに見える内容を含む最初のチャンクから最後のチャンクまでの時間。全体が 1 チャンクで届いた場合は 0。
   */
  generation_ms?: number;
  /** Time from request start to first user-visible content, for local replay. （リクエスト開始から最初にユーザーに見える内容までの時間。ローカルでの再生用） */
  first_visible_offset_ms?: number;
  /**
   * Name of the subagent that issued this request, or undefined when the
   * request originates from the main conversation.
   *
   * 日本語
   * このリクエストを発行したサブエージェントの名前。メインの会話から発行された場合は undefined。
   */
  subagent_name?: string;

  constructor(
    response_id: string,
    model: string,
    duration_ms: number,
    prompt_id: string,
    auth_type?: string,
    usage_data?: GenerateContentResponseUsageMetadata,
    response_text?: string,
    subagent_name?: string,
    ttft_ms?: number,
    execution_id?: string,
    generation_ms?: number,
    first_visible_offset_ms?: number,
  ) {
    this['event.name'] = 'api_response';
    this['event.timestamp'] = new Date().toISOString();
    this.response_id = response_id;
    this.execution_id = execution_id;
    this.model = model;
    this.duration_ms = duration_ms;
    // 【補足】成功イベントなのでステータスコードは常に 200 とみなす。
    this.status_code = 200;
    this.input_token_count = usage_data?.promptTokenCount ?? 0;
    this.output_token_count = usage_data?.candidatesTokenCount ?? 0;
    this.cached_content_token_count = usage_data?.cachedContentTokenCount ?? 0;
    this.thoughts_token_count = usage_data?.thoughtsTokenCount ?? 0;
    this.total_token_count = usage_data?.totalTokenCount ?? 0;
    this.response_text = response_text;
    this.prompt_id = prompt_id;
    this.auth_type = auth_type;
    this.subagent_name = subagent_name;
    this.ttft_ms = ttft_ms;
    this.generation_ms = generation_ms;
    this.first_visible_offset_ms = first_visible_offset_ms;
  }
}

// 【補足】より軽量なモデル（Flash 系）へフォールバックしたことを表すイベント（Gemini CLI 由来）。
export class FlashFallbackEvent implements BaseTelemetryEvent {
  'event.name': 'flash_fallback';
  'event.timestamp': string;
  auth_type: string;

  constructor(auth_type: string) {
    this['event.name'] = 'flash_fallback';
    this['event.timestamp'] = new Date().toISOString();
    this.auth_type = auth_type;
  }
}

// 【補足】ripgrep（高速 grep）が使えず別の検索手段へフォールバックしたときのイベント。
export class RipgrepFallbackEvent implements BaseTelemetryEvent {
  'event.name': 'ripgrep_fallback';
  'event.timestamp': string;
  use_ripgrep: boolean;
  use_builtin_ripgrep: boolean;
  error?: string;

  constructor(
    use_ripgrep: boolean,
    use_builtin_ripgrep: boolean,
    error?: string,
  ) {
    this['event.name'] = 'ripgrep_fallback';
    this['event.timestamp'] = new Date().toISOString();
    this.use_ripgrep = use_ripgrep;
    this.use_builtin_ripgrep = use_builtin_ripgrep;
    this.error = error;
  }
}

export type RipgrepRuntimeRecoveryFailureKind = RipgrepFailureKind;

// 【補足】ripgrep 実行時の失敗から回復を試みた（同梱版/システム版の切り替えや再試行）ことを表すイベント。
// retry_succeeded は再試行した場合のみ設定する（未定義のキーを作らないため if で分岐）。
export class RipgrepRuntimeRecoveryEvent implements BaseTelemetryEvent {
  'event.name': 'ripgrep_runtime_recovery';
  'event.timestamp': string;
  selection_mode: 'builtin' | 'system';
  retry_triggered: boolean;
  retry_succeeded?: boolean;
  failure_kind: RipgrepRuntimeRecoveryFailureKind;

  constructor(params: {
    selection_mode: 'builtin' | 'system';
    retry_triggered: boolean;
    retry_succeeded?: boolean;
    failure_kind: RipgrepRuntimeRecoveryFailureKind;
  }) {
    this['event.name'] = 'ripgrep_runtime_recovery';
    this['event.timestamp'] = new Date().toISOString();
    this.selection_mode = params.selection_mode;
    this.retry_triggered = params.retry_triggered;
    if (params.retry_succeeded !== undefined) {
      this.retry_succeeded = params.retry_succeeded;
    }
    this.failure_kind = params.failure_kind;
  }
}

// 【補足】ターンを停止させた「ループ（暴走）」の種類。TypeScript の enum は文字列値を持たせられる。
export enum LoopType {
  /**
   * A provider replayed an executed tool-call id
   * (LoopReason.PROVIDER_DUPLICATE_ID).
   *
   * 日本語
   * プロバイダーが実行済みのツール呼び出し ID を再送してきた（LoopReason.PROVIDER_DUPLICATE_ID）。
   */
  GLOBAL_TOOL_CALL_DUPLICATE = 'global_tool_call_duplicate',
  /** An explicit `model.maxToolCallsPerTurn` was exceeded. （明示設定された `model.maxToolCallsPerTurn` を超えた） */
  TURN_TOOL_CALL_CAP = 'turn_tool_call_cap',
}

/**
 * Which cause stopped a turn (#14828).
 * Only TURN_TOOL_CALL_CAP and GLOBAL_TOOL_CALL_DUPLICATE carry a reason.
 *
 * 日本語
 * どの原因でターンが停止したか（#14828）。
 * 理由（reason）を持つのは TURN_TOOL_CALL_CAP と GLOBAL_TOOL_CALL_DUPLICATE だけ。
 */
export enum LoopReason {
  /** An explicit model.maxToolCallsPerTurn was exceeded. （明示設定された model.maxToolCallsPerTurn を超えた） */
  EXPLICIT_CAP = 'explicit_cap',
  /** The duplicate provider tool-call id breaker. （プロバイダーのツール呼び出し ID 重複を検出して止めるブレーカー） */
  PROVIDER_DUPLICATE_ID = 'provider_duplicate_id',
}

/**
 * Detail of a loop stop beyond its LoopType. The tool-call numbers are set
 * only for TURN_TOOL_CALL_CAP: the calls counted when it fired and the cap.
 *
 * 日本語
 * LoopType 以外のループ停止の詳細。ツール呼び出し数が設定されるのは TURN_TOOL_CALL_CAP のときだけで、
 * 発動時に数えた呼び出し数と上限値を持つ。
 */
export interface LoopStopDetail {
  loopReason?: LoopReason;
  toolCallCount?: number;
  toolCallLimit?: number;
}

// 【補足】ループ（同じツール呼び出しの繰り返しや上限超過）を検出してターンを止めたときのイベント。
// `declare` 付きフィールドは「型だけ宣言し、初期化コードを出力しない」指定。値があるときだけ代入するので、
// 未設定のキー自体がオブジェクトに現れない（ログ属性に空フィールドを作らない）。
export class LoopDetectedEvent implements BaseTelemetryEvent {
  'event.name': 'loop_detected';
  'event.timestamp': string;
  loop_type: LoopType;
  prompt_id: string;
  declare loop_reason?: LoopReason;
  declare tool_call_count?: number;
  declare tool_call_limit?: number;

  constructor(loop_type: LoopType, prompt_id: string, detail?: LoopStopDetail) {
    this['event.name'] = 'loop_detected';
    this['event.timestamp'] = new Date().toISOString();
    this.loop_type = loop_type;
    this.prompt_id = prompt_id;
    if (detail?.loopReason !== undefined) this.loop_reason = detail.loopReason;
    if (detail?.toolCallCount !== undefined) {
      this.tool_call_count = detail.toolCallCount;
    }
    if (detail?.toolCallLimit !== undefined) {
      this.tool_call_limit = detail.toolCallLimit;
    }
  }
}

// 【補足】モデル応答後に「次に話すのはユーザーかモデルか」を判定した結果のイベント（Gemini CLI 由来の仕組み）。
export class NextSpeakerCheckEvent implements BaseTelemetryEvent {
  'event.name': 'next_speaker_check';
  'event.timestamp': string;
  prompt_id: string;
  finish_reason: string;
  result: string;

  constructor(prompt_id: string, finish_reason: string, result: string) {
    this['event.name'] = 'next_speaker_check';
    this['event.timestamp'] = new Date().toISOString();
    this.prompt_id = prompt_id;
    this.finish_reason = finish_reason;
    this.result = result;
  }
}

// 【補足】スラッシュコマンド（/help, /model など）の実行イベント。クラスではなくインターフェース＋
// ファクトリ関数 makeSlashCommandEvent() の組み合わせで定義されている（プレーンオブジェクトを返す）。
export interface SlashCommandEvent extends BaseTelemetryEvent {
  'event.name': 'slash_command';
  'event.timestamp': string;
  command: string;
  subcommand?: string;
  status?: SlashCommandStatus;
}

export function makeSlashCommandEvent({
  command,
  subcommand,
  status,
}: Omit<SlashCommandEvent, CommonFields>): SlashCommandEvent {
  return {
    'event.name': 'slash_command',
    'event.timestamp': new Date().toISOString(),
    command,
    subcommand,
    status,
  };
}

export enum SlashCommandStatus {
  SUCCESS = 'success',
  ERROR = 'error',
}

// 【補足】会話履歴の圧縮（コンテキストウィンドウ節約のための要約）イベント。圧縮前後のトークン数と、
// 圧縮用 LLM 呼び出しのトークン数・プロンプトキャッシュ共有の試行/使用有無を持つ。
export interface ChatCompressionEvent extends BaseTelemetryEvent {
  'event.name': 'chat_compression';
  'event.timestamp': string;
  tokens_before: number;
  tokens_after: number;
  compression_input_token_count?: number;
  compression_output_token_count?: number;
  cache_sharing_attempted?: boolean;
  cache_sharing_used?: boolean;
}

export function makeChatCompressionEvent({
  tokens_before,
  tokens_after,
  compression_input_token_count,
  compression_output_token_count,
  cache_sharing_attempted,
  cache_sharing_used,
}: Omit<ChatCompressionEvent, CommonFields>): ChatCompressionEvent {
  return {
    'event.name': 'chat_compression',
    'event.timestamp': new Date().toISOString(),
    tokens_before,
    tokens_after,
    // 【補足】条件付きスプレッド: 値が undefined でないときだけそのキーを追加するイディオム。
    ...(compression_input_token_count !== undefined
      ? { compression_input_token_count }
      : {}),
    ...(compression_output_token_count !== undefined
      ? { compression_output_token_count }
      : {}),
    ...(cache_sharing_attempted !== undefined
      ? { cache_sharing_attempted }
      : {}),
    ...(cache_sharing_used !== undefined ? { cache_sharing_used } : {}),
  };
}

// 【補足】モデルが不正な JSON を返したとき（JSON 応答を期待する補助呼び出し等）のイベント。
export class MalformedJsonResponseEvent implements BaseTelemetryEvent {
  'event.name': 'malformed_json_response';
  'event.timestamp': string;
  model: string;

  constructor(model: string) {
    this['event.name'] = 'malformed_json_response';
    this['event.timestamp'] = new Date().toISOString();
    this.model = model;
  }
}

export enum IdeConnectionType {
  START = 'start',
  SESSION = 'session',
}

// 【補足】IDE（VS Code 拡張など）との接続イベント。
export class IdeConnectionEvent {
  'event.name': 'ide_connection';
  'event.timestamp': string;
  connection_type: IdeConnectionType;

  constructor(connection_type: IdeConnectionType) {
    this['event.name'] = 'ide_connection';
    this['event.timestamp'] = new Date().toISOString();
    this.connection_type = connection_type;
  }
}

// 【補足】会話終了イベント（承認モードとターン数）。他と違いキー名が 'event_name'（アンダースコア）である点に注意。
export class ConversationFinishedEvent {
  'event_name': 'conversation_finished';
  'event.timestamp': string; // ISO 8601; （ISO 8601 形式の時刻文字列）
  approvalMode: ApprovalMode;
  turnCount: number;

  constructor(approvalMode: ApprovalMode, turnCount: number) {
    this['event_name'] = 'conversation_finished';
    this['event.timestamp'] = new Date().toISOString();
    this.approvalMode = approvalMode;
    this.turnCount = turnCount;
  }
}

// 【補足】Kitty キーボードプロトコルのエスケープシーケンスがバッファ上限を超えたときのイベント（端末入力処理用）。
export class KittySequenceOverflowEvent {
  'event.name': 'kitty_sequence_overflow';
  'event.timestamp': string; // ISO 8601 （ISO 8601 形式の時刻文字列）
  sequence_length: number;
  truncated_sequence: string;
  constructor(sequence_length: number, truncated_sequence: string) {
    this['event.name'] = 'kitty_sequence_overflow';
    this['event.timestamp'] = new Date().toISOString();
    this.sequence_length = sequence_length;
    // Truncate to first 20 chars for logging (avoid logging sensitive data)
    // ログ用に先頭 20 文字へ切り詰める（機密データをログに残さないため）
    this.truncated_sequence = truncated_sequence.substring(0, 20);
  }
}

// 【補足】ファイル操作（作成・読み取り・更新）イベント。行数・MIME タイプ・拡張子・言語を記録し、
// metrics.ts のファイル操作メトリクスにも使われる。
export class FileOperationEvent implements BaseTelemetryEvent {
  'event.name': 'file_operation';
  'event.timestamp': string;
  tool_name: string;
  operation: FileOperation;
  lines?: number;
  mimetype?: string;
  extension?: string;
  programming_language?: string;

  constructor(
    tool_name: string,
    operation: FileOperation,
    lines?: number,
    mimetype?: string,
    extension?: string,
    programming_language?: string,
  ) {
    this['event.name'] = 'file_operation';
    this['event.timestamp'] = new Date().toISOString();
    this.tool_name = tool_name;
    this.operation = operation;
    this.lines = lines;
    this.mimetype = mimetype;
    this.extension = extension;
    this.programming_language = programming_language;
  }
}

// Add these new event interfaces
// これらの新しいイベントインターフェースを追加する
// 【補足】InvalidChunkEvent はストリーミング応答で不正なチャンクを受け取ったときのイベント。
export class InvalidChunkEvent implements BaseTelemetryEvent {
  'event.name': 'invalid_chunk';
  'event.timestamp': string;
  error_message?: string; // Optional: validation error details （任意: 検証エラーの詳細）

  constructor(error_message?: string) {
    this['event.name'] = 'invalid_chunk';
    this['event.timestamp'] = new Date().toISOString();
    this.error_message = error_message;
  }
}

// 【補足】ストリーム内容が不正（空ストリーム等）だったために LLM 呼び出しを再試行したときのイベント。
// HTTP エラーによる再試行は下の ApiRetryEvent 側で記録される。
export class ContentRetryEvent implements BaseTelemetryEvent {
  'event.name': 'content_retry';
  'event.timestamp': string;
  attempt_number: number;
  error_type: string; // e.g., 'EmptyStreamError' （例: 'EmptyStreamError' など）
  retry_delay_ms: number;
  model: string;

  constructor(
    attempt_number: number,
    error_type: string,
    retry_delay_ms: number,
    model: string,
  ) {
    this['event.name'] = 'content_retry';
    this['event.timestamp'] = new Date().toISOString();
    this.attempt_number = attempt_number;
    this.error_type = error_type;
    this.retry_delay_ms = retry_delay_ms;
    this.model = model;
  }
}

// 【補足】モデル出力に混入した <think>/<thinking> のようなプロトコル用タグを除去（サニタイズ）したときのイベント。
export class ProtocolTagSanitizedEvent implements BaseTelemetryEvent {
  'event.name': 'protocol_tag_sanitized';
  'event.timestamp': string;
  model: string;
  prompt_id?: string;
  response_id?: string;
  tag_name: 'think' | 'thinking';
  tool_call_count: number;

  constructor(opts: {
    model: string;
    promptId?: string;
    responseId?: string;
    tagName: 'think' | 'thinking';
    toolCallCount: number;
  }) {
    this['event.name'] = 'protocol_tag_sanitized';
    this['event.timestamp'] = new Date().toISOString();
    this.model = opts.model;
    this.prompt_id = opts.promptId;
    this.response_id = opts.responseId;
    this.tag_name = opts.tagName;
    this.tool_call_count = opts.toolCallCount;
  }
}

/**
 * Phase 4b — HTTP-status retry telemetry. Emitted by `retryWithBackoff` (via
 * the `onRetry` callback opt-in) for HTTP 429 / 5xx retries at LLM call sites.
 *
 * Distinct from {@link ContentRetryEvent}, which is emitted by `llmChat`'s
 * for-loop for `InvalidStreamError` retries that use
 * `INVALID_STREAM_RETRY_CONFIG`, not `retryWithBackoff`. A single user prompt
 * may fire BOTH event types; sum across event types to count total retries per
 * prompt_id.
 *
 * 日本語
 * フェーズ 4b — HTTP ステータスによる再試行のテレメトリ。LLM 呼び出し箇所での HTTP 429 / 5xx の再試行時に、
 * `retryWithBackoff` から（オプトインの `onRetry` コールバック経由で）発行される。
 *
 * {@link ContentRetryEvent} とは別物。あちらは `llmChat` の for ループが `InvalidStreamError` の再試行
 * （`retryWithBackoff` ではなく `INVALID_STREAM_RETRY_CONFIG` を使う）で発行する。1 つのユーザープロンプトで
 * 両方のイベントが発生しうるので、prompt_id ごとの総再試行回数は両イベント種別を合算して数えること。
 */
export class ApiRetryEvent implements BaseTelemetryEvent {
  'event.name': 'api_retry';
  'event.timestamp': string; // ISO 8601 （ISO 8601 形式の時刻文字列）
  model: string;
  prompt_id?: string;
  attempt_number: number; // 1-based monotonic counter (matches ALS retryContext.attempt) （1 始まりの単調増加カウンタ。AsyncLocalStorage の retryContext.attempt と一致）
  error_type?: string;
  error_message: string;
  status_code?: number | string;
  retry_delay_ms: number;
  /**
   * Reports the backoff delay following this failed attempt (NOT the attempt's
   * own duration — that lives on the corresponding `qwen-code.llm_request`
   * span's `duration_ms` attribute). Set equal to `retry_delay_ms` so the
   * LogToSpanProcessor bridge span visualises the sleep window between the
   * failed and next attempt in the trace timeline.
   *
   * 日本語
   * この失敗した試行の後のバックオフ待ち時間を報告する（試行自体の所要時間ではない。それは対応する
   * `qwen-code.llm_request` スパンの `duration_ms` 属性にある）。`retry_delay_ms` と同じ値にすることで、
   * LogToSpanProcessor のブリッジスパンが、失敗した試行と次の試行の間の待機区間をトレースのタイムライン上に
   * 可視化できる。
   */
  duration_ms: number;
  /**
   * Name of the subagent that issued the retrying request, or undefined when
   * the request originates from the main conversation. Read from
   * `subagentNameContext.getStore()` at the caller site (subagentNameContext
   * is still active inside `retry.ts`'s catch block where `onRetry` fires).
   *
   * 日本語
   * 再試行しているリクエストを発行したサブエージェントの名前。メインの会話からのリクエストなら undefined。
   * 呼び出し側で `subagentNameContext.getStore()` から読む（`onRetry` が発火する `retry.ts` の catch ブロック内でも
   * subagentNameContext はまだ有効なため）。
   */
  subagent_name?: string;

  constructor(opts: {
    model: string;
    promptId?: string;
    attemptNumber: number;
    error: unknown;
    statusCode?: number | string;
    retryDelayMs: number;
    subagentName?: string;
  }) {
    this['event.name'] = 'api_retry';
    this['event.timestamp'] = new Date().toISOString();
    this.model = opts.model;
    this.prompt_id = opts.promptId;
    this.attempt_number = opts.attemptNumber;
    // 【補足】error は unknown 型なので、Error インスタンスかどうかで message / クラス名の取り方を分ける。
    this.error_message =
      opts.error instanceof Error
        ? opts.error.message
        : String(opts.error ?? 'unknown error');
    this.error_type =
      opts.error instanceof Error ? opts.error.constructor.name : undefined;
    this.status_code = opts.statusCode;
    this.retry_delay_ms = opts.retryDelayMs;
    this.duration_ms = opts.retryDelayMs;
    this.subagent_name = opts.subagentName;
  }
}

// 【補足】内容不正による再試行をすべて使い切って最終的に失敗したときのイベント。
export class ContentRetryFailureEvent implements BaseTelemetryEvent {
  'event.name': 'content_retry_failure';
  'event.timestamp': string;
  total_attempts: number;
  final_error_type: string;
  total_duration_ms?: number; // Optional: total time spent retrying （任意: 再試行に費やした合計時間）
  model: string;

  constructor(
    total_attempts: number,
    final_error_type: string,
    model: string,
    total_duration_ms?: number,
  ) {
    this['event.name'] = 'content_retry_failure';
    this['event.timestamp'] = new Date().toISOString();
    this.total_attempts = total_attempts;
    this.final_error_type = final_error_type;
    this.total_duration_ms = total_duration_ms;
    this.model = model;
  }
}

// 【補足】以下 Extension* は拡張機能（extension）のインストール/アンインストール/更新/有効化/無効化イベント。
export class ExtensionInstallEvent implements BaseTelemetryEvent {
  'event.name': 'extension_install';
  'event.timestamp': string;
  extension_name: string;
  extension_version: string;
  extension_source: string;
  status: 'success' | 'error';

  constructor(
    extension_name: string,
    extension_version: string,
    extension_source: string,
    status: 'success' | 'error',
  ) {
    this['event.name'] = 'extension_install';
    this['event.timestamp'] = new Date().toISOString();
    this.extension_name = extension_name;
    this.extension_version = extension_version;
    this.extension_source = extension_source;
    this.status = status;
  }
}

// 【補足】ツール出力が閾値を超えて切り詰められたときのイベント。
// フィールド初期化子（readonly eventName = ...）はコンストラクタ本体より先に評価される。
export class ToolOutputTruncatedEvent implements BaseTelemetryEvent {
  readonly eventName = 'tool_output_truncated';
  readonly 'event.timestamp' = new Date().toISOString();
  'event.name': string;
  tool_name: string;
  original_content_length: number;
  truncated_content_length: number;
  threshold: number;
  lines: number;
  prompt_id: string;

  constructor(
    prompt_id: string,
    details: {
      toolName: string;
      originalContentLength: number;
      truncatedContentLength: number;
      threshold: number;
      lines: number;
    },
  ) {
    this['event.name'] = this.eventName;
    this.prompt_id = prompt_id;
    this.tool_name = details.toolName;
    this.original_content_length = details.originalContentLength;
    this.truncated_content_length = details.truncatedContentLength;
    this.threshold = details.threshold;
    this.lines = details.lines;
  }
}

// 【補足】ツール結果のサイズを処理段階（layer）ごとに記録するイベント。layer が 'injection'（モデルへの注入時）
// なら event.name は 'tool_result_injected'、それ以外は 'tool_result_size' になる。
// コンストラクタ引数に readonly を付けると、その引数が同名の読み取り専用フィールドとして自動定義される
// （TypeScript のパラメータプロパティ。Java でフィールド宣言＋代入を書く手間を省く構文）。
export class ToolResultSizeEvent implements BaseTelemetryEvent {
  readonly 'event.timestamp' = new Date().toISOString();
  readonly 'event.name': string;
  constructor(
    readonly function_name: string,
    readonly tool_type: 'native' | 'mcp',
    readonly layer:
      | 'producer'
      | 'persistence'
      | 'per_tool'
      | 'combined'
      | 'batch'
      | 'injection',
    readonly raw_content_length: number | undefined,
    readonly injected_content_length: number,
    readonly raw_estimated_tokens: number | undefined,
    readonly injected_estimated_tokens: number,
    readonly truncated: boolean | undefined,
    readonly applied_budget?: number,
    readonly budget_source?: ToolOutputBudgetSource,
    readonly call_id?: string,
    readonly prompt_id?: string,
  ) {
    this['event.name'] =
      layer === 'injection' ? 'tool_result_injected' : 'tool_result_size';
  }
}

// 【補足】大きなツール結果をファイルへ退避（永続化）したときのイベント。書き込みバイト数と出力先ファイルを持つ。
export class ToolResultPersistedEvent implements BaseTelemetryEvent {
  readonly eventName = 'tool_result_persisted';
  readonly 'event.timestamp' = new Date().toISOString();
  'event.name': string;
  tool_name: string;
  bytes_written: number;
  output_file: string;
  prompt_id: string;

  constructor(
    prompt_id: string,
    details: {
      toolName: string;
      bytesWritten: number;
      outputFile: string;
    },
  ) {
    this['event.name'] = this.eventName;
    this.prompt_id = prompt_id;
    this.tool_name = details.toolName;
    this.bytes_written = details.bytesWritten;
    this.output_file = details.outputFile;
  }
}

export class ExtensionUninstallEvent implements BaseTelemetryEvent {
  'event.name': 'extension_uninstall';
  'event.timestamp': string;
  extension_name: string;
  status: 'success' | 'error';

  constructor(extension_name: string, status: 'success' | 'error') {
    this['event.name'] = 'extension_uninstall';
    this['event.timestamp'] = new Date().toISOString();
    this.extension_name = extension_name;
    this.status = status;
  }
}

export class ExtensionUpdateEvent implements BaseTelemetryEvent {
  'event.name': 'extension_update';
  'event.timestamp': string;
  extension_name: string;
  extension_id: string;
  extension_previous_version: string;
  extension_version: string;
  extension_source: string;
  status: 'success' | 'error';

  constructor(
    extension_name: string,
    extension_id: string,
    extension_version: string,
    extension_previous_version: string,
    extension_source: string,
    status: 'success' | 'error',
  ) {
    this['event.name'] = 'extension_update';
    this['event.timestamp'] = new Date().toISOString();
    this.extension_name = extension_name;
    this.extension_id = extension_id;
    this.extension_version = extension_version;
    this.extension_previous_version = extension_previous_version;
    this.extension_source = extension_source;
    this.status = status;
  }
}

export class ExtensionEnableEvent implements BaseTelemetryEvent {
  'event.name': 'extension_enable';
  'event.timestamp': string;
  extension_name: string;
  setting_scope: string;

  constructor(extension_name: string, settingScope: string) {
    this['event.name'] = 'extension_enable';
    this['event.timestamp'] = new Date().toISOString();
    this.extension_name = extension_name;
    this.setting_scope = settingScope;
  }
}

// 【補足】/model コマンドでモデルを切り替えたときのイベント。
export class ModelSlashCommandEvent implements BaseTelemetryEvent {
  'event.name': 'model_slash_command';
  'event.timestamp': string;
  model_name: string;

  constructor(model_name: string) {
    this['event.name'] = 'model_slash_command';
    this['event.timestamp'] = new Date().toISOString();
    this.model_name = model_name;
  }
}

// 【補足】サブエージェントの実行開始/完了/失敗/キャンセルのイベント。終了理由・結果・実行要約を任意で持つ。
export class SubagentExecutionEvent implements BaseTelemetryEvent {
  'event.name': 'subagent_execution';
  'event.timestamp': string;
  subagent_name: string;
  status: 'started' | 'completed' | 'failed' | 'cancelled';
  terminate_reason?: string;
  result?: string;
  execution_summary?: string;
  loop_type?: string;

  constructor(
    subagent_name: string,
    status: 'started' | 'completed' | 'failed' | 'cancelled',
    options?: {
      terminate_reason?: string;
      result?: string;
      execution_summary?: string;
      loop_type?: string;
    },
  ) {
    this['event.name'] = 'subagent_execution';
    this['event.timestamp'] = new Date().toISOString();
    this.subagent_name = subagent_name;
    this.status = status;
    this.terminate_reason = options?.terminate_reason;
    this.result = options?.result;
    this.execution_summary = options?.execution_summary;
    this.loop_type = options?.loop_type;
  }
}

/**
 * The Goal state causes a {@link GoalStateEvent} reports: the user's controls
 * and the stops a user acts on. Per-turn `turn_finished` and `checkpoint`, the
 * one-off `migrated`, and `verifier_accept` (always followed by the `complete`
 * or `blocked` it accepted) are left out.
 *
 * 日本語
 * {@link GoalStateEvent} が報告する Goal 状態変化の原因一覧: ユーザーによる操作と、ユーザーが対処する停止。
 * ターンごとの `turn_finished` と `checkpoint`、一度きりの `migrated`、そして `verifier_accept`
 * （必ずそれが受理した `complete` か `blocked` が続く）は除外している。
 * 【補足】`as const` で要素を文字列リテラル型の readonly タプルに固定し、`satisfies` で
 * 「すべて GoalStateCause に含まれる値か」をコンパイル時に検査する（型は広げずに検査だけ行う）。
 */
export const GOAL_STATE_EVENT_CAUSES = [
  'create',
  'replace',
  'edit',
  'pause',
  'resume',
  'clear',
  'complete',
  'blocked',
  'usage_limited',
  'verifier_reject',
] as const satisfies readonly GoalStateCause[];

// 【補足】配列の要素型を取り出してユニオン型にする定番パターン（'create' | 'replace' | ...）。
export type GoalStateEventCause = (typeof GOAL_STATE_EVENT_CAUSES)[number];

/**
 * A committed Goal state transition.
 *
 * Numbers and enums only. The objective, the stop reason and the checkpoint
 * failure are free text a user or a model wrote, and `telemetry.logPrompts`
 * defaults to on, so none of them is carried under any setting; the objective
 * contributes its length.
 *
 * 日本語
 * 確定した Goal の状態遷移。
 *
 * 数値と列挙値のみを載せる。目標（objective）、停止理由、チェックポイントの失敗内容はユーザーまたはモデルが
 * 書いた自由文であり、`telemetry.logPrompts` は既定でオンなので、どの設定でもこれらは一切運ばない。
 * 目標についてはその長さだけを載せる。
 */
export interface GoalStateEvent extends BaseTelemetryEvent {
  'event.name': 'goal_state';
  cause: GoalStateEventCause;
  goal_id: string;
  revision: number;
  /** Absent on `clear`, which leaves no Goal to describe. （`clear` では Goal が残らないため存在しない） */
  status?: GoalStatus;
  limit_kind?: GoalLimitKind;
  turn_count?: number;
  tokens_used?: number;
  no_progress_turns?: number;
  token_budget?: number;
  turn_budget?: number;
  active_time_ms?: number;
  active_time_budget_ms?: number;
  /** Code points in the objective. （目標文字列のコードポイント数） */
  objective_length?: number;
}

export function makeGoalStateEvent(
  fields: Omit<GoalStateEvent, CommonFields>,
): GoalStateEvent {
  // Absent stays absent: a key holding `undefined` would still reach the log
  // record's attributes and the analytics sink as an empty field.
  // 無いものは無いままにする: `undefined` を値に持つキーでも、ログレコードの属性や分析送信先には
  // 空フィールドとして届いてしまうため、ここで取り除く。
  const present = Object.fromEntries(
    Object.entries(fields).filter(([, value]) => value !== undefined),
  ) as Omit<GoalStateEvent, CommonFields>;
  return {
    ...present,
    'event.name': 'goal_state',
    'event.timestamp': new Date().toISOString(),
  };
}

// 【補足】認証（ログイン/認証方式の選択）の結果イベント。action_type は自動・手動・coding-plan のどれか。
export class AuthEvent implements BaseTelemetryEvent {
  'event.name': 'auth';
  'event.timestamp': string;
  auth_type: AuthType;
  action_type: 'auto' | 'manual' | 'coding-plan';
  status: 'success' | 'error' | 'cancelled';
  error_message?: string;

  constructor(
    auth_type: AuthType,
    action_type: 'auto' | 'manual' | 'coding-plan',
    status: 'success' | 'error' | 'cancelled',
    error_message?: string,
  ) {
    this['event.name'] = 'auth';
    this['event.timestamp'] = new Date().toISOString();
    this.auth_type = auth_type;
    this.action_type = action_type;
    this.status = status;
    this.error_message = error_message;
  }
}

/** Hook type for telemetry （テレメトリ用のフック種別） */
export type HookTelemetryType = 'command' | 'http' | 'function' | 'prompt';

/**
 * Hook call telemetry event
 *
 * 日本語
 * フック呼び出しのテレメトリイベント。
 * 【補足】ユーザー定義フック（シェルコマンド/HTTP/関数/プロンプト）1 回分の入力・出力・終了コード・
 * 標準出力/標準エラー・所要時間を持つ。loggers.ts の logHookCall() で出力される。
 */
export class HookCallEvent implements BaseTelemetryEvent {
  'event.name': string;
  'event.timestamp': string;
  hook_event_name: string;
  hook_type: HookTelemetryType;
  hook_name: string;
  hook_input: Record<string, unknown>;
  hook_output?: Record<string, unknown>;
  exit_code?: number;
  stdout?: string;
  stderr?: string;
  duration_ms: number;
  success: boolean;
  error?: string;

  constructor(
    hookEventName: string,
    hookType: HookTelemetryType,
    hookName: string,
    hookInput: Record<string, unknown>,
    durationMs: number,
    success: boolean,
    hookOutput?: Record<string, unknown>,
    exitCode?: number,
    stdout?: string,
    stderr?: string,
    error?: string,
  ) {
    this['event.name'] = 'hook_call';
    this['event.timestamp'] = new Date().toISOString();
    this.hook_event_name = hookEventName;
    this.hook_type = hookType;
    this.hook_name = hookName;
    this.hook_input = hookInput;
    this.hook_output = hookOutput;
    this.exit_code = exitCode;
    this.stdout = stdout;
    this.stderr = stderr;
    this.duration_ms = durationMs;
    this.success = success;
    this.error = error;
  }
}

// 【補足】スキル（SKILL.md で定義される再利用可能な手順）を起動したときのイベント。
export class SkillLaunchEvent implements BaseTelemetryEvent {
  'event.name': 'skill_launch';
  'event.timestamp': string;
  skill_name: string;
  success: boolean;
  prompt_id: string;

  constructor(skill_name: string, success: boolean, prompt_id: string = '') {
    this['event.name'] = 'skill_launch';
    this['event.timestamp'] = new Date().toISOString();
    this.skill_name = skill_name;
    this.success = success;
    this.prompt_id = prompt_id;
  }
}

// 【補足】ユーザーが応答に付けた評価（数値 enum）。
export enum UserFeedbackRating {
  BAD = 1,
  FINE = 2,
  GOOD = 3,
}

export class UserFeedbackEvent implements BaseTelemetryEvent {
  'event.name': 'user_feedback';
  'event.timestamp': string;
  session_id: string;
  rating: UserFeedbackRating;
  model: string;
  approval_mode: string;
  prompt_id?: string;

  constructor(
    session_id: string,
    rating: UserFeedbackRating,
    model: string,
    approval_mode: string,
    prompt_id?: string,
  ) {
    this['event.name'] = 'user_feedback';
    this['event.timestamp'] = new Date().toISOString();
    this.session_id = session_id;
    this.rating = rating;
    this.model = model;
    this.approval_mode = approval_mode;
    this.prompt_id = prompt_id;
  }
}

// 【補足】主要なテレメトリイベントのユニオン型。ここに列挙されていないイベント（Memory* や Workflow* など）もある。
export type TelemetryEvent =
  | StartSessionEvent
  | EndSessionEvent
  | UserPromptEvent
  | ToolCallEvent
  | ApiRequestEvent
  | ApiErrorEvent
  | ApiCancelEvent
  | ApiResponseEvent
  | FlashFallbackEvent
  | RipgrepRuntimeRecoveryEvent
  | LoopDetectedEvent
  | NextSpeakerCheckEvent
  | KittySequenceOverflowEvent
  | MalformedJsonResponseEvent
  | IdeConnectionEvent
  | ConversationFinishedEvent
  | SlashCommandEvent
  | FileOperationEvent
  | InvalidChunkEvent
  | ContentRetryEvent
  | ProtocolTagSanitizedEvent
  | ContentRetryFailureEvent
  | ApiRetryEvent
  | SubagentExecutionEvent
  | GoalStateEvent
  | ExtensionEnableEvent
  | ExtensionInstallEvent
  | ExtensionUninstallEvent
  | ToolOutputTruncatedEvent
  | ToolResultSizeEvent
  | ToolResultPersistedEvent
  | ModelSlashCommandEvent
  | AuthEvent
  | HookCallEvent
  | SkillLaunchEvent
  | UserFeedbackEvent
  | ArenaSessionStartedEvent
  | ArenaAgentCompletedEvent
  | ArenaSessionEndedEvent;

// ─── Arena Telemetry Events ────────────────────────────────────
// ─── Arena（複数モデルに同じタスクを並行実行させて比較する機能）のテレメトリイベント ───

export interface ArenaSessionStartedEvent extends BaseTelemetryEvent {
  'event.name': 'arena_session_started';
  arena_session_id: string;
  model_ids: string[];
  task_length: number;
}

export function makeArenaSessionStartedEvent({
  arena_session_id,
  model_ids,
  task_length,
}: Omit<ArenaSessionStartedEvent, CommonFields>): ArenaSessionStartedEvent {
  return {
    'event.name': 'arena_session_started',
    'event.timestamp': new Date().toISOString(),
    arena_session_id,
    model_ids,
    task_length,
  };
}

export type ArenaAgentCompletedStatus = 'completed' | 'failed' | 'cancelled';

export interface ArenaAgentCompletedEvent extends BaseTelemetryEvent {
  'event.name': 'arena_agent_completed';
  arena_session_id: string;
  agent_session_id: string;
  agent_model_id: string;
  status: ArenaAgentCompletedStatus;
  duration_ms: number;
  rounds: number;
  total_tokens: number;
  input_tokens: number;
  output_tokens: number;
  tool_calls: number;
  successful_tool_calls: number;
  failed_tool_calls: number;
}

export function makeArenaAgentCompletedEvent({
  arena_session_id,
  agent_session_id,
  agent_model_id,
  status,
  duration_ms,
  rounds,
  total_tokens,
  input_tokens,
  output_tokens,
  tool_calls,
  successful_tool_calls,
  failed_tool_calls,
}: Omit<ArenaAgentCompletedEvent, CommonFields>): ArenaAgentCompletedEvent {
  return {
    'event.name': 'arena_agent_completed',
    'event.timestamp': new Date().toISOString(),
    arena_session_id,
    agent_session_id,
    agent_model_id,
    status,
    duration_ms,
    rounds,
    total_tokens,
    input_tokens,
    output_tokens,
    tool_calls,
    successful_tool_calls,
    failed_tool_calls,
  };
}

export type ArenaSessionEndedStatus =
  | 'selected'
  | 'discarded'
  | 'failed'
  | 'cancelled';

export interface ArenaSessionEndedEvent extends BaseTelemetryEvent {
  'event.name': 'arena_session_ended';
  arena_session_id: string;
  status: ArenaSessionEndedStatus;
  duration_ms: number;
  display_backend?: string;
  agent_count: number;
  completed_agents: number;
  failed_agents: number;
  cancelled_agents: number;
  winner_model_id?: string;
}

export function makeArenaSessionEndedEvent({
  arena_session_id,
  status,
  duration_ms,
  display_backend,
  agent_count,
  completed_agents,
  failed_agents,
  cancelled_agents,
  winner_model_id,
}: Omit<ArenaSessionEndedEvent, CommonFields>): ArenaSessionEndedEvent {
  return {
    'event.name': 'arena_session_ended',
    'event.timestamp': new Date().toISOString(),
    arena_session_id,
    status,
    duration_ms,
    display_backend,
    agent_count,
    completed_agents,
    failed_agents,
    cancelled_agents,
    winner_model_id,
  };
}

export class ExtensionDisableEvent implements BaseTelemetryEvent {
  'event.name': 'extension_disable';
  'event.timestamp': string;
  extension_name: string;
  setting_scope: string;

  constructor(extension_name: string, settingScope: string) {
    this['event.name'] = 'extension_disable';
    this['event.timestamp'] = new Date().toISOString();
    this.extension_name = extension_name;
    this.setting_scope = settingScope;
  }
}

// 【補足】入力欄に出す次のプロンプト候補（サジェスト）が採用/無視/抑止されたことを表すイベント。
// 採用方法（Tab/Enter/→）や採用・無視までの時間、提示文との類似度などを持つ。
export class PromptSuggestionEvent implements BaseTelemetryEvent {
  'event.name': 'qwen-code.prompt_suggestion';
  'event.timestamp': string;
  outcome: 'accepted' | 'ignored' | 'suppressed';
  prompt_id?: string;
  accept_method?: 'tab' | 'enter' | 'right';
  accept_source?: 'live' | 'fallback';
  time_to_accept_ms?: number;
  time_to_ignore_ms?: number;
  time_to_first_keystroke_ms?: number;
  suggestion_length?: number;
  similarity?: number;
  was_focused_when_shown?: boolean;
  reason?: string;

  constructor(params: {
    outcome: 'accepted' | 'ignored' | 'suppressed';
    prompt_id?: string;
    accept_method?: 'tab' | 'enter' | 'right';
    accept_source?: 'live' | 'fallback';
    time_to_accept_ms?: number;
    time_to_ignore_ms?: number;
    time_to_first_keystroke_ms?: number;
    suggestion_length?: number;
    similarity?: number;
    was_focused_when_shown?: boolean;
    reason?: string;
  }) {
    this['event.name'] = 'qwen-code.prompt_suggestion';
    this['event.timestamp'] = new Date().toISOString();
    this.outcome = params.outcome;
    this.prompt_id = params.prompt_id ?? 'user_intent';
    this.accept_method = params.accept_method;
    this.accept_source = params.accept_source;
    this.time_to_accept_ms = params.time_to_accept_ms;
    this.time_to_ignore_ms = params.time_to_ignore_ms;
    this.time_to_first_keystroke_ms = params.time_to_first_keystroke_ms;
    this.suggestion_length = params.suggestion_length;
    this.similarity = params.similarity;
    this.was_focused_when_shown = params.was_focused_when_shown;
    this.reason = params.reason;
  }
}

// 【補足】投機実行（speculation: ユーザーの次の入力を先読みして事前に処理を進める機能）の結果イベント。
export class SpeculationEvent implements BaseTelemetryEvent {
  'event.name': 'qwen-code.speculation';
  'event.timestamp': string;
  outcome: 'accepted' | 'aborted' | 'failed';
  turns_used: number;
  files_written: number;
  tool_use_count: number;
  duration_ms: number;
  boundary_type?: string;
  had_pipelined_suggestion: boolean;

  constructor(params: {
    outcome: 'accepted' | 'aborted' | 'failed';
    turns_used: number;
    files_written: number;
    tool_use_count: number;
    duration_ms: number;
    boundary_type?: string;
    had_pipelined_suggestion: boolean;
  }) {
    this['event.name'] = 'qwen-code.speculation';
    this['event.timestamp'] = new Date().toISOString();
    this.outcome = params.outcome;
    this.turns_used = params.turns_used;
    this.files_written = params.files_written;
    this.tool_use_count = params.tool_use_count;
    this.duration_ms = params.duration_ms;
    this.boundary_type = params.boundary_type;
    this.had_pipelined_suggestion = params.had_pipelined_suggestion;
  }
}

/** #4721 P-telemetry: the `workflow` keyword steered a turn toward the tool. （#4721 P-telemetry: `workflow` キーワードによりターンがワークフローツールへ誘導された） */
export class WorkflowKeywordEvent implements BaseTelemetryEvent {
  'event.name': 'qwen-code.workflow_keyword';
  'event.timestamp': string;

  constructor() {
    this['event.name'] = 'qwen-code.workflow_keyword';
    this['event.timestamp'] = new Date().toISOString();
  }
}

/** #4721 P-telemetry: a workflow run reached a terminal state. （#4721 P-telemetry: ワークフロー実行が終端状態に達した） */
export class WorkflowRunEvent implements BaseTelemetryEvent {
  'event.name': 'qwen-code.workflow_run';
  'event.timestamp': string;
  status: string;
  agents_dispatched: number;
  /** All settled dispatches; failed and cached are contained in this count. （確定したすべてのディスパッチ数。失敗分とキャッシュ分もこの数に含まれる） */
  agents_completed: number;
  /** Settled dispatch traces whose terminal status is failed. （終端ステータスが失敗の確定済みディスパッチ数） */
  agents_failed: number;
  /** Settled dispatches served from a prior run's journal. （以前の実行のジャーナルから結果を流用した確定済みディスパッチ数） */
  agents_cached: number;
  /** Dispatched calls re-run from a prior failed or interrupted attempt. （以前に失敗または中断した試行から再実行された呼び出し数） */
  agents_respawned: number;
  phase_count: number;
  tokens_spent: number;
  duration_ms: number;

  constructor(params: {
    status: string;
    agents_dispatched: number;
    agents_completed: number;
    agents_failed?: number;
    agents_cached?: number;
    agents_respawned?: number;
    phase_count: number;
    tokens_spent: number;
    duration_ms: number;
  }) {
    this['event.name'] = 'qwen-code.workflow_run';
    this['event.timestamp'] = new Date().toISOString();
    this.status = params.status;
    this.agents_dispatched = params.agents_dispatched;
    this.agents_completed = params.agents_completed;
    this.agents_failed = params.agents_failed ?? 0;
    this.agents_cached = params.agents_cached ?? 0;
    this.agents_respawned = params.agents_respawned ?? 0;
    this.phase_count = params.phase_count;
    this.tokens_spent = params.tokens_spent;
    this.duration_ms = params.duration_ms;
  }
}

/** A running workflow crossed its large-run threshold (at most once per run). （実行中のワークフローが大規模実行の閾値を超えた。1 実行につき最大 1 回） */
export class WorkflowSizeWarningEvent implements BaseTelemetryEvent {
  'event.name': 'qwen-code.workflow_size_warning';
  'event.timestamp': string;
  /** The threshold crossed first. （最初に超えた閾値の軸） */
  axis: 'agents' | 'tokens';
  /** Dispatches issued by the run, excluding journal replays. （ジャーナルからの再生を除く、この実行が発行したディスパッチ数） */
  scheduled_agents: number;
  total_tokens: number;
  projected_tokens: number;
  agent_cap: number;
  token_cap: number;
  /** Whether the agent threshold came from the size guideline setting. （エージェント数の閾値がサイズガイドライン設定に由来するかどうか） */
  cap_from_guideline: boolean;

  constructor(warning: {
    axis: 'agents' | 'tokens';
    scheduledAgents: number;
    totalTokens: number;
    projectedTokens: number;
    agentCap: number;
    tokenCap: number;
    capFromGuideline: boolean;
  }) {
    this['event.name'] = 'qwen-code.workflow_size_warning';
    this['event.timestamp'] = new Date().toISOString();
    this.axis = warning.axis;
    this.scheduled_agents = warning.scheduledAgents;
    this.total_tokens = warning.totalTokens;
    this.projected_tokens = warning.projectedTokens;
    this.agent_cap = warning.agentCap;
    this.token_cap = warning.tokenCap;
    this.cap_from_guideline = warning.capFromGuideline;
  }
}

// ---------------------------------------------------------------------------
// Managed Auto-Memory Events
// ---------------------------------------------------------------------------
// 管理された自動メモリ（Auto-Memory）関連のイベント
// 【補足】会話からの記憶抽出（extract）、記憶の整理統合（dream）、想起（recall）、検索、移行などを計測する。

export class MemoryExtractEvent implements BaseTelemetryEvent {
  'event.name': 'qwen-code.memory.extract';
  'event.timestamp': string;
  /** 'auto' = triggered by session turn; 'manual' = user-initiated （'auto' = セッションのターンで自動起動、'manual' = ユーザーが起動） */
  trigger: 'auto' | 'manual';
  status: 'completed' | 'skipped' | 'failed';
  skipped_reason?:
    | 'already_running'
    | 'queued'
    | 'memory_tool'
    | 'memory_pressure'
    | 'session_mismatch'
    | 'cadence';
  patches_count: number;
  touched_topics: string;
  duration_ms: number;

  constructor(params: {
    trigger: 'auto' | 'manual';
    status: 'completed' | 'skipped' | 'failed';
    skipped_reason?:
      | 'already_running'
      | 'queued'
      | 'memory_tool'
      | 'memory_pressure'
      | 'session_mismatch'
      | 'cadence';
    patches_count: number;
    touched_topics: string[];
    duration_ms: number;
  }) {
    this['event.name'] = 'qwen-code.memory.extract';
    this['event.timestamp'] = new Date().toISOString();
    this.trigger = params.trigger;
    this.status = params.status;
    this.skipped_reason = params.skipped_reason;
    this.patches_count = params.patches_count;
    this.touched_topics = params.touched_topics.join(',');
    this.duration_ms = params.duration_ms;
  }
}

// 【補足】記憶の整理統合（dream: 重複排除・分割・キーワード補完など）を行った結果のイベント。
export class MemoryDreamEvent implements BaseTelemetryEvent {
  'event.name': 'qwen-code.memory.dream';
  'event.timestamp': string;
  /** 'auto' = scheduler-triggered; 'manual' = user ran /dream （'auto' = スケジューラーが起動、'manual' = ユーザーが /dream を実行） */
  trigger: 'auto' | 'manual';
  scope: 'project' | 'user';
  status: 'updated' | 'noop' | 'failed' | 'cancelled';
  created_entries: number;
  updated_entries: number;
  deleted_entries: number;
  deduped_entries: number;
  split_entries: number;
  keyword_backfilled: number;
  dirty_mutations: number;
  scheduling_reason: string;
  touched_topics_count: number;
  touched_topics: string;
  duration_ms: number;

  constructor(params: {
    trigger: 'auto' | 'manual';
    scope?: 'project' | 'user';
    status: 'updated' | 'noop' | 'failed' | 'cancelled';
    created_entries?: number;
    updated_entries?: number;
    deleted_entries?: number;
    deduped_entries: number;
    split_entries?: number;
    keyword_backfilled?: number;
    dirty_mutations?: number;
    scheduling_reason?: string;
    touched_topics: string[];
    duration_ms: number;
  }) {
    this['event.name'] = 'qwen-code.memory.dream';
    this['event.timestamp'] = new Date().toISOString();
    this.trigger = params.trigger;
    this.scope = params.scope ?? 'project';
    this.status = params.status;
    this.created_entries = params.created_entries ?? 0;
    this.updated_entries = params.updated_entries ?? 0;
    this.deleted_entries = params.deleted_entries ?? 0;
    this.deduped_entries = params.deduped_entries;
    this.split_entries = params.split_entries ?? 0;
    this.keyword_backfilled = params.keyword_backfilled ?? 0;
    this.dirty_mutations = params.dirty_mutations ?? 0;
    this.scheduling_reason = params.scheduling_reason ?? '';
    this.touched_topics_count = params.touched_topics.length;
    this.touched_topics = params.touched_topics.join(',');
    this.duration_ms = params.duration_ms;
  }
}

export type MemoryRecallStrategy = 'none' | 'heuristic' | 'model';

// 【補足】記憶の想起（recall: ユーザー入力に関連する記憶文書を選んでコンテキストへ入れる処理）のイベント。
// 走査・高速選択（fast）・モデルによる選択（selector）の各段階の所要時間を持つ。
export class MemoryRecallEvent implements BaseTelemetryEvent {
  'event.name': 'qwen-code.memory.recall';
  'event.timestamp': string;
  query_length: number;
  docs_scanned: number;
  docs_selected: number;
  strategy: MemoryRecallStrategy;
  duration_ms: number;
  scan_duration_ms: number;
  fast_duration_ms: number;
  selector_duration_ms: number;
  /**
   * True only when the model selector was skipped because the deterministic
   * fast result matched a title/keyword and its body was absent (#13003). Keeps a
   * deliberate skip apart from a selector failure, which also reports
   * `strategy: 'heuristic'`. Undefined when the recall had no skip decision to
   * make — legacy mode, or a structured recall that returned before the
   * selector was reached (empty query, empty corpus, non-positive limit) — so
   * the metric dimension stays off a series the experiment cannot move, and
   * `false` keeps meaning "the selector ran and was not skipped" instead of
   * absorbing trivially fast recalls into the ablation's control arm.
   *
   * 日本語
   * 決定的な高速結果がタイトル/キーワードに一致し、かつその本文が無かったためにモデルによる選択（selector）を
   * スキップした場合にだけ true（#13003）。意図的なスキップを、同じく `strategy: 'heuristic'` を報告する
   * selector の失敗と区別するためのもの。想起にスキップ判断が存在しなかった場合（レガシーモード、または
   * selector に到達する前に戻った構造化想起: 空クエリ・空コーパス・正でない上限）は undefined にする。
   * そうすることで、実験で動かせない系列にこのメトリクス次元が付かず、`false` は「selector が実行され
   * スキップされなかった」という意味を保ち、自明に速い想起がアブレーション（ablation）の対照群に
   * 紛れ込まない。
   */
  selector_skipped: boolean | undefined;

  constructor(params: {
    query_length: number;
    docs_scanned: number;
    docs_selected: number;
    strategy: MemoryRecallStrategy;
    duration_ms: number;
    scan_duration_ms?: number;
    fast_duration_ms?: number;
    selector_duration_ms?: number;
    selector_skipped?: boolean;
  }) {
    this['event.name'] = 'qwen-code.memory.recall';
    this['event.timestamp'] = new Date().toISOString();
    this.query_length = params.query_length;
    this.docs_scanned = params.docs_scanned;
    this.docs_selected = params.docs_selected;
    this.strategy = params.strategy;
    this.duration_ms = params.duration_ms;
    this.scan_duration_ms = params.scan_duration_ms ?? 0;
    this.fast_duration_ms = params.fast_duration_ms ?? 0;
    this.selector_duration_ms = params.selector_duration_ms ?? 0;
    this.selector_skipped = params.selector_skipped;
  }
}

/**
 * Result stage, independent of `strategy` and `delivery_point`. `fast` is a
 * deterministic result, including a skipped selector; `refined` is a
 * selector-stage result or its fallback. Either can be delivered on the
 * initial turn or a later tool result. `strategy` describes document
 * selection; a router-only fast result can be `none`.
 *
 * 日本語
 * 結果の段階。`strategy` や `delivery_point` とは独立。`fast` は決定的な結果（selector をスキップした場合を含む）、
 * `refined` は selector 段階の結果またはそのフォールバック。どちらも最初のターンでも後のツール結果でも
 * 配信されうる。`strategy` は文書選択の方法を表し、ルーターのみの fast 結果は `none` になりうる。
 */
export type MemoryRecallDeliveryPhase = 'fast' | 'refined';
export type MemoryRecallDeliveryPoint = 'initial' | 'tool_result' | 'discarded';
export type MemoryRecallDiscardReason =
  | 'no_safe_delivery_point'
  | 'new_query'
  | 'reset'
  | 'abort'
  | 'shutdown'
  | 'no_relevant_results'
  /** Every selected document was already delivered. （選ばれた文書がすべて配信済みだった） */
  | 'already_delivered';

// 【補足】想起結果がどの時点で（初回ターン/ツール結果/破棄）モデルへ届けられたかを表すイベント。
export class MemoryRecallDeliveryEvent implements BaseTelemetryEvent {
  'event.name': 'qwen-code.memory.recall.delivery';
  'event.timestamp': string;
  phase: MemoryRecallDeliveryPhase;
  delivery_point: MemoryRecallDeliveryPoint;
  discard_reason?: MemoryRecallDiscardReason;
  strategy: 'none' | 'heuristic' | 'model';
  docs_selected: number;
  latency_ms: number;
  router_delivered: boolean;

  constructor(params: {
    phase: MemoryRecallDeliveryPhase;
    delivery_point: MemoryRecallDeliveryPoint;
    discard_reason?: MemoryRecallDiscardReason;
    strategy: 'none' | 'heuristic' | 'model';
    docs_selected: number;
    latency_ms: number;
    router_delivered?: boolean;
  }) {
    this['event.name'] = 'qwen-code.memory.recall.delivery';
    this['event.timestamp'] = new Date().toISOString();
    this.phase = params.phase;
    this.delivery_point = params.delivery_point;
    this.discard_reason = params.discard_reason;
    this.strategy = params.strategy;
    this.docs_selected = params.docs_selected;
    this.latency_ms = params.latency_ms;
    this.router_delivered = params.router_delivered ?? false;
  }
}

export class MemorySearchEvent implements BaseTelemetryEvent {
  'event.name': 'qwen-code.memory.search';
  'event.timestamp': string;
  mode: 'fetch' | 'search' | 'explore';
  docs_scanned: number;
  results_returned: number;
  duration_ms: number;

  constructor(params: {
    mode: 'fetch' | 'search' | 'explore';
    docs_scanned: number;
    results_returned: number;
    duration_ms: number;
  }) {
    this['event.name'] = 'qwen-code.memory.search';
    this['event.timestamp'] = new Date().toISOString();
    this.mode = params.mode;
    this.docs_scanned = params.docs_scanned;
    this.results_returned = params.results_returned;
    this.duration_ms = params.duration_ms;
  }
}

// 【補足】旧形式の記憶ファイルを新形式へ移行（migration）したときのイベント。
// コンストラクタ引数型は Omit<自分自身の型, 共通フィールド> で、フィールド定義を二重に書かずに済ませている。
export class MemoryMigrationEvent implements BaseTelemetryEvent {
  'event.name': 'qwen-code.memory.migration';
  'event.timestamp': string;
  scope: 'project' | 'user' | 'team';
  status: 'completed' | 'failed' | 'cancelled';
  files_scanned: number;
  legacy_files: number;
  remaining_legacy_files: number;
  batch_files: number;
  committed: number;
  conflicts: number;
  failed: number;
  agent_duration_ms: number;
  input_tokens: number;
  output_tokens: number;
  total_tokens: number;
  duration_ms: number;
  /** Optional: why a failed run failed (index rebuild error message, 'stalled'). （任意: 失敗した実行の理由。インデックス再構築のエラーメッセージや 'stalled'） */
  failure_reason?: string;

  constructor(
    params: Omit<MemoryMigrationEvent, 'event.name' | 'event.timestamp'>,
  ) {
    this['event.name'] = 'qwen-code.memory.migration';
    this['event.timestamp'] = new Date().toISOString();
    this.scope = params.scope;
    this.status = params.status;
    this.files_scanned = params.files_scanned;
    this.legacy_files = params.legacy_files;
    this.remaining_legacy_files = params.remaining_legacy_files;
    this.batch_files = params.batch_files;
    this.committed = params.committed;
    this.conflicts = params.conflicts;
    this.failed = params.failed;
    this.agent_duration_ms = params.agent_duration_ms;
    this.input_tokens = params.input_tokens;
    this.output_tokens = params.output_tokens;
    this.total_tokens = params.total_tokens;
    this.duration_ms = params.duration_ms;
    this.failure_reason = params.failure_reason;
  }
}

// 【補足】想起モードを legacy と structured の間で切り替えたときの遷移状態イベント。
export class MemoryRecallModeTransitionEvent implements BaseTelemetryEvent {
  'event.name': 'qwen-code.memory.recall_mode_transition';
  'event.timestamp': string;
  from_mode: 'legacy' | 'structured';
  to_mode: 'legacy' | 'structured';
  status: 'ready' | 'committed' | 'stale' | 'rollback' | 'recall_exit_timeout';
  duration_ms: number;

  constructor(
    params: Omit<
      MemoryRecallModeTransitionEvent,
      'event.name' | 'event.timestamp'
    >,
  ) {
    this['event.name'] = 'qwen-code.memory.recall_mode_transition';
    this['event.timestamp'] = new Date().toISOString();
    this.from_mode = params.from_mode;
    this.to_mode = params.to_mode;
    this.status = params.status;
    this.duration_ms = params.duration_ms;
  }
}
