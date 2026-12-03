/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: workers.ts の ScriptWorkers（CodeMode スクリプトを実行する Worker スレッドの
// プール）の単体テスト。検証の中心は「容量（同時に存在できる Worker 数）の数え方」で、
// - 容量は Worker の 'exit' イベントで初めて返却され、terminate() の Promise の決着では返却されない
// - 上限に達したら取得要求を FIFO で待たせ、中断・タイムアウトした待ちは Worker を起動せず取り除く
// - prewarm（予備 Worker の事前起動）も容量に数え、失敗した予備を無限に作り直さない
// 実際のスレッドは起動せず、node:worker_threads をモックして EventEmitter ベースの偽 Worker に置き換え、
// テストから emit('exit') などでライフサイクルを手動で進める。呼び出し元は runtime.ts の ScriptRuntime。
import type { Worker } from 'node:worker_threads';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ScriptWorkers, WorkerWaitTimeoutError } from './workers.js';
import { SCRIPT_LIMITS } from './types.js';

// 【補足】モック工場とテスト本体で共有する状態。vi.mock() の工場関数はファイル先頭へ巻き上げられて
// import より先に実行されるため、そこから参照する変数は vi.hoisted() で同じく先に作っておく必要がある。
// workers: 生成された偽 Worker の一覧（生成数＝起動したスレッド数の検証に使う）。
// constructionError: 設定するとコンストラクタが例外を投げ、Worker 起動失敗を再現できる。
const state = vi.hoisted(() => ({
  workers: [] as Worker[],
  constructionError: undefined as Error | undefined,
}));

// 【補足】node:worker_threads の Worker を偽物に差し替える。EventEmitter を継承しているので
// テストから emit('exit' / 'message' / 'error') でき、ref / unref / terminate は vi.fn() で呼び出しを記録する。
vi.mock('node:worker_threads', async () => {
  const { EventEmitter } = await import('node:events');
  return {
    Worker: class extends EventEmitter {
      ref = vi.fn(() => this);
      unref = vi.fn(() => this);
      // Deliberately never settles: capacity must follow exit, not this promise.
      // わざと決着しない Promise を返す。容量の返却はこの Promise ではなく exit に従うべきだから。
      // 【補足】本物の terminate() と同様に ref() を呼ぶ（stop() がその後で unref し直すことの検証用）。
      terminate = vi.fn(() => {
        this.ref();
        return new Promise<number>(() => {});
      });

      constructor() {
        super();
        if (state.constructionError) throw state.constructionError;
        state.workers.push(this as unknown as Worker);
      }
    },
  };
});

// 【補足】Worker に渡す WASM モジュールのダミー（偽 Worker は中身を見ないので空オブジェクトで十分）。
// signal(): 中断されない新しい AbortSignal を作るヘルパー。
const wasm = {} as WebAssembly.Module;
const signal = () => new AbortController().signal;

// 【補足】待ちタイムアウト（SCRIPT_LIMITS.workerWaitMs）を実時間で待たずに進めるため、偽タイマーを使う。
beforeEach(() => {
  vi.useFakeTimers();
  state.workers = [];
  state.constructionError = undefined;
});
afterEach(() => vi.useRealTimers());

