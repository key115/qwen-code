/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: CronFireRegistry（cron/cron-fire-registry.ts）の単体テスト。
// cron（定期実行）タスクが発火すると、そのプロンプトはキュー経由で後からターンとして実行される。
// このレジストリは「発火（fire）」を一旦保留（park）しておき、実際に走ったターンのプロンプトに含まれる
// 予定タスクのマーカー（'[Running scheduled task ...]'）の数だけ取り出す（claim）ことで、
// 「どのタスクの発火でこのターンが走ったか」を突き合わせる。主な用途はクレジット（課金）の按分。
// 呼び出し元: cron/cronManager.ts（発火時に registerFire）、cron/cron-turn.ts（ターン開始時に claimPendingFires）。
import { beforeEach, describe, expect, it } from 'vitest';
import { CronFireRegistry } from './cron-fire-registry.js';

/** The prefix `cronManager.ts` stamps on every fired prompt. （cronManager.ts が発火したすべてのプロンプトの先頭に付ける接頭辞） */
const SCHEDULED_PROMPT = '[Running scheduled task (Aug 6, 3:00 PM)]\ndo the thing';

const taskFire = { taskId: 'a3f9c210', isWakeup: false };

describe('cron fire registry', () => {
  let registry: CronFireRegistry;

  beforeEach(() => {
    registry = new CronFireRegistry();
  });

  // 【補足】予定タスクのプロンプトなら、保留中の発火を 1 件取り出し、保留件数が 0 になることを確認する。
  it('claims a parked fire when the prompt is a scheduled one', () => {
    registry.registerFire(taskFire);

    const claimed = registry.claimPendingFires(SCHEDULED_PROMPT);

    expect(claimed).toHaveLength(1);
    expect(claimed[0].taskId).toBe('a3f9c210');
    expect(claimed[0].isWakeup).toBe(false);
    expect(registry.pendingFireCount()).toBe(0);
  });

  // 【補足】ユーザーが手で入力したプロンプト（マーカー無し）では取り出さず、発火は保留のまま残る。
  it('leaves the fire parked for a prompt the user typed', () => {
    registry.registerFire(taskFire);

    expect(registry.claimPendingFires('fix the failing test')).toEqual([]);
    expect(registry.pendingFireCount()).toBe(1);
  });

  // 【補足】キューが複数の通知をまとめて 1 ターンにした場合、マーカーの個数分（3 件）を登録順に取り出す。
  it('claims one fire per marker the merged prompt carries', () => {
    registry.registerFire({ taskId: 'f1', isWakeup: false });
    registry.registerFire({ taskId: 'f2', isWakeup: false });
    registry.registerFire({ taskId: 'f3', isWakeup: true });

    // What the queue processor produces when it drains three notifications:
    // dequeueAllMatching + prompts.join('\n'), so three markers, one turn.
    //
    // 日本語
    // キュー処理が 3 件の通知をまとめて取り出したときに作るもの:
    // dequeueAllMatching で取り出して prompts.join('\n') するので、マーカーは 3 個・ターンは 1 回になる。
    const merged = [SCHEDULED_PROMPT, SCHEDULED_PROMPT, SCHEDULED_PROMPT].join(
      '\n',
    );
    const claimed = registry.claimPendingFires(merged);

    expect(claimed.map((c) => c.taskId)).toEqual(['f1', 'f2', 'f3']);
  });

  /**
   * A fire that landed after the queue drained belongs to the next turn. If it
   * were swept into this one, this run's credits would be split across the wrong
   * number of fires and the next run would charge nothing.
   *
   * 日本語
   * キューが空になった後に届いた発火は次のターンのもの。もしこのターンに巻き込んでしまうと、
   * このターンのクレジットが間違った発火数で按分され、次のターンでは何も課金されなくなる。
   */
  it('leaves fires the prompt does not carry parked for the next turn', () => {
    registry.registerFire({ taskId: 'f1', isWakeup: false });
    registry.registerFire({ taskId: 'f2', isWakeup: false });

    const claimed = registry.claimPendingFires(SCHEDULED_PROMPT);

    expect(claimed.map((c) => c.taskId)).toEqual(['f1']);
    expect(registry.pendingFireCount()).toBe(1);
    expect(
      registry.claimPendingFires(SCHEDULED_PROMPT).map((c) => c.taskId),
    ).toEqual(['f2']);
  });

  // 【補足】プロンプト内のマーカーが保留件数より多くても、保留されている数を超えて取り出さない。
  it('claims no more than are parked when the prompt carries more markers', () => {
    registry.registerFire(taskFire);

    const merged = [SCHEDULED_PROMPT, SCHEDULED_PROMPT].join('\n');
    expect(registry.claimPendingFires(merged)).toHaveLength(1);
  });

  // 【補足】取り出しは 1 回限り。後のターンで同じ発火を二重に課金しないため。
  it('claims only once, so a later turn does not charge the same fire again', () => {
    registry.registerFire(taskFire);

    expect(registry.claimPendingFires(SCHEDULED_PROMPT)).toHaveLength(1);
    expect(registry.claimPendingFires(SCHEDULED_PROMPT)).toEqual([]);
  });

  // 【補足】保留は上限 32 件。40 件登録すると古い 8 件（f0〜f7）が捨てられ、先頭は f8 になる（無制限にメモリを使わないため）。
  it('drops the oldest fire past the cap instead of growing unbounded', () => {
    for (let i = 0; i < 40; i++) {
      registry.registerFire({ taskId: `f${i}`, isWakeup: false });
    }

    expect(registry.pendingFireCount()).toBe(32);

    // Enough markers to drain the whole registry, so the assertion is about the
    // cap rather than about how many the prompt happened to carry.
    //
    // 日本語
    // レジストリ全体を取り出せるだけのマーカーを用意しているので、この検証は
    // 「プロンプトにたまたま含まれたマーカーの数」ではなく「上限」についてのものになる。
    const claimed = registry.claimPendingFires(
      Array(40).fill(SCHEDULED_PROMPT).join('\n'),
    );

    expect(claimed).toHaveLength(32);
    expect(claimed[0].taskId).toBe('f8');
  });

  /**
   * The reason this class exists rather than a module-level array: two sessions
   * in one process must not be able to claim each other's fires.
   *
   * 日本語
   * このクラスがモジュールレベルの配列ではなくクラスとして存在する理由: 同じプロセス内の 2 つのセッションが
   * 互いの発火を取り出せてはならないから（インスタンスごとに保留リストを分離する）。
   */
  it('never hands one session the fire another session parked', () => {
    const other = new CronFireRegistry();
    registry.registerFire({ taskId: 'mine', isWakeup: false });

    expect(other.claimPendingFires(SCHEDULED_PROMPT)).toEqual([]);
    expect(registry.claimPendingFires(SCHEDULED_PROMPT).map((c) => c.taskId)).toEqual([
      'mine',
    ]);
  });
});
