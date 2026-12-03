/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview NDJSON 安全序列化。
 *
 * JSON.stringify 会原样输出 U+2028/U+2029（符合 ECMA-404），
 * 但在行分割的 NDJSON 场景下，任何使用 JavaScript 行终止符语义
 * （ECMA-262 §11.3 — \n \r U+2028 U+2029）的接收方都会把 JSON
 * 字符串截断。
 *
 * \uXXXX 转义形式是等价的 JSON（解析结果相同），但不会被任何
 * 接收方误认为行终止符。
 *
 * 日本語
 * NDJSON（改行区切り JSON）向けの安全なシリアライズ。
 *
 * JSON.stringify は U+2028/U+2029 をそのまま出力する（ECMA-404 上は正しい）。
 * しかし 1 行 = 1 メッセージの NDJSON では、JavaScript の行終端文字の定義
 * （ECMA-262 §11.3 — \n \r U+2028 U+2029）で行を分割する受信側が、
 * JSON 文字列の途中で行を切ってしまう。
 *
 * \uXXXX のエスケープ形式は JSON として等価（パース結果は同じ）で、
 * どの受信側にも行終端文字と誤認されない。
 */

// 【補足】このファイルの役割: stream-json 出力（headless モード）で 1 メッセージを 1 行の
// JSON として書き出すときに使う安全版 JSON.stringify。
// packages/harness/cli/src/headless/streamJsonOutput.ts の writeLine 呼び出し箇所から使われる。
// これがないと、ユーザー入力やモデル出力に U+2028 が含まれた場合に SDK/IDE 側の
// 行ベースのパーサーが JSON を途中で切ってしまい、パースエラーになる。

// 单个正则 + 交替：每次匹配的回调分发比两次全字符串扫描更快
// 1 つの正規表現と選択（|）でまとめる: 文字列全体を 2 回走査するより、マッチごとにコールバックで振り分ける方が速い
const JS_LINE_TERMINATORS = /\u2028|\u2029/g;

function escapeJsLineTerminators(json: string): string {
  return json.replace(JS_LINE_TERMINATORS, (c) =>
    c === '\u2028' ? '\\u2028' : '\\u2029',
  );
}

/**
 * 面向 NDJSON 传输的 JSON.stringify。
 *
 * 转义 U+2028 LINE SEPARATOR 和 U+2029 PARAGRAPH SEPARATOR，
 * 确保序列化输出不会被行分割接收方截断。输出仍然是合法 JSON，
 * 解析结果与原值一致。
 *
 * 日本語
 * NDJSON 送信向けの JSON.stringify。
 *
 * U+2028 LINE SEPARATOR と U+2029 PARAGRAPH SEPARATOR をエスケープし、
 * 行分割する受信側で出力が切断されないようにする。出力は依然として正しい JSON で、
 * パース結果は元の値と一致する。
 * 【補足】例: 値 "a b" は通常 a と b の間に生の U+2028 が入るが、
 * ここでは文字列 "a\\u2028b"（6 文字のエスケープ表記）として出力される。
 */
export function ndjsonSafeStringify(value: unknown): string {
  return escapeJsLineTerminators(JSON.stringify(value));
}
