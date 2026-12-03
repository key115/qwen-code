/**
 * @license
 * SPDX-License-Identifier: MIT
 *
 * Part of the vendored fork of @jrichman/ink v6.6.7, ported to TypeScript
 * with modifications by the Qwen Team. Original work Copyright (c) Vadym
 * Demedes <vadimdemedes@hey.com> (github.com/vadimdemedes), licensed MIT.
 * See packages/cli/src/ink/LICENSE for the full MIT text.
 */

// 【補足】このファイルの役割: 元の Ink フォーク（上流エンジン）が参照していた実行環境情報モジュールの
// 簡易な代替実装（スタブ）。必要最小限の値だけを process.env / process から求め、それ以外は固定値を返す。
// 主な利用箇所:
// - packages/harness/cli/src/ink/terminal.ts（env.terminal で拡張キー対応端末か判定）
// - packages/harness/cli/src/ink/termio/osc.ts（kitty かどうかで OSC の終端文字を切り替える）
// - packages/harness/cli/src/ui/constants/shortcuts.ts（Windows の VT モード判定で platform / isRunningWithBun を使う）
// 【補足】Java の static final なユーティリティに近い、モジュール読み込み時に一度だけ評価されるオブジェクト。
// isCI や terminal は読み込み時点の環境変数で固定され、isSSH などの関数は呼び出しのたびに評価される。
export const env = {
  hasInternetAccess: async () => true,
  isCI: Boolean(process.env['CI']),
  platform: process.platform as 'win32' | 'darwin' | 'linux',
  arch: process.arch,
  nodeVersion: process.version,
  // 【補足】TERM_PROGRAM は iTerm.app / vscode / WezTerm など端末アプリ自身が設定する環境変数。
  // 未設定なら null（`??` は左辺が null/undefined のときだけ右辺を使う演算子）。
  terminal: process.env['TERM_PROGRAM'] ?? null,
  isSSH: () => Boolean(process.env['SSH_CONNECTION'] || process.env['SSH_TTY']),
  // 【補足】以下は上流の機能のうち Qwen Code では使わない判定。常に固定値を返して判定を無効化している。
  isRunningWithBun: () => false,
  isWslEnvironment: () => false,
  isNpmFromWindowsPath: () => false,
  isConductor: () => false,
  detectDeploymentEnvironment: () => 'local',
};
