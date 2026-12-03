/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * `QueryEvent` → `SDKMessage` 的纯投影：只吃事件、会话 id 与 includePartialMessages，
 * 不碰会话状态。映射结果必须与 core 的 SDK 投影逐字段一致。
 * 例外：请求与 result 的 credits 取自按 sessionId 分区的进程级计量。
 *
 * 日本語
 * `QueryEvent` → `SDKMessage` の純粋な写像（projection）: 入力はイベント、セッション ID、includePartialMessages
 * だけで、セッションの状態には触れない。写像の結果は core の SDK 写像とフィールド単位で完全に一致しなければならない。
 * 例外: リクエストと result の credits（クレジット消費量）は、sessionId ごとに区切られたプロセスレベルの計量から取る。
 */

// 【補足】このファイルの役割:
// - core の query() エンジンが出す内部イベント（QueryEvent）を、SDK/ホストへ送る外部メッセージ（SDKMessage）に
//   変換する関数群と、`result` フレーム（1 回の送信の最終結果: 所要時間・トークン使用量・拒否されたツール等）の組み立て。
// - 唯一の呼び出し元: 同じディレクトリの sessionQueryRunner.ts（SessionQueryRunner の submitMessage() 等）。
// - core 側の参照実装と同じ出力になることが前提（stream_event のコメントが queryProjectionParity テストに言及している）。
// - `function*` はジェネレーター関数（Java の Iterator を手軽に書ける構文）。yield で 0 個以上のメッセージを順に返す。

import { randomUUID } from 'node:crypto';
import {
  TASK_LIFECYCLE_SUBTYPES,
  cloneUsageForSdkResult,
  deriveOrigin,
  drainSubagentSdkEvents,
  maskModelUsageForSdkOutput,
  projectModelStreamEventForSdk,
  normalizeSdkErrorResult,
  parseTaskNotificationXml,
  projectModelMessageForSdk,
  projectCompactBoundaryForSdk,
  projectTaskSystemEventForSdk,
  splitAssistantForSdk,
  splitUserForSdk,
  getResultErrorCode,
  getResultErrorCodeFromMessages,
  getRequestUsageBilling,
  getSessionCreditsSnapshot,
  type ContentBlockParam,
  type ModelUsage,
  type NonNullableUsage,
  type QueryEvent,
  type QueuedCommandAttachment,
  type SDKMessage,
  type SDKMessageOrigin,
  type SDKPermissionDenial,
  type SDKPermissionDeniedReasonType,
  type Terminal,
} from '@qwen-code/core';

/** 投影只需要两样会话事实：帧上的 `session_id`，以及要不要发流式增量。 （写像に必要なセッションの事実は 2 つだけ: フレームに載せる `session_id` と、ストリーミングの差分を送るかどうか） */
export interface QueryProjectionContext {
  readonly sessionId: string;
  readonly includePartialMessages: boolean;
}

/**
 * 一次提交内的 `result` 帧精度字段累计器。
 *
 * 逐事件累计（见 `accumulateDurableEvent`），提交结束时交给 `buildResult*`。
 * 生命周期是**一次 submitMessage**，不是整个会话——跨提交累计的是
 * `SessionQueryRunner.cumulativeUsage`，两者不要混。
 *
 * 日本語
 * 1 回の送信（submit）内での `result` フレームの精度系フィールドの累積器（accumulator）。
 *
 * イベントごとに累積し（`accumulateDurableEvent` 参照）、送信の終了時に `buildResult*` に渡す。
 * ライフサイクルは**1 回の submitMessage** であってセッション全体ではない——送信をまたいで累積するのは
 * `SessionQueryRunner.cumulativeUsage` で、両者を混同しないこと。
 */
