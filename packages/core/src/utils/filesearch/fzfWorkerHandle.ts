/**
 * @license
 * Copyright 2025 Qwen team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Main-thread proxy for an AsyncFzf instance hosted in a worker_threads worker.
 *
 * Same interface as `AsyncFzf<string[]>` for the subset RecursiveFileSearch
 * uses (`find()` only) so the call site in `fileSearch.ts` is a one-line
 * swap. The constructor cost — which is the actual main-thread freeze on
 * large workspaces — moves into the worker.
 *
 * Below ~5k files the constructor cost is dominated by worker spawn + IPC
 * overhead, so we keep an in-thread fallback that just instantiates AsyncFzf
 * directly. Tests pin the in-thread path explicitly via
 * `installInProcessFzfTransport()` so they don't pay worker spawn cost or
 * have to ship `dist/fzfWorker.js` to test fixtures.
 *
 * 日本語
 * worker_threads のワーカー内に置いた AsyncFzf インスタンスに対する、メインスレッド側のプロキシ。
 *
 * RecursiveFileSearch が使う部分（`find()` のみ）については `AsyncFzf<string[]>` と同じ
 * インターフェースにしてあり、`fileSearch.ts` の呼び出し箇所は 1 行の差し替えで済む。
 * 大規模ワークスペースで実際にメインスレッドを固まらせていたコンストラクタのコストは
 * ワーカー側へ移る。
 *
 * 約 5k ファイル未満では、コンストラクタのコストよりワーカー起動 + IPC のオーバーヘッドの方が
 * 大きいため、AsyncFzf を直接生成するだけのスレッド内フォールバックも残している。
 * テストは `installInProcessFzfTransport()` でスレッド内経路を明示的に固定し、
 * ワーカー起動コストを払ったりテスト用フィクスチャに `dist/fzfWorker.js` を用意したりしなくて済むようにしている。
 */

// 【補足】このファイルの役割: fzf（あいまい検索）インスタンスの生成先を
// 「同一スレッド（inProcessTransport）」か「ワーカースレッド（workerTransport）」かで切り替え、
// 呼び出し側には共通の FzfWorkerHandle（find/dispose）だけを見せるアダプター。
// - 主な呼び出し元: packages/core/src/utils/filesearch/fileSearch.ts の RecursiveFileSearch
//   （FzfWorkerHandle.create() でインスタンスを作り、search() から find() を呼ぶ）。
// - ワーカー本体: 同ディレクトリの fzfWorker.ts（メッセージプロトコルはそちらの冒頭コメント参照）。
// - Transport / TransportInstance は「生成方法」と「生成済みインスタンス」を表す内部インターフェースで、
//   Java の Strategy パターンに近い構成。

import fs from 'node:fs';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { AsyncFzf, type FzfResultItem } from 'fzf';
import { resolveBundleDir } from '../bundlePaths.js';

// 【補足】fzf のあいまい一致アルゴリズム指定。'v1'/'v2' はアルゴリズムの版、false はあいまい一致を無効化（完全一致検索）。
// 文字列リテラル型と boolean リテラルのユニオン型で、Java の enum に近い用途。
export type FzfFuzzyMode = 'v1' | 'v2' | false;

// 【補足】ワーカーへ渡す fzf オプション。structuredClone で送れるよう、関数を含まない単純な値に限定している。
export interface FzfWorkerOptions {
  fuzzy: FzfFuzzyMode;
}

/**
 * Tunable: file count at which we cut over from the in-thread fallback to
 * the worker. Below this AsyncFzf constructor finishes before worker spawn
 * + initial postMessage IPC would. The 5_000 floor was picked from the
 * fzf-bench numbers in the parent PR — at ~5k files AsyncFzf takes ~30 ms
 * on macOS Node 22, which is the same order as the worker_threads spawn
 * latency on Linux/macOS (Windows spawn is a bit slower, but still in the
 * same 30–80 ms band, and the breakeven file count there isn't very
 * different).
 *
 * 日本語
 * 調整可能な値: スレッド内フォールバックからワーカーへ切り替えるファイル数。
 * これ未満なら、ワーカー起動 + 最初の postMessage による IPC が終わるより先に
 * AsyncFzf のコンストラクタが完了する。5_000 という下限は親 PR の fzf-bench の計測値から選んだ。
 * 約 5k ファイルで AsyncFzf は macOS / Node 22 上で約 30 ms かかり、これは Linux/macOS での
 * worker_threads 起動レイテンシと同程度である（Windows の起動はやや遅いが同じ 30〜80 ms の帯域にあり、
 * 損益分岐となるファイル数も大きくは変わらない）。
 */
