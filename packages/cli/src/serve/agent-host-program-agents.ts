/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @fileoverview One workspace agent per program a joined Host offers.
 *
 * When a Host first reports an available program (session-multi-agent design §3.5 / decision 4),
 * the coordinator adds an agent named `<program>-<host name>` that runs that
 * program on that Host, unless the roster already has one for the pair. A
 * retired agent still counts, so deleting an auto-created agent sticks.
 * Agents and squads share one @-name space, so a name a squad holds gets a
 * suffix too.
 *
 * 日本語
 * 参加（join）した Host が提供するプログラムごとに、ワークスペースエージェントを 1 つ用意する。
 *
 * Host が初めて利用可能なプログラムを報告したとき（session-multi-agent 設計 §3.5 / 決定事項 4）、
 * コーディネーターはその Host 上でそのプログラムを実行する `<program>-<host 名>` という名前の
 * エージェントを追加する。ただし、その（Host, プログラム）の組に対するエージェントが既に名簿（roster）に
 * あれば追加しない。退役（retired）したエージェントも「存在する」とみなすため、自動作成された
 * エージェントを削除すればその削除は維持される（再作成されない）。
 * エージェントとスクワッド（squad）は 1 つの @-名前空間を共有するので、スクワッドが使っている名前と
 * 衝突する場合もサフィックスが付く。
 */

// 【補足】このファイルの役割: コーディネーター側で、Host のハートビートに含まれる利用可能プログラム
// （qwen / claude / codex など）から、自動的にワークスペースエージェントを登録する。
// 呼び出し元: packages/cli/src/serve/routes/agent-hosts.ts の createHostProgramAgentEnsurer()。
// 名簿の永続化は packages/core の squad-store.ts（updateWorkspaceAgentsWithSquads）が担う。

import type { SessionSquad } from '@qwen-code/qwen-code-core/agents/session-agents/contract.js';
import { updateWorkspaceAgentsWithSquads } from '@qwen-code/qwen-code-core/agents/session-agents/squad-store.js';
import {
  generateAgentId,
  isValidAgentName,
} from '@qwen-code/qwen-code-core/agents/workspace-agents/store.js';
import {
  hostAvailablePrograms,
  type AgentHostView,
  type AgentProgram,
  type WorkspaceAgent,
} from '@qwen-code/qwen-code-core/agents/workspace-agents/types.js';

const MAX_AGENT_NAME = 48;

