/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: workspace-agents.ts の registerWorkspaceAgentRoutes() が登録する
// ワークスペース・エージェント管理 API（/workspaces/:workspace/agent/agents・/agent/hosts 等）のテスト。
// エージェント名簿（roster）とリモート実行ホスト（Host）の登録情報は core の store（workspace-agents/store.ts）が
// ランタイムディレクトリ配下のファイルに保存するので、Storage.setRuntimeBaseDir() で一時ディレクトリに向けて実ファイルで検証する。
// セッションエージェントのオーケストレーター（実行中/待機中の run を管理）とローカルプログラムの検出はモックで置き換える。
// 主な検証点: 機能のオプトイン判定、実行状態の表示、稼働中の run があるエージェントの退役・移動・無効化の拒否、
// ホスト削除時の後始末、プログラム可用性に基づく登録可否。本番の登録元は packages/cli/src/serve/server.ts。
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import express, { type RequestHandler } from 'express';
import request from 'supertest';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { Storage } from '@qwen-code/qwen-code-core';
import {
  enrollAgentHost,
  heartbeatAgentHost,
  issueAgentHostEnrollment,
  getAgentsDir,
  readAgentHosts,
  readWorkspaceAgents,
  updateWorkspaceAgents,
} from '@qwen-code/qwen-code-core/agents/workspace-agents/store.js';
import { createSquad } from '@qwen-code/qwen-code-core/agents/session-agents/squad-store.js';
import type { SessionAgentLiveRunSummary } from '../session-agents/orchestrator.js';
import {
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import { registerWorkspaceAgentRoutes } from './workspace-agents.js';

// 【補足】vi.hoisted() は vi.mock() の工場関数（ファイル先頭へ巻き上げられる）から参照できる値を作る。
// liveRuns.value に配列を入れるとオーケストレーターが存在し、その run 一覧を返す。undefined なら「オーケストレーター無し」。
// endRunsForRemovedHost は削除されたホストの run を終了させる関数のモック。
const liveRuns = vi.hoisted(() => ({
  value: undefined as SessionAgentLiveRunSummary[] | undefined,
  endRunsForRemovedHost: vi.fn(async () => 0),
}));

vi.mock('../session-agents/orchestrator.js', () => ({
  getSessionAgentOrchestrator: () =>
    liveRuns.value === undefined
      ? undefined
      : {
          liveRuns: async () => liveRuns.value,
          endRunsForRemovedHost: liveRuns.endRunsForRemovedHost,
        },
}));

// The orchestrator a roster change has to create for itself when this daemon
// has not made one yet (the state right after a restart).
// このデーモンがまだオーケストレーターを作っていない場合（再起動直後の状態）に、名簿の変更処理が
// 自分で作成しなければならないオーケストレーター。
// 【補足】ensureSessionAgentOrchestratorForRuntime() の戻り値を差し替えるための入れ物。
const ensuring = vi.hoisted(() => ({
  orchestrator: undefined as
    | { liveRuns: () => Promise<SessionAgentLiveRunSummary[]> }
    | undefined,
}));

vi.mock('./session-agents.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('./session-agents.js')>()),
  ensureSessionAgentOrchestratorForRuntime: () => ensuring.orchestrator,
}));

// The real probe runs `claude --version` and friends; the route only needs
// its answer.
// 本物の検出処理は `claude --version` などを実行する。ルートが必要とするのはその結果だけ。
// 【補足】ここでは qwen と claude は利用可能、codex は未インストールとして扱う。
vi.mock('../session-agents/program-probe.js', () => ({
  probeAgentPrograms: async () => [
    { program: 'qwen', available: true },
    { program: 'claude', available: true, version: '2.1.0' },
    { program: 'codex', available: false, reason: 'not found' },
  ],
}));

let runtimeDir: string;

// 【補足】ACP ブリッジの偽物。セッションの終了・キャンセルと、ワークスペースのセッション一覧だけを持つ。
// `as unknown as X` は互換性の無い型への強制キャスト（部分的な偽物を本物の型として渡すため）。
function bridgeStub(sessions: Array<Record<string, string>> = []) {
  return {
    closeSession: vi.fn().mockResolvedValue(undefined),
    cancelSession: vi.fn().mockResolvedValue(undefined),
    listWorkspaceSessions: vi.fn(() => sessions),
  } as unknown as WorkspaceRuntime['bridge'];
}