describe('CodeMode worker capacity', () => {
  // 【補足】上限 1 で、容量が exit でのみ返却され、待ちが FIFO で割り当てられることを検証する。
  // 1. first を取得。second / third は待ち行列に入る（admitted に割り当て順を記録）
  // 2. first を 2 回 stop → terminate は 1 回だけ（多重停止の無視）。terminate の後に unref される
  //    （terminate が ref し直すため、順序が逆だとプロセス終了を妨げる）
  // 3. terminate が解決しても、exit 前なので誰も割り当てられない
  // 4. first が exit → second に新しい Worker が割り当てられる
  // 5. next を stop（terminate は決着しないまま）→ third はまだ待つ。exit で初めて third が割り当て
  // exit 前に容量を返すと、終了処理中のスレッドと新しいスレッドが上限を超えて同時に存在してしまう。
  it('retains capacity after terminate resolves and admits FIFO only on exit', async () => {
    const workers = new ScriptWorkers('worker.js', { maxWorkers: 1 });
    const first = await workers.acquire(wasm, signal());
    const admitted: number[] = [];
    const second = workers.acquire(wasm, signal()).then((worker) => {
      admitted.push(2);
      return worker;
    });
    const third = workers.acquire(wasm, signal()).then((worker) => {
      admitted.push(3);
      return worker;
    });
    vi.mocked(first.terminate).mockResolvedValueOnce(0);
    workers.stop(first);
    workers.stop(first);
    await vi.advanceTimersByTimeAsync(0);
    expect(first.terminate).toHaveBeenCalledTimes(1);
    expect(first.unref).toHaveBeenCalledTimes(1);
    expect(vi.mocked(first.unref).mock.invocationCallOrder[0]).toBeGreaterThan(
      vi.mocked(first.terminate).mock.invocationCallOrder[0],
    );
    expect(state.workers).toHaveLength(1);
    expect(admitted).toEqual([]);

    first.emit('exit', 0);
    const next = await second;
    expect(admitted).toEqual([2]);
    expect(state.workers).toHaveLength(2);
    workers.stop(next);
    await vi.advanceTimersByTimeAsync(0);
    expect(admitted).toEqual([2]);
    // A pending terminate promise must not block admission once exit is observed.
    // terminate の Promise が未決着でも、exit を観測したら割り当てを妨げてはならない。
    next.emit('exit', 0);
    await third;
    expect(admitted).toEqual([2, 3]);
  });

  // 【補足】中断（abort）された待ちと、タイムアウトした待ちが待ち行列から取り除かれ、Worker を起動
  // しないことを検証する。
  // - 中断: abort の理由（'cancelled'）でそのまま reject される
  // - タイムアウト: workerWaitMs 経過で WorkerWaitTimeoutError
  // その後 first が exit すると、残っている next だけが割り当てられ、生成数は 2（first と next）のみ。
  // 最後に残タイマー 0 を確認し、待ちごとのタイマーが確実に片付いている（リークしない）ことを見る。
  it('removes cancelled and expired waiters without starting their workers', async () => {
    const workers = new ScriptWorkers('worker.js', { maxWorkers: 1 });
    const first = await workers.acquire(wasm, signal());
    const controller = new AbortController();
    const cancelled = workers.acquire(wasm, controller.signal).catch((error: unknown) => error);
    controller.abort('cancelled');
    expect(await cancelled).toBe('cancelled');

    const expired = workers.acquire(wasm, signal()).catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(SCRIPT_LIMITS.workerWaitMs);
    expect(await expired).toBeInstanceOf(WorkerWaitTimeoutError);
    const next = workers.acquire(wasm, signal());
    first.emit('exit', 0);
    await next;
    expect(state.workers).toHaveLength(2);
    expect(vi.getTimerCount()).toBe(0);
  });

  // 【補足】取得前に既に中断済みのシグナルなら、Worker の起動も予備の事前起動も一切せずに reject する。
  it('does not start or prewarm workers for an already cancelled acquisition', async () => {
    const workers = new ScriptWorkers('worker.js', { prewarm: true });
    const controller = new AbortController();
    controller.abort('cancelled');
    await expect(workers.acquire(wasm, controller.signal)).rejects.toBe(
      'cancelled',
    );
    expect(state.workers).toHaveLength(0);
  });

  // 【補足】Worker のコンストラクタが例外を投げた場合、その試行は容量を消費しないことを検証する。
  // 上限 1 でも、失敗後の次の取得はすぐに成功する（容量が「漏れて」永久に待たされることがない）。
  it('does not reserve capacity when the Worker constructor throws', async () => {
    const workers = new ScriptWorkers('worker.js', { maxWorkers: 1 });
    state.constructionError = new Error('cannot start worker');
    await expect(workers.acquire(wasm, signal())).rejects.toThrow(
      'cannot start worker',
    );
    state.constructionError = undefined;
    await workers.acquire(wasm, signal());
    expect(state.workers).toHaveLength(1);
  });

  // 【補足】terminate() が reject しても、その Worker は exit するまで容量に数えられ続けることを検証する。
  // stop() は terminate の失敗を握りつぶし（catch）、unref だけは行う。exit(1) で初めて次が割り当てられる。
  it('keeps a worker counted when termination rejects', async () => {
    const workers = new ScriptWorkers('worker.js', { maxWorkers: 1 });
    const first = await workers.acquire(wasm, signal());
    vi.mocked(first.terminate).mockRejectedValueOnce(
      new Error('termination failed'),
    );
    workers.stop(first);
    const next = workers.acquire(wasm, signal());
    await vi.advanceTimersByTimeAsync(0);
    expect(first.unref).toHaveBeenCalledOnce();
    expect(state.workers).toHaveLength(1);
    first.emit('exit', 1);
    await next;
    expect(state.workers).toHaveLength(2);
  });

  // 【補足】既定の上限（SCRIPT_LIMITS.workers）で、同時に大量の取得要求が来ても生成数が上限で止まり、
  // exit のたびに 1 つずつ次が起動することを検証する。acquire は Promise のコンストラクタ内で同期的に
  // admit() するため、await を挟まなくても生成数を即座に確認できる。
  it('bounds a concurrent burst with the default limit', async () => {
    const workers = new ScriptWorkers('worker.js');
    const pending = Array.from({ length: SCRIPT_LIMITS.workers + 3 }, () =>
      workers.acquire(wasm, signal()),
    );
    expect(state.workers).toHaveLength(SCRIPT_LIMITS.workers);
    for (let i = 0; i < 3; i++) {
      state.workers[i].emit('exit', 0);
      expect(state.workers).toHaveLength(SCRIPT_LIMITS.workers + i + 1);
    }
    await Promise.all(pending);
  });
});

