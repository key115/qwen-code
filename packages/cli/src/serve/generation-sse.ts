/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 「生成（generation）」系の SSE（Server-Sent Events）ストリームで共有する
// 小さなヘルパー群。イベント 1 件を SSE のテキスト形式に整形する関数と、バックプレッシャー
// （書き込みバッファ満杯時の待機）と切断を考慮して 1 チャンクを書き込む関数を提供する。
// 呼び出し元: ./workspace-generation.ts（POST /workspace/generate）、./routes/session.ts、
// ./server/artifact-library-stream.ts。いずれも write を Promise チェーンで直列化し、
// GENERATION_HEARTBEAT_MS 間隔でハートビート（`: heartbeat` コメント行）を送る。

import type { Response } from 'express';

// 【補足】ハートビート間隔（15 秒）。プロキシやロードバランサーがアイドル接続を切断しないよう、
// 生成が長時間無出力でも定期的に SSE コメント行を流すために使われる。
export const GENERATION_HEARTBEAT_MS = 15_000;

// 【補足】SSE の 1 イベントを `event: <名前>\ndata: <JSON>\n\n` 形式の文字列にする。
// data には常にプロトコルバージョン `v: 1` を先頭に付ける（スプレッド構文 `...data` で残りを展開。
// data 側に v があれば後勝ちで上書きされる点に注意）。末尾の空行 `\n\n` がイベントの区切り。
export function formatGenerationSse(
  event: string,
  data: Record<string, unknown>,
): string {
  return `event: ${event}\ndata: ${JSON.stringify({ v: 1, ...data })}\n\n`;
}

// 【補足】SSE チャンクを 1 つ書き込み、「書き込み完了（または次を書いてよい状態）」で resolve する
// Promise を返す。接続が既に破棄済み・書き込み中に close/error が起きた場合は reject する。
// 呼び出し側はこの reject を受けて AbortController を abort し、上流の生成を止める。
// 手順:
//   1. 破棄済みなら即 reject（閉じたソケットへの書き込みを避ける）。
//   2. res.write() の戻り値 writable が false ならストリームの内部バッファが highWaterMark を超えた＝バックプレッシャー。
//   3. `compression` 系ミドルウェアが付ける flush() があれば呼び、圧縮器内部でバッファされた
//      SSE を即座にクライアントへ押し出す（防御的な処理。このデーモン自身の ./gzip-response.ts は
//      res.send だけを包み flush を付けないので、通常 flush は undefined）。
//   4. writable なら即 resolve、そうでなければ 'drain' を待って resolve（'close'/'error' なら reject）。
export function writeGenerationSseChunk(
  res: Response,
  chunk: string,
): Promise<void> {
  if (res.destroyed) {
    return Promise.reject(new Error('Generation SSE connection destroyed'));
  }
  const writable = res.write(chunk);
  // 【補足】Express の Response 型には flush が無いため、交差型（`&`）でオプショナルなメソッドを
  // 足してから取り出す。`flush?.call(res)` はオプショナルチェーンで、未定義なら何もしない。
  const flush = (res as Response & { flush?: () => void }).flush;
  flush?.call(res);
  if (writable) {
    return res.destroyed
      ? Promise.reject(new Error('Generation SSE connection destroyed'))
      : Promise.resolve();
  }
  // 【補足】バックプレッシャー時: drain/close/error のどれか最初に来たもので決着させ、
  // cleanup() で残りのリスナーを外す（リスナーリークを防ぐ）。登録直後にも destroyed を再確認し、
  // 登録前に close が既に発火済みで永遠に待つ事態を避ける。
  return new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      res.off('drain', onDrain);
      res.off('close', onClose);
      res.off('error', onError);
    };
    const onDrain = () => {
      cleanup();
      resolve();
    };
    const onClose = () => {
      cleanup();
      reject(new Error('Generation SSE connection closed'));
    };
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };
    res.once('drain', onDrain);
    res.once('close', onClose);
    res.once('error', onError);
    if (res.destroyed) onClose();
  });
}
