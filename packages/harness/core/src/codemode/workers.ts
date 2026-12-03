/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: CodeMode スクリプトを実行する Node.js の Worker スレッド
// （node:worker_threads）のプールを管理する。
// - Worker は「使い捨て」: 1 スクリプトで 1 つ使い、終わったら terminate する（スクリプト間で
//   状態が漏れないよう隔離するため）。容量（同時数）は Worker の exit で返却される。
// - 同時数の上限（既定 SCRIPT_LIMITS.workers = 4）に達したら、取得要求を FIFO で待たせる。
//   待ちは最大 SCRIPT_LIMITS.workerWaitMs（60 秒）で WorkerWaitTimeoutError になる。
// - prewarm 有効時は、次のスクリプト用に VM を作り終えた予備（spare）Worker を 1 つ用意しておく。
// - 主な呼び出し元: runtime.ts の ScriptRuntime（acquire / stop）。
// 【補足】Java でいえばスレッドプールに近いが、Worker はメモリを共有しない別スレッド
// （メッセージパッシングで通信）であり、さらに 1 回使い切りである点が異なる。
import { Worker } from 'node:worker_threads';
import { SCRIPT_LIMITS, type ScriptWorkerData } from './types.js';

// 【補足】prewarm: 予備 Worker を用意するか。maxSyncMs: テスト用の同期実行ガード時間の上書き。
export interface ScriptWorkerOptions {
  prewarm?: boolean;
  maxSyncMs?: number;
  /** Includes running, stopping and spare workers. Production shares one manager. （実行中・停止中・予備の Worker をすべて含む上限。本番では 1 つのマネージャーを共有する） */
  maxWorkers?: number;
}

// 【補足】予備 Worker と、予備として付けた監視リスナーを外す release()。
interface SpareWorker {
  worker: Worker;
  release(): void;
}

// 【補足】空き待ちの取得要求。admit() が Worker を割り当てると resolve される。
interface WorkerWaiter {
  wasm: WebAssembly.Module;
  resolve(worker: Worker): void;
  reject(error: unknown): void;
}

// 【補足】空き Worker 待ちのタイムアウト。runtime.ts はこれを status: 'timeout' として扱う。
export class WorkerWaitTimeoutError extends Error {
  constructor() {
    super(
      `No CodeMode worker became free within ${SCRIPT_LIMITS.workerWaitMs / 1000} seconds. Retry after the other scripts finish or their workers exit.`,
    );
    this.name = 'WorkerWaitTimeoutError';
  }
}

/** One-use workers: capacity is returned by exit, never by script completion. （使い捨て Worker の管理。容量は Worker の終了（exit）で返却され、スクリプト完了では返却されない） */
export class ScriptWorkers {
  // 【補足】live: 生存中の全 Worker（予備を含む）。stopping: terminate 済み（WeakSet なので
  // 参照が消えれば自動解放）。waiters: 取得待ちキュー（先頭から割り当てる）。spare: 予備 Worker。
  private readonly live = new Set<Worker>();
  private readonly stopping = new WeakSet<Worker>();
  private readonly waiters: WorkerWaiter[] = [];
  private readonly maxWorkers: number;
  private spare?: SpareWorker;

  constructor(
    private readonly workerUrl: string | URL,
    private readonly options: ScriptWorkerOptions = {},
  ) {
    this.maxWorkers = options.maxWorkers ?? SCRIPT_LIMITS.workers;
  }

