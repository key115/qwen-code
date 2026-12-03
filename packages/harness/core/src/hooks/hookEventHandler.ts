/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// - フックシステムの「イベントバス」。PreToolUse / PostToolUse / Stop / SessionStart など
//   各フックイベントごとに fireXxxEvent() メソッドを持ち、呼び出し側（ツール実行器、
//   エージェントループ、セッション管理など）はこのクラス経由でフックを発火する。
//   多くは hookSystem.ts の HookSystem から委譲されて呼ばれる。
// - 各 fireXxxEvent() の共通の流れ:
//   1. createBaseInput() で全イベント共通の入力（session_id, cwd, transcript_path など）を作り、
//      イベント固有のフィールド（tool_name など）を足してフックへの入力 JSON を組み立てる。
//   2. executeHooks() で、hookPlanner.ts に実行計画を作らせ → hookRunner.ts で実行 →
//      hookAggregator.ts で結果を集約 → 添付（attachment）生成やログ出力を行う。
// - async（バックグラウンド）フックの結果は pendingAsyncContexts に溜め、次のモデルターンの前に
//   drainPendingAsyncContext() で取り出してモデルへの追加文脈にする。
// - asyncRewake フックは、終了コード 2 で終わると通知キューに積まれ、モデルを「再起動」させる。

import { getClientMetadata } from '../config/brand.js';
import type {
  HookRequestAttribution,
  SkillHookContext,
  SubagentHookContext,
} from './types.js';
import {
  getCustomContextFromContext,
  getRequestSetIdFromContext,
  snapshotCustomContext,
} from '../utils/sessionIdContext.js';
import { getCwd } from '../utils/Shell.js';
import type { HookPlanner, HookEventContext } from './hookPlanner.js';
import type { HookRunner } from './hookRunner.js';
import {
  validatePreparedImages,
  type ImagePrepareRequest,
  type ImagePrepareInput,
} from './imagePrepare.js';
import { EXIT_CODE_BLOCK } from './hookRunner.js';
import {
  clearCwdEnvFiles,
  cleanupSessionEnvDir,
} from './sessionEnvironment.js';
import {
  buildPreToolUseDenyResult,
  type HookAggregator,
  type AggregatedHookResult,
} from './hookAggregator.js';
import type { HookRegistry } from './hookRegistry.js';
import { hookResultsToAttachments } from './hookAttachmentHelpers.js';
import {
  HookType,
  HookEventName,
  getHookDisplayText,
  getHookIdentity,
  getHookPluginAttribution,
  isUserVisibleHook,
  type HookConfig,
  type CommandHookConfig,
  type HookInput,
  type PreToolUseInput,
  type PostToolUseInput,
  type PostToolUseFailureInput,
  type SubagentStartInput,
  type NotificationInput,
  type SubagentStopInput,
  type SessionStartInput,
  type SessionEndInput,
  type SetupInput,
  type SetupTrigger,
  type PreCompactInput,
  type PostCompactInput,
  type StopInput,
  type QueryEndInput,
  type QueryEndReason,
  type UserPromptSubmitInput,
  type ConfigChangeInput,
  type ConfigChangeSource,
  type NotificationType,
  type SessionStartSource,
  type SessionEndReason,
  type PreCompactTrigger,
  type HookExecutionResult,
  type McpToolContext,
  type StopFailureInput,
  type TeammateIdleInput,
  type InstructionsLoadedInput,
  type InstructionsLoadReason,
  type CwdChangedInput,
  type FileChangedInput,
  type FileChangeEventType,
  type WorktreeCreateInput,
  type WorktreeRemoveInput,
  type ElicitationInput,
  type ElicitationResultInput,
  type ElicitationAction,
  type TaskCreatedInput,
  type TaskCompletedInput,
  type PermissionRequestInput,
  type PermissionSuggestion,
  type PermissionDeniedInput,
  type StopFailureErrorType,
  type StopFailureOptions,
} from './types.js';
import { runLogger } from '../utils/runLogger.js';
import { coreEvents, CoreEvent } from '../utils/events.js';
import {
  emitHookFinished,
  emitHookStarted,
} from '../utils/diagnosticInterceptors.js';
import type { AgentLoopContext } from '../config/agent-loop-context.js';
import { getAgentContext } from '../utils/agentContext.js';
import { enqueuePendingNotification } from '../services/messageQueueManager.js';
import { escapeXml } from '../constants/xmlTags.js';
import { hookOutputSchema } from './hookOutputSchema.js';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';

// 【補足】asyncRewake 通知の要約（summary）の最大文字数。
const MAX_REWAKE_SUMMARY_LEN = 300;

// 【補足】連続する空白（改行含む）を 1 つの空白にまとめ、前後を trim して最大長で切る。
function collapseAndTruncateRewakeSummary(value: string): string {
  return value.replace(/\s+/g, ' ').trim().slice(0, MAX_REWAKE_SUMMARY_LEN);
}

/** Diagnostic cap for raw hook stdout; the parsed fields carry the verdict. （診断ログ用に生の stdout を切り詰める上限。判定内容自体は解析済みフィールドが持つ） */
const MAX_HOOK_STDOUT_LOG_LEN = 2000;

/**
 * What a hook execution produced, for the hook.finished diagnostic: the
 * structured outcome (decision/permission verdict when the hook spoke one),
 * the parsed output object, and capped raw stdout. Observability only —
 * never consulted for control flow.
 *
 * 日本語
 * hook.finished 診断イベント用に、フック実行が生成したものをまとめる: 構造化された結果
 * （フックが判定を出した場合はその decision / 権限判定）、解析済みの出力オブジェクト、
 * 上限で切り詰めた生の stdout。観測（observability）専用であり、制御フローの判断には一切使わない。
 */
function hookOutputForLog(result: HookExecutionResult): unknown {
  return {
    outcome: result.outcome,
    output: result.output,
    output_format: result.outputFormat,
    ...(result.stdout
      ? {
          stdout:
            result.stdout.length > MAX_HOOK_STDOUT_LOG_LEN
              ? result.stdout.slice(0, MAX_HOOK_STDOUT_LOG_LEN) + '…[truncated]'
              : result.stdout,
        }
      : {}),
  };
}

// 【補足】生成される文字列の例:
//   <task-notification>
//   <summary>Stop hook feedback</summary>
//   </task-notification>
//   <system-reminder>Stop hook blocking error from command "lint": テスト失敗</system-reminder>
// これが通知キュー経由で次のモデル入力に差し込まれ、モデルがフックの指摘に対応できるようになる。
// summary は XML エスケープするが、prefix と message はエスケープしていない点に注意。
/** Compose task-notification payload for asyncRewake exit-code-2. Exported for testing. （asyncRewake フックが終了コード 2 で終わったときのタスク通知ペイロードを組み立てる。テスト用に export している） */
export function composeRewakeNotification(args: {
  hookName: string;
  message: string;
  rewakeMessage?: string;
  rewakeSummary?: string;
}): { value: string; summary: string; prefix: string } {
  const prefix =
    args.rewakeMessage ??
    `Stop hook blocking error from command "${args.hookName}":`;
  const summary = collapseAndTruncateRewakeSummary(
    args.rewakeSummary ?? 'Stop hook feedback',
  );
  const value =
    `<task-notification>\n` +
    `<summary>${escapeXml(summary)}</summary>\n` +
    `</task-notification>\n` +
    `<system-reminder>${prefix} ${args.message}</system-reminder>`;
  return { value, summary, prefix };
}

/**
 * Parse stdout from an asyncRewake hook for a dynamic rewakeSummary.
 * Only the first line that parses as valid hook-output JSON is considered.
 * Lines containing `"async"` are skipped (async declaration).
 *
 * 日本語
 * asyncRewake フックの stdout を解析し、動的な rewakeSummary を取り出す。
 * 正しいフック出力 JSON として解析できた最初の行だけを対象とする。
 * `"async"` を含む行（非同期宣言の行）は読み飛ばす。
 * 【補足】正確には「async キーを持つ JSON オブジェクト」の行を読み飛ばす。'{' で始まらない行や
 * JSON として壊れた行も読み飛ばすが、スキーマ検証に失敗した行が来たらそこで打ち切る。
 */
export function extractDynamicRewakeSummary(
  stdout: string,
): string | undefined {
  for (const line of stdout.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('{')) continue;
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && 'async' in parsed) continue;
      const validation = hookOutputSchema.safeParse(parsed);
      if (!validation.success) break;
      if (
        typeof validation.data.rewakeSummary === 'string' &&
        validation.data.rewakeSummary.trim()
      ) {
        return collapseAndTruncateRewakeSummary(validation.data.rewakeSummary);
      }
      break;
    } catch {
      /* not valid JSON, try next line */
      // （訳）JSON として不正なので次の行を試す
    }
  }
  return undefined;
}

// 【補足】セッション終了時に実行中の asyncRewake フックを待つ最大時間（4 秒）。
export const ASYNC_REWAKE_FLUSH_TIMEOUT_MS = 4_000;

// 【補足】実行中の asyncRewake フックの Promise の集合（モジュールレベル＝プロセス全体で共有）。
// 完了すると executeAsyncHooksInBackground() 内で自分自身を削除する。
const pendingAsyncRewakeHooks = new Set<Promise<void>>();

// 【補足】実行中の asyncRewake フックがすべて終わるか、タイムアウトするまで待つ。
// Promise.race で「全完了（allSettled は失敗も含めて完了を待つ）」と「4 秒タイマー」の早い方を採用する。
// タイマーの .unref() は「このタイマーだけが残っていてもプロセス終了を妨げない」指定。
// 【推測】セッション終了・プロセス終了の直前に呼ばれ、rewake 通知の取りこぼしを減らすためのもの。
export async function flushPendingAsyncRewakeHooks(): Promise<void> {
  if (pendingAsyncRewakeHooks.size === 0) return;
  await Promise.race([
    Promise.allSettled([...pendingAsyncRewakeHooks]),
    new Promise<void>((resolve) =>
      setTimeout(resolve, ASYNC_REWAKE_FLUSH_TIMEOUT_MS).unref(),
    ),
  ]);
}

/**
 * Hook event bus that coordinates hook execution across the system
 *
 * 日本語
 * システム全体でフックの実行を取りまとめるフックイベントバス。
 */
export class HookEventHandler {
  private readonly context: AgentLoopContext;
  private readonly hookPlanner: HookPlanner;
  private readonly hookRunner: HookRunner;
  private readonly hookAggregator: HookAggregator;
  private readonly hookRegistry: HookRegistry | undefined;

