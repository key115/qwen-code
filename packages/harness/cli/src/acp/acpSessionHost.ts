/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * ACP 会话的 `ThreadHost` 适配器与会话级协议状态。
 *
 * 会话生命周期、ACP 方法路由、认证与存储都在 `AcpServer`；本文件只做两件事：
 * `ThreadEvent` → ACP `session/update`，以及 ACP 反向请求 → `ThreadHostRequests`。
 * 与 `sdk/handlers/session/sessionHost.ts` 同层，不持有会话实现。
 *
 * 日本語
 * ACP セッション用の `ThreadHost` アダプターと、セッション単位のプロトコル状態。
 *
 * セッションのライフサイクル、ACP メソッドのルーティング、認証、ストレージはすべて `AcpServer` にある。
 * このファイルが行うのは 2 つだけ: `ThreadEvent` → ACP の `session/update` 通知への変換と、
 * ACP の逆方向リクエスト（エージェント → クライアント）→ `ThreadHostRequests` への対応付け。
 * `sdk/handlers/session/sessionHost.ts` と同じ層にあり、セッションの実装そのものは持たない。
 */
// 【補足】このファイルの役割: ThreadManager（会話エンジン）が発行するイベントを、ACP クライアント
// （エディタ）向けの通知に「投影（projection）」するアダプター。
// - acpServer.ts の createSessionState() が createAcpSessionHost() を呼び、セッションごとに 1 つ作る。
// - ThreadManager → host.onEvent()（ThreadEvent）→ handleEvent() → sendUpdate() で
//   agent_message_chunk（本文の断片）、agent_thought_chunk（思考）、tool_call（ツール呼び出し）、plan などを送る。
// - 逆方向: ツール実行の許可確認（requestPermission）、AskUserQuestion の質問（elicitation）などを
//   ThreadHostRequests として ThreadManager に提供する。
// - prompt() の応答（stopReason・トークン使用量）は AcpPendingCommand で 1 ターン単位に管理する。

import { randomUUID } from 'node:crypto';
import * as acp from '@agentclientprotocol/sdk';
import {
  BRAND_PROTOCOL_NAMESPACE,
  ASK_USER_TOOL_NAME,
  EXIT_PLAN_MODE_TOOL_NAME,
  ROOT_TOOL_CALL_SCOPE_ID,
  TASK_MUTATION_TOOL_NAMES,
  ToolConfirmationOutcome,
  WRITE_TODOS_TOOL_NAME,
  getErrorMessage,
  getErrorStatus,
  isAbortError,
  isInternalTask,
  normalizePermissionMode,
  rememberApproval,
  runLogger,
  type Config,
  type Message,
  type SerializableConfirmationDetails,
  type SDKMessage,
} from '@qwen-code/core';
import { z } from 'zod';
import { getAcpErrorMessage } from './acpErrors.js';
import {
  RequestPermissionResponseSchema,
  buildAcpPermissionContent,
  buildAskUserElicitationRequest,
  buildAskUserPayloadFromElicitation,
  buildAvailableModes,
  supportsFormElicitation,
  toAcpAvailableCommand,
  toPermissionOptions,
  type AcpModelAdapter,
} from './acpSupport.js';
import {
  isCommandAvailableInAcp,
  toAcpSupportedCommand,
  type AcpSupportedCommand,
} from './commandAvailability.js';
import { replayAcpHistory } from './acpHistory.js';
import { todosToPlanEntries } from './planProjection.js';
import { projectToolCall, toAcpToolKind } from './toolProjection.js';
import { AcpToolCallPublisher } from './toolCallPublisher.js';
import { createNonInteractiveCommandService } from '../nonInteractiveCliCommands.js';
import type {
  ThreadCallContext,
  ThreadCanUseToolHandler,
  ThreadEvent,
  ThreadHost,
  ThreadHostRequests,
  ThreadNotice,
  ThreadReverseRequestOptions,
} from '../thread-manager/thread-session/contract/hostContext.js';

// 【補足】応答待ちの 1 コマンド（＝ 1 回の session/prompt、または内部の続行ターン）を表す。
// resolve/reject は prompt() が返す Promise を完了させるための関数（Promise の外から完了させるパターン）。
// ターン中に集計したトークン使用量（usage*）や、モデルごとの使用量（modelUsage）を保持し、
// ターン終了時に PromptResponse の usage として返す。
export type AcpPendingCommand = {
  readonly uuid: string;
  readonly resolve: (response: acp.PromptResponse) => void;
  readonly reject: (error: unknown) => void;
  /** 内部续跑轮（任务通知、goal kickoff 等）没有 `session/prompt` 在等回包。 （内部の続行ターン（タスク通知や goal の開始など）では、応答を待っている `session/prompt` が存在しない） */
  readonly background: boolean;
  readonly commandText: string | undefined;
  usageInputTokens: number;
  usageOutputTokens: number;
  usageCacheReadTokens: number;
  usageCacheCreationTokens: number;
  modelUsage: Map<
    string,
    { input: number; output: number; cacheRead: number; cacheCreation: number }
  >;
  result?: SDKMessage;
  /** 中途消费的命令共享当轮终态，但不接管输出或重复记账用量。 （実行中のターンの途中で取り込まれたコマンドは、そのターンの最終状態を共有するが、出力を引き継いだり使用量を二重計上したりはしない。値は取り込み先ターンの uuid） */
  turnCommandUuid?: string;
  recordedUserMessageId?: string;
  started: boolean;
  finalized: boolean;
  slashStateSynced: boolean;
};

// 【補足】ACP セッション 1 つ分の可変状態。acpServer.ts の sessions マップに保持される。
// - updateChain / eventChain: 送信やイベント処理を Promise チェーンで直列化し、通知の順序を保証する。
// - pendingCommands / activeCommandUuid: 応答待ちコマンドと、現在出力を受け持つコマンド。
// - toolPublisher: 現在ターンのツール呼び出しを tool_call / tool_call_update 通知に変換する担当。
// - modes / models / configOptions: クライアントに見せる権限モード・モデル・設定項目の一覧と現在値。
export interface AcpSessionState {
  readonly sessionId: string;
  readonly cwd: string;
  readonly clientCapabilities: acp.ClientCapabilities | undefined;
  readonly mcpServers: readonly acp.McpServer[];
  readonly additionalDirectories: readonly string[];
  readonly abortController: AbortController;
  readonly modelAdapter: AcpModelAdapter;
  host: AcpSessionHost;
  callContext: ThreadCallContext;
  updateChain: Promise<void>;
  eventChain: Promise<void>;
  readonly pendingCommands: Map<string, AcpPendingCommand>;
  activeCommandUuid: string | undefined;
  toolPublisher: AcpToolCallPublisher | undefined;
  readonly toolCallNames: Map<string, string>;
  readonly permissionToolCallIds: Set<string>;
  modes: acp.SessionModeState;
  models: acp.SessionModelState;
  configOptions: acp.SessionConfigOption[];
  modelStateRevision: number;
  disposed: boolean;
  /** `session/new` / `session/load` 的回包发出后才向客户端推送增量通知。 （`session/new` / `session/load` の応答を返した後でのみ、クライアントへ差分通知を送る。そのためのフラグ） */
  active: boolean;
}