export interface ResultAccumulator {
  /** 模型请求耗时之和，不含工具执行时间。 （モデルへのリクエストにかかった時間の合計。ツールの実行時間は含まない） */
  apiDurationMs: number;
  /** 最后一条 ModelMessage 的模型级 stop reason（`end_turn` / `tool_use` …）。 （最後の ModelMessage のモデルレベルの停止理由（`end_turn` / `tool_use` など）） */
  lastStopReason: string | null;
  /** 最近一次 `request_start` 的时间戳，用来算 API 耗时；null 表示不在请求中。 （直近の `request_start` のタイムスタンプ。API の所要時間計算に使う。null はリクエスト中でないことを表す） */
  lastRequestStartTime: number | null;
  /** 按模型名累计的 token 用量。 （モデル名ごとに累積したトークン使用量） */
  modelUsage: Record<string, ModelUsageEntry>;
  /** 本次请求内被拒的工具调用。 （今回のリクエスト内で拒否されたツール呼び出し） */
  permissionDenials: SDKPermissionDenial[];
}

interface ModelUsageEntry {
  inputTokens: number;
  outputTokens: number;
  cacheReadInputTokens: number;
  cacheCreationInputTokens: number;
  webSearchRequests: number;
  costUSD: number;
}

// 【補足】空の累積器を作る。lastStopReason に初期値を渡せるのは、前回の値を引き継ぎたい呼び出し側のため【推測】。
export function createResultAccumulator(
  lastStopReason: string | null = null,
): ResultAccumulator {
  return {
    apiDurationMs: 0,
    lastStopReason,
    lastRequestStartTime: null,
    modelUsage: {},
    permissionDenials: [],
  };
}

/**
 * 任务生命周期帧、API 重试与排队状态都是**瞬态** system 事件：要投影给宿主，但不进
 * 会话历史（否则下一轮的上下文里会混进一堆早已过期的重试提示）。
 *
 * 日本語
 * タスクのライフサイクルフレーム、API のリトライ、キュー待ち状態はいずれも**一時的な（transient）** system イベント:
 * ホストには写像して送るが、セッション履歴には入れない（入れると、次のターンのコンテキストにとっくに期限切れの
 * リトライ通知が大量に混ざってしまう）。
 */
export function isTransientSystemMessage(event: QueryEvent): boolean {
  return (
    event.type === 'system' &&
    (TASK_LIFECYCLE_SUBTYPES.has(event.subtype) ||
      event.subtype === 'api_retry' ||
      event.subtype === 'model_queue_status')
  );
}

/** 子 agent 的 assistant / user 事件带 `parent_tool_use_id`，只归子会话历史。 （子エージェントの assistant / user イベントは `parent_tool_use_id` を持ち、子セッションの履歴にだけ属する） */
// 【補足】Extract<QueryEvent, { type: 'assistant' | 'user' }> は、ユニオン型 QueryEvent から type が
// 'assistant' か 'user' のメンバーだけを取り出す TS 組み込みのユーティリティ型。
export function isChildScopedMessage(
  event: Extract<QueryEvent, { type: 'assistant' | 'user' }>,
): boolean {
  return (
    typeof event.parent_tool_use_id === 'string' &&
    event.parent_tool_use_id.length > 0
  );
}

/** `request_start` 打开 API 计时窗口。 （`request_start` で API の計時区間を開始する） */
export function noteRequestStart(acc: ResultAccumulator): void {
  acc.lastRequestStartTime = Date.now();
}

/**
 * 累计一条**将要写进会话历史**的持久事件对 `result` 帧的贡献。
 *
 * 调用点必须在「uuid 已知 → 只投影不累计」那条早退之后：同一条消息被重复投递时
 * （resume 后的回放、attachment 重放）不能再把它的 token 记第二遍。
 *
 * 日本語
 * **セッション履歴に書き込まれる予定の**永続イベント 1 件が `result` フレームに与える寄与を累積する。
 *
 * 呼び出し箇所は必ず「uuid が既知 → 写像だけして累積しない」という早期 return より後でなければならない:
 * 同じメッセージが重複して届いた場合（resume 後の再生、attachment の再生）に、そのトークンを 2 回数えてはならない。
 *
 * 【補足】イベント種別ごとの処理:
 * - assistant: API 計時区間を閉じて所要時間に加算し、停止理由とモデル別のトークン使用量を更新する
 *   （コンテンツフィルターで差し替えられたメッセージの停止理由は採用しない）。
 * - user（tool_result を含む）: onToolResult() を呼ぶ（呼び出し側でツール結果の到着を数える等）。
 * - system/permission_denied: 拒否されたツール呼び出しとして permissionDenials に追加する。
 */
