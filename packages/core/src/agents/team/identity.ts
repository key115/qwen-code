/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 *
 * 日本語
 * AsyncLocalStorage を使ってチームメンバーを識別します。
 * 同じプロセス内で動くチームメンバーに、非同期コンテキストごとの識別情報を持たせます。これにより SendMessage や TaskUpdate などのツールは、全ての関数に識別情報を引数として渡さなくても、どのエージェントが呼び出したかを判定できます。
 * 同じプロセス内の AsyncLocalStorage コンテキストから取得し、そこになければ undefined を返します。フェーズ 2 では、ペインで動くチームメンバーの動的なチームコンテキストを追加します。
 * @fileoverview AsyncLocalStorage-based teammate identity.
 *
 * Provides per-async-context identity for in-process teammates so that
 * tools (SendMessage, TaskUpdate, etc.) can determine which agent is
 * calling them without passing identity through every function signature.
 *
 * Resolution order: AsyncLocalStorage context (in-process) → undefined.
 * Phase 2 will add dynamic team context for pane-based teammates.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import type { TeammateIdentity } from './types.js';

/**
 * Per-async-context store for teammate identity.
 * Set by TeamManager when running an in-process teammate's code.
 *
 * 日本語
 * チームメンバーの識別情報を保持する、非同期コンテキストごとのストアです。TeamManager が同じプロセス内でチームメンバーのコードを実行するときに設定します。
 */
export const teammateIdentityStore = new AsyncLocalStorage<TeammateIdentity>();

/**
 * Get the current teammate identity, or undefined if not in a
 * teammate context.
 *
 * 日本語
 * 現在のチームメンバーの識別情報を返します。チームメンバーのコンテキストでなければ undefined です。
 */
export function getTeammateContext(): TeammateIdentity | undefined {
  return teammateIdentityStore.getStore();
}

/**
 * Whether the current context is an in-process teammate.
 *
 * 日本語
 * 現在のコンテキストが、同じプロセス内で動くチームメンバーに属するかを返します。
 */
export function isInProcessTeammate(): boolean {
  return teammateIdentityStore.getStore() !== undefined;
}

/**
 * Get the current agent name, or undefined.
 *
 * 日本語
 * 現在のエージェント名を返します。名前がなければ undefined です。
 */
export function getAgentName(): string | undefined {
  return teammateIdentityStore.getStore()?.agentName;
}

/**
 * Get the current team name, or undefined.
 *
 * 日本語
 * 現在のチーム名を返します。名前がなければ undefined です。
 */
export function getTeamName(): string | undefined {
  return teammateIdentityStore.getStore()?.teamName;
}

/**
 * Resolve the active team name: teammate identity first (when running
 * inside a teammate's async context), then fall back to the leader's
 * team context.
 *
 * 日本語
 * 現在のチーム名を解決します。チームメンバーの非同期コンテキストで実行している場合は、その識別情報を優先します。なければリーダーのチームコンテキストを使います。
 */
export function resolveActiveTeamName(
  fallback: string | undefined,
): string | undefined {
  return getTeamName() ?? fallback;
}

/**
 * Whether the current context is any teammate (leader or worker).
 * Alias for `isInProcessTeammate()`.
 *
 * 日本語
 * 現在のコンテキストがリーダーまたはワーカーのチームメンバーに属するかを返します。isInProcessTeammate() の別名です。
 */
export const isTeammate = isInProcessTeammate;

/**
 * Whether the current context is the team leader.
 *
 * 日本語
 * 現在のコンテキストがチームリーダーに属するかを返します。
 */
export function isTeamLead(): boolean {
  return teammateIdentityStore.getStore()?.isTeamLead ?? false;
}

/**
 * Get the current teammate's assigned color, or undefined.
 *
 * 日本語
 * 現在のチームメンバーに割り当てた色を返します。なければ undefined です。
 */
export function getTeammateColor(): string | undefined {
  return teammateIdentityStore.getStore()?.color;
}

/**
 * Run a function within a teammate identity context.
 * Used by TeamManager when executing in-process teammate code.
 *
 * 日本語
 * チームメンバーの識別情報を持つコンテキストで関数を実行します。TeamManager が同じプロセス内でチームメンバーのコードを実行するときに使います。
 */
export function runWithTeammateIdentity<T>(
  identity: TeammateIdentity,
  fn: () => T,
): T {
  return teammateIdentityStore.run(identity, fn);
}

/**
 * Run a function outside any teammate identity context, so work done on
 * behalf of the session that owns a resource is not attributed to whichever
 * teammate happened to trigger it.
 *
 * 日本語
 * チームメンバーの識別コンテキストの外で関数を実行します。リソースを所有するセッションに代わって行った作業が、たまたま起点になったチームメンバーの作業として記録されるのを防ぎます。
 */
export function runOutsideTeammateIdentity<T>(fn: () => T): T {
  return teammateIdentityStore.exit(fn);
}
