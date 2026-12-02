/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 *
 * 日本語
 * エージェントの実行ごとに使う AsyncLocalStorage のフレームです。
 * ツールは構築時に this.config を保持するため、異なるモデルで動くサブエージェントに対し、構築時の Config では適切な ContentGenerator やモダリティを返せません。このフレームにより、Config.getContentGenerator() と Config.getContentGeneratorConfig() は実行中のサブエージェントのビューを参照できます。入れ子の agent ツールからは親 ID を取得できます。各呼び出しに引数を追加する必要はありません。
 * ヘルパーは1つずつフィールドを更新して、スタック上の既存の状態と統合します。複数の層で重ねても、設定済みのフィールドをすべて保持します。
 * @fileoverview Per-run AsyncLocalStorage frame for agent execution.
 *
 * Tools capture `this.config` at construction time, so a sub-agent running
 * with a different model cannot rely on the constructor-bound Config to
 * report the right ContentGenerator or modalities. This frame lets
 * `Config.getContentGenerator{,Config}()` resolve to the active sub-agent
 * view, and lets nested `agent` tool launches discover their parent's id —
 * both without threading extra parameters through every call site.
 *
 * Helpers patch one field at a time and merge with whatever is already on
 * the stack, so wrapping at different layers preserves every set field.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { runOutsideHookExecutionOwner } from '../../hooks/hook-execution-context.js';
import type { LlmChat } from '../../core/llm-chat.js';
import type {
  ContentGenerator,
  ContentGeneratorConfig,
} from '../../core/contentGenerator.js';
import { isTeammate } from '../team/identity.js';
import { isInForkExecution } from '../../tools/agent/fork-subagent.js';

export interface RuntimeContentGeneratorView {
  readonly contentGenerator: ContentGenerator;
  readonly contentGeneratorConfig: ContentGeneratorConfig;
}

interface AgentContext {
  readonly chat?: LlmChat;
  readonly agentId?: string;
  readonly runtimeView?: RuntimeContentGeneratorView;
  /**
   * The owning agent's effective positive `toolConfig.tools` allowlist.
   * `undefined` means the configured surface is intentionally unrestricted
   * (absent, empty, or wildcard), or that a separate execution allowlist owns
   * the policy (forks use `tools` only as a cache-parity declaration
   * snapshot). Published so a fork cannot widen its parent's configured
   * surface by unioning the live registry into its execution allowlist.
   *
   * 日本語
   * このフレームを持つエージェントの、有効な toolConfig.tools の許可リストです。
   * undefined は未指定、空、ワイルドカードにより意図的に制限していない場合か、別の実行用許可リストがポリシーを管理する場合を表します。分岐では tools をプロンプトキャッシュと揃えるための宣言のスナップショットとしてだけ使います。
   * この値を公開し、分岐が現在のレジストリと実行用許可リストを結合して、親が設定した許可範囲を広げないようにします。
   */
  readonly configuredToolAllowlist?: readonly string[];
  /**
   * The owning agent's per-agent `toolConfig.disallowedTools` blocklist.
   * Published by `AgentCore.runInAgentFrames` so a tool that reshapes a
   * child agent's tool surface — AgentTool's fork — keeps the blocklist one
   * level down instead of the fork's execution allowlist re-admitting a
   * tool the parent was configured never to reach. Re-set (even to
   * `undefined`) on every agent frame: a nested agent without a blocklist
   * must not see its parent's.
   *
   * 日本語
   * そのエージェント固有の toolConfig.disallowedTools です。
   * AgentCore.runInAgentFrames がこの値を公開するため、AgentTool の分岐など、子エージェントのツールの範囲を組み直す処理でも、直接の親の拒否リストを維持できます。親の設定で禁止したツールを、分岐側の実行用許可リストで再び許可しないためです。
   * エージェントの各フレームで値を設定し直し、指定がなければ undefined にします。拒否リストを持たない入れ子のエージェントが、親の値を参照しないようにします。
   */
  readonly disallowedTools?: readonly string[];
  /**
   * Nesting depth — 0 for a top-level subagent (called from a user's
   * top-level interaction), +1 per nested `runWithAgentContext` frame.
   * Auto-incremented by default; resume paths (background resume,
   * AgentInteractive, deferred approvals) pass `depthOverride` to restore
   * the original launch depth instead. Read via
   * {@link getCurrentAgentDepth} for telemetry (#3731 Phase 3).
   *
   * 日本語
   * 入れ子の深さです。ユーザーの最上位の対話から呼び出すサブエージェントは0で、runWithAgentContext のフレームが1つ入れ子になるたびに1増えます。
   * 通常は自動で増えます。バックグラウンドの再開、AgentInteractive、保留した承認などの再開経路では、depthOverride で起動時の深さを復元します。
   * テレメトリーは getCurrentAgentDepth から読み取ります（#3731 フェーズ3）。
   */
  readonly depth?: number;
}