// 【補足】beginPrompt() が返すハンドル。promise はターン完了で解決し、fail() は投入自体の失敗時に使う。
export interface AcpPromptHandle {
  readonly promise: Promise<acp.PromptResponse>;
  fail(error: unknown): void;
}

// 【補足】ThreadHost（ThreadManager が要求するホストのインターフェース）に、AcpServer から使う
// ACP 固有の操作（プロンプト開始、キャンセル、履歴再送、コマンド一覧送信など）を加えたもの。
// TS の interface の extends は Java と同様にメンバーを継承する。
export interface AcpSessionHost extends ThreadHost {
  beginPrompt(uuid: string, commandText: string | undefined): AcpPromptHandle;
  cancelPendingPrompts(): Promise<void>;
  dispose(): Promise<void>;
  replayHistory(messages: readonly Message[]): Promise<void>;
  sendAvailableCommands(): Promise<void>;
  sendDirectText(text: string): Promise<acp.PromptResponse>;
}

export interface CreateAcpSessionHostParams {
  readonly sessionId: string;
  readonly cwd: string;
  readonly clientCapabilities: acp.ClientCapabilities | undefined;
  readonly mcpServers: readonly acp.McpServer[];
  readonly additionalDirectories: readonly string[];
  readonly modelAdapter: AcpModelAdapter;
  readonly connection: acp.AgentSideConnection;
  readonly ensureAuthReady: () => Promise<void>;
  readonly prepareInference?: ThreadHostRequests['prepareInference'];
  readonly resolveConfig: (sessionId: string) => Config;
  readonly setModeForExitPlan: (
    sessionId: string,
    modeId: string,
  ) => Promise<void>;
}

