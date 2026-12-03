/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import {
  CoreEvent,
  CoreToolCallStatus,
  coreEvents,
  type McpProgressPayload,
  type SDKMessage,
  type ToolCallSnapshotSubscriber,
} from '@qwen-code/core';

/** Observe child calls across CodeMode and CodeModeWait for the live host stream only. */
// ライブのホストストリームに限り、CodeMode と CodeModeWait をまたいで子呼び出しを監視する。
//
// 【補足】このファイルの役割:
// - CodeMode は、モデルが書いたスクリプトの中から複数のツールを呼び出せる仕組み。スクリプト内で
//   呼ばれた「子ツール呼び出し」はモデルの tool_use として現れないため、そのままではホスト
//   （SDK クライアント UI 等）から見えない。
// - この関数はツール呼び出しスナップショットを購読し、子呼び出しごとに
//   `system/host_tool_use`（開始）と `system/host_tool_result`（結果）のメッセージを合成して送る。
//   さらに MCP ツールの進捗イベント（McpProgress）を `tool_progress` メッセージとして中継する。
// - 呼び出し元: thread-manager/thread-session/threadSession.ts。戻り値は購読解除関数で、
//   セッション終了時に呼ばれる。
// - 内部状態:
//   schedulers: toolCallScopeId（ツールスケジューラ単位）→ そこで見た callId の集合
//   calls: callId → ツール名・親 tool_use_id・開始時刻・終了済みフラグ（進捗の経過秒計算に使う）
export function attachSessionCodeModeTools(params: {
  snapshots: ToolCallSnapshotSubscriber;
  sessionId: string;
  emitMessage: (message: SDKMessage) => void;
}): () => void {
  const schedulers = new Map<string, Set<string>>();
  const calls = new Map<string, {
    name: string;
    parentToolUseId: string | null;
    startedAt: number;
    ended: boolean;
  }>();
  const unsubscribe = params.snapshots.subscribeToolCallSnapshots(snapshot => {
    const { rootToolUseId, parentToolUseId } = snapshot.codeMode ?? {};
    const known = schedulers.get(snapshot.toolCallScopeId) ?? new Set<string>();
    schedulers.set(snapshot.toolCallScopeId, known);
    for (const call of snapshot.toolCalls) {
      const { callId, name, args } = call.request;
      const envelope = {
        type: 'system' as const,
        code_mode_tool_use_id: rootToolUseId,
        session_id: params.sessionId,
        parent_tool_use_id: parentToolUseId ?? null,
      };
      // 【補足】初めて見る callId なら登録し、CodeMode 配下（rootToolUseId あり）なら host_tool_use を送る。
      // CodeMode 外の通常呼び出しも calls に登録するのは、MCP 進捗通知の中継に使うため。
      if (!known.has(callId)) {
        known.add(callId);
        calls.set(callId, {
          name,
          parentToolUseId: snapshot.codeMode
            ? parentToolUseId ?? null
            : call.request.parentCallId ?? null,
          startedAt: call.startTime ?? Date.now(),
          ended: false,
        });
        if (rootToolUseId) params.emitMessage({
          ...envelope,
          code_mode_tool_use_id: rootToolUseId,
          subtype: 'host_tool_use',
          uuid: randomUUID(),
          message: { role: 'assistant', content: [{
            type: 'tool_use', id: callId, name, input: { ...args },
          }] },
        });
      }
      // 【補足】`!` は非 null アサーション（直前で必ず set 済みなので undefined にならないとコンパイラに伝える）。
      // 実行開始時刻が分かれば startedAt を更新し、キュー待ち時間を経過秒に含めないようにする。
      const state = calls.get(callId)!;
      if (call.status === CoreToolCallStatus.Executing && call.executionStartedAt !== undefined) {
        state.startedAt = call.executionStartedAt;
      }
      // 【補足】`'response' in call` は型ガード。完了状態の呼び出しだけが response を持つので、
      // ここで絞り込んでから hostResult（ホスト向けに整形済みの結果）を取り出す。結果は 1 回だけ送る。
      const hostResult = 'response' in call ? call.response.hostResult : undefined;
      if (!state.ended && hostResult && rootToolUseId) {
        state.ended = true;
        const { content, is_error, tool_use_result, tool_result_meta } = hostResult;
        params.emitMessage({
          ...envelope,
          code_mode_tool_use_id: rootToolUseId,
          subtype: 'host_tool_result',
          uuid: randomUUID(),
          message: { role: 'user', content: [{
            type: 'tool_result', tool_use_id: callId, content,
            ...(is_error === undefined ? {} : { is_error }),
          }] },
          ...(tool_use_result === undefined ? {} : { tool_use_result }),
          ...(tool_result_meta === undefined ? {} : { tool_result_meta }),
        });
      }
      if (!snapshot.codeMode && (call.status === CoreToolCallStatus.Success ||
          call.status === CoreToolCallStatus.Error || call.status === CoreToolCallStatus.Cancelled)) {
        state.ended = true;
      }
    }
    // 【補足】CodeMode 外の呼び出しは終端ステータスで終了扱いにする（以後の進捗は送らない）。
    // スナップショットの toolCalls が空＝そのスケジューラの処理が一巡したので、状態を掃除してメモリリークを防ぐ。
    if (snapshot.toolCalls.length === 0) {
      for (const id of known) calls.delete(id);
      schedulers.delete(snapshot.toolCallScopeId);
    }
  });
  // 【補足】MCP サーバーが送る進捗通知を受け、自セッションかつ未終了の呼び出しなら tool_progress を送る。
  // coreEvents はプロセス全体の共有バスなので sessionId で自分の分だけに絞る。
  const onProgress = (event: McpProgressPayload) => {
    if (event.sessionId !== params.sessionId) return;
    const call = calls.get(event.callId);
    if (!call || call.ended) return;
    params.emitMessage({
      type: 'tool_progress',
      uuid: randomUUID(),
      session_id: params.sessionId,
      tool_use_id: event.callId,
      tool_name: call.name,
      parent_tool_use_id: call.parentToolUseId,
      elapsed_time_seconds: Math.max(0, Math.floor((Date.now() - call.startedAt) / 1000)),
      mcp: {
        server_name: event.serverName,
        progress: event.progress,
        ...(event.total === undefined ? {} : { total: event.total }),
        ...(event.message === undefined ? {} : { message: event.message }),
      },
    });
  };
  coreEvents.on(CoreEvent.McpProgress, onProgress);
  return () => {
    unsubscribe();
    coreEvents.off(CoreEvent.McpProgress, onProgress);
    calls.clear();
    schedulers.clear();
  };
}