// 【補足】1 つのランタイムだけを持つワークスペースレジストリでルートを登録したアプリを作る。
// mutate は素通しのミドルウェア、エージェント協調機能は常に有効とする。
function appFor(runtime: WorkspaceRuntime) {
  const app = express();
  app.use(express.json());
  registerWorkspaceAgentRoutes(app, {
    workspaceRegistry: createWorkspaceRegistry([runtime]),
    mutate: () => ((_req, _res, next) => next()) as RequestHandler,
    isAgentCollaborationEnabledFor: () => true,
  });
  return app;
}

// 【補足】指定パスを cwd とする、プライマリかつ信頼済みの偽ランタイムを作る（ワークスペース ID は 'workspace'）。
function runtimeAt(workspaceCwd: string, bridge = bridgeStub()) {
  return {
    workspaceId: 'workspace',
    workspaceCwd,
    primary: true,
    trusted: true,
    bridge,
  } as WorkspaceRuntime;
}

// 【補足】テストごとに一時ディレクトリを作ってランタイムのベースディレクトリにし、モックの状態を初期化する。
// afterEach で設定を戻し、一時ディレクトリを削除する。
beforeEach(async () => {
  runtimeDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-route-'));
  Storage.setRuntimeBaseDir(runtimeDir);
  liveRuns.value = undefined;
  ensuring.orchestrator = undefined;
});

afterEach(async () => {
  Storage.setRuntimeBaseDir(null);
  await fs.rm(runtimeDir, { recursive: true, force: true });
});

// 【補足】ワークスペース設定でエージェント協調機能を有効化（オプトイン）していない場合は 404 agent_collaboration_disabled を返し、
// そのワークスペースには何も書き込まないことを検証。有効なワークスペースは同じルートで普通に応答する。
it('answers 404 for a workspace whose settings have not opted in', async () => {
  const on = {
    workspaceId: 'on',
    workspaceCwd: path.join(runtimeDir, 'on'),
    primary: true,
    trusted: true,
    bridge: bridgeStub(),
  } as WorkspaceRuntime;
  const off = {
    workspaceId: 'off',
    workspaceCwd: path.join(runtimeDir, 'off'),
    primary: false,
    trusted: true,
    bridge: bridgeStub(),
  } as WorkspaceRuntime;
  const app = express();
  registerWorkspaceAgentRoutes(app, {
    workspaceRegistry: createWorkspaceRegistry([on, off]),
    mutate: () => ((_req, _res, next) => next()) as RequestHandler,
    isAgentCollaborationEnabledFor: (cwd) => cwd === on.workspaceCwd,
  });

  await request(app)
    .get('/workspaces/off/agent/agents')
    .expect(404, { error: 'agent_collaboration_disabled' });
  // The enabled workspace answers the same route normally.
  // 有効化されているワークスペースは同じルートに普通に応答する。
  await request(app).get('/workspaces/on/agent/agents').expect(200);

  // Nothing is written into the opted-out workspace.
  // オプトアウトしたワークスペースには何も書き込まれない。
  await expect(fs.stat(getAgentsDir(off.workspaceCwd))).rejects.toThrow();
});

