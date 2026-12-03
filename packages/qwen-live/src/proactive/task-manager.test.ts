/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { ProactiveTaskManager } from './task-manager.js';
// 【補足】このファイルの役割: task-manager.ts の ProactiveTaskManager（能動通知タスクの台帳）の単体テスト。
// タスクには「知覚モニター（perception_monitor: 映像/音声を見張る）」と「タイマー（time_reminder）」があり、
// 状態は provisioning（準備中）→ running（稼働）→ delivering（通知配信中）→ completed 等へ遷移する。
// generation（世代番号）はタスク更新のたびに増え、古い世代を前提にした遅延処理（非同期の評価結果など）を
// 拒否する「楽観的ロック（optimistic locking）」のような役割を持つ。scheduler.ts の ProactiveScheduler が主な利用者。

describe('ProactiveTaskManager', () => {
  // 【補足】入力の正規化を確認する: 'camera'/'mic'/'video' といった別名は正規の 'vision'/'audio' に変換され、重複は除かれる。
  // 通常のモニターは monitorMode='event'（条件成立時に通知）、実況（narration）は 'always' かつ repeat=true になる。
  it('creates canonical event and narration tasks', () => {
    const manager = new ProactiveTaskManager(4);
    const event = manager.createMonitor({
      title: 'Tea',
      modalities: ['camera', 'mic', 'vision'],
      condition: 'The kettle boils',
      triggerResponse: 'Tell me to turn it off',
      repeat: false,
    });
    const narration = manager.createNarration({
      title: 'Narration',
      modalities: ['video'],
      narrationFocus: 'Describe new activity',
      narrationStyle: 'Brief Chinese',
    });
    expect(event.modalities).toEqual(['vision', 'audio']);
    expect(event.monitorMode).toBe('event');
    expect(narration).toMatchObject({ monitorMode: 'always', repeat: true });
  });

  // 【補足】コンストラクタの容量引数は旧仕様の名残で、現在は件数上限として使われない（1 を渡しても 42 件作れる）。
  // 一方、稼働中タスクのタイトル重複は大文字小文字を区別せず禁止される（'Tea' があると 'tea' は 'already exists'）。
  // タイトルは update/cancel の対象指定に使うため、重複すると対象が曖昧になる。
  it('ignores legacy capacity while preserving unique active titles', () => {
    const manager = new ProactiveTaskManager(1);
    manager.createMonitor({
      title: 'Tea',
      modalities: ['vision'],
      condition: 'boils',
      triggerResponse: 'notify',
      repeat: false,
    });
    expect(() =>
      manager.createMonitor({
        title: 'Other',
        modalities: ['audio'],
        condition: 'rings',
        triggerResponse: 'notify',
        repeat: false,
      }),
    ).not.toThrow();
    for (let index = 0; index < 40; index += 1)
      manager.createMonitor({
        title: `Monitor ${index}`,
        modalities: ['vision'],
        condition: 'change',
        triggerResponse: 'notify',
        repeat: true,
      });
    expect(manager.activePerceptionTasks()).toHaveLength(42);
    expect(() =>
      manager.createTimer({
        title: 'tea',
        durationSec: 1,
        reminderText: 'done',
      }),
    ).toThrow('already exists');
  });

  // 【補足】cancelById() は ID 完全一致で取り消すこと。取消後に同名タスクを作り直しても、古い ID への再取消は
  // 古いタスク（既に cancelled）を返すだけで、新しい同名タスクは provisioning のまま止まらない。
  // 遅れて届いた取消要求が、作り直した後継タスクを巻き込んで止めてしまう事故を防ぐ。
  it('cancels by exact ID without stopping a same-title replacement', () => {
    const manager = new ProactiveTaskManager();
    const input = { title: 'Tea', durationSec: 10, reminderText: 'ready' };
    const original = manager.createTimer(input);
    expect(manager.cancelById(original.taskId)?.status).toBe('cancelled');
    const replacement = manager.createTimer(input);
    expect(manager.cancelById(original.taskId)?.status).toBe('cancelled');
    expect(manager.cancelById('missing')).toBeUndefined();
    expect(manager.get(replacement.taskId)?.status).toBe('provisioning');
  });

  // 【補足】タイトルの部分一致（大文字小文字無視の targetTitleContains）や完全一致（targetTitle）で、
  // 稼働中タスクが一意に特定できる場合だけ更新・取消できること。
  // mutate() は（タスク ID, 世代, 変更関数）を受け取り、変更関数が true を返したときだけ反映する状態遷移 API。ここでは稼働中（running）にするために使っている。
  it('updates and cancels only a unique active title', () => {
    const manager = new ProactiveTaskManager(4);
    const timer = manager.createTimer({
      title: 'Short timer',
      durationSec: 10,
      reminderText: 'First',
    });
    manager.mutate(timer.taskId, timer.generation, (current) => {
      current.status = 'running';
      return true;
    });
    const updated = manager.update({
      targetTitleContains: 'short',
      durationSec: 20,
      reminderText: 'Second',
    });
    expect(updated).toMatchObject({ durationSec: 20, reminderText: 'Second' });
    expect(manager.cancel({ targetTitle: 'Short timer' })[0]?.status).toBe(
      'cancelled',
    );
    expect(manager.listActive()).toEqual([]);
  });

  // 【補足】1 回限り（repeat=false）のモニターは、発火しても beginDelivery() の時点では delivering で止まり、
  // completeDelivery()（ユーザーへの通知が実際に届いたという確認）を受けて初めて completed になること。
  // 配信前に完了扱いにすると、通知が失敗したときに再試行できなくなるため。
  it('requires delivery acknowledgement before one-shot completion', () => {
    const manager = new ProactiveTaskManager(4);
    const task = manager.createMonitor({
      title: 'Tea',
      modalities: ['vision'],
      condition: 'boils',
      triggerResponse: 'notify',
      repeat: false,
    });
    manager.mutate(task.taskId, task.generation, (current) => {
      current.status = 'running';
      return true;
    });
    const delivering = manager.beginDelivery(task.taskId, task.generation);
    expect(delivering?.status).toBe('delivering');
    expect(manager.get(task.taskId)?.status).not.toBe('completed');
    manager.completeDelivery(task.taskId, task.generation);
    expect(manager.get(task.taskId)?.status).toBe('completed');
  });

  // 【補足】繰り返し（repeat=true）モニターは、発火が重なっても running のままで triggerCount と lastSummary を更新し続けること。
  // completeDelivery() は 1 回限り用なので undefined（何もしない）。update で条件を変えると generation が 1 増え、
  // 古い世代での beginDelivery() は拒否される（更新前の条件で検知した結果を誤って配信しないため）。
  it('keeps repeated monitoring active when multiple events await delivery', () => {
    const manager = new ProactiveTaskManager(4);
    const task = manager.createMonitor({
      title: 'Tea',
      modalities: ['vision'],
      condition: 'boils',
      triggerResponse: 'notify',
      repeat: true,
    });
    manager.mutate(task.taskId, task.generation, (current) => {
      current.status = 'running';
      return true;
    });
    expect(
      manager.beginDelivery(task.taskId, task.generation, 'First occurrence'),
    ).toMatchObject({
      status: 'running',
      triggerCount: 1,
      lastSummary: 'First occurrence',
    });
    expect(
      manager.beginDelivery(task.taskId, task.generation, 'Second occurrence'),
    ).toMatchObject({
      status: 'running',
      triggerCount: 2,
      lastSummary: 'Second occurrence',
    });
    expect(
      manager.completeDelivery(task.taskId, task.generation),
    ).toBeUndefined();
    const updated = manager.update({
      targetTitle: 'Tea',
      condition: 'whistles',
    });
    expect(updated.generation).toBe(task.generation + 1);
    expect(manager.beginDelivery(task.taskId, task.generation)).toBeUndefined();
  });

  // 【補足】「フェイルクローズ（fail closed）」= 前提が崩れたときは何もしないで拒否する、という安全側の動作を確認する:
  // 1. 世代が合わない mutate、変更関数が false を返す mutate は undefined で、タスクは一切変わらない。
  // 2. running になる前（provisioning）の beginDelivery は拒否。
  // 3. delivering 中の二重 beginDelivery、世代違いの completeDelivery は拒否。
  // 4. completed 後に遅れて届いた fail() も拒否（完了済みタスクを失敗に書き換えない）。
  it('fails closed when a mutation or delivery transition is stale', () => {
    const manager = new ProactiveTaskManager(4);
    const task = manager.createMonitor({
      title: 'Tea',
      modalities: ['vision'],
      condition: 'boils',
      triggerResponse: 'notify',
      repeat: false,
    });
    const before = manager.get(task.taskId);

    expect(
      manager.mutate(task.taskId, task.generation + 1, (current) => {
        current.status = 'running';
        return true;
      }),
    ).toBeUndefined();
    expect(
      manager.mutate(task.taskId, task.generation, (current) => {
        current.status = 'running';
        return false;
      }),
    ).toBeUndefined();
    expect(manager.get(task.taskId)).toEqual(before);
    expect(manager.beginDelivery(task.taskId, task.generation)).toBeUndefined();

    expect(
      manager.mutate(task.taskId, task.generation, (current) => {
        if (current.status !== 'provisioning') return false;
        current.status = 'running';
        return true;
      })?.status,
    ).toBe('running');
    const delivering = manager.beginDelivery(task.taskId, task.generation);
    expect(delivering?.status).toBe('delivering');
    expect(manager.beginDelivery(task.taskId, task.generation)).toBeUndefined();
    expect(
      manager.completeDelivery(task.taskId, task.generation + 1),
    ).toBeUndefined();
    expect(manager.get(task.taskId)?.status).toBe('delivering');

    expect(manager.completeDelivery(task.taskId, task.generation)?.status).toBe(
      'completed',
    );
    expect(
      manager.fail(task.taskId, task.generation, 'late failure'),
    ).toBeUndefined();
  });

  // 【補足】不正な更新（タイマーに知覚モニター用の condition を指定）は例外になり、同時に指定した title 変更なども
  // 一切適用されない（部分適用しない＝原子性 atomicity）。世代番号も変わらないこと。
  it('does not partially apply an invalid update', () => {
    const manager = new ProactiveTaskManager(4);
    const timer = manager.createTimer({
      title: 'Tea timer',
      durationSec: 10,
      reminderText: 'First',
    });
    manager.mutate(timer.taskId, timer.generation, (current) => {
      current.status = 'running';
      return true;
    });

    expect(() =>
      manager.update({
        targetTitle: 'Tea timer',
        title: 'Changed too early',
        condition: 'not valid for a timer',
      }),
    ).toThrow('Fields do not apply');
    expect(manager.get(timer.taskId)).toMatchObject({
      title: 'Tea timer',
      generation: timer.generation,
      durationSec: 10,
      reminderText: 'First',
    });
  });
});
