/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: TODO ツール（todo_write 等）の結果を ACP の `plan` 更新に変換して
// クライアント（IDE / web-shell 等）へ送るエミッター。変換ロジック本体は
// @qwen-code/acp-bridge/transcriptReplay の createTranscriptPlanUpdate / extractTranscriptTodoPlan
// にあり、ライブ実行と履歴リプレイ（history-replayer.ts）で同じ形式を共有するために委譲している。
// 主な呼び出し元: Session.ts（コンストラクタで `new PlanEmitter(this)` として生成し、TODO 更新時に使用）。
import { BaseEmitter } from './base-emitter.js';
import type { TodoPlanSnapshot } from '../types.js';
import {
  createTranscriptPlanUpdate,
  extractTranscriptTodoPlan,
} from '@qwen-code/acp-bridge/transcriptReplay';

/**
 * Handles emission of plan/todo updates.
 *
 * This emitter is responsible for converting todo items to ACP plan entries
 * and sending plan updates to the client. It also provides utilities for
 * extracting todos from various sources (tool result displays, args, etc.).
 *
 * 日本語
 * プラン / TODO 更新の送出を担当する。
 *
 * このエミッターは TODO 項目を ACP のプランエントリへ変換し、プラン更新をクライアントへ送る。
 * また、さまざまな入力元（ツール結果の表示データ、引数など）から TODO を抽出するユーティリティも提供する。
 */
export class PlanEmitter extends BaseEmitter {
  /**
   * Emits a plan update with the given todo items.
   *
   * 日本語
   * 指定された TODO 項目でプラン更新を送出する。
   * 【補足】sourceCallId はこのプランを生んだツール呼び出しの ID。クライアントがプラン更新と
   * 元のツール呼び出しを対応付けるため `planToolCallId` として付与される。
   *
   * @param plan - Plan identity and todo items to send as plan entries（プランエントリとして送るプラン ID と TODO 項目）
   */
  async emitPlan(plan: TodoPlanSnapshot, sourceCallId?: string): Promise<void> {
    // Snapshot the running cumulative usage as a per-snapshot baseline. The
    // web-shell diffs consecutive snapshots to attribute tokens/API time to the
    // task that ran between two todo updates. Copied so later accumulation
    // doesn't mutate this snapshot.
    //
    // ORDERING INVARIANT: the turn's usage must have been folded into
    // cumulativeUsage (MessageEmitter.emitUsageMetadata) before this snapshot —
    // emitting a plan ahead of its turn's usage would record a stale baseline
    // and zero out that task's stats.
    //
    // 日本語
    // 実行中の累積使用量（cumulative usage）をスナップショットごとの基準値として記録する。
    // web-shell は連続するスナップショットの差分を取り、2 つの TODO 更新の間に実行された
    // タスクへトークン数 / API 時間を割り当てる。後続の累積でこのスナップショットが
    // 書き換わらないようコピーする。
    //
    // 順序の不変条件: このスナップショットより前に、そのターンの使用量が
    // cumulativeUsage へ加算済み（MessageEmitter.emitUsageMetadata）でなければならない。
    // ターンの使用量より先にプランを送ると古い基準値が記録され、そのタスクの統計が 0 になってしまう。
    // 【補足】ここでは参照を渡すだけで、実際のコピーは createTranscriptPlanUpdate
    // （packages/acp-bridge/src/transcript-replay.ts）内の `{ ...cumulativeUsage }` で行われる。
    const cumulative = this.ctx.cumulativeUsage;
    await this.sendUpdate(
      createTranscriptPlanUpdate(plan.todos, cumulative, {
        planToolCallId: sourceCallId,
        todoPlanId: plan.planId,
        ...(plan.sessionWorkflow
          ? { extra: { qwenSessionWorkflow: true } }
          : {}),
      }),
    );
  }

  /**
   * Extracts todos from tool result display or args.
   * Tries multiple sources in priority order:
   * 1. Result display object with type 'todo_list'
   * 2. Result display as JSON string
   * 3. Args with 'todos' array when no result display is available
   *
   * 日本語
   * ツール結果の表示データ（resultDisplay）または引数から TODO を抽出する。
   * 次の優先順で複数の入力元を試す:
   * 1. type が 'todo_list' の結果表示オブジェクト
   * 2. JSON 文字列としての結果表示
   * 3. 結果表示が無い場合、'todos' 配列を持つ引数
   * 【補足】抽出後、id の無い TODO には配列インデックスを文字列化した id を割り当て、
   * blockedBy は配列をコピーして元データと共有しないようにする。
   *
   * @param resultDisplay - The tool result display (object, string, or undefined)（ツール結果の表示データ。オブジェクト・文字列・undefined のいずれか）
   * @param args - The tool call arguments (fallback source)（ツール呼び出しの引数。フォールバック用の入力元）
   * @returns Plan snapshot if found, null otherwise（見つかればプランのスナップショット、無ければ null）
   */
  extractPlan(
    resultDisplay: unknown,
    args?: Record<string, unknown>,
  ): TodoPlanSnapshot | null {
    const plan = extractTranscriptTodoPlan(resultDisplay, args);
    if (!plan) return null;
    return {
      ...(plan.planId ? { planId: plan.planId } : {}),
      ...(plan.sessionWorkflow ? { sessionWorkflow: true } : {}),
      todos: plan.todos.map((todo, index) => ({
        id: todo.id ?? String(index),
        content: todo.content,
        status: todo.status,
        ...(todo.blockedBy ? { blockedBy: [...todo.blockedBy] } : {}),
      })),
    };
  }
}
