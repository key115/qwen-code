/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: squad-store.ts（スクワッド＝リーダー 1 名とメンバーからなるエージェントの
// チーム定義を、agents.json の隣の squads.json に永続化するストア）の単体テスト。
// 作成・更新・引退 (retire) の各操作のバリデーション（名前の衝突、リーダー／メンバーの有効性）、
// エージェント名簿との整合（消えたメンバーの除去、リーダーの問題の表示）、ロック共有、壊れたファイルの拒否を検証する。
// 本体の主な利用者: packages/cli/src/serve/routes/session-agent-squads.ts（作成・更新・引退の API）、
// packages/cli/src/serve/session-agents/orchestrator.ts（readSquads）。
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { Storage } from '../../config/storage.js';
import {
  readWorkspaceAgents,
  updateWorkspaceAgents,
} from '../workspace-agents/store.js';
import type { WorkspaceAgent } from '../workspace-agents/types.js';
import {
  SquadStoreError,
  createSquad,
  getSquadsFilePath,
  listSquadViews,
  parseSquadsFile,
  pruneSquadMembers,
  readSquads,
  retireSquad,
  squadLeaderIssue,
  updateSquad,
  updateWorkspaceAgentsWithSquads,
} from './squad-store.js';
import type { SessionSquad } from './contract.js';

// 【補足】テスト用の WorkspaceAgent を作るヘルパー（型アサーション `as` で必須項目の一部を省略）。
const agent = (id: string, name: string, extra: Partial<WorkspaceAgent> = {}) =>
  ({ id, name, createdAt: 1, ...extra }) as WorkspaceAgent;

// 【補足】名簿: lead（リーダー候補）、alice/bob（メンバー）、paused（無効化中）、gone（引退済み）。
const roster = [
  agent('ag_lead', 'lead'),
  agent('ag_a', 'alice'),
  agent('ag_b', 'bob'),
  agent('ag_off', 'paused', { enabled: false }),
  agent('ag_gone', 'gone', { retiredAt: 5 }),
];