  /**
   * Pending async hook results. Each entry contains the additionalContext
   * string collected from a background hook execution. These are drained
   * and injected into the next model turn by calling
   * `drainPendingAsyncContext()`.
   *
   * 日本語
   * 未取り出しの非同期フック結果。各要素はバックグラウンドで実行されたフックから集めた
   * additionalContext 文字列。`drainPendingAsyncContext()` を呼ぶと取り出され、
   * 次のモデルターンに注入される。
   * 【補足】MAX_PENDING_ASYNC_CONTEXTS（100 件）は、取り出されないまま溜まり続けて
   * メモリやコンテキストを圧迫しないための上限。
   */
  private static readonly MAX_PENDING_ASYNC_CONTEXTS = 100;
  private pendingAsyncContexts: string[] = [];

  constructor(
    context: AgentLoopContext,
    hookPlanner: HookPlanner,
    hookRunner: HookRunner,
    hookAggregator: HookAggregator,
    hookRegistry?: HookRegistry,
  ) {
    this.context = context;
    this.hookPlanner = hookPlanner;
    this.hookRunner = hookRunner;
    this.hookAggregator = hookAggregator;
    this.hookRegistry = hookRegistry;
  }

  /**
   * Handlers receive the same input, not the previous handler's transformed images.
   * Normal synchronous result aggregation applies: the last output containing
   * `hookSpecificOutput.images` in aggregation order wins and is validated below.
   *
   * 日本語
   * 各ハンドラーは同じ入力を受け取る（前のハンドラーが変換した画像を受け取るわけではない）。
   * 通常の同期結果の集約が適用され、集約順で最後に `hookSpecificOutput.images` を含む出力が採用され、
   * 下で検証される。
   *
   * 【補足】ImagePrepare イベント: モデルに画像を送る前に、フックで画像を加工（縮小・変換など）できる仕組み。
   * 手順:
   *   1. 使用モデル（カスタムプロバイダーのルート、または通常のモデル）を特定する。
   *   2. await の前後でセッションのモデルが変わっていたら例外（別モデル向けに準備した画像を使わないため）。
   *   3. フックを実行し、失敗時は failureMode が 'throw' なら例外、それ以外は元画像をそのまま返す。
   *   4. 出力の images を validatePreparedImages()（imagePrepare.ts）で検証して返す。
   * signal?.throwIfAborted() は、中断シグナル（AbortSignal）が既に中断されていれば例外を投げる。
   */
  async fireImagePrepareEvent(input: ImagePrepareRequest, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const config = this.context.config;
    const key = input.modelKey ?? config.getModel();
    const route = config.getCustomProviderRegistry().getModelDescriptor(key);
    const identity = config.getModelRequestIdentity();
    const model = route ? undefined : await config.getModelProviderManager().getModel(key);
    signal?.throwIfAborted();
    if ((!input.modelKey && key !== config.getModel()) || identity !== config.getModelRequestIdentity()) {
      throw new Error('Session model changed while preparing input.');
    }
    if (!route && !model) {
      throw new Error('ImagePrepare model is not available');
    }
    const imageModel: ImagePrepareInput['imageModel'] = route
      ? { source: route.providerId, key }
      : { source: model!.source, key: model!.key };
    const hookInput: HookInput & ImagePrepareInput = {
      ...(await this.createBaseInput(HookEventName.ImagePrepare)),
      images: input.images,
      imageModel,
      failureMode: input.failureMode,
    };
    const result = await this.executeHooks(
      HookEventName.ImagePrepare,
      hookInput,
      { agentId: this.getCurrentAgentId() },
      signal,
    );
    signal?.throwIfAborted();
    if (!result.success) {
      if (input.failureMode === 'throw') {
        throw result.errors[0] ?? new Error('ImagePrepare failed');
      }
      runLogger.warn(
        '[ImagePrepare] preparation failed, keeping original images',
      );
      return [...input.images];
    }
    const output = result.finalOutput?.hookSpecificOutput;
    if (!output) return input.images;
    return validatePreparedImages(output['images'], input.images);
  }

  /**
   * Drain all accumulated async hook context strings.
   *
   * Call this before the next model turn to retrieve any context that
   * background hooks produced since the last drain. Returns `undefined`
   * if no async hooks completed.
   *
   * 日本語
   * 蓄積された非同期フックのコンテキスト文字列をすべて取り出して空にする。
   * 次のモデルターンの前に呼び、前回の取り出し以降にバックグラウンドフックが生成した
   * コンテキストを取得する。完了した非同期フックが無ければ `undefined` を返す。
   * 【補足】coordinators.ts の DefaultHookCoordinator.drainPendingAsyncContext() 経由で呼ばれる。
   */
  drainPendingAsyncContext(): string | undefined {
    if (this.pendingAsyncContexts.length === 0) {
      return undefined;
    }
    const merged = this.pendingAsyncContexts.join('\n');
    this.pendingAsyncContexts = [];
    return merged;
  }

  /**
   * Fire a PreToolUse event
   * Called by handleHookExecutionRequest - executes hooks directly
   *
   * 日本語
   * PreToolUse（ツール実行前）イベントを発火する。
   * handleHookExecutionRequest から呼ばれ、フックを直接実行する。
   * 【補足】フックはツールの実行を許可・拒否したり、入力を書き換えたりできる。
   * `...(cond && { key: value })` は「cond が真のときだけそのキーを追加する」イディオム
   * （falsy をスプレッドしても何も追加されない）。skill_context を新しいオブジェクトにコピーしているのは、
   * フックがペイロードを書き換えても呼び出し元のオブジェクトに影響させないため。
   * 照合用コンテキストには toolName と toolInput を渡すので、matcher と `if` 条件の両方が効く。
   */
  async firePreToolUseEvent(
    toolName: string,
    toolInput: Record<string, unknown>,
    toolUseId: string,
    mcpContext?: McpToolContext,
    originalRequestName?: string,
    signal?: AbortSignal,
    model?: string,
    skillContext?: SkillHookContext,
  ): Promise<AggregatedHookResult> {
    const input: PreToolUseInput = {
      ...(await this.createBaseInput(HookEventName.PreToolUse, model)),
      ...(skillContext && {
        skill_context: {
          ...skillContext,
          ...(skillContext.plugin && { plugin: { ...skillContext.plugin } }),
        },
      }),
      tool_use_id: toolUseId,
      tool_name: toolName,
      tool_input: toolInput,
      ...(mcpContext && { mcp_context: mcpContext }),
      ...(originalRequestName && {
        original_request_name: originalRequestName,
      }),
    };

    const context: HookEventContext = {
      toolName,
      toolInput,
      agentId: this.getCurrentAgentId(),
    };
    return this.executeHooks(
      HookEventName.PreToolUse,
      input,
      context,
      signal,
      toolUseId,
    );
  }

  /**
   * Fire a PostToolUse event
   * Called by handleHookExecutionRequest - executes hooks directly
   *
   * 日本語
   * PostToolUse（ツール実行成功後）イベントを発火する。
   * handleHookExecutionRequest から呼ばれ、フックを直接実行する。
   * 【補足】フックはツールの出力を書き換えたり、モデルへの追加文脈を返したりできる。
   */
  async firePostToolUseEvent(
    toolName: string,
    toolInput: Record<string, unknown>,
    toolResponse: unknown,
    toolUseId: string,
    mcpContext?: McpToolContext,
    originalRequestName?: string,
    signal?: AbortSignal,
    model?: string,
    fileWrite?: PostToolUseInput['file_write'],
    skillContext?: SkillHookContext,
    subagentContext?: SubagentHookContext,
    requestAttribution?: HookRequestAttribution,
  ): Promise<AggregatedHookResult> {
    // Runtime hooks can mutate payloads. Give this event its own attribution
    // objects so caller-owned snapshots remain valid for subsequent events.
    // Runtime フック（SDK のコールバック）はペイロードを書き換えられる。このイベント専用の
    // 帰属情報（attribution）オブジェクトを渡すことで、呼び出し元が持つスナップショットが
    // 後続のイベントでも有効なままになるようにする。
    const input: PostToolUseInput = {
      ...(await this.createBaseInput(HookEventName.PostToolUse, model)),
      ...(subagentContext && {
        subagent_context: {
          ...subagentContext,
          ...(subagentContext.plugin && {
            plugin: { ...subagentContext.plugin },
          }),
        },
      }),
      ...(skillContext && {
        skill_context: {
          ...skillContext,
          ...(skillContext.plugin && { plugin: { ...skillContext.plugin } }),
        },
      }),
      tool_use_id: toolUseId,
      tool_name: toolName,
      tool_input: toolInput,
      tool_response: toolResponse,
      ...(mcpContext && {
        mcp_context: {
          ...mcpContext,
          ...(mcpContext.plugin && { plugin: { ...mcpContext.plugin } }),
        },
      }),
      ...(originalRequestName && {
        original_request_name: originalRequestName,
      }),
    };
    // 【補足】file_write は enumerable: false（列挙不可）のプロパティとして付与する。
    // JSON.stringify やスプレッドでは出力されないため、外部コマンドフックに渡す JSON には含まれず、
    // 同一プロセス内でオブジェクトを直接受け取る処理（Runtime フック等）からだけ参照できる【推測】。
    if (fileWrite) {
      Object.defineProperty(input, 'file_write', {
        value: fileWrite,
        enumerable: false,
      });
    }

    const context: HookEventContext = {
      toolName,
      toolInput,
      agentId: this.getCurrentAgentId(),
    };
    return this.executeHooks(
      HookEventName.PostToolUse,
      input,
      context,
      signal,
      toolUseId,
      requestAttribution,
    );
  }

  /**
   * Fire a SubagentStart event
   * Called by handleHookExecutionRequest - executes hooks directly.
   * Carries agent_id and agent_type.
   *
   * 日本語
   * SubagentStart（サブエージェント開始）イベントを発火する。
   * handleHookExecutionRequest から呼ばれ、フックを直接実行する。agent_id と agent_type を運ぶ。
   * 【補足】matcher の照合対象（trigger）はエージェント種別。
   */
  async fireSubagentStartEvent(
    agentId: string,
    agentType: string,
    signal?: AbortSignal,
    model?: string,
  ): Promise<AggregatedHookResult> {
    const input: SubagentStartInput = {
      ...(await this.createBaseInput(HookEventName.SubagentStart, model)),
      agent_id: agentId,
      agent_type: agentType,
    };

    return this.executeHooks(
      HookEventName.SubagentStart,
      input,
      {
        trigger: agentType,
        agentId: this.getCurrentAgentId(),
      },
      signal,
    );
  }

