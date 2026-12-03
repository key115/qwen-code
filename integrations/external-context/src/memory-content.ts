/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// \u3010\u88dc\u8db3\u3011\u3053\u306e\u30d5\u30a1\u30a4\u30eb\u306e\u5f79\u5272: \u5916\u90e8\u30e1\u30e2\u30ea\u3078\u66f8\u304d\u8fbc\u3080\u5185\u5bb9\uff08context_remember \u30c4\u30fc\u30eb\u306e content\uff09\u306e\u691c\u8a3c\u3068\u3001
// \u78ba\u8a8d\u30c0\u30a4\u30a2\u30ed\u30b0\u7528\u306e\u5b89\u5168\u306a\u8868\u793a\u5f62\u5f0f\u3078\u306e\u5909\u63db\u3002
// - isValidMemoryContent(): mcp.ts \u306e\u5165\u529b\u30b9\u30ad\u30fc\u30de\u3068 write-confirmation.ts \u306e\u30d5\u30c3\u30af\u306e\u4e21\u65b9\u3067\u4f7f\u3046
// - renderMemoryContentForConfirmation(): write-confirmation.ts \u304c\u30e6\u30fc\u30b6\u30fc\u306b\u898b\u305b\u308b\u78ba\u8a8d\u6587\u306e\u751f\u6210\u306b\u4f7f\u3046
// \u300c\u30e6\u30fc\u30b6\u30fc\u304c\u78ba\u8a8d\u753b\u9762\u3067\u898b\u305f\u5185\u5bb9\u300d\u3068\u300c\u5b9f\u969b\u306b\u4fdd\u5b58\u3055\u308c\u308b\u5185\u5bb9\u300d\u3092\u4e00\u81f4\u3055\u305b\u308b\u3053\u3068\u304c\u4e3b\u306a\u76ee\u7684\u3002

// \u3010\u88dc\u8db3\u3011\u66f8\u304d\u8fbc\u307f\u5185\u5bb9\u306e\u6700\u5927\u6587\u5b57\u6570\uff08\u30b3\u30fc\u30c9\u30dd\u30a4\u30f3\u30c8\u5358\u4f4d\uff09\u3002
export const MAX_MEMORY_CONTENT_CHARACTERS = 4000;

// \u3010\u88dc\u8db3\u3011\u6b63\u898f\u8868\u73fe\u306e `u` \u30d5\u30e9\u30b0\u306f Unicode \u30e2\u30fc\u30c9\u3067\u3001\p{...} \u306e Unicode \u30d7\u30ed\u30d1\u30c6\u30a3\u304c\u4f7f\u3048\u308b\u3002
// NON_CONTENT_CHARACTER: \u7a7a\u767d\uff08White_Space\uff09\u3001\u5236\u5fa1\u6587\u5b57\uff08Cc\uff09\u3001\u66f8\u5f0f\u6587\u5b57\uff08Cf: \u30bc\u30ed\u5e45\u30b9\u30da\u30fc\u30b9\u7b49\uff09\u306e\u3069\u308c\u304b 1 \u6587\u5b57\u3002
// DISPLAY_ESCAPE_CHARACTER: \u8868\u793a\u6642\u306b\u30a8\u30b9\u30b1\u30fc\u30d7\u3059\u3079\u304d\u6587\u5b57\uff08DEL \u3068 C1 \u5236\u5fa1\u6587\u5b57\u3001\u884c/\u6bb5\u843d\u533a\u5207\u308a U+2028/2029\u3001
//   \u66f8\u5f0f\u6587\u5b57\uff09\u3002\u3053\u308c\u3089\u306f\u753b\u9762\u4e0a\u3067\u898b\u3048\u306a\u3044\u30fb\u8868\u793a\u3092\u4e71\u3059\u305f\u3081\u3001\u78ba\u8a8d\u753b\u9762\u3067 \uXXXX \u5f62\u5f0f\u306b\u3057\u3066\u53ef\u8996\u5316\u3059\u308b\u3002
const NON_CONTENT_CHARACTER = /^[\p{White_Space}\p{Cc}\p{Cf}]$/u;
const DISPLAY_ESCAPE_CHARACTER = /[\u007f-\u009f\u2028\u2029\p{Cf}]/gu;

