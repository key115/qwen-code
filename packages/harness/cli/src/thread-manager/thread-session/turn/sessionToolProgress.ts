/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import {
  CoreToolCallStatus,
  ROOT_TOOL_CALL_SCOPE_ID,
  SHELL_TOOL_NAME,
  POWERSHELL_TOOL_NAME,
  SHELL_PROGRESS_THRESHOLD_MS,
  SHELL_OUTPUT_PREVIEW_MAX_BYTES,
  type ToolCallSnapshotSubscriber,
  type ToolLiveOutput,
} from '@qwen-code/core';
import type {
  ThreadNotice,
  SessionToolProgress,
} from '../contract/hostContext.js';

// 【補足】このファイルの役割:
// - シェルツール（Shell / PowerShell）がフォアグラウンドで実行中の間、その出力の末尾プレビューと
//   経過時間を `toolProgress` 通知としてホストへ定期的に送る（長いコマンドの途中経過を UI に見せるため）。
// - 呼び出し元: thread-manager/thread-session/threadSession.ts の attachSessionToolProgress()。
//   戻り値は購読解除関数で、セッション終了時に呼ばれる。
// - 送信の間引き: 実行開始から SHELL_PROGRESS_THRESHOLD_MS が経つまでは出力更新を送らず、その後も
//   最短 1 秒間隔に制限する（setTimeout で遅延送信）。短いコマンドで通知が大量に出るのを防ぐ。
// - 対象外: バックグラウンド実行（run_in_background）、CodeMode 外の子呼び出し、シェル以外のツール。

// 【補足】Pick<T, K> は型 T から指定プロパティだけを抜き出した型を作るユーティリティ型。
// Preview は出力プレビュー関連の 4 項目だけ、ProgressState は呼び出し 1 件ごとの送信状態。
type Preview = Pick<
  SessionToolProgress,
  'output' | 'totalBytes' | 'totalLines' | 'previewTruncated'
>;
type ProgressState = {
  toolCallScopeId: string;
  notice: SessionToolProgress;
  pending?: Preview;
  sentAt: number;
  timer?: ReturnType<typeof setTimeout>;
};

// 尾部窗口按 UTF-8 字节裁剪，不能从多字节字符中间解码。
// （末尾ウィンドウは UTF-8 のバイト数で切り出す。マルチバイト文字の途中からデコードしてはならない）
// 【補足】UTF-8 の継続バイトは上位 2 ビットが `10`（`& 0xc0 === 0x80`）。切り出し開始位置が
// 継続バイトなら先へ進め、必ず文字の先頭バイトから始める（日本語などの文字化けを防ぐ）。
// 切り詰めが起きた場合、または全体バイト数がプレビューより大きい場合は previewTruncated: true を付ける。
function preview(live: ToolLiveOutput | undefined): Preview {
  const structured =
    typeof live === 'object' && live !== null && 'isShellLiveOutput' in live
      ? live
      : undefined;
  const text = typeof live === 'string' ? live : (structured?.output ?? '');
  const bytes = Buffer.from(text);
  let start = Math.max(0, bytes.length - SHELL_OUTPUT_PREVIEW_MAX_BYTES);
  while (start < bytes.length && (bytes[start] & 0xc0) === 0x80) start++;
  const count = (n: unknown): number | undefined =>
    typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 ? n : undefined;
  const totalBytes = count(structured?.totalBytes);
  const totalLines = count(structured?.totalLines);
  return {
    output: bytes.subarray(start).toString('utf8'),
    ...(totalBytes !== undefined ? { totalBytes } : {}),
    ...(totalLines !== undefined ? { totalLines } : {}),
    ...(start > 0 || (totalBytes !== undefined && totalBytes > bytes.length)
      ? { previewTruncated: true }
      : {}),
  };
}