// 【補足】セッション状態とホストを生成するファクトリ。クラスではなくクロージャ（内部関数が state や params を
// 捕捉する）で実装されている。host と callContext は相互参照のため、いったん
// `undefined as unknown as …`（型チェックを回避する二重キャスト）で仮置きし、関数の最後で設定する。
export function createAcpSessionHost(params: CreateAcpSessionHostParams): {
  state: AcpSessionState;
  host: AcpSessionHost;
} {
  const state: AcpSessionState = {
    sessionId: params.sessionId,
    cwd: params.cwd,
    clientCapabilities: params.clientCapabilities,
    mcpServers: params.mcpServers,
    additionalDirectories: params.additionalDirectories,
    abortController: new AbortController(),
    modelAdapter: params.modelAdapter,
    host: undefined as unknown as AcpSessionHost,
    callContext: undefined as unknown as ThreadCallContext,
    updateChain: Promise.resolve(),
    eventChain: Promise.resolve(),
    pendingCommands: new Map(),
    activeCommandUuid: undefined,
    toolPublisher: undefined,
    toolCallNames: new Map(),
    permissionToolCallIds: new Set(),
    modes: { availableModes: buildAvailableModes(), currentModeId: 'default' },
    models: { availableModels: [], currentModelId: 'auto' },
    configOptions: [],
    modelStateRevision: 0,
    disposed: false,
    active: false,
  };

  const config = (): Config => params.resolveConfig(state.sessionId);

  async function sendUpdate(update: acp.SessionUpdate): Promise<void> {
    await sendSessionUpdate(state, params.connection, update);
  }

  async function sendPlanUpdate(input: unknown): Promise<void> {
    const entries = todosToPlanEntries(input);
    if (!entries) {
      return;
    }
    await sendUpdate({ sessionUpdate: 'plan', entries });
  }

  // 【補足】ThreadManager からのイベントを eventChain に繋ぎ、1 件ずつ順番に処理する。
  // 処理中の例外はログに出すだけで、チェーンが止まらないようにしている。
  function enqueueEvent(event: ThreadEvent): void {
    state.eventChain = state.eventChain
      .then(() => handleEvent(event))
      .catch((error: unknown) => {
        runLogger.warn('[acp] session event projection failed', {
          sessionId: state.sessionId,
          kind: event.kind,
          error: getErrorMessage(error),
        });
      });
  }

  async function handleEvent(event: ThreadEvent): Promise<void> {
    switch (event.kind) {
      case 'threadMessage':
        await handleThreadMessage(event.message);
        return;
      case 'commandLifecycle':
        await handleCommandLifecycle(event.commandUuid, event.state);
        return;
      case 'notice':
        await handleNotice(event.notice);
        return;
      case 'turnFailed': {
        const pending = activePendingCommand();
        if (pending) {
          // 后台轮没有自己的 prompt 回包，但中途消费的真实 prompt 仍须报错。
          // バックグラウンドのターンには自身の prompt 応答は無いが、途中で取り込まれた本物の prompt には
          // エラーを返す必要がある。
          for (const command of pendingTurnCommands(pending).reverse()) {
            if (command.background) {
              await finishBackgroundTurn(command);
            } else {
              await rejectPending(command, event.error);
            }
          }
        }
        return;
      }
      case 'messageReplay': {
        const pending = state.pendingCommands.get(event.commandUuid);
        if (pending) {
          pending.recordedUserMessageId = event.commandUuid;
          return;
        }
        // 合成消息的回显是内部续跑轮唯一的开始信号：会话在模型调用前发出它，
        // 该轮随后产出的帧同样要投影给客户端，否则子代理完成后外部客户端会停摆。
        // 合成メッセージ（システムが生成したユーザーメッセージ）のエコーは、内部の続行ターンの唯一の開始合図。
        // セッションはモデル呼び出し前にこれを発行する。そのターンが後で出すフレームもクライアントに
        // 投影する必要があり、そうしないとサブエージェント完了後に外部クライアント側が止まってしまう。
        const inbound = event.message as { isSynthetic?: boolean } | undefined;
        if (inbound?.isSynthetic === true) {
          startBackgroundTurn(event.commandUuid);
        }
        return;
      }
      case 'sessionSnapshot':
      case 'transcriptMirror':
        return;
      default:
        return;
    }
  }

  // 【補足】コマンドの状態遷移（queued → started → completed/cancelled/discarded）を処理する。
  // started: 既に別のコマンドが実行中なら、そのターンに取り込まれた扱い（turnCommandUuid を設定）。
  //          そうでなければ自分をアクティブにし、ツール呼び出し通知用の publisher を作る。
  // 終了系: 同じターンに属するコマンドすべてを完了またはキャンセルとして応答する。
  async function handleCommandLifecycle(
    commandUuid: string,
    lifecycle: 'queued' | 'started' | 'completed' | 'cancelled' | 'discarded',
  ): Promise<void> {
    const pending = state.pendingCommands.get(commandUuid);
    if (!pending) {
      return;
    }
    if (lifecycle === 'started') {
      const active = activePendingCommand();
      pending.started = true;
      if (active && active !== pending) {
        pending.turnCommandUuid = active.uuid;
        return;
      }
      state.activeCommandUuid = commandUuid;
      state.toolPublisher = new AcpToolCallPublisher(
        config().toolCallSnapshots,
        ROOT_TOOL_CALL_SCOPE_ID,
        commandUuid,
        supportsTerminalOutput(),
        (update) => sendUpdate(update),
      );
      return;
    }
    // 引擎的中途命令终态先于当轮 result；等主命令收尾才能正确映射拒绝、限额和错误。
    // エンジンでは、途中で取り込まれたコマンドの終了状態がそのターンの result より先に届く。
    // 拒否・上限到達・エラーを正しく対応付けるには、主コマンドの終了まで待つ必要がある。
    if (pending.turnCommandUuid) return;
    if (
      lifecycle === 'completed' ||
      lifecycle === 'cancelled' ||
      lifecycle === 'discarded'
    ) {
      for (const command of pendingTurnCommands(pending)) {
        command.result = pending.result;
        if (lifecycle === 'completed') {
          await completePending(command);
        } else {
          await resolveCancelled(command);
        }
      }
    }
  }

  function pendingTurnCommands(
    pending: AcpPendingCommand,
  ): AcpPendingCommand[] {
    return [
      pending,
      ...[...state.pendingCommands.values()].filter(
        (command) => command.turnCommandUuid === pending.uuid,
      ),
    ];
  }

  // 【補足】SDK 形式のメッセージを種類ごとに振り分ける。
  // stream_event = モデル出力のストリーミング差分、assistant = 確定したアシスタント応答（使用量・ツール呼び出し）、
  // user = ツール結果など、result = ターンの最終結果。アクティブなコマンドが無ければ何も送らない。
  async function handleThreadMessage(message: SDKMessage): Promise<void> {
    if (message.type === 'command_lifecycle') {
      await handleCommandLifecycle(message.command_uuid, message.state);
      return;
    }
    if (message.type === 'user' && message.uuid) {
      const replayed = state.pendingCommands.get(message.uuid);
      if (replayed) replayed.recordedUserMessageId = message.uuid;
    }
    const pending = activePendingCommand();
    if (!pending) {
      return;
    }

    if (message.type === 'stream_event') {
      await dispatchStreamEvent(message);
    } else if (message.type === 'assistant') {
      await dispatchAssistant(message, pending);
    } else if (message.type === 'user') {
      await dispatchUser(message);
    } else if (message.type === 'result') {
      pending.result = message;
      try {
        await dispatchResultOutput(message, pending);
      } finally {
        if (pending.background) {
          await finishBackgroundTurn(pending);
        }
      }
    }
  }

  /**
   * 内部续跑轮没有 `session/prompt` 在等回包，但它的帧属于同一条 ACP 会话流。
   * 用合成消息回显的 uuid 建一个只投影、不 resolve 的归属，子代理完成/目标 kickoff
   * 等后续轮次才能继续以 `session/update` 到达客户端。
   *
   * 日本語
   * 内部の続行ターンには応答を待つ `session/prompt` が無いが、そのフレームは同じ ACP セッションの流れに属する。
   * 合成メッセージのエコーの uuid で「投影のみ行い resolve はしない」帰属先を作ることで、
   * サブエージェント完了や goal 開始などの後続ターンも `session/update` としてクライアントに届くようになる。
   */
  function startBackgroundTurn(commandUuid: string): void {
    if (state.disposed || !state.active) return;
    if (state.pendingCommands.has(commandUuid)) return;
    if (activePendingCommand()) return;
    const pending: AcpPendingCommand = {
      uuid: commandUuid,
      resolve: () => {},
      reject: () => {},
      background: true,
      commandText: undefined,
      usageInputTokens: 0,
      usageOutputTokens: 0,
      usageCacheReadTokens: 0,
      usageCacheCreationTokens: 0,
      modelUsage: new Map(),
      started: true,
      finalized: false,
      slashStateSynced: true,
    };
    state.pendingCommands.set(commandUuid, pending);
    state.activeCommandUuid = commandUuid;
    state.toolPublisher = new AcpToolCallPublisher(
      config().toolCallSnapshots,
      ROOT_TOOL_CALL_SCOPE_ID,
      commandUuid,
      supportsTerminalOutput(),
      (update) => sendUpdate(update),
    );
  }

  async function finishBackgroundTurn(
    pending: AcpPendingCommand,
  ): Promise<void> {
    if (pending.finalized) return;
    pending.finalized = true;
    state.pendingCommands.delete(pending.uuid);
    if (state.activeCommandUuid === pending.uuid) {
      state.activeCommandUuid = undefined;
    }
    await flushToolPublisher();
    for (const command of pendingTurnCommands(pending).slice(1)) {
      command.result = pending.result;
      if (pending.result) {
        await completePending(command);
      } else {
        await resolveCancelled(command);
      }
    }
  }

  // 【補足】スラッシュコマンド（例: /model, /approval-mode）はモードやモデルを変えうるため、
  // ターン終了時に一度だけ ACP 状態を再計算し、現在モードと設定項目をクライアントへ通知し直す。
  async function syncSlashCommandState(
    pending: AcpPendingCommand,
  ): Promise<void> {
    if (!pending.commandText?.startsWith('/') || pending.slashStateSynced) {
      return;
    }
    pending.slashStateSynced = true;
    const { modeChanged } = await refreshAcpSessionState(state, config());
    if (modeChanged) {
      await sendUpdate({
        sessionUpdate: 'current_mode_update',
        currentModeId: state.modes.currentModeId,
      });
    }
    await sendUpdate({
      sessionUpdate: 'config_option_update',
      configOptions: state.configOptions,
    });
  }

  // 【補足】ターン最終結果のうち、ストリームで流れなかった内容を補って送る。
  // - モデルを呼ばずに完了（num_turns === 0、例: スラッシュコマンドの結果テキスト）→ 本文として送る。
  // - 実行中エラー（拒否 refusal 以外）→ `[Error] …` として送る（スラッシュコマンド失敗時は除く）。
  // - ツールループの最大ターン数到達 → 警告文を送る。
  async function dispatchResultOutput(
    message: SDKMessage,
    pending: AcpPendingCommand,
  ): Promise<void> {
    await syncSlashCommandState(pending);
    const result = message as {
      subtype?: string;
      stop_reason?: string;
      num_turns?: number;
      result?: string;
      errors?: string[];
    };
    if (
      result.subtype === 'success' &&
      result.num_turns === 0 &&
      typeof result.result === 'string' &&
      result.result.trim()
    ) {
      await sendUpdate({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: result.result },
      });
    } else if (
      result.subtype === 'error_during_execution' &&
      result.stop_reason !== 'refusal'
    ) {
      const errors = result.errors ?? [];
      if (errors.length > 0 && !isSlashCommandFailure(pending)) {
        await sendUpdate({
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: `[Error] ${errors.join('; ')}` },
        });
      }
    } else if (result.subtype === 'error_max_turns') {
      await sendUpdate({
        sessionUpdate: 'agent_message_chunk',
        content: {
          type: 'text',
          text: '[Warning] Maximum number of tool-loop turns reached. You can continue with a new message.',
        },
      });
    }
  }

  // 【補足】LLM ストリーミングの差分イベント（Anthropic 形式の content_block_delta）を ACP 通知に変換する。
  // text_delta → agent_message_chunk（回答本文）、thinking_delta → agent_thought_chunk（思考過程）。
  async function dispatchStreamEvent(message: SDKMessage): Promise<void> {
    const sseEvent = (message as { event?: unknown }).event as
      | {
          type?: string;
          delta?: { type?: string; text?: string; thinking?: string };
        }
      | undefined;
    if (sseEvent?.type !== 'content_block_delta' || !sseEvent.delta) {
      return;
    }
    if (sseEvent.delta.type === 'text_delta' && sseEvent.delta.text) {
      await sendUpdate({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: sseEvent.delta.text },
      });
    } else if (
      sseEvent.delta.type === 'thinking_delta' &&
      sseEvent.delta.thinking
    ) {
      await sendUpdate({
        sessionUpdate: 'agent_thought_chunk',
        content: { type: 'text', text: sseEvent.delta.thinking },
      });
    }
  }

  // 【補足】確定したアシスタントメッセージを処理する。トークン使用量を合計とモデル別に加算し、
  // 続く処理でコンテンツ中のツール呼び出し（tool_use）を tool_call 通知として送る。
  async function dispatchAssistant(
    message: SDKMessage,
    pending: AcpPendingCommand,
  ): Promise<void> {
    const assistant = message as {
      message?: {
        content?: unknown[];
        usage?: {
          input_tokens?: number;
          output_tokens?: number;
          cache_read_input_tokens?: number;
          cache_creation_input_tokens?: number;
        };
        model?: string;
      };
    };
    const usage = assistant.message?.usage;
    if (usage) {
      const input = usage.input_tokens ?? 0;
      const output = usage.output_tokens ?? 0;
      const cacheRead = usage.cache_read_input_tokens ?? 0;
      const cacheCreation = usage.cache_creation_input_tokens ?? 0;
      pending.usageInputTokens += input;
      pending.usageOutputTokens += output;
      pending.usageCacheReadTokens += cacheRead;
      pending.usageCacheCreationTokens += cacheCreation;
      const modelName = assistant.message?.model ?? 'unknown';
      const existing = pending.modelUsage.get(modelName) ?? {
        input: 0,
        output: 0,
        cacheRead: 0,
        cacheCreation: 0,
      };
      existing.input += input;
      existing.output += output;
      existing.cacheRead += cacheRead;
      existing.cacheCreation += cacheCreation;
      pending.modelUsage.set(modelName, existing);
    }

    const content = assistant.message?.content;
    if (!Array.isArray(content)) {
      return;
    }
    const sessionConfig = config();
    for (const block of content) {
      if (
        !block ||
        typeof block !== 'object' ||
        (block as { type?: string }).type !== 'tool_use'
      ) {
        continue;
      }
      const toolBlock = block as { id: string; name: string; input: unknown };
      state.toolCallNames.set(toolBlock.id, toolBlock.name);
      // 【補足】許可確認（canUseTool）で既にクライアントへ通知済みのツール呼び出しは、重複して宣言しない。
      // WriteTodos ツールの場合は、TODO リストを ACP の plan 通知としても送る。
      if (state.permissionToolCallIds.has(toolBlock.id)) {
        continue;
      }
      const tool = sessionConfig.getToolRegistry().getTool(toolBlock.name);
      await state.toolPublisher?.declare(
        projectToolCall({
          toolCallId: toolBlock.id,
          name: toolBlock.name,
          input: toolBlock.input,
          kind: tool?.kind,
          status: 'pending',
          supportsTerminalOutput: supportsTerminalOutput(),
        }),
        toolBlock.name,
      );
      if (toolBlock.name === WRITE_TODOS_TOOL_NAME) {
        await sendPlanUpdate(toolBlock.input);
      }
    }
  }

  // 【補足】user メッセージ中の tool_result（ツール実行結果）を tool_call_update 通知として送る。
  // タスク変更系ツールが成功した場合は、タスクストアの一覧（内部タスクを除く）を plan 通知として送り直す。
  async function dispatchUser(message: SDKMessage): Promise<void> {
    const content = (message as { message?: { content?: unknown[] } }).message
      ?.content;
    if (!Array.isArray(content)) {
      return;
    }
    const sessionConfig = config();
    for (const block of content) {
      if (
        !block ||
        typeof block !== 'object' ||
        (block as { type?: string }).type !== 'tool_result'
      ) {
        continue;
      }
      const toolResult = block as {
        tool_use_id?: string;
        content?: string | unknown[];
        is_error?: boolean;
      };
      const toolName = toolResult.tool_use_id
        ? state.toolCallNames.get(toolResult.tool_use_id)
        : undefined;
      if (toolResult.tool_use_id) {
        state.toolCallNames.delete(toolResult.tool_use_id);
        state.permissionToolCallIds.delete(toolResult.tool_use_id);
      }
      await state.toolPublisher?.result({
        toolCallId: toolResult.tool_use_id ?? '',
        name: toolName,
        content: toolResult.content,
        isError: toolResult.is_error,
        supportsTerminalOutput: supportsTerminalOutput(),
      });
      if (
        !toolResult.is_error &&
        toolName !== undefined &&
        TASK_MUTATION_TOOL_NAMES.has(toolName) &&
        sessionConfig.isTasksEnabled()
      ) {
        const tasks = await sessionConfig.getTaskStore().listTasks();
        await sendPlanUpdate({
          todos: tasks
            .filter((task) => !isInternalTask(task))
            .map((task) => ({
              description: `#${task.id} ${task.subject}`,
              status: task.status,
            })),
        });
      }
    }
  }

  // 【補足】コマンド完了時に prompt() の Promise を解決する。finalized フラグで二重完了を防ぐ。
  // ownsTurn（このコマンドがターンの出力を担当していたか）が true のときだけ、ツール通知を flush する。
  // 対話専用のスラッシュコマンドが失敗した場合は、「ACP では未対応」の案内文を返して end_turn で終える。
  async function completePending(pending: AcpPendingCommand): Promise<void> {
    if (pending.finalized) {
      return;
    }
    pending.finalized = true;
    state.pendingCommands.delete(pending.uuid);
    const ownsTurn = state.activeCommandUuid === pending.uuid;
    if (ownsTurn) {
      state.activeCommandUuid = undefined;
    }
    await syncSlashCommandState(pending);
    const result = pending.result as
      | {
          subtype?: string;
          stop_reason?: string;
          num_turns?: number;
          errors?: string[];
          usage?: {
            input_tokens?: number;
            output_tokens?: number;
            cache_read_input_tokens?: number;
            cache_creation_input_tokens?: number;
          };
          modelUsage?: Record<string, unknown>;
        }
      | undefined;

    if (
      result?.subtype === 'error_during_execution' &&
      isSlashCommandFailure(pending)
    ) {
      if (ownsTurn) await flushToolPublisher();
      await sendDirectText(
        unsupportedInteractiveCommandMessage(pending.commandText),
      );
      pending.resolve({ stopReason: 'end_turn' });
      return;
    }

    let response: acp.PromptResponse;
    try {
      response = buildPromptResponse(pending, result);
    } catch (error) {
      if (ownsTurn) await flushToolPublisher();
      pending.reject(error);
      return;
    }
    if (ownsTurn) await flushToolPublisher();
    pending.resolve(response);
  }

  // 【補足】ターン結果から ACP の PromptResponse を組み立てる。
  // 1. result に最終的な使用量があれば、ストリーム中の累計より優先して採用する（取り込まれたコマンドは除く）。
  // 2. 終了理由の対応: refusal → 'refusal'、中断（Operation aborted）→ 'cancelled'、
  //    その他の実行エラー → RequestError(500) を投げる、予算超過 → 429、最大ターン → 'max_turn_requests'。
  // 3. usage と、拡張情報 _meta.quota（モデル別使用量）を付けて返す。
  function buildPromptResponse(
    pending: AcpPendingCommand,
    result:
      | {
          subtype?: string;
          stop_reason?: string;
          num_turns?: number;
          errors?: string[];
          usage?: {
            input_tokens?: number;
            output_tokens?: number;
            cache_read_input_tokens?: number;
            cache_creation_input_tokens?: number;
          };
          modelUsage?: Record<string, unknown>;
        }
      | undefined,
  ): acp.PromptResponse {
    let endReason: acp.StopReason = 'end_turn';
    if (result) {
      if (result.usage && !pending.turnCommandUuid) {
        pending.usageInputTokens =
          result.usage.input_tokens ?? pending.usageInputTokens;
        pending.usageOutputTokens =
          result.usage.output_tokens ?? pending.usageOutputTokens;
        pending.usageCacheReadTokens =
          result.usage.cache_read_input_tokens ?? pending.usageCacheReadTokens;
        pending.usageCacheCreationTokens =
          result.usage.cache_creation_input_tokens ??
          pending.usageCacheCreationTokens;
      }
      if (result.modelUsage && !pending.turnCommandUuid) {
        pending.modelUsage.clear();
        for (const [modelName, counts] of Object.entries(result.modelUsage)) {
          if (!counts || typeof counts !== 'object') {
            continue;
          }
          const usageCounts = counts as {
            inputTokens?: number;
            outputTokens?: number;
            cacheReadInputTokens?: number;
            cacheCreationInputTokens?: number;
          };
          pending.modelUsage.set(modelName, {
            input: usageCounts.inputTokens ?? 0,
            output: usageCounts.outputTokens ?? 0,
            cacheRead: usageCounts.cacheReadInputTokens ?? 0,
            cacheCreation: usageCounts.cacheCreationInputTokens ?? 0,
          });
        }
      }

      if (result.stop_reason === 'refusal') {
        endReason = 'refusal';
      } else if (result.subtype === 'error_during_execution') {
        const errors = Array.isArray(result.errors) ? result.errors : [];
        const message = errors.join('; ') || 'Unknown execution error';
        if (message.includes('Operation aborted')) {
          endReason = 'cancelled';
        } else {
          throw new acp.RequestError(500, message);
        }
      } else if (result.subtype === 'error_max_budget_usd') {
        throw new acp.RequestError(429, 'Maximum budget exceeded.');
      } else if (result.subtype === 'error_max_turns') {
        endReason = 'max_turn_requests' as acp.StopReason;
      }
    }

    const modelUsageArray = [...pending.modelUsage.entries()].map(
      ([model, counts]) => ({
        model,
        token_count: {
          input_tokens: counts.input,
          output_tokens: counts.output,
          cache_read_input_tokens: counts.cacheRead,
          cache_creation_input_tokens: counts.cacheCreation,
        },
      }),
    );

    return {
      stopReason: endReason,
      ...(pending.recordedUserMessageId && result?.num_turns !== 0
        ? { userMessageId: pending.recordedUserMessageId }
        : {}),
      usage: {
        inputTokens: pending.usageInputTokens,
        outputTokens: pending.usageOutputTokens,
        totalTokens: pending.usageInputTokens + pending.usageOutputTokens,
        cachedReadTokens: pending.usageCacheReadTokens,
        cachedWriteTokens: pending.usageCacheCreationTokens,
      },
      _meta: {
        quota: {
          token_count: {
            input_tokens: pending.usageInputTokens,
            output_tokens: pending.usageOutputTokens,
            cache_read_input_tokens: pending.usageCacheReadTokens,
            cache_creation_input_tokens: pending.usageCacheCreationTokens,
          },
          model_usage: modelUsageArray,
        },
      },
    };
  }

  // 【補足】キャンセル・破棄で終わったコマンドを処理する。中断以外の実行エラーが原因なら reject し、
  // それ以外は stopReason: 'cancelled' で解決する。
  async function resolveCancelled(pending: AcpPendingCommand): Promise<void> {
    if (pending.finalized) {
      return;
    }
    pending.finalized = true;
    state.pendingCommands.delete(pending.uuid);
    const ownsTurn = state.activeCommandUuid === pending.uuid;
    if (ownsTurn) {
      state.activeCommandUuid = undefined;
    }
    await syncSlashCommandState(pending);
    if (ownsTurn) await flushToolPublisher();
    const result = pending.result as
      | { subtype?: string; errors?: string[] }
      | undefined;
    if (result?.subtype === 'error_during_execution') {
      const errors = result.errors ?? [];
      const message = errors.join('; ') || 'Unknown execution error';
      if (isSlashCommandFailure(pending)) {
        await sendDirectText(
          unsupportedInteractiveCommandMessage(pending.commandText),
        );
        pending.resolve({ stopReason: 'end_turn' });
        return;
      }
      if (!message.includes('Operation aborted')) {
        pending.reject(toAcpRequestError(new Error(message)));
        return;
      }
    }
    pending.resolve({
      stopReason: 'cancelled',
      ...(pending.recordedUserMessageId
        ? { userMessageId: pending.recordedUserMessageId }
        : {}),
    });
  }

  async function rejectPending(
    pending: AcpPendingCommand,
    error: unknown,
  ): Promise<void> {
    if (pending.finalized) {
      return;
    }
    pending.finalized = true;
    state.pendingCommands.delete(pending.uuid);
    if (state.activeCommandUuid === pending.uuid) {
      state.activeCommandUuid = undefined;
      await flushToolPublisher();
    }
    pending.reject(toAcpRequestError(error));
  }

  async function flushToolPublisher(): Promise<void> {
    const publisher = state.toolPublisher;
    state.toolPublisher = undefined;
    if (!publisher) {
      return;
    }
    try {
      await publisher.flush();
    } catch (error) {
      runLogger.warn('[acp] tool update flush failed', {
        sessionId: state.sessionId,
        error: getErrorMessage(error),
      });
    } finally {
      publisher.dispose();
    }
  }

  // 【補足】現在出力を受け持つコマンドを返す。activeCommandUuid が未設定でも、開始済み・未完了の
  // コマンドがちょうど 1 つならそれを使う（曖昧な場合は undefined で、出力を送らない）。
  function activePendingCommand(): AcpPendingCommand | undefined {
    if (state.activeCommandUuid) {
      return state.pendingCommands.get(state.activeCommandUuid);
    }
    const started = [...state.pendingCommands.values()].filter(
      (pending) => pending.started && !pending.finalized,
    );
    return started.length === 1 ? started[0] : undefined;
  }

  // 【補足】ThreadManager からの通知（コマンド一覧・利用可能モデル・状態・プランモードの変化）を受け、
  // ACP 状態を再計算して、変化があった場合だけ対応する session/update を送る。
  async function handleNotice(notice: ThreadNotice): Promise<void> {
    if (!state.active) {
      return;
    }
    switch (notice.kind) {
      case 'commandsChanged':
        await sendAvailableCommands();
        return;
      case 'availableModelsChanged': {
        const { modelsChanged } = await refreshAcpSessionState(state, config());
        if (modelsChanged) {
          await sendUpdate({
            sessionUpdate: 'config_option_update',
            configOptions: state.configOptions,
          });
        }
        return;
      }
      case 'statusChanged':
      case 'planModeChanged': {
        const { modeChanged } = await refreshAcpSessionState(state, config());
        if (!modeChanged) {
          return;
        }
        await sendUpdate({
          sessionUpdate: 'current_mode_update',
          currentModeId: state.modes.currentModeId,
        });
        await sendUpdate({
          sessionUpdate: 'config_option_update',
          configOptions: state.configOptions,
        });
        return;
      }
      default:
        return;
    }
  }

  function supportsTerminalOutput(): boolean {
    return state.clientCapabilities?.terminal === true;
  }

  // 【補足】非対話モード用のコマンドサービスからスラッシュコマンド一覧を取得し、ACP で使えるものだけに絞る。
  // AbortSignal.timeout(5000) で、読み込みが 5 秒を超えたら打ち切る。
  async function loadSupportedCommands(): Promise<AcpSupportedCommand[]> {
    const commandService = await createNonInteractiveCommandService(
      config(),
      AbortSignal.timeout(5000),
    );
    return commandService
      .getCommands()
      .filter(isCommandAvailableInAcp)
      .map(toAcpSupportedCommand);
  }

  async function sendAvailableCommands(): Promise<void> {
    try {
      const commands = await loadSupportedCommands();
      await sendUpdate({
        sessionUpdate: 'available_commands_update',
        availableCommands: commands.map(toAcpAvailableCommand),
      });
    } catch (error) {
      runLogger.warn(
        'acp.available_commands.send_failed',
        `session=${state.sessionId}`,
        `error=${getErrorMessage(error)}`,
      );
    }
  }

  async function sendDirectText(text: string): Promise<acp.PromptResponse> {
    if (text) {
      await sendUpdate({
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text },
      });
    }
    return { stopReason: 'end_turn' };
  }

  // 【補足】ツール実行の許可確認（権限管理の中心）。ThreadManager がツール実行前に呼ぶ。
  // 1. AskUserQuestion ツールで、クライアントがフォーム型 elicitation に対応していれば、そちらで質問する。
  // 2. それ以外は確認内容から許可オプション（一度だけ許可 / 常に許可 / 拒否 など）を作り、
  //    ACP の session/request_permission をクライアントへ送ってユーザーの選択を待つ。
  // 3. 応答を zod で検証し、提示していないオプションが返ってきたら拒否扱いにする（安全側に倒す）。
  // 4. ExitPlanMode ツールでは、選ばれたオプションを次の権限モードとして適用する。
  // `Parameters<…>[0]` は関数型の第 1 引数の型、`Awaited<ReturnType<…>>` は戻り値 Promise の中身の型を取り出す
  // ユーティリティ型。
  async function canUseTool(
    request: Parameters<ThreadCanUseToolHandler>[0],
    options?: ThreadReverseRequestOptions,
  ): Promise<Awaited<ReturnType<ThreadCanUseToolHandler>>> {
    const sessionConfig = config();
    const details = request.details as
      | SerializableConfirmationDetails
      | undefined;

    if (
      details?.type === ASK_USER_TOOL_NAME &&
      supportsFormElicitation(state.clientCapabilities)
    ) {
      const answered = await tryAskUserQuestionViaElicitation(
        request,
        details,
        options,
      );
      if (answered) {
        return answered;
      }
    }

    const tool = sessionConfig.getToolRegistry().getTool(request.toolName);
    let acpOptions = details
      ? toPermissionOptions(details)
      : basicPermissionOptions();
    if (request.options?.length && details?.type !== EXIT_PLAN_MODE_TOOL_NAME) {
      acpOptions = acpOptions.filter((option) =>
        request.options!.some((choice) => choice.outcome === option.optionId),
      );
    }
    state.toolCallNames.set(request.toolUseId, request.toolName);
    state.permissionToolCallIds.add(request.toolUseId);
    state.toolPublisher?.permissionRequested(
      request.toolUseId,
      request.toolName,
    );

    const acpRequest: acp.RequestPermissionRequest = {
      sessionId: state.sessionId,
      options: acpOptions,
      toolCall: {
        toolCallId: request.toolUseId,
        status: 'pending',
        title: details?.title ?? request.title ?? request.toolName,
        content: buildAcpPermissionContent(details),
        kind: tool ? toAcpToolKind(tool.kind) : 'other',
        rawInput: request.input,
        _meta: {
          [BRAND_PROTOCOL_NAMESPACE]: {
            toolName: request.toolName,
          },
        },
      },
    };

    if (options?.signal?.aborted) {
      throw new AbortError('ACP permission request aborted');
    }

    try {
      const output = RequestPermissionResponseSchema.parse(
        await raceWithAbort(
          params.connection.requestPermission(acpRequest),
          options?.signal,
        ),
      );

      if (output.outcome.outcome === 'selected') {
        const selected = output.outcome.optionId;
        if (!acpOptions.some((option) => option.optionId === selected)) {
          return denyDecision();
        }
      }
      if (details?.type === EXIT_PLAN_MODE_TOOL_NAME) {
        if (output.outcome.outcome !== 'selected') {
          return denyDecision();
        }
        const mode = normalizePermissionModeId(output.outcome.optionId);
        if (!mode) {
          return denyDecision();
        }
        await params.setModeForExitPlan(state.sessionId, mode);
        return { behavior: 'allow', updatedInput: request.input };
      }

      if (output.outcome.outcome === 'cancelled') {
        return denyDecision();
      }

      const outcome = z
        .nativeEnum(ToolConfirmationOutcome)
        .parse(output.outcome.optionId);
      if (outcome === ToolConfirmationOutcome.Cancel) {
        return denyDecision();
      }

      // 【補足】選ばれた結果から承認の有効範囲を決める: persist（設定ファイルに保存）/ session（このセッション中）/
      // once（今回のみ）。rememberApproval() が以降の同種ツール呼び出しで確認を省略できるよう記録する。
      const scope =
        outcome === ToolConfirmationOutcome.ProceedPersist
          ? 'persist'
          : outcome === ToolConfirmationOutcome.ProceedSession
            ? 'session'
            : 'once';
      if (sessionConfig.permission) {
        rememberApproval({
          permission: sessionConfig.permission,
          scope,
          suggestions: request.suggestions as never,
          settingsWriter: sessionConfig.permission?.getSettingsWriter?.(),
          onModeChange: (mode) =>
            sessionConfig.setPermissionMode(mode, { trigger: 'tool' }),
        });
      }
      return { behavior: 'allow', updatedInput: request.input };
    } catch (error) {
      // 【補足】中断（abort）はそのまま上へ伝える。それ以外の通信失敗などは安全側として拒否扱いにする。
      if (options?.signal?.aborted || isAbortError(error)) {
        throw error;
      }
      runLogger.warn('[acp] permission request failed', {
        sessionId: state.sessionId,
        error: getErrorMessage(error),
      });
      return denyDecision();
    }
  }

  // 【補足】AskUserQuestion ツールの質問を、ACP のフォーム型 elicitation（クライアントに入力フォームを出させる要求）
  // で尋ねる。承諾されれば回答をツール入力に合成して許可、拒否なら deny。
  // 失敗時は undefined を返し、呼び出し元は通常の許可確認にフォールバックする。
  // `Extract<Union, 条件>` はユニオン型から条件に合う型だけを取り出すユーティリティ型。
  async function tryAskUserQuestionViaElicitation(
    request: Parameters<ThreadCanUseToolHandler>[0],
    details: Extract<
      SerializableConfirmationDetails,
      { type: typeof ASK_USER_TOOL_NAME }
    >,
    options?: ThreadReverseRequestOptions,
  ): Promise<Awaited<ReturnType<ThreadCanUseToolHandler>> | undefined> {
    state.toolCallNames.set(request.toolUseId, request.toolName);
    try {
      const response = (await raceWithAbort(
        params.connection.unstable_createElicitation(
          buildAskUserElicitationRequest(
            state.sessionId,
            request.toolUseId,
            details,
          ),
        ),
        options?.signal,
      )) as acp.CreateElicitationResponse;

      if (response.action !== 'accept') {
        return denyDecision();
      }
      const answered = buildAskUserPayloadFromElicitation(details, response);
      return {
        behavior: 'allow',
        updatedInput: answered
          ? { ...(request.input as object), ...answered }
          : request.input,
      };
    } catch (error) {
      if (options?.signal?.aborted || isAbortError(error)) {
        throw error;
      }
      runLogger.warn(
        '[acp] Form elicitation failed, falling back to a permission request',
        getErrorMessage(error),
      );
      return undefined;
    }
  }

  // 【補足】汎用の elicitation 要求（主に MCP サーバーからのユーザー入力要求の中継【推測】）。
  // クライアントが対応していなければ cancel を返す。payload の mode が 'url' なら URL 型、
  // それ以外はフォーム型の要求を作る。`satisfies` は値が型に適合するかだけを検査し、
  // 推論された型は変えない TS の演算子（Java には相当するものが無い）。
  async function elicit(
    payload: unknown,
    options?: ThreadReverseRequestOptions,
  ): Promise<unknown> {
    if (
      !supportsFormElicitation(state.clientCapabilities) &&
      !state.clientCapabilities?.elicitation?.url
    ) {
      return { action: 'cancel' };
    }
    const record =
      payload && typeof payload === 'object'
        ? (payload as Record<string, unknown>)
        : {};
    const message = readStringProperty(record, 'message') ?? 'Input required';
    const url = readStringProperty(record, 'url');
    const mode = record['mode'] === 'url' ? 'url' : 'form';
    try {
      const request =
        mode === 'url' && url !== undefined
          ? ({
              mode: 'url',
              sessionId: state.sessionId,
              message,
              url,
              elicitationId:
                readStringProperty(record, 'elicitation_id') ?? randomUUID(),
            } satisfies acp.CreateElicitationRequest)
          : ({
              mode: 'form',
              sessionId: state.sessionId,
              message,
              requestedSchema: (record[
                'requested_schema'
              ] as acp.ElicitationSchema) ?? {
                type: 'object',
                properties: {},
              },
            } satisfies acp.CreateElicitationRequest);
      const response = (await raceWithAbort(
        params.connection.unstable_createElicitation(request),
        options?.signal,
      )) as acp.CreateElicitationResponse;
      if (response.action === 'accept' && response.content) {
        return { action: 'accept', content: response.content };
      }
      return { action: response.action };
    } catch (error) {
      runLogger.warn('[acp] elicitation failed', getErrorMessage(error));
      return { action: 'cancel' };
    }
  }

  // 【補足】acpServer.ts の prompt() から呼ばれ、応答待ちコマンドを登録する。
  // Promise の resolve/reject を外に取り出して pending に保存し、ThreadEvent 処理側から完了させる
  // （`let x!: T` の `!` は「後で必ず代入される」と型チェッカーに伝える明確な代入アサーション）。
  function beginPrompt(
    uuid: string,
    commandText: string | undefined,
  ): AcpPromptHandle {
    let resolvePrompt!: (response: acp.PromptResponse) => void;
    let rejectPrompt!: (error: unknown) => void;
    const promise = new Promise<acp.PromptResponse>((resolve, reject) => {
      resolvePrompt = resolve;
      rejectPrompt = reject;
    });
    const pending: AcpPendingCommand = {
      uuid,
      resolve: resolvePrompt,
      reject: rejectPrompt,
      background: false,
      commandText,
      usageInputTokens: 0,
      usageOutputTokens: 0,
      usageCacheReadTokens: 0,
      usageCacheCreationTokens: 0,
      modelUsage: new Map(),
      started: false,
      finalized: false,
      slashStateSynced: false,
    };
    state.pendingCommands.set(uuid, pending);
    return {
      promise,
      fail(error: unknown): void {
        if (pending.finalized) return;
        pending.finalized = true;
        state.pendingCommands.delete(uuid);
        pending.reject(toAcpRequestError(error));
      },
    };
  }

  async function cancelPendingPrompts(): Promise<void> {
    for (const pending of [...state.pendingCommands.values()]) {
      if (pending.background) {
        await finishBackgroundTurn(pending);
      } else {
        await resolveCancelled(pending);
      }
    }
  }

  // 【補足】セッション破棄。AbortController で進行中の処理に中断を通知し、
  // 応答待ちの prompt はすべて 'cancelled' で解決して、クライアントが待ち続けないようにする。
  async function dispose(): Promise<void> {
    if (state.disposed) {
      return;
    }
    state.disposed = true;
    state.abortController.abort();
    state.toolPublisher?.dispose();
    state.toolPublisher = undefined;
    for (const pending of state.pendingCommands.values()) {
      if (!pending.finalized) {
        pending.finalized = true;
        pending.resolve({ stopReason: 'cancelled' });
      }
    }
    state.pendingCommands.clear();
  }

  async function replayHistory(messages: readonly Message[]): Promise<void> {
    if (messages.length === 0) {
      return;
    }
    await replayAcpHistory({
      messages,
      config: config(),
      supportsTerminalOutput: supportsTerminalOutput(),
      sendUpdate: (update) => sendUpdate(update),
      rememberToolName: (toolCallId, name) =>
        state.toolCallNames.set(toolCallId, name),
    });
  }

  // 【補足】ThreadManager からホストへの逆方向リクエストの実装。ACP では未対応の機能
  // （フックのコールバック、モデルポリシー、プロセス内 MCP など）は例外を投げ、
  // メモリ生成やスキル進化レビューは常に false（行わない）とする。
  const requests: ThreadHostRequests = {
    ensureAuthReady: () => params.ensureAuthReady(),
    prepareInference: params.prepareInference,
    canUseTool: (request, options) => canUseTool(request, options),
    elicit: (payload, options) => elicit(payload, options),
    runHookCallback: async () => {
      throw new Error('Hook callbacks are not supported in ACP sessions.');
    },
    getModelPolicy: async () => {
      throw new Error('Model policy is not supported in ACP sessions.');
    },
    resolveSessionArtifacts: async () => {
      throw new Error('Session artifact resolution is not supported in ACP.');
    },
    sendMcpMessage: async () => {
      throw new Error('In-process MCP servers are not supported in ACP.');
    },
    shouldGenerateMemory: async () => false,
    shouldReviewSkillEvolution: async () => false,
  };

  const host: AcpSessionHost = {
    events: {
      emit: (event: ThreadEvent) => enqueueEvent(event),
    },
    requests,
    beginPrompt,
    cancelPendingPrompts,
    dispose,
    replayHistory,
    sendAvailableCommands,
    sendDirectText,
  };
  state.host = host;
  state.callContext = {
    signal: state.abortController.signal,
    host,
  };
  return { state, host };
}

