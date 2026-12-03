/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import { ndjsonSafeStringify } from './ndjson-safe-stringify.js';

// 【補足】このファイルの役割: output/ndjson-safe-stringify.ts のテスト。
// NDJSON（1 行 = 1 JSON メッセージ）出力で、JavaScript の行終端文字 U+2028（LINE SEPARATOR）/
// U+2029（PARAGRAPH SEPARATOR）が \u2028 形式にエスケープされることを検証する。
// これが崩れると、headless モードの stream-json 出力を行単位で読む SDK/IDE 側で JSON が途中で切れる。
// テスト名（it の文字列）は中国語なので、各 it の直前に日本語の意味を書いている。

describe('ndjsonSafeStringify', () => {
  // 【補足】普通のオブジェクトは JSON.stringify と同じ結果になる
  it('序列化普通对象', () => {
    const obj = { type: 'message', content: 'hello' };
    expect(ndjsonSafeStringify(obj)).toBe(
      '{"type":"message","content":"hello"}',
    );
  });

  // 【補足】U+2028（LINE SEPARATOR）をエスケープする。生の文字は消え、パースし直すと元に戻る
  it('转义 U+2028 LINE SEPARATOR', () => {
    const obj = { text: 'line1\u2028line2' };
    const result = ndjsonSafeStringify(obj);
    // 原始字符不应出现
    // （生の文字は出現してはならない）
    expect(result).not.toContain('\u2028');
    // 应包含转义形式
    // （エスケープ形式を含むべき）
    expect(result).toContain('\\u2028');
    // 解析回来应还原
    // （パースし直すと元に戻るべき）
    expect(JSON.parse(result)).toEqual(obj);
  });

  // 【補足】U+2029（PARAGRAPH SEPARATOR）をエスケープする
  it('转义 U+2029 PARAGRAPH SEPARATOR', () => {
    const obj = { text: 'para1\u2029para2' };
    const result = ndjsonSafeStringify(obj);
    expect(result).not.toContain('\u2029');
    expect(result).toContain('\\u2029');
    expect(JSON.parse(result)).toEqual(obj);
  });

  // 【補足】U+2028 と U+2029 が混在・複数回出現しても全部エスケープされる（正規表現の g フラグの確認）
  it('同时转义 U+2028 和 U+2029', () => {
    const obj = { text: 'a\u2028b\u2029c\u2028d' };
    const result = ndjsonSafeStringify(obj);
    expect(result).not.toContain('\u2028');
    expect(result).not.toContain('\u2029');
    expect(JSON.parse(result)).toEqual(obj);
  });

  // 【補足】特殊文字がなければ出力は変わらない（\n や \t は JSON.stringify が元々エスケープするので影響なし）
  it('不含特殊字符时不改变输出', () => {
    const obj = { a: 1, b: 'normal\ntext\ttab' };
    expect(ndjsonSafeStringify(obj)).toBe(JSON.stringify(obj));
  });

  // 【補足】null やプリミティブ型（数値・文字列・真偽値）も扱える
  it('处理 null 和原始类型', () => {
    expect(ndjsonSafeStringify(null)).toBe('null');
    expect(ndjsonSafeStringify(42)).toBe('42');
    expect(ndjsonSafeStringify('hello')).toBe('"hello"');
    expect(ndjsonSafeStringify(true)).toBe('true');
  });

  // 【補足】出力に改行類が一切含まれない（＝NDJSON で安全に使える）
  it('输出不包含换行符（可安全用于 NDJSON）', () => {
    const obj = { type: 'system', content: 'init\u2028\u2029' };
    const result = ndjsonSafeStringify(obj);
    // NDJSON 要求每条消息占一行，输出中不应有 \n \r U+2028 U+2029
    // NDJSON は 1 メッセージ 1 行が必須なので、出力に \n \r U+2028 U+2029 があってはならない
    expect(result).not.toMatch(/[\n\r\u2028\u2029]/);
  });
});