describe('squad store', () => {
  let runtimeDir: string;
  let projectRoot: string;

  // 【補足】一時ディレクトリをランタイム基準ディレクトリにし、エージェント名簿 (agents.json) を
  // 事前に書き込んでおく。スクワッドの検証は名簿を参照するため。
  beforeEach(async () => {
    runtimeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'squads-'));
    projectRoot = path.join(runtimeDir, 'project');
    Storage.setRuntimeBaseDir(runtimeDir);
    await updateWorkspaceAgents(projectRoot, () => [...roster]);
  });

  afterEach(async () => {
    Storage.setRuntimeBaseDir(null);
    await fs.rm(runtimeDir, { recursive: true, force: true });
  });

  // 【補足】既定の入力 (name: review、リーダー lead、メンバー alice/bob) でスクワッドを作るヘルパー。
  // extra で項目を差し替えて不正入力のケースを作る。`Record<string, unknown>` は任意キーのオブジェクト型。
  const create = (extra: Record<string, unknown> = {}) =>
    createSquad(projectRoot, {
      name: 'review',
      leaderAgentId: 'ag_lead',
      members: [{ agentId: 'ag_a', role: 'reads diffs' }, { agentId: 'ag_b' }],
      ...extra,
    });

  // 【補足】Promise が SquadStoreError で reject されることを確認し、そのエラーを返すヘルパー。
  // `promise.then(成功時, 失敗時)` で成功を undefined に、失敗をエラー値に変換して検査している。
  // 戻り値の code（invalid_name 等）や status（HTTP ステータス 409/404）を各テストで検証する。
  async function refusal(promise: Promise<unknown>) {
    const error = await promise.then(
      () => undefined,
      (caught: unknown) => caught,
    );
    expect(error).toBeInstanceOf(SquadStoreError);
    return error as SquadStoreError;
  }

  // 【補足】検証内容: 作成結果にリーダー名・メンバー名が名簿から解決されて付くこと、description の前後空白が
  // 除かれ空の instructions は保存されないこと、ID が sq_ で始まること、ファイル名が squads.json で
  // 権限が 0600 であること。
  it('creates a squad next to agents.json, 0600, with names resolved', async () => {
    const squad = await create({ description: ' Reviews ', instructions: '' });
    expect(squad).toMatchObject({
      name: 'review',
      description: 'Reviews',
      leaderAgentId: 'ag_lead',
      leaderName: 'lead',
      members: [
        { agentId: 'ag_a', role: 'reads diffs', name: 'alice' },
        { agentId: 'ag_b', name: 'bob' },
      ],
    });
    expect(squad.id).toMatch(/^sq_/);
    expect(squad).not.toHaveProperty('instructions');
    expect(squad).not.toHaveProperty('leaderIssue');
    const filePath = getSquadsFilePath(projectRoot);
    expect(path.basename(filePath)).toBe('squads.json');
    if (process.platform !== 'win32') {
      expect((await fs.stat(filePath)).mode & 0o777).toBe(0o600);
    }
    expect(await readSquads(projectRoot)).toHaveLength(1);
  });

  // 【補足】検証内容: @ や . を含む名前は invalid_name（@メンション解決と衝突するため）。
  // エージェント名・既存スクワッド名と（大文字小文字を無視して）重なる名前は name_taken / 409 で拒否すること。
  // メンションの宛先が曖昧にならないよう、エージェントとスクワッドは同じ名前空間を共有している。
  it('refuses names with @ or ., and names taken by an agent or a squad', async () => {
    expect((await refusal(create({ name: 'a.b' }))).code).toBe('invalid_name');
    expect((await refusal(create({ name: '@x' }))).code).toBe('invalid_name');
    // Case-insensitive, retired agents included.
    //
    // 日本語
    // 大文字と小文字を区別せず、廃止済みのエージェントも含めます。
    expect((await refusal(create({ name: 'Alice' }))).status).toBe(409);
    expect((await refusal(create({ name: 'gone' }))).code).toBe('name_taken');
    await create();
    expect((await refusal(create({ name: 'REVIEW' }))).code).toBe('name_taken');
  });

  // 【補足】検証内容: リーダーが無効化・引退済み・存在しない・未指定のいずれでも invalid_leader で拒否すること。
  it('requires an enabled, unretired leader', async () => {
    for (const leaderAgentId of ['ag_off', 'ag_gone', 'ag_nobody', undefined]) {
      expect((await refusal(create({ leaderAgentId }))).code).toBe(
        'invalid_leader',
      );
    }
  });

  // 【補足】検証内容: メンバーの重複・引退済みメンバーは invalid_members。メンバー 0 人は許可。
  // 無効化中のエージェントやリーダー自身をメンバーに含めることは許可され、指定順が保たれること。
  it('requires distinct, existing, unretired members; the leader is optional', async () => {
    expect(
      (
        await refusal(
          create({ members: [{ agentId: 'ag_a' }, { agentId: 'ag_a' }] }),
        )
      ).code,
    ).toBe('invalid_members');
    expect(
      (await refusal(create({ members: [{ agentId: 'ag_gone' }] }))).code,
    ).toBe('invalid_members');
    const squad = await create({ members: [] });
    expect(squad.members).toEqual([]);
    // A paused agent may still be a member.
    //
    // 日本語
    // 一時停止中のエージェントもメンバーにできます。
    const withPaused = await create({
      name: 'second',
      members: [{ agentId: 'ag_off' }, { agentId: 'ag_lead' }],
    });
    expect(withPaused.members.map((member) => member.agentId)).toEqual([
      'ag_off',
      'ag_lead',
    ]);
  });

  // 【補足】検証内容: updateSquad で各項目を更新でき、null を渡すとその項目を削除すること。
  // 改名時もエージェント名との衝突は拒否、自分自身の名前（大文字小文字違い）への改名は許可、
  // 存在しない ID は 404 になること。
  it('updates fields, clears text with null, and keeps the name rule on rename', async () => {
    const squad = await create({ description: 'd', instructions: 'i' });
    const updated = await updateSquad(projectRoot, squad.id, {
      description: null,
      instructions: 'Ship small PRs.',
      leaderAgentId: 'ag_a',
      members: [{ agentId: 'ag_b', role: 'tests' }],
    });
    expect(updated).toMatchObject({
      instructions: 'Ship small PRs.',
      leaderAgentId: 'ag_a',
      members: [{ agentId: 'ag_b', role: 'tests', name: 'bob' }],
    });
    expect(updated).not.toHaveProperty('description');
    expect(
      (await refusal(updateSquad(projectRoot, squad.id, { name: 'bob' }))).code,
    ).toBe('name_taken');
    // Renaming to its own name (any case) is not a clash with itself.
    //
    // 日本語
    // 自分と同じ名前への変更は、大文字小文字の違いにかかわらず、自分自身とは衝突しません。
    await expect(
      updateSquad(projectRoot, squad.id, { name: 'Review' }),
    ).resolves.toMatchObject({ name: 'Review' });
    expect(
      (await refusal(updateSquad(projectRoot, 'sq_nope', {}))).status,
    ).toBe(404);
  });

  // 【補足】検証内容: 引退 (retire) は冪等（2 回目は最初の retiredAt を保持）で、引退後の編集は
  // squad_retired で拒否、引退したスクワッドの名前も引き続き使用済み扱いになること
  // （過去の会話中の @メンションが別のスクワッドを指してしまうのを防ぐ）。
  it('retires idempotently and refuses edits after', async () => {
    const squad = await create();
    const retired = await retireSquad(projectRoot, squad.id, 42);
    expect(retired.retiredAt).toBe(42);
    expect((await retireSquad(projectRoot, squad.id, 99)).retiredAt).toBe(42);
    expect(
      (await refusal(updateSquad(projectRoot, squad.id, { name: 'x' }))).code,
    ).toBe('squad_retired');
    // The name stays taken.
    //
    // 日本語
    // 名前は引き続き使用済みとして扱います。
    expect((await refusal(create())).code).toBe('name_taken');
  });

  // 【補足】検証内容: 名簿から消えたメンバー (bob) は表示時に除外され、引退したリーダーは
  // leaderIssue: 'retired' として示されること。スクワッド自体は削除されず、新しいリーダーを設定すると
  // 問題が解消し、その書き込みでファイル上からも消えたメンバーが取り除かれること。
  it('drops members that disappear and flags a leader that cannot lead', async () => {
    const squad = await create();
    await updateWorkspaceAgents(projectRoot, (agents) =>
      agents
        .filter((candidate) => candidate.id !== 'ag_b')
        .map((candidate) =>
          candidate.id === 'ag_lead'
            ? { ...candidate, retiredAt: 9 }
            : candidate,
        ),
    );
    const [view] = await listSquadViews(projectRoot);
    expect(view).toMatchObject({
      id: squad.id,
      leaderIssue: 'retired',
      members: [{ agentId: 'ag_a' }],
    });
    // Kept, not deleted; a write heals the file and a new leader fixes it.
    //
    // 日本語
    // チームは削除せず残します。書き込みでファイルを整え、新しいリーダーを選べば使えるようになります。
    const fixed = await updateSquad(projectRoot, squad.id, {
      leaderAgentId: 'ag_a',
    });
    expect(fixed).not.toHaveProperty('leaderIssue');
    const raw = parseSquadsFile(
      JSON.parse(await fs.readFile(getSquadsFilePath(projectRoot), 'utf-8')),
    );
    expect(raw.squads[0]!.members).toEqual([
      { agentId: 'ag_a', role: 'reads diffs' },
    ]);
  });

  // 【補足】検証内容: updateWorkspaceAgentsWithSquads が、エージェント名簿の更新コールバックに
  // 同じワークスペースロック下で読んだスクワッド一覧を渡すこと。これによりエージェント追加時に
  // スクワッド名との衝突を競合なく検査できる。squads.json が無い場合は空配列として渡ること。
  // `.at(-1)` は配列の末尾要素を取る（負のインデックスは末尾から数える）。
  it('hands an agent roster write the squads read under the same lock', async () => {
    await create();
    const next = await updateWorkspaceAgentsWithSquads(
      projectRoot,
      (agents, squads) => {
        expect(squads.map((squad) => squad.name)).toEqual(['review']);
        return squads.some((squad) => squad.name === 'review')
          ? agents
          : [...agents, agent('ag_new', 'review')];
      },
    );
    expect(next.map((entry) => entry.id)).not.toContain('ag_new');
    // No squads file yet reads as none.
    //
    // 日本語
    // チームのファイルがまだなければ、チームなしとして読み取ります。
    await fs.rm(getSquadsFilePath(projectRoot));
    await updateWorkspaceAgentsWithSquads(projectRoot, (agents, squads) => {
      expect(squads).toEqual([]);
      return [...agents, agent('ag_new', 'review')];
    });
    expect((await readWorkspaceAgents(projectRoot)).at(-1)?.name).toBe(
      'review',
    );
  });

  // 【補足】検証内容: 未知のスキーマバージョンや JSON として壊れたファイルは、空扱いせずエラーにすること。
  // 空扱いで上書きすると既存のスクワッド定義が全部失われるため。
  it('refuses a malformed file instead of reading it as empty', async () => {
    await create();
    await fs.writeFile(getSquadsFilePath(projectRoot), '{"schemaVersion":2}');
    await expect(readSquads(projectRoot)).rejects.toThrow(/schema version/);
    await fs.writeFile(getSquadsFilePath(projectRoot), 'not json');
    await expect(readSquads(projectRoot)).rejects.toThrow(/Malformed JSON/);
  });
});

