/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: プラグインの ZIP アーカイブを HTTP でダウンロードし、
// サイズと SHA-256 ハッシュを検証してから一時ファイルに書き出す。
// plugins/management/pluginArchiveFetch.ts から呼ばれる。マーケットプレイスに記載された
// ハッシュと一致しない（改ざん・破損した）ZIP は、ディスクに書く前に拒否される。
// 設計上のポイント: 全データをメモリ上で受け取りつつハッシュを計算し、検証に通った後で
// 初めてファイルに書く。検証前の中身がディスクに残らないようにするため。
import { createHash, randomUUID } from 'node:crypto';
import { rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BRAND_TEMP_PATH_SLUG } from '../config/brand.js';
import { unmanagedRequest } from '../utils/fetch.js';
import { Sha256HexSchema } from './schemas.js';

// 【補足】全体のタイムアウト（10 分）と、ボディ受信が途切れたとみなす無通信タイムアウト（30 秒）。
const ZIP_DOWNLOAD_TIMEOUT_MS = 10 * 60 * 1000;
const ZIP_DOWNLOAD_IDLE_TIMEOUT_MS = 30_000;

// 【補足】zipPath: 検証済み ZIP を書き出した一時ファイルのパス / bytes: 受信したバイト数。
export interface DownloadResult {
  zipPath: string;
  bytes: number;
}

/** Verify bytes before writing a ZIP. The caller owns the successful temp file. （ZIP を書き出す前にバイト列を検証する。成功時の一時ファイルの後始末は呼び出し側の責任） */
// 【補足】処理の流れ:
// 1. 引数チェック（sha256 は 64 桁の 16 進文字列か、maxBytes / expectedSize が正の有限値か）
// 2. unmanagedRequest（utils/fetch.ts。プロキシ設定とタイムアウト付きの fetch）で取得
// 3. Content-Length ヘッダーが上限超えなら本文を読まずに中止
// 4. ストリームを少しずつ読み、累計サイズを expectedSize / maxBytes と比較しつつハッシュを更新
//    （巨大なファイルや宣言より大きいデータを途中で打ち切り、メモリを食い潰されないようにする）
// 5. 最終サイズとハッシュが期待値と一致することを確認
// 6. 一時ファイルに mode 0o600（所有者のみ読み書き）・flag 'wx'（既存なら失敗＝別ファイルを上書きしない）で書く
// 途中で失敗した場合は catch で一時ファイルを削除してから例外を再送出する。
// signal（AbortSignal）は呼び出し側からのキャンセル用で、throwIfAborted() は中断済みなら例外を投げる。
export async function downloadVerifiedZip(options: {
  url: string;
  sha256: string;
  expectedSize?: number;
  maxBytes: number;
  signal?: AbortSignal;
}): Promise<DownloadResult> {
  options.signal?.throwIfAborted();
  const { url, expectedSize, maxBytes } = options;
  const sha256 = Sha256HexSchema.parse(options.sha256);
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) {
    throw new Error(`Invalid ZIP size limit ${maxBytes}`);
  }
  if (
    expectedSize !== undefined &&
    (!Number.isFinite(expectedSize) ||
      expectedSize <= 0 ||
      expectedSize > maxBytes)
  ) {
    throw new Error(`Invalid ZIP file_size ${expectedSize} (max ${maxBytes})`);
  }
  const zipPath = join(
    tmpdir(),
    `${BRAND_TEMP_PATH_SLUG}-plugin-${randomUUID()}.zip`,
  );
  try {
    const response = await unmanagedRequest(
      url,
      { signal: options.signal },
      {
        timeoutMs: ZIP_DOWNLOAD_TIMEOUT_MS,
        bodyIdleTimeoutMs: ZIP_DOWNLOAD_IDLE_TIMEOUT_MS,
      },
    );
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      throw new Error(
        `Plugin ZIP download failed: HTTP ${response.status} ${response.statusText}`,
      );
    }
    const body = response.body;
    if (!body) throw new Error('Plugin ZIP download: empty response body');
    const contentLengthHeader = response.headers.get('content-length');
    const declaredLength =
      contentLengthHeader === null ? NaN : Number(contentLengthHeader);
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      await body.cancel().catch(() => {});
      throw new Error(
        `Plugin ZIP is too large: ${declaredLength} bytes (max ${maxBytes})`,
      );
    }
    // 【補足】response.body は Web Streams API の ReadableStream。getReader() で
    // チャンク（Uint8Array）単位に読み出す。Java の InputStream を read() で回すイメージ。
    const reader = body.getReader();
    const chunks: Uint8Array[] = [];
    const hash = createHash('sha256');
    let bytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value) continue;
        bytes += value.byteLength;
        if (expectedSize !== undefined && bytes > expectedSize) {
          throw new Error(
            `Plugin ZIP download exceeds expected size ${expectedSize} (got >= ${bytes})`,
          );
        }
        if (bytes > maxBytes) {
          throw new Error(
            `Plugin ZIP is too large: exceeded ${maxBytes} bytes`,
          );
        }
        hash.update(value);
        chunks.push(value);
      }
    } catch (error) {
      // 【補足】途中で中断した場合は通信を打ち切る（cancel）。finally の releaseLock() で
      // リーダーのロックを解放する。
      await reader.cancel().catch(() => {});
      throw error;
    } finally {
      reader.releaseLock();
    }
    if (expectedSize !== undefined && bytes !== expectedSize) {
      throw new Error(
        `Plugin ZIP download size mismatch: expected ${expectedSize}, got ${bytes}`,
      );
    }
    const actual = hash.digest('hex');
    if (actual !== sha256) {
      throw new Error(
        `Plugin ZIP SHA256 mismatch: expected ${sha256}, got ${actual}`,
      );
    }
    options.signal?.throwIfAborted();
    await writeFile(zipPath, Buffer.concat(chunks, bytes), {
      mode: 0o600,
      flag: 'wx',
    });
    return { zipPath, bytes };
  } catch (error) {
    await rm(zipPath, { force: true }).catch(() => {});
    throw error;
  }
}