// 【補足】一覧 API が、ローカルで使えるプログラム（qwen, claude）と、オーケストレーターの run から求めた各エージェントの状態
// （running → working、queued → idle かつ waiting 1 件）を返すことを検証。実行に必要なプログラム（codex）が無いエージェントは offline。
it('reports local programs and agent status from the live session-agent runs', async () => {
  const workspaceCwd = path.join(runtimeDir, 'status');
  await updateWorkspaceAgents(workspaceCwd, () => [
    { id: 'ag_alice', name: 'alice', createdAt: 1 },
    { id: 'ag_bob', name: 'bob', createdAt: 2 },
    {
      id: 'ag_codex',
      name: 'coder',
      createdAt: 3,
      execution: { mode: 'local', provider: 'codex' },
    },
  ]);
  liveRuns.value = [
    {
      sessionId: 's1',
      runId: 'r1',
      agentId: 'ag_alice',
      status: 'running',
    },
    { sessionId: 's1', runId: 'r2', agentId: 'ag_bob', status: 'queued' },
  ];

  const response = await request(appFor(runtimeAt(workspaceCwd)))
    .get('/workspaces/workspace/agent/agents')
    .expect(200);

  expect(response.body.runtime).toMatchObject({
    id: 'local',
    programs: ['qwen', 'claude'],
    runningTaskCount: 1,
    queuedTaskCount: 1,
  });
  expect(response.body.capabilities).toBeUndefined();
  const byId = Object.fromEntries(
    (response.body.agents as Array<{ id: string }>).map((agent) => [
      agent.id,
      agent,
    ]),
  );
  expect(byId['ag_alice']).toMatchObject({ status: 'working', waiting: 0 });
  expect(byId['ag_bob']).toMatchObject({ status: 'idle', waiting: 1 });
  // Codex is not installed here, so the agent cannot run.
  // Codex はこの環境にインストールされていないので、このエージェントは実行できない。
  expect(byId['ag_codex']).toMatchObject({ status: 'offline' });
});

// 【補足】稼働中（queued を含む）の run があるエージェントは退役（DELETE）を 409 agent_has_live_work で拒否し、
// run が無くなれば退役でき retiredAt が記録されることを検証。
it('refuses to retire an agent while it has a live run', async () => {
  const workspaceCwd = path.join(runtimeDir, 'retire-live');
  await updateWorkspaceAgents(workspaceCwd, () => [
    { id: 'ag_alice', name: 'alice', createdAt: 1 },
  ]);
  liveRuns.value = [
    { sessionId: 's1', runId: 'r1', agentId: 'ag_alice', status: 'queued' },
  ];
  const app = appFor(runtimeAt(workspaceCwd));

  await request(app)
    .delete('/workspaces/workspace/agent/agents/ag_alice')
    .expect(409, { error: 'agent_has_live_work' });
  expect((await readWorkspaceAgents(workspaceCwd))[0]?.retiredAt).toBe(
    undefined,
  );

  liveRuns.value = [];
  await request(app)
    .delete('/workspaces/workspace/agent/agents/ag_alice')
    .expect(200);
  expect((await readWorkspaceAgents(workspaceCwd))[0]?.retiredAt).toEqual(
    expect.any(Number),
  );
});

// 【補足】実行中の run があるエージェントの実行先（execution）の変更を 409 で拒否し、名簿を変更しないことを検証。
it('refuses to move an agent while it has a live session-agent run', async () => {
  const workspaceCwd = path.join(runtimeDir, 'move-live');
  await updateWorkspaceAgents(workspaceCwd, () => [
    { id: 'ag_alice', name: 'alice', createdAt: 1 },
  ]);
  liveRuns.value = [
    { sessionId: 's1', runId: 'r1', agentId: 'ag_alice', status: 'running' },
  ];

  await request(appFor(runtimeAt(workspaceCwd)))
    .patch('/workspaces/workspace/agent/agents/ag_alice')
    .send({ execution: { mode: 'local', provider: 'claude' } })
    .expect(409, { error: 'agent_has_live_work' });
  expect(
    (await readWorkspaceAgents(workspaceCwd))[0]?.execution,
  ).toBeUndefined();
});

