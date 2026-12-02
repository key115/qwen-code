/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 *
 * 日本語
 * メンションの振り分けと、エージェント同士の呼び出しの連鎖を管理します。
 * 投稿でどのエージェントを起動するか、互いの呼び出しを何段まで認めるかを決めます。ユーザーの投稿で深さを 0 に戻し、エージェントの投稿が別のエージェントを起動すると一段深くなります。一緒に処理して同時起動の件数を抑えても、二つのエージェントが交互に互いをメンションする連鎖は止まりません。一段ごとに実行コストがかかるので、任意の上限を設けます。
 * @fileoverview Mention routing and agent-to-agent chain accounting.
 *
 * Who a post wakes, and how deep a chain of agents waking each other may go.
 * A post by the person resets the chain to 0; every post by an agent that
 * wakes another agent is one hop deeper. Coalescing bounds fan-out but not
 * two agents @-ing each other back and forth, and every hop is a paid run,
 * hence the (optional) limit.
 */

import { parseMentions } from '../workspace-agents/mentions.js';
import { isAgentAddressable } from '../workspace-agents/store.js';
import type { WorkspaceAgent } from '../workspace-agents/types.js';
import {
  DEFAULT_AGENT_CHAIN_LIMIT,
  DEFAULT_AGENT_TOKEN_BUDGET,
  type SessionSquad,
  type SessionSquadLeaderIssue,
} from './contract.js';
import { squadLeaderIssue } from './squad-store.js';

export interface MentionTargets {
  /** Addressable agents to start, in first-mention order, deduplicated. （起動可能なエージェントを最初にメンションされた順に並べ、重複を除きます。） */
  agents: WorkspaceAgent[];
  /** Mentioned agents that are disabled or retired. （メンションされたエージェントのうち、無効または廃止済みのものです。） */
  unavailable: WorkspaceAgent[];
  /** Near-miss `@tokens` that matched no agent (likely typos). （エージェントに一致しなかった @ 付きの語です。入力ミスの可能性があります。） */
  unknown: string[];
  /** True when the author mentioned itself (ignored: it does not trigger). （投稿者が自分自身をメンションした場合は true です。自己メンションでは起動しません。） */
  selfMentioned: boolean;
}

/**
 * Resolves the `@name` tokens in `text` to the agents a post should wake.
 *
 * `authorAgentId` is set when an agent wrote the text; its own mention never
 * triggers it (an agent signing "— @me" must not loop on itself).
 *
 * 日本語
 * text 内の @name を解決し、投稿によって起動するエージェントを決めます。
 * エージェント自身が書いたテキストには authorAgentId を設定します。自分自身へのメンションでは起動しません。署名に自分の @name を入れたときにループしないためです。
 */
export function resolveMentionTargets(
  text: string,
  roster: readonly WorkspaceAgent[],
  authorAgentId?: string,
): MentionTargets {
  const parsed = parseMentions(text, roster);
  const byId = new Map(roster.map((agent) => [agent.id, agent]));
  const agents: WorkspaceAgent[] = [];
  const unavailable: WorkspaceAgent[] = [];
  let selfMentioned = false;
  for (const id of parsed.ids) {
    const agent = byId.get(id);
    if (!agent) continue;
    if (authorAgentId !== undefined && id === authorAgentId) {
      selfMentioned = true;
      continue;
    }
    if (isAgentAddressable(agent)) agents.push(agent);
    else unavailable.push(agent);
  }
  return { agents, unavailable, unknown: parsed.unknown, selfMentioned };
}

/** A mentioned squad that cannot be started. （メンションされたものの、起動できないチームです。） */
export interface UnavailableSquadTarget {
  squad: SessionSquad;
  reason: 'retired' | `leader_${SessionSquadLeaderIssue}`;
}

export interface MentionTargetsWithSquads extends MentionTargets {
  /** Squads to engage (each runs its leader in squad mode), in mention order. （メンション順に並べた、呼び出すチームです。それぞれのリーダーをチームモードで起動します。） */
  squads: SessionSquad[];
  /** Mentioned squads that are retired or whose leader cannot run. （メンションされたチームのうち、廃止済みか、リーダーが実行できないものです。） */
  unavailableSquads: UnavailableSquadTarget[];
}

/** Prefix that keeps squad ids apart from agent ids in one parse. （一回の解析でチームの ID とエージェントの ID を区別するための接頭辞です。） */
const SQUAD_TOKEN_ID_PREFIX = 'squad\u0000';

/**
 * {@link resolveMentionTargets}, plus `@squadName`. Squads and agents share
 * one namespace (the squad store refuses a squad named like an agent), so
 * both are parsed in one pass and the longest-name rule applies across them;
 * should an agent and a squad still share a name, the agent wins.
 *
 * 日本語
 * resolveMentionTargets に加え、@squadName を解決します。チームとエージェントは名前空間を共有し、チームストアはエージェントと同じ名前を拒否します。両方を一回で解析し、両方の候補から最も長く一致する名前を採用します。それでも同名が存在する場合は、エージェントを優先します。
 */
