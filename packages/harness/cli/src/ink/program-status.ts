/**
 * @license
 * SPDX-License-Identifier: MIT
 *
 * Part of the vendored fork of @jrichman/ink v6.6.7, ported to TypeScript
 * with modifications by the Qwen Team. Original work Copyright (c) Vadym
 * Demedes <vadimdemedes@hey.com> (github.com/vadimdemedes), licensed MIT.
 * See packages/cli/src/ink/LICENSE for the full MIT text.
 */

// 【補足】このファイルの役割: 端末独自拡張の OSC 7501（プログラムの実行状態＝処理中/待機中などを端末へ通知する
// エスケープシーケンス）を使ってよいかの判定と、その状態を保持するモジュール。
// - components/App.tsx: raw モード有効時に shouldProbeProgramStatus() なら問い合わせを送り、
//   応答を受けたら setProgramStatusSupported() を呼ぶ。
// - ui/hooks/useProgramStatus.ts: isProgramStatusEnabled() / subscribeProgramStatus() で有効か確認して状態を送り、
//   markProgramStatusReported() で送信済みを記録する。
// - ink.tsx: 終了時に hasReportedProgramStatus() なら状態の消去を送る。
// 状態はモジュールレベルの変数（プロセスで 1 つのシングルトン）で持つ。
// 【補足】OSC（Operating System Command）は `ESC ]` で始まる端末制御シーケンスで、ウィンドウタイトル変更などにも使われる。

import { BRAND_FIXED_ENV_PREFIX } from '@qwen-code/core';

// 【補足】上書き用の環境変数名。ブランド固有の接頭辞（BRAND_FIXED_ENV_PREFIX、core で定義）＋ PROGRAM_STATUS。
export const ENV_PROGRAM_STATUS = `${BRAND_FIXED_ENV_PREFIX}PROGRAM_STATUS`;

/**
 * OSC 7501 capability state for this process.
 *
 * Setting the program-status variable to `1` turns reporting on without probing, `0` turns it
 * off. Otherwise App.tsx sends `OSC 7501 ; ?` ahead of the DA1 sentinel when
 * raw mode enables, and a reply arriving first marks the terminal as
 * supported. Until then reporting stays off.
 */
// このプロセスにおける OSC 7501 の対応状態。
// プログラム状態の変数を 1 にすると問い合わせを省いて報告を有効にし、0 なら無効にする。
// それ以外では App.tsx が raw モード有効時に DA1 の目印より先に問い合わせを送り、先に応答が届けば対応と判定する。
// それまでは報告しない。

// 【補足】環境変数による強制指定。'on' / 'off' は問い合わせ結果より優先し、undefined は指定なし（自動判定）。
export type ProgramStatusOverride = 'on' | 'off' | undefined;

export function getProgramStatusOverride(
  env: NodeJS.ProcessEnv = process.env,
): ProgramStatusOverride {
  const value = env[ENV_PROGRAM_STATUS];
  if (value === '1') return 'on';
  if (value === '0') return 'off';
  return undefined;
}

/**
 * VTE before 0.53 prints unknown OSC sequences as text, so neither the probe
 * nor reports may be written there.
 */
// 0.53 より古い VTE は未知の OSC をテキストとして表示するため、問い合わせも報告も書き込まない。
export function hasUnknownOscPrintingBug(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const vte = env['VTE_VERSION'];
  if (!vte) return false;
  // 【補足】VTE_VERSION は GNOME Terminal などの VTE 系端末が設定する環境変数で、0.53 は 5300 のような整数で表される。
  const version = parseInt(vte, 10);
  return Number.isFinite(version) && version < 5300;
}

/** Whether the startup probe should be sent at all. */
// 起動時の機能問い合わせを送信するか。
export function shouldProbeProgramStatus(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return getProgramStatusOverride(env) === undefined && !hasUnknownOscPrintingBug(env);
}

// 【補足】問い合わせに応答があった（端末が対応している）か、と対応確定時に通知する購読者の集合。
// 購読の仕組みは React の useSyncExternalStore（useProgramStatus.ts）から使う外部ストアの形になっている。
let probeSupported = false;
const listeners = new Set<() => void>();

/** Records a probe reply. Only upgrades: a later re-probe never revokes. */
// 機能問い合わせへの応答を記録する。
// 一度対応を確認した結果は、後で再び問い合わせても取り消さない。
export function setProgramStatusSupported(): void {
  if (probeSupported) return;
  probeSupported = true;
  for (const listener of listeners) listener();
}

// 【補足】最終的に OSC 7501 を書いてよいか。環境変数の指定があればそれに従い、なければ問い合わせ結果を返す。
export function isProgramStatusEnabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const override = getProgramStatusOverride(env);
  if (override !== undefined) return override === 'on';
  return probeSupported;
}

// 【補足】対応確定の通知を購読する。戻り値は購読解除関数（useSyncExternalStore の subscribe の規約どおり）。
export function subscribeProgramStatus(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Whether a report was written, so exit cleanup knows to send a clear. */
// 報告を書いたことがあるか。
// 終了時に消去を送る必要があるかの判断に使う。
let reported = false;

export function markProgramStatusReported(value: boolean): void {
  reported = value;
}

export function hasReportedProgramStatus(): boolean {
  return reported;
}

// 【補足】モジュールレベルの状態はテスト間で持ち越されるため、テストから初期化するための関数。
export function resetProgramStatusForTesting(): void {
  probeSupported = false;
  reported = false;
  listeners.clear();
}