  /**
   * Fire a Notification event
   *
   * 日本語
   * Notification（通知）イベントを発火する。matcher の照合対象は通知の種類（type）。
   */
  async fireNotificationEvent(
    type: NotificationType,
    message: string,
    details: Record<string, unknown>,
    title?: string,
    signal?: AbortSignal,
  ): Promise<AggregatedHookResult> {
    const input: NotificationInput = {
      ...(await this.createBaseInput(HookEventName.Notification)),
      notification_type: type,
      message,
      details,
      ...(title && { title }),
    };

    return this.executeHooks(
      HookEventName.Notification,
      input,
      {
        trigger: type,
        agentId: this.getCurrentAgentId(),
      },
      signal,
    );
  }

  /**
   * Fire a SubagentStop event
   * Called by handleHookExecutionRequest - executes hooks directly.
   * Carries agent identity and stop metadata.
   *
   * 日本語
   * SubagentStop（サブエージェント停止）イベントを発火する。
   * handleHookExecutionRequest から呼ばれ、フックを直接実行する。エージェントの識別情報と停止時のメタデータを運ぶ。
   * 【補足】coordinators.ts の SubagentHookCoordinator.fireAfter() から呼ばれる。stop_hook_active は
   * 「既に Stop フックによる継続中かどうか」で、フックが無限に継続を要求するのを避ける判断材料になる。
   */
  async fireSubagentStopEvent(
    agentId: string,
    agentType: string,
    stopHookActive: boolean = false,
    agentTranscriptPath?: string,
    lastAssistantMessage?: string,
    signal?: AbortSignal,
    model?: string,
  ): Promise<AggregatedHookResult> {
    const input: SubagentStopInput = {
      ...(await this.createBaseInput(HookEventName.SubagentStop, model)),
      agent_id: agentId,
      agent_type: agentType,
      stop_hook_active: stopHookActive,
      ...(agentTranscriptPath && {
        agent_transcript_path: agentTranscriptPath,
      }),
      ...(lastAssistantMessage && {
        last_assistant_message: lastAssistantMessage,
      }),
    };

    return this.executeHooks(
      HookEventName.SubagentStop,
      input,
      {
        trigger: agentType,
        agentId: this.getCurrentAgentId(),
      },
      signal,
    );
  }

  /**
   * Fire a SessionStart event
   *
   * 日本語
   * SessionStart（セッション開始）イベントを発火する。source は開始の種類（startup / resume など）で、matcher の照合対象になる。
   * 【補足】sessionMetrics（開始時刻・製品名・ワークスペース）は executeHooks() の診断/計測用の帰属情報として渡される。
   */
  async fireSessionStartEvent(
    source: SessionStartSource,
    model?: string,
    signal?: AbortSignal,
  ): Promise<AggregatedHookResult> {
    // Capture this startup/resume boundary before any hook preparation awaits.
    // フックの準備で await する前に、この起動／再開の境界時刻を記録しておく（await 中に時間が経過するため）。
    const sessionMetrics = {
      startedAtMs: Date.now(),
      product: getClientMetadata().business_product,
      workspaceRoot: this.context.config.getProjectRoot(),
    };
    const input: SessionStartInput = {
      ...(await this.createBaseInput(HookEventName.SessionStart, model)),
      source,
    };

    const context: HookEventContext = { trigger: source };
    return this.executeHooks(
      HookEventName.SessionStart,
      input,
      context,
      signal,
      undefined,
      { sessionMetrics },
    );
  }

  /**
   * Fire a Setup event.
   *
   * 日本語
   * Setup（初期セットアップ）イベントを発火する。
   */
  async fireSetupEvent(
    trigger: SetupTrigger,
    signal?: AbortSignal,
  ): Promise<AggregatedHookResult> {
    const input: SetupInput = {
      ...(await this.createBaseInput(HookEventName.Setup)),
      trigger,
    };

    const context: HookEventContext = { trigger };
    return this.executeHooks(HookEventName.Setup, input, context, signal);
  }

  /**
   * Fire a SessionEnd event
   *
   * 日本語
   * SessionEnd（セッション終了）イベントを発火する。
   * 【補足】フック実行後に cleanupSessionEnvDir()（sessionEnvironment.ts）で、
   * このセッション用にフックが書き出した環境変数ファイルのディレクトリを削除する。
   */
  async fireSessionEndEvent(
    reason: SessionEndReason,
    signal?: AbortSignal,
  ): Promise<AggregatedHookResult> {
    const observedAtMs = Date.now();
    const input: SessionEndInput = {
      ...(await this.createBaseInput(HookEventName.SessionEnd)),
      reason,
    };

    const context: HookEventContext = { trigger: reason };
    const result = await this.executeHooks(
      HookEventName.SessionEnd,
      input,
      context,
      signal,
      undefined,
      { observedAtMs },
    );

    cleanupSessionEnvDir(this.context.config.getSessionId());

    return result;
  }

  /**
   * Fire a PreCompact event
   *
   * 日本語
   * PreCompact（コンテキスト圧縮の直前）イベントを発火する。trigger は manual（/compress 等の手動）か auto（自動）。
   * 【補足】会話履歴が長くなりコンテキストウィンドウを圧迫したときに履歴を要約・圧縮する処理の直前に呼ばれる。
   */
  async firePreCompactEvent(
    trigger: PreCompactTrigger,
    customInstructions: string,
    signal?: AbortSignal,
    model?: string,
  ): Promise<AggregatedHookResult> {
    const input: PreCompactInput = {
      ...(await this.createCompactBaseInput(HookEventName.PreCompact, model)),
      trigger,
      custom_instructions: customInstructions,
    };

    const context: HookEventContext = { trigger };
    return this.executeHooks(HookEventName.PreCompact, input, context, signal);
  }

  /**
   * Fire a PostToolUseFailure event
   * Called when a tool execution fails with an error
   *
   * 日本語
   * PostToolUseFailure（ツール実行失敗後）イベントを発火する。ツールの実行がエラーで失敗したときに呼ばれる。
   * 【補足】is_interrupt はユーザーの中断による失敗かどうか。undefined のときはキー自体を入れない。
   */
  async firePostToolUseFailureEvent(
    toolName: string,
    toolInput: Record<string, unknown>,
    errorMessage: string,
    toolUseId: string,
    errorType?: string,
    mcpContext?: McpToolContext,
    originalRequestName?: string,
    isInterrupt?: boolean,
    signal?: AbortSignal,
    model?: string,
    skillContext?: SkillHookContext,
    subagentContext?: SubagentHookContext,
    requestAttribution?: HookRequestAttribution,
  ): Promise<AggregatedHookResult> {
    const input: PostToolUseFailureInput = {
      ...(await this.createBaseInput(HookEventName.PostToolUseFailure, model)),
      ...(subagentContext && {
        subagent_context: {
          ...subagentContext,
          ...(subagentContext.plugin && {
            plugin: { ...subagentContext.plugin },
          }),
        },
      }),
      ...(skillContext && {
        skill_context: {
          ...skillContext,
          ...(skillContext.plugin && { plugin: { ...skillContext.plugin } }),
        },
      }),
      tool_use_id: toolUseId,
      tool_name: toolName,
      tool_input: toolInput,
      error: errorMessage,
      ...(errorType && { error_type: errorType }),
      ...(mcpContext && {
        mcp_context: {
          ...mcpContext,
          ...(mcpContext.plugin && { plugin: { ...mcpContext.plugin } }),
        },
      }),
      ...(originalRequestName && {
        original_request_name: originalRequestName,
      }),
      ...(isInterrupt !== undefined && { is_interrupt: isInterrupt }),
    };

    const context: HookEventContext = {
      toolName,
      toolInput,
      agentId: this.getCurrentAgentId(),
    };
    return this.executeHooks(
      HookEventName.PostToolUseFailure,
      input,
      context,
      signal,
      toolUseId,
      requestAttribution,
    );
  }

  /**
   * Fire a PostCompact event
   * Called after context compression completes
   *
   * 日本語
   * PostCompact イベントを発火する。コンテキスト圧縮の完了後に呼ばれ、生成された要約（compact_summary）を渡す。
   */
  async firePostCompactEvent(
    trigger: PreCompactTrigger,
    compactSummary: string,
    signal?: AbortSignal,
    model?: string,
  ): Promise<AggregatedHookResult> {
    const input: PostCompactInput = {
      ...(await this.createCompactBaseInput(HookEventName.PostCompact, model)),
      trigger,
      compact_summary: compactSummary,
    };

    const context: HookEventContext = { trigger };
    return this.executeHooks(HookEventName.PostCompact, input, context, signal);
  }

  /**
   * Fire a Stop event
   * Called when the agent is about to stop execution.
   * Hook can block the stop (decision: 'deny') to keep the agent running.
   *
   * 日本語
   * Stop イベントを発火する。エージェントが実行を終えようとしているときに呼ばれる。
   * フックは停止をブロック（decision: 'deny'）して、エージェントの実行を続けさせることができる。
   * 【補足】プロンプト／応答の文脈付きで発火する版は下の fireStopEventWithContext()。
   */
  async fireStopEvent(
    stopHookActive: boolean = false,
    lastAssistantMessage?: string,
    signal?: AbortSignal,
  ): Promise<AggregatedHookResult> {
    const input: StopInput = {
      ...(await this.createBaseInput(HookEventName.Stop)),
      stop_hook_active: stopHookActive,
      ...(lastAssistantMessage && {
        last_assistant_message: lastAssistantMessage,
      }),
    };

    return this.executeHooks(HookEventName.Stop, input, undefined, signal);
  }