// 【補足】待機中（queued）の run があるエージェントの無効化は拒否し、実行中（running）の run なら無効化を許すことを検証。
it('refuses to disable an agent whose queued run would be stranded', async () => {
  const workspaceCwd = path.join(runtimeDir, 'disable-queued');
  await updateWorkspaceAgents(workspaceCwd, () => [
    { id: 'ag_alice', name: 'alice', createdAt: 1 },
  ]);
  const app = appFor(runtimeAt(workspaceCwd));
  liveRuns.value = [
    { sessionId: 's1', runId: 'r1', agentId: 'ag_alice', status: 'queued' },
  ];

  // A disabled agent is not addressable, so that run can never start and
  // nothing settles it: the agent could then neither run nor be retired.
  // 無効化されたエージェントは宛先として指定できないので、その run は二度と開始されず、何もそれを決着させない:
  // するとそのエージェントは実行も退役もできなくなってしまう。
  await request(app)
    .patch('/workspaces/workspace/agent/agents/ag_alice')
    .send({ enabled: false })
    .expect(409, { error: 'agent_has_live_work' });
  expect((await readWorkspaceAgents(workspaceCwd))[0]?.enabled).not.toBe(false);

  // A run already executing does not block the disable: it finishes.
  // 既に実行中の run は無効化を妨げない: その run は最後まで終わる。
  liveRuns.value = [
    { sessionId: 's1', runId: 'r1', agentId: 'ag_alice', status: 'running' },
  ];
  await request(app)
    .patch('/workspaces/workspace/agent/agents/ag_alice')
    .send({ enabled: false })
    .expect(200);
  expect((await readWorkspaceAgents(workspaceCwd))[0]?.enabled).toBe(false);
});

// 【補足】再起動前のデーモンが待機状態のまま残した run を、名簿変更時に見落とさないことを検証。
// オーケストレーター未作成の場合はルートが ensure（作成）し、その起動時の復旧処理が永続化された run を引き継ぐので、退役は 409 になる。
it('sees a run an earlier daemon left queued before a roster change', async () => {
  const workspaceCwd = path.join(runtimeDir, 'restart-live');
  await updateWorkspaceAgents(workspaceCwd, () => [
    { id: 'ag_alice', name: 'alice', createdAt: 1 },
  ]);
  // This daemon has not created the workspace's orchestrator yet, so the
  // roster routes have to create one — its startup recovery is what adopts
  // that run — instead of reading "no live runs" and retiring over it.
  // 日本語
  // このデーモンはまだワークスペースのオーケストレーターを作っていないので、名簿のルートは「稼働中の run は無い」と読んで
  // その上から退役させるのではなく、オーケストレーターを作成しなければならない。その起動時の復旧処理こそがその run を引き継ぐ。
  ensuring.orchestrator = {
    liveRuns: async () => [
      {
        sessionId: 's1',
        runId: 'run_persisted_1',
        agentId: 'ag_alice',
        status: 'queued',
      },
    ],
  };

  await request(appFor(runtimeAt(workspaceCwd)))
    .delete('/workspaces/workspace/agent/agents/ag_alice')
    .expect(409, { error: 'agent_has_live_work' });
  expect(
    (await readWorkspaceAgents(workspaceCwd))[0]?.retiredAt,
  ).toBeUndefined();

  ensuring.orchestrator = undefined;
  await request(appFor(runtimeAt(workspaceCwd)))
    .delete('/workspaces/workspace/agent/agents/ag_alice')
    .expect(200);
});

// 【補足】エージェントを無効化（enabled: false）すると、応答・保存内容・一覧の状態（offline）のすべてに反映されることを検証。
it('disables an agent and reports it offline', async () => {
  const workspaceCwd = path.join(runtimeDir, 'disable-agent');
  await updateWorkspaceAgents(workspaceCwd, () => [
    { id: 'ag_alice', name: 'alice', createdAt: 1 },
  ]);
  const app = appFor(runtimeAt(workspaceCwd));

  await request(app)
    .patch('/workspaces/workspace/agent/agents/ag_alice')
    .send({ enabled: false })
    .expect(200, { id: 'ag_alice', enabled: false, updated: true });

  // The 200 echoes the patch; the roster proves it was written (the store
  // answers 'updated' even when nothing was).
  // 200 はパッチ内容をそのまま返すだけ。実際に書き込まれたことは名簿で確かめる（store は何も書かなかった場合でも 'updated' と答えるため）。
  expect((await readWorkspaceAgents(workspaceCwd))[0]?.enabled).toBe(false);

  const listed = await request(app)
    .get('/workspaces/workspace/agent/agents')
    .expect(200);
  expect(listed.body.agents[0]).toMatchObject({
    id: 'ag_alice',
    enabled: false,
    status: 'offline',
  });
});

