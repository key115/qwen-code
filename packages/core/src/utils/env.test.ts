/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { parsePositiveIntegerEnv } from './env.js';

// 【補足】このファイルの役割: env.ts の parsePositiveIntegerEnv（環境変数文字列を正の整数に解釈し、
// 不正なら fallback を返す）の単体テスト。この関数は packages/core/src/agents/runtime/workflow-*.ts
// や CLI の設定読み込みで、ユーザーが設定した環境変数（上限値・タイムアウト秒数など）を読むのに使われる。
// 不正値をそのまま数値化すると NaN や 0・負数で上限チェックが壊れるため、受理/拒否の境界を固定している。
// 【補足】it.each([...]) は JUnit の @ParameterizedTest に相当し、配列の各要素で同じテストを繰り返す。
// テスト名の %j は値を JSON 形式で埋め込むプレースホルダー。
describe('parsePositiveIntegerEnv', () => {
  // 【補足】正常系: 正の整数文字列は数値化される。前後の空白（' 3 '）は trim されて受理されることも確認。
  it.each([
    ['1', 1],
    ['10', 10],
    [' 3 ', 3],
  ])('accepts positive integer value %j', (value, expected) => {
    expect(parsePositiveIntegerEnv(value, 10)).toBe(expected);
  });

  // 【補足】異常系: 未設定・空白のみ・0・負数・数字以外を含む値・小数・16 進表記・
  // 安全な整数範囲（Number.MAX_SAFE_INTEGER）超過はすべて fallback（ここでは 10）になる。
  // Number('0x10') は 16 を返してしまうため、正規表現 /^\d+$/ で 10 進数字のみに制限していることを検証している。
  it.each([
    undefined,
    '',
    ' ',
    '0',
    '-1',
    '2abc',
    '2.5',
    '0x10',
    String(Number.MAX_SAFE_INTEGER + 1),
  ])('falls back for malformed value %j', (value) => {
    expect(parsePositiveIntegerEnv(value, 10)).toBe(10);
  });
});