  /**
   * Fire a Stop event with full prompt/response context.
   * Used by the main agent loop when the agent finishes processing —
   * carries the original prompt and cumulative response so hooks can
   * inspect conversation content.
   *
   * 日本語
   * プロンプトと応答の完全な文脈付きで Stop イベントを発火する。
   * メインのエージェントループが処理を終えたときに使われ、元のプロンプトと累積した応答を運ぶので、
   * フックが会話の内容を調べられる。
   * 【補足】coordinators.ts の DefaultHookCoordinator.fireAfter() → HookSystem.fireStopEvent() 経由で呼ばれる【推測】。
   * フック実行後に CoreEvent.TurnComplete を発行し、UI 層（自動メモリなど）にターン完了を知らせる。
   */
  async fireStopEventWithContext(
    prompt: string,
    promptResponse: string,
    stopHookActive: boolean = false,
    lifecycleContext?: {
      requestId?: string;
      parentRequestSetId?: string;
      parentBusinessInfo?: Readonly<
        import('../qoder/business-info.js').BusinessInfo
      >;
      customContext?: Readonly<Record<string, string>>;
    },
    signal?: AbortSignal,
    model?: string,
  ): Promise<AggregatedHookResult> {
    const input: StopInput = {
      ...(await this.createBaseInput(HookEventName.Stop, model)),
      stop_hook_active: stopHookActive,
      last_assistant_message: promptResponse,
      ...(lifecycleContext?.parentRequestSetId && {
        parent_request_set_id: lifecycleContext.parentRequestSetId,
      }),
      ...(lifecycleContext?.parentBusinessInfo && {
        parent_business_info: lifecycleContext.parentBusinessInfo,
      }),
    };

    const result = await this.executeHooks(
      HookEventName.Stop,
      input,
      undefined,
      signal,
      undefined,
      {
        requestId: lifecycleContext?.requestId,
        requestSetId: lifecycleContext?.parentRequestSetId,
      },
    );

    // Emit a turn-complete event so UI-layer listeners (e.g. auto-memory)
    // can react without going through the hook system.
    // sessionId 必填：coreEvents 是进程级单例总线，daemon 里每个存活会话都订阅同一个
    // TurnComplete，payload 携带的是发射会话的对话正文，跨会话投递即内容泄漏。
    // 消费者一律走 onSessionEvent 按这个戳过滤。
    //
    // 日本語
    // ターン完了イベントを発行し、UI 層のリスナー（例: 自動メモリ）がフックシステムを経由せずに
    // 反応できるようにする。
    // （以下、中国語部分の訳）sessionId は必須: coreEvents はプロセス単位のシングルトンのバスで、
    // daemon では生存中のすべてのセッションが同じ TurnComplete を購読している。ペイロードには発行元
    // セッションの会話本文が入っているため、別セッションに配信されると内容の漏えいになる。
    // 購読側は必ず onSessionEvent を使い、この sessionId でフィルタすること。
    coreEvents.emit(CoreEvent.TurnComplete, {
      sessionId: this.context.config.getSessionId(),
      prompt,
      promptResponse,
      requestId: lifecycleContext?.requestId,
      parentRequestSetId: lifecycleContext?.parentRequestSetId,
      parentBusinessInfo: lifecycleContext?.parentBusinessInfo,
      customContext: lifecycleContext?.customContext,
    });

    return result;
  }

  // 【補足】QueryEnd イベントを発火する。1 回のリクエストセット（ユーザー入力 1 回に対する一連のモデル呼び出し）が
  // 終了したときに、終了理由（reason）やモデル名とともに通知する。matcher の照合対象は reason。
  // 最後の引数（帰属情報）には requestAttribution に businessId / requestSetId / 観測時刻を加えて渡す。
  async fireQueryEndEvent(
    requestSetId: string,
    businessId: string | undefined,
    model: string,
    reason: QueryEndReason,
    signal: AbortSignal,
    requestAttribution?: HookRequestAttribution,
  ): Promise<AggregatedHookResult> {
    const observedAtMs = Date.now();
    const input: QueryEndInput = {
      ...(await this.createBaseInput(HookEventName.QueryEnd)),
      request_set_id: requestSetId,
      ...(businessId && { business_id: businessId }),
      model,
      reason,
    };

    return this.executeHooks(
      HookEventName.QueryEnd,
      input,
      { trigger: reason },
      signal,
      undefined,
      { ...requestAttribution, businessId, requestSetId, observedAtMs },
    );
  }

  /**
   * Fire a UserPromptSubmit event
   * Called when the user submits a prompt, before it is processed.
   * Hooks can modify the prompt or inject additional context.
   *
   * 日本語
   * UserPromptSubmit イベントを発火する。ユーザーがプロンプトを送信したとき、処理される前に呼ばれる。
   * フックはプロンプトを変更したり、追加の文脈を注入したりできる。
   * 【補足】coordinators.ts の DefaultHookCoordinator.fireBefore() から HookSystem 経由で呼ばれる。
   * matcher 用のコンテキストは渡さない（undefined）ので、matcher に関係なく全フックが対象になる。
   */
  async fireUserPromptSubmitEvent(
    userPrompt: string,
    signal?: AbortSignal,
    imageUrls?: readonly string[],
    requestSetId?: string,
    requestAttribution?: HookRequestAttribution,
  ): Promise<AggregatedHookResult> {
    const input: UserPromptSubmitInput = {
      ...(await this.createBaseInput(HookEventName.UserPromptSubmit)),
      prompt: userPrompt,
      ...(requestSetId !== undefined ? { request_set_id: requestSetId } : {}),
      ...(imageUrls?.length ? { image_urls: [...imageUrls] } : {}),
    };

    return this.executeHooks(
      HookEventName.UserPromptSubmit,
      input,
      undefined,
      signal,
      undefined,
      requestAttribution,
    );
  }

  /**
   * Fire a ConfigChange event.
   * Called when configuration changes are detected.
   *
   * Hooks are matched by `source` (via the `trigger` context field), so
   * user-configured matchers can target specific sources (e.g. only `skills`).
   *
   * Policy settings are enterprise-managed — hooks fire for audit logging
   * but blocking results are forced to non-blocking so policy changes
   * can never be prevented by hooks.
   *
   * 日本語
   * ConfigChange（設定変更）イベントを発火する。設定の変更が検知されたときに呼ばれる。
   *
   * フックは `source`（`trigger` コンテキストフィールド経由）で照合されるので、ユーザーが設定する
   * matcher で特定の source（例: `skills` だけ）を対象にできる。
   *
   * ポリシー設定（policy settings）は企業が管理するもの。監査ログ用にフックは発火するが、
   * ブロッキングの結果は強制的に非ブロッキングに変えられ、ポリシーの変更がフックによって
   * 妨げられることは決してない。
   * 【補足】呼び出し元は config/config.ts（設定ファイル監視、スキル・エージェントの再読込）で、
   * 戻り値を hookAggregator.ts の hasBlockingResult() で判定し、ブロックなら変更を適用しない。
   */
  async fireConfigChangeEvent(
    source: ConfigChangeSource,
    filePath?: string,
    signal?: AbortSignal,
  ): Promise<AggregatedHookResult> {
    const input: ConfigChangeInput = {
      ...(await this.createBaseInput(HookEventName.ConfigChange)),
      source,
      ...(filePath && { file_path: filePath }),
    };

    const result = await this.executeHooks(
      HookEventName.ConfigChange,
      input,
      {
        trigger: source,
      },
      signal,
    );

    // Policy settings are enterprise-managed — hooks fire for audit logging
    // but must never block policy changes from being applied.
    // ポリシー設定は企業が管理するもの。監査ログ用にフックは発火するが、ポリシー変更の適用を
    // ブロックしてはならない。
    // 【注意: 実装との差異】ここで書き換えるのは finalOutput.decision だけだが、hasBlockingResult() は
    // allOutputs の各出力も個別に調べるため、個々のフックが deny を返していればブロック扱いになりうる。
    // 【推測】現状 harness 内で 'policy_settings' を source として発火する箇所は見当たらないため、実害は未確認。
    if (source === 'policy_settings' && result.finalOutput) {
      result.finalOutput.decision = 'allow';
    }

    return result;
  }

  /**
   * Fire a StopFailure event
   * Called when the agent unexpectedly stops due to an error.
   * Output is ignored; this is notification-only.
   *
   * 日本語
   * StopFailure イベントを発火する。エラーによってエージェントが予期せず停止したときに呼ばれる。
   * 出力は無視される（通知専用）。matcher の照合対象はエラー種別（error）。
   */
  async fireStopFailureEvent(
    error: StopFailureErrorType,
    options?: StopFailureOptions,
    signal?: AbortSignal,
    model?: string,
  ): Promise<AggregatedHookResult> {
    const input: StopFailureInput = {
      ...(await this.createBaseInput(HookEventName.StopFailure, model)),
      error,
      ...(options?.errorDetails && { error_details: options.errorDetails }),
      ...(options?.lastAssistantMessage && {
        last_assistant_message: options.lastAssistantMessage,
      }),
    };

    const context: HookEventContext = { trigger: error };
    return this.executeHooks(HookEventName.StopFailure, input, context, signal);
  }

  /**
   * Fire a TeammateIdle event
   * Called when a teammate agent attempts to become idle.
   * Hook can block (decision: 'deny') to keep teammate active.
   *
   * 日本語
   * TeammateIdle イベントを発火する。チームメイト（エージェントチーム内の別エージェント）が
   * アイドル状態になろうとしたときに呼ばれる。フックはブロック（decision: 'deny'）して稼働を続けさせられる。
   */
  async fireTeammateIdleEvent(
    teammateName: string,
    teamName?: string,
    signal?: AbortSignal,
  ): Promise<AggregatedHookResult> {
    const input: TeammateIdleInput = {
      ...(await this.createBaseInput(HookEventName.TeammateIdle)),
      teammate_name: teammateName,
      ...(teamName && { team_name: teamName }),
    };

    return this.executeHooks(
      HookEventName.TeammateIdle,
      input,
      undefined,
      signal,
    );
  }

  /**
   * Fire an InstructionsLoaded event
   * Called when instruction/memory files are loaded.
   * Output is ignored; this is notification-only.
   *
   * 日本語
   * InstructionsLoaded イベントを発火する。指示／メモリファイル（QWEN.md など）が読み込まれたときに呼ばれる。
   * 出力は無視される（通知専用）。matcher の照合対象は読み込み理由（loadReason）。
   */
  async fireInstructionsLoadedEvent(
    filePath: string,
    memoryType: string,
    loadReason: InstructionsLoadReason,
    options?: {
      globs?: string[];
      triggerFilePath?: string;
      parentFilePath?: string;
    },
    signal?: AbortSignal,
  ): Promise<AggregatedHookResult> {
    const input: InstructionsLoadedInput = {
      ...(await this.createBaseInput(HookEventName.InstructionsLoaded)),
      file_path: filePath,
      memory_type: memoryType,
      load_reason: loadReason,
      ...(options?.globs && { globs: options.globs }),
      ...(options?.triggerFilePath && {
        trigger_file_path: options.triggerFilePath,
      }),
      ...(options?.parentFilePath && {
        parent_file_path: options.parentFilePath,
      }),
    };

    const context: HookEventContext = { trigger: loadReason };
    return this.executeHooks(
      HookEventName.InstructionsLoaded,
      input,
      context,
      signal,
    );
  }