export function accumulateDurableEvent(
  acc: ResultAccumulator,
  event: QueryEvent,
  onToolResult: () => void,
): void {
  if (event.type === 'assistant') {
    if (acc.lastRequestStartTime !== null) {
      acc.apiDurationMs += Date.now() - acc.lastRequestStartTime;
      acc.lastRequestStartTime = null;
    }

    const msg = event.message;
    if (event.isContentFilteredMessage !== true) {
      acc.lastStopReason = msg.stop_reason;
    }

    const modelKey = msg.model || 'unknown';
    // 【補足】`??=` は「左辺が null/undefined のときだけ代入する」演算子。初出のモデルなら 0 で初期化したエントリを作る。
    const entry = (acc.modelUsage[modelKey] ??= {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadInputTokens: 0,
      cacheCreationInputTokens: 0,
      webSearchRequests: 0,
      costUSD: 0,
    });
    const usage = msg.usage;
    if (usage) {
      entry.inputTokens += usage.input_tokens;
      entry.outputTokens += usage.output_tokens;
      entry.cacheReadInputTokens += usage.cache_read_input_tokens;
      entry.cacheCreationInputTokens += usage.cache_creation_input_tokens;
    }
    entry.webSearchRequests +=
      usage?.server_tool_use.web_search_requests ?? 0;
    return;
  }

  if (
    event.type === 'user' &&
    Array.isArray(event.message.content) &&
    event.message.content.some((block) => block.type === 'tool_result')
  ) {
    onToolResult();
    return;
  }

  if (event.type === 'system' && event.subtype === 'permission_denied') {
    acc.permissionDenials.push({
      tool_name: event.tool_name ?? '',
      tool_use_id: event.tool_use_id ?? '',
      tool_input: event.tool_input ?? {},
      message: event.message ?? event.content,
      decision_reason_type: toSdkPermissionDeniedReasonType(
        event.decision_reason_type,
      ),
      decision_reason: event.decision_reason,
      ...(event.tool_denial_kind
        ? { tool_denial_kind: event.tool_denial_kind }
        : {}),
    });
  }
}

// 【補足】内部の拒否理由種別を SDK の型にそのまま渡す恒等関数。型の互換性をコンパイル時に検査する目的【推測】。
function toSdkPermissionDeniedReasonType(
  reasonType:
    | Extract<QueryEvent, { type: 'system' }>['decision_reason_type']
    | undefined,
): SDKPermissionDeniedReasonType | undefined {
  return reasonType;
}

/** 从裸 SSE 事件里取 `content_block_delta` 的文本增量，取不到回 null。 （生の SSE イベントから `content_block_delta` のテキスト差分を取り出す。取れなければ null を返す） */
export function extractTextFromStreamEvent(
  event: Extract<QueryEvent, { type: 'stream_event' }>['event'],
): string | null {
  return event.type === 'content_block_delta' &&
    event.delta.type === 'text_delta'
    ? event.delta.text
    : null;
}

/**
 * 把单条 `QueryEvent` 投影成零或多条 `SDKMessage`。
 *
 * stream_event / assistant_block 受 includePartialMessages 控制；assistant、user 按
 * block 拆分；system 承载任务生命周期、重试、队列与压缩边界。
 * `onResponseText` 与是否发帧解耦：增量文本始终累计，供 result 与 after-hook 使用。
 *
 * 日本語
 * 1 件の `QueryEvent` を 0 個以上の `SDKMessage` に写像する。
 *
 * stream_event / assistant_block は includePartialMessages で出すかどうかが決まる。assistant と user はブロック単位で
 * 分割する。system はタスクのライフサイクル、リトライ、キュー、圧縮（compaction）境界を運ぶ。
 * `onResponseText` はフレームを送るかどうかとは切り離されている: 差分テキストは常に累積され、result と after-hook で使われる。
 */