// 【補足】ACP の session/update 通知を送る。updateChain に繋いで送信順序を保証し、
// 送信失敗はログのみ（チェーンを止めない）。破棄済みセッションには送らない。
// acpServer.ts（モード変更時など）や acpPromptContent.ts への sendUpdate コールバックからも使われる。
export async function sendSessionUpdate(
  state: AcpSessionState,
  connection: acp.AgentSideConnection,
  update: acp.SessionUpdate,
): Promise<void> {
  if (state.disposed) {
    return;
  }
  state.updateChain = state.updateChain
    .then(() =>
      connection.sessionUpdate({
        sessionId: state.sessionId,
        update,
      }),
    )
    .catch((error: unknown) => {
      runLogger.warn('[acp] session update failed', {
        sessionId: state.sessionId,
        update: update.sessionUpdate,
        error: getErrorMessage(error),
      });
    });
  return state.updateChain;
}

// 【補足】Config の現在値から、クライアントに見せるモード・モデル一覧・設定項目を作り直す。
// 非同期処理の途中で別の更新が始まった（revision が進んだ）り、モデル・権限モード等が変わったりした場合は、
// 古い計算結果で状態を上書きしないよう何もせず返す（楽観的な世代チェック）。
// 戻り値は変化の有無で、呼び出し元はそれを見て通知を送るか決める。
export async function refreshAcpSessionState(
  state: AcpSessionState,
  config: Config,
): Promise<{
  modeChanged: boolean;
  modelsChanged: boolean;
}> {
  if (state.disposed) return { modeChanged: false, modelsChanged: false };
  const revision = ++state.modelStateRevision;
  const model = config.getModel();
  const identity = config.getModelRequestIdentity();
  const sessionId = config.getSessionId();
  const permissionMode = config.getPermissionMode();
  const models = await state.modelAdapter.buildAvailableModels(config);
  const modes = {
    availableModes: buildAvailableModes(),
    currentModeId: permissionMode,
  };
  const configOptions = await buildAcpConfigOptions(
    { ...state, models, modes },
    config,
  );
  if (
    state.disposed ||
    state.abortController.signal.aborted ||
    revision !== state.modelStateRevision ||
    model !== config.getModel() ||
    identity !== config.getModelRequestIdentity() ||
    sessionId !== config.getSessionId() ||
    permissionMode !== config.getPermissionMode()
  )
    return { modeChanged: false, modelsChanged: false };
  const previousMode = state.modes.currentModeId;
  const previousModels = JSON.stringify(state.models);
  state.modes = modes;
  state.models = models;
  state.configOptions = configOptions;
  return {
    modeChanged: previousMode !== state.modes.currentModeId,
    modelsChanged: previousModels !== JSON.stringify(state.models),
  };
}

