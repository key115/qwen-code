/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: agent-host-program-agents.ts のテスト。
// コーディネーターに参加した Host が「qwen / claude / codex などのプログラムが使える」と報告したとき、
// プログラムごとに `<program>-<host 名>` というワークスペースエージェントを自動登録する処理を検証する。
// - planHostProgramAgents: 追加すべきエージェントを計算する純粋関数（名前の決定、重複スキップ）
// - createHostProgramAgentEnsurer: 名簿（roster）の更新を必要なときだけ行うラッパー
// 本番の呼び出し元は packages/cli/src/serve/routes/agent-hosts.ts。

import { describe, expect, it, vi } from 'vitest';
import type { SessionSquad } from '@qwen-code/qwen-code-core/agents/session-agents/contract.js';
import type {
  AgentHostView,
  WorkspaceAgent,
} from '@qwen-code/qwen-code-core/agents/workspace-agents/types.js';
import {
  createHostProgramAgentEnsurer,
  planHostProgramAgents,
  sanitizeHostNameForAgent,
} from './agent-host-program-agents.js';

// 【補足】テスト共通の入力。Host 名には `'` と `.` を含めて、エージェント名用のサニタイズを確認できるようにしている。
// options の now（作成時刻）と newId（ID 生成）を差し替えることで、結果を決定的（毎回同じ）にしている。
const host = { id: 'host_1', name: "Jin's MacBook.local" };
let ids = 0;
const options = { now: 5, newId: () => `ag_${++ids}` };

describe('planHostProgramAgents', () => {
  // 【補足】エージェント名は @-メンション（`@claude-...`）で使われるため `@` や `.` を含められない。
  // Host 名を `[A-Za-z0-9_-]` のみにサニタイズし、記号だけの名前は 'host' に置き換えること、
  // そして各プログラムについて managed-host モード・その Host ID・provider を持つエージェントが作られることを確認する。
  it('names one agent per program after the host, without @ or .', () => {
    expect(sanitizeHostNameForAgent("Jin's MacBook.local")).toBe(
      'Jin-s-MacBook-local',
    );
    expect(sanitizeHostNameForAgent('...')).toBe('host');

    const added = planHostProgramAgents([], host, ['claude', 'codex'], options);

    expect(added.map((agent) => agent.name)).toEqual([
      'claude-Jin-s-MacBook-local',
      'codex-Jin-s-MacBook-local',
    ]);
    expect(added[0]).toMatchObject({
      createdAt: 5,
      execution: {
        mode: 'managed-host',
        hostIds: ['host_1'],
        provider: 'claude',
      },
    });
  });

  // 【補足】既にその Host 上で同じプログラムを動かすエージェントがあれば追加しないこと。
  // - 退役（retiredAt あり）した claude エージェントも「存在する」とみなす
  //   → ユーザーが自動作成エージェントを削除しても、次のハートビートで復活しないようにするため
  // - provider 未指定のエージェントは Host のデフォルト（qwen）を動かすものとみなす
  it('skips a program that already has an agent on this host, retired or not', () => {
    const existing: WorkspaceAgent[] = [
      {
        id: 'ag_old',
        name: 'my-claude',
        createdAt: 1,
        retiredAt: 2,
        execution: {
          mode: 'managed-host',
          hostIds: ['host_1'],
          provider: 'claude',
        },
      },
      {
        id: 'ag_default',
        name: 'remote',
        createdAt: 1,
        // No provider: the host's default, qwen.
        // provider なし: Host のデフォルトである qwen を意味する。
        execution: { mode: 'managed-host', hostIds: ['host_1'] },
      },
    ];

    expect(
      planHostProgramAgents(existing, host, ['qwen', 'claude'], options),
    ).toEqual([]);
  });

  // 【補足】名前の上限 48 文字と、大文字小文字を区別しない重複判定を確認する。
  // 80 文字の Host 名から作る基本名 `claude-xxx…` は 48 文字に切り詰められ、それが既存の `CLAUDE-xxx…`
  // と大文字小文字違いで衝突するため、`-2` サフィックスを付けても 48 文字に収まるよう本体側をさらに短くする。
  it('finds a free name, case-insensitively and within 48 characters', () => {
    const long = { id: 'host_2', name: 'x'.repeat(80) };
    const taken: WorkspaceAgent[] = [
      { id: 'ag_a', name: `CLAUDE-${'x'.repeat(41)}`, createdAt: 1 },
    ];

    const [agent] = planHostProgramAgents(taken, long, ['claude'], options);

    expect(agent?.name).toBe(`claude-${'x'.repeat(39)}-2`);
    expect(agent?.name.length).toBeLessThanOrEqual(48);
  });

  // 【補足】エージェントとスクワッド（squad: エージェントのグループ）は同じ @-名前空間を共有するので、
  // スクワッド名 'Claude-mac' と衝突する 'claude-mac' は使わず 'claude-mac-2' にすること。
  it('does not take a name a squad holds', () => {
    const [agent] = planHostProgramAgents(
      [],
      { id: 'host_3', name: 'mac' },
      ['claude'],
      { ...options, squads: [{ name: 'Claude-mac' }] },
    );

    expect(agent?.name).toBe('claude-mac-2');
  });
});