export function* projectQueryEvent(
  event: QueryEvent,
  ctx: QueryProjectionContext,
  onResponseText: (text: string) => void,
): Generator<SDKMessage> {
  switch (event.type) {
    // 【補足】request_start / result_text_reset は内部用の合図なので SDK には何も出さない（累積器側で扱う）。
    case 'request_start':
    case 'result_text_reset':
      break;

    case 'stream_event': {
      // 不按 parent_tool_use_id 门禁：core 的参照投影会把子工具作用域的 stream 帧一并外发
      // （帧上带 parent_tool_use_id，由消费方自己归属），buildPartialAssistant 也已经原样
      // 透传该字段。这里再加门禁会与参照侧分叉，queryProjectionParity 直接报帧数不一致。
      // parent_tool_use_id によるゲートはかけない: core の参照写像は子ツールのスコープの stream フレームもまとめて
      // 外部に出す（フレームに parent_tool_use_id が付いており、どこに属するかは受け手が判断する）。
      // buildPartialAssistant もこのフィールドをそのまま通している。ここでさらにゲートをかけると参照側と食い違い、
      // queryProjectionParity テストがフレーム数の不一致として即座に報告する。
      // 【注意: 実装との差異】基準コミット時点のリポジトリには queryProjectionParity.test.ts が存在しない
      // （他のテストのコメントからも参照されているが、ファイルは見当たらない）。
      if (ctx.includePartialMessages) {
        yield buildPartialAssistant(event, ctx);
      }
      const text = extractTextFromStreamEvent(event.event);
      if (text) onResponseText(text);
      break;
    }

    case 'assistant_block':
      if (ctx.includePartialMessages) {
        yield buildAssistantBlock(event, ctx);
      }
      break;

    case 'command_lifecycle':
      yield {
        type: 'command_lifecycle',
        command_uuid: event.uuid,
        state: event.state,
        uuid: randomUUID(),
        session_id: ctx.sessionId,
      };
      break;

    case 'assistant':
      yield* splitAssistantForSdk(event, ctx.sessionId);
      break;

    case 'user':
      yield* splitUserForSdk(event, ctx.sessionId);
      break;

    case 'attachment': {
      // queued_command 附件要投成 SDK user 帧，宿主才看得见 turn 中途插入的指令。
      // queued_command 添付は SDK の user フレームとして写像する必要がある。そうしないとホストはターン途中に
      // 差し込まれた指示を見ることができない。
      // 【補足】isMeta（内部用メタ指示）は基本的に出さないが、タスク通知（バックグラウンドタスク完了など）だけは
      // 例外として出す。タスク通知なら、先に task_notification の system フレームを出してから user フレームを出す。
      // `as unknown as X` は互換性のない型への二段階キャスト（型チェックを意図的にすり抜ける）。
      const att = event.attachment;
      const queuedCommand =
        att?.type === 'queued_command'
          ? (att as unknown as QueuedCommandAttachment)
          : undefined;
      const isTaskNotification =
        queuedCommand !== undefined &&
        deriveOrigin(queuedCommand)?.kind === 'task-notification';
      if (queuedCommand && (!queuedCommand.isMeta || isTaskNotification)) {
        const text = extractQueuedCommandText(queuedCommand.prompt);
        if (text) {
          if (isTaskNotification) {
            const notification = projectQueuedTaskNotification(
              text,
              ctx.sessionId,
            );
            if (notification) yield notification;
          }
          yield {
            type: 'user',
            message: {
              role: 'user',
              content: [{ type: 'text', text }],
            },
            parent_tool_use_id: null,
            uuid: queuedCommand.source_uuid ?? event.uuid ?? randomUUID(),
            session_id: ctx.sessionId,
            timestamp: event.timestamp,
            isReplay: true,
            ...(isTaskNotification
              ? {
                  isSynthetic: true,
                  origin: { kind: 'task-notification' },
                }
              : {}),
          } as unknown as SDKMessage;
        }
      }
      break;
    }

    case 'system':
      if (TASK_LIFECYCLE_SUBTYPES.has(event.subtype)) {
        yield projectTaskSystemEventForSdk(event, ctx.sessionId);
      } else if (event.subtype === 'api_retry') {
        yield projectApiRetrySystemEvent(event, ctx);
      } else if (event.subtype === 'model_queue_status') {
        yield projectModelQueueStatusSystemEvent(event, ctx);
      } else if (event.subtype === 'compact_boundary') {
        yield projectCompactBoundaryForSdk(event, ctx.sessionId, 'auto');
      }
      break;

    default:
      break;
  }
}