// 【補足】ファイル I/O を伴わない純粋なヘルパー関数のテスト。
describe('squad helpers', () => {
  const squad: SessionSquad = {
    id: 'sq_1',
    name: 'review',
    leaderAgentId: 'ag_lead',
    members: [{ agentId: 'ag_a' }, { agentId: 'ag_gone' }, { agentId: 'ag_x' }],
    createdAt: 1,
    updatedAt: 1,
  };

  // 【補足】検証内容: squadLeaderIssue がリーダーの問題を disabled / retired / missing で返し、
  // 問題が無ければ undefined を返すこと。
  it('names why a leader cannot lead', () => {
    expect(squadLeaderIssue(squad, roster)).toBeUndefined();
    expect(squadLeaderIssue({ leaderAgentId: 'ag_off' }, roster)).toBe(
      'disabled',
    );
    expect(squadLeaderIssue({ leaderAgentId: 'ag_gone' }, roster)).toBe(
      'retired',
    );
    expect(squadLeaderIssue({ leaderAgentId: 'ag_x' }, roster)).toBe('missing');
  });

  // 【補足】検証内容: pruneSquadMembers が引退済み・名簿に無いメンバーだけを除去すること。
  it('prunes retired and missing members only', () => {
    expect(pruneSquadMembers(squad, roster).members).toEqual([
      { agentId: 'ag_a' },
    ]);
  });
});
