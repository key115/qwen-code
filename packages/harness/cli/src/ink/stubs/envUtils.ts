/**
 * @license
 * SPDX-License-Identifier: MIT
 *
 * Part of the vendored fork of @jrichman/ink v6.6.7, ported to TypeScript
 * with modifications by the Qwen Team. Original work Copyright (c) Vadym
 * Demedes <vadimdemedes@hey.com> (github.com/vadimdemedes), licensed MIT.
 * See packages/cli/src/ink/LICENSE for the full MIT text.
 */

// 【補足】このファイルの役割: 環境変数の真偽値解釈を行う小さなユーティリティ（上流モジュールの代替実装）。
// packages/harness/cli/src/ink/components/App.tsx の componentDidMount() がアクセシビリティモード判定で isEnvTruthy() を使う。
// テストは同じディレクトリの envUtils.test.ts。
// 【補足】引数は「環境変数名」（string）か、すでに判定済みの boolean。undefined は「未指定」として false を返す。
// 文字列の場合は process.env からその名前の値を読み、前後の空白を除いて小文字化してから比較する。
//
// 【補足】isEnvTruthy: 値が '1' / 'true' / 'yes' / 'on' のいずれかなら true。
export function isEnvTruthy(envVar: string | boolean | undefined): boolean {
  if (typeof envVar === 'boolean') return envVar;
  if (typeof envVar === 'undefined') return false;
  const val = process.env[envVar]?.trim().toLowerCase();
  return val === '1' || val === 'true' || val === 'yes' || val === 'on';
}

// 【補足】isEnvDefinedFalsy: 値が '0' / 'false' / 'no' / 'off' と「明示的に偽を指定」されたときだけ true。
// 未設定（undefined）は false なので、「未設定」と「明示的にオフ」を区別したい場面で使う。
export function isEnvDefinedFalsy(
  envVar: string | boolean | undefined,
): boolean {
  if (typeof envVar === 'boolean') return !envVar;
  if (typeof envVar === 'undefined') return false;
  const val = process.env[envVar]?.trim().toLowerCase();
  return val === '0' || val === 'false' || val === 'no' || val === 'off';
}