// 【補足】キューに積まれたコマンドの prompt（文字列、またはコンテンツブロック配列）から、テキスト部分だけを連結して返す。
function extractQueuedCommandText(prompt: unknown): string {
  if (typeof prompt === 'string') return prompt;
  if (!Array.isArray(prompt)) return '';
  return (prompt as ContentBlockParam[])
    .filter(
      (b): b is Extract<ContentBlockParam, { type: 'text' }> =>
        (b as { type?: string })?.type === 'text' &&
        typeof (b as { text?: unknown }).text === 'string',
    )
    .map((b) => b.text)
    .join('');
}

// 【補足】API リトライ通知（何回目か、最大回数、待ち時間、エラー内容）を SDK の system/api_retry フレームにする。
function projectApiRetrySystemEvent(
  event: Extract<QueryEvent, { type: 'system' }>,
  ctx: QueryProjectionContext,
): SDKMessage {
  const retryEvent = event as typeof event & {
    attempt: number;
    max_retries: number;
    retry_delay_ms: number;
    error_status: number | null;
    error: string;
  };
  return {
    type: 'system',
    subtype: 'api_retry',
    attempt: retryEvent.attempt,
    max_retries: retryEvent.max_retries,
    retry_delay_ms: retryEvent.retry_delay_ms,
    error_status: retryEvent.error_status,
    error: retryEvent.error,
    uuid: retryEvent.uuid,
    session_id: retryEvent.sessionId ?? ctx.sessionId,
  } as SDKMessage;
}

// 【補足】モデル呼び出しのキュー待ち状態（待ち順、待ち時間、サービス可用性など）を SDK のフレームにする。
function projectModelQueueStatusSystemEvent(
  event: Extract<QueryEvent, { type: 'system' }>,
  ctx: QueryProjectionContext,
): SDKMessage {
  return {
    type: 'system',
    subtype: 'model_queue_status',
    status: event.status,
    request_id: event.request_id,
    request_set_id: event.request_set_id,
    model_key: event.model_key,
    queue_type: event.queue_type,
    queue_count: event.queue_count,
    wait_time_ms: event.wait_time_ms,
    queue_wait_elapsed_ms: event.queue_wait_elapsed_ms,
    queue_max_wait_ms: event.queue_max_wait_ms,
    service_available: event.service_available,
    uuid: event.uuid,
    session_id: event.sessionId ?? ctx.sessionId,
  } as unknown as SDKMessage;
}

function buildPartialAssistant(
  event: Extract<QueryEvent, { type: 'stream_event' }>,
  ctx: QueryProjectionContext,
): SDKMessage {
  const sessionId = event.session_id ?? ctx.sessionId;
  const projected = projectModelStreamEventForSdk(event.event, event.requestId);
  // 分块 Assistant 早于计量结算，完整 Assistant 又可能被去重；在最终 usage 补回计费字段。
  // 分割された Assistant は計量（課金）の確定より先に出され、完全な Assistant は重複排除される可能性がある。
  // そのため最終的な usage（message_delta）に課金関連フィールドを補う。
  if (projected.type === 'message_delta' && event.requestId) {
    projected.usage = {
      ...projected.usage,
      ...getRequestUsageBilling(sessionId, event.requestId),
    };
  }
  return {
    type: 'stream_event',
    event: projected,
    parent_tool_use_id: event.parent_tool_use_id ?? null,
    ...(event.abandoned_blocks
      ? { abandoned_blocks: structuredClone(event.abandoned_blocks) }
      : {}),
    uuid: randomUUID(),
    session_id: sessionId,
  } as SDKMessage;
}

