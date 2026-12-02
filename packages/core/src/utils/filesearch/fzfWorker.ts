/**
 * @license
 * Copyright 2025 Qwen team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Worker entry that owns an AsyncFzf instance.
 *
 * `new AsyncFzf(allFiles, ...)` is misleadingly named — its constructor is
 * synchronous and dominates the main-thread cost on large workspaces (>20k
 * files), freezing the Ink render loop while the @-picker initializes. By
 * hosting the instance in a worker thread the construction work happens off
 * the main thread; only completed find() results cross the message channel.
 *
 * Protocol (one round per message; no streaming or backpressure):
 *
 *   main → worker:  { type: 'init', files, options }            (once)
 *   worker → main:  { type: 'ready' }                           (after init OK)
 *   worker → main:  { type: 'init-error', message }             (init threw)
 *   main → worker:  { type: 'find', reqId, pattern }
 *   worker → main:  { type: 'result', reqId, items }
 *   worker → main:  { type: 'find-error', reqId, message }
 *   main → worker:  { type: 'dispose' }                         (closes port)
 *
 * 日本語
 * AsyncFzf インスタンスを保持するワーカー（worker）のエントリポイント。
 *
 * `new AsyncFzf(allFiles, ...)` は名前が紛らわしいが、コンストラクタは同期処理であり、
 * 大規模ワークスペース（2 万ファイル超）ではメインスレッドのコストの大半を占め、
 * @-ピッカーの初期化中に Ink の描画ループを固まらせてしまう。インスタンスをワーカースレッドに
 * 置くことで構築処理がメインスレッド外で行われ、完了した find() の結果だけが
 * メッセージチャネルを通って戻ってくる。
 *
 * プロトコル（1 メッセージにつき 1 往復。ストリーミングやバックプレッシャーは無い）:
 *   main → worker:  { type: 'init', files, options }            （1 回だけ）
 *   worker → main:  { type: 'ready' }                           （init 成功後）
 *   worker → main:  { type: 'init-error', message }             （init で例外）
 *   main → worker:  { type: 'find', reqId, pattern }
 *   worker → main:  { type: 'result', reqId, items }
 *   worker → main:  { type: 'find-error', reqId, message }
 *   main → worker:  { type: 'dispose' }                         （ポートを閉じる）
 */

// 【補足】このファイルの役割: fzf（あいまい検索ライブラリ）をワーカースレッド上で動かすための
// エントリスクリプト。メインスレッド側の窓口は同ディレクトリの fzfWorkerHandle.ts の
// workerTransport で、`new Worker(<bundleDir>/fzfWorker.js)` として起動される。
// - esbuild.config.js でこのファイルが独立エントリ `fzfWorker` としてバンドルされ、
//   dist/fzfWorker.js として配置される（scripts/prepare-package.js も参照）。
// - find 要求には reqId が付き、応答の reqId でメインスレッド側の Promise と対応付ける。
// - 実際の find 要求には `limit`（任意）も含まれる（上記プロトコル表には未記載）。
// 【補足】Java でいう「別スレッドで動くサービス + メッセージキュー」に近い。Node.js の
// worker_threads はメモリを共有せず、postMessage は構造化クローン（structuredClone）でコピーされる。

import { parentPort } from 'node:worker_threads';
import { AsyncFzf, type FzfResultItem } from 'fzf';

// 【補足】以下はメインスレッドから届くメッセージの型。`type` フィールドを判別子とする
// 判別可能ユニオン（discriminated union）で、`msg.type === 'init'` の分岐内では
// TypeScript が自動的に InitMessage に型を絞り込む（Java の instanceof + キャストに相当）。
interface InitMessage {
  type: 'init';
  files: string[];
  options: { fuzzy: 'v1' | 'v2' | false };
}

interface FindMessage {
  type: 'find';
  reqId: number;
  pattern: string;
  limit?: number;
}

interface DisposeMessage {
  type: 'dispose';
}

type IncomingMessage = InitMessage | FindMessage | DisposeMessage;

// 【補足】parentPort はワーカーとして起動された場合のみ存在する。メインスレッドで誤って
// import された場合は即座に例外にして気付けるようにしている。
if (!parentPort) {
  throw new Error('fzfWorker.ts must be loaded as a worker_threads worker');
}

// 【補足】上の null チェックの後で const に入れ直すことで、以降のコールバック内でも
// 非 null 型として扱える（TypeScript の型の絞り込みはクロージャ内に引き継がれないため）。
const port = parentPort;

// 【補足】ワーカー内で保持する唯一の fzf インスタンス。init で生成し、dispose で破棄する。
let fzf: AsyncFzf<string[]> | null = null;

// 【補足】メインスレッドからのメッセージを処理するイベントハンドラ。type ごとに分岐する。
port.on('message', (msg: IncomingMessage) => {
  if (!msg || typeof msg !== 'object') return;

  // 【補足】init: 全ファイルパスで AsyncFzf を構築（重い同期処理）し、成否を通知する。
  if (msg.type === 'init') {
    try {
      fzf = new AsyncFzf<string[]>(msg.files, msg.options);
      port.postMessage({ type: 'ready' });
    } catch (err) {
      port.postMessage({
        type: 'init-error',
        message: err instanceof Error ? err.message : String(err),
      });
    }
    return;
  }

  // 【補足】find: 非同期にあいまい検索を実行し、reqId を付けて結果またはエラーを返す。
  // 応答の順序は保証されないため、メインスレッド側は reqId で要求と結果を対応付ける。
  if (msg.type === 'find') {
    if (!fzf) {
      port.postMessage({
        type: 'find-error',
        reqId: msg.reqId,
        message: 'fzf not initialized',
      });
      return;
    }
    fzf
      .find(msg.pattern)
      .then((items: Array<FzfResultItem<string>>) => {
        // Strip the heavy `positions` Set from each item before sending —
        // structuredClone serialises Sets but the @-picker only needs the
        // ranked `item` strings. Keeps IPC payloads small on big result sets.
        //
        // 日本語
        // 送信前に各要素から重い `positions`（一致位置の Set）を取り除く。
        // structuredClone は Set もシリアライズできるが、@-ピッカーが必要とするのは
        // 順位付けされた `item` 文字列だけである。大きな結果セットでも IPC ペイロードを小さく保てる。
        // 【補足】limit 未指定（undefined）なら `??` により全件を返す。
        const limit = msg.limit ?? items.length;
        const trimmed = items
          .slice(0, limit)
          .map((entry) => ({ item: entry.item }));
        port.postMessage({ type: 'result', reqId: msg.reqId, items: trimmed });
      })
      .catch((err: unknown) => {
        port.postMessage({
          type: 'find-error',
          reqId: msg.reqId,
          message: err instanceof Error ? err.message : String(err),
        });
      });
    return;
  }

  // 【補足】dispose: インスタンスを解放しポートを閉じる。ポートが閉じるとイベントループに
  // 残る処理が無くなり、ワーカーは自然終了できる（メイン側も terminate() で確実に止める）。
  if (msg.type === 'dispose') {
    fzf = null;
    port.close();
    return;
  }
});