const DEFAULT_WORKER_THRESHOLD = 5_000;

// 【補足】テスト用のしきい値上書き。null のときは DEFAULT_WORKER_THRESHOLD を使う。
let workerThresholdOverride: number | null = null;

/** For tests: force the worker path even on tiny inputs. Returns a restorer. （テスト用: 小さな入力でもワーカー経路を強制する。元に戻す関数を返す。） */
export function __setWorkerThresholdForTests(n: number): () => void {
  const prev = workerThresholdOverride;
  workerThresholdOverride = n;
  return () => {
    workerThresholdOverride = prev;
  };
}

// 【補足】fzf インスタンスの「作り方」を表す。spawn() は同期的にインスタンスを返し、
// 初期化完了は返り値の ready() で待つ。
interface Transport {
  spawn(files: string[], options: FzfWorkerOptions): TransportInstance;
}

// 【補足】生成済み fzf インスタンスへの操作。
// - ready(): 初期化完了（失敗なら reject）を待つ Promise
// - find(): あいまい検索。limit 指定時は上位 limit 件だけ返す
// - dispose(): 解放（ワーカーなら終了させる）
interface TransportInstance {
  ready(): Promise<void>;
  find(pattern: string, limit?: number): Promise<Array<FzfResultItem<string>>>;
  dispose(): Promise<void>;
}

// 【補足】同一スレッド内で AsyncFzf を直接生成する実装（小規模入力・テスト・tsx 開発時に使用）。
const inProcessTransport: Transport = {
  spawn(files, options) {
    // AsyncFzf constructor is synchronous. We capture any throw eagerly so
    // ready() / find() observe it identically to the worker-error path.
    //
    // 日本語
    // AsyncFzf のコンストラクタは同期処理。ここで例外を先に捕捉しておき、
    // ready() / find() がワーカーのエラー経路と同じ形（Promise の reject）でそれを観測できるようにする。
    let constructError: Error | null = null;
    let fzf: AsyncFzf<string[]> | null = null;
    try {
      fzf = new AsyncFzf<string[]>(files, options);
    } catch (err) {
      constructError = err instanceof Error ? err : new Error(String(err));
    }

    return {
      async ready() {
        if (constructError) throw constructError;
      },
      async find(pattern, limit?) {
        if (constructError) throw constructError;
        if (!fzf) throw new Error('fzf not initialized');
        const results = await fzf.find(pattern);
        return limit != null ? results.slice(0, limit) : results;
      },
      async dispose() {
        fzf = null;
      },
    };
  },
};