// 【補足】ブロック単位で確定した assistant 内容（includePartialMessages 有効時のみ）を SDK の assistant フレームにする。
function buildAssistantBlock(
  event: Extract<QueryEvent, { type: 'assistant_block' }>,
  ctx: QueryProjectionContext,
): SDKMessage {
  return {
    type: 'assistant',
    ...projectModelMessageForSdk(
      event.message,
      event.requestId,
      event.mcpToolIdentities,
    ),
    parent_tool_use_id: null,
    uuid: randomUUID(),
    session_id: ctx.sessionId,
  } as SDKMessage;
}

/**
 * 排干子 agent 攒下的任务生命周期事件。
 *
 * 提交开始与结束各调一次：结束时那一次兜住「turn 收尾期间后台任务才报状态」的窗口。
 *
 * 日本語
 * 子エージェントが溜めたタスクのライフサイクルイベントを吸い出す。
 *
 * 送信の開始時と終了時に 1 回ずつ呼ぶ: 終了時の呼び出しは「ターンの後片付け中にバックグラウンドタスクが状態を
 * 報告してきた」という隙間を拾うためのもの。
 */
export function* drainPendingTaskSystemEvents(
  sessionId: string,
): Generator<SDKMessage> {
  for (const event of drainSubagentSdkEvents(
    sessionId,
    isTransientSystemMessage,
  )) {
    yield projectTaskSystemEventForSdk(
      event as Extract<QueryEvent, { type: 'system' }>,
      sessionId,
    );
  }
}

/**
 * prompt 本体是一条任务通知 XML 时，先投一条 `task_notification` system 帧。
 * 非任务通知回 null。
 *
 * 日本語
 * prompt の本体がタスク通知の XML であれば、先に `task_notification` の system フレームを 1 つ出す。
 * タスク通知でなければ null を返す。
 * 【補足】内部の状態 'killed' は SDK 上では 'stopped' として出す。
 */
export function projectQueuedTaskNotification(
  promptText: string,
  sessionId: string,
): SDKMessage | null {
  const parsed = parseTaskNotificationXml(promptText);
  if (!parsed || !parsed.status) return null;
  return {
    type: 'system',
    subtype: 'task_notification',
    task_id: parsed.taskId,
    tool_use_id: parsed.toolUseId,
    status: parsed.status === 'killed' ? 'stopped' : parsed.status,
    output_file: parsed.outputFile,
    summary: parsed.summary,
    uuid: randomUUID(),
    session_id: sessionId,
  } as SDKMessage;
}

// 【補足】セッションの状態変化（idle / running / requires_action＝権限確認待ちなど）を通知するフレームを作る。
export function buildSessionStateChanged(
  state: 'idle' | 'running' | 'requires_action',
  sessionId: string,
): SDKMessage {
  return {
    type: 'system',
    subtype: 'session_state_changed',
    state,
    uuid: randomUUID(),
    session_id: sessionId,
  } as SDKMessage;
}

