/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import { checkInput, tryParseJSON } from './jsonoutput.js';

// 【補足】このファイルの役割: jsonoutput.ts のテスト。ツールの実行結果（文字列）が JSON かどうかを
// 判定し、JSON なら整形表示するために使われる（ui/components/messages/ToolResultDisplay.tsx が
// tryParseJSON を呼ぶ）。
//   - checkInput(): パースを試す前の軽い事前チェック（'{' または '[' で始まり、ANSI エスケープを含まない）
//   - tryParseJSON(): 中身のあるオブジェクト/配列のときだけパース結果を返し、それ以外は null
// 誤判定すると、普通のテキスト出力が JSON として表示されたり、その逆になったりする。

describe('check tools output', () => {
  it('accepts object-like JSON strings', () => {
    const testJSON = '{"a":1, "b": 2}';
    expect(checkInput(testJSON)).toBeTruthy();
  });

  it('accepts array JSON strings', () => {
    expect(checkInput('[1,2,3]')).toBeTruthy();
  });

  it('rejects primitive strings/plaintext strings', () => {
    expect(checkInput('test text')).toBeFalsy();
  });

  it('rejects empty strings', () => {
    expect(checkInput('')).toBeFalsy();
  });

  it('rejects null and undefined', () => {
    expect(checkInput(null)).toBeFalsy();
    expect(checkInput(undefined)).toBeFalsy();
  });

  it('rejects malformed JSON-like strings', () => {
    const malformedJSON = '"a":1,}';

    expect(checkInput(malformedJSON)).toBeFalsy();
  });

  it('rejects mixed text and JSON text strings', () => {
    const testJSON = 'text {"a":1, "b": 2}';
    expect(checkInput(testJSON)).toBeFalsy();
  });

  it('rejects ANSI-tainted input', () => {
    // 【補足】端末の色付け用 ANSI エスケープシーケンス（\u001B[32m 等）を含む出力は、
    // 色付きのまま表示すべきなので JSON 扱いしない。
    const text = '\u001B[32m{"a":1}\u001B[0m';

    expect(checkInput(text)).toBeFalsy();
  });
});

describe('check parsing json', () => {
  // 【補足】空配列 [] や空オブジェクト {} も null を返す点に注意。中身が無い JSON を整形表示しても
  // 意味がないため、通常のテキストとして表示させる設計。
  it('returns parsed object for valid JSON', () => {
    const testJSON = '{"a":1, "b": 2}';
    const parsedTestJSON = JSON.parse(testJSON);

    const output = tryParseJSON(testJSON);

    expect(output).toEqual(parsedTestJSON);
  });

  it('returns parsed array for non-empty arrays', () => {
    const testJSON = '[1,2,3]';
    const parsedTestJSON = JSON.parse(testJSON);

    const output = tryParseJSON(testJSON);

    expect(output).toEqual(parsedTestJSON);
  });

  it('returns null for Malformed JSON', () => {
    const text = '{"a":1,}';

    expect(tryParseJSON(text)).toBeFalsy();
  });

  it('returns null for empty arrays', () => {
    const testArr = '[]';

    expect(tryParseJSON(testArr)).toBeFalsy();
  });

  it('returns null for empty objects', () => {
    const testObj = '{}';

    expect(tryParseJSON(testObj)).toBeFalsy();
  });

  it('trims whitespace and parse valid json', () => {
    const text = '\n  { "a": 1 }  \n';
    expect(tryParseJSON(text)).toBeTruthy();
  });

  it('returns null for plaintext', () => {
    const testText = 'test plaintext';

    const output = tryParseJSON(testText);

    expect(output).toBeFalsy();
  });
});