// \u3010\u88dc\u8db3\u3011\u66f8\u304d\u8fbc\u307f\u5185\u5bb9\u3068\u3057\u3066\u59a5\u5f53\u304b\u3092\u5224\u5b9a\u3059\u308b\u3002\u6761\u4ef6:
//   - 4000 \u30b3\u30fc\u30c9\u30dd\u30a4\u30f3\u30c8\u4ee5\u4e0b
//   - \u5bfe\u306b\u306a\u3063\u3066\u3044\u306a\u3044\u30b5\u30ed\u30b2\u30fc\u30c8\uff08\u4e0d\u6b63\u306a UTF-16\uff09\u3092\u542b\u307e\u306a\u3044\uff08\u5916\u90e8 API \u3067\u6587\u5b57\u5316\u3051\u3084\u62d2\u5426\u306e\u539f\u56e0\u306b\u306a\u308b\uff09
//   - \u7a7a\u767d\u30fb\u5236\u5fa1\u6587\u5b57\u30fb\u66f8\u5f0f\u6587\u5b57\u4ee5\u5916\u306e\u300c\u76ee\u306b\u898b\u3048\u308b\u6587\u5b57\u300d\u3092\u5c11\u306a\u304f\u3068\u3082 1 \u3064\u542b\u3080
//     \uff08\u4f8b: \u30bc\u30ed\u5e45\u30b9\u30da\u30fc\u30b9\u3060\u3051\u306e\u6587\u5b57\u5217\u306f\u3001\u78ba\u8a8d\u753b\u9762\u3067\u306f\u7a7a\u306b\u898b\u3048\u308b\u306e\u306b\u4fdd\u5b58\u3055\u308c\u3066\u3057\u307e\u3046\u306e\u3067\u62d2\u5426\uff09
export function isValidMemoryContent(value: string): boolean {
  if (
    Array.from(value).length > MAX_MEMORY_CONTENT_CHARACTERS ||
    hasUnpairedSurrogate(value)
  ) {
    return false;
  }

  return Array.from(value).some(
    (character) => !NON_CONTENT_CHARACTER.test(character),
  );
}

// 【補足】確認画面用に、内容を JSON 文字列リテラルとして表示する。
// JSON.stringify で改行・引用符・C0 制御文字はエスケープされるが、それ以外の不可視文字は残るため、
// DISPLAY_ESCAPE_CHARACTER に当たる文字を UTF-16 コード単位ごとに \uXXXX へ置き換える。
// 例: "abc​"（ゼロ幅スペース付き）→ 画面に "abc​" と見え、隠れた文字に気付ける。
export function renderMemoryContentForConfirmation(value: string): string {
  return JSON.stringify(value).replace(DISPLAY_ESCAPE_CHARACTER, (character) =>
    character
      .split('')
      .map(
        (codeUnit) =>
          `\\u${codeUnit.charCodeAt(0).toString(16).padStart(4, '0')}`,
      )
      .join(''),
  );
}

// 【補足】UTF-16 文字列に「対になっていないサロゲート」が含まれるかを調べる。
// JS の文字列は UTF-16 なので、絵文字などは上位サロゲート（0xD800〜0xDBFF）＋下位サロゲート
// （0xDC00〜0xDFFF）の 2 コード単位で表される。どちらか片方だけ現れたら不正な文字列。
// （Java の String も UTF-16 なので同じ考え方。Character.isHighSurrogate などに相当）
function hasUnpairedSurrogate(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (code >= 0xd800 && code <= 0xdbff) {
      if (index + 1 >= value.length) {
        return true;
      }
      const next = value.charCodeAt(index + 1);
      if (next < 0xdc00 || next > 0xdfff) {
        return true;
      }
      index += 1;
    } else if (code >= 0xdc00 && code <= 0xdfff) {
      return true;
    }
  }
  return false;
}
