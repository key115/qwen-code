/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { stripVTControlCharacters } from 'node:util';

// 【補足】このファイルの役割: テキスト処理の小さな汎用関数群。
//   - stripAnsiAndControl: 信頼できない文字列から端末制御シーケンス/制御文字を除去（セキュリティ対策）
//   - safeLiteralReplace: `$` を特別扱いしない安全な文字列置換（編集ツール等で使用）
//   - isBinary: NULL バイトの有無でバイナリファイルか判定
//   - normalizeContent: BOM 除去と改行コードの LF 統一
//   - stripHtmlComments: プロンプトに注入する前に HTML コメントを除去
//     （packages/core/src/config/rulesDiscovery.ts、core/output-style-files.ts から呼ばれる）
// 関連: packages/core/src/utils/terminalSafe.ts にも同系統のサニタイズ関数がある。

// C0/C1 control chars (incl. DEL) left behind after escape-sequence stripping.
// エスケープシーケンス除去後に残る C0/C1 制御文字（DEL を含む）。
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_RE = /[\u0000-\u001f\u007f-\u009f]/g;

/**
 * Strips terminal escape/control sequences from untrusted text: removes ANSI/VT
 * escape sequences (via Node's `stripVTControlCharacters`) and then any residual
 * C0/C1 control characters (including DEL).
 *
 * Use this for ANY untrusted string that may reach a terminal — marketplace
 * metadata rendered in the TUI, values interpolated into error messages, etc.
 * Centralised here so the rule can't drift between call sites: a bypass fixed
 * here is fixed everywhere instead of leaving a stale near-duplicate vulnerable.
 *
 * 日本語
 * 信頼できないテキストから端末のエスケープ/制御シーケンスを取り除く。ANSI/VT エスケープシーケンスを
 * （Node の `stripVTControlCharacters` で）除去し、その後に残った C0/C1 制御文字（DEL を含む）も除去する。
 *
 * 端末に届く可能性のある「あらゆる」信頼できない文字列に使うこと。例えば TUI に表示する
 * マーケットプレイスのメタデータや、エラーメッセージに埋め込む値など。ルールが呼び出し箇所ごとに
 * ずれないようここに集約している。ここで回避策（bypass）を修正すれば全箇所で修正され、
 * 古いほぼ重複したコードが脆弱なまま残ることがない。
 *
 * 【補足】terminalSafe.ts の stripTerminalControlSequences() は空白に置換するが、こちらは削除する点が異なる。
 */
export function stripAnsiAndControl(text: string): string {
  return stripVTControlCharacters(text).replace(CONTROL_CHARS_RE, '');
}

/**
 * Safely replaces text with literal strings, avoiding ECMAScript GetSubstitution issues.
 * Escapes $ characters to prevent template interpretation.
 *
 * 日本語
 * ECMAScript の GetSubstitution の問題を避けて、リテラル文字列としてテキストを置換する。
 * `$` 文字をエスケープし、置換パターンとして解釈されないようにする。
 *
 * 【補足】JS の String.replace/replaceAll は置換後文字列中の `$&`、`$1`、`$$` などを特殊な
 * パターンとして解釈する（Java の Matcher.replaceAll の `$1` に相当）。`$` を `$$`（リテラルの `$`）に
 * 変換するため、置換文字列には `'$$$$'` を渡している（`$$` が 2 つ = 結果として `$$`）。
 * 空の oldString は無限マッチになるため何もしない。
 */
export function safeLiteralReplace(
  str: string,
  oldString: string,
  newString: string,
): string {
  if (oldString === '' || !str.includes(oldString)) {
    return str;
  }

  if (!newString.includes('$')) {
    return str.replaceAll(oldString, newString);
  }

  const escapedNewString = newString.replaceAll('$', '$$$$');
  return str.replaceAll(oldString, escapedNewString);
}

/**
 * Checks if a Buffer is likely binary by testing for the presence of a NULL byte.
 * The presence of a NULL byte is a strong indicator that the data is not plain text.
 * @param data The Buffer to check.
 * @param sampleSize The number of bytes from the start of the buffer to test.
 * @returns True if a NULL byte is found, false otherwise.
 *
 * 日本語
 * NULL バイトの有無を調べて、Buffer がバイナリらしいかどうかを判定する。
 * NULL バイトの存在は、データがプレーンテキストではないことの強い指標になる。
 * data: 判定する Buffer
 * sampleSize: バッファ先頭から何バイトを調べるか（既定 512）
 * 戻り値: NULL バイトが見つかれば true、なければ false
 */
