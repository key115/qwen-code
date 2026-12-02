/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: core の共有エージェントループ（core/agent-loop.ts の runAgentLoop）が
// 要求するツール実行器インターフェース AgentLoopToolExecutor を、Ink TUI 側の既存ツールスケジューラー
// （useReactToolScheduler の ScheduleFn）に橋渡しするアダプター。
// これにより、ループ本体は core に共通化しつつ、TUI のツールグループ表示・承認ダイアログ・
// Mod ツールミドルウェアはそのまま使える。
// 主な呼び出し元: ui/hooks/use-llm-stream.ts（createInkToolExecutor を生成して shared-loop-round に渡す）。

import type {
  AgentLoopSettledCall,
  AgentLoopToolExecutor,
} from '@qwen-code/qwen-code-core/core/agent-loop.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import type { InteractiveToolCall } from '../../services/interactive-mod-tool-scheduler.js';
import type { ScheduleFn } from './useReactToolScheduler.js';

const debugLogger = createDebugLogger('INK_TOOL_EXECUTOR');

/**
 * Runs the shared loop's tool batches on the TUI's scheduler, so the tool
 * group, its approvals and the Mod tool middleware stay as they are.
 *
 * The scheduler queues a batch as one, so each call is offered to the loop's
 * `beforeLaunch` when the batch is scheduled rather than right before its own
 * launch; the TUI refuses no launch there.
 *
 * `onSettled` runs as soon as the scheduler completes the batch, before the
 * loop finalizes its results, with the calls as the scheduler reported them.
 * It runs inside the scheduler's completion callback, right after the
 * scheduler cleared its display list, so a tool group committed there lands
 * in the same render as the clear (#9420). The batch settles once the
 * promise `onSettled` returns does, or at once when it throws.
 *
 * The scheduler's completion callback returns once `schedulerHold` settles,
 * so the scheduler starts no queued batch until the caller decided what
 * follows this one. The batch does not wait for it.
 *
 * 日本語
 * 共有ループのツールバッチを TUI のスケジューラー上で実行する。これによりツールグループ表示、
 * 承認、Mod ツールミドルウェアは従来どおりに保たれる。
 *
 * スケジューラーはバッチを一括でキューに入れるため、各呼び出しはループの `beforeLaunch` に
 * 「各自の起動直前」ではなく「バッチをスケジュールした時点」でまとめて渡される。TUI はここで起動を拒否しない。
 *
 * `onSettled` はスケジューラーがバッチを完了した直後、ループが結果を確定する前に、
 * スケジューラーが報告したとおりの呼び出し一覧を引数に実行される。これはスケジューラーの
 * 完了コールバック内、スケジューラーが表示リストをクリアした直後に走るため、そこで確定（commit）した
 * ツールグループはクリアと同じ描画フレームに載る（#9420）。バッチは `onSettled` が返した Promise が
 * 解決した時点、または `onSettled` が例外を投げた場合は即座に確定（settle）する。
 *
 * スケジューラーの完了コールバックは `schedulerHold` が確定するまで返らないため、呼び出し側が
 * 次に何をするか決めるまで、スケジューラーはキュー内の次のバッチを開始しない。バッチ自体はこれを待たない。
 *
 * 【補足】引数:
 * - schedule: TUI のツールスケジューラーへの投入関数（useReactToolScheduler.ts）。
 * - modelOverride: このバッチで使うモデル名の上書き（なければ undefined）。
 * - onSettled: バッチ完了時に呼ぶコールバック（履歴への反映など）。
 * - schedulerHold: 次バッチ開始を保留させるための Promise（任意）。
 * - abandoned: ターンが放棄されたことを示す中断シグナル（AbortSignal、任意）。
 * 戻り値はループが呼ぶ `run(requests, signal, hooks)` を持つオブジェクトで、
 * 完了した呼び出しの配列（AgentLoopSettledCall[]）で解決する Promise を返す。
 */
export function createInkToolExecutor(
  schedule: ScheduleFn,
  modelOverride: string | undefined,
  onSettled: (calls: InteractiveToolCall[]) => void | Promise<void>,
  schedulerHold?: Promise<void>,
  abandoned?: AbortSignal,
): AgentLoopToolExecutor {
  return {
    run: (requests, signal, hooks) => {
      const launched = requests.filter((request) =>
        hooks.beforeLaunch(request, []),
      );
      // 【補足】beforeLaunch が false を返した呼び出しは除外する。全部除外されたら何も投入せず空で解決。
      if (launched.length === 0) return Promise.resolve([]);
      return new Promise<AgentLoopSettledCall[]>((resolve) => {
        // 【補足】スケジューラーからのバッチ完了コールバック。success/error/cancelled の
        // 終了状態の呼び出しだけを AgentLoopSettledCall に変換する（flatMap で 0 件 or 1 件に展開）。
        const onBatchComplete = async (calls: InteractiveToolCall[]) => {
          const settledCalls = calls.flatMap((call): AgentLoopSettledCall[] =>
            call.status === 'success' ||
            call.status === 'error' ||
            call.status === 'cancelled'
              ? [
                  {
                    status: call.status,
                    request: call.request,
                    response: call.response,
                    // The Mod tool middleware counts each native attempt,
                    // and the TUI counts a cancelled call only where the
                    // current path does (not when history answered it).
                    // Mod ツールミドルウェアはネイティブ実行の試行ごとに記録済みとして数え、
                    // TUI はキャンセルされた呼び出しを、現行経路と同じ場合に限り記録済みとして数える
                    // （履歴側がすでに応答した場合は数えない）。
                    recorded:
                      call.nativeAttemptsObserved === true ||
                      call.status === 'cancelled',
                  },
                ]
              : [],
          );
          // The batch settles even when `onSettled` throws or rejects, so
          // the loop finalizes it and its caller releases what it holds.
          // `onSettled` が例外を投げても reject しても、バッチは確定させる。
          // そうすることでループはバッチを確定でき、呼び出し側は保持しているリソースを解放できる。
          // 【補足】同期例外のときは resolve してから例外を再スロー（スケジューラー側に伝える）。
          // 非同期の失敗はログに出すだけで、最終的に必ず resolve する。
          // `void` は戻り値の Promise を意図的に待たない（floating promise の lint 回避）ことを示す。
          let pending: void | Promise<void>;
          try {
            pending = onSettled(calls);
          } catch (error) {
            resolve(settledCalls);
            throw error;
          }
          void Promise.resolve(pending)
            .catch((error: unknown) => {
              debugLogger.error('Settling a shared tool batch failed:', error);
            })
            .then(() => resolve(settledCalls));
          // 【補足】schedulerHold が失敗しても無視し、確定（成功/失敗）するまで完了コールバックを返さない。
          await schedulerHold?.catch(() => {});
        };
        schedule(launched, signal, modelOverride, onBatchComplete, abandoned);
      });
    },
  };
}
