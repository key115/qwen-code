/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { SubagentsLedger } from './ledger.js';
import {
  MAX_SUBAGENTS_SNAPSHOT_BYTES,
  parseSubagentsControlResult,
  parseSubagentsSnapshot,
} from './types.js';

// 【補足】このファイルの役割: src/subagents/ledger.ts の SubagentsLedger（サブエージェント台帳）の単体テスト。
// 台帳は orchestrator/live-session.ts から使われ、委譲ジョブ（harness）や監視タスク（proactive）の
// 状態・出力を集計して Live Host の一覧ウィンドウへ送る。ここでは主に次を検証する:
// - 状態ごとの件数（counts）が、表示対象から外れた（ページ外・アーカイブ済み）タスクも含めて正しいこと
// - 終了済みタスクへの遅延イベント（late replay）を無視すること
// - スナップショットのバイト数上限・制御文字除去・ページングの安定性
// - 変更通知のデバウンス（150ms）と dispose() 後のタイマー停止

// 【補足】最小構成の SubagentTask を作るヘルパー。status の型はリテラル型のユニオン
// （'running' | 'completed' | ...）で、Java の enum に近いが実体はただの文字列。
function task(
  id: string,
  status:
    | 'running'
    | 'completed'
    | 'failed'
    | 'cancelled'
    | 'interrupted' = 'running',
) {
  return {
    id,
    kind: 'harness' as const,
    title: id,
    status,
    request: 'Request',
    createdAt: 1,
    updatedAt: 1,
  };
}

// 【補足】最後のテストで偽タイマー（fake timers）を使うため、各テスト後に実タイマーへ戻す。
afterEach(() => vi.useRealTimers());

