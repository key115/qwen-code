/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: chain.ts（チャット中の @メンション解決と、エージェント同士の
// 連鎖呼び出しの深さ・トークン予算の制御）の単体テスト。
// 本体は packages/cli/src/serve/session-agents/orchestrator.ts から呼ばれ、
// 投稿テキストからどのエージェント／スクワッドを起動するか、連鎖をどこで止めるかを決める。
// 連鎖の上限が無いとエージェント同士が互いにメンションし合って無限ループし、トークンを浪費するため、
// 深さ上限とトークン予算の 2 つのブレーキがある。
import { describe, expect, it } from 'vitest';
import type { WorkspaceAgent } from '../workspace-agents/types.js';
import {
  coalesceChainDepth,
  isWithinChainLimit,
  nextChainDepth,
  normalizeAgentChainLimit,
  resolveMentionTargets,
  resolveMentionTargetsWithSquads,
  isWithinTokenBudget,
  normalizeAgentTokenBudget,
} from './chain.js';
import type { SessionSquad } from './contract.js';

// 【補足】テスト用の WorkspaceAgent を作るヘルパー。`as WorkspaceAgent` は型アサーション
// （Java のキャストに似るが実行時チェックは無い）で、必須項目の一部を省略して組み立てている。
const agent = (id: string, name: string, extra: Partial<WorkspaceAgent> = {}) =>
  ({ id, name, createdAt: 1, ...extra }) as WorkspaceAgent;

// 【補足】テスト用のエージェント名簿。alice/bob は呼び出し可能、carol は無効化 (enabled: false)、
// dave は引退済み (retiredAt あり) で、呼び出し不能なケースの検証に使う。
const roster = [
  agent('ag_a', 'alice'),
  agent('ag_b', 'bob'),
  agent('ag_off', 'carol', { enabled: false }),
  agent('ag_gone', 'dave', { retiredAt: 5 }),
];

describe('resolveMentionTargets', () => {
  // 【補足】検証内容: メンションされた順にエージェントを返し、同じエージェントへの重複メンション
  // (@bob 2 回) は 1 回にまとめること。
  it('resolves addressable agents in mention order', () => {
    const targets = resolveMentionTargets('@bob then @alice and @bob', roster);
    expect(targets.agents.map((a) => a.id)).toEqual(['ag_b', 'ag_a']);
    expect(targets.selfMentioned).toBe(false);
  });

  // 【補足】検証内容: 無効化・引退済みエージェントは起動対象 (agents) に入れず、
  // unavailable に分けて返すこと（UI で「呼べません」と知らせるため）。
  it('separates disabled and retired agents', () => {
    const targets = resolveMentionTargets('@carol @dave @alice', roster);
    expect(targets.agents.map((a) => a.id)).toEqual(['ag_a']);
    expect(targets.unavailable.map((a) => a.id)).toEqual(['ag_off', 'ag_gone']);
  });

  // 【補足】検証内容: 投稿者自身 (第 3 引数の ag_a) へのメンションでは自分を起動せず、
  // selfMentioned フラグだけを立てること（自己呼び出しによる無限ループ防止）。
  it('does not trigger the author on a self-mention', () => {
    const targets = resolveMentionTargets('@alice @bob', roster, 'ag_a');
    expect(targets.agents.map((a) => a.id)).toEqual(['ag_b']);
    expect(targets.selfMentioned).toBe(true);
  });

  // 【補足】検証内容: `me@bob.dev` のようなメールアドレス中の @ をメンションと誤認しないこと。
  it('ignores email addresses', () => {
    expect(resolveMentionTargets('mail me@bob.dev', roster).agents).toEqual([]);
  });
});

// 【補足】連鎖の深さ (chainDepth) の計算と上限判定のテスト。人間の投稿は深さ 0、
// エージェントの投稿で起動される実行は投稿者の深さ + 1 になる。
describe('chain depth', () => {
  it('resets on a human post and adds one per agent hop', () => {
    expect(nextChainDepth({ kind: 'human' })).toBe(0);
    expect(nextChainDepth({ kind: 'agent', chainDepth: 0 })).toBe(1);
    expect(nextChainDepth({ kind: 'agent', chainDepth: 3 })).toBe(4);
  });

  // 【補足】検証内容: 上限 0 は無制限、上限 N なら深さ N までは許可し N + 1 は拒否すること。
  // `1_000` の `_` は数値リテラルの桁区切り（Java と同じ書き方）。
  it('treats 0 as unlimited and N as N hops', () => {
    expect(isWithinChainLimit(1_000, 0)).toBe(true);
    expect(isWithinChainLimit(2, 2)).toBe(true);
    expect(isWithinChainLimit(3, 2)).toBe(false);
  });

  // 【補足】検証内容: 設定値 experimental.agentChainLimit の正規化。負数・小数・文字列などの不正値は
  // 既定値 (DEFAULT_AGENT_CHAIN_LIMIT = 0、無制限) に戻すこと。
  it('normalizes the setting', () => {
    expect(normalizeAgentChainLimit(5)).toBe(5);
    expect(normalizeAgentChainLimit(0)).toBe(0);
    expect(normalizeAgentChainLimit(-1)).toBe(0);
    expect(normalizeAgentChainLimit(1.5)).toBe(0);
    expect(normalizeAgentChainLimit('8')).toBe(0);
  });

  // 【補足】検証内容: 待機中の run に別のきっかけ (trigger) がまとめられたとき、浅い方の深さを採用すること。
  // 人間の投稿 (深さ 0) が混ざれば連鎖はリセットされる。
  it('lets a human trigger reset a coalesced run', () => {
    expect(coalesceChainDepth(4, 0)).toBe(0);
    expect(coalesceChainDepth(1, 3)).toBe(1);
  });
});