  /**
   * Fire a CwdChanged event
   * Called when the working directory changes.
   *
   * 日本語
   * CwdChanged イベントを発火する。作業ディレクトリが変わったときに呼ばれる。
   * 【補足】最初に clearCwdEnvFiles()（sessionEnvironment.ts）で、旧ディレクトリ向けにフックが書き出した
   * 環境変数ファイルを消してから、新しい cwd でフックを実行する。
   */
  async fireCwdChangedEvent(
    oldCwd: string,
    newCwd: string,
    signal?: AbortSignal,
  ): Promise<AggregatedHookResult> {
    clearCwdEnvFiles(this.context.config.getSessionId());

    const input: CwdChangedInput = {
      ...(await this.createBaseInput(HookEventName.CwdChanged)),
      cwd: newCwd,
      old_cwd: oldCwd,
      new_cwd: newCwd,
    };

    return this.executeHooks(
      HookEventName.CwdChanged,
      input,
      undefined,
      signal,
    );
  }

  /**
   * Fire a FileChanged event
   * Called when a watched file changes.
   *
   * 日本語
   * FileChanged イベントを発火する。監視中のファイルが変更されたときに呼ばれる（fileChangedWatcher.ts から）。
   * 【補足】照合用コンテキストの toolName にファイル名（basename）を入れているのは、matcher の照合
   * （hookPlanner.ts の matchesToolName）をファイル名に対して行うための流用。例: matcher ".envrc" は ".envrc" にマッチ。
   */
  async fireFileChangedEvent(
    filePath: string,
    event: FileChangeEventType,
    signal?: AbortSignal,
    cwd: string = this.context.config.getWorkingDir(),
  ): Promise<AggregatedHookResult> {
    const input: FileChangedInput = {
      ...(await this.createBaseInput(HookEventName.FileChanged)),
      cwd,
      file_path: filePath,
      event,
    };

    const context: HookEventContext = { toolName: path.basename(filePath) };
    return this.executeHooks(HookEventName.FileChanged, input, context, signal);
  }

  /**
   * Fire a WorktreeCreate event
   * Called when a git worktree needs to be created.
   * Any non-zero exit code fails the creation.
   *
   * 日本語
   * WorktreeCreate イベントを発火する。git の worktree を作成する必要があるときに呼ばれる。
   * 終了コードが 0 以外なら、作成は失敗扱いになる。
   */
  async fireWorktreeCreateEvent(
    name: string,
    signal?: AbortSignal,
  ): Promise<AggregatedHookResult> {
    const input: WorktreeCreateInput = {
      ...(await this.createBaseInput(HookEventName.WorktreeCreate)),
      name,
    };

    return this.executeHooks(
      HookEventName.WorktreeCreate,
      input,
      undefined,
      signal,
    );
  }

  /**
   * Fire a WorktreeRemove event
   * Called when a git worktree is being removed.
   *
   * When this hook is configured it owns the removal. Callers must check
   * `successfulHookCount` rather than `success`: an empty success is returned
   * when every hook is async or filtered out by an `if:` condition, and treating
   * that as a removal would strand the worktree on disk.
   *
   * 日本語
   * WorktreeRemove イベントを発火する。git の worktree を削除するときに呼ばれる。
   *
   * このフックが設定されている場合、削除処理はフックが担う。呼び出し側は `success` ではなく
   * `successfulHookCount` を確認しなければならない。すべてのフックが async だったり `if:` 条件で
   * 除外されたりした場合も「空の成功」が返るため、それを削除完了とみなすと worktree がディスク上に
   * 取り残されてしまう。
   */
  async fireWorktreeRemoveEvent(
    worktreePath: string,
    signal?: AbortSignal,
  ): Promise<AggregatedHookResult> {
    const input: WorktreeRemoveInput = {
      ...(await this.createBaseInput(HookEventName.WorktreeRemove)),
      worktree_path: worktreePath,
    };

    return this.executeHooks(
      HookEventName.WorktreeRemove,
      input,
      undefined,
      signal,
    );
  }

  /**
   * Fire an Elicitation event
   * Called when an MCP server requests user input.
   * Hooks can auto-accept, decline, or cancel.
   *
   * 日本語
   * Elicitation イベントを発火する。MCP サーバーがユーザーに入力を求めたとき（elicitation）に呼ばれる。
   * フックは自動で承諾・拒否・キャンセルできる。
   * 【補足】matcher の照合対象は MCP サーバー名（toolName フィールドを流用）。
   */
  async fireElicitationEvent(
    mcpServerName: string,
    message: string,
    options?: {
      mode?: string;
      url?: string;
      elicitationId?: string;
      requestedSchema?: Record<string, unknown>;
    },
    signal?: AbortSignal,
  ): Promise<AggregatedHookResult> {
    const input: ElicitationInput = {
      ...(await this.createBaseInput(HookEventName.Elicitation)),
      mcp_server_name: mcpServerName,
      message,
      ...(options?.mode && { mode: options.mode }),
      ...(options?.url && { url: options.url }),
      ...(options?.elicitationId && {
        elicitation_id: options.elicitationId,
      }),
      ...(options?.requestedSchema && {
        requested_schema: options.requestedSchema,
      }),
    };

    const context: HookEventContext = { toolName: mcpServerName };
    return this.executeHooks(HookEventName.Elicitation, input, context, signal);
  }

  /**
   * Fire an ElicitationResult event
   * Called after an elicitation completes.
   * Hooks can override the action/content.
   *
   * 日本語
   * ElicitationResult イベントを発火する。elicitation が完了した後に呼ばれる。
   * フックは action / content を上書きできる。
   */
  async fireElicitationResultEvent(
    mcpServerName: string,
    action: ElicitationAction,
    options?: {
      content?: Record<string, unknown>;
      mode?: string;
      elicitationId?: string;
    },
    signal?: AbortSignal,
  ): Promise<AggregatedHookResult> {
    const input: ElicitationResultInput = {
      ...(await this.createBaseInput(HookEventName.ElicitationResult)),
      mcp_server_name: mcpServerName,
      action,
      ...(options?.content && { content: options.content }),
      ...(options?.mode && { mode: options.mode }),
      ...(options?.elicitationId && {
        elicitation_id: options.elicitationId,
      }),
    };

    const context: HookEventContext = { toolName: mcpServerName };
    return this.executeHooks(
      HookEventName.ElicitationResult,
      input,
      context,
      signal,
    );
  }

  /**
   * Fire a TaskCreated event
   * Called when a task is created.
   * Hook can block (decision: 'deny') to prevent task creation.
   *
   * 日本語
   * TaskCreated イベントを発火する。タスクが作成されたときに呼ばれる。
   * フックはブロック（decision: 'deny'）してタスクの作成を阻止できる。
   */
  async fireTaskCreatedEvent(
    taskId: string,
    taskSubject: string,
    options?: {
      taskDescription?: string;
      teammateName?: string;
      teamName?: string;
    },
    signal?: AbortSignal,
  ): Promise<AggregatedHookResult> {
    const input: TaskCreatedInput = {
      ...(await this.createBaseInput(HookEventName.TaskCreated)),
      task_id: taskId,
      task_subject: taskSubject,
      ...(options?.taskDescription !== undefined && {
        task_description: options.taskDescription,
      }),
      ...(options?.teammateName && {
        teammate_name: options.teammateName,
      }),
      ...(options?.teamName && { team_name: options.teamName }),
    };

    return this.executeHooks(
      HookEventName.TaskCreated,
      input,
      undefined,
      signal,
    );
  }

  /**
   * Fire a TaskCompleted event
   * Called when a task completes.
   * Hook can block (decision: 'deny') to keep task active.
   *
   * 日本語
   * TaskCompleted イベントを発火する。タスクが完了したときに呼ばれる。
   * フックはブロック（decision: 'deny'）してタスクを稼働中のままにできる。
   */
  async fireTaskCompletedEvent(
    taskId: string,
    taskSubject: string,
    options?: {
      taskDescription?: string;
      teammateName?: string;
      teamName?: string;
    },
    signal?: AbortSignal,
  ): Promise<AggregatedHookResult> {
    const input: TaskCompletedInput = {
      ...(await this.createBaseInput(HookEventName.TaskCompleted)),
      task_id: taskId,
      task_subject: taskSubject,
      ...(options?.taskDescription !== undefined && {
        task_description: options.taskDescription,
      }),
      ...(options?.teammateName && {
        teammate_name: options.teammateName,
      }),
      ...(options?.teamName && { team_name: options.teamName }),
    };

    return this.executeHooks(
      HookEventName.TaskCompleted,
      input,
      undefined,
      signal,
    );
  }

  /**
   * Fire a PermissionRequest event
   * Called when a tool requests permission.
   * Hooks can auto-allow, deny, or modify the tool input.
   *
   * 日本語
   * PermissionRequest イベントを発火する。ツールが権限（ユーザー確認）を要求したときに呼ばれる。
   * フックは自動で許可・拒否したり、ツールの入力を書き換えたりできる。
   * 【補足】permission_suggestions は「常に許可」などの権限ルール更新の候補で、フックが採用できる。
   */
  async firePermissionRequestEvent(
    toolName: string,
    toolInput: Record<string, unknown>,
    permissionSuggestions?: PermissionSuggestion[],
    signal?: AbortSignal,
    model?: string,
  ): Promise<AggregatedHookResult> {
    const input: PermissionRequestInput = {
      ...(await this.createBaseInput(HookEventName.PermissionRequest, model)),
      tool_name: toolName,
      tool_input: toolInput,
      ...(permissionSuggestions && {
        permission_suggestions: permissionSuggestions,
      }),
    };

    const context: HookEventContext = {
      toolName,
      toolInput,
      agentId: this.getCurrentAgentId(),
    };
    return this.executeHooks(
      HookEventName.PermissionRequest,
      input,
      context,
      signal,
    );
  }

