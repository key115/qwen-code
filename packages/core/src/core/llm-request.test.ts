/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: packages/core/src/core/llm-request.ts の
// partListUnionToString() の単体テスト。この関数は PartListUnion（文字列 / Part / Part 配列）を
// utils/partUtils.ts の partToString(value, { verbose: true }) で人が読める文字列に変換する。
// テキスト以外の Part（functionCall, inlineData, thought など）が `[Function Call: name]` や
// `<image/png>` のような要約表現になることを Part の種類ごとに確認している。
// また旧モジュール名 geminiRequest.ts（llm-request.ts を再エクスポートするだけ）からの
// import が引き続き動くこと（リネーム移行期間の後方互換）も検証する。
import { describe, it, expect } from 'vitest';
import { partListUnionToString } from './llm-request.js';
// 【補足】`import { a as b }` は ESM の別名 import。同名関数を新旧 2 つのモジュールから読み込むため
// 旧パス側に legacyPartListUnionToString という別名を付けている。
import { partListUnionToString as legacyPartListUnionToString } from './geminiRequest.js';
import { type Part } from '@google/genai';

describe('partListUnionToString', () => {
  // 【補足】旧パス geminiRequest.js 経由でも同じ関数が使えること（`export *` による再エクスポート）を確認する。
  // 外部の利用者が旧パスを import していても壊れないことを保証するためのテスト。
  it('keeps the legacy module path working during the rename window', () => {
    expect(legacyPartListUnionToString('hello')).toBe('hello');
  });

  it('should return the string value if the input is a string', () => {
    const result = partListUnionToString('hello');
    expect(result).toBe('hello');
  });

  it('should return a concatenated string if the input is an array of strings', () => {
    const result = partListUnionToString(['hello', ' ', 'world']);
    expect(result).toBe('hello world');
  });

  // 【補足】以下は Part の種類ごとの要約表現を確認するテスト群。Part はユニオン的なオブジェクトで、
  // videoMetadata / thought / codeExecutionResult / executableCode / fileData / functionCall /
  // functionResponse / inlineData / text のどのプロパティを持つかで種類が決まる。
  // thought は本文（text）の有無で `[Thought]` と `[Thought: 本文]` が切り替わる。
  it('should handle videoMetadata', () => {
    const part: Part = { videoMetadata: {} };
    const result = partListUnionToString(part);
    expect(result).toBe('[Video Metadata]');
  });

  it('should handle a thought with no text', () => {
    const part: Part = { thought: true };
    const result = partListUnionToString(part);
    expect(result).toBe('[Thought]');
  });

  it('should handle a thought carrying its reasoning', () => {
    const part: Part = { thought: true, text: 'weighing the options' };
    const result = partListUnionToString(part);
    expect(result).toBe('[Thought: weighing the options]');
  });

  it('should handle codeExecutionResult', () => {
    const part: Part = { codeExecutionResult: {} };
    const result = partListUnionToString(part);
    expect(result).toBe('[Code Execution Result]');
  });

  it('should handle executableCode', () => {
    const part: Part = { executableCode: {} };
    const result = partListUnionToString(part);
    expect(result).toBe('[Executable Code]');
  });

  it('should handle fileData', () => {
    const part: Part = {
      fileData: { mimeType: 'text/plain', fileUri: 'file.txt' },
    };
    const result = partListUnionToString(part);
    expect(result).toBe('[File Data]');
  });

  it('should handle functionCall', () => {
    const part: Part = { functionCall: { name: 'myFunction' } };
    const result = partListUnionToString(part);
    expect(result).toBe('[Function Call: myFunction]');
  });

  it('should handle functionResponse', () => {
    const part: Part = {
      functionResponse: { name: 'myFunction', response: {} },
    };
    const result = partListUnionToString(part);
    expect(result).toBe('[Function Response: myFunction]');
  });

  // 【補足】inlineData（Base64 の画像などのバイナリ）は中身を出さず `<MIME タイプ>` だけを表示する。
  it('should handle inlineData', () => {
    const part: Part = { inlineData: { mimeType: 'image/png', data: '...' } };
    const result = partListUnionToString(part);
    expect(result).toBe('<image/png>');
  });

  it('should handle text', () => {
    const part: Part = { text: 'hello' };
    const result = partListUnionToString(part);
    expect(result).toBe('hello');
  });

  // 【補足】どの既知プロパティも持たない空の Part は例外にせず空文字として扱うこと。
  it('should return an empty string for an unknown part type', () => {
    const part: Part = {};
    const result = partListUnionToString(part);
    expect(result).toBe('');
  });
});