// 【補足】ACP の設定項目（Mode / Model のセレクト、モデルが対応していれば推論強度 reasoning effort）を組み立てる。
// `?.(config)` はメソッドが存在する場合だけ呼ぶオプショナル呼び出し。
export async function buildAcpConfigOptions(
  state: AcpSessionState,
  config: Config,
): Promise<acp.SessionConfigOption[]> {
  const options: acp.SessionConfigOption[] = [
    {
      type: 'select',
      id: 'mode',
      name: 'Mode',
      category: 'mode',
      currentValue: state.modes.currentModeId,
      options: state.modes.availableModes.map((mode) => ({
        value: mode.id,
        name: mode.name,
        description: mode.description,
      })),
    },
    {
      type: 'select',
      id: 'model',
      name: 'Model',
      category: 'model',
      currentValue: state.models.currentModelId,
      options: state.models.availableModels.map((model) => ({
        value: model.modelId,
        name: model.name,
        description: model.description,
      })),
    },
  ];

  const reasoningEffortOption =
    (await state.modelAdapter.buildReasoningEffortOption?.(config)) ?? null;
  if (reasoningEffortOption) {
    options.push(reasoningEffortOption);
  }
  return options;
}

export function getAcpSessionResponse(
  state: AcpSessionState,
): acp.NewSessionResponse {
  return {
    sessionId: state.sessionId,
    modes: state.modes,
    models: state.models,
    configOptions: state.configOptions,
  };
}