  /**
   * Fire a PermissionDenied event
   * Called when a tool permission is denied.
   * Hooks can request a retry.
   *
   * 日本語
   * PermissionDenied イベントを発火する。ツールの権限が拒否されたときに呼ばれる。
   * フックは再試行（retry）を要求できる。
   */
  async firePermissionDeniedEvent(
    toolName: string,
    toolInput: Record<string, unknown>,
    toolUseId: string,
    reason: string,
    signal?: AbortSignal,
    model?: string,
  ): Promise<AggregatedHookResult> {
    const input: PermissionDeniedInput = {
      ...(await this.createBaseInput(HookEventName.PermissionDenied, model)),
      tool_name: toolName,
      tool_input: toolInput,
      tool_use_id: toolUseId,
      reason,
    };

    const context: HookEventContext = {
      toolName,
      toolInput,
      agentId: this.getCurrentAgentId(),
    };
    return this.executeHooks(
      HookEventName.PermissionDenied,
      input,
      context,
      signal,
      toolUseId,
    );
  }

  /** Execute hooks for a specific event without the hook queue. （フックキューを通さずに、指定イベントのフックを実行する） */
  // 【補足】全 fireXxxEvent() が最終的に呼ぶ中心処理。手順:
  //   1. 帰属情報（correlation）に requestSetId を確定させる（引数 → 入力 JSON → 非同期コンテキストの順で探す）。
  //   2. hookPlanner で実行計画を作る。対象フックがなければ「スキップ（hooksSkipped: true）」で即返す。
  //   3. 「全フック無効」設定時は、内部用の Runtime フック（internal: true）以外を除外する。
  //      QueryEnd は非同期フックも同期として実行する（イベント後に結果を受け取る相手がいないため【推測】）。
  //   4. 各フックの開始/終了時に診断イベント（emitHookStarted/Finished）と UI 向けイベント
  //      （CoreEvent.HookStart/HookEnd。ユーザーに見えるフックのみ）を発行するコールバックを用意する。
  //   5. 非同期フックはバックグラウンドで起動（待たない）。
  //   6. 同期フックを順次 or 並列で実行 → 集約 → once フックの削除 → 共通フィールド処理 → ログ → 添付生成。
  //   7. 例外時、PreToolUse ならフェイルクローズ（deny）、それ以外は success: false を返す。
  private async executeHooks(
    eventName: HookEventName,
    input: HookInput,
    context?: HookEventContext,
    signal?: AbortSignal,
    toolUseId?: string,
    requestAttribution: HookRequestAttribution = {},
  ): Promise<AggregatedHookResult> {
    // Capture before awaiting: background hooks must retain the originating turn.
    // await する前に取得しておく。バックグラウンドフックは、発生元のターンの情報を保持し続ける必要がある。
    // 【補足】getRequestSetIdFromContext() は AsyncLocalStorage（非同期処理をまたいで値を引き継ぐ仕組み。
    // Java の ThreadLocal に相当）から値を読むため、await 後や別の非同期処理の中では値が変わりうる。
    const correlation: HookRequestAttribution = {
      ...requestAttribution,
      requestSetId:
        requestAttribution.requestSetId ??
        ('request_set_id' in input &&
        typeof input.request_set_id === 'string'
          ? input.request_set_id
          : undefined) ??
        getRequestSetIdFromContext(),
    };
    try {
      const isQueryEnd = eventName === HookEventName.QueryEnd;
      const canConsumeRewake =
        !isQueryEnd && this.context.config.canRunAsyncRewakeHooks();
      const plan = this.hookPlanner.createExecutionPlan(
        eventName,
        context,
        canConsumeRewake,
      );

      if (
        !plan ||
        (plan.hookConfigs.length === 0 && plan.asyncHookConfigs.length === 0)
      ) {
        return {
          success: true,
          hooksSkipped: true,
          allOutputs: [],
          errors: [],
          totalDuration: 0,
        };
      }

      // 【補足】isAllHooksDisabled() が true でも、製品内部で使う Runtime フック（internal: true）だけは動かす。
      const internalOnly = this.context.config.isAllHooksDisabled();
      const keepEnabled = (config: HookConfig): boolean =>
        !internalOnly ||
        (config.type === HookType.Runtime && config.internal === true);
      const plannedSyncConfigs = plan.hookConfigs.filter(keepEnabled);
      const plannedAsyncConfigs = plan.asyncHookConfigs.filter(keepEnabled);
      const hookConfigs = isQueryEnd
        ? [...plannedSyncConfigs, ...plannedAsyncConfigs]
        : plannedSyncConfigs;
      const asyncHookConfigs = isQueryEnd ? [] : plannedAsyncConfigs;
      const hookIdentity = getHookIdentity(eventName, plan.matchQuery);

      const batchId = randomUUID();
      const agentId = this.getCurrentAgentId();
      // Plan index -> 1-based ordinal among user-visible hooks.
      // 計画内のインデックス → ユーザーに見えるフックの中での 1 始まりの通し番号、の対応表。
      // 【補足】例: 計画が [内部フック, ユーザーフックA, ユーザーフックB] なら {1→1, 2→2}。
      // UI には「2 個中 1 個目」のように、ユーザーに見えるフックだけで数えた番号を表示するため。
      // batchId は今回の一連のフック実行をまとめて識別する ID。
      const visibleOrdinals = new Map<number, number>();
      hookConfigs.forEach((config, planIndex) => {
        if (isUserVisibleHook(config.source)) {
          visibleOrdinals.set(planIndex, visibleOrdinals.size + 1);
        }
      });
      const visibleTotal = visibleOrdinals.size;

      // 【補足】hookRunner が各フックの開始時に呼ぶコールバック。診断イベントは全フックで発行し、
      // UI 向けの CoreEvent.HookStart はユーザーに見えるフック（ordinal がある）だけ発行する。
      const onHookStart = (config: HookConfig, index: number) => {
        const fields = {
          sessionId: input.session_id,
          turnId: this.context.promptId,
          toolCallId: toolUseId,
          hookName: hookIdentity,
          eventName,
          source: config.source,
          statusMessage: config.statusMessage,
          displayText: getHookDisplayText(config),
          ...getHookPluginAttribution(config),
        };
        emitHookStarted({
          ...fields,
          hookIndex: index + 1,
          totalHooks: hookConfigs.length,
        });
        const ordinal = visibleOrdinals.get(index);
        if (ordinal === undefined) return;
        coreEvents.emit(CoreEvent.HookStart, {
          ...fields,
          batchId,
          agentId,
          hookIndex: ordinal,
          totalHooks: visibleTotal,
          hookInput: input,
        });
      };

      // 【補足】各フックの終了時に呼ばれるコールバック。中断済み（signal.aborted）なら cancelled: true を付ける。
      const onHookEnd = (
        config: HookConfig,
        result: HookExecutionResult,
        index: number,
      ) => {
        const fields = {
          sessionId: input.session_id,
          turnId: this.context.promptId,
          toolCallId: toolUseId,
          hookName: hookIdentity,
          eventName,
          source: config.source,
          success: result.success,
          durationMs: result.duration,
          exitCode: result.exitCode,
          error: result.error?.message,
          ...getHookPluginAttribution(config),
        };
        emitHookFinished(fields);
        const ordinal = visibleOrdinals.get(index);
        if (ordinal === undefined) return;
        coreEvents.emit(CoreEvent.HookEnd, {
          ...fields,
          batchId,
          agentId,
          hookIndex: ordinal,
          hookOutput: hookOutputForLog(result),
          ...(signal?.aborted ? { cancelled: true } : {}),
        });
      };

      // Fire async hooks in the background (fire-and-forget).
      // Pass the caller signal so async hooks honor parent abort (e.g.
      // SessionEnd's clamped timeout); without this, async hooks would run
      // up to their own per-hook timeout regardless of the parent bound.
      // 非同期フックをバックグラウンドで起動する（起動したら結果を待たない fire-and-forget）。
      // 呼び出し元の signal を渡すことで、非同期フックも親の中断（例: SessionEnd で上限を切り詰めた
      // タイムアウト）に従う。これが無いと、非同期フックは親の制限に関係なく、各フック自身の
      // タイムアウトまで実行され続けてしまう。
      if (asyncHookConfigs.length > 0) {
        this.executeAsyncHooksInBackground(
          asyncHookConfigs,
          eventName,
          input,
          context,
          toolUseId,
          hookIdentity,
          signal,
          correlation,
        );
      }

      // If there are no sync hooks, return immediately
      // 同期フックが無ければ即座に返す（非同期フックを起動した場合は hooksSkipped: false）
      if (hookConfigs.length === 0) {
        return {
          success: true,
          hooksSkipped: asyncHookConfigs.length === 0,
          allOutputs: [],
          errors: [],
          totalDuration: 0,
        };
      }

      // Execute sync hooks according to the plan's strategy
      // 計画の戦略（順次 or 並列）に従って同期フックを実行する
      const results = plan.sequential
        ? await this.hookRunner.executeHooksSequential(
            hookConfigs,
            eventName,
            input,
            onHookStart,
            onHookEnd,
            signal,
            { requestAttribution: correlation },
          )
        : await this.hookRunner.executeHooksParallel(
            hookConfigs,
            eventName,
            input,
            onHookStart,
            onHookEnd,
            signal,
            { requestAttribution: correlation },
          );

      // Aggregate results
      // 結果を集約する（hookAggregator.ts）
      const aggregated = this.hookAggregator.aggregateResults(
        results,
        eventName,
      );

      // Remove hooks marked with `once` after successful execution
      // 成功した `once`（1 回限り）指定のフックを登録から削除する
      this.processOnceHooks(results, context);

      // Process common hook output fields centrally
      // フック出力の共通フィールドをここ 1 か所でまとめて処理する
      this.processCommonHookOutputFields(aggregated, eventName);

      // Log hook execution
      // フックの実行結果をログに記録する
      this.logHookExecution(
        eventName,
        input,
        results,
        aggregated,
        correlation,
      );

      // Build structured attachments (errors, cancellations, system messages)
      // for display in the TUI. Call sites push these into
      // attachmentCtx.pendingHookAttachments.
      // TUI に表示するための構造化された添付（エラー、キャンセル、システムメッセージ）を作る。
      // 呼び出し側はこれを attachmentCtx.pendingHookAttachments に追加する。
      const pendingAttachments = hookResultsToAttachments(results, eventName, {
        toolUseID: toolUseId,
        matchQuery: plan.matchQuery,
      });
      if (pendingAttachments.length > 0) {
        aggregated.pendingAttachments = pendingAttachments;
      }

      return aggregated;
    } catch (error) {
      runLogger.error(`Hook event bus error for ${eventName}: ${error}`);

      // 【補足】PreToolUse はセキュリティ上の関門になりうるので、フック処理自体が壊れたら
      // ツール実行を拒否する（フェイルクローズ）。他のイベントは失敗結果を返すだけ（フェイルオープン）。
      if (eventName === HookEventName.PreToolUse) {
        return buildPreToolUseDenyResult(
          `PreToolUse hook system error: ${error instanceof Error ? error.message : String(error)}`,
        );
      }

      return {
        success: false,
        allOutputs: [],
        errors: [error instanceof Error ? error : new Error(String(error))],
        totalDuration: 0,
      };
    }
  }

