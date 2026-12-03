/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  extractVisionTimeout,
  parseVisionTimeoutMs,
} from './vision-timeout-command.js';

// 【補足】このファイルの役割: vision-timeout-command.ts の単体テスト。
// Web Shell では `/model --vision [モデル名] --timeout <値>` を（サーバーでなく）クライアント側で解釈し、
// 画像認識（vision）モデルとそのタイムアウト設定を書き込む（App.tsx から呼ばれる）。
// - extractVisionTimeout(): 引数文字列から `--timeout <値>` を位置に関係なく取り出し、残りを modelArg として返す。
//   未知のオプションが残っていれば invalidOption として報告する。
// - parseVisionTimeoutMs(): `60`/`60s`（秒）や `90000ms`（ミリ秒）をミリ秒数に変換する。不正なら undefined。
// 【補足】it.each([...]) は同じテストを表の各行で繰り返す書き方（JUnit の @ParameterizedTest に相当）。
// テスト名の %j はその行の値を JSON 形式で埋め込むプレースホルダ。

describe('extractVisionTimeout', () => {
  it.each([
    ['--vision --timeout 60', '--vision', '60'],
    ['--timeout 60 --vision', '--vision', '60'],
    ['--vision qwen-vl --timeout 45s', '--vision qwen-vl', '45s'],
    ['--vision --timeout', '--vision', ''],
    // 【補足】各行は [入力, 期待する modelArg, 期待する timeout]。--timeout は前後どちらにあってもよく、
    // 値なしの `--timeout` は timeout: '' になる（呼び出し側で「値がない」エラーにするため）。
  ])('extracts %j', (input, modelArg, timeout) => {
    expect(extractVisionTimeout(input)).toEqual({ modelArg, timeout });
  });

  // 【補足】--timeout がない場合や、--vision で始まらない（＝vision 指定でない）入力は加工せずそのまま返す。
  it.each(['--vision qwen-vl', 'qwen-max what does --timeout 60 do'])(
    'leaves %j untouched',
    (input) => {
      expect(extractVisionTimeout(input)).toEqual({ modelArg: input });
    },
  );

  it.each([
    ['--vision --timeout 60 --timeout abc', '--timeout'],
    ['--vision --timeout 60 --global', '--global'],
    ['--vision qwen-vl --timeout 60 --', '--'],
    ['--vision --timeouts 60', '--timeouts'],
    ['--fast --timeout 60', '--timeout'],
    // 【補足】各行は [入力, 報告されるべき不正オプション]。--timeout の重複、未知のオプション、
    // 単独の `--`、綴り違い（--timeouts）、--vision 以外と --timeout の組み合わせを拒否する。
    // これらを許すと、オプション文字列が vision モデル名として誤って使われてしまう。
  ])('rejects an invalid option in %j', (input, invalidOption) => {
    expect(extractVisionTimeout(input)).toEqual({
      modelArg: input,
      invalidOption,
    });
  });
});

describe('parseVisionTimeoutMs', () => {
  it.each([
    ['60', 60_000],
    ['60s', 60_000],
    ['90000ms', 90_000],
    ['2147483647ms', 2_147_483_647],
    // 【補足】単位なし・s は秒、ms はミリ秒。2147483647ms は setTimeout が扱える上限（32bit 符号付き整数の最大値）。
  ])('parses %j', (value, expected) => {
    expect(parseVisionTimeoutMs(value)).toBe(expected);
  });

  // 【補足】空文字・非数値・0・小数・負数・未対応単位（m）・上限超え（2147484 秒 ＝ 2147484000ms）は拒否する。
  it.each(['', 'abc', '0', '1.5', '-5', '60m', '2147484'])(
    'rejects %j',
    (value) => {
      expect(parseVisionTimeoutMs(value)).toBeUndefined();
    },
  );
});
