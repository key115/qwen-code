/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 文字列を JSON 文字列リテラルとしてシリアライズしたときの UTF-8 バイト数を、
// JSON.stringify を実際に呼ばずに見積もり、バイト予算内に収まるよう「先頭 + マーカー + 末尾」の形に切り詰める。
// 巨大なツール結果やモデル出力を、送信・保存サイズの上限内に収めるために使われる。
// 主な呼び出し元: packages/cli/src/acp-integration/session/acp-tool-result-text-projection.ts、
// packages/cli/src/services/mod-session.ts、packages/cli/src/services/mod-model.ts。
// 用語: payload = 両端の `"` を除いた中身、delimiter = 両端の `"`（2 バイト）。
// JavaScript の文字列は UTF-16 のコード単位（Java の char と同じ）の並びである点に注意。
import { Buffer } from 'node:buffer';

export const JSON_STRING_DELIMITER_BYTES = 2;
// 【補足】JSON 文字列リテラル両端のダブルクォート `"` 2 個分のバイト数。

// 【補足】index 位置の文字（サロゲートペアなら 2 コード単位ぶん）を JSON.stringify したときの UTF-8 バイト数を返す。
// - `"`(0x22) と `\`(0x5c) はエスケープされ `\"` `\\` で 2 バイト
// - 制御文字 0x00–0x1f: \b \t \n \f \r は 2 バイト、それ以外は `\u00XX` で 6 バイト
// - ASCII は 1、0x80–0x7ff は 2、その他 BMP は 3 バイト
// - 正しいサロゲートペア（上位 0xd800–0xdbff + 下位 0xdc00–0xdfff）は 4 バイト
// - 対になっていない（孤立した）サロゲートは JSON.stringify が `\udXXX` に変換するため 6 バイト
function jsonPayloadBytesAt(value: string, index: number): number {
  const code = value.charCodeAt(index);
  if (code === 0x22 || code === 0x5c) return 2;
  if (code <= 0x1f) {
    return code === 0x08 ||
      code === 0x09 ||
      code === 0x0a ||
      code === 0x0c ||
      code === 0x0d
      ? 2
      : 6;
  }
  if (code <= 0x7f) return 1;
  if (code <= 0x7ff) return 2;
  if (code >= 0xd800 && code <= 0xdbff) {
    const next = value.charCodeAt(index + 1);
    return next >= 0xdc00 && next <= 0xdfff ? 4 : 6;
  }
  if (code >= 0xdc00 && code <= 0xdfff) return 6;
  return 3;
}

// 【補足】index 位置の「1 文字」が占める UTF-16 コード単位数（正しいサロゲートペアなら 2、それ以外は 1）。
function jsonPayloadWidthAt(value: string, index: number): number {
  const code = value.charCodeAt(index);
  if (code < 0xd800 || code > 0xdbff) return 1;
  const next = value.charCodeAt(index + 1);
  return next >= 0xdc00 && next <= 0xdfff ? 2 : 1;
}

// 【補足】文字列全体の payload バイト数を数える。stopAfterBytes を超えた時点で打ち切って返すので、
// 「予算を超えるかどうか」だけ知りたい場合に巨大文字列を最後まで走査しなくて済む。
export function jsonStringPayloadByteLength(
  value: string,
  stopAfterBytes = Number.POSITIVE_INFINITY,
): number {
  let bytes = 0;
  for (let index = 0; index < value.length; ) {
    bytes += jsonPayloadBytesAt(value, index);
    if (bytes > stopAfterBytes) return bytes;
    index += jsonPayloadWidthAt(value, index);
  }
  return bytes;
}

// 【補足】両端の `"` を含めた JSON 文字列リテラル全体のバイト数。
export function jsonStringJsonByteLength(value: string): number {
  return JSON_STRING_DELIMITER_BYTES + jsonStringPayloadByteLength(value);
}

// 【補足】end の直前の「1 文字」のコード単位数。末尾側から走査する selectSuffix() でサロゲートペアを
// 分断しないために使う。
function jsonPayloadWidthBefore(value: string, end: number): number {
  const last = value.charCodeAt(end - 1);
  if (last >= 0xdc00 && last <= 0xdfff && end >= 2) {
    const previous = value.charCodeAt(end - 2);
    if (previous >= 0xd800 && previous <= 0xdbff) return 2;
  }
  return 1;
}