/** 把累计器的按模型用量补上 credits，并填 SDKResultMessage 需要的两个占位字段。 （累積器のモデル別使用量に credits を補い、SDKResultMessage が必要とする 2 つのプレースホルダーフィールドを埋める） */
// 【補足】プレースホルダーは contextWindow と maxOutputTokens（常に 0）。credits の履歴が不完全なら credits は付けない。
function buildModelUsageOutput(
  modelUsage: Record<string, ModelUsageEntry>,
  credits: ReturnType<typeof getSessionCreditsSnapshot>,
): Record<string, ModelUsage> {
  const result: Record<string, ModelUsage> = {};
  const models = new Set([
    ...Object.keys(modelUsage),
    ...Object.keys(credits.byModel),
  ]);
  for (const model of models) {
    const usage = modelUsage[model] ?? {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadInputTokens: 0,
      cacheCreationInputTokens: 0,
      webSearchRequests: 0,
      costUSD: 0,
    };
    const modelCredits = credits.byModel[model]?.credits;
    result[model] = {
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      cacheReadInputTokens: usage.cacheReadInputTokens,
      cacheCreationInputTokens: usage.cacheCreationInputTokens,
      webSearchRequests: usage.webSearchRequests,
      costUSD: usage.costUSD,
      contextWindow: 0,
      maxOutputTokens: 0,
      ...(modelCredits !== undefined && !credits.historyIncomplete
        ? { credits: modelCredits }
        : {}),
    };
  }
  return result;
}

// 【補足】成功時の `result` フレームを作る。terminal（クエリループの終了情報）から所要時間・ターン数・usage・
// 終了理由を、acc から API 所要時間・停止理由・モデル別使用量・権限拒否を取り出して 1 つにまとめる。
// total_cost_usd は常に 0（コストは USD ではなく credits で表す）。
export function buildResultSuccess(
  result: string,
  terminal: Terminal | null,
  acc: ResultAccumulator,
  sessionId: string,
  isError = false,
  origin?: SDKMessageOrigin,
): SDKMessage {
  const credits = getSessionCreditsSnapshot(sessionId);
  const terminalReason = terminal ? terminalResultReason(terminal) : undefined;
  return {
    type: 'result',
    subtype: 'success',
    duration_ms: terminal?.durationMs ?? 0,
    duration_api_ms: acc.apiDurationMs,
    is_error: isError,
    num_turns: terminal?.numTurns ?? 0,
    result,
    stop_reason: acc.lastStopReason,
    ...(terminalReason ? { terminal_reason: terminalReason } : {}),
    total_cost_usd: 0,
    total_credits: credits.totalCredits,
    ...(credits.historyIncomplete ? { credits_history_incomplete: true } : {}),
    usage: cloneUsageForSdkResult(terminal?.usage),
    modelUsage: maskModelUsageForSdkOutput(
      buildModelUsageOutput(acc.modelUsage, credits),
    ),
    permission_denials: acc.permissionDenials,
    fast_mode_state: 'off',
    ...(origin ? { origin } : {}),
    uuid: randomUUID(),
    session_id: sessionId,
  } as SDKMessage;
}

export function buildMaxTurnsErrorInfo(
  numTurns: number,
  maxTurns: number | undefined,
): { errors: string[]; terminalReason: 'max_turns' } {
  // 循环只有在配了上限时才会以 `max_turns` 终止，所以 numTurns 只是那个不可达分支的兜底。
  // ループが `max_turns` で終わるのは上限が設定されている場合だけなので、numTurns は到達しない分岐のための保険にすぎない。
  return {
    errors: [`Reached maximum number of turns (${maxTurns ?? numTurns})`],
    terminalReason: 'max_turns',
  };
}

