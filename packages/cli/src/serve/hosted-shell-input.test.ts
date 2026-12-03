/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { expect, it } from 'vitest';
import { managedToolDigest } from '@qwen-code/qwen-code-core/tools/managed-tool-protocol.js';
import {
  hostedShellHookInputError,
  hostedShellInputError,
} from './hosted-shell-input.js';

// 【補足】このファイルの役割: hosted-shell-input.ts のユニットテスト。
// Hosted セッションでシェル実行ツール run_shell_command の command / description に
// 「対になっていない UTF-16 サロゲート（unpaired surrogate）」が混入したとき、
// 1) 入力値をエラーメッセージに含めず（echo せず）に拒否すること、
// 2) 正常な文字列はそのまま通し、JSON 表現やダイジェスト（managedToolDigest）を変えないこと、
// 3) 対象外のツールや想定外の引数形状は他のバリデーターに任せること、
// 4) Hook 出力の stopReason から Unicode 拒否だけを正しく識別できること、を確認する。
// describe は使わず、トップレベルの it / it.each（パラメータ化テスト。JUnit の
// @ParameterizedTest に近い）で並べている。

// 【補足】command と description の両フィールドについて、孤立した上位/下位サロゲート、
// 順序が逆のペア、上位サロゲートの連続、正しい絵文字の直後の孤立サロゲートなど、
// 様々な不正パターンを拒否することを検証する。期待値は固定文言のみで、入力値そのものが
// メッセージに含まれない（不正な文字列をログや応答に流さない）ことも同時に確認している。
it.each(['command', 'description'])(
  'rejects unpaired code units in %s without echoing input',
  (field) => {
    for (const value of [
      '\ud800',
      '\udc00',
      '\ud800a',
      '\udc00\ud800',
      '\ud800\ud800',
      '\udc00\udc00',
      '😀\ud800',
    ]) {
      const error = hostedShellInputError('run_shell_command', {
        command: 'pwd',
        [field]: value,
      });
      expect(error).toBe(
        'Hosted Shell ' +
          field +
          ' contains an unpaired UTF-16 surrogate. Provide valid Unicode and retry.',
      );
    }
  },
);

// 【補足】正常な文字列（ASCII・漢字・正しいサロゲートペアの絵文字・アクセント付き文字・
// バックスラッシュ付きの「\ud800」という 6 文字の普通の文字列・制御文字や行区切り文字・空文字）は拒否されないこと、
// かつ検査関数が入力オブジェクトを書き換えず、JSON 文字列とダイジェストが検査前後で
// 一致することを確認する。ダイジェストは承認や再開時の同一性判定に使われるため、
// 検査が副作用で値を変えると承認済みツール呼び出しが一致しなくなる【推測】。
// %j は Vitest のテスト名書式で、値を JSON 形式でタイトルに埋め込む。
it.each([
  'ASCII',
  '中文',
  '😀',
  'é',
  '\\ud800',
  '\x1b\x01\x7f\u2028\u2029',
  '',
])('preserves valid text and canonical digest (%j)', (value) => {
  const input = { command: 'printf ' + value, description: value };
  const encoded = JSON.stringify(input);
  const digest = managedToolDigest(input);
  expect(hostedShellInputError('run_shell_command', input)).toBeUndefined();
  expect(JSON.stringify(input)).toBe(encoded);
  expect(managedToolDigest(input)).toBe(digest);
});

// 【補足】対象ツール以外（monitor）や、引数が undefined / null / 配列 / 型違いの場合は
// undefined（＝この関数では判定しない）を返すことを確認する。型の検証はツール本体の
// スキーマ検証が担当するため、ここで二重にエラーを出さないことが目的。
it('leaves other tools and argument shapes to their existing validators', () => {
  expect(
    hostedShellInputError('monitor', { command: '\ud800' }),
  ).toBeUndefined();
  for (const input of [
    undefined,
    null,
    [],
    { command: 7 },
    { command: 'pwd', description: 7 },
    { command: 'pwd' },
  ])
    expect(hostedShellInputError('run_shell_command', input)).toBeUndefined();
});

// 【補足】hostedShellHookInputError() のテスト。Hook 出力の stopReason が本モジュールの
// Unicode エラー文言と完全一致する場合だけ、その文言を返すことを検証する。
// - 末尾の `!` は TypeScript の非 null アサーション（undefined でないと断言する）。
// - 別ツール（read_file）や、無関係な停止理由（'policy stop'）、出力なし（undefined）は
//   Unicode 拒否として扱わない（誤検知しない）ことを確認している。
it('recognizes a bounded Unicode refusal without accepting unrelated stop reasons', () => {
  const error = hostedShellInputError('run_shell_command', {
    description: '\ud800',
  })!;
  const output = { continue: false, stopReason: error };
  expect(hostedShellHookInputError('run_shell_command', output)).toBe(error);
  expect(hostedShellHookInputError('read_file', output)).toBeUndefined();
  expect(
    hostedShellHookInputError('run_shell_command', {
      stopReason: 'policy stop',
    }),
  ).toBeUndefined();
  expect(
    hostedShellHookInputError('run_shell_command', undefined),
  ).toBeUndefined();
});