export function resolveMentionTargetsWithSquads(
  text: string,
  roster: readonly WorkspaceAgent[],
  squads: readonly SessionSquad[],
  authorAgentId?: string,
): MentionTargetsWithSquads {
  const squadEntries: WorkspaceAgent[] = squads.map((squad) => ({
    id: `${SQUAD_TOKEN_ID_PREFIX}${squad.id}`,
    name: squad.name,
    createdAt: squad.createdAt,
  }));
  const parsed = parseMentions(text, [...roster, ...squadEntries]);
  // Only agents the combined parse picked: "@迁移组" names the squad 迁移组,
  // not an agent 迁移 followed by more Han text.
  //
  // 日本語
  // 両方を合わせた解析が選んだエージェントだけを対象にします。
  // 「@迁移组」はチームの「迁移组」を指し、エージェントの「迁移」に漢字が続く表記とは扱いません。
  const picked = new Set(parsed.ids);
  const agentTargets = resolveMentionTargets(
    text,
    roster.filter((agent) => picked.has(agent.id)),
    authorAgentId,
  );
  const byId = new Map(squads.map((squad) => [squad.id, squad]));
  const engaged: SessionSquad[] = [];
  const unavailableSquads: UnavailableSquadTarget[] = [];
  for (const id of parsed.ids) {
    if (!id.startsWith(SQUAD_TOKEN_ID_PREFIX)) continue;
    const squad = byId.get(id.slice(SQUAD_TOKEN_ID_PREFIX.length));
    if (!squad) continue;
    if (squad.retiredAt !== undefined) {
      unavailableSquads.push({ squad, reason: 'retired' });
      continue;
    }
    const issue = squadLeaderIssue(squad, roster);
    if (issue) {
      unavailableSquads.push({ squad, reason: `leader_${issue}` });
      continue;
    }
    engaged.push(squad);
  }
  return {
    ...agentTargets,
    // A typo is only "unknown" when it matches neither an agent nor a squad.
    //
    // 日本語
    // エージェントにもチームにも一致しない入力だけを「不明」とします。
    unknown: parsed.unknown,
    squads: engaged,
    unavailableSquads,
  };
}

/** Who wrote the post that triggers a run. （実行のきっかけになった投稿を書いた主体です。） */
export type ChainTrigger =
  | { kind: 'human' }
  | { kind: 'agent'; chainDepth: number };

/** Depth of the runs a post starts: 0 for a person, author's depth + 1 for an agent. （投稿が開始する実行の深さです。ユーザーの場合は 0、エージェントの場合は投稿者の深さに 1 を加えます。） */
export function nextChainDepth(trigger: ChainTrigger): number {
  return trigger.kind === 'human' ? 0 : Math.max(0, trigger.chainDepth) + 1;
}

/**
 * Whether a run at `chainDepth` may start under `limit`. 0 (or anything not
 * a positive integer) means unlimited. A limit of N allows N agent-to-agent
 * hops: depths 0..N run, N + 1 does not.
 *
 * 日本語
 * chainDepth の実行を limit の下で開始できるか確認します。0 または正の整数でない値は無制限を表します。上限 N ならエージェント間の呼び出しを N 段まで認め、深さ 0～N を実行し、N + 1 は実行しません。
 */
export function isWithinChainLimit(chainDepth: number, limit: number): boolean {
  if (!Number.isInteger(limit) || limit <= 0) return true;
  return chainDepth <= limit;
}

/**
 * Reads the `experimental.agentChainLimit` setting. A non-integer or negative
 * value falls back to the default rather than to "no agents may chain".
 *
 * 日本語
 * experimental.agentChainLimit の設定を読みます。整数でないか負の場合は、連鎖をすべて禁止せず、既定値に戻ります。
 */
export function normalizeAgentChainLimit(raw: unknown): number {
  return typeof raw === 'number' && Number.isInteger(raw) && raw >= 0
    ? raw
    : DEFAULT_AGENT_CHAIN_LIMIT;
}

/**
 * Depth of a queued run after another trigger is coalesced into it. A
 * person's post among the triggers resets the chain, so the shallower wins.
 *
 * 日本語
 * 待ち行列にある実行へ別の起動理由をまとめた後の深さです。起動理由にユーザーの投稿があれば連鎖をリセットするので、浅い方の深さを採用します。
 */
export function coalesceChainDepth(current: number, incoming: number): number {
  return Math.min(current, incoming);
}

/** `experimental.agentTokenBudget`: a non-negative integer, default 1M. （experimental.agentTokenBudget の値です。0 以上の整数で、既定は 100 万です。） */
export function normalizeAgentTokenBudget(raw: unknown): number {
  return typeof raw === 'number' && Number.isFinite(raw) && raw >= 0
    ? Math.floor(raw)
    : DEFAULT_AGENT_TOKEN_BUDGET;
}

/** Whether agents may still wake other agents. 0 means unlimited. （エージェントが引き続き別のエージェントを起動できるかどうかです。0 は無制限です。） */
export function isWithinTokenBudget(spent: number, budget: number): boolean {
  return budget === 0 || spent < budget;
}