// 【補足】エラー時の `result` フレームを作る。subtype はエラーの種類（実行中エラー / ターン数上限 / 予算上限 /
// 構造化出力のリトライ上限）。error_code は明示指定 → 例外オブジェクト → エラーメッセージの順で求める。
// 最後に core の normalizeSdkErrorResult() で SDK 向けに正規化する。
export function buildResultError(
  subtype:
    | 'error_during_execution'
    | 'error_max_turns'
    | 'error_max_budget_usd'
    | 'error_max_structured_output_retries',
  info: {
    errors: string[];
    error?: unknown;
    durationMs: number;
    numTurns: number;
    usage?: NonNullableUsage;
    resultAcc?: ResultAccumulator;
    origin?: SDKMessageOrigin;
    terminalReason?: string;
    errorCode?: number | string;
  },
  sessionId: string,
): SDKMessage {
  const errorCode =
    info.errorCode ??
    (info.error !== undefined
      ? getResultErrorCode(info.error)
      : getResultErrorCodeFromMessages(info.errors));
  const credits = getSessionCreditsSnapshot(sessionId);
  return normalizeSdkErrorResult(
    {
      type: 'result',
      subtype,
      duration_ms: info.durationMs,
      duration_api_ms: info.resultAcc?.apiDurationMs ?? 0,
      is_error: true,
      num_turns: info.numTurns,
      stop_reason: info.resultAcc?.lastStopReason ?? null,
      total_cost_usd: 0,
      total_credits: credits.totalCredits,
      ...(credits.historyIncomplete
        ? { credits_history_incomplete: true }
        : {}),
      usage: cloneUsageForSdkResult(info.usage),
      modelUsage: maskModelUsageForSdkOutput(
        buildModelUsageOutput(info.resultAcc?.modelUsage ?? {}, credits),
      ),
      permission_denials: info.resultAcc?.permissionDenials ?? [],
      errors: info.errors,
      ...(info.terminalReason ? { terminal_reason: info.terminalReason } : {}),
      ...(errorCode !== undefined ? { error_code: errorCode } : {}),
      fast_mode_state: 'off',
      ...(info.origin ? { origin: info.origin } : {}),
      uuid: randomUUID(),
      session_id: sessionId,
    },
    info.error,
  ) as SDKMessage;
}

/**
 * `Terminal` 里那几个要直接变成错误 result 文案的原因。
 *
 * hook 在模型调用前（`continue:false`）结束本轮时没有产生任何回答，不能按空回答的
 * success 上报；把 hook 的 stopReason 写进 errors，调用方才能区分「策略阻断」与
 * 「模型返回空」。
 *
 * 日本語
 * `Terminal` のうち、エラー result の文言に直接変換すべき終了理由。
 *
 * hook がモデル呼び出し前に（`continue:false` で）ターンを終わらせた場合、回答は何も生成されていないので、
 * 空の回答として success を報告してはならない。hook の stopReason を errors に書き込むことで、呼び出し側は
 * 「ポリシーによるブロック」と「モデルが空を返した」を区別できる。
 * 【補足】該当しない終了理由なら null を返し、呼び出し側は通常の success として扱う。
 */
export function terminalResultErrorMessage(
  terminal: Terminal,
): string | null {
  if (terminal.terminalDetail === 'hook_stopped' && terminal.numTurns === 0) {
    return terminal.hookStopReason
      ? `Operation stopped by hook: ${terminal.hookStopReason}`
      : 'Operation stopped by hook';
  }
  switch (terminal.reason) {
    case 'abort':
      return 'Operation aborted';
    case 'repeated_tool_call_denied':
      return 'Repeated tool execution was stopped. Change your prompt and continue.';
    default:
      return null;
  }
}

/**
 * SDK result 的 `terminal_reason`。`repeated_tool_call_denied` 走的是自己的
 * `Terminal.reason`，没有 `abortKind`；只读 abortKind 会把这个终止原因整个丢掉，
 * 宿主只能按通用执行错误兜底（与 core query-engine 的 terminalResultReason 同式）。
 * `terminalDetail` 同理：hook 结束本轮时只有它能表达终止原因。
 *
 * 日本語
 * SDK result の `terminal_reason`。`repeated_tool_call_denied` は独自の `Terminal.reason` を使い、`abortKind` を
 * 持たない。abortKind だけを読むとこの終了理由がまるごと失われ、ホストは汎用の実行エラーとして扱うしかなくなる
 * （core の query-engine にある terminalResultReason と同じ式）。`terminalDetail` も同様: hook がターンを終わらせた
 * ときは、それだけが終了理由を表現できる。
 * 【注意: 実装との差異】基準コミット時点では core 側に query-engine.ts や terminalResultReason は見当たらず、
 * 「同じ式」の参照先は既に存在しない（この関数が唯一の実装）。
 */
export function terminalResultReason(terminal: Terminal): string | undefined {
  if (terminal.reason === 'repeated_tool_call_denied') {
    return terminal.reason;
  }
  return terminal.abortKind ?? terminal.terminalDetail;
}
