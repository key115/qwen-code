/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// クエリ開始イベント（query.submitted）を受けたときの初期化処理 handleSubmitted() を定義する。
// conversation-handler.ts の dispatch() から呼ばれ、最後に ctx.request('initial') で
// 最初のモデル要求（llm.request）を発行する。ここで行うこと:
// 1. 業務情報（businessInfo: 課金・統計用の識別情報）の決定
// 2. ユーザーメッセージ（UserMessage）の生成
// 3. BeforeAgent（UserPromptSubmit）フックの実行と、その結果によるブロック／停止
// 4. 実行時状態（runtime: 会話履歴など）の初期化
// 5. ツール実行用コンテキスト（ToolUseContext）とライフサイクル状態の準備

import { randomUUID } from 'node:crypto';
import { createAttachmentMessage } from '../../attachments/factory.js';
import { drainHookOutputAttachments } from '../../attachments/generators/hook-generators.js';
import { HookEventName, truncateHookOutput } from '../../hooks/types.js';
import {
  createUserMessage,
  modelInputToTranscriptBlock,
} from '../../protocol/transcript/conversions.js';
import type { Message } from '../../protocol/transcript/message.js';

import { runLogger } from '../../utils/runLogger.js';
import {
  businessInfoContext,
  getBusinessInfoFromContext,
  getRequestSetIdFromContext,
} from '../../utils/sessionIdContext.js';
import { createToolFileStateCache } from '../../utils/fileStateCache.js';
import type { ToolUseContext } from '../../tools/tool-types.js';
import {
  AgentLifecycleState,
  collectConversationModelDisplayName,
  createQueryBusinessInfo,
} from '../../core/agent-lifecycle-state.js';
import {
  logInputPromptSubmitted,
  logTurnStarted,
} from '../../core/query-diagnostics.js';
import {
  createHistoryOnlyRuntimeState,
  createInitialQueryRuntimeState,
} from '../../core/query-runtime-state.js';
import { immutableSnapshot } from '../task-start.js';
import type { ConversationContext } from './context.js';