/**
 * Locate `fzfWorker.js` on disk. Three layouts to handle:
 *   - Bundled CLI:   handle hoisted into `dist/chunks/<hash>.js`; worker at
 *                    `dist/fzfWorker.js`. `resolveBundleDir()` strips the
 *                    chunk segment for us.
 *   - tsc output:    consumed as a library; handle at
 *                    `<pkg>/dist/utils/filesearch/fzfWorkerHandle.js`,
 *                    worker sits next to it.
 *   - tsx / source:  running TS files directly (`npm run dev`). The
 *                    sibling `.js` doesn't exist on disk, so the worker
 *                    transport is unavailable and we fall back to the
 *                    in-process path. Devs hitting the @-picker on huge
 *                    workspaces will see the same brief freeze the bundled
 *                    build avoids — acceptable for a `dev` script.
 *
 * Cached after first lookup so we don't `existsSync` on every handle
 * creation.
 *
 * 日本語
 * ディスク上の `fzfWorker.js` を探す。扱うべき配置は 3 通り:
 *   - バンドル版 CLI: ハンドル側は `dist/chunks/<hash>.js` に巻き上げられ、ワーカーは
 *                    `dist/fzfWorker.js` にある。チャンクのディレクトリ部分は
 *                    `resolveBundleDir()` が取り除いてくれる。
 *   - tsc 出力:      ライブラリとして利用される場合。ハンドルは
 *                    `<pkg>/dist/utils/filesearch/fzfWorkerHandle.js` にあり、ワーカーはその隣にある。
 *   - tsx / ソース:  TS ファイルを直接実行している場合（`npm run dev`）。隣の `.js` が
 *                    ディスク上に存在しないため、ワーカー経路は使えずスレッド内経路にフォールバックする。
 *                    巨大ワークスペースで @-ピッカーを使う開発者は、バンドル版で回避している
 *                    短いフリーズを経験することになるが、`dev` スクリプトとしては許容範囲とする。
 *
 * 毎回のハンドル生成で `existsSync` しないよう、初回の探索結果をキャッシュする。
 *
 * 【補足】resolvedWorkerPath の 3 状態: undefined = 未探索、null = 探索したが存在しない、
 * string = 見つかったパス。null と undefined を区別して「無かった」こともキャッシュしている。
 */
let resolvedWorkerPath: string | null | undefined;
function getWorkerScriptPath(): string | null {
  if (resolvedWorkerPath !== undefined) return resolvedWorkerPath;
  const candidate = path.join(
    resolveBundleDir(import.meta.url),
    'fzfWorker.js',
  );
  resolvedWorkerPath = fs.existsSync(candidate) ? candidate : null;
  return resolvedWorkerPath;
}

/** For tests: clear the cached worker-path lookup. （テスト用: キャッシュしたワーカーパスの探索結果をクリアする。） */
export function __resetWorkerScriptResolutionForTests(): void {
  resolvedWorkerPath = undefined;
}