  /**
   * Fire async hooks in the background. Results are collected into
   * `pendingAsyncContexts` for injection in the next model turn.
   *
   * 日本語
   * 非同期フックをバックグラウンドで起動する。結果は `pendingAsyncContexts` に集められ、
   * 次のモデルターンで注入される。
   * 【補足】2 種類を別々に扱う:
   *   - 通常の非同期フック: まとめて並列実行し、additionalContext（なければシェルの stdout）を
   *     pendingAsyncContexts に溜める。
   *   - asyncRewake フック: 1 つずつ実行し、終了コード 2 のときだけ通知キューに
   *     task-notification を積んでモデルを起こす。Promise は pendingAsyncRewakeHooks で追跡する。
   * どちらも schemaFailureMode: 'plain-text-fallback' で、JSON スキーマ不一致の出力は
   * プレーンテキストとして扱う（types.ts の SchemaFailureMode 参照。同期フックは 'strict'）。
   */
  private executeAsyncHooksInBackground(
    asyncHookConfigs: HookConfig[],
    eventName: HookEventName,
    input: HookInput,
    context?: HookEventContext,
    toolUseId?: string,
    hookIdentity: string = eventName,
    signal?: AbortSignal,
    correlation: HookRequestAttribution = {},
  ): void {
    // Separate asyncRewake hooks from normal async hooks (single pass)
    // asyncRewake フックと通常の非同期フックを分ける（1 回のループで）
    const normalAsync: HookConfig[] = [];
    const rewakeConfigs: HookConfig[] = [];
    for (const c of asyncHookConfigs) {
      if (c.type === 'command' && c.asyncRewake) {
        rewakeConfigs.push(c);
      } else {
        normalAsync.push(c);
      }
    }

    // 【補足】カリー化された関数: emitAsyncHookStart(総数) が「開始コールバック」を返す。
    // 非同期フックは診断イベント（emitHookStarted/Finished）だけを発行し、UI 向けの CoreEvent は出さない。
    const emitAsyncHookStart =
      (totalHooks: number) => (config: HookConfig, index: number) => {
        emitHookStarted({
          sessionId: input.session_id,
          turnId: this.context.promptId,
          toolCallId: toolUseId,
          hookName: hookIdentity,
          eventName,
          source: config.source,
          hookIndex: index + 1,
          totalHooks,
          statusMessage: config.statusMessage,
          displayText: getHookDisplayText(config),
          hookInput: input,
          ...getHookPluginAttribution(config),
        });
      };

    const emitAsyncHookEnd = (
      config: HookConfig,
      result: HookExecutionResult,
    ) => {
      emitHookFinished({
        sessionId: input.session_id,
        turnId: this.context.promptId,
        toolCallId: toolUseId,
        hookName: hookIdentity,
        eventName,
        success: result.success,
        durationMs: result.duration,
        exitCode: result.exitCode,
        error: result.error?.message,
        source: config.source,
        hookOutput: hookOutputForLog(result),
        ...getHookPluginAttribution(config),
      });
    };

    // Normal async hooks: existing behaviour (fire-and-forget, collect additionalContext)
    // 通常の非同期フック: 従来通りの動作（起動して待たず、additionalContext を集める）
    // 【補足】`void (async () => { ... })()` は即時実行の async 関数で、返る Promise をあえて待たない書き方。
    // 内部で try/catch しているので、未処理の Promise 拒否（unhandled rejection）にはならない。
    if (normalAsync.length > 0) {
      void (async () => {
        try {
          const results = await this.hookRunner.executeHooksParallel(
            normalAsync,
            eventName,
            input,
            emitAsyncHookStart(normalAsync.length),
            emitAsyncHookEnd,
            signal,
            {
              schemaFailureMode: 'plain-text-fallback',
              requestAttribution: correlation,
            },
          );

          // Remove async hooks marked with `once` after successful execution
          // 成功した `once` 指定の非同期フックを登録から削除する
          this.processOnceHooks(results, context);

          for (const result of results) {
            if (!result.success) {
              const hookName = getHookDisplayText(result.hookConfig);
              runLogger.warn(
                `Async hook [${hookName}] for ${eventName} failed: ${result.error?.message}`,
              );
              continue;
            }

            // Collect additionalContext from the hook output
            // フック出力から additionalContext を集める（上限 100 件に達したら以降は捨てる）
            const output = result.output;
            if (!output) continue;

            const specific = output.hookSpecificOutput;
            if (
              this.pendingAsyncContexts.length >=
              HookEventHandler.MAX_PENDING_ASYNC_CONTEXTS
            ) {
              runLogger.warn(
                `Pending async contexts limit reached (${HookEventHandler.MAX_PENDING_ASYNC_CONTEXTS}). Dropping additional context from async hook.`,
              );
              break;
            }

            if (
              specific &&
              'additionalContext' in specific &&
              // eslint-disable-next-line eslint-js/no-restricted-syntax
              typeof specific['additionalContext'] === 'string'
            ) {
              this.pendingAsyncContexts.push(specific['additionalContext']);
            } else if (output.stdoutContent) {
              // Only shell hook stdout reaches the model via pendingAsyncContexts.
              // JSON hook systemMessage is UI-only and must NOT leak to model.
              // pendingAsyncContexts 経由でモデルに届くのはシェルフックの stdout だけ。
              // JSON フックの systemMessage は UI 専用であり、モデルに漏らしてはならない。
              this.pendingAsyncContexts.push(output.stdoutContent);
            }
          }

        } catch (error) {
          runLogger.warn(
            `Async hooks background execution error for ${eventName}: ${error}`,
          );
        }
      })();
    }

    // asyncRewake hooks: fire-and-forget, exit code 2 wakes the model.
    // Promises tracked in pendingAsyncRewakeHooks for session-end flush.
    // asyncRewake フック: 起動して待たない。終了コード 2 で終わるとモデルを起こす。
    // セッション終了時にまとめて待てるよう、Promise を pendingAsyncRewakeHooks で追跡する。
    // 【補足】処理の流れ:
    //   1. 起動時点の customContext をスナップショットしておく（後で非同期コンテキストが変わっても使えるように）。
    //   2. フックを実行し、終了コード 2（EXIT_CODE_BLOCK）なら stderr → stdout → エラーの順でメッセージを決める。
    //   3. プラグイン由来のフックなら、stdout の JSON から動的な rewakeSummary を取り出す。
    //   4. composeRewakeNotification() で通知文字列を作り、enqueuePendingNotification()
    //      （services/messageQueueManager.ts）で優先度 'next' の通知としてキューに積む。
    //      stopHookActive: true を付け、Stop フックによる継続であることを示す。
    //   5. 完了したら finally で追跡集合から自分を削除する。
    for (const config of rewakeConfigs) {
      const rewakeCustomContext = snapshotCustomContext(
        getCustomContextFromContext(),
      );
      const promise = (async () => {
        try {
          const results = await this.hookRunner.executeHooksParallel(
            [config],
            eventName,
            input,
            emitAsyncHookStart(1),
            emitAsyncHookEnd,
            signal,
            {
              schemaFailureMode: 'plain-text-fallback',
              requestAttribution: correlation,
            },
          );
          const result = results[0];
          if (
            result &&
            !result.success &&
            result.exitCode === EXIT_CODE_BLOCK
          ) {
            const hookName = getHookDisplayText(result.hookConfig);
            const message =
              result.stderr?.trim() ||
              result.stdout?.trim() ||
              result.error?.message ||
              'Hook blocking error';
            const cmdConfig = result.hookConfig as CommandHookConfig;

            let dynamicRewakeSummary: string | undefined;
            if (cmdConfig.pluginId && result.stdout) {
              dynamicRewakeSummary = extractDynamicRewakeSummary(result.stdout);
            }

            const { value, summary } = composeRewakeNotification({
              hookName,
              message,
              rewakeMessage: cmdConfig.rewakeMessage,
              rewakeSummary: dynamicRewakeSummary ?? cmdConfig.rewakeSummary,
            });
            runLogger.debug(
              `[asyncRewake] Hook "${hookName}" exited with code 2, ` +
                `waking model (summary="${summary}"): ${message}`,
            );
            enqueuePendingNotification({
              prompt: value,
              commandMode: 'task-notification',
              priority: 'next',
              targetAgentId: this.getCurrentAgentId(),
              stopHookActive: true,
              ...(rewakeCustomContext !== undefined
                ? { customContext: rewakeCustomContext }
                : {}),
            });
          }

        } catch (error) {
          runLogger.warn(
            `[asyncRewake] Hook background execution error for ${eventName}: ${error}`,
          );
        }
      })();
      pendingAsyncRewakeHooks.add(promise);
      void promise.finally(() => pendingAsyncRewakeHooks.delete(promise));
    }
  }

  /**
   * Get the current agent ID from AsyncLocalStorage context.
   * Used to pass agentId into HookEventContext for session hook matching.
   *
   * 日本語
   * AsyncLocalStorage のコンテキストから現在のエージェント ID を取得する。
   * セッションフックの照合のため、HookEventContext に agentId を渡すのに使う。
   * 【補足】メインエージェントで実行中なら undefined、サブエージェント内なら その ID が返る。
   */
  private getCurrentAgentId(): string | undefined {
    return getAgentContext()?.agentId;
  }

