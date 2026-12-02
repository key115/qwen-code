/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: EmbeddedHarnessScheduler（./embedded-harness-scheduler.ts）の単体テスト。
// スケジューラーは FileManagedActivationStore（./managed-activation-store.ts、JSONL ジャーナルに状態を
// 追記する永続キュー＋リース管理）の上で、アクティベーション（セッションを 1 ターン動かす作業単位）を
// 「claim（リース取得）→ ハンドラ実行 → renew（リース延長）→ release（結果記録）」の流れで回す。
// テストは実ファイル（一時ディレクトリの activations.jsonl）に対して本物のストアを使い、
// node:fs/promises の appendFile/truncate だけをモックして書き込み障害を注入する。
// 検証の主な観点:
// 1. 並行数・テナント間の公平性・同一セッション内 FIFO・メモリ余裕（headroom）による抑止
// 2. リース期限切れの回収（fenced epoch）と、メモリ待ち中のポーリング間隔（指数バックオフ）
// 3. ストアの一時的失敗（transient）の再試行と予算、修復不能な失敗（consistency damage）での停止（halt）
// 4. dispose（破棄）と非同期処理が競合したときに、誤った停止・書き込み・ハンドラ起動をしないこと
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EmbeddedHarnessScheduler } from './embedded-harness-scheduler.js';
import {
  FileManagedActivationStore,
  ManagedActivationStaleLeaseError,
  type ManagedActivationDescriptor,
} from './managed-activation-store.js';

// Journal fault injection: a failed append whose tail repair succeeds is a
// transient store failure; one whose repair fails is consistency damage.
//
// 日本語
// ジャーナルへの障害注入。追記（append）が失敗しても末尾の修復に成功すればストアの一時的な失敗、
// 修復にも失敗すれば整合性の破損（consistency damage）として扱われる。
// 【補足】vi.hoisted() は vi.mock() のファクトリより先に評価される値を作る（vi.mock はファイル先頭へ
// 巻き上げられるため、通常の const は参照できない）。各テストはこのオブジェクトの値を書き換えて障害を起こす:
// - failAppends: 失敗させる appendFile の残り回数（失敗するたびに 1 減る）
// - failTruncates: 失敗させる truncate（末尾修復）の残り回数
// - tornWrite: true なら失敗前にデータの前半だけ書き込む（ちぎれた書き込み = torn write を再現し、
//   ストアに末尾修復を強制する）
const fsFault = vi.hoisted(() => ({
  failAppends: 0,
  failTruncates: 0,
  tornWrite: false,
}));

// 【補足】node:fs/promises を部分モックする。importOriginal で本物を取り出し、appendFile と truncate だけを
// fsFault に従って失敗させるラッパーに差し替え、それ以外（mkdir 等）は本物をそのまま使う。
vi.mock('node:fs/promises', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:fs/promises')>();
  return {
    ...original,
    appendFile: async (...args: Parameters<typeof original.appendFile>) => {
      if (fsFault.failAppends > 0) {
        fsFault.failAppends--;
        if (fsFault.tornWrite) {
          const [file, data] = args;
          const bytes = Buffer.isBuffer(data) ? data : Buffer.from(data);
          await original.appendFile(
            file,
            bytes.subarray(0, Math.max(1, Math.floor(bytes.byteLength / 2))),
          );
        }
        throw new Error('disk busy');
      }
      return original.appendFile(...args);
    },
    truncate: async (...args: Parameters<typeof original.truncate>) => {
      if (fsFault.failTruncates > 0) {
        fsFault.failTruncates--;
        throw new Error('repair failed');
      }
      return original.truncate(...args);
    },
  };
});

// 【補足】テスト用のアクティベーション記述子（ManagedActivationDescriptor）を作る。既定はテナント
// 'tenant-a'、セッション 'session-<id>'（＝アクティベーションごとに別セッション）、再実行しても安全な
// 'replay_safe'。overrides で同一セッションや別テナントを指定する。
function activation(
  activationId: string,
  overrides: Partial<ManagedActivationDescriptor> = {},
): ManagedActivationDescriptor {
  return {
    tenantId: 'tenant-a',
    sessionId: `session-${activationId}`,
    activationId,
    payloadRef: `event:${activationId}`,
    reason: 'user_message',
    recovery: 'replay_safe',
    ...overrides,
  };
}

// 【補足】外から resolve できる Promise（Deferred）を作る。ハンドラやストア呼び出しを任意の時点まで
// 止めておく「ゲート」として使う。`let resolve!:` の `!` は「後で必ず代入される」と型検査器に伝える
// 明確な代入アサーション（definite assignment assertion）。
function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  return {
    promise: new Promise<void>((done) => {
      resolve = done;
    }),
    resolve,
  };
}

// 【補足】条件が真になるまで実イベントループを 1 ターンずつ回して待つ（最大 5 秒）。setImmediate は
// フェイクタイマーの対象外（toFake で setTimeout/clearTimeout だけを偽装している）なので、
// 実ファイル I/O の完了を待つのに使える。
async function waitUntil(predicate: () => boolean): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  throw new Error('Timed out waiting for scheduler state.');
}

/**
 * Advances the fake clock in steps until the predicate holds. Timer callbacks
 * that await real file IO finish their chain (and arm any follow-up timer) on
 * the real event loop, which a single advanceTimersByTimeAsync does not
 * drain — so steps are interleaved with real turns, bounded by real time
 * rather than a fixed iteration count (40 fast turns can elapse before one
 * fsync-backed write resolves under coverage).
 *
 * 日本語
 * 条件が成り立つまでフェイク時計を少しずつ進める。実ファイル I/O を await するタイマーコールバックは、
 * その後続処理（と次のタイマーの設定）を実イベントループ上で完了させるため、1 回の
 * advanceTimersByTimeAsync では消化しきれない。そこで時計を進める合間に実イベントループのターンを挟み、
 * 打ち切りは固定の反復回数ではなく実時間で決める（カバレッジ計測下では fsync を伴う書き込み 1 回が
 * 終わるまでに高速なターンが 40 回経過することもある）。
 */
async function advanceTimersUntil(
  predicate: () => boolean,
  stepMs: number,
): Promise<void> {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await vi.advanceTimersByTimeAsync(stepMs);
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
  throw new Error('Timed out advancing timers.');
}