// 【補足】ワーカースレッド上に AsyncFzf を置く実装。fzfWorker.ts とメッセージで通信し、
// reqId ごとの pending マップで非同期の find 要求と応答を対応付ける。
const workerTransport: Transport = {
  spawn(files, options) {
    const workerPath = getWorkerScriptPath();
    if (!workerPath) {
      // Should never reach this — `FzfWorkerHandle.create()` checks
      // availability before picking the worker transport. Keep the throw
      // so a future caller bypassing that gate fails loudly instead of
      // hanging waiting for a non-existent worker to send `ready`.
      //
      // 日本語
      // ここには到達しないはず — `FzfWorkerHandle.create()` がワーカー経路を選ぶ前に
      // 利用可能かを確認している。将来その確認を経ずに呼ぶコードが現れたとき、
      // 存在しないワーカーからの `ready` を待ってハングするのではなく、
      // 大きな音を立てて失敗するよう throw を残しておく。
      throw new Error(
        'fzf worker transport requested but fzfWorker.js was not found',
      );
    }
    const worker = new Worker(workerPath);
    // Don't pin the Node main loop on this worker — the parent CLI process
    // should be free to exit even if the worker is mid-find. Ref'd workers
    // would otherwise block process.exit() until terminate() resolves.
    //
    // 日本語
    // このワーカーで Node のメインループを引き留めない — ワーカーが find の途中でも
    // 親の CLI プロセスは自由に終了できるべきである。ref されたワーカーだと
    // terminate() が完了するまで process.exit() を妨げてしまう。
    worker.unref();

    // 【補足】find 要求ごとの連番 ID と、応答待ちの Promise の resolve/reject を保持するマップ。
    let nextReqId = 1;
    const pending = new Map<
      number,
      {
        resolve: (items: Array<FzfResultItem<string>>) => void;
        reject: (err: Error) => void;
      }
    >();

    // 【補足】Promise の resolve/reject を外へ取り出す「deferred」パターン。
    // ワーカーから ready / init-error が届いたときにメッセージハンドラ側から確定させる。
    // readyState は状態機械（pending → ready / failed、任意の時点で disposed）。
    let readyResolve: () => void = () => {};
    let readyReject: (err: Error) => void = () => {};
    const readyPromise = new Promise<void>((res, rej) => {
      readyResolve = res;
      readyReject = rej;
    });
    let readyState: 'pending' | 'ready' | 'failed' | 'disposed' = 'pending';

    worker.on(
      'message',
      (
        msg:
          | { type: 'ready' }
          | { type: 'init-error'; message: string }
          | {
              type: 'result';
              reqId: number;
              items: Array<{ item: string }>;
            }
          | { type: 'find-error'; reqId: number; message: string },
      ) => {
        if (msg.type === 'ready') {
          readyState = 'ready';
          readyResolve();
          return;
        }
        if (msg.type === 'init-error') {
          readyState = 'failed';
          readyReject(new Error(`fzf worker init failed: ${msg.message}`));
          return;
        }
        if (msg.type === 'result') {
          const slot = pending.get(msg.reqId);
          if (slot) {
            pending.delete(msg.reqId);
            // Worker stripped `positions` to keep IPC small. Reconstruct the
            // FzfResultItem shape with an empty positions Set so callers that
            // type the return as Array<FzfResultItem<string>> stay happy —
            // RecursiveFileSearch.search only reads `entry.item`.
            //
            // 日本語
            // ワーカー側で IPC を小さくするため `positions` を取り除いている。戻り値を
            // Array<FzfResultItem<string>> と型付けしている呼び出し側が困らないよう、
            // 空の positions Set を付けて FzfResultItem の形に復元する —
            // RecursiveFileSearch.search が読むのは `entry.item` だけである。
            // 【補足】start/end/score も 0 のダミー値であり、実際のスコアは失われている
            // （順位は配列の並び順として保持される）。
            slot.resolve(
              msg.items.map(
                (entry) =>
                  ({
                    item: entry.item,
                    positions: new Set<number>(),
                    start: 0,
                    end: 0,
                    score: 0,
                  }) as FzfResultItem<string>,
              ),
            );
          }
          return;
        }
        if (msg.type === 'find-error') {
          const slot = pending.get(msg.reqId);
          if (slot) {
            pending.delete(msg.reqId);
            slot.reject(new Error(msg.message));
          }
          return;
        }
      },
    );

    // 【補足】ワーカーのクラッシュ・予期しない終了時に、初期化待ちと応答待ちの全 Promise を
    // reject してハングを防ぐ。disposed 状態は上書きしない（意図的な終了と区別するため）。
    const failAll = (err: Error) => {
      if (readyState === 'pending') {
        readyReject(err);
      }
      if (readyState !== 'disposed') {
        readyState = 'failed';
      }
      for (const slot of pending.values()) {
        slot.reject(err);
      }
      pending.clear();
    };

    worker.on('error', (err) => {
      failAll(err instanceof Error ? err : new Error(String(err)));
    });

    worker.on('exit', (code) => {
      if (readyState === 'disposed') return; // expected exit （想定どおりの終了）
      failAll(new Error(`fzf worker exited unexpectedly (code=${code})`));
    });

    // Kick off init. The first `find()` will await readyPromise.
    // 初期化を開始する。最初の `find()` は readyPromise を待つ。
    // 【補足】files 配列全体が structuredClone でワーカーへコピーされる。
    worker.postMessage({ type: 'init', files, options });

    return {
      ready() {
        return readyPromise;
      },
      async find(pattern, limit?) {
        if (readyState === 'disposed' || readyState === 'failed') {
          throw new Error(`fzf worker not available (${readyState})`);
        }
        await readyPromise;
        const reqId = nextReqId++;
        return new Promise<Array<FzfResultItem<string>>>((resolve, reject) => {
          // 【補足】await の間に dispose/失敗した可能性があるため、要求送信直前にも状態を再確認する。
          if (readyState === 'disposed' || readyState === 'failed') {
            reject(new Error(`fzf worker not available (${readyState})`));
            return;
          }
          pending.set(reqId, { resolve, reject });
          try {
            worker.postMessage({ type: 'find', reqId, pattern, limit });
          } catch (err) {
            pending.delete(reqId);
            reject(err instanceof Error ? err : new Error(String(err)));
          }
        });
      },
      async dispose() {
        readyState = 'disposed';
        try {
          worker.postMessage({ type: 'dispose' });
        } catch {
          // Worker may already be gone; terminate() below covers it.
          // ワーカーは既に終了しているかもしれない。その場合も下の terminate() で対処される。
        }
        await worker.terminate();
        for (const slot of pending.values()) {
          slot.reject(new Error('fzf worker disposed'));
        }
        pending.clear();
      },
    };
  },
};

