/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 双エンジン（Legacy/Managed）構成の Bridge で、ワークスペース変更
// （権限ルールの追加・設定の再読み込み）が HTTP のワークスペースルート経由で「すべての生存エンジン」へ
// 通知されることを検証する。
// - 変更はまずワークスペース制御チャネル（双エンジン Bridge では Legacy）へ送られ、その後ほかの生存エンジン
//   （Managed）へ workspaceChange 通知（v, revision, kind, tightening ...）が送られる
// - 通知を確認（acknowledged: true で同じ revision を返す）しなかったエンジンは隔離（quarantine）され、
//   新しい仕事を受け付けず、アイドルなセッションは閉じられる。もう一方のエンジンは影響を受けない
// 設計: docs/design/2026-09-27-paired-engine-workspace-change-propagation.md
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AgentSideConnection,
  PROTOCOL_VERSION,
  type Agent,
  type InitializeResponse,
  type NewSessionResponse,
} from '@agentclientprotocol/sdk';
import type { AcpChannel } from '@qwen-code/acp-bridge/channel';
import { createInMemoryChannel } from '@qwen-code/acp-bridge/inMemoryChannel';
import {
  SESSION_EXECUTION_ENGINE_META_KEY,
  type BridgeExecutionEngine,
} from '@qwen-code/acp-bridge/bridgeOptions';
import { SERVE_CONTROL_EXT_METHODS } from '@qwen-code/acp-bridge/status';
import { SessionNotFoundError } from '@qwen-code/acp-bridge/bridgeErrors';
import {
  createAcpSessionBridge,
  type AcpSessionBridge,
} from './acp-session-bridge.js';
import { createServeApp } from './server.js';
import type { ServeOptions } from './types.js';

// 【補足】ワークスペース系ルートは認証が必要なので、Bearer トークンを設定して起動する。
const TOKEN = 'paired-change-token';

// 【補足】ACP エージェント側の偽実装。acknowledge() が false を返すと workspaceChange 通知で例外を投げ、
// 「変更を確認しなかったエンジン」を再現する。extMethod は制御用の拡張メソッドに固定応答を返す:
// - setRules: 渡された rules を deny に入れて返す
// - workspaceReload: Legacy 側の再読み込み結果（legacy-1 を更新済み）を返す
// - workspaceChange: 受信内容を changes に記録し、確認応答を返す（または失敗する）
class EngineAgent {
  private sessions = 0;
  readonly changes: Array<Record<string, unknown>> = [];
  readonly prompts: string[] = [];

  constructor(
    private readonly engine: BridgeExecutionEngine,
    private readonly acknowledge: () => boolean,
  ) {}

  async initialize(): Promise<InitializeResponse> {
    return {
      protocolVersion: PROTOCOL_VERSION,
      agentInfo: { name: `${this.engine}-agent`, version: '0' },
      authMethods: [],
      agentCapabilities: {},
    };
  }

  async newSession(): Promise<NewSessionResponse> {
    this.sessions += 1;
    return {
      sessionId: `${this.engine}-${this.sessions}`,
      _meta: { [SESSION_EXECUTION_ENGINE_META_KEY]: this.engine },
    };
  }

  async authenticate(): Promise<void> {}

  async prompt(params: { sessionId: string }) {
    this.prompts.push(params.sessionId);
    return { stopReason: 'end_turn' as const };
  }

  async cancel(): Promise<void> {}

  async extMethod(
    method: string,
    params: Record<string, unknown>,
  ): Promise<Record<string, unknown>> {
    switch (method) {
      case SERVE_CONTROL_EXT_METHODS.sessionClose:
        return { closed: true };
      case 'qwen/permissions/setRules':
        return { allow: [], ask: [], deny: params['rules'] };
      case SERVE_CONTROL_EXT_METHODS.workspaceReload:
        return {
          env: { updatedKeys: [], removedKeys: [] },
          changedKeys: ['permissions'],
          sessionsRefreshed: ['legacy-1'],
          sessionsSkipped: [],
        };
      case SERVE_CONTROL_EXT_METHODS.workspaceChange:
        this.changes.push(params);
        if (!this.acknowledge()) throw new Error('change not applied');
        return { v: 1, revision: params['revision'], acknowledged: true };
      default:
        return {};
    }
  }
}

// 【補足】偽エージェントをインメモリストリームでつないだ AcpChannel を作る（子プロセスの代替）。
function engineChannel(agent: EngineAgent): AcpChannel {
  const { clientStream, agentStream, abort } = createInMemoryChannel();
  new AgentSideConnection(() => agent as unknown as Agent, agentStream);
  let exit!: () => void;
  const exited = new Promise<undefined>((resolve) => {
    exit = () => resolve(undefined);
  });
  const stop = () => {
    abort();
    exit();
  };
  return {
    stream: clientStream,
    exited,
    kill: async () => stop(),
    killSync: stop,
  };
}