// 【補足】先頭から payload バイト数が budget を超えない範囲で取れる終了位置（コード単位の index）を返す。
function selectPrefix(value: string, budget: number): number {
  let end = 0;
  let bytes = 0;
  while (end < value.length) {
    const partBytes = jsonPayloadBytesAt(value, end);
    if (bytes + partBytes > budget) break;
    bytes += partBytes;
    end += jsonPayloadWidthAt(value, end);
  }
  return end;
}

// 【補足】末尾から payload バイト数が budget を超えない範囲で取れる開始位置（コード単位の index）を返す。
function selectSuffix(value: string, budget: number): number {
  let start = value.length;
  let bytes = 0;
  while (start > 0) {
    const partWidth = jsonPayloadWidthBefore(value, start);
    const partBytes = jsonPayloadBytesAt(value, start - partWidth);
    if (bytes + partBytes > budget) break;
    bytes += partBytes;
    start -= partWidth;
  }
  return start;
}

// 【補足】【推測】split('').join('') で新しい文字列を作り直している。V8 は slice() の結果を元文字列への参照
// （sliced string）として持つことがあるため、巨大な元文字列がメモリに残り続けないよう独立したコピーにしていると思われる。
function copyString(value: string): string {
  return value.split('').join('');
}

// 【補足】payload を payloadBudget バイト以内に切り詰める。
// 1. 元々予算内ならそのまま返す
// 2. マーカーすら入らない予算なら、先頭だけを予算いっぱいまで返す
// 3. それ以外は「マーカーを除いた予算」の 20% を先頭、残り 80% を末尾に割り当て、先頭 + marker + 末尾 にする
//    （ログやツール出力は末尾にエラーや結論が出ることが多いため末尾を厚めに残す【推測】）
// originalPayloadBytes は呼び出し側で計算済みの元のバイト数（再計算を避けるため受け取る）。
export function truncateJsonStringPayload(
  value: string,
  originalPayloadBytes: number,
  payloadBudget: number,
  marker: string,
): string {
  if (originalPayloadBytes <= payloadBudget) return value;
  const markerPayloadBytes = jsonStringPayloadByteLength(marker);
  if (payloadBudget < markerPayloadBytes) {
    return copyString(value.slice(0, selectPrefix(value, payloadBudget)));
  }
  const sourceBudget = payloadBudget - markerPayloadBytes;
  const headBudget = Math.floor(sourceBudget * 0.2);
  const tailBudget = sourceBudget - headBudget;
  const headEnd = selectPrefix(value, headBudget);
  const tailStart = selectSuffix(value, tailBudget);
  return (
    copyString(value.slice(0, headEnd)) +
    marker +
    copyString(value.slice(tailStart))
  );
}

// 【補足】JSON.stringify(value) 全体（両端の `"` 込み）が jsonByteBudget バイト以内になるよう value を切り詰める入口関数。
// 見積もりで切り詰めた後、念のため実際に JSON.stringify して検証し、それでも超える場合は
// マーカー（予算に収まる先頭部分）だけ、さらにそれも入らなければ空文字にフォールバックする。
export function projectJsonStringToByteBudget(
  value: string,
  jsonByteBudget: number,
  marker: string,
): string {
  const payloadBudget = Math.max(
    0,
    jsonByteBudget - JSON_STRING_DELIMITER_BYTES,
  );
  const payloadBytes = jsonStringPayloadByteLength(value, payloadBudget);
  if (payloadBytes <= payloadBudget) return value;

  const projected = truncateJsonStringPayload(
    value,
    payloadBytes,
    payloadBudget,
    marker,
  );
  if (Buffer.byteLength(JSON.stringify(projected), 'utf8') <= jsonByteBudget) {
    return projected;
  }

  const fallback = copyString(
    marker.slice(0, selectPrefix(marker, payloadBudget)),
  );
  return Buffer.byteLength(JSON.stringify(fallback), 'utf8') <= jsonByteBudget
    ? fallback
    : '';
}