// 【補足】エージェント連鎖全体で消費できるトークン予算 (experimental.agentTokenBudget) のテスト。
// 予算を使い切ると、エージェントは別のエージェントを起動できなくなる。
describe('agent token budget', () => {
  // 【補足】検証内容: 未設定・負数は既定の 100 万、0 は無制限としてそのまま、小数は切り捨てること。
  it('defaults to one million tokens and accepts 0 as unlimited', () => {
    expect(normalizeAgentTokenBudget(undefined)).toBe(1_000_000);
    expect(normalizeAgentTokenBudget(-5)).toBe(1_000_000);
    expect(normalizeAgentTokenBudget(0)).toBe(0);
    expect(normalizeAgentTokenBudget(2500.7)).toBe(2500);
  });

  // 【補足】検証内容: 消費量が予算に達した時点 (spent === budget) で false になること、予算 0 は常に true。
  it('stops agent hops once the budget is spent', () => {
    expect(isWithinTokenBudget(999_999, 1_000_000)).toBe(true);
    expect(isWithinTokenBudget(1_000_000, 1_000_000)).toBe(false);
    expect(isWithinTokenBudget(5_000_000, 0)).toBe(true);
  });
});

// 【補足】エージェントに加えて「スクワッド」（リーダー 1 名とメンバーからなるチーム）への
// @メンションも同時に解決する関数のテスト。orchestrator.ts が投稿受信時に呼ぶ実際の入口。
describe('resolveMentionTargetsWithSquads', () => {
  const squad = (
    id: string,
    name: string,
    leaderAgentId: string,
    extra: Partial<SessionSquad> = {},
  ): SessionSquad => ({
    id,
    name,
    leaderAgentId,
    members: [],
    createdAt: 1,
    updatedAt: 1,
    ...extra,
  });
  // 【補足】テスト用スクワッド: 有効 (reviewers)、リーダー無効 (night)、リーダー引退 (lost)、
  // スクワッド自体が引退 (old)、漢字名 (迁移组) のケースを用意している。
  const squads = [
    squad('sq_r', 'reviewers', 'ag_a'),
    squad('sq_off', 'night', 'ag_off'),
    squad('sq_lost', 'lost', 'ag_gone'),
    squad('sq_old', 'old', 'ag_a', { retiredAt: 3 }),
    squad('sq_han', '迁移组', 'ag_b'),
  ];
  const withHan = [...roster, agent('ag_h', '迁移')];

  // 【補足】検証内容: 1 回の走査でスクワッドとエージェントの両方を解決し、それぞれの出現順を保つこと。
  it('resolves squads and agents in one pass, keeping both orders', () => {
    const targets = resolveMentionTargetsWithSquads(
      '@reviewers please, and @bob',
      roster,
      squads,
    );
    expect(targets.squads.map((s) => s.id)).toEqual(['sq_r']);
    expect(targets.agents.map((a) => a.id)).toEqual(['ag_b']);
    expect(targets.unavailableSquads).toEqual([]);
  });

  // 【補足】検証内容: 起動できないスクワッドを理由付きで unavailableSquads に返すこと。
  // 理由は leader_disabled / leader_retired / retired の 3 種類。
  // `({ squad, reason }) => ...` は引数の分割代入（オブジェクトから必要なプロパティだけ取り出す）。
  it('reports retired squads and squads whose leader cannot run', () => {
    const targets = resolveMentionTargetsWithSquads(
      '@night @lost @old',
      roster,
      squads,
    );
    expect(targets.squads).toEqual([]);
    expect(
      targets.unavailableSquads.map(({ squad, reason }) => [squad.id, reason]),
    ).toEqual([
      ['sq_off', 'leader_disabled'],
      ['sq_lost', 'leader_retired'],
      ['sq_old', 'retired'],
    ]);
  });

  // 【補足】検証内容: 中国語のように単語の区切り（空白）が無いテキストでは、名前の前方一致が
  // 複数候補に当たり得る。「迁移组」と「迁移」の両方が候補になるとき、最長一致を優先すること。
  it('prefers the longest name across agents and squads', () => {
    const targets = resolveMentionTargetsWithSquads(
      '请@迁移组看一下',
      withHan,
      squads,
    );
    expect(targets.squads.map((s) => s.id)).toEqual(['sq_han']);
    expect(targets.agents).toEqual([]);
    const agentOnly = resolveMentionTargetsWithSquads(
      '请@迁移看一下',
      withHan,
      squads,
    );
    expect(agentOnly.agents.map((a) => a.id)).toEqual(['ag_h']);
    expect(agentOnly.squads).toEqual([]);
  });

  // 【補足】検証内容: スクワッド対応版でも自己メンションの無視は維持され、スクワッド名の綴り違い
  // (@reviewer) は unknown になること。また旧関数 resolveMentionTargets はスクワッド名を解決しない
  // （既存の呼び出し元の挙動を変えない）ことも確認する。
  it('keeps the old resolver unchanged and still ignores self-mentions', () => {
    const targets = resolveMentionTargetsWithSquads(
      '@alice @reviewer',
      roster,
      squads,
      'ag_a',
    );
    expect(targets.selfMentioned).toBe(true);
    expect(targets.agents).toEqual([]);
    // A near-miss of a squad name is an unknown mention, like an agent's.
    //
    // 日本語
    // チームの名前に似ていても一致しない場合は、エージェント名と同じく不明なメンションです。
    expect(targets.unknown).toEqual(['reviewer']);
    expect(resolveMentionTargets('@reviewers', roster).agents).toEqual([]);
  });
});
