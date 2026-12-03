/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import type { TaskRegistry } from './task-registry.js';

// 【補足】このファイルの役割:
// バックグラウンドで動いたサブエージェント等の「結果は出たが、まだメイン会話に取り込まれていない」状態を
// 記録するプロセス全体で 1 つのレジストリ（シングルトン backgroundContinuationRegistry）を提供する。
// これが残っている間は、元の業務セッション（sessionId + businessId）を「完了」と報告してはいけない。
// - 登録: packages/harness/core/src/agents/subagent-tool.ts（バックグラウンド結果をキューに積むとき register）
// - 消費/破棄: packages/harness/core/src/services/messageQueueManager.ts、
//   packages/harness/cli/src/thread-manager/thread-session/query/sessionQueryRunner.ts
// - 後始末: config.ts / hooks/hookSystem.ts から clearOwner()
// 判定は hasUnfinishedBackgroundWork() で、TaskRegistry の実行中タスクと合わせて行う。

/** 后台结果已生成但尚未消费时，继续保留原业务会话，避免提前上报结束。 （バックグラウンドの結果が生成済みだがまだ消費されていない間は、元の業務セッションを保持し続け、早すぎる終了報告を防ぐ） */
export class BackgroundContinuationRegistry {
  private readonly records = new Map<
    string,
    { sessionId: string; businessId: string; owner?: object }
  >();
  // 【補足】キーは register() が発行するランダムな記録 ID（UUID）。値はどのセッション・業務に属するか、
  // および登録元（owner）。owner は Config インスタンス等のオブジェクトで、参照の同一性（===）で比較する。

  /** owner 使用当前 Config 的稳定身份，供运行时销毁时清理自身记录。 （owner には現在の Config の安定した識別オブジェクトを使い、ランタイム破棄時に自分の記録だけを片付けられるようにする） */
  // 【補足】戻り値の記録 ID は呼び出し元がキューのコマンド（continuationId）に持たせ、後で consume/discard に渡す。
  register(
    sessionId: string,
    businessId: string,
    owner?: object
  ): string {
    const id = randomUUID();
    this.records.set(
      id,
      { sessionId, businessId, owner }
    );
    return id;
  }

  // 【補足】結果がメイン会話に取り込まれた（消費された）ので記録を削除する。
  consume(recordIds: readonly string[]): void {
    for (const id of recordIds) this.records.delete(id);
  }

  // 【補足】結果が使われずに破棄された場合。現実装は consume と同じ処理だが、呼び出し側の意図を区別するために名前を分けている。
  discard(recordIds: readonly string[]): void {
    this.consume(recordIds);
  }

  // 【補足】指定セッション・業務に未消費の記録が 1 件でもあれば true。
  isPending(
    sessionId: string,
    businessId: string
  ): boolean {
    return [...this.records.values()].some(
      (record) =>
        record.sessionId === sessionId && record.businessId === businessId,
    );
  }

  // 【補足】セッション単位で記録をまとめて削除する。Map は反復中の delete が安全に行える（Java の ConcurrentModificationException は起きない）。
  clearSession(sessionId: string): void {
    for (const [id, record] of this.records) {
      if (record.sessionId === sessionId) this.records.delete(id);
    }
  }

  /** 旧实例销毁时只清理自身，不能误删同一 session 新实例的待消费结果。 （古いインスタンスの破棄時は自分の記録だけを消す。同じ session の新しいインスタンスが持つ未消費の結果を誤って消してはならない） */
  // 【補足】そのため sessionId ではなく owner オブジェクトの同一性で絞り込んでいる。
  clearOwner(owner: object): void {
    for (const [id, record] of this.records) {
      if (record.owner === owner) this.records.delete(id);
    }
  }
}

// 【補足】モジュールレベルのシングルトン。ESM のモジュールはプロセス内で 1 回だけ評価されるので、
// どこから import しても同じインスタンスを共有する（Java の static フィールドに近い）。
export const backgroundContinuationRegistry =
  new BackgroundContinuationRegistry();

// 【補足】指定セッション・業務にまだ終わっていないバックグラウンド作業があるかを返す。
// taskRegistry?.xxx(...) ?? false は「taskRegistry が undefined なら false 扱い」という意味（?. はオプショナルチェーン、
// ?? は null/undefined のときだけ右辺を使う演算子）。
export function hasUnfinishedBackgroundWork(
  taskRegistry: TaskRegistry | undefined,
  sessionId: string,
  businessId: string,
): boolean {
  // 任务还在运行，或结果通知尚未消费，都意味着原业务会话还不能收尾。
  // タスクがまだ実行中、または結果通知がまだ消費されていない場合は、どちらも元の業務セッションをまだ締めくくれないことを意味する。
  return (
    (taskRegistry?.hasUnfinishedBackgroundTasks(
      sessionId,
      businessId
    ) ??
      false) ||
    backgroundContinuationRegistry.isPending(
      sessionId,
      businessId
    )
  );
}