const storage = new AsyncLocalStorage<AgentContext>();

export function runWithAgentContext<T>(
  agentId: string,
  fn: () => Promise<T>,
  depthOverride?: number,
): Promise<T> {
  const current = storage.getStore() ?? {};
  // Auto-increment depth: top-level = 0, nested = parent+1. No caller has
  // to know about it; telemetry reads it back via getCurrentAgentDepth
  // (#3731 Phase 3 subagent spans). depthOverride restores the original
  // launch depth on background/foreground resume — otherwise the frame
  // recomputes from a top-level (depth 0) parent and a resumed nested agent
  // would regain spawn capacity it should not have.
  //
  // 日本語
  // 深さは自動で増えます。最上位は0、入れ子は親に1を足した値です。
  // 呼び出し側で管理する必要はなく、テレメトリーは getCurrentAgentDepth から取得します。
  // #3731 フェーズ3のサブエージェントのスパンで使います。
  // バックグラウンドまたはフォアグラウンドでの再開時は、depthOverride で元の起動の深さを復元します。
  // 未指定では最上位（深さ0）の親を基準にフレームの深さを再計算し、
  // 再開した入れ子のエージェントに、本来の深さでは許可されない子の起動を認めてしまいます。
  const depth = depthOverride ?? (current.depth ?? -1) + 1;
  return storage.run({ ...current, agentId, depth }, fn);
}

export function runWithRuntimeContentGenerator<T>(
  view: RuntimeContentGeneratorView,
  fn: () => Promise<T>,
): Promise<T> {
  const current = storage.getStore() ?? {};
  return storage.run({ ...current, runtimeView: view }, fn);
}

/**
 * Sets the owning agent's `disallowedTools` blocklist for the duration of
 * `fn`. Always establishes the field — including as `undefined` — so a
 * nested agent's frame shadows the parent's blocklist rather than
 * inheriting it.
 *
 * 日本語
 * fn の実行中、エージェント固有の disallowedTools を設定します。
 * undefined でもこのフィールドを設定し、入れ子のエージェントが親の拒否リストを引き継がず、自分の値を参照するようにします。
 */
export function runWithAgentDisallowedTools<T>(
  disallowedTools: readonly string[] | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  const current = storage.getStore() ?? {};
  return storage.run({ ...current, disallowedTools }, fn);
}

/**
 * Sets the owning agent's effective configured tool allowlist for `fn`.
 * Always establishes the field so nested agents shadow their parent frame.
 *
 * 日本語
 * fn の実行中は、そのエージェントの設定で有効なツールの許可リストを設定します。
 * 入れ子のエージェントのフレームが親より優先されるよう、このフィールドは常に設定します。
 */
export function runWithAgentConfiguredToolAllowlist<T>(
  configuredToolAllowlist: readonly string[] | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  const current = storage.getStore() ?? {};
  return storage.run({ ...current, configuredToolAllowlist }, fn);
}

/** The owning agent's effective positive configured tool allowlist. （このフレームを持つエージェントの設定で有効なツールの許可リストです。） */
export function getCurrentAgentConfiguredToolAllowlist():
  | readonly string[]
  | undefined {
  return storage.getStore()?.configuredToolAllowlist;
}

/** The owning agent's `disallowedTools` blocklist, if its frame set one. （フレームに設定されていれば、そのエージェントの disallowedTools を返します。） */
export function getCurrentAgentDisallowedTools():
  | readonly string[]
  | undefined {
  return storage.getStore()?.disallowedTools;
}