// 【補足】prewarm（次のスクリプト用に VM 初期化済みの予備 Worker を 1 つ用意しておく機能）と
// 容量上限の相互作用を検証する。予備も live（生存中）として上限に数える点がポイント。
describe('CodeMode prewarming under capacity limits', () => {
  // 【補足】上限 2・prewarm 有効での一連の流れ:
  // 1. first 取得後、予備（workers[1]）が作られ unref される（待機中の予備がプロセス終了を妨げないように）
  // 2. 次の取得には予備がそのまま渡され、ref される（実行中はプロセスを生かす）。新規生成なし
  // 3. 上限 2 に達しているので third は待つ。first の exit で third に新しい Worker（workers[2]）が
  //    割り当てられる。これは予備ではないので unref されない
  //    → 予備の補充より待ちへの割り当てを優先している
  // 4. second の exit で空きができ、予備（workers[3]）が補充され unref される
  // 5. workers[2] が exit しても既に予備があるので、2 つ目の予備は作らない。次の取得は workers[3]
  it('counts the spare, hands it out once and serves waiters before replenishing it', async () => {
    const workers = new ScriptWorkers('worker.js', {
      maxWorkers: 2,
      prewarm: true,
    });
    const first = await workers.acquire(wasm, signal());
    const spare = state.workers[1];
    expect(state.workers).toHaveLength(2);
    expect(spare.unref).toHaveBeenCalledOnce();
    const second = await workers.acquire(wasm, signal());
    expect(second).toBe(spare);
    expect(second.ref).toHaveBeenCalledOnce();
    expect(state.workers).toHaveLength(2);
    const third = workers.acquire(wasm, signal());
    first.emit('exit', 0);
    expect(await third).toBe(state.workers[2]);
    expect(state.workers).toHaveLength(3);
    expect(state.workers[2].unref).not.toHaveBeenCalled();

    second.emit('exit', 0);
    expect(state.workers).toHaveLength(4);
    expect(state.workers[3].unref).toHaveBeenCalledOnce();
    state.workers[2].emit('exit', 0);
    // The existing spare is sufficient; no second idle worker is created.
    // 既存の予備で足りるので、2 つ目の待機 Worker は作らない。
    expect(state.workers).toHaveLength(4);
    expect(await workers.acquire(wasm, signal())).toBe(state.workers[3]);
  });

  // 【補足】予備の初期化失敗の扱いを検証する（上限 1）。
  // 1. first の exit 後に予備（workers[1]）が作られる
  // 2. 予備が start 前に 'message'（初期化失敗の通知）を送ると破棄（stop）される。unref は
  //    予備化時と stop 時で計 2 回
  // 3. 破棄された予備も exit するまでは容量に数えるので、next は待つ（生成数は 2 のまま）
  // 4. 続く 'error' でも terminate は重複しない。exit で next に新しい Worker（workers[2]）が割り当て
  // 5. active の exit 後に作られた予備（workers[3]）も失敗して exit するが、ここで自動的に作り直さない
  //    （生成数は 4 のまま）。失敗し続ける環境で予備の生成・失敗を無限に繰り返すループを防ぐ。
  //    再試行は次に取得要求が来たとき（on demand）に行う。
  it('keeps failed spares counted until exit and does not respawn them in a loop', async () => {
    const workers = new ScriptWorkers('worker.js', {
      maxWorkers: 1,
      prewarm: true,
    });
    const first = await workers.acquire(wasm, signal());
    first.emit('exit', 0);
    const spare = state.workers[1];
    spare.emit('message', { type: 'done', status: 'error' });
    expect(spare.terminate).toHaveBeenCalledOnce();
    expect(spare.unref).toHaveBeenCalledTimes(2);
    const next = workers.acquire(wasm, signal());
    expect(state.workers).toHaveLength(2);
    spare.emit('error', new Error('initialization failed'));
    expect(spare.terminate).toHaveBeenCalledOnce();
    spare.emit('exit', 1);
    const active = await next;
    expect(active).toBe(state.workers[2]);
    active.emit('exit', 0);
    state.workers[3].emit('error', new Error('initialization failed'));
    state.workers[3].emit('exit', 1);
    await vi.advanceTimersByTimeAsync(0);
    expect(state.workers).toHaveLength(4);
  });

  // 【補足】予備のコンストラクタが例外を投げても、予備は任意の最適化なのでエラーにせず無視し、
  // 次の取得要求で通常どおり Worker を生成できることを検証する。
  it('treats spare construction failure as optional and retries on demand', async () => {
    const workers = new ScriptWorkers('worker.js', {
      maxWorkers: 1,
      prewarm: true,
    });
    const first = await workers.acquire(wasm, signal());
    state.constructionError = new Error('cannot prewarm');
    first.emit('exit', 0);
    expect(state.workers).toHaveLength(1);
    state.constructionError = undefined;
    await workers.acquire(wasm, signal());
    expect(state.workers).toHaveLength(2);
  });
});
