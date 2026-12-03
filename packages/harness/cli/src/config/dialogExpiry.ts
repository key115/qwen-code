/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Resolution of `general.dialogExpiry`.
 *
 * Read from trusted scopes only, which is a deliberate asymmetry with its
 * neighbour `security.crossSessionInbound`. That setting has a severity order,
 * so a repository may move it in exactly one direction and no further. A timeout
 * has no such order: a checked-in `60s` races the user's attention and a
 * checked-in `never` parks a hostile message indefinitely so it is still there
 * to be approved absent-mindedly. With no safe direction to permit, the
 * repository scopes are simply not read.
 */
// `general.dialogExpiry` の解決。
// 信頼済みのスコープだけを読む。
// `security.crossSessionInbound` は厳しさを比較できるので、
// リポジトリによる変更を厳しくする方向に限って許可できる。タイムアウトは
// 短いほうも無期限のほうも安全とは限らない。例えば共有設定の
// `60s` は利用者が気付く前に終了し得る一方、`never` では
// 不審な要求もいつまでも残り、不注意な承認につながる。
// そのためリポジトリ側の値は使わない。
//
// 【補足】このファイルの役割: ダイアログ（確認プロンプト）の自動失効までの時間を設定
// `general.dialogExpiry`（'60s' | '5m' | '10m' | 'never'）と環境変数から決める。
// 現状の主な利用箇所は ui/hooks/usePeerInboundApproval.ts（他セッションからの保留メッセージの承認プロンプト）で、
// resolvePeerApprovalTimeoutMs() が呼ばれる。resolveDialogTimeoutMs() は直接の呼び出し元が
// このファイル内のみ（基準コミット時点）。
// 優先順位: 環境変数 <接頭辞>USER_DIALOG_TIMEOUT_MS ＞ flag 層 ＞ user 層 ＞ 既定値（5 分）。
// 実装上は local 層も（信頼済みであっても）読まない点に注意。

import { ENV_USER_DIALOG_TIMEOUT_MS } from '@qwen-code/core';
import type { LoadedSettings, SettingsFile } from './settings.js';
import type { DialogExpirySetting } from './settingsSchema.js';

/** No deadline. Guard with `timeout > 0`, not with a truthiness check. */
// 期限なし。判定には真偽値への変換ではなく `timeout > 0` を使う。
export const NO_TIMEOUT = 0;

/** Applied when nothing is configured. */
// 何も設定されていない場合に適用する。
export const DEFAULT_DIALOG_TIMEOUT_MS = 300_000;

// 【補足】設定値 → ミリ秒の対応表。`Exclude<T, 'never'>` は T のユニオンから 'never' を除いた型、
// `Record<K, V>` はキー K・値 V のオブジェクト型（Java の Map<K,V> に近いが、全キーが必須になる）。
// `60_000` の `_` は数値リテラルの桁区切りで、値は 60000。
const EXPIRY_MS: Record<Exclude<DialogExpirySetting, 'never'>, number> = {
  '60s': 60_000,
  '5m': 300_000,
  '10m': 600_000,
};

const VALID_VALUES: readonly string[] = ['60s', '5m', '10m', 'never'];

// 【補足】1 つの設定ファイルから有効な dialogExpiry 値を取り出す。不正値は未指定扱い。
function readScope(file: SettingsFile | undefined): DialogExpirySetting | undefined {
  const value = file?.settings?.general?.dialogExpiry;
  return typeof value === 'string' && VALID_VALUES.includes(value)
    ? (value)
    : undefined;
}

// 【補足】環境変数によるミリ秒単位の上書き値を読む。空・数値でない・負の値は無視する。
// 0 を指定すると NO_TIMEOUT（期限なし）になる。
function readEnvOverride(): number | undefined {
  const raw = process.env[ENV_USER_DIALOG_TIMEOUT_MS];
  if (raw === undefined || raw.trim() === '') return undefined;
  const parsed = Number(raw);
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : undefined;
}

/**
 * The configured dialog timeout in milliseconds, or {@link NO_TIMEOUT}.
 *
 * Trusted scopes only, first hit wins; the env override beats both.
 */
// 設定されたダイアログのタイムアウト（ミリ秒）、または NO_TIMEOUT。
// 信頼済みスコープの最初の指定を使い、環境変数による指定があればそれを優先する。
export function resolveDialogTimeoutMs(settings: LoadedSettings): number {
  const override = readEnvOverride();
  if (override !== undefined) return override;

  const configured = readScope(settings.flag) ?? readScope(settings.user);
  if (configured === undefined) return DEFAULT_DIALOG_TIMEOUT_MS;
  return configured === 'never' ? NO_TIMEOUT : EXPIRY_MS[configured];
}

/**
 * The timeout for a held cross-session message's approval prompt.
 *
 * Identical to {@link resolveDialogTimeoutMs} except that `never` is clamped
 * back to the default. One approval is outstanding at a time, so an unbounded
 * request would occupy the only prompting slot for the rest of the session and
 * every later hold would degrade to a line of text nobody is watching — the gate
 * still working, the queue still filling, and nothing ever asking again.
 *
 * The clamp is defensible on what the setting means rather than on expedience:
 * `never` says "do not cancel *my* dialog out from under me", which is a
 * statement about prompts the user initiated. A peer's approval request is
 * another process asking for this session's attention, and declining to answer
 * it is a complete answer.
 */
// 保留中のセッション間メッセージの承認プロンプトに適用するタイムアウト。
// resolveDialogTimeoutMs と
// 同じだが、`never` は既定のタイムアウトに戻す。
// 承認プロンプトは同時に 1 件だけ表示する。無期限の要求が表示枠を占有すると、
// そのセッションの残りの保留要求はテキストだけになり、
// 判定もキューへの追加も続くのに、利用者への確認が出なくなってしまう。
// これは便宜上の制限ではなく、設定の意味に基づく。
// `never` は「自分で開いたダイアログを勝手に閉じないで
// ほしい」という指示である。別のプロセスから届く承認要求は、
// 利用者自身が始めたものではなく、応答しないことも
// 有効な意思表示となる。
export function resolvePeerApprovalTimeoutMs(settings: LoadedSettings): number {
  const resolved = resolveDialogTimeoutMs(settings);
  return resolved === NO_TIMEOUT ? DEFAULT_DIALOG_TIMEOUT_MS : resolved;
}