export function runWithAgentChat<T>(
  chat: LlmChat | undefined,
  fn: () => Promise<T>,
): Promise<T> {
  return storage.run({ ...storage.getStore(), chat }, fn);
}

export function getCurrentAgentChat(): LlmChat | undefined {
  return storage.getStore()?.chat;
}

export function getCurrentAgentId(): string | null {
  return storage.getStore()?.agentId ?? null;
}

/**
 * Returns the depth of the current agent context frame. 0 means we're
 * inside a top-level subagent (or no subagent at all — but in that case
 * the caller won't typically need this). Used by telemetry to populate
 * `qwen-code.subagent.depth` on subagent spans.
 *
 *
 * 日本語
 * 現在のエージェントフレームの深さを返します。0 は最上位のサブエージェント内にいるか、サブエージェントがいない場合です。後者では通常、呼び出し元は深さを必要としません。テレメトリーはサブエージェントのスパンの qwen-code.subagent.depth に設定します。
 * @remarks Returns 0 for two semantically distinct states: (a) no agent
 * frame exists, and (b) a top-level frame exists with `depth=0`. Callers
 * that need to discriminate MUST first check {@link getCurrentAgentId} —
 * it returns `null` only in state (a). See `runWithSubagentSpan` in
 * `tools/agent/agent.ts` for the canonical disambiguation pattern.
 * Review wenshao @ #4410 (DeepSeek bot 3290820381).
 *
 * エージェントフレームがない場合と、フレームがあり depth=0 の場合の両方で0を返します。区別が必要な場合は、先に getCurrentAgentId を呼び出してください。フレームがない場合だけ null を返します。標準的な判定例は tools/agent/agent.ts の runWithSubagentSpan にあります。#4410 の wenshao のレビュー（DeepSeek bot 3290820381）を参照してください。
 */
export function getCurrentAgentDepth(): number {
  return storage.getStore()?.depth ?? 0;
}

export function getRuntimeContentGenerator():
  | RuntimeContentGeneratorView
  | undefined {
  return storage.getStore()?.runtimeView;
}

/**
 * Runs `fn` with NO agent frame on the async-local stack, so
 * `Config.getModel()` / `getContentGeneratorConfig()` resolve to the main
 * session's configuration and `getCurrentAgentId()` returns null.
 *
 * AsyncLocalStorage context propagates through every async continuation
 * started inside `fn` — React state updates, queued microtasks, timers —
 * which is exactly how a background agent's runtime view leaked into the
 * notification drain and switched the main session onto the subagent's
 * model (#7156). Wrap main-session-owned work that can be triggered from
 * inside an agent frame (notification emission, completion bookkeeping)
 * with this helper.
 *
 * 日本語
 * 非同期ローカルのスタックにエージェントフレームがない状態で fn を実行します。Config.getModel() と getContentGeneratorConfig() はメインセッションの設定を返し、getCurrentAgentId() は null を返します。
 * fn 内で開始した React の状態更新、マイクロタスク、タイマーなど、非同期の続きの処理にも AsyncLocalStorage のコンテキストが伝わります。#7156 では、バックグラウンドエージェントのビューが通知処理に伝わり、メインセッションのモデルまで切り替わりました。エージェントフレーム内から始まることがあるメインセッションの処理（通知の送信、完了記録など）は、このヘルパーで包みます。
 */
export function runOutsideAgentContext<T>(fn: () => T): T {
  return storage.exit(() => runOutsideHookExecutionOwner(fn));
}

/**
 * True when there is no active agent frame — i.e. we are in the top-level
 * user session, not inside a sub-agent. The canonical "top-level only"
 * predicate for gating capabilities (teammate spawning, forking) that must
 * not be reachable from a nested sub-agent.
 *
 * 日本語
 * アクティブなエージェントフレームがなく、最上位のユーザーセッションにいる場合に true を返します。
 * チームメイトの起動や分岐など、入れ子のサブエージェントに認めない機能を制限するための共通の判定です。
 */
export function isTopLevelSession(): boolean {
  return getCurrentAgentId() === null;
}

