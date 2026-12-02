/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { ChatRecord } from '@qwen-code/qwen-code-core/services/chatRecordingService.js';
import type { ManagedSession } from '@qwen-code/qwen-code-core/managed-runtime/managed-session-assembly.js';
import {
  assertManagedSessionDurableRef,
  type ManagedSessionEvent,
} from '@qwen-code/qwen-code-core/managed-runtime/managed-session-records.js';
import { checkHostedTodoWriteInput } from './hosted-workspace-tool-input.js';
import { readManagedMessageBody } from '@qwen-code/qwen-code-core/managed-runtime/managed-message-chunks.js';

// 【補足】このファイルの役割: Hosted セッションのジャーナルイベント 1 件を、クライアント向けの
// ツール進捗通知（ACP 風の sessionUpdate: 'tool_call' / 'tool_call_update'）に変換する。
// 呼び出し元: hosted-harness-session/observation-routes.ts（イベント購読ストリームでの変換）。
// 引数や出力本体は含めず、ツール名・呼び出し ID・状態だけを公開する（公開ポリシーのため）。
// 【補足】対象イベントと変換:
//   - message.committed（role=tool_result）: ツール結果メッセージから最終状態を得る。
//     todo_write 成功時は TODO 一覧のスナップショットも付ける。
//   - tool.intent: ツール実行開始 → status='in_progress' の 'tool_call'。
//   - tool.receipt: 実行結果の受領 → 最終状態の 'tool_call_update'。
//   それ以外のイベントや情報が欠けている場合は undefined（通知しない）を返す。
// session の型 Pick<ManagedSession, 'authority' | 'resources'> は、必要なプロパティだけを
// 取り出した型（テストで最小のモックを渡しやすい）。
export async function hostedToolProgress(
  session: Pick<ManagedSession, 'authority' | 'resources'>,
  event: ManagedSessionEvent,
): Promise<
  | {
      promptId: string;
      update: {
        sessionUpdate: 'tool_call' | 'tool_call_update';
        toolCallId: string;
        name: string;
        status: 'in_progress' | 'completed' | 'failed' | 'cancelled';
        todoSnapshot?: string;
      };
    }
  | undefined
> {
  if (
    event.kind === 'message.committed' &&
    event.payload['role'] === 'tool_result'
  ) {
    const message = JSON.parse(
      (
        await readManagedMessageBody(
          (ref) => session.resources.read(ref),
          assertManagedSessionDurableRef(
            event.payload['contentRef'],
            'tool result',
          ),
        )
      ).toString('utf8'),
    ) as ChatRecord;
    const responses =
      message.message?.parts?.flatMap((part) =>
        part.functionResponse ? [part.functionResponse] : [],
      ) ?? [];
    const response = responses[0];
    // 【補足】functionResponse がちょうど 1 件で、ID・名前・応答・Turn ID が揃っているときだけ通知する。
    if (
      responses.length !== 1 ||
      !response?.id ||
      !response.name ||
      !response.response ||
      !message.daemonPromptId
    )
      return;
    const status = terminalToolStatus(
      response.response?.['executionStatus'],
      response.response?.['error'],
    );
    if (!status) return;
    const todo =
      response.name === 'todo_write' &&
      response.response['executionStatus'] === 'success'
        ? checkHostedTodoWriteInput({ todos: response.response['todos'] })
        : undefined;
    const todoSnapshot =
      todo && !todo.error ? JSON.stringify(todo.input['todos']) : undefined;
    return {
      promptId: message.daemonPromptId,
      update: {
        sessionUpdate: 'tool_call_update',
        toolCallId: response.id,
        name: response.name,
        status,
        ...(todoSnapshot !== undefined ? { todoSnapshot } : {}),
      },
    };
  }
  if (event.kind !== 'tool.intent' && event.kind !== 'tool.receipt') return;
  // 【補足】ここから tool.intent / tool.receipt の処理。
  //   1. receipt なら同じ executionCallId を持つ直前の intent を探す。
  //   2. intent の batchId から、ツール呼び出しを含む assistant メッセージ（バッチ）を探す。
  //   3. intent の ordinal（バッチ内の何番目の functionCall か）で呼び出しを特定する。
  //   4. receipt なら toolOutcomeRef の結果本文から最終状態を決める。
  const events = session.authority.eventsInSequenceRange(1, event.sequence);
  const intent =
    event.kind === 'tool.intent'
      ? event
      : events.findLast(
          (entry) =>
            entry.kind === 'tool.intent' &&
            entry.sequence < event.sequence &&
            entry.payload['executionCallId'] ===
              event.payload['executionCallId'],
        );
  if (!intent) return;
  const batch = events.find(
    (entry) =>
      entry.kind === 'message.committed' &&
      entry.sequence < intent.sequence &&
      entry.payload['role'] === 'assistant' &&
      entry.payload['messageId'] === intent.payload['batchId'],
  );
  const ordinal = intent.payload['ordinal'];
  if (
    !batch ||
    typeof ordinal !== 'number' ||
    !Number.isSafeInteger(ordinal) ||
    ordinal < 0
  )
    return;
  const message = JSON.parse(
    (
      await readManagedMessageBody(
        (ref) => session.resources.read(ref),
        assertManagedSessionDurableRef(
          batch.payload['contentRef'],
          'tool batch',
        ),
      )
    ).toString('utf8'),
  ) as ChatRecord;
  const call = message.message?.parts?.filter((part) => part.functionCall)[
    ordinal
  ]?.functionCall;
  if (!call?.id || !call.name || !message.daemonPromptId) return;
  let status: 'in_progress' | 'completed' | 'failed' | 'cancelled' =
    'in_progress';
  if (event.kind === 'tool.receipt') {
    const outcome = JSON.parse(
      (
        await session.resources.read(
          assertManagedSessionDurableRef(
            event.payload['toolOutcomeRef'],
            'tool outcome',
          ),
        )
      ).toString('utf8'),
    ) as {
      envelope?: { executionStatus?: string };
      executionStatus?: string;
      functionResponse?: {
        response?: { executionStatus?: string; error?: unknown };
      };
    };
    const response = outcome.functionResponse?.response;
    // 【補足】結果の保存形式は複数あり得るため、envelope → トップレベル → functionResponse の順に
    // executionStatus を探す（?? で最初に見つかった値を採用）。
    const executionStatus =
      outcome.envelope?.executionStatus ??
      outcome.executionStatus ??
      response?.executionStatus;
    if (executionStatus === undefined && !response) return;
    const terminal = terminalToolStatus(executionStatus, response?.error);
    if (!terminal) return;
    status = terminal;
  }
  // Arguments and output remain behind the tool-publication policy. This
  // lifecycle feed only names the call and its durable execution state.
  // 引数と出力はツール公開ポリシー（tool-publication policy）の背後に置かれたままにする。
  // このライフサイクル通知は、呼び出しの名前と耐久化された実行状態だけを伝える。
  return {
    promptId: message.daemonPromptId,
    update: {
      sessionUpdate:
        event.kind === 'tool.intent' ? 'tool_call' : 'tool_call_update',
      toolCallId: call.id,
      name: call.name,
      status,
    },
  };
}

// 【補足】ツールの executionStatus をクライアント向けの最終状態に写像する。
// status が無い旧形式では error の有無で判定し、未知の値なら undefined（通知しない）。
function terminalToolStatus(status: unknown, error: unknown) {
  if (status === 'cancelled') return 'cancelled';
  if (status === 'success') return 'completed';
  if (status === 'error' || status === 'not_started') return 'failed';
  if (status === undefined) return error ? 'failed' : 'completed';
  return undefined;
}