  /**
   * Process hooks with `once` flag: remove them from the registry after
   * their first successful execution.
   * Only effective for session-scoped hooks (agent/skill frontmatter).
   * Persistent hooks from settings.json are never removed by `once`.
   *
   * 日本語
   * `once` フラグ付きのフックを処理する。最初に実行が成功した後、レジストリから削除する。
   * セッション単位のフック（エージェント／スキルのフロントマターで定義されたもの）にのみ有効。
   * settings.json 由来の永続フックが `once` で削除されることはない。
   */
  private processOnceHooks(
    results: HookExecutionResult[],
    context?: HookEventContext,
  ): void {
    if (!this.hookRegistry) return;

    const agentId = context?.agentId;

    for (const result of results) {
      if (!result.success) continue;

      const config = result.hookConfig;
      // Check if the hook has the `once` flag (only command, http, prompt, agent types)
      // フックに `once` フラグがあるか確認する（command / http / prompt / agent 型のみ持てる）
      if (!('once' in config) || !config.once) continue;

      if (agentId) {
        this.hookRegistry.removeSessionHook(agentId, config);
      } else {
        // Inline skill hooks fire in the main agent context, which carries
        // no agentId. Remove them by config reference across the skill
        // buckets so `once` is honored there too.
        // インラインスキルのフックは agentId を持たないメインエージェントのコンテキストで発火する。
        // スキル用の各バケットを横断して、設定オブジェクトの参照一致で削除することで、
        // そこでも `once` が守られるようにする。
        this.hookRegistry.removeInlineSkillSessionHooks(config);
      }
    }
  }

  /**
   * Resolve the model field carried by hook payloads.
   *
   * Reads the in-memory catalog snapshot only: PreToolUse and PostToolUse build
   * a payload around every tool call, so refreshing the catalog here would put
   * a remote models.list on the tool-call critical path. When the snapshot has
   * no entry for the key, the key itself is the fallback — hooks still receive
   * a model identifier instead of a missing field.
   *
   * 日本語
   * フックのペイロードに載せる model フィールドの値を解決する。
   *
   * メモリ上のカタログのスナップショットだけを読む。PreToolUse と PostToolUse は毎回のツール呼び出しで
   * ペイロードを組み立てるので、ここでカタログを更新するとリモートの models.list 呼び出しが
   * ツール呼び出しのクリティカルパスに入ってしまう。スナップショットにそのキーのエントリが無い場合は
   * キーそのものをフォールバックとして使い、フィールドが欠けるのではなく何らかのモデル識別子を
   * フックが受け取れるようにする。
   * 【補足】キーの完全一致 → 大文字小文字を無視した一致の順で探し、表示名（displayName）を返す。
   */
  private async resolveModelName(model?: string): Promise<string | undefined> {
    if (!model) return undefined;
    const models = await this.context.config
      .getModelProviderManager()
      .listModels({ cachedOnly: true });
    const entry =
      models.find((candidate) => candidate.key === model) ??
      models.find(
        (candidate) => candidate.key.toLowerCase() === model.toLowerCase(),
      );
    return entry?.displayName?.trim() || model;
  }

  /**
   * Create base hook input with common fields
   *
   * 日本語
   * 共通フィールドを持つフック入力の土台を作る。
   * 【補足】外部コマンドフックには、これが JSON として stdin で渡される。主なフィールド:
   * session_id（セッション ID）、transcript_path（会話記録ファイルのパス）、cwd（作業ディレクトリ）、
   * hook_event_name（イベント名）、workspace_dirs（ワークスペースのディレクトリ一覧）、model（任意）。
   */
  private async createCoreBaseInput(
    eventName: HookEventName,
    model?: string,
  ): Promise<HookInput> {
    const modelName = await this.resolveModelName(model);
    return {
      session_id: this.context.config.getSessionId(),
      transcript_path: this.context.config.getActiveSessionTranscriptPath(),
      cwd: this.context.config.getWorkingDir(),
      hook_event_name: eventName,
      workspace_dirs: this.context.config.getWorkspaceContext().getDirectories(),
      ...(modelName && { model: modelName }),
    };
  }

  // 【補足】ほとんどのイベントで使う入力の土台。共通フィールドに加え、現在の権限モード（permission_mode）と、
  // サブエージェント内で実行中なら agent_id / agent_type を付ける。
  // `as HookInput['permission_mode']` はインデックスアクセス型（型の一部のフィールド型を取り出す）へのキャスト。
  private async createBaseInput(
    eventName: HookEventName,
    model?: string,
  ): Promise<HookInput> {
    const agentCtx = getAgentContext();
    return {
      ...(await this.createCoreBaseInput(eventName, model)),
      permission_mode:
        this.context.config.getPermissionMode() as HookInput['permission_mode'],
      ...(agentCtx && {
        agent_id: agentCtx.agentId,
        agent_type: agentCtx.agentType,
      }),
    };
  }

  /**
   * Upstream PreCompact / PostCompact payloads carry only the core common
   * keys — no `permission_mode`, no `agent_id`/`agent_type` — even when
   * compaction fires from a subagent context. Keep parity by skipping
   * createBaseInput's extras.
   *
   * 日本語
   * 上流（Claude Code）の PreCompact / PostCompact ペイロードは、圧縮がサブエージェントのコンテキストから
   * 発火した場合でも、中核の共通キーだけを持つ（`permission_mode` も `agent_id`/`agent_type` も無い）。
   * 互換性を保つため、createBaseInput が追加するフィールドを省く。
   * 【補足】cwd は Config の作業ディレクトリではなく、utils/Shell.js の getCwd()（シェルの現在ディレクトリ）で上書きする。
   */
  private async createCompactBaseInput(
    eventName: HookEventName,
    model?: string,
  ): Promise<HookInput> {
    return {
      ...(await this.createCoreBaseInput(eventName, model)),
      cwd: getCwd(),
    };
  }

  /**
   * Log hook execution for observability
   *
   * 日本語
   * 観測（observability）のためにフックの実行結果をログに記録する。
   * 【補足】失敗があれば warn、全成功なら debug レベル。失敗は「ブロック（終了コード 2）」と
   * 「非ブロッキング（それ以外）」に分けて出力し、さらに各失敗フックの stdout/stderr（各 4096 文字まで）も残す。
   * correlation 引数は現状この関数内では使われていない。
   */
  private logHookExecution(
    eventName: HookEventName,
    input: HookInput,
    results: HookExecutionResult[],
    aggregated: AggregatedHookResult,
    correlation: HookRequestAttribution,
  ): void {
    const failedHooks = results.filter((r) => !r.success);
    const successCount = results.length - failedHooks.length;
    const errorCount = failedHooks.length;

    if (errorCount > 0) {
      // Only exit code 2 represents an explicit hook policy decision (deny/block).
      // All other failures (exit 1, spawn errors, timeouts) are non-blocking.
      // 明示的なフックのポリシー判定（deny/block）を表すのは終了コード 2 だけ。
      // それ以外の失敗（終了コード 1、プロセス起動エラー、タイムアウト）はすべて非ブロッキング。
      const nonBlockingHooks = failedHooks.filter(
        (r) => r.exitCode !== EXIT_CODE_BLOCK,
      );
      const blockingFailedHooks = failedHooks.filter(
        (r) => r.exitCode === EXIT_CODE_BLOCK,
      );

      const failedNames = failedHooks
        .map((r) => getHookDisplayText(r.hookConfig))
        .join(', ');

      runLogger.warn(
        `Hook execution for ${eventName}: ${successCount} succeeded, ${errorCount} failed (${failedNames}), ` +
          `total duration: ${aggregated.totalDuration}ms`,
      );

      if (blockingFailedHooks.length > 0) {
        const blockingFailedNames = blockingFailedHooks
          .map((r) => getHookDisplayText(r.hookConfig))
          .join(', ');
        const details = blockingFailedHooks
          .map((r) => {
            const name = getHookDisplayText(r.hookConfig);
            const parts = [`  ${name}: ${String(r.error ?? 'unknown error')}`];
            if (r.exitCode !== undefined) parts.push(`exit code ${r.exitCode}`);
            if (r.stderr) parts.push(`stderr: ${r.stderr.slice(0, 1024)}`);
            return parts.join(', ');
          })
          .join('\n');
        runLogger.warn(
          `Blocking hook failure(s) [${blockingFailedNames}] for ${eventName}:\n${details}`,
        );
      }

      if (nonBlockingHooks.length > 0) {
        const nonBlockingNames = nonBlockingHooks
          .map((r) => getHookDisplayText(r.hookConfig))
          .join(', ');
        runLogger.warn(
          `Non-blocking hook error(s) for ${eventName}: [${nonBlockingNames}] exited with non-zero code. Continuing execution.`,
        );
      }

      // Log stdout/stderr for all failed hooks so users can diagnose failures
      // ユーザーが失敗原因を調べられるよう、失敗したすべてのフックの stdout/stderr をログに残す
      for (const r of failedHooks) {
        const name = getHookDisplayText(r.hookConfig);
        if (r.stdout) {
          runLogger.warn(`Hook [${name}] stdout:\n${r.stdout.slice(0, 4096)}`);
        }
        if (r.stderr) {
          runLogger.warn(`Hook [${name}] stderr:\n${r.stderr.slice(0, 4096)}`);
        }
      }
    } else {
      runLogger.debug(
        `Hook execution for ${eventName}: ${successCount} hooks executed successfully, ` +
          `total duration: ${aggregated.totalDuration}ms`,
      );
    }

    // Log individual errors
    // 個々のエラーをログに残す
    for (const error of aggregated.errors) {
      runLogger.warn(`Hook execution error: ${error.message}`);
    }
  }

  /**
   * Process common hook output fields centrally.
   * Note: additionalContext is pushed explicitly at each call site to avoid ALS issues.
   *
   * 日本語
   * フック出力の共通フィールドを 1 か所でまとめて処理する。
   * 注意: additionalContext は、ALS（AsyncLocalStorage）の問題を避けるため、各呼び出し箇所で明示的に追加する。
   * 【補足】現状はデバッグログ出力のみで、systemMessage の表示や停止処理そのものは行わない
   * （表示は添付経由、停止判定は呼び出し側が finalOutput を見て行う）。
   */
  private processCommonHookOutputFields(
    aggregated: AggregatedHookResult,
    _eventName: HookEventName,
  ): void {
    if (!aggregated.finalOutput) {
      return;
    }

    const systemMessage = aggregated.finalOutput.systemMessage;
    if (systemMessage && !aggregated.finalOutput.suppressOutput) {
      runLogger.debug(`Hook system message: ${systemMessage}`);
    }

    if (aggregated.finalOutput.shouldStopExecution()) {
      const stopReason = aggregated.finalOutput.getEffectiveReason();
      runLogger.debug(`Hook requested to stop execution: ${stopReason}`);
    }
  }

}