/**
 * The 0-based depth a child spawned by the current invoker would have:
 * 0 when spawning from the top-level session (no agent frame), parent
 * depth + 1 inside a sub-agent frame. Single source of the launch-depth
 * formula — used for subagent telemetry spans, persisted in AgentMeta so
 * background/foreground resume can restore the original nesting level (via
 * the runWithAgentContext depthOverride), and underlying
 * {@link canSpawnNestedAgent}.
 *
 * 日本語
 * 現在の呼び出し元が子を起動した場合の、0始まりの深さです。
 * フレームのない最上位セッションでは0、サブエージェント内では親の深さに1を足します。
 * この計算をサブエージェントのテレメトリースパンと canSpawnNestedAgent で共有します。AgentMeta に保存し、バックグラウンドまたはフォアグラウンドの再開では runWithAgentContext の depthOverride で元の深さを復元します。
 */
export function childLaunchDepth(): number {
  return getCurrentAgentId() !== null ? getCurrentAgentDepth() + 1 : 0;
}

/**
 * Whether the current invoker may spawn a nested sub-agent given the
 * configured maximum nesting depth (1-based levels; a top-level sub-agent is
 * level 1). Single source of truth for the depth relationship, shared by
 * AgentCore.prepareTools() (schema gating) and AgentTool.execute() (runtime
 * guard) so the two cannot drift apart.
 *
 * The would-be child sits at level `childLaunchDepth() + 1` (levels are
 * 1-based, depths 0-based), which must not exceed `maxDepth`.
 *
 * 日本語
 * 設定された最大階層で、現在の呼び出し元が入れ子のサブエージェントを起動できるか判定します。階層は1始まりで、最上位のサブエージェントがレベル1です。
 * スキーマを決める AgentCore.prepareTools() と、実行時に確認する AgentTool.execute() の両方で同じ判定を使います。
 * 子のレベルは childLaunchDepth() + 1 です。深さは0始まりなので、レベルに換算した値が maxDepth を超えないようにします。
 */
export function canSpawnNestedAgent(maxDepth: number): boolean {
  return childLaunchDepth() + 1 <= maxDepth;
}

/**
 * Single source of the sub-agent spawn exclusion policy, shared by
 * `AgentCore.prepareTools()` (schema gating) and `AgentTool.execute()`
 * (runtime guards) so the two layers cannot drift: a rule missed on the
 * runtime side is a silent spawn bypass, missed on the schema side it burns
 * model turns on guaranteed-rejected calls.
 *
 * Returns the first blocking reason — evaluated in `execute()`'s guard
 * order, so the winning reason (and its user-facing message) is stable for
 * contexts that trip several rules (e.g. a teammate at leaf depth) — or
 * null when a spawn is permitted. All four inputs are pure
 * AsyncLocalStorage reads, so the composition is order-insensitive for the
 * schema side's boolean use.
 *
 * Callers gate on different frame requirements on top of this:
 * `prepareTools()` adds `!isTopLevelSession()` to fail closed on a missing
 * agent frame (it only ever serves agents), while `execute()` must allow
 * the top-level session — that is the normal spawn path.
 *
 * 日本語
 * サブエージェントの起動を拒否する規則です。スキーマを決める AgentCore.prepareTools() と、実行時に確認する AgentTool.execute() で共有します。
 * 実行時の判定で規則が欠けると起動制限が働かず、スキーマの判定で欠けると拒否される呼び出しにモデルのターンを費やします。
 * 最初に該当した拒否理由を返し、起動できる場合は null を返します。execute() のガードと同じ順に評価するため、最深階層のチームメイトなど複数の規則に当てはまる場合も、表示する理由は安定します。4つの入力は AsyncLocalStorage からの読み取りだけなので、スキーマ側が真偽値だけを使う場合は順序に依存しません。
 * フレームの条件は呼び出し経路で異なります。prepareTools() はエージェント向けなので !isTopLevelSession() も要求し、フレームがなければ拒否します。execute() は通常の起動経路でもあるため、最上位のセッションを許可します。
 */
export function spawnBlockReason(
  maxDepth: number,
): 'depth' | 'teammate' | 'fork' | null {
  if (!canSpawnNestedAgent(maxDepth)) return 'depth';
  if (isTeammate()) return 'teammate';
  if (isInForkExecution()) return 'fork';
  return null;
}
