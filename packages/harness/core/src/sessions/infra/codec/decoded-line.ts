/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import type { TranscriptEntry } from '../entry/transcript-entry.js';

// 【補足】このファイルの役割: トランスクリプト JSONL の 1 行をデコードした結果の型。
// transcript-entry-codec.ts の decodeTranscriptLine() が返し、infra/reader 配下の読み込み処理が kind で分岐する。
// kind の意味:
// - 'entry'         : 既知の type で形も正しい → entry として使える。
// - 'unknown'       : type が無い、または未知の type（新しいバージョンが書いた行など）→ 読み飛ばす。
// - 'invalid-shape' : 既知の type だが必須フィールドが欠けている/型が違う。
// - 'malformed'     : JSON として解析できない（書き込み途中のクラッシュで途切れた行など）。
// 【補足】判別共用体（discriminated union）: 共通の kind フィールドの値で型が決まるユニオン型。
// `if (x.kind === 'entry')` と書くとその中では x.entry が使えるとコンパイラーが理解する（Java の sealed interface + パターンマッチに近い）。
export type DecodedTranscriptLine =
  | { readonly kind: 'entry'; readonly entry: TranscriptEntry }
  | { readonly kind: 'unknown'; readonly value: unknown; readonly type?: string }
  | {
      readonly kind: 'invalid-shape';
      readonly value: unknown;
      readonly type: string;
    }
  | { readonly kind: 'malformed'; readonly error: SyntaxError };