  // 【補足】Worker を 1 つ取得する。待ち行列に並び、admit() で割り当てを試みる。
  // 中断シグナルかタイムアウトで reject される。cleanup はどちらの決着でもタイマー・リスナー・
  // キュー上の自分を片付ける。`waiter` は宣言前に abort/timer から参照されているが、
  // それらが実際に呼ばれるのは代入後なので問題ない（JS のクロージャは実行時に変数を参照する）。
  acquire(wasm: WebAssembly.Module, signal: AbortSignal): Promise<Worker> {
    if (signal.aborted) return Promise.reject(signal.reason);
    return new Promise((resolve, reject) => {
      const abort = () => waiter.reject(signal.reason);
      const timer = setTimeout(
        () => waiter.reject(new WorkerWaitTimeoutError()),
        SCRIPT_LIMITS.workerWaitMs,
      );
      const cleanup = () => {
        clearTimeout(timer);
        signal.removeEventListener('abort', abort);
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) this.waiters.splice(index, 1);
      };
      const waiter: WorkerWaiter = {
        wasm,
        resolve: (worker) => {
          cleanup();
          resolve(worker);
        },
        reject: (error) => {
          cleanup();
          reject(error);
        },
      };
      this.waiters.push(waiter);
      signal.addEventListener('abort', abort, { once: true });
      this.admit();
    });
  }

  // 【補足】Worker を停止する（多重停止は無視）。terminate() は非同期で、結果は待たない。
  stop(worker: Worker): void {
    if (this.stopping.has(worker)) return;
    this.stopping.add(worker);
    void worker.terminate().catch(() => {});
    // terminate() can ref the thread again. Unref afterwards, without releasing capacity.
    // terminate() はスレッドを再び ref（プロセス終了を妨げる状態）にしうる。後から unref するが、容量は返却しない。
    // 【補足】容量の返却は spawn() で登録した 'exit' ハンドラで行う。
    worker.unref();
  }

  // 【補足】新しい Worker を生成する。workerData でコンパイル済み WASM モジュールを渡す
  // （WebAssembly.Module は Worker 間で共有でき、再コンパイル不要）。execArgv: [] で親プロセスの
  // Node オプションを引き継がない。exit 時に live から外し、待ち行列を再評価する。
  private spawn(wasm: WebAssembly.Module): Worker {
    const data: ScriptWorkerData = {
      wasm,
      ...(this.options.maxSyncMs === undefined
        ? {}
        : { maxSyncMs: this.options.maxSyncMs }),
    };
    const worker = new Worker(this.workerUrl, {
      workerData: data,
      execArgv: [],
    });
    this.live.add(worker);
    worker.once('exit', () => {
      this.live.delete(worker);
      if (this.spare?.worker === worker) this.spare = undefined;
      this.admit();
    });
    return worker;
  }

  // 【補足】待ち行列の先頭から、予備があれば予備を、なければ上限内で新規生成して割り当てる。
  // 割り当てた Worker の exit 時（＝そのスクリプトが終わったとき）に次の予備を用意する。
  // ループ後にも 1 回 prepareSpare を呼び、割り当てで使った予備をすぐ補充する。
  private admit(): void {
    let wasm: WebAssembly.Module | undefined;
    while (
      this.waiters.length &&
      (this.spare || this.live.size < this.maxWorkers)
    ) {
      const waiter = this.waiters[0];
      try {
        // Claim the spare only once a worker exists, so a failed spawn cannot
        // discard the spare along with the attempt.
        // 予備を確保（取り外し）するのは Worker が手元に存在してから。そうすれば spawn が
        // 失敗しても、その試行と一緒に予備まで失うことがない。
        const spare = this.spare;
        const worker = spare?.worker ?? this.spawn(waiter.wasm);
        if (spare) {
          this.spare = undefined;
          spare.release();
        }
        worker.ref();
        // A failed idle VM is retried on demand, not in a respawn loop.
        // 待機中 VM の失敗は、再生成ループではなく必要になった時点で再試行する。
        worker.once('exit', () => this.prepareSpare(waiter.wasm));
        waiter.resolve(worker);
        wasm = waiter.wasm;
      } catch (error) {
        waiter.reject(error);
      }
    }
    if (wasm) this.prepareSpare(wasm);
  }

  // 【補足】予備 Worker を 1 つ用意する。prewarm 無効・既に予備あり・待ちがある・上限到達の
  // いずれかなら何もしない。予備は unref してプロセス終了を妨げないようにする。
  private prepareSpare(wasm: WebAssembly.Module): void {
    if (
      !this.options.prewarm ||
      this.spare ||
      this.waiters.length ||
      this.live.size >= this.maxWorkers
    )
      return;
    try {
      const worker = this.spawn(wasm);
      const discard = () => {
        if (this.spare?.worker === worker) this.spare = undefined;
        this.stop(worker);
      };
      this.spare = {
        worker,
        release: () => {
          worker.off('message', discard);
          worker.off('error', discard);
        },
      };
      // Before start, any message is an initialization failure.
      // start 前に届くメッセージはすべて初期化失敗を意味する（予備を破棄する）。
      worker.once('message', discard);
      worker.on('error', discard);
      worker.unref();
    } catch {
      // Prewarming is optional; a later acquisition can retry construction.
      // 事前ウォームアップは任意。後の取得時に生成を再試行できる。
    }
  }
}
