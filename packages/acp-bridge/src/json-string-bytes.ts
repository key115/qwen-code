/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 文字列を `JSON.stringify` したときの UTF-8 バイト数を、実際に
// 文字列化せずに見積もる関数を 1 つだけ提供する。
// - 呼び出し元: spawnChannel.ts の estimatePreparedResponseBytes()。NDJSON 送信キューの
//   バイト予算（PreparedResponseBudget など）に対し、送信待ちの応答が上限を超えないかを、
//   巨大な JSON 文字列を実際に作らずに判定するために使う。
// - 戻り値: 見積もりバイト数（前後の `"` 2 バイトを含む）。`limitBytes` を超えた時点で打ち切り
//   `limitBytes + 1` を返す（「上限超過」の印。正確な値は不要なので計算を早期終了する）。
// 計算規則（JSON.stringify のエスケープ規則に一致させている）:
// - `"` と `\` → 2 バイト（`\"`, `\\`）。
// - 制御文字 0x00〜0x1F → \b \t \n \f \r は 2 バイト、それ以外は `\u00XX` の 6 バイト。
// - 正しいサロゲートペア（絵文字など）→ UTF-8 で 4 バイト。対になっていない（lone）サロゲート
//   → `\uXXXX` の 6 バイト（JSON.stringify は不正なサロゲートをエスケープ出力するため）。
// - それ以外 → UTF-8 のバイト数（1〜3 バイト）。
// 高速経路: 正規表現でエスケープ対象の文字が無いと分かれば、Buffer.byteLength + 2 をそのまま返す。
export function estimateJsonStringBytes(
  value: string,
  limitBytes: number,
): number {
  const unescapedBytes = Buffer.byteLength(value, 'utf8') + 2;
  if (unescapedBytes > limitBytes) return limitBytes + 1;
  if (!/["\\]|[^ -\ud7ff\ue000-\uffff]/u.test(value)) {
    return unescapedBytes;
  }
  let bytes = 2;
  for (let index = 0; index < value.length; index++) {
    const code = value.charCodeAt(index);
    if (code === 0x22 || code === 0x5c) {
      bytes += 2;
    } else if (code <= 0x1f) {
      bytes +=
        code === 0x08 ||
        code === 0x09 ||
        code === 0x0a ||
        code === 0x0c ||
        code === 0x0d
          ? 2
          : 6;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        bytes += 4;
        index++;
      } else {
        bytes += 6;
      }
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      bytes += 6;
    } else if (code <= 0x7f) {
      bytes++;
    } else if (code <= 0x7ff) {
      bytes += 2;
    } else {
      bytes += 3;
    }
    if (bytes > limitBytes) return limitBytes + 1;
  }
  return bytes;
}
