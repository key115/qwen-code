/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import { extractJsonFromText } from './extractJson.js';

// 【補足】このファイルの役割: extractJson.ts の extractJsonFromText() のテスト。
// LLM の応答は「JSON だけ」を頼んでも ```json ... ``` のコードフェンスで囲んだり、
// 前後に説明文を付けたりしがちなので、そこから JSON 部分だけを取り出す関数。
// 呼び出し元: permissions/permission-modes/auto/classifier-invoke.ts（自動許可判定の分類器応答）、
// hooks/hookRunner.ts（フック出力）、services/sessionTitleService.ts（セッションタイトル生成）。
// いずれも戻り値をそのまま JSON.parse() に渡す。
// 抽出は 3 段階で試す: Level 1 = ```json フェンス、Level 2 = 汎用 ``` フェンス、
// Level 3 = 括弧の対応を数えて本文中の {...} / [...] を切り出す。どれも失敗したら元の文字列を返す。

describe('extractJsonFromText', () => {
  // ---- Pure JSON (no wrapping) ----
  // ---- 囲みなしの素の JSON ----
  it('returns pure JSON object as-is', () => {
    const json = '{"key": "value"}';
    expect(extractJsonFromText(json)).toBe(json);
  });

  it('returns pure JSON array as-is', () => {
    const json = '[1, 2, 3]';
    expect(extractJsonFromText(json)).toBe(json);
  });

  // ---- Level 1: ```json fence ----
  // ---- Level 1: ```json で始まるコードフェンス ----
  // 【補足】前置きの文章・後ろの説明・閉じフェンスの欠落（応答が途中で切れた場合など）でも中身だけ取り出せること。
  it('extracts from ```json fence', () => {
    const text = '```json\n{"key": "value"}\n```';
    expect(extractJsonFromText(text)).toBe('{"key": "value"}');
  });

  it('extracts from ```json fence with leading prose', () => {
    const text = 'Here is the result:\n```json\n{"key": "value"}\n```';
    expect(extractJsonFromText(text)).toBe('{"key": "value"}');
  });

  it('extracts from ```json fence with trailing text', () => {
    const text = '```json\n{"key": "value"}\n```\nSome explanation.';
    expect(extractJsonFromText(text)).toBe('{"key": "value"}');
  });

  it('handles ```json fence without closing fence', () => {
    const text = '```json\n{"key": "value"}';
    expect(extractJsonFromText(text)).toBe('{"key": "value"}');
  });

  // ---- Level 2: ``` generic fence ----
  // ---- Level 2: 言語指定なし（または json 以外）の ``` フェンス ----
  // 【補足】中身が { で始まる等 JSON らしい場合だけ採用する。言語タグが javascript でも中身が JSON なら取り出す。
  it('extracts from generic ``` fence when content starts with {', () => {
    const text = '```\n{"key": "value"}\n```';
    expect(extractJsonFromText(text)).toBe('{"key": "value"}');
  });

  it('extracts from ``` fence with language tag', () => {
    const text = '```javascript\n{"key": "value"}\n```';
    expect(extractJsonFromText(text)).toBe('{"key": "value"}');
  });

  it('ignores generic fence when content is not JSON', () => {
    const text = '```\nsome code here\n```';
    // Level 2 returns null (not JSON-like), falls to Level 3 (no { or [)
    // Level 2 は（JSON らしくないので）null を返し、Level 3 に進むが { も [ も無いので、元の文字列がそのまま返る。
    expect(extractJsonFromText(text)).toBe(text);
  });

  // ---- Level 3: Bracket-balanced extraction ----
  // ---- Level 3: 括弧の対応（開き/閉じの数のバランス）による抽出 ----
  // 【補足】フェンスが無く文章中に JSON が埋め込まれているケース。ネストした括弧や、
  // 文字列リテラル内の "{world}" のような括弧を数え間違えないことが重要。
  it('extracts JSON from prose + bare JSON', () => {
    const text = 'The answer is: {"key": "value"} and that is it.';
    expect(extractJsonFromText(text)).toBe('{"key": "value"}');
  });

  it('extracts nested JSON correctly', () => {
    const text = 'Result: {"a": {"b": "c"}, "d": [1, 2]}';
    expect(extractJsonFromText(text)).toBe('{"a": {"b": "c"}, "d": [1, 2]}');
  });

  it('handles strings containing braces', () => {
    const text = 'Output: {"msg": "hello {world}"}';
    expect(extractJsonFromText(text)).toBe('{"msg": "hello {world}"}');
  });

  it('extracts array from prose', () => {
    const text = 'List: [1, 2, 3] done.';
    expect(extractJsonFromText(text)).toBe('[1, 2, 3]');
  });

  // ---- Edge cases ----
  // ---- 境界ケース ----
  // 【補足】JSON が見つからなくても例外にせず元の文字列を返す。呼び出し側の JSON.parse() が
  // 失敗して、そこで個別にエラー処理される設計。
  it('returns original text when no JSON found', () => {
    const text = 'This is just plain text.';
    expect(extractJsonFromText(text)).toBe(text);
  });

  it('returns original for empty string', () => {
    expect(extractJsonFromText('')).toBe('');
  });

  it('returns original for whitespace-only', () => {
    expect(extractJsonFromText('   ')).toBe('   ');
  });

  it('handles multi-line JSON in fence', () => {
    const text = '```json\n{\n  "key": "value",\n  "num": 42\n}\n```';
    const result = extractJsonFromText(text);
    expect(JSON.parse(result)).toEqual({ key: 'value', num: 42 });
  });
});