export function normalizePermissionModeId(modeId: string): string {
  return normalizePermissionMode(modeId) ?? modeId;
}

// 【補足】プロンプトが `/rewind` コマンド単体かを判定する。戻り値は 3 通り:
// null = rewind ではない、undefined = 引数なしの `/rewind`、文字列 = 指定されたメッセージ ID。
export function parseRewindInvocation(
  prompt: readonly acp.ContentBlock[],
): string | undefined | null {
  if (prompt.length !== 1 || prompt[0].type !== 'text') {
    return null;
  }
  const match = prompt[0].text.trim().match(/^\/rewind(?:\s+(\S+))?\s*$/);
  if (!match) {
    return null;
  }
  return match[1];
}

export function getSingleTextPrompt(
  prompt: readonly acp.ContentBlock[],
): string | undefined {
  return prompt.length === 1 && prompt[0].type === 'text'
    ? prompt[0].text.trim()
    : undefined;
}

// 【補足】任意の例外を JSON-RPC エラー（acp.RequestError）に変換する。HTTP 429（レート制限）は専用メッセージ、
// それ以外は元の HTTP ステータス（無ければ 500）とユーザー向けメッセージを使う。
export function toAcpRequestError(error: unknown): acp.RequestError {
  if (error instanceof acp.RequestError) {
    return error;
  }
  if (getErrorStatus(error) === 429) {
    return new acp.RequestError(429, 'Rate limit exceeded. Try again later.');
  }
  return new acp.RequestError(
    getErrorStatus(error) || 500,
    getAcpErrorMessage(error),
  );
}