describe('createHostProgramAgentEnsurer', () => {
  // 【補足】ensurer は Host のハートビートごとに呼ばれる想定なので、毎回名簿ファイルを書き換えると無駄が大きい。
  // 「新しいプログラムが報告されたときだけ update（名簿更新）を呼ぶ」ことを検証する。
  // 1. qwen だけを報告 → update が呼ばれ 'qwen-mac' が追加される
  // 2. 同じ内容をもう一度報告 → update は呼ばれない（呼び出し回数 1 のまま）
  // 3. claude を追加報告 → update が呼ばれ、スクワッド名 'claude-mac' と衝突するので 'claude-mac-2' が追加される
  // update のモックは、本番の updateWorkspaceAgentsWithSquads と同様に「現在の名簿とスクワッド一覧を
  // mutate 関数に渡し、戻り値を新しい名簿として保存する」動きを再現している。
  it('writes the roster only when the Host reports a new program', async () => {
    let roster: WorkspaceAgent[] = [];
    const update = vi.fn(
      async (
        _cwd: string,
        mutate: (
          agents: WorkspaceAgent[],
          squads: readonly SessionSquad[],
        ) => WorkspaceAgent[],
      ) => {
        roster = mutate(roster, [
          {
            id: 'sq_1',
            name: 'claude-mac',
            leaderAgentId: 'ag_x',
            members: [],
            createdAt: 1,
            updatedAt: 1,
          },
        ]);
        return roster;
      },
    );
    const ensure = createHostProgramAgentEnsurer(update);
    // 【補足】Host の状態（AgentHostView）を組み立てるヘルパー。programs に渡したものが利用可能プログラムになる。
    const view = (programs: Array<'qwen' | 'claude'>): AgentHostView => ({
      id: 'host_1',
      name: 'mac',
      workspaceCwd: '/remote',
      providers: programs,
      programs: programs.map((program) => ({ program, available: true })),
      protocol: 2,
      createdAt: 1,
    });

    expect((await ensure('/ws', view(['qwen']))).map((a) => a.name)).toEqual([
      'qwen-mac',
    ]);
    await ensure('/ws', view(['qwen']));
    expect(update).toHaveBeenCalledOnce();

    expect(
      (await ensure('/ws', view(['qwen', 'claude']))).map((a) => a.name),
    ).toEqual(['claude-mac-2']);
    expect(update).toHaveBeenCalledTimes(2);
    expect(roster.map((agent) => agent.name)).toEqual([
      'qwen-mac',
      'claude-mac-2',
    ]);
  });
});