describe('SubagentsLedger', () => {
  // 【補足】監視型 proactive タスク（source が audio/camera 等）が cancelled になった場合は
  // 「ユーザーが監視を止めた＝正常終了」なので completed として数える。一方 timer 由来や harness の
  // cancelled はそのまま cancelled。タスク自体の status 表示は 'cancelled' のまま残ることも確認する。
  it('counts cancelled monitors as completed while keeping their cancellation detail and other terminal outcomes', () => {
    const ledger = new SubagentsLedger();
    for (const [id, kind, source, status] of [
      ['monitor', 'proactive', 'audio', 'cancelled'],
      ['timer', 'proactive', 'timer', 'cancelled'],
      ['harness', 'harness', undefined, 'cancelled'],
      ['failed', 'proactive', 'camera', 'failed'],
      ['interrupted', 'proactive', 'screen', 'interrupted'],
      ['completed', 'harness', undefined, 'completed'],
    ] as const) {
      ledger.upsert({ ...task(id), kind, source });
      ledger.result(id, status, status);
    }
    const snapshot = ledger.snapshot();
    expect(snapshot.counts).toEqual({
      running: 0,
      completed: 2,
      needsAttention: 0,
      failed: 1,
      interrupted: 1,
      cancelled: 2,
    });
    expect(snapshot.tasks.find((entry) => entry.id === 'monitor')?.status).toBe(
      'cancelled',
    );
    expect(parseSubagentsSnapshot(snapshot)).toBeDefined();
    ledger.dispose();
  });

  // 【補足】監視タスクが一覧の 1 ページ目（最大 32 件）から押し出されて見えなくなっても、
  // その cancelled→completed の集計が保たれること。cancel をページ外に押し出す前/後の両順序で確認する。
  // その後に同じ cancelled を upsert/update で再送しても二重計上されない（counts が変わらない）ことも見る。
  // 41 件中 32 件が表示されるので omitted（省略件数）は 9。
  it.each([false, true])(
    'retains cancelled monitor completion counts outside the first page (cancel first: %s)',
    (cancelFirst) => {
      const ledger = new SubagentsLedger();
      const monitor = {
        ...task('proactive:monitor'),
        kind: 'proactive' as const,
        source: 'audio, screen',
      };
      ledger.upsert(monitor);
      if (cancelFirst) ledger.result(monitor.id, 'cancelled', 'Cancelled');
      for (let index = 0; index < 40; index += 1)
        ledger.upsert({ ...task(`running:${index}`), updatedAt: index + 2 });
      if (!cancelFirst) ledger.result(monitor.id, 'cancelled', 'Cancelled');
      const before = ledger.snapshot();
      expect(before.tasks.some((entry) => entry.id === monitor.id)).toBe(false);
      expect(before.counts).toEqual({
        running: 40,
        completed: 1,
        needsAttention: 0,
        failed: 0,
        interrupted: 0,
        cancelled: 0,
      });
      expect(before.omitted).toBe(9);
      ledger.upsert({ ...monitor, status: 'cancelled' });
      ledger.update(monitor.id, { status: 'cancelled' });
      expect(ledger.snapshot().counts).toEqual(before.counts);
      expect(ledger.get(monitor.id)?.status).toBe('cancelled');
      ledger.dispose();
    },
  );

  // 【補足】「Needs you（要対応）」の件数 needsAttention は、ユーザーの操作（権限承認など）を待つ
  // 'waiting' のタスクだけを数える。通知待ちの監視タスク・読み上げ中・キュー待ち・失敗・中断は含めない
  // （含めると UI に偽の要対応バッジが出る）。waiting が running に戻れば 0 になることも確認する。
  it('counts only actionable waiting tasks as Needs you, not queued announcements, failures or interruptions', () => {
    const ledger = new SubagentsLedger();
    ledger.upsert({
      ...task('proactive:monitor'),
      kind: 'proactive',
      status: 'monitoring',
      pendingNotifications: 2,
      notification: 'queued',
    });
    ledger.upsert({
      ...task('proactive:delivering'),
      kind: 'proactive',
      status: 'delivering',
      pendingNotifications: 1,
      notification: 'speaking',
    });
    ledger.upsert({ ...task('harness:queued'), status: 'queued' });
    ledger.upsert({ ...task('harness:permission'), status: 'waiting' });
    ledger.upsert(task('harness:failed'));
    ledger.result('harness:failed', 'failed', 'Task failed');
    ledger.upsert(task('harness:interrupted'));
    ledger.result('harness:interrupted', 'interrupted', 'Call ended');
    expect(ledger.snapshot().counts).toEqual({
      running: 4,
      completed: 0,
      needsAttention: 1,
      failed: 1,
      interrupted: 1,
      cancelled: 0,
    });
    ledger.update('harness:permission', { status: 'running' });
    expect(ledger.snapshot().counts.needsAttention).toBe(0);
    ledger.update('proactive:monitor', {
      pendingNotifications: 0,
      notification: 'delivered',
    });
    expect(ledger.snapshot().counts.needsAttention).toBe(0);
    ledger.dispose();
  });

  // 【補足】一番古い waiting タスクが表示範囲外に押し出されても needsAttention に数え続けること、
  // そして失敗/中断の件数は別枠として保たれることを確認する。
  it('preserves waiting attention outside detail retention while archived failures stay separate', () => {
    const ledger = new SubagentsLedger();
    ledger.upsert({ ...task('waiting:oldest'), status: 'waiting' });
    ledger.upsert(task('failed:archived'));
    ledger.result('failed:archived', 'failed', 'Failure');
    ledger.upsert(task('interrupted:archived'));
    ledger.result('interrupted:archived', 'interrupted', 'Interrupted');
    for (let index = 0; index < 40; index += 1) {
      ledger.upsert({ ...task(`running:${index}`), updatedAt: index + 2 });
    }
    const before = ledger.snapshot();
    expect(before.tasks.some((entry) => entry.id === 'waiting:oldest')).toBe(
      false,
    );
    expect(before.counts).toEqual({
      running: 41,
      completed: 0,
      needsAttention: 1,
      failed: 1,
      interrupted: 1,
      cancelled: 0,
    });
    ledger.update('waiting:oldest', { status: 'running' });
    expect(ledger.snapshot().counts.needsAttention).toBe(0);
    expect(ledger.snapshot().counts.failed).toBe(1);
    expect(ledger.snapshot().counts.interrupted).toBe(1);
    ledger.dispose();
  });

  // 【補足】同じ id の upsert は 1 タスクとして扱い（重複排除）、終了状態は後から来た upsert で
  // running に戻らないこと。件数は表示件数（32 件）とは独立に全 40 件分を集計する。
  it('deduplicates logical tasks, keeps terminal states and counts independently of visible retention', () => {
    const ledger = new SubagentsLedger();
    for (let i = 0; i < 40; i++) ledger.upsert(task(`harness:${i}`));
    ledger.upsert(task('harness:39'));
    ledger.result('harness:0', 'completed', 'Done');
    ledger.result('harness:1', 'failed', 'Failed');
    ledger.result('harness:2', 'cancelled', 'Cancelled');
    ledger.result('harness:3', 'interrupted', 'Unknown');
    ledger.upsert(task('harness:0', 'completed'));
    const snapshot = ledger.snapshot();
    expect(snapshot.tasks).toHaveLength(32);
    expect(snapshot.omitted).toBe(8);
    expect(snapshot.counts).toEqual({
      running: 36,
      completed: 1,
      needsAttention: 0,
      failed: 1,
      cancelled: 1,
      interrupted: 1,
    });
    expect(parseSubagentsSnapshot(snapshot)).toBeDefined();
  });

  // 【補足】実行中タスクは 100 件あっても詳細（出力）をすべて保持し、page(offset) で 32 件ずつ
  // 取り出せること。全ページ合わせて重複なく 100 件になること、出力追加で並び順が変わらないこと
  // （UI のスクロール位置がずれないため）、返り値が内部状態のコピーであること（呼び出し側が
  // 書き換えても台帳は汚れない）を検証する。
  it('retains every active detail and pages them without reordering on output', () => {
    const ledger = new SubagentsLedger();
    for (let index = 0; index < 100; index++)
      ledger.upsert({ ...task(`job:${index}`), createdAt: index });
    ledger.append('job:0', 'message', 'Oldest task still has its output');
    const first = ledger.page(0, 'job:0');
    const second = ledger.page(32);
    const third = ledger.page(64);
    const last = ledger.page(96);
    expect(first.total).toBe(100);
    expect(first.snapshot.tasks).toHaveLength(32);
    expect(first.snapshot.omitted).toBe(68);
    expect(first.selected?.output).toBe('Oldest task still has its output');
    expect(ledger.get('job:0')?.output).toBe(first.selected?.output);
    expect(
      new Set(
        [first, second, third, last].flatMap((page) =>
          page.snapshot.tasks.map((value) => value.id),
        ),
      ).size,
    ).toBe(100);
    const before = first.snapshot.tasks.map((value) => value.id);
    ledger.append('job:50', 'message', 'More output');
    expect(ledger.page().snapshot.tasks.map((value) => value.id)).toEqual(
      before,
    );
    for (const page of [first, second, third, last])
      expect(parseSubagentsControlResult({ type: 'page', page })).toBeDefined();
    first.selected!.output = 'mutated consumer copy';
    expect(ledger.get('job:0')?.output).toBe(
      'Oldest task still has its output',
    );
    ledger.dispose();
  });

  // 【補足】終了済みタスクの詳細は最大 32 件まで保持し、古いものは捨てるが completed 件数（40）は残す。
  // 実行中タスク（active）は捨てない。捨てた done:00 に遅れて完了イベントが再送されても、
  // 新規タスクとして復活しない（ページ内容が変わらない）ことを確認する。
  it('evicts only old terminal history, keeps archived counts, and ignores archived terminal replay', () => {
    const ledger = new SubagentsLedger();
    ledger.upsert(task('active'));
    for (let index = 0; index < 40; index++) {
      const id = `done:${index.toString().padStart(2, '0')}`;
      ledger.upsert(task(id));
      ledger.result(id, 'completed', 'done');
    }
    const page = ledger.page();
    expect(page.total).toBe(33);
    expect(page.snapshot.counts.running).toBe(1);
    expect(page.snapshot.counts.completed).toBe(40);
    expect(ledger.get('active')).toBeDefined();
    expect(ledger.get('done:00')).toBeUndefined();
    ledger.upsert(task('done:00', 'completed'));
    ledger.result('done:00', 'completed', 'late replay');
    expect(ledger.page()).toEqual(page);
    ledger.dispose();
  });

  // 【補足】completed になったタスクに対する遅延した出力・状態更新・重複 result はすべて無視する。
  // バックエンドからのイベントは順不同で届き得るため、確定した結果を上書きさせない。
  it('ignores late output and status replay for completed tasks', () => {
    const ledger = new SubagentsLedger();
    ledger.upsert(task('job:1'));
    ledger.result('job:1', 'completed', 'confirmed result');
    const before = ledger.snapshot();
    ledger.append('job:1', 'message', 'late chunk');
    ledger.update('job:1', { status: 'running', activity: 'late start' });
    ledger.result('job:1', 'failed', 'late duplicate');
    expect(ledger.snapshot()).toEqual(before);
  });

  // 【補足】巨大な多バイト文字列（中文・絵文字）や大量の出力を入れても、JSON 化した
  // スナップショットが MAX_SUBAGENTS_SNAPSHOT_BYTES 以内に収まること（Host への送信上限）、
  // 出力が切り詰められたら outputTruncated が立つこと、ANSI エスケープ（\u001b[31m 等）が除去されることを確認。
  // 最後に、管理側が行へ canStop/stopReason を付け足しても検証関数を通る（予算に余裕がある）ことを見る。
  it('bounds UTF-8 snapshots and public output, retains counts and strips terminal controls', () => {
    const ledger = new SubagentsLedger();
    for (let i = 0; i < 32; i++) {
      ledger.upsert({ ...task(`job:${i}`), request: '中文'.repeat(4096) });
      for (let j = 0; j < 26; j++)
        ledger.append(
          `job:${i}`,
          'tool',
          `${j} 中文😀 ${'\\"\n'.repeat(1000)}`,
        );
      ledger.append(`job:${i}`, 'message', '\u001b[31mVisible\u001b[0m');
    }
    const snapshot = ledger.snapshot();
    expect(Buffer.byteLength(JSON.stringify(snapshot))).toBeLessThanOrEqual(
      MAX_SUBAGENTS_SNAPSHOT_BYTES,
    );
    expect(parseSubagentsSnapshot(snapshot)).toBeDefined();
    expect(snapshot.counts.running).toBe(32);
    expect(snapshot.tasks.some((value) => value.outputTruncated)).toBe(true);
    expect(JSON.stringify(snapshot)).not.toContain('\\u001b');
    const page = ledger.page(0, 'job:0');
    for (const row of page.snapshot.tasks) {
      row.canStop = false;
      row.stopReason = 'unsupported';
    }
    expect(parseSubagentsControlResult({ type: 'page', page })).toBeDefined();
  });

  // 【補足】変更通知のデバウンス: 連続した append は 150ms 後に 1 回だけ通知され、その時点の最新出力
  // （'hello world'）を含むこと。dispose() 後は保留中のタイマーが止まり、追加の通知が出ないこと。
  // vi.useFakeTimers()/advanceTimersByTime() で時間を進めて検証する。
  it('coalesces updates, publishes latest state and stops timers on disposal', () => {
    vi.useFakeTimers();
    const changed = vi.fn();
    const ledger = new SubagentsLedger(changed);
    ledger.upsert(task('job:1'));
    ledger.append('job:1', 'message', 'hello');
    ledger.append('job:1', 'message', ' world');
    expect(changed).not.toHaveBeenCalled();
    vi.advanceTimersByTime(150);
    expect(changed).toHaveBeenCalledOnce();
    expect(changed.mock.calls[0]?.[0].tasks[0].output).toBe('hello world');
    ledger.result('job:1', 'completed', 'result');
    ledger.dispose();
    vi.advanceTimersByTime(500);
    expect(changed).toHaveBeenCalledOnce();
  });
});