// 【補足】リモートホストを削除すると、そのホストにだけ紐づいていたエージェントはローカル実行に戻され（agentsMadeLocal）、
// そのホストで動いていた run を終了させる処理（endRunsForRemovedHost）が呼ばれることを検証。
// issueAgentHostEnrollment → enrollAgentHost はホスト登録（招待トークン発行 → 登録）の手順。
it('ends the runs a removed Host leaves stranded', async () => {
  const workspaceCwd = path.join(runtimeDir, 'remove-host');
  const { token } = await issueAgentHostEnrollment(workspaceCwd);
  const { host } = await enrollAgentHost(workspaceCwd, {
    token,
    name: 'gone',
    workspaceCwd: '/remote/gone',
    providers: ['Qwen Code ACP'],
  });
  await updateWorkspaceAgents(workspaceCwd, () => [
    {
      id: 'ag_alice',
      name: 'alice',
      createdAt: 1,
      execution: { mode: 'managed-host', hostIds: [host.id] },
    },
  ]);
  liveRuns.value = [];

  await request(appFor(runtimeAt(workspaceCwd)))
    .delete(`/workspaces/workspace/agent/hosts/${host.id}`)
    .expect(200, { agentsMadeLocal: ['ag_alice'] });
  expect(liveRuns.endRunsForRemovedHost).toHaveBeenCalledWith(host.id, [
    'ag_alice',
  ]);
});

// 【補足】ホスト削除のコミット後の後始末（run の終了）が失敗しても、削除自体は確定しているので 200 を返し、
// 失敗は stderr にログ出力するだけであることを検証。ホストは登録一覧から消えている。
it('answers a committed host removal even when ending its runs fails', async () => {
  const workspaceCwd = path.join(runtimeDir, 'remove-host-dirty-sessions');
  const { token } = await issueAgentHostEnrollment(workspaceCwd);
  const { host } = await enrollAgentHost(workspaceCwd, {
    token,
    name: 'gone',
    workspaceCwd: '/remote/gone',
    providers: ['Qwen Code ACP'],
  });
  await updateWorkspaceAgents(workspaceCwd, () => [
    {
      id: 'ag_alice',
      name: 'alice',
      createdAt: 1,
      execution: { mode: 'managed-host', hostIds: [host.id] },
    },
  ]);
  liveRuns.value = [];
  // The post-commit cleanup stumbles on a damaged session-agents file.
  // コミット後の後始末が、壊れた session-agents ファイルでつまずく。
  liveRuns.endRunsForRemovedHost.mockRejectedValueOnce(
    new Error('Malformed JSON in sessions/s1.json'),
  );
  // The route logs the cleanup failure to stderr instead of answering 5xx.
  // ルートは 5xx を返す代わりに、後始末の失敗を stderr にログ出力する。
  // 【補足】vi.spyOn で process.stderr.write を差し替えて出力を捕捉し、finally で元に戻す。
  const stderr = vi
    .spyOn(process.stderr, 'write')
    .mockImplementation(() => true);

  try {
    await request(appFor(runtimeAt(workspaceCwd)))
      .delete(`/workspaces/workspace/agent/hosts/${host.id}`)
      .expect(200, { agentsMadeLocal: ['ag_alice'] });

    expect(
      stderr.mock.calls.some(([chunk]) =>
        String(chunk).includes('Malformed JSON in sessions/s1.json'),
      ),
    ).toBe(true);
  } finally {
    stderr.mockRestore();
  }

  expect(
    (await readAgentHosts(workspaceCwd)).some(
      (candidate) => candidate.id === host.id,
    ),
  ).toBe(false);
});

// 【補足】エージェントを退役させると、そのエージェントが持つ非表示セッション（sourceType: 'agent'）だけを閉じ、
// 他のエージェントのセッションには触れないことを検証。
it("closes only the retired agent's hidden sessions", async () => {
  const workspaceCwd = path.join(runtimeDir, 'retire-sessions');
  const bridge = bridgeStub([
    { sessionId: 'alice-session', sourceType: 'agent', sourceId: 'ag_alice' },
    { sessionId: 'bob-session', sourceType: 'agent', sourceId: 'ag_bob' },
  ]);
  await updateWorkspaceAgents(workspaceCwd, () => [
    { id: 'ag_alice', name: 'alice', createdAt: 1 },
    { id: 'ag_bob', name: 'bob', createdAt: 2 },
  ]);

  await request(appFor(runtimeAt(workspaceCwd, bridge)))
    .delete('/workspaces/workspace/agent/agents/ag_bob')
    .expect(200);

  expect(bridge.closeSession).toHaveBeenCalledWith('bob-session');
  expect(bridge.closeSession).not.toHaveBeenCalledWith('alice-session');
});

