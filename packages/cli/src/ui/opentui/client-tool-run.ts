/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Client-initiated tool scheduling for the OpenTUI backend (audit 01 G-6b).
 *
 * Ink commands that return `{ type: 'tool' }` (/restore, /setup-github) are
 * scheduled through `useGeminiStream`'s `schedule_tool` branch: a
 * `ToolCallRequestInfo` with `isClientInitiated: true` goes to the
 * `CoreToolScheduler`, and the completed calls are NOT fed back to the model
 * (useGeminiStream only submits functionResponses for provider-initiated
 * calls). This module reproduces that one-shot schedule as a neutral event
 * stream the backend folds into its transcript, using the same scheduler
 * callbacks the live turn uses (approval requests included).
 *
 * 日本語
 * OpenTUI バックエンド向けの、クライアント起点のツールスケジューリング（監査 01 G-6b）。
 *
 * `{ type: 'tool' }` を返す Ink のコマンド（/restore、/setup-github）は、`useGeminiStream` の
 * `schedule_tool` 分岐を通じてスケジュールされる: `isClientInitiated: true` を持つ
 * `ToolCallRequestInfo` が `CoreToolScheduler` に渡され、完了したツール呼び出しはモデルに
 * 返されない（useGeminiStream はプロバイダー（モデル）起点の呼び出しに対してだけ functionResponse を
 * 送信する）。このモジュールはその 1 回限りのスケジュールを、バックエンドが会話記録に畳み込む
 * 中立的なイベントストリームとして再現する。使うスケジューラーのコールバックは、通常のターンと
 * 同じもの（承認要求を含む）である。
 *
 * 【補足】このファイルの役割: clientToolEvents() という非同期ジェネレーターを提供し、ユーザーのコマンドから
 * 直接ツールを 1 つ実行して、その進行を OpenTuiStreamEvent（./event-adapter.ts）として順に返す。
 * 【推測】現時点で packages/cli/src 内の import は client-tool-run.test.ts のみ確認できた。
 */

import {
  CoreToolScheduler,
  type Config,
  type ToolCallConfirmationDetails,
  type ToolCallRequestInfo,
} from '@qwen-code/qwen-code-core';
import { toolResultEvent, type OpenTuiStreamEvent } from './event-adapter.js';

// 【補足】完了したツール呼び出しの、このモジュールが必要とする部分だけを緩く型付けしたもの。
// core の厳密な型（状態ごとの共用体）に依存せずに済むよう、unknown を多用している。
interface LooseCompletedCall {
  request: { callId: string; name?: string; args?: unknown };
  status: string;
  response?: {
    responseParts?: unknown[];
    resultDisplay?: unknown;
    error?: unknown;
  };
}

export interface ClientToolRunOptions {
  /**
   * Scheduler-level confirmation requests (DEFAULT mode edit/exec approval).
   * The backend renders the dialog and resolves the call through
   * `confirmationDetails.onConfirm`; without it the call never settles.
   *
   * 日本語
   * スケジューラーレベルの確認要求（DEFAULT モードでの編集/実行の承認）。
   * バックエンドがダイアログを描画し、`confirmationDetails.onConfirm` を通じて呼び出しを解決する。
   * これが無いと、承認待ちの呼び出しはいつまでも完了しない。
   */
  onWaitingCall?: (call: {
    callId: string;
    name: string;
    confirmationDetails: ToolCallConfirmationDetails;
  }) => void;
}

/**
 * Runs one client-initiated tool call through the real CoreToolScheduler and
 * yields neutral events (tool-start → args/output/result → tool-end, ending
 * with `done`). Esc aborts through the signal.
 *
 * 日本語
 * クライアント起点のツール呼び出しを 1 つ、本物の CoreToolScheduler で実行し、中立的なイベントを
 * yield する（tool-start → args/output/result → tool-end、最後に `done`）。Esc はシグナル経由で中断する。
 *
 * 【補足】async function* は非同期ジェネレーター。呼び出し側は for await (const ev of clientToolEvents(...))
 * で、イベントが生成されるたびに 1 つずつ受け取れる（Java の Iterator を非同期にしたようなもの）。
 * 処理の流れ:
 * 1. 一意な callId を作り、tool-start と（引数があれば）tool-args を yield する
 * 2. CoreToolScheduler を作り、全呼び出し完了（onAllToolCallsComplete）を Promise で待つ
 *    （承認待ちになったら onWaitingCall で 1 回だけ通知する）
 * 3. 完了した各呼び出しの結果表示と tool-end（ok / error / cancelled）を yield する
 * 4. 最後に done を yield する
 */
export async function* clientToolEvents(
  config: Config,
  toolName: string,
  toolArgs: Record<string, unknown>,
  signal?: AbortSignal,
  options?: ClientToolRunOptions,
): AsyncGenerator<OpenTuiStreamEvent> {
  // 【補足】signal が無い場合は、決して中断されないダミーのシグナルを使う。
  const abort = signal ?? new AbortController().signal;
  const callId = `${toolName}-${Date.now()}-${Math.random().toString(16).slice(2)}`;
  const request: ToolCallRequestInfo = {
    callId,
    name: toolName,
    args: toolArgs,
    isClientInitiated: true,
    prompt_id: `opentui-cmd-${Date.now()}`,
  };

  yield { type: 'tool-start', id: callId, tool: toolName, title: toolName };
  const formattedArgs = JSON.stringify(toolArgs ?? {});
  if (formattedArgs !== '{}') {
    yield { type: 'tool-args', id: callId, args: formattedArgs };
  }

  let waitingSeen = false;
  const completed = await new Promise<LooseCompletedCall[]>((resolve) => {
    const scheduler = new CoreToolScheduler({
      config,
      getPreferredEditor: () => undefined,
      onEditorClose: () => {},
      // No outputUpdateHandler: like the live turn, the completion path
      // emits the full result; execution-time chunks are not streamed.
      // outputUpdateHandler は渡さない: 通常のターンと同様、完了時の経路が結果全体を出力する。
      // 実行中の出力チャンクはストリーミングしない。
      onToolCallsUpdate: (calls) => {
        if (!options?.onWaitingCall) return;
        for (const call of calls) {
          if (call.status !== 'awaiting_approval') continue;
          if (waitingSeen) continue;
          waitingSeen = true;
          options.onWaitingCall({
            callId: call.request.callId,
            name: call.request.name,
            confirmationDetails: call.confirmationDetails,
          });
        }
      },
      onAllToolCallsComplete: async (calls) => {
        resolve(calls as unknown as LooseCompletedCall[]);
      },
    });
    void scheduler.schedule([request], abort);
  });

  for (const call of completed) {
    const result = toolResultEvent(
      call.request.callId,
      call.response?.resultDisplay,
    );
    if (result) yield result;
    const failed = call.status === 'error' || call.status === 'cancelled';
    yield {
      type: 'tool-end',
      id: call.request.callId,
      success: !failed,
      summary: failed
        ? call.status === 'cancelled'
          ? 'cancelled'
          : 'error'
        : 'ok',
    };
  }
  // Client-initiated tools never feed the model back (ink parity: only
  // provider-initiated calls become functionResponses).
  // クライアント起点のツールは結果をモデルへ返さない（Ink と同等: functionResponse になるのは
  // プロバイダー起点の呼び出しだけ）。
  yield { type: 'done' };
}
