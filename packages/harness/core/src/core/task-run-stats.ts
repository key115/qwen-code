/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 1 回の query()（タスク実行）の統計を集める TaskRunStatsAccumulator を定義する。
// - クレジット（課金単位）: turn.step フックで各モデル呼び出しの使用量を受け取り合計する。
// - ループ検出・承認回数: 繰り返しツール呼び出しのガード（tool-executor/streaming/repeated-tool-call.ts）が
//   loopDetected / approvalCount / approvalRejectedCount を直接書き込む。
// 生成: event-bus/query/query-stream.ts（QueryTurn のモジュールとして登録）。
// 参照: event-bus/conversation/conversation-handler.ts が turn.run.end へ statisticsSnapshot() を渡す。
import type { ModelRequestRunnerEvent } from '../model-request/types.js';
import type {
  TurnHookModule,
  TurnStepResult,
  TurnStepStream,
} from './turn-hooks.js';

/** Credit totals a finished turn hands to its consumers. （終了したターンが利用側に渡すクレジットの合計値） */
export interface TaskStatisticsSnapshot {
  readonly totalCredits: number;
  readonly totalOriginalCredits: number;
}

/**
 * Per-query run bookkeeping: the credits a
 * turn accrued (cron splits them across the fires it served) and the doom-loop
 * counters the repeated-call guard reports into.
 *
 * 日本語
 * クエリ単位の実行記録: ターンで発生したクレジット（cron はそれを処理した各発火に分配する）と、
 * 繰り返し呼び出しガードが報告する無限ループ（doom-loop）関連のカウンター。
 */
export class TaskRunStatsAccumulator {
  // 【補足】turn.step フックとして登録するモジュール。next(input) で得た下流ストリームを
  // observeModelStep() で包み、イベントはそのまま中継しつつ最終結果の使用量だけ記録する。
  readonly turnHookModule: TurnHookModule = {
    id: 'task-run-stats',
    register: (on) => {
      on('turn.step', (_context, input, next) =>
        this.observeModelStep(next(input)),
      );
    },
  };

  loopDetected = false;
  approvalCount = 0;
  approvalRejectedCount = 0;

  private totalCredits = 0;
  private totalOriginalCredits = 0;

  // 【補足】下流ストリームのイベントをすべてそのまま yield し、完了時の結果からクレジットを集計して返す。
  // 途中で中断（利用側が return/throw）された場合は finally で下流ストリームも閉じる。
  private async *observeModelStep(stream: TurnStepStream): TurnStepStream {
    let result: TurnStepResult | undefined;
    try {
      while (true) {
        const item: IteratorResult<ModelRequestRunnerEvent, TurnStepResult> =
          await stream.next();
        if (item.done) {
          result = item.value;
          break;
        }
        yield item.value;
      }
    } finally {
      if (result === undefined) await stream.return(undefined as never);
    }
    this.recordUsage(result.usage);
    return result;
  }

  // 【補足】数値として有効な（NaN/Infinity でない）クレジットだけを加算する。
  private recordUsage(usage: TurnStepResult['usage']): void {
    if (!usage) return;
    if (typeof usage.credits === 'number' && Number.isFinite(usage.credits)) {
      this.totalCredits += usage.credits;
    }
    if (
      typeof usage.original_credits === 'number' &&
      Number.isFinite(usage.original_credits)
    ) {
      this.totalOriginalCredits += usage.original_credits;
    }
  }

  statisticsSnapshot(): TaskStatisticsSnapshot {
    return {
      totalCredits: this.totalCredits,
      totalOriginalCredits: this.totalOriginalCredits,
    };
  }
}