export function isBinary(
  data: Buffer | null | undefined,
  sampleSize = 512,
): boolean {
  if (!data) {
    return false;
  }

  const sample = data.length > sampleSize ? data.subarray(0, sampleSize) : data;

  for (const byte of sample) {
    // The presence of a NULL byte (0x00) is one of the most reliable
    // indicators of a binary file. Text files should not contain them.
    // NULL バイト（0x00）の存在はバイナリファイルの最も信頼できる指標の 1 つ。テキストファイルには含まれないはず。
    // 【補足】UTF-16 のテキストは ASCII 文字で 0x00 を含むため、この判定ではバイナリ扱いになる点に注意。
    if (byte === 0) {
      return true;
    }
  }

  // If no NULL bytes were found in the sample, we assume it's text.
  // サンプル内に NULL バイトが無ければテキストとみなす。
  return false;
}

/**
 * Normalizes text content by stripping the UTF-8 BOM and converting all CRLF (\r\n)
 * or standalone CR (\r) line endings to LF (\n).
 *
 * This is crucial for cross-platform compatibility, particularly to prevent parsing
 * failures on Windows where files may be saved with CRLF line endings.
 *
 * @param content The raw text content to normalize
 * @returns The normalized string with uniform \n line endings
 *
 * 日本語
 * UTF-8 の BOM を取り除き、CRLF（\r\n）や単独の CR（\r）の改行をすべて LF（\n）に変換して
 * テキストを正規化する。
 *
 * これはクロスプラットフォーム互換性のために重要で、特にファイルが CRLF 改行で保存されがちな
 * Windows での解析失敗を防ぐ。
 *
 * content: 正規化する元のテキスト
 * 戻り値: 改行が \n に統一された文字列
 */
export function normalizeContent(content: string): string {
  // Strip UTF-8 BOM to ensure string processing starts at the first real character.
  // UTF-8 の BOM を除去し、文字列処理が最初の実際の文字から始まるようにする。
  let normalized = content.replace(/^\uFEFF/, '');

  // Normalize line endings to LF (\n).
  // 改行を LF（\n）に統一する（先に \r\n を置換してから残りの \r を置換する順序が重要）。
  normalized = normalized.replace(/\r\n/g, '\n').replace(/\r/g, '\n');

  return normalized;
}

/**
 * Removes HTML comments from text that is about to be injected into a prompt.
 *
 * The strip is iterative so adjacent or malformed-looking sequences (e.g.
 * `<!-- A --><!-- B -->`) fully clear. Any residual unclosed `<!--` marker is
 * removed too: not a security issue in a system-prompt context (the output is
 * never rendered as HTML), but leaving it would waste tokens and trip static
 * analyzers (CodeQL flags "incomplete multi-character sanitization" without
 * this step).
 *
 * 日本語
 * プロンプトに注入しようとしているテキストから HTML コメントを除去する。
 *
 * 除去は繰り返し行うので、隣接したものや不正に見える並び（例: `<!-- A --><!-- B -->`）も完全に消える。
 * 閉じられていない `<!--` マーカーが残っていればそれも除去する。システムプロンプトの文脈では
 * （出力が HTML として描画されることはないので）セキュリティ上の問題ではないが、残すとトークンの無駄になり、
 * 静的解析ツールにも引っかかる（この手順が無いと CodeQL が「不完全な複数文字のサニタイズ」と指摘する）。
 *
 * 【補足】`[\s\S]*?` は改行を含む任意文字の最短一致（非貪欲マッチ）。do-while で変化が無くなるまで繰り返す。
 * ルールファイル（QWEN.md 等）内の作者向けメモを LLM に送らないために使われる【推測】。
 */
export function stripHtmlComments(content: string): string {
  let result = content;
  let prev: string;
  do {
    prev = result;
    result = prev.replace(/<!--[\s\S]*?-->/g, '');
  } while (result !== prev);
  return result.replace(/<!--/g, '');
}
