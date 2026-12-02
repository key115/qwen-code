/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Stop / SubagentStop フックが「継続をブロック」（= モデルに
// もう一度応答させる）できる連続回数の上限（cap）を決め、上限到達時の警告文を作る。
// フックが毎回ブロックを返すと無限ループになるため、その安全弁として使われる。
// 呼び出し元: config/config.ts（resolveStopHookBlockingCap で設定値を確定）、
// core/client.ts（メインエージェントの Stop フック上限到達時の警告文生成）、
// tools/agent/agent.ts と agents/background-agent-resume.ts（サブエージェント側の警告文の生成・付加）、
// packages/cli/src/serve/hosted-harness-model.ts（上限値の確定と警告文生成）。
// 【補足】優先順位: 環境変数 QWEN_CODE_STOP_HOOK_BLOCK_CAP > 設定値 > 既定値 8。上限は 100。

export const DEFAULT_STOP_HOOK_BLOCK_CAP = 8;
export const MAX_STOP_HOOK_BLOCK_CAP = 100;
export const STOP_HOOK_BLOCK_CAP_ENV = 'QWEN_CODE_STOP_HOOK_BLOCK_CAP';

// 【補足】任意の値を有効な上限値へ正規化する。数値でない・NaN/Infinity・1 未満なら既定値 8、
// 小数は切り捨て、100 を超えれば 100 に丸める。`unknown` 型は Java の Object に近いが、
// 使う前に typeof 等で型を絞り込む（型ガード）必要がある。
export function normalizeStopHookBlockingCap(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    return DEFAULT_STOP_HOOK_BLOCK_CAP;
  }

  const normalized = Math.floor(value);
  return normalized >= 1
    ? Math.min(normalized, MAX_STOP_HOOK_BLOCK_CAP)
    : DEFAULT_STOP_HOOK_BLOCK_CAP;
}

// 【補足】環境変数（文字列）を解釈する。整数として解釈できない値（"3.5" や "abc"）は既定値に戻す。
function parseStopHookBlockingCapEnv(value: string): number {
  const parsed = Number(value);
  return Number.isInteger(parsed)
    ? normalizeStopHookBlockingCap(parsed)
    : DEFAULT_STOP_HOOK_BLOCK_CAP;
}

// 【補足】最終的な上限値を決める。環境変数が空でなく設定されていれば設定ファイルの値より優先する。
export function resolveStopHookBlockingCap(configValue?: number): number {
  const envValue = process.env[STOP_HOOK_BLOCK_CAP_ENV];
  if (envValue !== undefined && envValue.trim() !== '') {
    return parseStopHookBlockingCapEnv(envValue);
  }

  return normalizeStopHookBlockingCap(configValue);
}

export function formatStopHookBlockingCapWarning(
  hookLabel: 'Stop' | 'SubagentStop',
  cap: number,
): string {
  // Only Stop and SubagentStop hooks can request continuation after the
  // model or subagent would otherwise finish, so keep user-facing labels
  // explicit instead of accepting arbitrary hook names.
  //
  // 日本語
  // モデルやサブエージェントが本来なら終了する場面で継続を要求できるのは Stop と SubagentStop
  // フックだけなので、任意のフック名を受け付けず、ユーザー向けの表示名を明示的に固定している。
  // 【補足】引数型 `'Stop' | 'SubagentStop'` は文字列リテラルのユニオン型で、この 2 値以外は
  // コンパイルエラーになる（Java の enum に近い制約を文字列で表現できる）。
  const hookName = hookLabel === 'Stop' ? 'Stop hook' : 'SubagentStop hook';
  const timesWord = cap === 1 ? 'time' : 'times';
  return `${hookName} blocked continuation ${cap} consecutive ${timesWord}; overriding and ending the turn.`;
}

// 【補足】既存の応答テキストの末尾に警告を空行区切りで付け足す。警告が無ければ元のテキストのまま、
// テキストが空なら警告だけを返す。
export function appendStopHookBlockingCapWarning(
  text: string,
  warning: string | undefined,
): string {
  if (!warning) return text;
  return text ? `${text}\n\n${warning}` : warning;
}
