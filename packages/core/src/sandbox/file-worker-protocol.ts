/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import path from 'node:path';
import {
  isSandboxFileVersion,
  type SandboxFileVersion,
} from './file-version.js';

// 【補足】このファイルの役割: ファイルワーカー（サンドボックス内の書き込み専用プロセス）への要求の
// エンコード／デコードを定義する。ワイヤ形式は「JSON ヘッダー 1 行（改行で終わる）+ 生の本文バイト列」。
// ヘッダーには operation・destination（絶対パス）・expected（楽観的ロック用バージョン）・contentLength を入れる。
// 本文を JSON に埋め込まずバイナリのまま後ろに付けるのは、任意のバイト列（非 UTF-8 含む）を
// Base64 等の変換なしで効率よく送るため【推測】。
// エンコード側: file-worker-client.ts の writeSandboxFile()。デコード側: file-worker-runner.ts の runFileWorker()。

// 【補足】ヘッダー行の最大サイズ（16KiB）。不正・巨大な入力でワーカーがメモリを浪費しないための上限。
export const MAX_FILE_HEADER_BYTES = 16 * 1024;

export interface SandboxWriteRequest {
  operation: 'write';
  destination: string;
  content: Buffer;
  expected: SandboxFileVersion | null;
}

// 【補足】書き込み要求をワイヤ形式の Buffer（ヘッダー行 + 本文）に変換する。ヘッダーが上限を超えたら例外。
export function encodeSandboxWriteRequest(
  request: SandboxWriteRequest,
): Buffer {
  const header = Buffer.from(
    JSON.stringify({
      operation: request.operation,
      destination: request.destination,
      expected: request.expected,
      contentLength: request.content.length,
    }) + '\n',
  );
  if (header.length > MAX_FILE_HEADER_BYTES)
    throw new Error('File worker header exceeds 16 KiB.');
  return Buffer.concat([header, request.content]);
}

// 【補足】ストリーム（通常は process.stdin）から要求を読み切ってデコードする。
// `for await ... of` で非同期イテラブルのチャンクを順に受け取り、最初の改行（バイト値 10 = '\n'）位置でヘッダー終端を特定する。
// ヘッダー部分が上限を超えた時点で即エラー（本文はその後なので制限しない）。
// 読み終えたらヘッダーの各フィールドを検証し、本文長が contentLength と一致しなければ「途中で切れた」と判断して失敗させる。
export async function readSandboxWriteRequest(
  input: AsyncIterable<Uint8Array>,
): Promise<SandboxWriteRequest> {
  const chunks: Buffer[] = [];
  let headerBytes = 0;
  let headerEnd = -1;
  for await (const value of input) {
    const chunk = Buffer.from(value);
    if (headerEnd === -1) {
      const newline = chunk.indexOf(10);
      if (newline !== -1) headerEnd = headerBytes + newline;
      headerBytes += newline === -1 ? chunk.length : newline + 1;
      if (headerBytes > MAX_FILE_HEADER_BYTES)
        throw new Error('File worker header exceeds 16 KiB.');
    }
    chunks.push(chunk);
  }
  if (headerEnd === -1) throw new Error('Missing file worker header.');
  const wire = Buffer.concat(chunks);
  const header: unknown = JSON.parse(
    wire.subarray(0, headerEnd).toString('utf8'),
  );
  if (!header || typeof header !== 'object')
    throw new Error('Invalid write request.');
  const record = header as Record<string, unknown>;
  if (
    record['operation'] !== 'write' ||
    typeof record['destination'] !== 'string' ||
    !path.isAbsolute(record['destination']) ||
    !(
      record['expected'] === null || isSandboxFileVersion(record['expected'])
    ) ||
    typeof record['contentLength'] !== 'number' ||
    !Number.isSafeInteger(record['contentLength']) ||
    record['contentLength'] < 0
  )
    throw new Error('Invalid write request.');
  const content = wire.subarray(headerEnd + 1);
  if (content.length !== record['contentLength'])
    throw new Error('Truncated file worker body.');
  return {
    operation: 'write',
    destination: record['destination'],
    expected: record['expected'],
    content,
  };
}
