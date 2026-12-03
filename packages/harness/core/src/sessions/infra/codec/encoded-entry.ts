/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { TranscriptEntry } from '../entry/transcript-entry.js';

// 【補足】このファイルの役割: エンコード済みのトランスクリプトエントリー（元のエントリー + 書き込むバイト列）。
// transcript-entry-codec.ts の encodeTranscriptEntry() が生成し、infra/writer/append-channel.ts がファイルへ追記する。
// bytes は「JSON 1 行 + 改行（LF）」の UTF-8。Buffer は Node.js のバイト列型（Java の byte[] に相当）。
export interface EncodedTranscriptEntry {
  readonly entry: TranscriptEntry;
  readonly bytes: Buffer;
}