// 【補足】各テストは一時ディレクトリに新しいジャーナルファイルを用意し、終了時に作成したスケジューラーを
// すべて dispose、障害注入をリセット、実タイマーに戻してディレクトリを削除する。
describe('EmbeddedHarnessScheduler', () => {
  let root: string;
  let filePath: string;
  const schedulers: EmbeddedHarnessScheduler[] = [];

  beforeEach(async () => {
    root = await mkdtemp(path.join(os.tmpdir(), 'embedded-harness-'));
    filePath = path.join(root, 'activations.jsonl');
  });

  afterEach(async () => {
    for (const scheduler of schedulers) scheduler.dispose();
    schedulers.length = 0;
    fsFault.failAppends = 0;
    fsFault.failTruncates = 0;
    fsFault.tornWrite = false;
    vi.useRealTimers();
    await rm(root, { recursive: true, force: true });
  });

  // 【補足】同時実行数の上限（maxActiveSlots: 2）を検証する。3 件投入して start() すると最初の 2 件だけが
  // 始まり、a1 のゲートを開けて終わらせると 3 件目が始まる。同時実行数の最大値が 2 を超えないこと、
  // 全件が 'completed' として記録されることを確認する。
  it('bounds concurrent asynchronous activation slots', async () => {
    const store = await FileManagedActivationStore.open(filePath);
    const gates = new Map(
      ['a1', 'a2', 'a3'].map((id) => [id, deferred()] as const),
    );
    const started: string[] = [];
    let running = 0;
    let maximumRunning = 0;
    const scheduler = new EmbeddedHarnessScheduler({
      store,
      workerId: 'worker-a',
      maxActiveSlots: 2,
      maxQueued: 10,
      maxQueuedPerTenant: 10,
      leaseDurationMs: 60_000,
      hasMemoryHeadroom: () => true,
      handler: async (item) => {
        started.push(item.activationId);
        running += 1;
        maximumRunning = Math.max(maximumRunning, running);
        await gates.get(item.activationId)!.promise;
        running -= 1;
      },
    });
    schedulers.push(scheduler);
    for (const id of gates.keys()) await scheduler.submit(activation(id));

    await scheduler.start();
    expect(started).toEqual(['a1', 'a2']);
    expect(scheduler.activeSlotCount).toBe(2);

    gates.get('a1')!.resolve();
    await waitUntil(() => started.length === 3);
    expect(started).toEqual(['a1', 'a2', 'a3']);
    expect(maximumRunning).toBe(2);

    gates.get('a2')!.resolve();
    gates.get('a3')!.resolve();
    await waitUntil(() => scheduler.activeSlotCount === 0);
    expect(
      ['a1', 'a2', 'a3'].map((id) => store.get(activation(id))?.outcome),
    ).toEqual(['completed', 'completed', 'completed']);
  });

  // 【補足】スロット 1 つで、テナント間は交互に（公平に）選びつつ、同一セッション内は投入順（FIFO）を守る
  // ことを検証する。tenant-a の a1→a2（同一セッション）と a3、tenant-b の b1→b2 を投入すると
  // a1, b1, a2, b2, a3 の順になる（a3 は別セッションだが tenant-a の順番待ちで最後になる）。
  it('alternates tenants while preserving each Session FIFO', async () => {
    const store = await FileManagedActivationStore.open(filePath);
    const order: string[] = [];
    const scheduler = new EmbeddedHarnessScheduler({
      store,
      workerId: 'worker-a',
      maxActiveSlots: 1,
      maxQueued: 10,
      maxQueuedPerTenant: 10,
      leaseDurationMs: 60_000,
      hasMemoryHeadroom: () => true,
      handler: async (item) => {
        order.push(item.activationId);
      },
    });
    schedulers.push(scheduler);
    await scheduler.submit(activation('a1', { sessionId: 'session-a' }));
    await scheduler.submit(activation('a2', { sessionId: 'session-a' }));
    await scheduler.submit(activation('a3', { sessionId: 'session-a3' }));
    await scheduler.submit(
      activation('b1', { tenantId: 'tenant-b', sessionId: 'session-b' }),
    );
    await scheduler.submit(
      activation('b2', { tenantId: 'tenant-b', sessionId: 'session-b' }),
    );

    await scheduler.start();
    await waitUntil(
      () => order.length === 5 && scheduler.activeSlotCount === 0,
    );
    expect(order).toEqual(['a1', 'b1', 'a2', 'b2', 'a3']);
  });

  // 【補足】メモリ余裕（hasMemoryHeadroom）が無い間は claim せずキューに残し、isMemoryBlocked が true になる
  // ことを検証する。余裕が戻って notifyCapacityChanged() で通知されると実行され 'released' になる。
  it('leaves work queued until memory headroom is available', async () => {
    const store = await FileManagedActivationStore.open(filePath);
    let hasMemory = false;
    const handled = vi.fn();
    const item = activation('a1');
    const scheduler = new EmbeddedHarnessScheduler({
      store,
      workerId: 'worker-a',
      maxActiveSlots: 2,
      maxQueued: 10,
      maxQueuedPerTenant: 10,
      leaseDurationMs: 60_000,
      hasMemoryHeadroom: () => hasMemory,
      handler: async () => {
        handled();
      },
    });
    schedulers.push(scheduler);
    await scheduler.start();
    await expect(scheduler.submit(item)).resolves.toMatchObject({
      created: true,
      activation: { status: 'queued' },
    });

    await waitUntil(() => scheduler.isMemoryBlocked);
    expect(scheduler.isMemoryBlocked).toBe(true);
    expect(scheduler.activeSlotCount).toBe(0);
    expect(store.get(item)).toMatchObject({ status: 'queued' });

    hasMemory = true;
    scheduler.notifyCapacityChanged();
    await waitUntil(() => store.get(item)?.status === 'released');
    expect(handled).toHaveBeenCalledOnce();
  });

  // 【補足】死んだワーカー（dead-worker）が claim したまま期限（t=10）を迎えたアクティベーションを、別のワーカーが
  // 回収することを検証する。
  // 1. t=9 では期限前なので代替ワーカーのハンドラは動かない
  // 2. t=10 で回復ウェイクのタイマーが発火して回収され、ハンドラは epoch=2（世代が 1 つ上のフェンス）で動く
  // 3. 古いリースで release しようとすると ManagedActivationStaleLeaseError（古いリース）で拒否される
  // これにより、復帰したゾンビワーカーが新しい実行結果を上書きできないこと（フェンシング）を保証する。
  // vi.useFakeTimers({ toFake: [...] }) で setTimeout/clearTimeout だけを偽装し、ストアの時計は clock で注入する。
  it('recovers an expired assignment with a higher fenced epoch', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let now = 0;
    const original = await FileManagedActivationStore.open(filePath, {
      clock: () => now,
    });
    const item = activation('a1');
    await original.enqueue(item, { maxQueued: 10, maxQueuedPerTenant: 10 });
    const oldLease = await original.claim(item, 'dead-worker', 10);

    now = 9;
    const recovered = await FileManagedActivationStore.open(filePath, {
      clock: () => now,
    });
    const gate = deferred();
    let observedEpoch: number | undefined;
    const scheduler = new EmbeddedHarnessScheduler({
      store: recovered,
      workerId: 'replacement-worker',
      maxActiveSlots: 1,
      maxQueued: 10,
      maxQueuedPerTenant: 10,
      leaseDurationMs: 30_000,
      hasMemoryHeadroom: () => true,
      handler: async (_activation, context) => {
        observedEpoch = context.fence.epoch;
        await gate.promise;
      },
    });
    schedulers.push(scheduler);

    await scheduler.start();
    expect(observedEpoch).toBeUndefined();
    now = 10;
    await vi.advanceTimersByTimeAsync(1);
    await waitUntil(() => observedEpoch !== undefined);
    expect(observedEpoch).toBe(2);
    now = 11;
    await expect(
      recovered.release(oldLease!, 'completed'),
    ).rejects.toBeInstanceOf(ManagedActivationStaleLeaseError);
    now = 12;
    gate.resolve();
    await waitUntil(() => recovered.get(item)?.status === 'released');
    expect(recovered.get(item)?.outcome).toBe('completed');
  });

  // 【補足】アイドル時に仕掛けた「死んだワーカーのリース期限（t=10）での回復ウェイク」が、途中で submit された
  // pump がメモリ待ちで終わっても失われないことを検証する。最終的に余裕が戻ると a1（回収分）と a2 の両方が処理される。
  it('keeps the recovery wake armed when the pump exits memory-blocked', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let now = 0;
    const original = await FileManagedActivationStore.open(filePath, {
      clock: () => now,
    });
    const item = activation('a1');
    await original.enqueue(item, { maxQueued: 10, maxQueuedPerTenant: 10 });
    await original.claim(item, 'dead-worker', 10);

    now = 5;
    const store = await FileManagedActivationStore.open(filePath, {
      clock: () => now,
    });
    const hasMemoryHeadroom = vi.fn(() => false);
    const handled: string[] = [];
    const scheduler = new EmbeddedHarnessScheduler({
      store,
      workerId: 'replacement-worker',
      maxActiveSlots: 1,
      maxQueued: 10,
      maxQueuedPerTenant: 10,
      leaseDurationMs: 30_000,
      hasMemoryHeadroom,
      handler: async (activation) => {
        handled.push(activation.activationId);
      },
    });
    schedulers.push(scheduler);
    await scheduler.start();
    const consulted = () => hasMemoryHeadroom.mock.calls.length;

    // The idle exit armed the wake for the dead worker's lease expiring at
    // t=10; a memory-blocked pump must not drop it.
    //
    // 日本語
    // アイドル終了時に、死んだワーカーのリース期限 t=10 に合わせたウェイクが仕掛けられている。
    // メモリ待ちの pump がそれを捨ててはいけない。
    now = 9;
    await scheduler.submit(activation('a2', { sessionId: 'session-a2' }));
    const before = consulted();

    now = 10;
    await vi.advanceTimersByTimeAsync(1);
    await waitUntil(() => consulted() > before);

    hasMemoryHeadroom.mockReturnValue(true);
    await vi.advanceTimersByTimeAsync(1_000);
    await waitUntil(() => handled.includes('a1') && handled.includes('a2'));
  });

  // 【補足】メモリ待ちが続く間のポーリング間隔が有界であることを検証する。期限切れリースがあっても待ち時間 0 で
  // タイマーを張り直し続ける（マクロタスクキューを空回りさせる）ことはせず、1 秒から倍々で 30 秒上限まで
  // 伸びるバックオフに従う。1 分で 120 回以下、さらに 9 分進めても累計 30 回以下であることを確認する。
  it('polls on a bounded cadence while the pump stays memory-blocked', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let now = 0;
    const original = await FileManagedActivationStore.open(filePath, {
      clock: () => now,
    });
    const item = activation('a1');
    await original.enqueue(item, { maxQueued: 10, maxQueuedPerTenant: 10 });
    await original.claim(item, 'dead-worker', 10);

    now = 5;
    const store = await FileManagedActivationStore.open(filePath, {
      clock: () => now,
    });
    const hasMemoryHeadroom = vi.fn(() => false);
    const scheduler = new EmbeddedHarnessScheduler({
      store,
      workerId: 'replacement-worker',
      maxActiveSlots: 1,
      maxQueued: 10,
      maxQueuedPerTenant: 10,
      leaseDurationMs: 30_000,
      hasMemoryHeadroom,
      handler: async () => {},
    });
    schedulers.push(scheduler);
    await scheduler.start();
    const consulted = () => hasMemoryHeadroom.mock.calls.length;

    // The lease expired at t=10; a blocked pump must re-arm the wake on the
    // poll cadence, never on a zero delay that spins the macrotask queue.
    //
    // 日本語
    // リースは t=10 で期限切れになった。メモリ待ちの pump はポーリング間隔でウェイクを張り直すべきで、
    // マクロタスクキューを空回りさせる待ち時間 0 で張り直してはいけない。
    now = 10;
    await vi.advanceTimersByTimeAsync(5);
    await waitUntil(() => consulted() > 0);
    const before = consulted();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(consulted() - before).toBeGreaterThan(0);
    expect(consulted() - before).toBeLessThanOrEqual(120);

    // The cadence backs off within one blocked episode (1s, doubling to a
    // 30s cap): ten minutes cost tens of consults, not hundreds.
    //
    // 日本語
    // 1 回のブロック期間中、間隔はバックオフで伸びる（1 秒から倍々で 30 秒上限）。
    // 10 分間の確認回数は数百回ではなく数十回で済む。
    await vi.advanceTimersByTimeAsync(9 * 60_000);
    expect(consulted() - before).toBeLessThanOrEqual(30);
  });

  // 【補足】リースを持たない（キューに積まれただけの）作業しかない場合でも、メモリ待ちの pump が自力で
  // ポーリングを続け、通知（notifyCapacityChanged）無しで余裕の回復に気付いて処理することを検証する。
  it('polls for headroom while queued-only work waits behind the memory gate', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const store = await FileManagedActivationStore.open(filePath);
    const hasMemoryHeadroom = vi.fn(() => false);
    const handled: string[] = [];
    const scheduler = new EmbeddedHarnessScheduler({
      store,
      workerId: 'worker-a',
      maxActiveSlots: 1,
      maxQueued: 10,
      maxQueuedPerTenant: 10,
      leaseDurationMs: 30_000,
      hasMemoryHeadroom,
      handler: async (item) => {
        handled.push(item.activationId);
      },
    });
    schedulers.push(scheduler);
    await scheduler.submit(activation('a1'));
    await scheduler.start();
    expect(scheduler.isMemoryBlocked).toBe(true);
    const consulted = () => hasMemoryHeadroom.mock.calls.length;

    // A submission mid-episode restarts the poll cadence instead of spending
    // the backoff it did not cause: without the reset this submit's pump arms
    // the wake 2s out, and the 1s advance below leaves the queue unhandled.
    //
    // 日本語
    // ブロック期間の途中の submit は、自分が原因ではないバックオフを引き継がずにポーリング間隔をリセットする。
    // リセットが無いとこの submit の pump はウェイクを 2 秒後に仕掛け、下の 1 秒の前進ではキューが処理されないまま残る。
    await scheduler.submit(activation('a2'));
    await waitUntil(() => consulted() === 2);

    // No lease is pending to wake for and notifyCapacityChanged is never
    // called: the blocked pump must notice the headroom return on its own.
    //
    // 日本語
    // 起こす理由になる保留中のリースは無く、notifyCapacityChanged も呼ばれない。
    // メモリ待ちの pump は余裕の回復に自力で気付かなければならない。
    hasMemoryHeadroom.mockReturnValue(true);
    await vi.advanceTimersByTimeAsync(1_000);
    await waitUntil(() => handled.includes('a1') && handled.includes('a2'));
  });

  // 【補足】外部からの容量変化通知（notifyCapacityChanged）が来たら、伸びていたバックオフをリセットし
  // 1 秒の基本間隔から数え直すことを検証する。
  it('restarts the blocked cadence when an external capacity signal arrives', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const store = await FileManagedActivationStore.open(filePath);
    const hasMemoryHeadroom = vi.fn(() => false);
    const scheduler = new EmbeddedHarnessScheduler({
      store,
      workerId: 'worker-a',
      maxActiveSlots: 1,
      maxQueued: 10,
      maxQueuedPerTenant: 10,
      leaseDurationMs: 30_000,
      hasMemoryHeadroom,
      handler: async () => {},
    });
    schedulers.push(scheduler);
    await scheduler.submit(activation('a1'));
    await scheduler.start();
    expect(scheduler.isMemoryBlocked).toBe(true);
    const consulted = () => hasMemoryHeadroom.mock.calls.length;

    // Grow the backoff: timer polls at 1s, 2s and 4s leave the wake 8s out.
    // バックオフを育てる: 1 秒・2 秒・4 秒のポーリングを経て、次のウェイクは 8 秒後になる。
    await vi.advanceTimersByTimeAsync(7_000);
    const grown = consulted();

    // The capacity signal's pump consults once and, still blocked, re-arms
    // the wake at the 1s base rather than the grown backoff.
    //
    // 日本語
    // 容量通知による pump は 1 回確認し、まだブロック中なので、伸びたバックオフではなく
    // 1 秒の基本間隔でウェイクを張り直す。
    scheduler.notifyCapacityChanged();
    await waitUntil(() => consulted() === grown + 1);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(consulted()).toBe(grown + 2);
  });

  // 【補足】通知が短時間に連続（6 回）しても、その連打自体がバックオフを倍増させず、余裕が戻ってから
  // 1 秒以内にキューの作業が処理されることを検証する。
  it('handles queued work within a second of a capacity-signal burst', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const store = await FileManagedActivationStore.open(filePath);
    const hasMemoryHeadroom = vi.fn(() => false);
    const handled: string[] = [];
    const scheduler = new EmbeddedHarnessScheduler({
      store,
      workerId: 'worker-a',
      maxActiveSlots: 1,
      maxQueued: 10,
      maxQueuedPerTenant: 10,
      leaseDurationMs: 30_000,
      hasMemoryHeadroom,
      handler: async (item) => {
        handled.push(item.activationId);
      },
    });
    schedulers.push(scheduler);
    await scheduler.submit(activation('a1'));
    await scheduler.start();
    expect(scheduler.isMemoryBlocked).toBe(true);
    const consulted = () => hasMemoryHeadroom.mock.calls.length;

    // Six signals in one macrotask queue six pumps behind the one running;
    // the restart intent rides each of them, so the wake they leave behind
    // is the 1s base, not a backoff the burst itself kept doubling.
    //
    // 日本語
    // 1 つのマクロタスク内の 6 回の通知は、実行中の pump の後ろに 6 つの pump を積む。リセットの意図はその
    // それぞれに乗るので、最後に残るウェイクは 1 秒の基本間隔であり、連打自体が倍増させたバックオフではない。
    scheduler.notifyCapacityChanged();
    scheduler.notifyCapacityChanged();
    scheduler.notifyCapacityChanged();
    scheduler.notifyCapacityChanged();
    scheduler.notifyCapacityChanged();
    scheduler.notifyCapacityChanged();
    await waitUntil(() => consulted() === 7);

    hasMemoryHeadroom.mockReturnValue(true);
    await vi.advanceTimersByTimeAsync(1_000);
    await waitUntil(() => handled.includes('a1'));
    expect(handled).toEqual(['a1']);
  });

  // 【補足】すでにキューにあるアクティベーションの再 submit（冪等: created: false）が毎秒届いても、
  // それはバックオフのリセット理由にならず、間隔が 30 秒の上限まで伸びることを検証する。
  it('lets the backoff reach its cap across a stream of idempotent re-submits', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const store = await FileManagedActivationStore.open(filePath);
    const hasMemoryHeadroom = vi.fn(() => false);
    const scheduler = new EmbeddedHarnessScheduler({
      store,
      workerId: 'worker-a',
      maxActiveSlots: 1,
      maxQueued: 10,
      maxQueuedPerTenant: 10,
      leaseDurationMs: 30_000,
      hasMemoryHeadroom,
      handler: async () => {},
    });
    schedulers.push(scheduler);
    const item = activation('a1');
    await scheduler.submit(item);
    await scheduler.start();
    expect(scheduler.isMemoryBlocked).toBe(true);
    const consulted = () => hasMemoryHeadroom.mock.calls.length;

    // Three minutes of 1 Hz re-submits of the already-queued activation:
    // each is idempotent (created: false) and consults once, but none may
    // restart the backoff it did not cause.
    //
    // 日本語
    // キュー済みのアクティベーションを 1 Hz で 3 分間 再 submit する。各 submit は冪等（created: false）で
    // 1 回確認を行うが、どれも自分が原因でないバックオフをリセットしてはいけない。
    for (let elapsed = 0; elapsed < 3 * 60_000; elapsed += 1_000) {
      await expect(scheduler.submit(item)).resolves.toMatchObject({
        created: false,
      });
      await vi.advanceTimersByTimeAsync(1_000);
    }

    // At the 30s cap the armed wake survives a 25s silence untouched and
    // fires exactly once in the seconds after it; a cadence the stream kept
    // resetting to the 1s base would consult throughout the silence.
    //
    // 日本語
    // 30 秒上限に達していれば、仕掛けたウェイクは 25 秒の静寂の間そのまま残り、その後の数秒で
    // ちょうど 1 回だけ発火する。再 submit のたびに 1 秒へリセットされる間隔だったら、静寂の間も確認し続けてしまう。
    const settled = consulted();
    await vi.advanceTimersByTimeAsync(25_000);
    expect(consulted()).toBe(settled);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(consulted()).toBe(settled + 1);
  });

  // 【補足】メモリ待ち中にキューの作業が取り消された（cancelQueued）場合、次のポーリングでブロック状態を解除し、
  // 空のキューに対してポーリングし続けないことを検証する。
  it('clears the memory block when the queued work is cancelled', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const store = await FileManagedActivationStore.open(filePath);
    const hasMemoryHeadroom = vi.fn(() => false);
    const scheduler = new EmbeddedHarnessScheduler({
      store,
      workerId: 'worker-a',
      maxActiveSlots: 1,
      maxQueued: 10,
      maxQueuedPerTenant: 10,
      leaseDurationMs: 30_000,
      hasMemoryHeadroom,
      handler: async () => {},
    });
    schedulers.push(scheduler);
    const item = activation('a1');
    await scheduler.submit(item);
    await scheduler.start();
    expect(scheduler.isMemoryBlocked).toBe(true);
    const consulted = () => hasMemoryHeadroom.mock.calls.length;

    // With nothing left to claim, the next poll tick must drop the blocked
    // flag and stop polling rather than re-arming against an empty queue.
    //
    // 日本語
    // claim できるものが残っていないので、次のポーリングはブロックフラグを下ろしてポーリングをやめるべきで、
    // 空のキューに対してウェイクを張り直してはいけない。
    await store.cancelQueued(item);
    await vi.advanceTimersByTimeAsync(1_000);
    await waitUntil(() => !scheduler.isMemoryBlocked);

    const before = consulted();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(consulted()).toBe(before);
  });

  // 【補足】他ワーカーのリースが毎秒延長され続ける状況でも、その期限に追従してポーリングせず、
  // バックオフで有界（10 分で 30 回以下）に保つことを検証する。
  it('keeps the blocked cadence bounded while a live foreign lease renews inside the poll window', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let now = 0;
    const store = await FileManagedActivationStore.open(filePath, {
      clock: () => now,
    });
    const foreign = activation('foreign-1');
    await store.enqueue(foreign, { maxQueued: 10, maxQueuedPerTenant: 10 });
    let foreignLease = await store.claim(foreign, 'other-worker', 3_000);

    const hasMemoryHeadroom = vi.fn(() => false);
    const scheduler = new EmbeddedHarnessScheduler({
      store,
      workerId: 'worker-a',
      maxActiveSlots: 1,
      maxQueued: 10,
      maxQueuedPerTenant: 10,
      leaseDurationMs: 30_000,
      hasMemoryHeadroom,
      handler: async () => {},
    });
    schedulers.push(scheduler);
    await scheduler.submit(activation('a1'));
    await scheduler.start();
    expect(scheduler.isMemoryBlocked).toBe(true);
    const consulted = () => hasMemoryHeadroom.mock.calls.length;

    // Ten minutes behind a lease its owner renews every second: the expiry
    // stays above the 1s base interval (so the guarded code keeps its own
    // cadence) but never lapses, and following it would poll at the fleet's
    // renewal rate — hundreds of consults, not tens — instead of the bounded
    // cadence.
    //
    // 日本語
    // 所有者が毎秒延長するリースの後ろで 10 分待つ。期限は常に 1 秒の基本間隔より先にある（ので保護された
    // コードは自分の間隔を保つ）が、決して切れない。その期限に追従すると、有界な間隔ではなくワーカー群の延長頻度で
    // ポーリングしてしまう（数十回ではなく数百回の確認になる）。
    const before = consulted();
    for (let elapsed = 0; elapsed < 10 * 60_000; elapsed += 1_000) {
      now += 1_000;
      foreignLease = await store.renew(foreignLease!, 3_000);
      await vi.advanceTimersByTimeAsync(1_000);
    }
    expect(foreignLease).toBeDefined();
    expect(consulted() - before).toBeLessThanOrEqual(30);
  });

  // 【補足】メモリ待ちの「エピソード」が一度終わった後、別のきっかけ（他ワーカーのリース期限ウェイク）で次の
  // エピソードが始まったとき、前回の 30 秒上限を引き継がず 1 秒の基本間隔から始まることを検証する。
  it('restarts the blocked cadence when a later episode begins', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let now = 0;
    const store = await FileManagedActivationStore.open(filePath, {
      clock: () => now,
    });
    const foreign = activation('foreign-1');
    await store.enqueue(foreign, { maxQueued: 10, maxQueuedPerTenant: 10 });
    await store.claim(foreign, 'dead-worker', 300_000);

    const hasMemoryHeadroom = vi.fn(() => false);
    const handled: string[] = [];
    const scheduler = new EmbeddedHarnessScheduler({
      store,
      workerId: 'worker-a',
      maxActiveSlots: 1,
      maxQueued: 10,
      maxQueuedPerTenant: 10,
      leaseDurationMs: 30_000,
      hasMemoryHeadroom,
      handler: async (item) => {
        handled.push(item.activationId);
      },
    });
    schedulers.push(scheduler);
    await scheduler.submit(activation('a1'));
    await scheduler.start();
    expect(scheduler.isMemoryBlocked).toBe(true);
    const consulted = () => hasMemoryHeadroom.mock.calls.length;

    // Episode 1 backs the cadence off to its 30s cap, then headroom returns
    // and the queue drains.
    //
    // 日本語
    // エピソード 1 では間隔が 30 秒上限まで伸び、その後余裕が戻ってキューが空になる。
    now += 31_000;
    await vi.advanceTimersByTimeAsync(31_000);
    hasMemoryHeadroom.mockReturnValue(true);
    now += 30_000;
    await vi.advanceTimersByTimeAsync(30_000);
    await waitUntil(() => handled.includes('a1'));
    await waitUntil(() => scheduler.activeSlotCount === 0);

    // Episode 2 begins with the foreign lease's expiry wake, not a
    // submission: the first headroom consult of the new episode must land on
    // the 1s base cadence, not on the 30s cap episode 1 ended at.
    //
    // 日本語
    // エピソード 2 は submit ではなく他ワーカーのリース期限ウェイクで始まる。新しいエピソードの最初の
    // 余裕確認は、エピソード 1 が終わったときの 30 秒上限ではなく、1 秒の基本間隔で行われなければならない。
    hasMemoryHeadroom.mockReturnValue(false);
    now = 300_000;
    await vi.advanceTimersByTimeAsync(239_000);
    await waitUntil(() => scheduler.isMemoryBlocked);
    const before = consulted();
    now += 2_000;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(consulted() - before).toBeGreaterThan(0);
  });

  // 【補足】ハンドラが実行中の間、リースが定期的に延長されることを検証する。leaseDurationMs=90 なので
  // その 1/3 の 30ms ごとに延長され、t=130 の延長で期限が 130+90=220 になる。
  it('renews the lease while a handler remains active', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let now = 100;
    const store = await FileManagedActivationStore.open(filePath, {
      clock: () => now,
    });
    const item = activation('a1');
    const gate = deferred();
    const renewed = deferred();
    const originalRenew = store.renew.bind(store);
    vi.spyOn(store, 'renew').mockImplementation(async (...args) => {
      const result = await originalRenew(...args);
      renewed.resolve();
      return result;
    });
    const scheduler = new EmbeddedHarnessScheduler({
      store,
      workerId: 'worker-a',
      maxActiveSlots: 1,
      maxQueued: 10,
      maxQueuedPerTenant: 10,
      leaseDurationMs: 90,
      hasMemoryHeadroom: () => true,
      handler: async () => {
        await gate.promise;
      },
    });
    schedulers.push(scheduler);
    await scheduler.submit(item);
    await scheduler.start();

    now = 130;
    await vi.advanceTimersByTimeAsync(30);
    await renewed.promise;
    expect(store.get(item)?.lease?.expiresAt).toBe(220);

    now = 131;
    gate.resolve();
    await waitUntil(() => store.get(item)?.status === 'released');
  });

  // 【補足】ハンドラが例外を投げても、それはアクティベーション単位の失敗として 'failed' を永続記録し、
  // onActivationError フックで通知するだけで、ワーカー全体は停止（halt）しないことを検証する。
  it('durably records handler failure without halting the Worker', async () => {
    const store = await FileManagedActivationStore.open(filePath);
    const onActivationError = vi.fn();
    const item = activation('a1');
    const scheduler = new EmbeddedHarnessScheduler({
      store,
      workerId: 'worker-a',
      maxActiveSlots: 1,
      maxQueued: 10,
      maxQueuedPerTenant: 10,
      leaseDurationMs: 60_000,
      hasMemoryHeadroom: () => true,
      handler: async () => {
        throw new Error('handler failed');
      },
      onActivationError,
    });
    schedulers.push(scheduler);
    await scheduler.submit(item);
    await scheduler.start();
    await waitUntil(() => store.get(item)?.status === 'released');

    expect(store.get(item)?.outcome).toBe('failed');
    expect(onActivationError).toHaveBeenCalledWith(
      expect.objectContaining({ activationId: 'a1' }),
      expect.objectContaining({ message: 'handler failed' }),
    );
    expect(scheduler.haltedError).toBeUndefined();
  });

  // Issue #13182 finding 4, hardened ahead of the scheduler's first
  // production wiring: a memory-blocked pump must arm its own recovery
  // source — a missed notifyCapacityChanged() must not starve queued
  // activations forever.
  //
  // 日本語
  // Issue #13182 の指摘 4。スケジューラーを初めて本番に組み込む前に強化したもの。メモリ待ちの pump は
  // 自分で回復の契機を仕掛けなければならない。notifyCapacityChanged() を取りこぼしても、キュー内の
  // アクティベーションが永遠に放置（starve）されてはいけない。
  // 【補足】通知が来なくても、メモリ待ちの pump 自身が仕掛けた再確認タイマーで余裕の回復に気付くことを
  // 実タイマーで検証する（500ms 待っても動かない → その後のポーリングで実行される）。
  it('recovers queued work when memory pressure relieves without a notification', async () => {
    const store = await FileManagedActivationStore.open(filePath);
    let hasMemory = false;
    const handled = vi.fn();
    const item = activation('a1');
    const scheduler = new EmbeddedHarnessScheduler({
      store,
      workerId: 'worker-a',
      maxActiveSlots: 1,
      maxQueued: 10,
      maxQueuedPerTenant: 10,
      leaseDurationMs: 60_000,
      hasMemoryHeadroom: () => hasMemory,
      handler: async () => {
        handled();
      },
    });
    schedulers.push(scheduler);
    await scheduler.submit(item);
    await scheduler.start();
    await waitUntil(() => scheduler.isMemoryBlocked);
    expect(store.get(item)?.status).toBe('queued');

    // Memory pressure relieves, but the capacity notification is missed:
    // the embedder's monitor fired on pressure and not on relief, or it was
    // never wired. The queued activation holds no lease whose expiry would
    // arm the recovery timer, so the scheduler must re-check on its own.
    //
    // 日本語
    // メモリ逼迫は解消したが、容量通知は届かない。組み込み側の監視が逼迫時にだけ発火して解消時には発火しなかった、
    // あるいはそもそも接続されていなかった場合。キュー内のアクティベーションは回復タイマーを仕掛ける根拠となる
    // リースを持たないので、スケジューラーは自力で再確認しなければならない。
    hasMemory = true;

    // Nothing may run while the block still holds.
    // ブロックが続いている間は何も実行してはいけない。
    await new Promise<void>((resolve) => setTimeout(resolve, 500));
    expect(handled).not.toHaveBeenCalled();
    expect(store.get(item)?.status).toBe('queued');

    await waitUntil(() => handled.mock.calls.length > 0);
    await waitUntil(() => store.get(item)?.status === 'released');
  });

  // Issue #13182 finding 5, hardened ahead of the scheduler's first
  // production wiring: a transient renewal failure is retried within the
  // lease's remaining headroom, not abandoned on — and still must not halt
  // the whole worker.
  //
  // 日本語
  // Issue #13182 の指摘 5。スケジューラーを初めて本番に組み込む前に強化したもの。リース延長の一時的失敗は
  // リースの残り時間の範囲で再試行し、実行を放棄しない。またワーカー全体を停止させてもいけない。
  // 【補足】リース延長（renew）の一時的失敗は、リースの残り時間に余裕がある限り再試行され、実行を放棄しない
  // ことを検証する。a1 の延長を 1 回だけ失敗させ、再試行で期限が 220 に延びること、a1/a2 とも中断されず
  // 完了すること、スケジューラーもストアも停止せず新しい submit を受け付けることを確認する。
  it('retries a transient renewal failure within the lease headroom', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let now = 100;
    const store = await FileManagedActivationStore.open(filePath, {
      clock: () => now,
    });
    const gate = deferred();
    const signals = new Map<string, AbortSignal>();
    const renewalCalls = new Map<string, number>();
    const originalRenew = store.renew.bind(store);
    let failA1Renewals = 1;
    vi.spyOn(store, 'renew').mockImplementation(async (...args) => {
      renewalCalls.set(
        args[0].activationId,
        (renewalCalls.get(args[0].activationId) ?? 0) + 1,
      );
      if (args[0].activationId === 'a1' && failA1Renewals > 0) {
        failA1Renewals--;
        throw new Error('disk busy');
      }
      return originalRenew(...args);
    });
    const scheduler = new EmbeddedHarnessScheduler({
      store,
      workerId: 'worker-a',
      maxActiveSlots: 2,
      maxQueued: 10,
      maxQueuedPerTenant: 10,
      leaseDurationMs: 90,
      hasMemoryHeadroom: () => true,
      handler: async (item, context) => {
        signals.set(item.activationId, context.signal);
        await gate.promise;
      },
    });
    schedulers.push(scheduler);
    await scheduler.submit(activation('a1'));
    await scheduler.submit(activation('a2'));
    await scheduler.start();
    expect(scheduler.activeSlotCount).toBe(2);

    // a1's first renewal tick hits one transient store failure. The lease
    // (claimed at 100, expiring at 190) still has headroom for another tick,
    // so the renewal is retried instead of abandoning the run.
    //
    // 日本語
    // a1 の最初の延長はストアの一時的失敗に 1 回当たる。リース（100 に取得、190 に期限）にはもう 1 回
    // 延長する余裕があるので、実行を放棄せず延長を再試行する。
    now = 130;
    await vi.advanceTimersByTimeAsync(30);
    // The retried renewal landing is the observable proof that the failure
    // was absorbed (no abort, no abandon); its write is real file IO, which
    // fake timers do not drain.
    //
    // 日本語
    // 再試行した延長が反映されたことが、失敗を吸収した（中断も放棄もしなかった）ことの観測可能な証拠になる。
    // その書き込みは実ファイル I/O なので、フェイクタイマーでは消化されない。
    await vi.advanceTimersByTimeAsync(30);
    await waitUntil(
      () => store.get(activation('a1'))?.lease?.expiresAt === 220,
    );
    expect(renewalCalls.get('a1')).toBe(2);
    expect(signals.get('a1')?.aborted).toBe(false);
    expect(signals.get('a2')?.aborted).toBe(false);
    expect(scheduler.haltedError).toBeUndefined();
    expect(store.haltedError).toBeUndefined();

    gate.resolve();
    await waitUntil(() => scheduler.activeSlotCount === 0);
    expect(store.get(activation('a1'))?.outcome).toBe('completed');
    expect(store.get(activation('a2'))?.outcome).toBe('completed');
    await expect(scheduler.submit(activation('a3'))).resolves.toMatchObject({
      created: true,
    });
  });

  // A renewal that fails transiently while the handler is finishing belongs
  // to execute()'s release path, which owns the outcome's retry: abandoning
  // the run there would drop a completed outcome and re-run the handler.
  //
  // 日本語
  // ハンドラの終了処理中に一時的に失敗した延長は、結果の再試行を受け持つ execute() の release 経路に属する。
  // そこで実行を放棄すると、完了した結果が捨てられハンドラが再実行されてしまう。
  // 【補足】ハンドラが終わった後で、実行中だった延長が一時的に失敗した場合のケース。終了処理中（finishing）の
  // 延長失敗は execute() の release 経路に任せるべきで、そこで放棄すると完了結果が捨てられハンドラが再実行される。
  // 'completed' が記録され、中断もされないことを検証する。
  it('releases a finished handler whose in-flight renewal failed transiently', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let now = 100;
    const store = await FileManagedActivationStore.open(filePath, {
      clock: () => now,
    });
    const gate = deferred();
    const renewGate = deferred();
    const signals = new Map<string, AbortSignal>();
    const item = activation('a1');
    let runs = 0;
    const originalRenew = store.renew.bind(store);
    vi.spyOn(store, 'renew').mockImplementation(async (...args) => {
      await renewGate.promise;
      fsFault.failAppends = 1;
      return originalRenew(...args);
    });
    const scheduler = new EmbeddedHarnessScheduler({
      store,
      workerId: 'worker-a',
      maxActiveSlots: 1,
      maxQueued: 10,
      maxQueuedPerTenant: 10,
      leaseDurationMs: 90,
      hasMemoryHeadroom: () => true,
      handler: async (activation, context) => {
        runs++;
        signals.set(activation.activationId, context.signal);
        await gate.promise;
      },
    });
    schedulers.push(scheduler);
    await scheduler.submit(item);
    await scheduler.start();
    await waitUntil(() => runs === 1);

    // The renewal tick starts and stays in flight; the handler finishes
    // underneath it, so execute() is waiting on the renewal when its
    // transient failure lands. The lease expires at 190: landing the failure
    // at 170 leaves no headroom for another tick, so without the finishing
    // early-return the renewal path would abandon the finished run.
    //
    // 日本語
    // 延長が始まって実行中のままになり、その間にハンドラが終わるので、一時的失敗が届いたとき execute() は
    // 延長の完了を待っている。リースは 190 に期限切れになる。170 で失敗が届くともう 1 回延長する余裕は無いので、
    // finishing 時の早期 return が無ければ、延長経路が終了済みの実行を放棄してしまう。
    now = 170;
    await vi.advanceTimersByTimeAsync(30);
    gate.resolve();
    await new Promise<void>((resolve) => setImmediate(resolve));
    renewGate.resolve();

    await waitUntil(() => store.get(item)?.status === 'released');
    expect(store.get(item)?.outcome).toBe('completed');
    expect(signals.get('a1')?.aborted).toBe(false);
    expect(scheduler.haltedError).toBeUndefined();
  });

  // The other half of finding 5: when the store cannot repair a failed
  // write, the journal's state is unknown — that is consistency damage, and
  // the worker still halts.
  //
  // 日本語
  // 指摘 5 のもう半分。ストアが失敗した書き込みを修復できない場合、ジャーナルの状態は不明になる。
  // それは整合性の破損なので、ワーカーはやはり停止する。
  // 【補足】延長時の書き込みが失敗し、末尾の修復（truncate）も失敗した場合はジャーナルの状態が不明になるため、
  // ワーカーを停止（halt）することを検証する。実行中の全ハンドラが中断され、以後の submit も同じエラーで拒否される。
  it('halts the worker when the store cannot repair a failed write', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let now = 100;
    const store = await FileManagedActivationStore.open(filePath, {
      clock: () => now,
    });
    const gate = deferred();
    const signals = new Map<string, AbortSignal>();
    const scheduler = new EmbeddedHarnessScheduler({
      store,
      workerId: 'worker-a',
      maxActiveSlots: 2,
      maxQueued: 10,
      maxQueuedPerTenant: 10,
      leaseDurationMs: 90,
      hasMemoryHeadroom: () => true,
      handler: async (item, context) => {
        signals.set(item.activationId, context.signal);
        await gate.promise;
      },
    });
    schedulers.push(scheduler);
    await scheduler.submit(activation('a1'));
    await scheduler.submit(activation('a2'));
    await scheduler.start();
    expect(scheduler.activeSlotCount).toBe(2);

    fsFault.failAppends = 1;
    fsFault.failTruncates = 1;
    fsFault.tornWrite = true;
    now = 130;
    await vi.advanceTimersByTimeAsync(30);
    // The injected append/truncate failures themselves are synchronous, but
    // persist() awaits a real mkdir first, so the failure chain crosses real
    // event-loop turns that fake timers do not drain.
    //
    // 日本語
    // 注入した append/truncate の失敗自体は同期的だが、persist() は先に本物の mkdir を await するので、
    // 失敗の連鎖はフェイクタイマーでは消化されない実イベントループのターンをまたぐ。
    await waitUntil(() => scheduler.haltedError !== undefined);

    expect(scheduler.haltedError?.message).toBe('disk busy');
    expect(signals.get('a1')?.aborted).toBe(true);
    expect(signals.get('a2')?.aborted).toBe(true);
    await expect(scheduler.submit(activation('a3'))).rejects.toThrow(
      'disk busy',
    );
  });

  // A transient failure while releasing a finished activation provably never
  // recorded the outcome, so the scheduler retries within the lease window:
  // an already-finished handler must not be re-executed over one repaired
  // write failure, and the worker must not halt.
  //
  // 日本語
  // 終了したアクティベーションの release 中の一時的失敗は、結果を記録していないことが保証されているので、
  // スケジューラーはリース期間内に再試行する。修復済みの書き込み失敗 1 回のために、すでに終わったハンドラを
  // 再実行してはならず、ワーカーも停止してはいけない。
  // 【補足】release の一時的失敗を、ハンドラを再実行せず（runs は 1 のまま）、リース期間内の間隔付き再試行
  // （250ms）で回復できることを検証する。
  it('retries a transient release failure within the lease window', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const now = 100;
    const store = await FileManagedActivationStore.open(filePath, {
      clock: () => now,
    });
    const gate = deferred();
    let runs = 0;
    const item = activation('a1');
    const releaseSpy = vi.spyOn(store, 'release');
    const scheduler = new EmbeddedHarnessScheduler({
      store,
      workerId: 'worker-a',
      maxActiveSlots: 1,
      maxQueued: 10,
      maxQueuedPerTenant: 10,
      leaseDurationMs: 90,
      hasMemoryHeadroom: () => true,
      handler: async () => {
        runs++;
        await gate.promise;
      },
    });
    schedulers.push(scheduler);
    await scheduler.submit(item);
    await scheduler.start();
    await waitUntil(() => runs === 1);

    // The release's first journal write fails transiently; the lease
    // (claimed at 100, expiring at 190) is still ours, so the release is
    // retried once the spaced retry timer fires.
    //
    // 日本語
    // release の最初のジャーナル書き込みが一時的に失敗する。リース（100 に取得、190 に期限）はまだ自分のものなので、
    // 間隔を空けた再試行タイマーが発火すると release が再試行される。
    fsFault.failAppends = 1;
    gate.resolve();
    await waitUntil(() => releaseSpy.mock.calls.length === 1);
    await advanceTimersUntil(() => releaseSpy.mock.calls.length === 2, 250);
    await waitUntil(() => store.get(item)?.status === 'released');
    expect(runs).toBe(1);
    expect(store.get(item)?.outcome).toBe('completed');
    expect(scheduler.haltedError).toBeUndefined();
  });

  // A dispose landing inside the release retry's sleep must stop the retry
  // write: dispose leaves the lease to lapse so a successor re-queues the
  // activation, and releasing here would make that retryable failure
  // permanent.
  //
  // 日本語
  // release 再試行の待機中に dispose が来たら、再試行の書き込みを止めなければならない。dispose はリースを
  // 期限切れに任せて後継ワーカーにアクティベーションを再キューさせるので、ここで release すると
  // 再試行可能な失敗が恒久化してしまう。
  // 【補足】release 再試行の待機中に dispose された場合、再試行の書き込みを行わないことを検証する。
  // 状態は 'assigned' のまま残り、リース期限切れ後に後継ワーカーが再キューできる。vi.getTimerCount() で
  // 再試行の待機タイマーが仕掛けられたことを確かめてから dispose する。
  it('does not release after disposal races the release retry sleep', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const now = 100;
    const store = await FileManagedActivationStore.open(filePath, {
      clock: () => now,
    });
    const gate = deferred();
    const item = activation('a1');
    const releaseSpy = vi.spyOn(store, 'release');
    const scheduler = new EmbeddedHarnessScheduler({
      store,
      workerId: 'worker-a',
      maxActiveSlots: 1,
      maxQueued: 10,
      maxQueuedPerTenant: 10,
      leaseDurationMs: 90,
      hasMemoryHeadroom: () => true,
      handler: async () => {
        await gate.promise;
      },
    });
    schedulers.push(scheduler);
    await scheduler.submit(item);
    await scheduler.start();

    fsFault.failAppends = 1;
    gate.resolve();
    await waitUntil(() => releaseSpy.mock.calls.length === 1);
    // The retry sleep must provably be armed before the disposal lands
    // inside it: while execute() awaits the sleep it is the only pending
    // timer, and consuming 100 of its 250 ms proves it started and has not
    // finished.
    //
    // 日本語
    // dispose がその中に入る前に、再試行の待機が確かに仕掛けられていなければならない。execute() が待機を
    // await している間はそれが唯一の保留タイマーであり、250ms のうち 100ms を消費することで、
    // 開始済みかつ未完了であることが証明される。
    await waitUntil(() => vi.getTimerCount() === 1);
    await vi.advanceTimersByTimeAsync(100);
    scheduler.dispose();
    for (let i = 0; i < 3; i++) {
      await vi.advanceTimersByTimeAsync(250);
      await new Promise<void>((resolve) => setImmediate(resolve));
    }

    expect(releaseSpy.mock.calls.length).toBe(1);
    expect(store.get(item)?.status).toBe('assigned');
    expect(scheduler.haltedError).toBeUndefined();
  });

  // Once the release's retry bound is spent the activation is abandoned as
  // before — but its transient-failure budget is spent too, so the scheduler
  // records the terminal outcome itself rather than re-queuing the handler
  // for another execution.
  //
  // 日本語
  // release の再試行上限を使い切ると、アクティベーションは従来どおり放棄される。ただし一時失敗の予算も
  // 尽きているので、スケジューラーはハンドラをもう一度実行するために再キューするのではなく、
  // 最終結果を自分で記録する。
  // 【補足】最初の release と 3 回の再試行がすべて一時的に失敗（計 4 回）すると、アクティベーションの
  // 一時失敗予算（3）を超えるため、スケジューラー自身が最終結果（'completed'）を書き込むことを検証する
  // （release 呼び出しは合計 5 回、ハンドラは 1 回のみ）。
  it('records the terminal outcome when release retries exhaust the transient budget', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const now = 100;
    const store = await FileManagedActivationStore.open(filePath, {
      clock: () => now,
    });
    const gate = deferred();
    let runs = 0;
    const item = activation('a1');
    const releaseSpy = vi.spyOn(store, 'release');
    const scheduler = new EmbeddedHarnessScheduler({
      store,
      workerId: 'worker-a',
      maxActiveSlots: 1,
      maxQueued: 10,
      maxQueuedPerTenant: 10,
      leaseDurationMs: 90,
      hasMemoryHeadroom: () => true,
      handler: async () => {
        runs++;
        await gate.promise;
      },
    });
    schedulers.push(scheduler);
    await scheduler.submit(item);
    await scheduler.start();
    await waitUntil(() => runs === 1);

    // The initial release and all three retries fail transiently; the fault
    // clears just before the scheduler's own terminal write.
    //
    // 日本語
    // 最初の release と 3 回の再試行がすべて一時的に失敗する。スケジューラー自身の最終書き込みの直前で
    // 障害が解消する。
    fsFault.failAppends = 4;
    gate.resolve();
    await waitUntil(() => releaseSpy.mock.calls.length === 1);
    await advanceTimersUntil(() => releaseSpy.mock.calls.length === 4, 250);

    // Four absorbed failures exceed the activation's budget (3): the run is
    // abandoned and the scheduler records the completed outcome itself. The
    // terminal write commits after a yielded turn, so the wait advances the
    // clock.
    //
    // 日本語
    // 吸収した失敗 4 回はアクティベーションの予算（3）を超える。実行は放棄され、スケジューラーが完了結果を
    // 自分で記録する。最終書き込みは 1 ターン譲った後に確定するので、待機中は時計を進める。
    await advanceTimersUntil(() => store.get(item)?.status === 'released', 250);
    expect(releaseSpy.mock.calls.length).toBe(5);
    expect(runs).toBe(1);
    expect(store.get(item)?.outcome).toBe('completed');
    expect(scheduler.haltedError).toBeUndefined();
  });

  // If even the terminal outcome write fails transiently, the lease expiry
  // re-queues the activation as before and the re-run records the outcome.
  //
  // 日本語
  // 最終結果の書き込みまで一時的に失敗した場合は、従来どおりリース期限切れでアクティベーションが再キューされ、
  // 再実行が結果を記録する。
  // 【補足】最終結果の書き込み（5 回目）まで失敗した場合は放棄し、リース期限切れ（t=190）の回復ウェイクで
  // 再キュー・再実行され、2 回目の実行で結果が記録されることを検証する。
  it('re-queues the activation when even the terminal outcome write fails', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let now = 100;
    const store = await FileManagedActivationStore.open(filePath, {
      clock: () => now,
    });
    const gate = deferred();
    let runs = 0;
    const item = activation('a1');
    const releaseSpy = vi.spyOn(store, 'release');
    const scheduler = new EmbeddedHarnessScheduler({
      store,
      workerId: 'worker-a',
      maxActiveSlots: 1,
      maxQueued: 10,
      maxQueuedPerTenant: 10,
      leaseDurationMs: 90,
      hasMemoryHeadroom: () => true,
      handler: async () => {
        runs++;
        await gate.promise;
      },
    });
    schedulers.push(scheduler);
    await scheduler.submit(item);
    await scheduler.start();
    await waitUntil(() => runs === 1);

    // The initial release, all three retries, and the terminal outcome
    // write fail transiently: the activation is abandoned and its lease
    // (claimed at 100 for 90) expires at 190.
    //
    // 日本語
    // 最初の release、3 回の再試行、最終結果の書き込みがすべて一時的に失敗する。アクティベーションは放棄され、
    // そのリース（100 に 90 の期間で取得）は 190 に期限切れになる。
    fsFault.failAppends = 5;
    gate.resolve();
    await waitUntil(() => releaseSpy.mock.calls.length === 1);
    await advanceTimersUntil(() => releaseSpy.mock.calls.length === 4, 250);
    // The terminal outcome write (the fifth call) fires once the budget is
    // found to be spent, after a yielded commit turn.
    //
    // 日本語
    // 最終結果の書き込み（5 回目の呼び出し）は、予算切れが判明し、確定のために 1 ターン譲った後に行われる。
    await advanceTimersUntil(
      () =>
        releaseSpy.mock.calls.length === 5 &&
        scheduler.activeSlotCount === 0 &&
        store.get(item)?.status === 'assigned',
      250,
    );
    expect(scheduler.haltedError).toBeUndefined();

    // The recovery wake at the lease's expiry re-queues and re-runs it.
    // リース期限での回復ウェイクが再キューして再実行する。
    now = 250;
    await advanceTimersUntil(() => runs === 2, 160);
    await waitUntil(() => store.get(item)?.status === 'released');
    expect(store.get(item)?.outcome).toBe('completed');
  });

  // The other half of the claim policy: when the store cannot repair the
  // failed write, the claim error still halts the worker.
  //
  // 日本語
  // claim の方針のもう半分。ストアが失敗した書き込みを修復できない場合、claim のエラーはやはりワーカーを停止させる。
  // 【補足】claim 時の書き込みが修復不能に失敗すると、start() 自体が reject され、ワーカーが停止することを検証する。
  it('halts the worker when a claim write cannot be repaired', async () => {
    const store = await FileManagedActivationStore.open(filePath);
    const scheduler = new EmbeddedHarnessScheduler({
      store,
      workerId: 'worker-a',
      maxActiveSlots: 1,
      maxQueued: 10,
      maxQueuedPerTenant: 10,
      leaseDurationMs: 60_000,
      hasMemoryHeadroom: () => true,
      handler: async () => {},
    });
    schedulers.push(scheduler);
    await scheduler.submit(activation('a1'));

    fsFault.failAppends = 1;
    fsFault.failTruncates = 1;
    fsFault.tornWrite = true;
    await expect(scheduler.start()).rejects.toThrow('disk busy');

    expect(scheduler.haltedError?.message).toBe('disk busy');
    await expect(scheduler.submit(activation('a2'))).rejects.toThrow(
      'disk busy',
    );
  });

  // The release path keeps the other half of the policy too: an
  // unrepairable write while releasing halts the worker.
  //
  // 日本語
  // release 経路も方針のもう半分を守る。release 中の修復不能な書き込み失敗はワーカーを停止させる。
  // 【補足】release 時の書き込みが修復不能に失敗すると、ワーカー全体が停止し、他の実行中ハンドラ（a2）も中断される
  // ことを検証する。
  it('halts the worker when a release write cannot be repaired', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const now = 100;
    const store = await FileManagedActivationStore.open(filePath, {
      clock: () => now,
    });
    const gate = deferred();
    const signals = new Map<string, AbortSignal>();
    const scheduler = new EmbeddedHarnessScheduler({
      store,
      workerId: 'worker-a',
      maxActiveSlots: 2,
      maxQueued: 10,
      maxQueuedPerTenant: 10,
      leaseDurationMs: 90,
      hasMemoryHeadroom: () => true,
      handler: async (item, context) => {
        signals.set(item.activationId, context.signal);
        if (item.activationId === 'a1') return;
        await gate.promise;
      },
    });
    schedulers.push(scheduler);
    await scheduler.submit(activation('a1'));
    await scheduler.submit(activation('a2'));
    await scheduler.start();
    await waitUntil(() => signals.size === 2);

    // a1's handler completes; the release's journal write fails and the
    // repair fails too — consistency damage halts the whole worker.
    //
    // 日本語
    // a1 のハンドラが完了し、release のジャーナル書き込みが失敗し、修復も失敗する。
    // 整合性の破損なのでワーカー全体が停止する。
    fsFault.failAppends = 1;
    fsFault.failTruncates = 1;
    fsFault.tornWrite = true;
    await waitUntil(() => scheduler.haltedError !== undefined);

    expect(scheduler.haltedError?.message).toBe('disk busy');
    expect(signals.get('a2')?.aborted).toBe(true);
    await expect(scheduler.submit(activation('a3'))).rejects.toThrow(
      'disk busy',
    );
    gate.resolve();
  });

  // The claim path follows the same policy: a transient journal write
  // failure while claiming is retried by the recheck wake, not halted on.
  //
  // 日本語
  // claim 経路も同じ方針に従う。claim 中のジャーナル書き込みの一時的失敗は、停止せず再確認ウェイクで再試行される。
  // 【補足】claim の一時的失敗では停止せず、再確認ウェイク（RECHECK_INTERVAL_MS = 1 秒）で再試行して最終的に
  // 実行されることを検証する（実タイマーで待つ）。
  it('retries a claim after a transient store write failure', async () => {
    const store = await FileManagedActivationStore.open(filePath);
    const handled = vi.fn();
    const item = activation('a1');
    const scheduler = new EmbeddedHarnessScheduler({
      store,
      workerId: 'worker-a',
      maxActiveSlots: 1,
      maxQueued: 10,
      maxQueuedPerTenant: 10,
      leaseDurationMs: 60_000,
      hasMemoryHeadroom: () => true,
      handler: async () => {
        handled();
      },
    });
    schedulers.push(scheduler);
    await scheduler.submit(item);
    // The first claim's journal write fails transiently.
    // 最初の claim のジャーナル書き込みが一時的に失敗する。
    fsFault.failAppends = 1;
    await scheduler.start();
    expect(scheduler.haltedError).toBeUndefined();
    expect(store.get(item)?.status).toBe('queued');

    await waitUntil(() => handled.mock.calls.length > 0);
    await waitUntil(() => store.get(item)?.status === 'released');
  });

  // The transient claim retry has its own bound: a store that keeps failing
  // across every recheck is a persistent outage in disguise, and the worker
  // halts loudly instead of polling silently forever.
  //
  // 日本語
  // claim の一時的失敗の再試行には独自の上限がある。再確認のたびに失敗し続けるストアは恒久障害が一時障害を
  // 装っているものであり、ワーカーは黙って永遠にポーリングし続けるのではなく、目に見える形で停止する。
  // 【補足】claim の一時的失敗が 10 回連続（スロット 1 つあたりの上限 MAX_TRANSIENT_STORE_FAILURES_PER_SLOT=10 ×
  // スロット数 1）すると、隠れた恒久障害とみなしてワーカーを停止し、'consecutive transient store failures' の
  // エラーになることを検証する。
  it('halts the worker after a streak of transient claim failures', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const store = await FileManagedActivationStore.open(filePath);
    const item = activation('a1');
    const claimSpy = vi.spyOn(store, 'claim');
    const scheduler = new EmbeddedHarnessScheduler({
      store,
      workerId: 'worker-a',
      maxActiveSlots: 1,
      maxQueued: 10,
      maxQueuedPerTenant: 10,
      leaseDurationMs: 60_000,
      hasMemoryHeadroom: () => true,
      handler: async () => {},
    });
    schedulers.push(scheduler);
    await scheduler.submit(item);
    // Every claim's journal write fails transiently; the repair keeps
    // succeeding, so the store itself never halts.
    //
    // 日本語
    // すべての claim のジャーナル書き込みが一時的に失敗する。修復は成功し続けるので、ストア自体は停止しない。
    fsFault.failAppends = 10;
    await scheduler.start();
    await waitUntil(() => claimSpy.mock.calls.length === 1);
    expect(scheduler.haltedError).toBeUndefined();

    await advanceTimersUntil(() => claimSpy.mock.calls.length === 10, 1_000);
    await waitUntil(() => scheduler.haltedError !== undefined);
    expect(scheduler.haltedError?.message).toContain(
      'consecutive transient store failures',
    );
    expect(store.get(item)?.status).toBe('queued');
    await expect(scheduler.submit(activation('a2'))).rejects.toThrow(
      'consecutive transient store failures',
    );
  });

  // A duplicate enqueue performs no store I/O (the descriptor is already
  // known), so re-submitting an activation between failing claim attempts
  // must not reset the consecutive-failure streak.
  //
  // 日本語
  // 重複した enqueue はストアの I/O を行わない（記述子はすでに既知）。そのため、失敗する claim の合間に
  // アクティベーションを再 submit しても、連続失敗カウントをリセットしてはいけない。
  // 【補足】重複 submit（ストアへの書き込みを伴わない）は連続失敗カウントをリセットしないため、合間に
  // 重複 submit を挟んでも結局停止することを検証する。
  it('halts the worker even when duplicates are re-submitted between failing claims', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const store = await FileManagedActivationStore.open(filePath);
    const item = activation('a1');
    const claimSpy = vi.spyOn(store, 'claim');
    const scheduler = new EmbeddedHarnessScheduler({
      store,
      workerId: 'worker-a',
      maxActiveSlots: 1,
      maxQueued: 10,
      maxQueuedPerTenant: 10,
      leaseDurationMs: 60_000,
      hasMemoryHeadroom: () => true,
      handler: async () => {},
    });
    schedulers.push(scheduler);
    await scheduler.submit(item);
    // Every claim's journal write fails transiently; the repair keeps
    // succeeding, so the store itself never halts.
    //
    // 日本語
    // すべての claim のジャーナル書き込みが一時的に失敗する。修復は成功し続けるので、ストア自体は停止しない。
    fsFault.failAppends = 10;
    await scheduler.start();
    await waitUntil(() => claimSpy.mock.calls.length === 1);
    expect(scheduler.haltedError).toBeUndefined();

    // Re-submit the already-known activation between rechecks.
    // 再確認の合間に、既知のアクティベーションを再 submit する。
    for (let i = 0; i < 20 && scheduler.haltedError === undefined; i++) {
      await vi.advanceTimersByTimeAsync(500);
      if (scheduler.haltedError !== undefined) break;
      const duplicate = await scheduler.submit(item);
      expect(duplicate.created).toBe(false);
      await vi.advanceTimersByTimeAsync(500);
    }

    expect(scheduler.haltedError?.message).toContain(
      'consecutive transient store failures',
    );
    expect(store.get(item)?.status).toBe('queued');
  });

  // The other half of the same guard: a created enqueue does write the
  // journal, and that write succeeding proves the store healthy, so it
  // resets the streak. Nine failing claims, a new activation enqueued while
  // claims are held back, then nine more failing claims: 18 cumulative but
  // never 10 consecutive, so the worker keeps running (review round 3,
  // R3-5).
  //
  // 日本語
  // 同じガードのもう半分。新規作成の enqueue はジャーナルに書き込み、その書き込みの成功はストアが健全である
  // 証拠なので、連続失敗カウントをリセットする。失敗する claim が 9 回、claim を止めている間に新しい
  // アクティベーションを enqueue、さらに失敗する claim が 9 回。累計 18 回だが連続 10 回には決して達しないので、
  // ワーカーは動き続ける（レビュー第 3 ラウンド R3-5）。
  // 【補足】新規 enqueue の書き込み成功はストアが健全である証拠なので連続失敗カウントをリセットすることを検証する。
  // 9 回失敗 → 新規 submit → さらに 9 回失敗しても、連続 10 回に達しないので停止しない。
  // headroom を false にして claim を止めている間に submit することで、書き込みの順序を制御している。
  it('resets the failure streak on a created enqueue between failing claims', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const store = await FileManagedActivationStore.open(filePath);
    let headroom = true;
    const scheduler = new EmbeddedHarnessScheduler({
      store,
      workerId: 'worker-a',
      maxActiveSlots: 1,
      maxQueued: 10,
      maxQueuedPerTenant: 10,
      leaseDurationMs: 60_000,
      hasMemoryHeadroom: () => headroom,
      handler: async () => {},
    });
    schedulers.push(scheduler);
    await scheduler.submit(activation('a1'));
    fsFault.failAppends = 9;
    await scheduler.start();
    await advanceTimersUntil(
      () => fsFault.failAppends === 0 || scheduler.haltedError !== undefined,
      1_000,
    );
    headroom = false;
    expect(scheduler.haltedError).toBeUndefined();

    const created = await scheduler.submit(activation('a2'));
    expect(created.created).toBe(true);
    fsFault.failAppends = 9;
    headroom = true;
    await advanceTimersUntil(
      () => fsFault.failAppends === 0 || scheduler.haltedError !== undefined,
      1_000,
    );
    headroom = false;
    expect(scheduler.haltedError).toBeUndefined();
  });

  // The per-activation bound: renewals that keep failing across re-runs
  // spend the activation's transient-failure budget; once spent, the
  // scheduler records the terminal outcome itself instead of re-queuing the
  // activation forever. This handler returns only because the scheduler's
  // abort landed mid-handler, so the record is 'failed' — a
  // scheduler-induced abort must not certify the work succeeded.
  //
  // 日本語
  // アクティベーション単位の上限。再実行をまたいで失敗し続ける延長は、アクティベーションの一時失敗予算を消費する。
  // 使い切ると、スケジューラーはアクティベーションを永遠に再キューするのではなく、最終結果を自分で記録する。
  // このハンドラはスケジューラーの中断がハンドラ実行中に届いたからこそ戻るので、記録は 'failed' になる。
  // スケジューラーが引き起こした中断で、作業が成功したと保証してはいけない。
  // 【補足】延長が常に失敗し続けるケースで、再実行をまたいで一時失敗予算を使い切ると、スケジューラーが最終結果を
  // 記録して収束することを検証する。ハンドラはスケジューラーの中断でしか戻らないので、結果は 'failed'
  // （中断された作業を成功扱いしない）。
  it('converges to a terminal release when renewals keep failing across re-runs', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let now = 100;
    const store = await FileManagedActivationStore.open(filePath, {
      clock: () => now,
    });
    let runs = 0;
    const item = activation('a1');
    vi.spyOn(store, 'renew').mockRejectedValue(new Error('disk busy'));
    const scheduler = new EmbeddedHarnessScheduler({
      store,
      workerId: 'worker-a',
      maxActiveSlots: 1,
      maxQueued: 10,
      maxQueuedPerTenant: 10,
      leaseDurationMs: 90,
      hasMemoryHeadroom: () => true,
      handler: async (_activation, context) => {
        runs++;
        if (context.signal.aborted) return;
        await new Promise<void>((resolve) => {
          context.signal.addEventListener('abort', () => resolve(), {
            once: true,
          });
        });
      },
    });
    schedulers.push(scheduler);
    await scheduler.submit(item);
    await scheduler.start();
    await waitUntil(() => runs === 1);

    // Claimed at 100 with a 90ms lease (expires 190): the first renewal
    // failure is retried within the headroom, the second leaves no headroom
    // for another tick and the run is abandoned.
    //
    // 日本語
    // 100 に 90ms のリースで取得（190 に期限切れ）。最初の延長失敗は余裕の範囲で再試行され、
    // 2 回目の失敗ではもう 1 回延長する余裕が無いので実行は放棄される。
    now = 130;
    await vi.advanceTimersByTimeAsync(30);
    now = 160;
    await vi.advanceTimersByTimeAsync(30);
    await waitUntil(() => scheduler.activeSlotCount === 0);
    expect(store.get(item)?.status).toBe('assigned');

    // The lease expiry re-queues the activation; its renewals keep failing,
    // the budget (3) is spent, and the scheduler records the terminal
    // outcome instead of re-queuing it once more.
    //
    // 日本語
    // リース期限切れでアクティベーションが再キューされる。延長は失敗し続け、予算（3）を使い切るので、
    // スケジューラーはもう一度再キューする代わりに最終結果を記録する。
    now = 200;
    await vi.advanceTimersByTimeAsync(60);
    await waitUntil(() => runs === 2);
    now = 230;
    await vi.advanceTimersByTimeAsync(30);
    now = 260;
    await vi.advanceTimersByTimeAsync(30);
    await advanceTimersUntil(() => store.get(item)?.status === 'released', 30);
    expect(runs).toBe(2);
    expect(store.get(item)?.outcome).toBe('failed');
    expect(scheduler.haltedError).toBeUndefined();
  });

  // Failures absorbed by runs that end on a stale lease (an expired lease
  // reads as stale in this store) still count against the activation's
  // budget: dropping them would let an activation whose renewals keep failing
  // at the lease edge re-run forever.
  //
  // 日本語
  // 古いリース（このストアでは期限切れのリースは stale と読まれる）で終わった実行が吸収した失敗も、
  // アクティベーションの予算に数える。これを捨てると、リース期限ぎりぎりで延長が失敗し続ける
  // アクティベーションが永遠に再実行されてしまう。
  // 【補足】延長の再試行がリース期限後に届き、ストアから stale（古いリース）と返されて終わった実行でも、
  // 吸収した一時失敗をアクティベーションの予算に算入することを検証する。そうしないと期限ぎりぎりで失敗し続ける
  // アクティベーションが無限に再実行される。advanceTimersToNextTimerAsync で 1 ステップに 1 タイマーだけ進める。
  it('counts failures from stale-ended runs toward the activation budget', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let now = 100;
    const store = await FileManagedActivationStore.open(filePath, {
      clock: () => now,
    });
    let runs = 0;
    const item = activation('a1');
    // Every run's first renewal tick fails transiently; the retry reaches
    // the real store after the lease expired and answers stale.
    //
    // 日本語
    // 各実行の最初の延長は一時的に失敗する。再試行はリース期限切れ後に本物のストアへ届き、stale と返される。
    const originalRenew = store.renew.bind(store);
    let renewCalls = 0;
    vi.spyOn(store, 'renew').mockImplementation(async (...args) => {
      renewCalls++;
      if (renewCalls % 2 === 1) {
        throw new Error('disk busy');
      }
      return originalRenew(...args);
    });
    const scheduler = new EmbeddedHarnessScheduler({
      store,
      workerId: 'worker-a',
      maxActiveSlots: 1,
      maxQueued: 10,
      maxQueuedPerTenant: 10,
      leaseDurationMs: 90,
      hasMemoryHeadroom: () => true,
      handler: async (_activation, context) => {
        runs++;
        if (context.signal.aborted) return;
        await new Promise<void>((resolve) => {
          context.signal.addEventListener('abort', () => resolve(), {
            once: true,
          });
        });
      },
    });
    schedulers.push(scheduler);
    await scheduler.submit(item);
    await scheduler.start();
    await waitUntil(() => runs === 1);

    // Runs 1-2: the renewal tick fails, and its retry lands after the lease
    // expired — the store's stale answer must still merge the absorbed
    // failures into the activation's budget. One timer per step
    // (nextTimer), so the renewal cadence and the recovery wake never share
    // an advance.
    //
    // 日本語
    // 実行 1〜2: 延長が失敗し、その再試行はリース期限切れ後に届く。ストアが stale と答えても、吸収した失敗は
    // アクティベーションの予算に合算されなければならない。1 ステップにつき 1 タイマー（nextTimer）だけ進めるので、
    // 延長の周期と回復ウェイクが同じ前進で同時に処理されることはない。
    let renewals = 0;
    let claimedAt = 100;
    for (let run = 1; run <= 2; run++) {
      now = claimedAt + 30;
      await vi.advanceTimersToNextTimerAsync();
      renewals++;
      await waitUntil(() => renewCalls === renewals);
      now = claimedAt + 95;
      await vi.advanceTimersToNextTimerAsync();
      renewals++;
      await waitUntil(() => renewCalls === renewals);
      // The stale abandon re-queues the activation; its lease expired, so
      // the trailing pump re-claims it inline (real file IO).
      //
      // 日本語
      // stale による放棄でアクティベーションが再キューされる。リースは期限切れなので、
      // 直後の pump がその場で再 claim する（実ファイル I/O）。
      claimedAt = now;
      await waitUntil(() => runs === run + 1);
    }

    // Run 3: the budget (2) plus this run's absorbed failure is spent, so
    // once the handler settles after the abort the scheduler records the
    // terminal outcome instead of re-queuing again — 'failed', because the
    // handler returned only by honoring the scheduler's mid-handler abort —
    // written with a fresh claim because the remembered lease has expired.
    //
    // 日本語
    // 実行 3: 予算（2）にこの実行で吸収した失敗が加わって使い切られるので、中断後にハンドラが終わると、
    // スケジューラーは再キューせず最終結果を記録する。ハンドラはスケジューラーの実行中の中断に従って戻っただけなので
    // 結果は 'failed'。記憶していたリースは期限切れなので、新たな claim を取って書き込む。
    now = claimedAt + 30;
    await vi.advanceTimersToNextTimerAsync();
    renewals++;
    await waitUntil(() => renewCalls === renewals);
    now = claimedAt + 95;
    await vi.advanceTimersToNextTimerAsync();
    renewals++;
    await waitUntil(() => renewCalls === renewals);
    await advanceTimersUntil(() => store.get(item)?.status === 'released', 30);
    expect(store.get(item)?.outcome).toBe('failed');
    expect(runs).toBe(3);
    expect(scheduler.haltedError).toBeUndefined();
  });

  // getCurrentTime() is a validating accessor: a clock that starts returning
  // garbage must not escape the renewal/release error paths as an unhandled
  // rejection or a leaked active slot — the run cleans up and the worker
  // escalates to a loud halt. The abort reason pins the path: the renewal's
  // transient failure abandons the run first (storeNow() treats the
  // unreadable clock as no headroom), so the handler is aborted with the
  // renewal's error; a clock throw escaping renew() would halt the worker
  // directly and abort the run with the clock error instead.
  //
  // 日本語
  // getCurrentTime() は値を検証するアクセサーである。不正な値を返し始めた時計が、延長/release のエラー経路から
  // 未処理の拒否（unhandled rejection）や漏れたアクティブスロットとして逃げ出してはいけない。実行は後片付けされ、
  // ワーカーは目に見える停止へエスカレートする。中断理由が経路を確定させる: 延長の一時的失敗がまず実行を放棄させる
  // （storeNow() は読めない時計を「余裕なし」とみなす）ので、ハンドラは延長のエラーで中断される。もし時計の例外が
  // renew() から漏れていたら、ワーカーが直接停止し、実行は時計のエラーで中断されるはずである。
  // 【補足】注入した時計が不正な値（-1）を返し始めた場合に、未処理の拒否やスロットのリークを起こさず、
  // 実行を片付けたうえでワーカーを停止することを検証する。中断理由が延長のエラー（'disk busy'）であることで、
  // 「延長の一時失敗 → 残り時間を読めないので放棄 → 停止」という経路を通ったことを確定させている。
  it('halts loudly when the injected store clock starts failing', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let now = 100;
    let clockBroken = false;
    const store = await FileManagedActivationStore.open(filePath, {
      clock: () => (clockBroken ? -1 : now),
    });
    let runs = 0;
    let abortReason: unknown;
    const item = activation('a1');
    // The renewal's journal write fails transiently while the injected
    // clock still reads fine (advancing, so the renewal extends and
    // persists); the clock breaks before the scheduler reads it for the
    // headroom decision.
    //
    // 日本語
    // 延長のジャーナル書き込みは、注入した時計がまだ正常に読める間に一時的に失敗する（時計は進んでいるので、
    // 延長は期限を伸ばして永続化しようとする）。スケジューラーが余裕判定のために時計を読む前に、時計が壊れる。
    const originalRenew = store.renew.bind(store);
    vi.spyOn(store, 'renew').mockImplementation(async (...args) => {
      now += 30;
      fsFault.failAppends = 1;
      const pending = originalRenew(...args);
      pending.catch(() => {
        clockBroken = true;
      });
      return pending;
    });
    const scheduler = new EmbeddedHarnessScheduler({
      store,
      workerId: 'worker-a',
      maxActiveSlots: 1,
      maxQueued: 10,
      maxQueuedPerTenant: 10,
      leaseDurationMs: 90,
      hasMemoryHeadroom: () => true,
      handler: async (_activation, context) => {
        runs++;
        if (context.signal.aborted) return;
        await new Promise<void>((resolve) => {
          context.signal.addEventListener(
            'abort',
            () => {
              abortReason = context.signal.reason;
              resolve();
            },
            { once: true },
          );
        });
      },
    });
    schedulers.push(scheduler);
    await scheduler.submit(item);
    await scheduler.start();
    await waitUntil(() => runs === 1);

    await advanceTimersUntil(() => scheduler.haltedError !== undefined, 1_000);

    expect(scheduler.activeSlotCount).toBe(0);
    expect(scheduler.haltedError?.message).toContain('clock');
    expect(abortReason).toBeInstanceOf(Error);
    expect((abortReason as Error).message).toBe('disk busy');
  });

  // A disposal racing an in-flight transient claim failure must not arm the
  // recheck wake on the dead scheduler or record a bogus 'is disposed' halt.
  //
  // 日本語
  // 実行中の claim の一時的失敗と dispose が競合しても、破棄済みスケジューラーに再確認ウェイクを仕掛けたり、
  // 'is disposed' という偽の停止を記録したりしてはいけない。
  // 【補足】claim の実行中に dispose され、その後 claim が一時的に失敗しても、破棄済みスケジューラーに
  // 再確認ウェイクを仕掛けたり、'is disposed' による偽の停止を記録したりしないことを検証する。
  it('does not arm a wake when disposal races a transient claim failure', async () => {
    const store = await FileManagedActivationStore.open(filePath);
    const item = activation('a1');
    const claimEntered = deferred();
    const allowClaim = deferred();
    const originalClaim = store.claim.bind(store);
    vi.spyOn(store, 'claim').mockImplementation(async (...args) => {
      claimEntered.resolve();
      await allowClaim.promise;
      // The in-flight claim now fails transiently.
      // 実行中の claim がここで一時的に失敗する。
      fsFault.failAppends = 1;
      return originalClaim(...args);
    });
    const scheduler = new EmbeddedHarnessScheduler({
      store,
      workerId: 'worker-a',
      maxActiveSlots: 1,
      maxQueued: 10,
      maxQueuedPerTenant: 10,
      leaseDurationMs: 60_000,
      hasMemoryHeadroom: () => true,
      handler: async () => {},
    });
    schedulers.push(scheduler);
    await scheduler.submit(item);

    const starting = scheduler.start();
    await claimEntered.promise;
    scheduler.dispose();
    allowClaim.resolve();
    await expect(starting).resolves.toBeUndefined();

    // Past the recheck interval, nothing fired: no wake was armed.
    // 再確認間隔を過ぎても何も発火しない＝ウェイクは仕掛けられていない。
    await new Promise<void>((resolve) => setTimeout(resolve, 1_100));
    expect(scheduler.haltedError).toBeUndefined();
  });

  // A disposal racing in-flight releases whose writes then all fail
  // transiently must not leave a bogus store-failure halt on the dead
  // worker. With ten slots the halt bound is 100, so these ten failures
  // stay under it; the next test drives the streak to the bound itself.
  //
  // 日本語
  // 実行中の release と dispose が競合し、その後それらの書き込みがすべて一時的に失敗しても、破棄済みワーカーに
  // 偽のストア障害による停止を残してはいけない。スロット 10 なら停止の上限は 100 なので、この 10 回の失敗は
  // 上限未満に収まる。次のテストは連続失敗を上限そのものまで進める。
  // 【補足】10 件の release が実行中のまま dispose され、その後それらが一斉に一時的失敗しても、
  // 破棄済みワーカーに偽の停止エラーを残さないことを検証する（以後の submit は 'is disposed' で拒否）。
  it('does not halt when disposal races a streak of transient release failures', async () => {
    const store = await FileManagedActivationStore.open(filePath);
    const releasesEntered: string[] = [];
    const allowRelease = deferred();
    const originalRelease = store.release.bind(store);
    vi.spyOn(store, 'release').mockImplementation(async (lease, outcome) => {
      releasesEntered.push(lease.activationId);
      await allowRelease.promise;
      return originalRelease(lease, outcome);
    });
    const scheduler = new EmbeddedHarnessScheduler({
      store,
      workerId: 'worker-a',
      maxActiveSlots: 10,
      maxQueued: 10,
      maxQueuedPerTenant: 10,
      leaseDurationMs: 60_000,
      hasMemoryHeadroom: () => true,
      handler: async () => {},
    });
    schedulers.push(scheduler);
    const items = Array.from({ length: 10 }, (_, i) => activation(`a${i}`));
    for (const item of items) await scheduler.submit(item);
    await scheduler.start();
    // All ten runs are inside their release call when the worker is
    // disposed; every journal append then fails transiently.
    //
    // 日本語
    // ワーカーが dispose されるとき、10 件の実行はすべて release 呼び出しの中にある。
    // その後、すべてのジャーナル追記が一時的に失敗する。
    await waitUntil(() => releasesEntered.length === 10);
    fsFault.failAppends = 10;
    scheduler.dispose();
    allowRelease.resolve();
    await waitUntil(() => scheduler.activeSlotCount === 0);

    expect(scheduler.haltedError).toBeUndefined();
    await expect(scheduler.submit(activation('a10'))).rejects.toThrow(
      'is disposed',
    );
  });

  // The escalation guard in noteStoreOutcome only matters when the failure
  // that lands after the dispose is the one that reaches the halt bound, so
  // the streak is driven to one short of it first. Two slots put the bound
  // at 20: a1 runs with its handler held open (its lease is long enough that
  // no renewal resets the streak) while a2's claim fails 19 times, then
  // a1's release is held in flight across the dispose and fails as the 20th
  // (review round 3, R3-7).
  //
  // 日本語
  // noteStoreOutcome のエスカレーション防止ガードが意味を持つのは、dispose の後に届く失敗が停止の上限に
  // 到達させるものである場合だけなので、まず連続失敗を上限の 1 つ手前まで進める。スロット 2 つなら上限は 20。
  // a1 はハンドラを開いたまま実行し（リースが十分長いので延長でカウントがリセットされない）、その間に a2 の claim を
  // 19 回失敗させる。次に a1 の release を dispose をまたいで実行中のまま保持し、20 回目の失敗にする
  // （レビュー第 3 ラウンド R3-7）。
  // 【補足】連続失敗をちょうど上限（スロット 2 つで 20）に達させる失敗が dispose の後に来た場合でも、
  // noteStoreOutcome の破棄済みチェックによって停止しないことを検証する。a1 のハンドラを開いたまま a2 の claim を
  // 19 回失敗させ、dispose 後の a1 の release 失敗を 20 回目にする。
  it('does not halt when disposal races the failure that reaches the bound', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const store = await FileManagedActivationStore.open(filePath);
    const finishHandler = deferred();
    const allowRelease = deferred();
    let releaseEntered = false;
    const originalRelease = store.release.bind(store);
    vi.spyOn(store, 'release').mockImplementation(async (lease, outcome) => {
      releaseEntered = true;
      await allowRelease.promise;
      return originalRelease(lease, outcome);
    });
    const claimSpy = vi.spyOn(store, 'claim');
    let headroom = true;
    const scheduler = new EmbeddedHarnessScheduler({
      store,
      workerId: 'worker-a',
      maxActiveSlots: 2,
      maxQueued: 10,
      maxQueuedPerTenant: 10,
      leaseDurationMs: 3_600_000,
      hasMemoryHeadroom: () => headroom,
      handler: async () => {
        await finishHandler.promise;
      },
    });
    schedulers.push(scheduler);
    await scheduler.submit(activation('a1'));
    await scheduler.start();
    await waitUntil(() => scheduler.activeSlotCount === 1);
    // Queue a2 while claims are memory-blocked, so its enqueue write lands
    // before the fault is armed.
    //
    // 日本語
    // claim がメモリ待ちで止まっている間に a2 をキューに入れ、その enqueue 書き込みを障害の仕掛けより前に済ませる。
    headroom = false;
    await scheduler.submit(activation('a2'));
    await waitUntil(() => scheduler.isMemoryBlocked);
    fsFault.failAppends = 20;
    headroom = true;
    // Drive one claim at a time without advancing the lease renewal timer:
    // a renewal must not consume a fault intended for the claim streak.
    //
    // 日本語
    // リース延長タイマーを進めずに claim を 1 回ずつ駆動する。claim の連続失敗用の障害を延長が消費してはいけない。
    for (let attempt = 2; attempt <= 20; attempt++) {
      scheduler.notifyCapacityChanged();
      await waitUntil(() => claimSpy.mock.calls.length === attempt);
      await expect(claimSpy.mock.results.at(-1)!.value).rejects.toThrow(
        'disk busy',
      );
    }
    headroom = false;
    expect(claimSpy).toHaveBeenCalledTimes(20);
    expect(fsFault.failAppends).toBe(1);
    expect(scheduler.haltedError).toBeUndefined();

    finishHandler.resolve();
    await waitUntil(() => releaseEntered);
    scheduler.dispose();
    allowRelease.resolve();
    await waitUntil(() => scheduler.activeSlotCount === 0);

    // The 20th fault was spent by the release after the dispose: the streak
    // reached the bound, and the guard is what kept the halt from firing.
    //
    // 日本語
    // 20 回目の障害は dispose 後の release が消費した。連続失敗は上限に達しており、停止が起きなかったのはガードのおかげである。
    expect(fsFault.failAppends).toBe(0);
    expect(scheduler.haltedError).toBeUndefined();
  });

  // One shared journal blip lands on every in-flight run at once: the
  // streak is charged per concurrent attempt, so the halt bound must scale
  // with the worker's own concurrency — a burst the size of the slot count
  // is a blip, not an outage (review round 7, R7-1).
  //
  // 日本語
  // 共有ジャーナルの一瞬の不調は、実行中のすべての run に同時に当たる。連続失敗は同時実行の試行ごとに数えられるので、
  // 停止の上限はワーカー自身の並行数に比例しなければならない。スロット数ぶんの一斉失敗は一瞬の不調であって
  // 障害ではない（レビュー第 7 ラウンド R7-1）。
  // 【補足】共有ジャーナルの一瞬の不調で 10 件の同時 release が一斉に失敗しても、上限がスロット数に比例する
  // （10 × 10 = 100）ため停止せず、再試行で全件 'released' になることを検証する。
  it('does not halt when one store blip fails every concurrent release at once', async () => {
    const store = await FileManagedActivationStore.open(filePath);
    const releasesEntered: string[] = [];
    const allowRelease = deferred();
    const originalRelease = store.release.bind(store);
    vi.spyOn(store, 'release').mockImplementation(async (lease, outcome) => {
      releasesEntered.push(lease.activationId);
      await allowRelease.promise;
      return originalRelease(lease, outcome);
    });
    const scheduler = new EmbeddedHarnessScheduler({
      store,
      workerId: 'worker-a',
      maxActiveSlots: 10,
      maxQueued: 10,
      maxQueuedPerTenant: 10,
      leaseDurationMs: 60_000,
      hasMemoryHeadroom: () => true,
      handler: async () => {},
    });
    schedulers.push(scheduler);
    const items = Array.from({ length: 10 }, (_, i) => activation(`a${i}`));
    for (const item of items) await scheduler.submit(item);
    await scheduler.start();
    // All ten runs are inside their release call; the blip fails every
    // first attempt, charging the streak ten times at once.
    //
    // 日本語
    // 10 件の実行がすべて release 呼び出しの中にある。一瞬の不調がすべての初回試行を失敗させ、
    // 連続失敗カウントを一度に 10 進める。
    await waitUntil(() => releasesEntered.length === 10);
    fsFault.failAppends = 10;
    allowRelease.resolve();

    await waitUntil(() =>
      items.every((i) => store.get(i)?.status === 'released'),
    );
    expect(scheduler.haltedError).toBeUndefined();
  });

  // 【補足】claim の永続書き込み中に dispose された場合、claim 自体は記録される（'assigned'）が、ハンドラは
  // 起動せずスロットも消費しないことを検証する。
  it('does not launch a handler after disposal races with a durable claim', async () => {
    const store = await FileManagedActivationStore.open(filePath);
    const item = activation('a1');
    const claimEntered = deferred();
    const allowClaim = deferred();
    const originalClaim = store.claim.bind(store);
    vi.spyOn(store, 'claim').mockImplementation(async (...args) => {
      claimEntered.resolve();
      await allowClaim.promise;
      return originalClaim(...args);
    });
    const handler = vi.fn();
    const scheduler = new EmbeddedHarnessScheduler({
      store,
      workerId: 'worker-a',
      maxActiveSlots: 1,
      maxQueued: 10,
      maxQueuedPerTenant: 10,
      leaseDurationMs: 60_000,
      hasMemoryHeadroom: () => true,
      handler: async () => {
        handler();
      },
    });
    schedulers.push(scheduler);
    await scheduler.submit(item);

    const starting = scheduler.start();
    await claimEntered.promise;
    scheduler.dispose();
    allowClaim.resolve();
    await expect(starting).resolves.toBeUndefined();

    expect(handler).not.toHaveBeenCalled();
    expect(scheduler.activeSlotCount).toBe(0);
    expect(store.get(item)?.status).toBe('assigned');
  });

  // The wake helpers carry the same disposal guard everywhere: a disposal
  // racing the pump's memory-block arm must not arm the recheck either.
  //
  // 日本語
  // ウェイク関連のヘルパーはどこでも同じ破棄済みガードを持つ。pump がメモリ待ちのウェイクを仕掛ける処理と
  // dispose が競合しても、再確認ウェイクを仕掛けてはいけない。
  // 【補足】pump が claim 中に dispose され、その後メモリ不足を検知しても、メモリ再確認ウェイクを仕掛けない
  // ことを検証する。claim のモックは undefined（他者にリースを取られた）を返し、pump に次の候補を見させる。
  it('does not arm the memory recheck when disposal races the pump', async () => {
    const store = await FileManagedActivationStore.open(filePath);
    let hasMemory = true;
    const claimEntered = deferred();
    const allowClaim = deferred();
    vi.spyOn(store, 'claim').mockImplementation(async () => {
      claimEntered.resolve();
      await allowClaim.promise;
      // The lease was contested away while the claim was in flight.
      // claim の実行中にリースが他者に取られた。
      return undefined;
    });
    const scheduler = new EmbeddedHarnessScheduler({
      store,
      workerId: 'worker-a',
      maxActiveSlots: 1,
      maxQueued: 10,
      maxQueuedPerTenant: 10,
      leaseDurationMs: 60_000,
      hasMemoryHeadroom: () => hasMemory,
      handler: async () => {},
    });
    schedulers.push(scheduler);
    await scheduler.submit(activation('a1'));
    await scheduler.submit(activation('a2'));

    const starting = scheduler.start();
    await claimEntered.promise;
    scheduler.dispose();
    // The next pump pass finds no headroom and would arm the recheck wake.
    // 次の pump の処理はメモリ余裕が無いことを見つけ、再確認ウェイクを仕掛けようとする。
    hasMemory = false;
    allowClaim.resolve();
    await expect(starting).resolves.toBeUndefined();

    // Past the recheck interval, nothing fired: no wake was armed.
    // 再確認間隔を過ぎても何も発火しない＝ウェイクは仕掛けられていない。
    await new Promise<void>((resolve) => setTimeout(resolve, 1_100));
    expect(scheduler.haltedError).toBeUndefined();
  });

  // While the memory block holds, each blocked tick re-scans the store once
  // — a cancelled or otherwise drained queue must be noticed (main's
  // cancel-clears-the-block test pins that) — but the scan rate itself
  // decelerates on the blocked backoff (1s, 2s, 4s, … capped at 30s), so a
  // minutes-long episode costs a handful of scans instead of a fixed 1 Hz.
  //
  // 日本語
  // メモリブロック中、各ポーリングでストアを 1 回走査する（取り消しなどでキューが空になったことに気付く必要が
  // あるため。main 側の「取り消しでブロック解除」テストがそれを固定している）。ただし走査の頻度自体はバックオフ
  // （1 秒、2 秒、4 秒…上限 30 秒）で減速するので、数分のブロック期間でも固定 1 Hz ではなく数回の走査で済む。
  // 【補足】メモリ待ち中、各ポーリングでストアの走査（listRunnable）は 1 回だけ、しかも間隔は減速していく
  // ことを検証する。1 分間で走査は 7 回以下（1 Hz なら 60 回）。余裕が戻ると次の再確認で実行される。
  it('bounds the blocked poll to one decelerating store scan per tick', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const store = await FileManagedActivationStore.open(filePath);
    let hasMemory = false;
    const handled = vi.fn();
    const item = activation('a1');
    const listSpy = vi.spyOn(store, 'listRunnable');
    const scheduler = new EmbeddedHarnessScheduler({
      store,
      workerId: 'worker-a',
      maxActiveSlots: 1,
      maxQueued: 10,
      maxQueuedPerTenant: 10,
      leaseDurationMs: 60_000,
      hasMemoryHeadroom: () => hasMemory,
      handler: async () => {
        handled();
      },
    });
    schedulers.push(scheduler);
    await scheduler.submit(item);
    await scheduler.start();
    expect(scheduler.isMemoryBlocked).toBe(true);
    expect(listSpy).toHaveBeenCalledTimes(1);

    // One minute blocked costs six scans under the backoff (1+2+4+8+16+30s),
    // where the pre-backoff 1 Hz recheck would have cost sixty.
    //
    // 日本語
    // 1 分間のブロックで、バックオフ下では走査 6 回（1+2+4+8+16+30 秒）。バックオフ導入前の 1 Hz 再確認なら 60 回かかっていた。
    await vi.advanceTimersByTimeAsync(60_000);
    expect(listSpy.mock.calls.length).toBeLessThanOrEqual(7);
    expect(listSpy.mock.calls.length).toBeGreaterThan(1);

    // Once headroom returns, the next recheck re-scans and runs the work.
    // 余裕が戻れば、次の再確認で再走査して作業を実行する。
    hasMemory = true;
    await vi.advanceTimersByTimeAsync(1_000);
    await waitUntil(() => handled.mock.calls.length > 0);
    expect(listSpy.mock.calls.length).toBeGreaterThan(1);
    await waitUntil(() => store.get(item)?.status === 'released');
  });

  // The onActivationError hook is the only channel that carries the
  // handler's error object: an activation whose release retries exhaust the
  // transient budget is terminally recorded by the scheduler itself, and
  // that scheduler-side record must not suppress the report.
  //
  // 日本語
  // onActivationError フックは、ハンドラのエラーオブジェクトを運ぶ唯一の経路である。release の再試行で一時失敗予算を
  // 使い切ったアクティベーションはスケジューラー自身が最終記録するが、そのスケジューラー側の記録が通知を
  // 握りつぶしてはいけない。
  // 【補足】スケジューラー自身が最終結果を記録する経路でも、ハンドラのエラーを onActivationError で通知する
  // ことを検証する（このフックはハンドラのエラーオブジェクトを運ぶ唯一の経路なので、握りつぶしてはいけない）。
  it('reports the handler error when the terminal outcome is recorded', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const now = 100;
    const store = await FileManagedActivationStore.open(filePath, {
      clock: () => now,
    });
    const onActivationError = vi.fn();
    const gate = deferred();
    let runs = 0;
    const item = activation('a1');
    const scheduler = new EmbeddedHarnessScheduler({
      store,
      workerId: 'worker-a',
      maxActiveSlots: 1,
      maxQueued: 10,
      maxQueuedPerTenant: 10,
      leaseDurationMs: 90,
      hasMemoryHeadroom: () => true,
      handler: async () => {
        runs++;
        await gate.promise;
        throw new Error('handler failed');
      },
      onActivationError,
    });
    schedulers.push(scheduler);
    await scheduler.submit(item);
    await scheduler.start();
    await waitUntil(() => runs === 1);

    // The initial release and all three retries fail transiently; the fault
    // clears just before the scheduler's own terminal write.
    //
    // 日本語
    // 最初の release と 3 回の再試行がすべて一時的に失敗する。スケジューラー自身の最終書き込みの直前で
    // 障害が解消する。
    fsFault.failAppends = 4;
    gate.resolve();
    await advanceTimersUntil(() => store.get(item)?.status === 'released', 250);
    expect(runs).toBe(1);
    expect(store.get(item)?.outcome).toBe('failed');
    expect(onActivationError).toHaveBeenCalledWith(
      expect.objectContaining({ activationId: 'a1' }),
      expect.objectContaining({ message: 'handler failed' }),
    );
    expect(scheduler.haltedError).toBeUndefined();
  });

  // The terminal write follows the same cancellation policy as the retry
  // loop: a dispose() landing before the write commits must stop it — a
  // stopped worker recording a terminal outcome would make a retryable
  // failure permanent.
  //
  // 日本語
  // 最終書き込みは再試行ループと同じ取り消し方針に従う。書き込みの確定前に dispose() が来たら止めなければならない。
  // 停止したワーカーが最終結果を記録すると、再試行可能な失敗が恒久化してしまう。
  // 【補足】最終結果の書き込みが「確定前の 1 ターンの譲り（yield）」を待っている間に dispose されたら、
  // 書き込みを取りやめることを検証する（release は 4 回で止まり、状態は 'assigned' のまま）。
  it('cancels the terminal outcome write when disposal races its commit turn', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const now = 100;
    const store = await FileManagedActivationStore.open(filePath, {
      clock: () => now,
    });
    const gate = deferred();
    const item = activation('a1');
    const releaseSpy = vi.spyOn(store, 'release');
    const scheduler = new EmbeddedHarnessScheduler({
      store,
      workerId: 'worker-a',
      maxActiveSlots: 1,
      maxQueued: 10,
      maxQueuedPerTenant: 10,
      leaseDurationMs: 90,
      hasMemoryHeadroom: () => true,
      handler: async () => {
        await gate.promise;
      },
    });
    schedulers.push(scheduler);
    await scheduler.submit(item);
    await scheduler.start();

    // The initial release and all three retries fail transiently, spending
    // the budget; the scheduler's own terminal write then waits on its
    // yielded commit turn — the only armed timer while execute() awaits it.
    //
    // 日本語
    // 最初の release と 3 回の再試行がすべて一時的に失敗して予算を使い切る。その後スケジューラー自身の最終書き込みが
    // 確定のための譲りのターンを待つ。execute() がそれを await している間は、それが唯一仕掛けられたタイマーである。
    fsFault.failAppends = 4;
    gate.resolve();
    await waitUntil(() => releaseSpy.mock.calls.length === 1);
    await advanceTimersUntil(() => releaseSpy.mock.calls.length === 4, 250);
    await waitUntil(() => vi.getTimerCount() === 1);
    scheduler.dispose();
    await vi.advanceTimersByTimeAsync(1_000);

    expect(releaseSpy.mock.calls.length).toBe(4);
    expect(store.get(item)?.status).toBe('assigned');
    expect(scheduler.haltedError).toBeUndefined();
  });

  // The terminal write's failure handling follows the same liveness policy
  // as every other store continuation: on a disposed worker, a store-halting
  // rejection must not plant a bogus fatal error on the clean shutdown.
  //
  // 日本語
  // 最終書き込みの失敗処理は、他のすべてのストア後続処理と同じ生存性（liveness）方針に従う。破棄済みワーカーでは、
  // ストアを停止させる拒否が、正常な終了に偽の致命的エラーを植え付けてはいけない。
  // 【補足】dispose 後に最終結果の書き込みが修復不能な失敗をしても、ストアは停止するが（store.haltedError）、
  // スケジューラーには偽の致命的エラーを残さず、正常な終了として扱うことを検証する。
  it('does not halt a disposed worker when the terminal write fails', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const now = 100;
    const store = await FileManagedActivationStore.open(filePath, {
      clock: () => now,
    });
    const gate = deferred();
    const terminalWriteInFlight = deferred();
    let releaseCalls = 0;
    const originalRelease = store.release.bind(store);
    vi.spyOn(store, 'release').mockImplementation(async (...args) => {
      releaseCalls++;
      if (releaseCalls === 5) await terminalWriteInFlight.promise;
      return originalRelease(...args);
    });
    const item = activation('a1');
    const scheduler = new EmbeddedHarnessScheduler({
      store,
      workerId: 'worker-a',
      maxActiveSlots: 1,
      maxQueued: 10,
      maxQueuedPerTenant: 10,
      leaseDurationMs: 90,
      hasMemoryHeadroom: () => true,
      handler: async () => {
        await gate.promise;
      },
    });
    schedulers.push(scheduler);
    await scheduler.submit(item);
    await scheduler.start();

    // The initial release and the three retries fail transiently; the
    // terminal write is held in flight, the worker is disposed, and only
    // then does the write fail with consistency damage (its journal repair
    // fails too). Every failed append tears the tail, or no repair would
    // run at all.
    //
    // 日本語
    // 最初の release と 3 回の再試行が一時的に失敗する。最終書き込みを実行中のまま保持し、ワーカーを dispose し、
    // その後で初めて書き込みが整合性の破損（ジャーナルの修復も失敗）で失敗する。失敗する append はすべて末尾を
    // ちぎる（torn write）。そうしないと修復処理そのものが走らない。
    fsFault.failAppends = 5;
    fsFault.tornWrite = true;
    gate.resolve();
    await waitUntil(() => releaseCalls === 1);
    await advanceTimersUntil(() => releaseCalls === 4, 250);
    await waitUntil(() => vi.getTimerCount() === 1);
    await vi.advanceTimersByTimeAsync(1);
    await waitUntil(() => releaseCalls === 5);
    scheduler.dispose();
    fsFault.failTruncates = 1;
    terminalWriteInFlight.resolve();
    await waitUntil(() => scheduler.activeSlotCount === 0);

    expect(scheduler.haltedError).toBeUndefined();
    expect(store.haltedError?.message).toBe('disk busy');
    await expect(scheduler.submit(activation('a2'))).rejects.toThrow(
      "Harness Worker 'worker-a' is disposed.",
    );
  });

  // A run can end stale with zero absorbed transient failures — a slow store
  // call that resolves past the lease boundary — so the dropped run itself
  // must count against the budget, or the activation re-runs without bound.
  //
  // 日本語
  // 実行は、吸収した一時的失敗が 0 回のまま stale で終わることがある（ストア呼び出しが遅く、リース境界を
  // 過ぎてから解決した場合）。そのため捨てられた実行自体を予算に数えなければ、アクティベーションは際限なく再実行される。
  // 【補足】一時失敗を 1 回も吸収せず stale で終わる実行（ストア呼び出しが遅くリース期限を越えた）でも、
  // 実行 1 回を予算 1 単位として数えることで、再実行回数が有界（3 回）になることを検証する。結果は 'failed'。
  it('bounds re-runs of an activation whose runs all end on a stale lease', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let now = 100;
    const store = await FileManagedActivationStore.open(filePath, {
      clock: () => now,
    });
    let runs = 0;
    const item = activation('a1');
    // Every renewal tick resolves after the lease boundary, so the store
    // answers stale and the run ends having absorbed no transient failure.
    //
    // 日本語
    // すべての延長はリース境界の後に解決するので、ストアは stale と答え、実行は一時的失敗を 1 回も吸収せずに終わる。
    const originalRenew = store.renew.bind(store);
    vi.spyOn(store, 'renew').mockImplementation(async (...args) => {
      now = Math.max(now, args[0].expiresAt + 1);
      return originalRenew(...args);
    });
    const scheduler = new EmbeddedHarnessScheduler({
      store,
      workerId: 'worker-a',
      maxActiveSlots: 1,
      maxQueued: 10,
      maxQueuedPerTenant: 10,
      leaseDurationMs: 90,
      hasMemoryHeadroom: () => true,
      handler: async (_activation, context) => {
        runs++;
        if (context.signal.aborted) return;
        await new Promise<void>((resolve) => {
          context.signal.addEventListener('abort', () => resolve(), {
            once: true,
          });
        });
      },
    });
    schedulers.push(scheduler);
    await scheduler.submit(item);
    await scheduler.start();
    await waitUntil(() => runs === 1);

    await advanceTimersUntil(() => store.get(item)?.status === 'released', 100);

    // Each stale-ended run costs one budget unit; the third spends it and
    // the scheduler records the terminal outcome with a fresh claim —
    // 'failed': every run's handler returned only because the scheduler
    // aborted it, so the record must not claim the work succeeded.
    //
    // 日本語
    // stale で終わる実行 1 回ごとに予算を 1 単位消費する。3 回目で使い切り、スケジューラーは新たな claim を取って
    // 最終結果を記録する。結果は 'failed'。どの実行のハンドラもスケジューラーに中断されたから戻っただけなので、
    // 作業が成功したと記録してはいけない。
    expect(runs).toBe(3);
    expect(store.get(item)?.outcome).toBe('failed');
    expect(scheduler.haltedError).toBeUndefined();
  });

  // The other terminal shape: the budget is spent by release failures after
  // the handler genuinely settled. Nothing aborted the work, so the
  // terminal write records the handler's own outcome — and the Session FIFO
  // fence holds until the record commits.
  //
  // 日本語
  // 最終記録のもう 1 つの形。ハンドラが本当に完了した後、release の失敗で予算が尽きる場合。作業を中断したものは
  // 何も無いので、最終書き込みはハンドラ自身の結果を記録する。そしてセッション FIFO のフェンスは記録が確定するまで保たれる。
  // 【補足】ハンドラが本当に完了した後で release の失敗により予算が尽きた場合は、中断されていないので
  // ハンドラ自身の結果（'completed'）を記録することを検証する。また同一セッションの a2 は、a1 の最終結果が
  // 記録されるまで開始しない（セッション FIFO のフェンス）ことも確認する。
  it("records the handler's own outcome when the budget runs out after the handler settled", async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    let now = 100;
    const store = await FileManagedActivationStore.open(filePath, {
      clock: () => now,
    });
    let runs = 0;
    let inFlightDone = false;
    let a2Started = false;
    let a2StartedEarly = false;
    const a1 = activation('a1', { sessionId: 'session-a' });
    const a2 = activation('a2', { sessionId: 'session-a' });
    // Run 1's two renewal ticks fail transiently, so it abandons at the
    // tick that leaves no headroom for another (budget 2); later renewals
    // reach the real store.
    //
    // 日本語
    // 実行 1 の 2 回の延長が一時的に失敗するので、次の延長の余裕が無くなった時点で放棄する（予算は 2 消費）。
    // それ以降の延長は本物のストアに届く。
    const originalRenew = store.renew.bind(store);
    let renewCalls = 0;
    vi.spyOn(store, 'renew').mockImplementation(async (...args) => {
      renewCalls++;
      if (renewCalls <= 2) throw new Error('disk busy');
      return originalRenew(...args);
    });
    const scheduler = new EmbeddedHarnessScheduler({
      store,
      workerId: 'worker-a',
      maxActiveSlots: 2,
      maxQueued: 10,
      maxQueuedPerTenant: 10,
      leaseDurationMs: 90,
      hasMemoryHeadroom: () => true,
      handler: async (item, context) => {
        if (item.activationId === 'a2') {
          a2Started = true;
          a2StartedEarly = store.get(a1)?.status !== 'released';
          return;
        }
        runs++;
        if (runs === 1) {
          if (context.signal.aborted) return;
          await new Promise<void>((resolve) => {
            context.signal.addEventListener('abort', () => resolve(), {
              once: true,
            });
          });
          return;
        }
        // Run 2 finishes its real work before any store failure lands.
        // 実行 2 は、ストアの失敗が届く前に本来の作業を終える。
        inFlightDone = true;
      },
    });
    schedulers.push(scheduler);
    await scheduler.submit(a1);
    await scheduler.submit(a2);
    await scheduler.start();
    await waitUntil(() => runs === 1);

    now = 130;
    await vi.advanceTimersByTimeAsync(30);
    now = 160;
    await vi.advanceTimersByTimeAsync(30);
    await waitUntil(() => scheduler.activeSlotCount === 0);
    expect(store.get(a1)?.status).toBe('assigned');

    // Run 2's handler settles, then the release itself keeps failing
    // transiently: the initial attempt plus all three retries spend the
    // budget (2 + 4 >= 3) after the handler settled, and the scheduler's
    // own terminal write commits the handler's outcome.
    //
    // 日本語
    // 実行 2 のハンドラが完了し、その後 release 自体が一時的に失敗し続ける。初回と 3 回の再試行で、ハンドラ完了後に
    // 予算を使い切り（2 + 4 >= 3）、スケジューラー自身の最終書き込みがハンドラの結果を確定させる。
    const originalRelease = store.release.bind(store);
    let releaseCalls = 0;
    vi.spyOn(store, 'release').mockImplementation(async (...args) => {
      releaseCalls++;
      if (releaseCalls <= 4) throw new Error('disk busy');
      return originalRelease(...args);
    });
    now = 200;
    await advanceTimersUntil(() => runs === 2, 60);
    expect(inFlightDone).toBe(true);

    await advanceTimersUntil(() => store.get(a1)?.status === 'released', 250);
    expect(releaseCalls).toBe(5);
    expect(store.get(a1)?.outcome).toBe('completed');
    expect(runs).toBe(2);

    // The FIFO fence held: the same-Session a2 starts only after a1's
    // terminal outcome was recorded.
    //
    // 日本語
    // FIFO のフェンスは保たれた。同一セッションの a2 は、a1 の最終結果が記録された後にだけ開始する。
    await waitUntil(() => store.get(a2)?.status === 'released');
    expect(a2Started).toBe(true);
    expect(a2StartedEarly).toBe(false);
    expect(scheduler.haltedError).toBeUndefined();
  });
});