// 【補足】このマシンに無いローカルプログラム（codex）を指定したエージェント作成は 400 program_unavailable で拒否し、
// 利用可能なもの（claude）なら作成できることを検証。
it('refuses a local program this machine does not have', async () => {
  const workspaceCwd = path.join(runtimeDir, 'local-program');
  const app = appFor(runtimeAt(workspaceCwd));

  await request(app)
    .post('/workspaces/workspace/agent/agents')
    .send({ name: 'coder', execution: { mode: 'local', provider: 'codex' } })
    .expect(400, { error: 'program_unavailable' });
  await request(app)
    .post('/workspaces/workspace/agent/agents')
    .send({ name: 'claude', execution: { mode: 'local', provider: 'claude' } })
    .expect(200);
  expect((await readWorkspaceAgents(workspaceCwd))[0]?.execution).toEqual({
    mode: 'local',
    provider: 'claude',
  });
});

// 【補足】既存のスクワッド（squad = エージェントのチーム）と同じ名前（大文字小文字を無視）のエージェントは作成できないことを検証。
it('refuses an agent named like a squad', async () => {
  const workspaceCwd = path.join(runtimeDir, 'squad-name');
  await updateWorkspaceAgents(workspaceCwd, () => [
    { id: 'ag_lead', name: 'lead', createdAt: 1 },
  ]);
  await createSquad(workspaceCwd, { name: 'crew', leaderAgentId: 'ag_lead' });

  await request(appFor(runtimeAt(workspaceCwd)))
    .post('/workspaces/workspace/agent/agents')
    .send({ name: 'Crew' })
    .expect(409, { error: 'A squad named "Crew" already exists.' });
  expect(
    (await readWorkspaceAgents(workspaceCwd)).map((agent) => agent.name),
  ).toEqual(['lead']);
});

// 【補足】エージェントが複数ホストに紐づいている場合、先頭のホストがオフラインでも、バインドされたプログラム（qwen）を提供する
// オンラインのホストを実行先として表示することを検証。wrong-program ホストは Codex しか提供しないので選ばれない。
// heartbeatAgentHost はホストの生存通知で、これを送ったホストだけがオンラインになる。
it('shows an online host offering the bound program when the first host is offline', async () => {
  const workspaceCwd = path.join(runtimeDir, 'multi-host');
  const hosts: Array<{ id: string }> = [];
  for (const [name, providers] of [
    ['offline', ['Qwen Code ACP']],
    ['wrong-program', ['Codex']],
    ['available', ['Qwen Code ACP']],
  ] as const) {
    const { token } = await issueAgentHostEnrollment(workspaceCwd);
    const enrolled = await enrollAgentHost(workspaceCwd, {
      token,
      name,
      workspaceCwd: `/remote/${name}`,
      providers: [...providers],
    });
    hosts.push(enrolled.host);
    if (name !== 'offline') {
      await heartbeatAgentHost(
        workspaceCwd,
        enrolled.host.id,
        enrolled.secret,
        {
          workspaceCwd: `/remote/${name}`,
          providers: [...providers],
          protocol: 2,
        },
      );
    }
  }
  await updateWorkspaceAgents(workspaceCwd, () => [
    {
      id: 'ag_remote',
      name: 'remote',
      createdAt: 1,
      execution: {
        mode: 'managed-host',
        hostIds: hosts.map((host) => host.id),
        provider: 'qwen',
      },
    },
  ]);
  const runtime = {
    workspaceId: 'workspace',
    workspaceCwd,
    primary: true,
    trusted: true,
    bridge: bridgeStub(),
  } as WorkspaceRuntime;
  const app = express();
  registerWorkspaceAgentRoutes(app, {
    workspaceRegistry: createWorkspaceRegistry([runtime]),
    mutate: () => (_req, _res, next) => next(),
    isAgentCollaborationEnabledFor: () => true,
  });
  const response = await request(app)
    .get('/workspaces/workspace/agent/agents')
    .expect(200);
  expect(response.body.agents[0]).toMatchObject({
    status: 'idle',
    runtime: { id: hosts[2]!.id, label: 'available', status: 'online' },
  });
});

