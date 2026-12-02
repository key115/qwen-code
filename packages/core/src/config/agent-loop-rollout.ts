/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { createDebugLogger } from '../utils/debugLogger.js';

const debugLogger = createDebugLogger('AGENT_LOOP');

/**
 * The loop entry points whose model rounds and tool batches the shared
 * agent loop can run. Each surface resolves the loop switches on its own
 * so the rollout can open one surface at a time (#17045).
 *
 * 日本語
 * 共有エージェントループがモデルのラウンドやツールのバッチを実行できるループの入口。各入口は独立してスイッチを解決するため、一か所ずつ段階的に有効化できる（#17045）。
 */
export type AgentLoopSurface =
  | 'headless'
  | 'acp'
  | 'ink'
  | 'opentui'
  | 'agent-core'
  | 'speculation'
  | 'hosted';

export const AGENT_LOOP_SURFACES: readonly AgentLoopSurface[] = [
  'headless',
  'acp',
  'ink',
  'opentui',
  'agent-core',
  'speculation',
  'hosted',
];

// Each switch has its own default table so a rollout flip of the unified
// default for one surface cannot also flip the event-bus default. A rollout
// PR flips one entry of one table at a time; a surface whose entry is still
// false stays on its legacy loop unless the setting or the environment says
// otherwise.
//
// 日本語
// 各スイッチは別々の既定値テーブルを持ち、ある入口で共通ループを既定にしても
// イベントバスの既定値が一緒に切り替わらないようにする。
// 段階導入の PR では、一つのテーブルの一項目だけを変更する。まだ false の入口では、
// 明示設定または環境変数で切り替えない限り、
// 従来のループを使う。
export const UNIFIED_SURFACE_DEFAULTS: Record<AgentLoopSurface, boolean> = {
  headless: true,
  acp: true,
  ink: true,
  opentui: true,
  'agent-core': true,
  speculation: false,
  hosted: false,
};

export const EVENT_BUS_SURFACE_DEFAULTS: Record<AgentLoopSurface, boolean> = {
  headless: true,
  acp: false,
  ink: true,
  opentui: false,
  'agent-core': false,
  speculation: false,
  hosted: false,
};

function isSurface(name: string): name is AgentLoopSurface {
  return (AGENT_LOOP_SURFACES as readonly string[]).includes(name);
}

// The env value cannot change during a process, but the resolver runs on every
// model round / tool batch; warn once per distinct token so a typo does not
// append one identical line per round to the debug log.
//
// 日本語
// 同じプロセス内で環境変数の値は変わらないが、モデルの各ラウンドや
// ツールの各バッチで判定する。トークンごとに一度だけ警告し、
// 誤記で毎回同じ行がデバッグログに追加されないようにする。
const warnedTokens = new Set<string>();

/** Test hook: forget which tokens have already been warned about. （テスト用フック。どのトークンについて警告済みかの記録を消す。） */
export function resetAgentLoopEnvWarnings(): void {
  warnedTokens.clear();
}

function warnOnce(entry: string, message: string): void {
  if (warnedTokens.has(entry)) return;
  warnedTokens.add(entry);
  debugLogger.warn(message);
}

/**
 * Parses a loop-switch environment variable for one surface. `1` and `0`
 * force every surface on or off; a comma-separated list of
 * `<surface>[=0|=1]` tokens forces the named surfaces and leaves the rest
 * to the setting and the built-in default. Unknown or malformed tokens are
 * ignored, so a list written for a newer CLI cannot break an older one.
 * `variable` names the env var so an ignored token is attributed to the
 * switch it was written into, even when both switches share a typo.
 *
 * 日本語
 * 指定された入口について、ループ切り替え用の環境変数を解析する。`1` と `0` はすべての入口を強制的にオンまたはオフにする。`<surface>[=0|=1]` をカンマ区切りで指定すると、名前を挙げた入口だけを強制的に切り替え、残りは設定または組み込みの既定値に従う。不明または不正なトークンを無視するため、新版の CLI 向けの一覧で旧版が壊れない。`variable` は環境変数名であり、同じ誤記が二つのスイッチにあっても、どちらで無視したかを識別できる。
 */
