/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 外部メモリへ書き込む内容（context_remember ツールの content）の検証と、
// 確認ダイアログ用の安全な表示形式への変換。
// - isValidMemoryContent(): mcp.ts の入力スキーマと write-confirmation.ts のフックの両方で使う
// - renderMemoryContentForConfirmation(): write-confirmation.ts がユーザーに見せる確認文の生成に使う
// 「ユーザーが確認画面で見た内容」と「実際に保存される内容」を一致させることが主な目的。

// 【補足】書き込み内容の最大文字数（コードポイント単位）。
export const MAX_MEMORY_CONTENT_CHARACTERS = 4000;

// 【補足】正規表現の `u` フラグは Unicode モードで、\p{...} の Unicode プロパティが使える。
// NON_CONTENT_CHARACTER: 空白（White_Space）、制御文字（Cc）、書式文字（Cf: ゼロ幅スペース等）のどれか 1 文字。
// DISPLAY_ESCAPE_CHARACTER: 表示時にエスケープすべき文字（DEL と C1 制御文字、行/段落区切り U+2028/2029、
//   書式文字）。これらは画面上で見えない・表示を乱すため、確認画面で \uXXXX 形式にして可視化する。
const NON_CONTENT_CHARACTER = /^[\p{White_Space}\p{Cc}\p{Cf}]$/u;
const DISPLAY_ESCAPE_CHARACTER = /[\u007f-\u009f\u2028\u2029\p{Cf}]/gu;

// 【補足】書き込み内容として妥当かを判定する。条件:
//   - 4000 コードポイント以下
//   - 対になっていないサロゲート（不正な UTF-16）を含まない（外部 API で文字化けや拒否の原因になる）
//   - 空白・制御文字・書式文字以外の「目に見える文字」を少なくとも 1 つ含む
//     （例: ゼロ幅スペースだけの文字列は、確認画面では空に見えるのに保存されてしまうので拒否）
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
// 例: 末尾にゼロ幅スペース（U+200B）を含む abc → 画面には "abc\u200b" と表示され、隠れた文字に気付ける。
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