describe('paired Bridge workspace changes through the workspace routes', () => {
  let workspaceCwd: string;
  let bridge: AcpSessionBridge | undefined;

  beforeEach(async () => {
    workspaceCwd = await realpath(
      await mkdtemp(path.join(os.tmpdir(), 'qwen-paired-change-')),
    );
  });

  afterEach(async () => {
    await bridge?.shutdown();
    bridge = undefined;
    vi.restoreAllMocks();
    await rm(workspaceCwd, { recursive: true, force: true });
  });

  // 【補足】双エンジン Bridge と serve アプリを組み立て、セッションを 2 つ用意する:
  // select を 'managed' にして 1 つ目（managed-1）、'legacy' に切り替えて 2 つ目（legacy-1）を作る。
  // managedAcknowledges=false なら Managed は変更通知を確認しない。
  // primaryWorkspaceTrusted: true でワークスペースを信頼済みとして扱う（【推測】権限・設定変更ルートが
  // 未信頼ワークスペースで拒否されないようにするため）。
  async function harness(managedAcknowledges: boolean) {
    const legacy = new EngineAgent('legacy', () => true);
    const managed = new EngineAgent('managed', () => managedAcknowledges);
    let selected: BridgeExecutionEngine = 'managed';
    const paired = createAcpSessionBridge({
      boundWorkspace: workspaceCwd,
      sessionScope: 'thread',
      executionEngines: {
        legacy: async () => engineChannel(legacy),
        managed: async () => engineChannel(managed),
        select: () => selected,
      },
    });
    bridge = paired;
    const opts: ServeOptions = {
      hostname: '127.0.0.1',
      port: 4170,
      mode: 'http-bridge',
      workspace: workspaceCwd,
      token: TOKEN,
    };
    const app = createServeApp(opts, undefined, {
      bridge: paired,
      primaryWorkspaceTrusted: true,
    });
    const post = (route: string, body: Record<string, unknown>) =>
      request(app)
        .post(route)
        .set('Host', '127.0.0.1:4170')
        .set('Authorization', `Bearer ${TOKEN}`)
        .send(body);
    const managedSession = await paired.spawnOrAttach({
      workspaceCwd,
      sessionScope: 'thread',
    });
    selected = 'legacy';
    await paired.spawnOrAttach({ workspaceCwd, sessionScope: 'thread' });
    const prompt = (sessionId: string) =>
      post(`/session/${sessionId}/prompt`, {
        prompt: [{ type: 'text', text: 'hello' }],
      });
    return { paired, legacy, managed, managedSession, post, prompt };
  }

  // 【補足】deny ルール追加（POST /workspace/permissions）が Managed へ kind: permissions、
  // tightening: true（権限を厳しくする変更）、revision: 1 として届き、確認後も Managed のセッションは
  // 引き続きプロンプトを受け付ける（202）ことを検証する。
  it('delivers a new deny rule to live Managed sessions', async () => {
    const { managed, managedSession, post, prompt } = await harness(true);

    const res = await post('/workspace/permissions', {
      scope: 'workspace',
      ruleType: 'deny',
      rules: ['Bash'],
    });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ deny: ['Bash'] });
    expect(managed.changes).toEqual([
      {
        v: 1,
        revision: 1,
        kind: 'permissions',
        tightening: true,
        scope: 'workspace',
        cwd: workspaceCwd,
      },
    ]);
    expect((await prompt(managedSession.sessionId)).status).toBe(202);
  });

  // 【補足】Managed が deny ルールを確認しない場合:
  // - ルートは 500 permission_update_failed を返すが、ルールは保存済みなので settings_changed
  //   （permissions.deny）イベントは発行される
  // - Managed は隔離され、アイドルな Managed セッションは排空（drain）で閉じられる → プロンプトは 404、
  //   Managed へは一切プロンプトが届かない（古い権限のまま動くことを防ぐ）
  // - Legacy のセッションは影響を受けず 202 でプロンプトが届く
  // vi.waitFor は非同期に起きる状態変化を、条件が満たされるまで再試行しながら待つ。
  it('quarantines Managed when it does not acknowledge a new deny rule', async () => {
    const { paired, legacy, managed, managedSession, post, prompt } =
      await harness(false);
    const published = vi.spyOn(paired, 'publishWorkspaceEvent');

    const res = await post('/workspace/permissions', {
      scope: 'workspace',
      ruleType: 'deny',
      rules: ['Bash'],
    });

    expect(res.status).toBe(500);
    expect(res.body).toMatchObject({ code: 'permission_update_failed' });
    expect(managed.changes).toHaveLength(1);
    expect(published).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'settings_changed',
        data: expect.objectContaining({ key: 'permissions.deny' }),
      }),
    );
    // The idle Managed session is closed by the quarantine drain.
    // アイドル状態の Managed セッションは、隔離に伴う排空（drain）処理で閉じられる。
    await vi.waitFor(() =>
      expect(() => paired.getSessionSummary(managedSession.sessionId)).toThrow(
        SessionNotFoundError,
      ),
    );
    expect((await prompt(managedSession.sessionId)).status).toBe(404);
    expect(managed.prompts).toEqual([]);
    expect((await prompt('legacy-1')).status).toBe(202);
    await vi.waitFor(() => expect(legacy.prompts).toEqual(['legacy-1']));
  });

  // 【補足】設定の再読み込み（POST /workspace/reload）で Managed が確認しない場合でも、ルートは 200 で
  // Legacy 側の再読み込み結果（childReloaded, changedKeys, sessionsRefreshed）を返し、未確認であることを
  // childError で報告する。Managed へは kind: settings、tightening: true の通知が送られている。
  it('reports the Legacy reload when Managed does not acknowledge it', async () => {
    const { managed, post } = await harness(false);

    const res = await post('/workspace/reload', {});

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      childReloaded: true,
      changedKeys: ['permissions'],
      sessionsRefreshed: ['legacy-1'],
      childError: expect.stringContaining('not acknowledged'),
    });
    expect(managed.changes).toMatchObject([
      { kind: 'settings', tightening: true },
    ]);
  });
});