let transportOverride: Transport | null = null;

/**
 * Test/sandbox helper: route all FzfWorkerHandle.create() calls through the
 * in-thread fallback regardless of file count. Returns a restorer function
 * the caller MUST run in afterAll/afterEach to avoid leaking the override
 * into other test files (the very pitfall the parent PR's test-setup.ts
 * tripped on — see wenshao 04-21 review on PR #3455).
 *
 * 日本語
 * テスト/サンドボックス用ヘルパー: ファイル数に関係なく、すべての FzfWorkerHandle.create() 呼び出しを
 * スレッド内フォールバック経由にする。戻り値の復元関数は、呼び出し側が afterAll/afterEach で
 * 必ず実行しなければならない。そうしないと上書きが他のテストファイルへ漏れてしまう
 * （まさに親 PR の test-setup.ts が陥った落とし穴 — PR #3455 の wenshao 氏 04-21 のレビュー参照）。
 */
export function installInProcessFzfTransport(): () => void {
  const prev = transportOverride;
  transportOverride = inProcessTransport;
  return () => {
    transportOverride = prev;
  };
}

// 【補足】呼び出し側に公開するハンドル。コンストラクタは private で、生成は非同期の
// static ファクトリ create() に限定している（初期化完了を await してから返すため。
// Java のコンストラクタは async にできないのと同様、TS でもファクトリで代替する）。
// `private readonly inst` はコンストラクタ引数プロパティ（parameter property）で、
// フィールド宣言と代入を兼ねる TS 固有の構文。
export class FzfWorkerHandle {
  private constructor(private readonly inst: TransportInstance) {}

  // 【補足】Transport の選択 → spawn → ready をタイムアウト付きで待つ、の順に処理する。
  // 選択優先度: (1) テスト用上書き (2) しきい値以上かつ fzfWorker.js が存在 → ワーカー (3) それ以外 → スレッド内。
  // タイムアウトは最低 10 秒、ファイル数 / 10 ミリ秒（10 万ファイルなら 10 秒）の大きい方。
  // 初期化失敗・タイムアウト時はインスタンスを dispose してから例外を再送出する（ワーカーのリーク防止）。
  static async create(
    files: string[],
    options: FzfWorkerOptions,
  ): Promise<FzfWorkerHandle> {
    const threshold = workerThresholdOverride ?? DEFAULT_WORKER_THRESHOLD;
    let transport: Transport;
    if (transportOverride) {
      transport = transportOverride;
    } else if (files.length >= threshold && getWorkerScriptPath() !== null) {
      transport = workerTransport;
    } else {
      transport = inProcessTransport;
    }
    const inst = transport.spawn(files, options);
    const timeoutMs = Math.max(10_000, files.length / 10);
    let timerId: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        inst.ready(),
        new Promise<never>((_, rej) => {
          timerId = setTimeout(
            () =>
              rej(
                new Error(
                  `fzf worker init timed out after ${timeoutMs}ms (${files.length} files)`,
                ),
              ),
            timeoutMs,
          );
        }),
      ]);
    } catch (err) {
      await inst.dispose();
      throw err;
    } finally {
      if (timerId !== undefined) clearTimeout(timerId);
    }
    return new FzfWorkerHandle(inst);
  }

  find(pattern: string, limit?: number): Promise<Array<FzfResultItem<string>>> {
    return this.inst.find(pattern, limit);
  }

  dispose(): Promise<void> {
    return this.inst.dispose();
  }
}
