/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type { Stats } from 'node:fs';
import type { FileHandle } from 'node:fs/promises';
import { createHash } from 'node:crypto';

// 【補足】このファイルの役割: ファイル読み込みの「読み込み元」を表す型と、開いたファイルハンドル
// （FileHandle、Java の FileChannel に近い）からバイト列を安全に読む／ハッシュを計算するヘルパーを提供する。
// パス指定ではなく開済みのファイルディスクリプタから読むことで、検査（stat）と読み込みの間に
// ファイルが差し替えられる TOCTOU（time-of-check to time-of-use）問題を避ける狙いがある【推測】。
// 主な利用箇所: packages/core/src/services/fileSystemService.ts、packages/core/src/tools/read-file.ts、
// packages/core/src/services/fileHistoryService.ts、packages/cli/src/serve/managed-csi-file-backend.ts。

// 【補足】開済みのファイルハンドルとその時点の stat 結果を組にした読み込み元。
// `kind` は判別子（discriminant）で、ユニオン型 FileReadSource の分岐に使う。
export type DescriptorFileReadSource = {
  kind: 'descriptor';
  fileHandle: FileHandle;
  stats: Stats;
};

// 【補足】判別可能なユニオン型（discriminated union）。`source.kind === 'path'` で分岐すると
// TypeScript が自動的に型を絞り込む（Java の sealed interface + パターンマッチに近い）。
export type FileReadSource =
  | { kind: 'path'; path: string }
  | DescriptorFileReadSource;

// 【補足】読み込み要求。mediaDelivery は画像・PDF などのメディアをどう渡すか
// （'inline': Base64 等でインライン埋め込み、'omni': マルチモーダルモデル向けの別経路）を表す【推測】。
// signal は中断シグナル（AbortSignal）で、ユーザーのキャンセル時に読み込みを止めるのに使う。
export interface FileReadRequest {
  path: string;
  mediaDelivery: 'inline' | 'omni';
  signal?: AbortSignal;
}

// 【補足】ファイルを「開く」段階で失敗したことを表す例外。元の例外は ES2022 の `cause` に保持する
// （Java の例外チェーン `new Exception(msg, cause)` と同じ考え方）。呼び出し側は instanceof で
// 「開けなかった」のか「読み込み途中で失敗した」のかを区別できる。
export class FileReadOpenError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = 'FileReadOpenError';
  }
}

// 【補足】ファイルハンドルの先頭から最大 length バイトを 64KiB ずつ読み、実際に読めた分だけの Buffer を返す。
// 1. length が非負の安全な整数でなければ RangeError。
// 2. 読み込みの前後で signal?.throwIfAborted() を呼び、キャンセルされていたら即座に例外を投げる。
// 3. bytesRead === 0（EOF：ファイルが stat 時より短くなった）なら途中で打ち切る。
// Buffer.allocUnsafe はゼロ初期化しない高速な確保だが、最後に subarray で読んだ範囲だけを返すので
// 未初期化領域が外に漏れることはない。
export async function readFileHandleBytes(
  fileHandle: FileHandle,
  length: number,
  signal?: AbortSignal,
): Promise<Buffer> {
  if (!Number.isSafeInteger(length) || length < 0) {
    throw new RangeError('File read extent must be a non-negative integer.');
  }
  signal?.throwIfAborted();
  const bytes = Buffer.allocUnsafe(length);
  let position = 0;
  while (position < length) {
    signal?.throwIfAborted();
    const { bytesRead } = await fileHandle.read(
      bytes,
      position,
      Math.min(64 * 1024, length - position),
      position,
    );
    signal?.throwIfAborted();
    if (bytesRead === 0) break;
    position += bytesRead;
  }
  return bytes.subarray(0, position);
}

// 【補足】開済みファイルの内容（stat 時点のサイズ分）の SHA-256 ハッシュを 16 進文字列で返す。
// 64KiB のバッファを使い回してストリーミング的にハッシュするので、大きなファイルでもメモリを抑えられる。
// 予定サイズに達する前に EOF になった場合は「ハッシュ中にファイルが変更された」としてエラーにする。
// 呼び出し元: packages/core/src/services/fileHistoryService.ts（ファイル履歴）、
// packages/cli/src/serve/managed-runtime-file-history.ts、packages/cli/src/serve/managed-csi-file-backend.ts。
export async function digestFileReadSource(
  source: DescriptorFileReadSource,
): Promise<string> {
  const length = source.stats.size;
  if (!Number.isSafeInteger(length) || length < 0) {
    throw new RangeError('File read extent must be a non-negative integer.');
  }
  const digest = createHash('sha256');
  const bytes = Buffer.allocUnsafe(64 * 1024);
  let position = 0;
  while (position < length) {
    const { bytesRead } = await source.fileHandle.read(
      bytes,
      0,
      Math.min(bytes.length, length - position),
      position,
    );
    if (bytesRead === 0) throw new Error('File changed while hashing.');
    digest.update(bytes.subarray(0, bytesRead));
    position += bytesRead;
  }
  return digest.digest('hex');
}
