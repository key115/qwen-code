/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 同時実行数の上限（limit）付きの FIFO（先入れ先出し）タスクキュー。
// `qwen serve` の拡張機能（extension）のインストール/更新/削除といった操作を、
// 並行させすぎずに到着順で実行するために使う。
// - 主な呼び出し元: packages/cli/src/serve/routes/workspace-extensions-controller.ts
//   （preparationQueue = 準備は同時 N 件、commitQueue = 確定処理は 1 件ずつ直列）、
//   packages/cli/src/serve/routes/workspace-extensions.ts（runtimeReconciliationQueue）。
// - 中断シグナル（AbortSignal）により、待機中のタスクをキューから取り除いて reject できる。
// - Java でいえば Semaphore(limit) + 待ち行列付き ExecutorService を Promise で自作したもの。

// 【補足】キューの公開インターフェース。
// - run(): タスクの Promise が確定した時点で実行枠（スロット）を返す通常版。
// - runUntilReleased(): タスクに release 関数を渡し、タスクが release() を呼んだ時点で
//   （タスク完了前でも）枠を返せる版。タスク完了時にも必ず release される。
//   workspace-extensions-controller.ts では、拡張の再読み込み（refreshExtensionsForAllSessions）が
//   タイムアウトしたときや、確定（commit）が済んだ時点で、タスク完了を待たずに枠を解放する用途で使われている。
// - options.signal: 待機中に abort されたらキューから除去し、その理由で reject する。
// - options.onStart: 実際に実行枠を得て開始する直前に同期的に呼ばれるフック。
export interface FifoTaskQueue {
  run<T>(
    task: () => Promise<T>,
    options?: { signal?: AbortSignal; onStart?: () => void },
  ): Promise<T>;
  runUntilReleased<T>(
    task: (release: () => void) => Promise<T>,
    options?: { signal?: AbortSignal; onStart?: () => void },
  ): Promise<T>;
}

// 【補足】キュー内部で保持する 1 件分のタスク。resolve/reject は enqueue() が返す
// Promise を外から確定させるための関数（Java の CompletableFuture.complete に相当）。
// removeAbortListener は待機中だけ登録しておく abort リスナーの解除関数。
type QueuedTask = {
  task: (release: () => void) => Promise<unknown>;
  signal?: AbortSignal;
  onStart?: () => void;
  resolve: (value: unknown) => void;
  reject: (reason: unknown) => void;
  removeAbortListener?: () => void;
};

// 【補足】abort 時の reject 理由。signal.abort(reason) で理由が指定されていればそれを、
// なければ標準的な AbortError（DOMException）を使う。
function abortReason(signal: AbortSignal): unknown {
  return signal.reason ?? new DOMException('Aborted', 'AbortError');
}

export function createFifoTaskQueue(limit: number): FifoTaskQueue {
  if (!Number.isInteger(limit) || limit < 1) {
    throw new Error(
      `Task queue limit must be a positive integer, got ${limit}.`,
    );
  }

  // 【補足】active = 現在実行中（枠を占有中）のタスク数、queued = 待機中のタスク列。
  // JS はシングルスレッドなので、これらのカウンタ操作にロックは不要。
  let active = 0;
  const queued: QueuedTask[] = [];

  // 【補足】pump(): 空き枠がある限り、待機列の先頭からタスクを取り出して開始する。
  // 1. 取り出したタスクの abort リスナーを外す（以後は実行中扱いなのでキューから消す必要がない）
  // 2. 既に abort 済みなら実行せず reject して次へ
  // 3. active を増やし onStart() を呼ぶ（例外なら枠を戻して reject）
  // 4. release() を用意する。released フラグで二重解放を防ぎ、解放時に再度 pump() して
  //    次の待機タスクを起動する
  // 5. Promise.resolve().then(...) でタスク本体を次のマイクロタスクで実行し、結果を
  //    resolve/reject に流し、成功・失敗どちらでも finally で release() する
  //    （runUntilReleased でタスクが先に release() 済みなら finally の呼び出しは何もしない）
  const pump = (): void => {
    while (active < limit && queued.length > 0) {
      const item = queued.shift()!;
      const removeAbortListener = item.removeAbortListener;
      item.removeAbortListener = undefined;
      removeAbortListener?.();
      if (item.signal?.aborted) {
        item.reject(abortReason(item.signal));
        continue;
      }
      active += 1;
      try {
        item.onStart?.();
      } catch (error) {
        active -= 1;
        item.reject(error);
        continue;
      }
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        active -= 1;
        pump();
      };
      Promise.resolve()
        .then(() => item.task(release))
        .then(item.resolve, item.reject)
        .finally(release);
    }
  };

  // 【補足】enqueue(): タスクを待機列に積み、完了時に確定する Promise を返す。
  // - 呼び出し時点で signal が abort 済みなら即 reject（キューに積まない）
  // - signal があれば abort リスナーを登録し、待機中に abort されたら待機列から取り除いて reject
  //   （既に pump() で取り出されて実行中なら index < 0 なので何もしない＝実行中タスクは中断しない）
  // - `{ once: true }` はリスナーを一度だけ呼んで自動解除する addEventListener のオプション
  // - 末尾で pump() を呼び、空き枠があれば即座に開始させる
  const enqueue = <T>(
    task: (release: () => void) => Promise<T>,
    options: { signal?: AbortSignal; onStart?: () => void } = {},
  ): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      if (options.signal?.aborted) {
        reject(abortReason(options.signal));
        return;
      }
      const item: QueuedTask = {
        task,
        ...(options.signal ? { signal: options.signal } : {}),
        ...(options.onStart ? { onStart: options.onStart } : {}),
        resolve: resolve as (value: unknown) => void,
        reject,
      };
      if (options.signal) {
        const onAbort = () => {
          const index = queued.indexOf(item);
          if (index < 0) return;
          queued.splice(index, 1);
          item.removeAbortListener?.();
          reject(abortReason(options.signal!));
        };
        options.signal.addEventListener('abort', onAbort, { once: true });
        item.removeAbortListener = () =>
          options.signal?.removeEventListener('abort', onAbort);
      }
      queued.push(item);
      pump();
    });

  // 【補足】run() は release を使わない通常版。enqueue に「release を無視するラッパー」を
  // 渡すだけなので、枠はタスクの Promise 確定時（finally）に解放される。
  const run = <T>(
    task: () => Promise<T>,
    options?: { signal?: AbortSignal; onStart?: () => void },
  ): Promise<T> => enqueue(async () => await task(), options);

  return { run, runUntilReleased: enqueue };
}