function basicPermissionOptions(): acp.PermissionOption[] {
  return [
    {
      optionId: ToolConfirmationOutcome.ProceedOnce,
      name: 'Allow',
      kind: 'allow_once',
    },
    {
      optionId: ToolConfirmationOutcome.Cancel,
      name: 'Reject',
      kind: 'reject_once',
    },
  ];
}

function denyDecision(): {
  behavior: 'deny';
  message: string;
  interrupt: boolean;
} {
  return {
    behavior: 'deny',
    message: 'Permission denied by the ACP client.',
    interrupt: false,
  };
}

// 【補足】Promise と中断シグナル（AbortSignal）を競争させ、先に中断されたら AbortError で reject する。
// 完了・失敗時にはイベントリスナーを外してリークを防ぐ。元の Promise 自体は止まらない点に注意。
async function raceWithAbort<T>(
  promise: Promise<T>,
  signal: AbortSignal | undefined,
): Promise<T> {
  if (!signal) {
    return promise;
  }
  if (signal.aborted) {
    throw new AbortError('Aborted');
  }
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(new AbortError('Aborted'));
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

class AbortError extends Error {
  override readonly name = 'AbortError';
}

function readStringProperty(
  record: Record<string, unknown>,
  key: string,
): string | undefined {
  const value = record[key];
  return typeof value === 'string' ? value : undefined;
}

function isSlashCommandFailure(pending: AcpPendingCommand): boolean {
  return pending.commandText?.startsWith('/') === true;
}

function unsupportedInteractiveCommandMessage(
  commandText: string | undefined,
): string {
  const name = commandText?.startsWith('/')
    ? commandText.slice(1).split(/\s+/)[0]
    : undefined;
  return name
    ? `Command /${name} requires interactive UI and is not available in ACP.`
    : 'Command requires interactive UI and is not available in ACP.';
}