export function resolveAgentLoopEnvOverride(
  value: string | undefined,
  surface: AgentLoopSurface,
  variable: string,
): boolean | undefined {
  if (value === undefined) return undefined;
  const trimmed = value.trim();
  if (trimmed === '') return undefined;
  if (trimmed === '1') return true;
  if (trimmed === '0') return false;
  for (const token of trimmed.split(',')) {
    const entry = token.trim();
    if (entry === '') continue;
    const eq = entry.indexOf('=');
    const name = eq === -1 ? entry : entry.slice(0, eq).trim();
    const flag = eq === -1 ? '1' : entry.slice(eq + 1).trim();
    if (!isSurface(name)) {
      warnOnce(
        `${variable}\u0000${entry}`,
        `ignoring unknown agent-loop surface token "${entry}" in ${variable}`,
      );
      continue;
    }
    if (name !== surface) continue;
    if (flag === '1') return true;
    if (flag === '0') return false;
    // Skip only the unparseable token; a later well-formed token for the same
    // surface still applies, and a lone malformed token leaves the surface to
    // the setting/default. The first well-formed token wins.
    //
    // 日本語
    // 解析できないトークンだけを飛ばす。同じ入口を指定した正しいトークンが後にあれば適用する。
    // 不正なトークンしかない入口は設定または既定値に従う。
    // 正しい形式の最初のトークンを優先する。
    warnOnce(
      `${variable}\u0000${entry}`,
      `ignoring malformed agent-loop token "${entry}" in ${variable}`,
    );
    continue;
  }
  return undefined;
}

/**
 * Resolves one loop switch for one surface: the environment override when
 * it addresses the surface, else the explicit setting when set, else the
 * surface's built-in default for that switch. The caller supplies the
 * per-switch default so the two switches cannot share a fallback table.
 *
 * 日本語
 * 一つの入口について、一つのループスイッチを解決する。対象名を含む環境変数の上書き、明示設定、そのスイッチでの入口固有の既定値の順に参照する。呼び出し元がスイッチごとの既定値を渡すため、二つのスイッチが同じフォールバック表を使うことはない。
 */
export function resolveAgentLoopSwitch(options: {
  env: string | undefined;
  setting: boolean | undefined;
  surface: AgentLoopSurface;
  surfaceDefault: boolean;
  variable: string;
}): boolean {
  const override = resolveAgentLoopEnvOverride(
    options.env,
    options.surface,
    options.variable,
  );
  if (override !== undefined) return override;
  if (options.setting !== undefined) return options.setting;
  return options.surfaceDefault;
}

/**
 * The loop path a surface resolves to: its own legacy loop, the shared agent
 * loop, or the event-bus kernel. Derived from the same two switches the
 * surface reads, so the reported path cannot drift from the path taken.
 *
 * 日本語
 * 入口が選んだループ経路。従来の専用ループ、共有エージェントループ、イベントバスカーネルのいずれか。その入口が使う二つのスイッチから導出するので、報告した経路と実際の経路が食い違わない。
 */
export type AgentLoopPath = 'legacy' | 'shared' | 'kernel';

const entryLogger = createDebugLogger('LOOP');

/**
 * Records the loop path a surface resolved to at its loop entry, including
 * the legacy path, which otherwise logs nothing. Most surfaces log once per
 * turn; ink and opentui read the switch per model round, so they log per
 * round. The wording is deliberately distinct from the shared-loop
 * round/batch markers the parity suites count, so this line cannot inflate
 * their counts.
 *
 * 日本語
 * ループに入る時点で、入口が選んだ経路を記録する。ほかにログを出さない従来の経路も記録する。多くの入口はターンごとに一度だが、Ink と OpenTUI はモデルのラウンドごとにスイッチを読むので毎ラウンド記録する。挙動比較テストが数える共有ループのラウンドやバッチのログとは別の文面を使い、その件数にこの行が混ざらないようにする。
 */
export function logAgentLoopEntry(
  config: { getAgentLoopPath?: (surface: AgentLoopSurface) => AgentLoopPath },
  surface: AgentLoopSurface,
): void {
  const path = config.getAgentLoopPath?.(surface);
  if (path === undefined) return;
  entryLogger.debug(`${surface} ${path}`);
}