/** `[A-Za-z0-9_-]` only: agent names cannot hold `@` or `.`. （`[A-Za-z0-9_-]` のみに制限する: エージェント名には `@` や `.` を含められない） */
// 【補足】許可外の文字列を `-` に置換 → 連続する `-` を 1 つに → 先頭・末尾の `-`/`_` を除去。
// 結果が空文字なら `'host'` を使う（`||` は空文字を偽とみなすため）。
export function sanitizeHostNameForAgent(name: string): string {
  const cleaned = name
    .replace(/[^A-Za-z0-9_-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '');
  return cleaned || 'host';
}

function hasAgentFor(
  agents: readonly WorkspaceAgent[],
  hostId: string,
  program: AgentProgram,
): boolean {
  return agents.some(
    (agent) =>
      agent.execution?.mode === 'managed-host' &&
      agent.execution.hostIds.includes(hostId) &&
      // No provider means "the host's default", which is qwen when offered
      // (`programForAgent` in the orchestrator).
      // provider 未指定は「Host のデフォルト」を意味し、qwen が提供されていれば qwen になる
      // （オーケストレーターの `programForAgent` と同じ規則）。
      (agent.execution.provider ?? 'qwen') === program,
  );
}

/** A free name for `base`, or undefined if 99 suffixes are all taken. （`base` に対する未使用の名前。サフィックス 99 個がすべて使用済みなら undefined） */
// 【補足】まず `base`（48 文字に切り詰め）をそのまま試し、使えなければ `-2`〜`-99` を付けて試す。
// 大文字小文字を区別せずに重複判定する。
function uniqueAgentName(
  base: string,
  agents: readonly WorkspaceAgent[],
  squads: ReadonlyArray<Pick<SessionSquad, 'name'>>,
): string | undefined {
  // Retired agents and squads keep their names (the create route refuses
  // them too).
  // 退役したエージェントとスクワッドも名前を保持し続ける（作成ルートもそれらの名前を拒否する）。
  const taken = new Set(
    [...agents, ...squads].map((entry) => entry.name.toLowerCase()),
  );
  const trimmed = base.slice(0, MAX_AGENT_NAME).replace(/[-_]+$/, '');
  if (isValidAgentName(trimmed) && !taken.has(trimmed.toLowerCase())) {
    return trimmed;
  }
  for (let n = 2; n < 100; n += 1) {
    const suffix = `-${n}`;
    const candidate = `${base
      .slice(0, MAX_AGENT_NAME - suffix.length)
      .replace(/[-_]+$/, '')}${suffix}`;
    if (isValidAgentName(candidate) && !taken.has(candidate.toLowerCase())) {
      return candidate;
    }
  }
  return undefined;
}

/**
 * The agents to add for `programs` on `host`, given the current roster and
 * squads. Pure, so the naming rules are testable without a store.
 *
 * 日本語
 * 現在の名簿とスクワッドを踏まえ、`host` 上の `programs` に対して追加すべきエージェントを返す。
 * 副作用のない純粋関数なので、命名規則をストア無しでテストできる。
 *
 * 【補足】ループ内で `[...agents, ...added]` を毎回作るのは、同じ呼び出し内で追加済みの候補とも
 * 名前・重複判定を行うため。`options.now` / `options.newId` はテストで時刻と ID を固定するための注入口。
 */
export function planHostProgramAgents(
  agents: readonly WorkspaceAgent[],
  host: Pick<AgentHostView, 'id' | 'name'>,
  programs: readonly AgentProgram[],
  options: {
    now?: number;
    newId?: () => string;
    squads?: ReadonlyArray<Pick<SessionSquad, 'name'>>;
  } = {},
): WorkspaceAgent[] {
  const added: WorkspaceAgent[] = [];
  const hostPart = sanitizeHostNameForAgent(host.name);
  for (const program of programs) {
    const roster = [...agents, ...added];
    if (hasAgentFor(roster, host.id, program)) continue;
    const name = uniqueAgentName(
      `${program}-${hostPart}`,
      roster,
      options.squads ?? [],
    );
    if (!name) continue;
    added.push({
      id: (options.newId ?? generateAgentId)(),
      name,
      createdAt: options.now ?? Date.now(),
      execution: {
        mode: 'managed-host',
        hostIds: [host.id],
        provider: program,
      },
    });
  }
  return added;
}

/**
 * Remembers, per (workspace, host), which programs were already ensured, so
 * the roster transaction runs only when a Host reports a new program — not on
 * every 5 s heartbeat.
 *
 * 日本語
 * （ワークスペース, Host）ごとに「既に確保済みのプログラム」を記憶し、名簿のトランザクションが
 * Host が新しいプログラムを報告したときだけ走るようにする（5 秒ごとのハートビートの度には走らせない）。
 *
 * 【補足】戻り値はクロージャ（closure）で、`ensured` Map をプロセス内メモリに保持する。
 * キーは `workspaceCwd + '\0' + hostId`（NUL 区切りでパスと ID の連結が曖昧にならないようにする）。
 * `update` 引数はテストでストアを差し替えるためのもので、`typeof updateWorkspaceAgentsWithSquads`
 * で関数の型をそのまま再利用している。
 * update が例外を投げた場合は known に記録されないため、次のハートビートで再試行される。
 */
export function createHostProgramAgentEnsurer(
  update: typeof updateWorkspaceAgentsWithSquads = updateWorkspaceAgentsWithSquads,
): (workspaceCwd: string, host: AgentHostView) => Promise<WorkspaceAgent[]> {
  const ensured = new Map<string, Set<AgentProgram>>();
  return async (workspaceCwd, host) => {
    const key = `${workspaceCwd}\0${host.id}`;
    const known = ensured.get(key) ?? new Set<AgentProgram>();
    const missing = hostAvailablePrograms(host).filter(
      (program) => !known.has(program),
    );
    if (missing.length === 0) return [];
    let added: WorkspaceAgent[] = [];
    await update(workspaceCwd, (agents, squads) => {
      added = planHostProgramAgents(agents, host, missing, { squads });
      return added.length > 0 ? [...agents, ...added] : agents;
    });
    for (const program of missing) known.add(program);
    ensured.set(key, known);
    return added;
  };
}
