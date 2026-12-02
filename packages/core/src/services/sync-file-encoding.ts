/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: バイト列（Buffer）とテキストの相互変換を「同期的に」行う
// ヘルパーを提供する。文字コード（encoding）・BOM（Byte Order Mark）の有無を判定して
// デコードし、書き戻し時は元のエンコーディング/BOM/改行コードを再現してエンコードする。
// - 非同期版は packages/core/src/utils/fileUtils.ts の decodeBufferWithEncodingInfoAsync() と
//   packages/core/src/services/fileSystemService.ts の encodeTextFileContentAsync()。
// - 同期版である本ファイルの関数は packages/core/src/index.ts から公開 API として再エクスポートされ、
//   fileSystemService.test.ts などで使われる。
// - iconv-lite（Shift_JIS や GBK などを扱うライブラリ）を同期 import する点が非同期版との違い。
import {
  iconvDecode,
  iconvEncode,
  iconvEncodingExists,
} from '../utils/iconvHelper.js';
import {
  bomEncodingToName,
  decodeBOMBuffer,
  detectBOM,
  isValidUtf8,
  type FileReadResult,
} from '../utils/fileUtils.js';
import {
  prepareTextFileContent,
  type ReadTextFileResponse,
} from './fileSystemService.js';
import { detectEncodingFromBuffer } from '../utils/systemEncoding.js';
import { isUtf8CompatibleEncoding } from '../utils/encoding.js';
import { createDebugLogger } from '../utils/debugLogger.js';

const debugLogger = createDebugLogger('SYNC_FILE_ENCODING');

// 【補足】ファイル全体のバイト列をテキストへデコードし、検出したエンコーディングと BOM 有無も返す。
// 判定の優先順位:
//   1. 空バッファ → 空文字列・utf-8 扱い
//   2. BOM がある → BOM が示すエンコーディング（UTF-8/UTF-16LE/BE など）でデコード（BOM は除去される）
//   3. 正しい UTF-8 列である → そのまま UTF-8
//   4. 統計的な文字コード推定（detectEncodingFromBuffer）で UTF-8 非互換の候補が得られ、
//      iconv-lite がそれを扱えるなら、そのエンコーディングでデコード
//   5. それ以外（推定失敗・デコード例外）→ UTF-8 として強制デコード（不正バイトは置換文字になる）
// 戻り値の encoding/bom は、後で encodeTextFileContent() に _meta として渡すと元の形式で書き戻せる。
export function decodeBufferWithEncodingInfo(full: Buffer): FileReadResult {
  if (full.length === 0) {
    return { content: '', encoding: 'utf-8', bom: false };
  }

  const bomInfo = detectBOM(full);
  if (bomInfo) {
    return {
      content: decodeBOMBuffer(full, bomInfo),
      encoding: bomEncodingToName(bomInfo.encoding),
      bom: true,
    };
  }

  if (isValidUtf8(full)) {
    return { content: full.toString('utf8'), encoding: 'utf-8', bom: false };
  }

  const detected = detectEncodingFromBuffer(full);
  if (detected && !isUtf8CompatibleEncoding(detected)) {
    try {
      if (iconvEncodingExists(detected)) {
        return {
          content: iconvDecode(full, detected),
          encoding: detected,
          bom: false,
        };
      }
    } catch (error) {
      debugLogger.warn(
        `Failed to decode buffer as ${detected}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  return { content: full.toString('utf8'), encoding: 'utf-8', bom: false };
}

// 【補足】書き込み用にテキストを最終的なバイト列（Buffer）へ変換する。
// meta（ReadTextFileResponse の _meta: encoding / bom / lineEnding）を見て、
// 改行コードの CRLF 化・BOM の付与・非 UTF-8 エンコーディングへの変換を prepareTextFileContent()
// に任せる。iconv-lite の関数を渡しているので、非 UTF-8 でも undefined は通常返らない
// （返った場合は想定外としてエラーを投げる）。
// prepared.data が文字列の場合は prepared.encoding（未指定なら utf-8）で Buffer 化する。
export function encodeTextFileContent(
  filePath: string,
  content: string,
  meta?: ReadTextFileResponse['_meta'] | null,
): Buffer {
  const prepared = prepareTextFileContent(filePath, content, meta, {
    decode: iconvDecode,
    encode: iconvEncode,
    encodingExists: iconvEncodingExists,
  });
  if (!prepared) {
    throw new Error('iconv-lite did not prepare non-UTF-8 text content');
  }
  if (Buffer.isBuffer(prepared.data)) return prepared.data;
  return Buffer.from(prepared.data, prepared.encoding ?? 'utf-8');
}