/** 会话所有的只读观察器；不干预执行、权限或后台切换。 （セッションが所有する読み取り専用の観察者。実行・権限・バックグラウンド切り替えには一切介入しない） */
export function attachSessionToolProgress(params: {
  snapshots: ToolCallSnapshotSubscriber;
  emitNotice: (notice: ThreadNotice) => void;
}): () => void {
  // 【補足】active: 実行中で進捗を送っている呼び出し（callId → 状態）。
  // ended: 既に 'ended' を送った callId → スコープ ID。スナップショットに残っている間に
  // 再び running として拾い直さないための記録。
  const active = new Map<string, ProgressState>();
  const ended = new Map<string, string>();
  let disposed = false;
  // 【補足】sequence を 1 増やし経過時間を更新して送る。ホストは sequence で順序・重複を判断できる。
  const send = (state: ProgressState) => {
    state.notice = {
      ...state.notice,
      sequence: state.notice.sequence + 1,
      elapsedMs: Math.max(0, Date.now() - state.notice.startedAtMs),
    };
    state.sentAt = Date.now();
    params.emitNotice({ ...state.notice });
  };
  const unsubscribe = params.snapshots.subscribeToolCallSnapshots(
    (snapshot) => {
      // 【補足】メインのスケジューラ（ROOT）か CodeMode のスナップショットだけを扱う
      // （サブエージェント等の別スコープは対象外）。
      // 処理の流れ:
      //   1. ended のうち、このスコープのスナップショットから消えた ID を掃除する。
      //   2. 実行中のシェル呼び出しごとに、初回なら状態を作り 'running' を即送信。
      //   3. 出力プレビューが変わっていれば pending に溜め、間引きタイマー経由で送る。
      //   4. このスコープで実行中でなくなった呼び出しは 'ended' を送り active から外す。
      if (disposed || (snapshot.toolCallScopeId !== ROOT_TOOL_CALL_SCOPE_ID && !snapshot.codeMode)) return;
      const executing = new Set<string>();
      const present = new Set(
        snapshot.toolCalls.map((call) => call.request.callId),
      );
      for (const [id, toolCallScopeId] of ended) {
        if (toolCallScopeId === snapshot.toolCallScopeId && !present.has(id)) ended.delete(id);
      }
      for (const call of snapshot.toolCalls) {
        const { callId, name, args, parentCallId } = call.request;
        if (
          call.status !== CoreToolCallStatus.Executing ||
          (parentCallId && !snapshot.codeMode) ||
          (name !== SHELL_TOOL_NAME && name !== POWERSHELL_TOOL_NAME) ||
          args['run_in_background'] === true ||
          ended.has(callId)
        )
          continue;
        executing.add(callId);
        let state = active.get(callId);
        if (!state) {
          const start = call.executionStartedAt;
          state = {
            toolCallScopeId: snapshot.toolCallScopeId,
            notice: {
              kind: 'toolProgress',
              ...(snapshot.codeMode?.parentToolUseId ? {
                parentToolUseId: snapshot.codeMode.parentToolUseId,
              } : {}),
              toolUseId: callId,
              toolName: name,
              executionId: randomUUID(),
              sequence: 0,
              phase: 'running',
              startedAtMs:
                typeof start === 'number' &&
                Number.isFinite(start) &&
                start >= 0
                  ? start
                  : Date.now(),
              elapsedMs: 0,
              output: '',
            },
            sentAt: 0,
          };
          active.set(callId, state);
          send(state);
        }
        const next = preview(call.liveOutput);
        if (
          next.output === state.notice.output &&
          next.totalBytes === state.notice.totalBytes &&
          next.totalLines === state.notice.totalLines &&
          next.previewTruncated === state.notice.previewTruncated
        ) {
          state.pending = undefined;
          continue;
        }
        // 【補足】タイマーが既に動いていれば pending を最新値に差し替えるだけ（送るのはタイマー発火時）。
        // delay は「開始から閾値まで」と「前回送信から 1 秒」の遅い方。0 なら即送信。
        // timer.unref() は、このタイマーだけが残っていても Node.js プロセスの終了を妨げないようにする指定。
        state.pending = next;
        if (state.timer) continue;
        const current = state;
        const flush = () => {
          current.timer = undefined;
          if (disposed || !current.pending || !active.has(callId)) return;
          current.notice = {
            ...current.notice,
            totalBytes: undefined,
            totalLines: undefined,
            previewTruncated: undefined,
            ...current.pending,
          };
          current.pending = undefined;
          send(current);
        };
        const delay = Math.max(
          0,
          state.notice.startedAtMs + SHELL_PROGRESS_THRESHOLD_MS - Date.now(),
          state.sentAt + 1000 - Date.now(),
        );
        if (delay === 0) flush();
        else {
          state.timer = setTimeout(flush, delay);
          state.timer.unref?.();
        }
      }
      // 【補足】終了処理: 未送信の pending があれば反映してから phase: 'ended' を送る。
      // スナップショットにまだ載っている（完了ステータス等）なら ended に記録して再検出を防ぐ。
      for (const [id, state] of active) {
        if (state.toolCallScopeId !== snapshot.toolCallScopeId) continue;
        if (executing.has(id)) continue;
        clearTimeout(state.timer);
        state.notice = {
          ...state.notice,
          ...(state.pending ? {
            totalBytes: undefined, totalLines: undefined, previewTruncated: undefined,
            ...state.pending,
          } : {}),
          phase: 'ended',
        };
        send(state);
        active.delete(id);
        if (present.has(id)) ended.set(id, snapshot.toolCallScopeId);
      }
    },
  );
  return () => {
    disposed = true;
    unsubscribe();
    for (const state of active.values()) clearTimeout(state.timer);
    active.clear();
    ended.clear();
  };
}
