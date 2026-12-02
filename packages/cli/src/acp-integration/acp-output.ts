/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ACP（Agent Client Protocol）モードで、クライアントへ
// JSON-RPC メッセージを送る出力先（通常は process.stdout）を Web Streams の
// WritableStream としてラップし、「安全に閉じる」ための close() を提供する。
// - 呼び出し元: packages/cli/src/acp-integration/acpAgent.ts で
//   createAcpOutput(process.stdout) を作り、output.stream を ndJsonStream() に渡す。
//   接続終了時の finally 節で、シグナル（SIGTERM/SIGINT）による shutdown 中でなければ
//   output.close() を await して未送信データを吐き出す。
// - ポイント: stdout への書き込みが滞留したまま終了すると応答が欠けるため、
//   close() で排出（drain）を待ちつつ、相手が読まない場合に備えてタイムアウトを設ける。

import { Writable } from 'node:stream';

// 【補足】close() で排出完了を待つ上限時間（ミリ秒）。超えると出力ストリームを強制破棄する。
// `2_000` の `_` は数値リテラルの桁区切り（Java の `2_000` と同じ）。
const OUTPUT_DRAIN_TIMEOUT_MS = 2_000;

// 【補足】Node.js の Writable（例: process.stdout）を受け取り、
// { stream, close } を返す。戻り値の型は明示されておらず TypeScript が推論する
// （呼び出し元では ReturnType<typeof createAcpOutput> で型を参照している）。
export function createAcpOutput(output: Writable) {
  // 【補足】Writable.toWeb() で Node.js ストリームを Web 標準の WritableStream に変換し、
  // getWriter() で書き込み用ライターを取得する（ライターはストリームを排他ロックする）。
  const writer = Writable.toWeb(output).getWriter();
  // 【補足】writer.closed は「ストリームが正常に閉じたら resolve、エラーなら reject」する
  // Promise。これを「排出完了（drained）」の合図として使う。
  const drained = writer.closed;
  // A write can fail before EOF. Keep its original error for close().
  // EOF（クローズ）前に書き込みが失敗することがある。その元のエラーは close() で返すために保持しておく。
  // 【補足】ここで空の catch を付けるのは、close() が呼ばれる前に reject された場合の
  // 「未処理の Promise 拒否（unhandled rejection）」でプロセスが落ちるのを防ぐため。
  // drained 自体は reject 状態のまま残るので、後で close() 内の Promise.race で元のエラーが伝わる。
  void drained.catch(() => {});
  // 【補足】closing: close() 開始後の新規書き込みを拒否するためのフラグ。
  // closePromise: close() を複数回呼ばれても同じ Promise を返す（冪等化）ためのキャッシュ。
  let closing = false;
  let closePromise: Promise<void> | undefined;

  return {
    // 【補足】ndJsonStream() に渡す書き込み口。各フレーム（改行区切り JSON のバイト列）を
    // 内部の writer にそのまま委譲する。writer.write() の Promise を返すことで
    // 背圧（backpressure）が上流に伝わる。
    stream: new WritableStream<Uint8Array>({
      write(frame) {
        if (closing) throw new Error('ACP output is closed');
        return writer.write(frame);
      },
    }),
    // 【補足】出力を閉じ、未送信データの排出完了（または失敗/タイムアウト）を待つ。
    // 手順:
    //   1. 既に close 中なら同じ Promise を返す。
    //   2. closing=true にして以降の書き込みを拒否し、writer.close() を開始する。
    //   3. drained（正常終了/元のエラー）とタイムアウトのどちらか早い方で決着させる。
    //   4. 最後にタイマーを解除し、ライターのロックを解放する。
    close(): Promise<void> {
      if (closePromise) return closePromise;
      closing = true;
      // closed preserves the original error if close() reports invalid state.
      // close() が不正状態（invalid state）エラーを報告しても、closed 側は元のエラーを保持している。
      // 【補足】そのため writer.close() 自体の失敗は無視し、結果判定は drained（writer.closed）に任せる。
      void writer.close().catch(() => {});
      let timer: NodeJS.Timeout | undefined;
      // 【補足】Promise.race: 先に決着した方の結果を採用する。タイムアウト側は reject のみ
      // （Promise<never>）で、時間切れ時には output.destroy(error) で下層ストリームも破棄し、
      // 相手が読まずに詰まった stdout でプロセス終了が永遠に待たされるのを防ぐ。
      closePromise = Promise.race([
        drained,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            const error = new Error(
              `ACP output did not drain within ${OUTPUT_DRAIN_TIMEOUT_MS}ms`,
            );
            reject(error);
            output.destroy(error);
          }, OUTPUT_DRAIN_TIMEOUT_MS);
        }),
      ]).finally(() => {
        if (timer) clearTimeout(timer);
        writer.releaseLock();
      });
      return closePromise;
    },
  };
}
