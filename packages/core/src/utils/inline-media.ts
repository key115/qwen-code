/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 画像・PDF などのメディアファイルを、Base64 にしたときのサイズ上限を
// 超えない範囲で安全に読み込むヘルパー。LLM へのリクエストにインライン（inlineData として Base64 で
// 埋め込む）でメディアを添付する際、巨大ファイルでメモリやリクエストサイズを圧迫しないようにする。
// - 主な呼び出し元: packages/core/src/tools/read-file.ts、./fileUtils.ts、./pdf.ts。
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';

// 【補足】メディア読み込みの上限設定。maxInlineMediaBase64Bytes はインライン添付する Base64 文字列の上限、
// maxMediaResultBytes はツール結果としてのメディアの上限（バイト）。
export interface ReadFileMediaLimits {
  readonly maxInlineMediaBase64Bytes: number;
  readonly maxMediaResultBytes: number;
}

// 【補足】生のバイト数を Base64 エンコードしたときのバイト数を返す（3 バイトごとに 4 文字、端数は切り上げ）。
export function base64ByteLength(byteLength: number): number {
  return 4 * Math.ceil(byteLength / 3);
}

// 【補足】Base64 換算で maxBase64Bytes 以内に収まるならファイル内容を Buffer で返し、超えるなら undefined。
// 1) stat でサイズを先に確認、2) 読み込み中も上限を超えた時点で打ち切る（stat 後にファイルが伸びた場合の保険）。
// signal（AbortSignal）で途中キャンセルでき、各 await の前後で throwIfAborted() により中断を検知する。
// 通常ファイル以外（FIFO、ディレクトリなど）は例外を投げる。
export async function readFileWithinBase64Limit(
  filePath: string,
  maxBase64Bytes: number,
  signal?: AbortSignal,
): Promise<Buffer | undefined> {
  signal?.throwIfAborted();
  // Nonblocking open lets the handle check reject a replaced FIFO as well.
  // ノンブロッキングで open することで、FIFO に差し替えられたファイルもハンドル側のチェックで拒否できる。
  // 【補足】FIFO を通常の open で開くと書き込み側が現れるまでブロックしてしまうため、O_NONBLOCK を付けている。
  const handle = await open(
    filePath,
    constants.O_RDONLY | constants.O_NONBLOCK,
  );
  try {
    signal?.throwIfAborted();
    const stats = await handle.stat();
    if (!stats.isFile()) {
      throw new Error('Inline media must be a regular file.');
    }
    // 【補足】Base64 の上限から逆算した生バイト数の上限。
    const maxBytes = Math.floor(maxBase64Bytes / 4) * 3;
    if (stats.size > maxBytes) return undefined;
    const chunks: Buffer[] = [];
    let total = 0;
    // 【補足】64 KiB ずつ読む。上限 + 1 バイトまで読めるようにして、上限超過を検出できるようにしている。
    while (total <= maxBytes) {
      signal?.throwIfAborted();
      const chunk = Buffer.alloc(Math.min(64 * 1024, maxBytes + 1 - total));
      const { bytesRead } = await handle.read({ buffer: chunk });
      signal?.throwIfAborted();
      if (bytesRead === 0) return Buffer.concat(chunks, total);
      total += bytesRead;
      if (total > maxBytes) return undefined;
      chunks.push(chunk.subarray(0, bytesRead));
    }
    return undefined;
  } finally {
    await handle.close().catch(() => {});
  }
}