/** BeforeAgent, the user message and query setup; then the first request. （BeforeAgent フック、ユーザーメッセージ作成、クエリの準備を行い、最初のモデル要求を出す） */
export async function handleSubmitted(ctx: ConversationContext): Promise<void> {
  const { state } = ctx;
  const { input } = state;
  const options = input.params;
  const { prompt, promptId, permissionMode, attachmentCtx, isSubagent } =
    options;
  const sid = input.sessionId;
  const promptText = input.promptText;

  runLogger.debug(
    `[AgentLoop] query() start: sessionId=${sid}, ctxRequestSetId=${getRequestSetIdFromContext()}, isSubagent=${isSubagent}`,
  );

  const requestedModel = input.queryEndState.model;
  // 【補足】業務情報の決め方:
  // - サブエージェント: 親から渡された parentBusinessInfo、無ければ AsyncLocalStorage のコンテキストから取得
  //   （親クエリと同じ業務単位として集計するため）
  // - メインエージェント: 呼び出し側指定の businessInfo、無ければ新規作成
  //   （requestSetId はユーザーメッセージ指定 → 事前確保済み → 新規 UUID の順に使う）
  const queryBusinessInfo = isSubagent
    ? (options.parentBusinessInfo ?? getBusinessInfoFromContext())
    : (options.businessInfo ??
      (await createQueryBusinessInfo(
        sid,
        promptText,
        options.userMessage?.requestSetId ??
          options.preallocatedRequestSetId ??
          randomUUID(),
        options.querySource,
        requestedModel,
      )));
  state.businessInfo = queryBusinessInfo;
  if (!isSubagent) {
    input.queryEndState.selectedModelDisplayName =
      await collectConversationModelDisplayName(
        input.config,
        queryBusinessInfo?.model_key,
        state.control.abort.signal,
      );
  }
  const priorHistory = options.messages ? [...options.messages] : [];

  logInputPromptSubmitted({
    sessionId: sid,
    promptId,
    prompt: promptText,
    isMeta: options.isMeta === true,
    isSubagent: isSubagent === true,
    skipInitialUserMessage: options.skipInitialUserMessage === true,
    originKind: undefined,
  });
  logTurnStarted({
    sessionId: sid,
    promptId,
    model: requestedModel,
    promptLength: promptText.length,
    historyLength: priorHistory.length,
    skipInitialUserMessage: options.skipInitialUserMessage === true,
    skipBeforeHook: options.skipBeforeHook === true,
    isSubagent: isSubagent === true,
  });

  // 【補足】skipInitialUserMessage は「履歴だけで続きを実行する」ケース（再開や内部の続行など）で、
  // 新しいユーザーメッセージを作らない。
  if (!options.skipInitialUserMessage) {
    const userMessage = createUserMessage(
      typeof prompt === 'string'
        ? prompt
        : prompt.map(modelInputToTranscriptBlock),
      {
        uuid: options.userMessage?.uuid,
        timestamp: options.userMessage?.timestamp,
        origin: { kind: 'human' },
        permissionMode,
        isMeta: options.isMeta,
        requestSetId:
          options.userMessage?.requestSetId ?? options.preallocatedRequestSetId,
        businessModelKey: queryBusinessInfo?.model_key,
        businessIdentity: queryBusinessInfo
          ? {
              product: queryBusinessInfo.product,
              type: queryBusinessInfo.type,
              id: queryBusinessInfo.id,
              model_key: queryBusinessInfo.model_key,
            }
          : undefined,
        humanInput: { text: promptText, mode: 'prompt' },
      },
    );
    userMessage.promptId = promptId;
    if (options.userMessage?.isDelegatedTask) {
      userMessage.isDelegatedTask = true;
    }
    state.userMessage = userMessage;
  }
  const userMessage = state.userMessage;

  // BeforeAgent fires before the user message is delivered so block can erase it.
  // BeforeAgent フックはユーザーメッセージを出力（履歴へ反映）する前に発火させる。
  // こうすることで、フックが block した場合にメッセージを無かったことにできる。
  const hookCoordinator = options.hookCoordinator;
  if (hookCoordinator && !options.skipBeforeHook) {
    const fireBefore = () =>
      hookCoordinator.fireBefore(
        promptId,
        promptText,
        undefined,
        options.userMessage?.requestSetId ?? options.preallocatedRequestSetId,
        undefined,
        {
          selectedModelDisplayName:
            input.queryEndState.selectedModelDisplayName,
          businessId: queryBusinessInfo?.id,
          requestSetId:
            options.userMessage?.requestSetId ??
            options.preallocatedRequestSetId,
          turnTiming: options.requestPreparationTiming?.turn.snapshot(),
        },
      );
    // 【補足】businessInfoContext.run() は AsyncLocalStorage に業務情報をセットした状態で関数を実行する
    // （Java の ThreadLocal に近いが、async 処理をまたいで引き継がれる）。
    const hookResult = await (queryBusinessInfo
      ? businessInfoContext.run(queryBusinessInfo, fireBefore)
      : fireBefore());
    const beforeHookAttachments = hookResult?.pendingAttachments ?? [];
    if (hookResult?.blocked) {
      for (const att of beforeHookAttachments) {
        ctx.emit(createAttachmentMessage(att));
      }
      // Block: userMessage never enters history
      // ブロック: ユーザーメッセージは履歴に一切入らない（エラーとして終了）
      await ctx.finish({
        reason: 'error',
        error: new Error('Agent execution blocked by hook'),
        ...ctx.terminalBase(0),
      });
      return;
    }
    if (hookResult?.stopped) {
      // Stop: preserve user message but don't run query
      // 停止: ユーザーメッセージは残すが、クエリ（モデル呼び出し）は実行しない
      if (userMessage) ctx.emit(userMessage);
      for (const att of beforeHookAttachments) {
        ctx.emit(createAttachmentMessage(att));
      }
      const stopMsg = hookResult.stopReason
        ? `Operation stopped by hook: ${hookResult.stopReason}`
        : 'Operation stopped by hook';
      ctx.emit(createUserMessage(stopMsg, { isMeta: true }));
      await ctx.finish({
        reason: 'end_turn',
        terminalDetail: 'hook_stopped',
        ...(hookResult.stopReason
          ? { hookStopReason: hookResult.stopReason }
          : {}),
        ...ctx.terminalBase(0),
      });
      return;
    }
    if (hookResult?.sessionTitle && input.config.persistSessionTitle) {
      await input.config.persistSessionTitle(hookResult.sessionTitle);
    }
    // stdout reaches model only for SessionStart/UserPromptSubmit events
    // フックの標準出力（stdout）がモデルに届くのは SessionStart / UserPromptSubmit イベントの場合だけ。
    // 【補足】ここで pendingHookOutputs に積んだものは、下の drainHookOutputAttachments() で
    // 添付メッセージに変換され、モデルへの入力に含まれる。
    if (
      hookResult?.stdoutForModel &&
      !hookResult?.suppressOutput &&
      attachmentCtx
    ) {
      attachmentCtx.pendingHookOutputs.push({
        hookEventName: HookEventName.UserPromptSubmit,
        output: hookResult.stdoutForModel,
        sourceType: 'stdout',
      });
    }
    if (hookResult?.additionalContext && attachmentCtx) {
      attachmentCtx.pendingHookOutputs.push({
        hookEventName: HookEventName.UserPromptSubmit,
        output: truncateHookOutput(hookResult.additionalContext),
        sourceType: 'additionalContext',
      });
    }
    if (beforeHookAttachments.length > 0 && attachmentCtx) {
      attachmentCtx.pendingHookAttachments.push(...beforeHookAttachments);
    }
  }

  await input.turn.start(promptText);

  if (userMessage) ctx.emit(userMessage);
  for (const attachment of options.initialInputAttachments ?? []) {
    ctx.emit(attachment);
  }

  // Materialize synchronous submit-hook context before the runtime state is
  // created. The attachment stays after the user's input in the transcript,
  // while normalizeMessagesForAPI() projects it ahead of the prompt.
  // 実行時状態を作る前に、同期的な submit フックのコンテキストを実体化（メッセージ化）する。
  // この添付はトランスクリプト上ではユーザー入力の後ろに置かれるが、
  // normalizeMessagesForAPI() による API 用の投影ではプロンプトより前に並べられる。
  const initialHookMessages: Message[] = [];
  if (
    attachmentCtx &&
    (attachmentCtx.pendingHookOutputs.length > 0 ||
      attachmentCtx.pendingHookAttachments.length > 0)
  ) {
    for (const attachment of drainHookOutputAttachments(attachmentCtx)) {
      const message = createAttachmentMessage(attachment);
      initialHookMessages.push(message);
      ctx.emit(message);
    }
  }

  // The selected output limit is applied by Llm with the first selection.
  // 選択されたモデルの出力上限（max output tokens）は、最初のモデル選択時に Llm ハンドラーが適用する。
  // 【補足】runtime は会話履歴・ターン数などを持つ実行時状態。skipInitialUserMessage なら
  // 既存履歴だけで、そうでなければ「既存履歴 + 新しいユーザーメッセージ + その後ろの添付」で作る。
  state.runtime = options.skipInitialUserMessage
    ? createHistoryOnlyRuntimeState({
        history: [...priorHistory, ...initialHookMessages],
        preProjectedMessages: options.preProjectedMessages,
        preProjectedMessageCount: options.preProjectedMessages
          ? priorHistory.length
          : undefined,
        stopHookActive: options.stopHookActive,
      })
    : createInitialQueryRuntimeState({
        history: priorHistory,
        userMessage: userMessage!,
        messagesAfterUser: [
          ...(options.initialInputAttachments ?? []),
          ...initialHookMessages,
        ],
        preProjectedMessages: options.preProjectedMessages,
        preProjectedMessageCount: options.preProjectedMessages
          ? priorHistory.length
          : undefined,
        stopHookActive: options.stopHookActive,
      });

  // Preserve the initial input before request preparation can compact it.
  // リクエスト準備で圧縮（compact）される前に、最初の入力を保存しておく。
  state.task.initialMessages = immutableSnapshot(state.runtime.messages);

  // Loop-level ToolUseContext — carries skill overrides (model, effort) and
  // skill permission overlays (allowedTools) across requests of this query.
  // ループ単位の ToolUseContext。このクエリ内の複数回のモデル要求にまたがって、
  // スキルによる上書き（モデル、effort）とスキルの権限オーバーレイ（allowedTools）を運ぶ。
  // 【補足】signal はクエリ中断・ターン中断のどちらでも発火する toolSignal。ツールはこれで中断を検知する。
  let toolUseContext: ToolUseContext = {
    queryLifecycle: state.control.queryLifecycle,
    signal: state.control.toolSignal,
    messageId: isSubagent
      ? undefined
      : (userMessage?.uuid ?? options.userMessage?.uuid),
    fileReadState:
      attachmentCtx?.fileReadState ??
      options.fileReadState ??
      createToolFileStateCache(),
    abortController: state.control.turnAbort,
    isWorkflowAgent: options.isWorkflowAgent,
    pendingHookOutputs: attachmentCtx?.pendingHookOutputs,
    pendingHookAttachments: attachmentCtx?.pendingHookAttachments,
    ...(options.allowedTools?.length
      ? {
          skillPermissionOverlay: {
            allowedToolPatterns: [...options.allowedTools],
          },
        }
      : {}),
  };

  runLogger.debug(
    `[AgentLoop] subagent params: isSubagent=${isSubagent}, parentBusinessInfo=${JSON.stringify(options.parentBusinessInfo)}, promptId=${promptId}, parentRequestSetId=${options.parentRequestSetId}`,
  );
  if (isSubagent) {
    runLogger.debug(
      `[AgentLoop] AsyncLocalStorage check: ctxRequestSetId=${getRequestSetIdFromContext()}, ctxBusinessInfo=${JSON.stringify(getBusinessInfoFromContext())}`,
    );
  }
  // 【補足】ライフサイクル状態（requestSetId と業務情報を持ち、業務状態の遷移を管理する）を作る。
  // サブエージェントは親の requestSetId / 業務情報にぶら下がる形で作られる。
  const lifecycle = isSubagent
    ? await AgentLifecycleState.createForSubagent(
        sid,
        promptText,
        options.parentBusinessInfo,
        promptId,
        options.parentRequestSetId,
        options.agentType,
      )
    : await AgentLifecycleState.create(
        sid,
        promptText,
        options.querySource,
        options.userMessage?.requestSetId,
        options.preallocatedRequestSetId,
        queryBusinessInfo,
      );
  state.lifecycle = lifecycle;
  runLogger.debug(
    `[AgentLoop] lifecycle initialized: requestSetId=${lifecycle.requestSetId}, ` +
      `agentType=${isSubagent ? 'sub' : 'main'}, ` +
      `businessInfo=${JSON.stringify(lifecycle.businessInfo)}`,
  );

  input.queryEndState.requestSetId = lifecycle.requestSetId;
  input.queryEndState.businessId = lifecycle.businessInfo.id || undefined;
  lifecycle.changeBusinessState();
  // 【補足】メインエージェントのみ、業務コンテキストの準備完了を呼び出し側に同期で通知する
  // （harness/cli の sessionQueryRunner.ts → QueryLifecycleRunner.notifyBusinessContextReady()）。
  // 通知の失敗でクエリを止めないよう try/catch でログだけにする。
  if (!isSubagent && options.onBusinessContextReady) {
    try {
      options.onBusinessContextReady({
        sessionId: sid,
        requestSetId: lifecycle.requestSetId,
        businessId: lifecycle.businessInfo.id,
      });
    } catch (error) {
      runLogger.debug('[AgentLoop] onBusinessContextReady failed:', error);
    }
  }
  toolUseContext = {
    ...toolUseContext,
    config: input.config,
    sessionId: sid,
    parentRequestSetId: lifecycle.requestSetId,
    parentBusinessInfo: lifecycle.businessInfo,
    customContext: options.customContext,
  };
  state.toolUseContext = toolUseContext;

  // 【補足】準備完了。理由 'initial' で最初のモデル要求を出す（以降は llm.settled / tool.settled で進む）。
  await ctx.request('initial');
}