// 【補足】プロトコル v2 未満（未指定または 1）の古いホストは、提供プログラムを空・状態 offline として表示し、
// エージェントの実行先としてバインド（作成・更新とも）できないことを検証。
it.each([undefined, 1])(
  'does not advertise or bind a Host with legacy protocol %s',
  async (protocol) => {
    const workspaceCwd = path.join(runtimeDir, 'legacy-host');
    const { token } = await issueAgentHostEnrollment(workspaceCwd);
    const enrolled = await enrollAgentHost(workspaceCwd, {
      token,
      name: 'legacy',
      workspaceCwd: '/remote/legacy',
      providers: ['Qwen Code ACP'],
    });
    await heartbeatAgentHost(workspaceCwd, enrolled.host.id, enrolled.secret, {
      workspaceCwd: '/remote/legacy',
      providers: ['Qwen Code ACP'],
      ...(protocol !== undefined ? { protocol } : {}),
    });
    await updateWorkspaceAgents(workspaceCwd, () => [
      { id: 'ag_local', name: 'local', createdAt: 1 },
    ]);
    const app = appFor(runtimeAt(workspaceCwd));
    const response = await request(app)
      .get('/workspaces/workspace/agent/agents')
      .expect(200);
    expect(response.body.runtimes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: enrolled.host.id,
          programs: [],
          status: 'offline',
        }),
      ]),
    );
    const execution = {
      mode: 'managed-host',
      hostIds: [enrolled.host.id],
    };
    await request(app)
      .post('/workspaces/workspace/agent/agents')
      .send({ name: 'remote', execution })
      .expect(400, { error: 'program_unavailable' });
    await request(app)
      .patch('/workspaces/workspace/agent/agents/ag_local')
      .send({ execution: { ...execution, provider: 'qwen' } })
      .expect(400, { error: 'program_unavailable' });
    expect(await readWorkspaceAgents(workspaceCwd)).toEqual([
      { id: 'ag_local', name: 'local', createdAt: 1 },
    ]);
  },
);

// 【補足】プロトコル v2 のホストなら、現在オフライン（Date.now を 1 に固定して古い時刻で生存通知を記録）でも、
// 報告済みのプログラムを保持して表示し、そのホストを実行先としたエージェントの作成・更新を許可することを検証。
it.each(['qwen', 'claude'])(
  'allows inheriting an offline protocol-v2 Host program: %s',
  async (program) => {
    const workspaceCwd = path.join(runtimeDir, 'offline-v2-host');
    const { token } = await issueAgentHostEnrollment(workspaceCwd);
    const enrolled = await enrollAgentHost(workspaceCwd, {
      token,
      name: 'offline',
      workspaceCwd: '/remote/offline',
      providers: [program],
    });
    const clock = vi.spyOn(Date, 'now').mockReturnValue(1);
    try {
      await heartbeatAgentHost(
        workspaceCwd,
        enrolled.host.id,
        enrolled.secret,
        {
          workspaceCwd: '/remote/offline',
          providers: [program],
          protocol: 2,
        },
      );
    } finally {
      clock.mockRestore();
    }
    const app = appFor(runtimeAt(workspaceCwd));
    const response = await request(app)
      .get('/workspaces/workspace/agent/agents')
      .expect(200);
    expect(response.body.runtimes).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: enrolled.host.id,
          programs: [program],
          status: 'offline',
        }),
      ]),
    );
    const execution = { mode: 'managed-host', hostIds: [enrolled.host.id] };
    const created = await request(app)
      .post('/workspaces/workspace/agent/agents')
      .send({ name: 'remote', execution })
      .expect(200);
    await request(app)
      .patch(`/workspaces/workspace/agent/agents/${created.body.id}`)
      .send({ execution: { ...execution, provider: program } })
      .expect(200);
  },
);
