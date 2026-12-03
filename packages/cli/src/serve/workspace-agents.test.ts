/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: workspace-agents.ts（デーモンでワークスペースのサブエージェント
// 定義 `.qwen/agents/*.md` を一覧・作成・取得・更新・削除する HTTP ルート）の結合寄りの単体テスト。
// - 実ファイルシステム上の一時ディレクトリをワークスペース/グローバル設定ディレクトリとして使い、
//   express アプリに実ルートをマウントして supertest で HTTP 要求を送る。
// - ACP ブリッジ（AcpSessionBridge）はスタブ化し、publishWorkspaceEvent で配信された
//   'agent_changed' イベントを配列に記録して検証する。
// - 主な検証観点: フロントマター（YAML ヘッダー）の往復、MCP サーバー秘密情報の redact/復元、
//   スコープ（workspace = project レベル / global = user レベル）、組み込みエージェント名の保護、
//   入力検証（422）、名前衝突（409）、ワークスペース信頼（403）、ランタイム世代の失効（503）、
//   シンボリックリンク等のファイルシステム上の安全性。
// - 本体の呼び出し元は packages/cli/src/serve/server.ts。
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import express from 'express';
import request from 'supertest';
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type MockInstance,
} from 'vitest';
import { QWEN_DIR, Storage } from '@qwen-code/qwen-code-core';
import { createMutationGate } from './auth.js';
import type { AcpSessionBridge } from './acp-session-bridge.js';
import type { BridgeEvent } from '@qwen-code/acp-bridge/eventBus';
import {
  mountWorkspaceAgentsRoutes,
  mountWorkspaceQualifiedAgentsRoutes,
  type WorkspaceAgentsRouteDeps,
} from './workspace-agents.js';
import {
  createSingleWorkspaceRegistry,
  type WorkspaceRuntime,
} from './workspace-registry.js';
import { arePermissionBitsEnforced } from '../test-utils/permission-bits.js';

// 【補足】Omit<T, K> は型 T からプロパティ K を除いた型（ユーティリティ型）。
// 配信時に付与される id と v（バージョン）を除いた、ルートが渡すイベント本体の形。
type RecordedEvent = Omit<BridgeEvent, 'id' | 'v'>;

// 【補足】AcpSessionBridge のスタブ。エージェントルートが使うのは publishWorkspaceEvent と
// knownClientIds 程度なので、それ以外は呼ばれたら例外を投げる（想定外の依存を検出するため）。
// `as unknown as T` は TypeScript の型チェックを迂回する二段キャスト（テスト用の割り切り）。
function buildBridgeStub(
  opts: { knownIds?: Iterable<string> } = {},
): AcpSessionBridge & {
  events: RecordedEvent[];
} {
  const events: RecordedEvent[] = [];
  const known = new Set<string>(opts.knownIds ?? []);
  return {
    events,
    publishWorkspaceEvent(event: RecordedEvent) {
      events.push(event);
    },
    knownClientIds() {
      return new Set(known);
    },
    spawnOrAttach: () => {
      throw new Error('not implemented');
    },
    loadSession: () => {
      throw new Error('not implemented');
    },
    resumeSession: () => {
      throw new Error('not implemented');
    },
    sendPrompt: () => {
      throw new Error('not implemented');
    },
    cancelSession: () => {
      throw new Error('not implemented');
    },
    subscribeEvents: () => {
      throw new Error('not implemented');
    },
    closeSession: () => {
      throw new Error('not implemented');
    },
    updateSessionMetadata: () => {
      throw new Error('not implemented');
    },
    respondToPermission: () => {
      throw new Error('not implemented');
    },
    respondToSessionPermission: () => {
      throw new Error('not implemented');
    },
    listWorkspaceSessions: () => {
      throw new Error('not implemented');
    },
    recordHeartbeat: () => {
      throw new Error('not implemented');
    },
    getHeartbeatState: () => undefined,
    getWorkspaceMcpStatus: async () => {
      throw new Error('not implemented');
    },
    getWorkspaceSkillsStatus: async () => {
      throw new Error('not implemented');
    },
    getWorkspaceProvidersStatus: async () => {
      throw new Error('not implemented');
    },
    getSessionContextStatus: async () => {
      throw new Error('not implemented');
    },
    getSessionSupportedCommandsStatus: async () => {
      throw new Error('not implemented');
    },
    setSessionModel: async () => {
      throw new Error('not implemented');
    },
    killSession: async () => true,
    detachClient: async () => {},
    sessionCount: 0,
    pendingPermissionCount: 0,
    killAllSync: () => {},
    shutdown: async () => {},
    preheat: async () => {},
  } as unknown as AcpSessionBridge & { events: RecordedEvent[] };
}

// 【補足】テスト用 express アプリを組み立てる。
// - strictNoToken: true ならトークン未設定扱いの変更系ゲート（createMutationGate）になる。
// - captureGenerationAssertion: ランタイム世代の失効を模擬する関数を注入する。
// - qualified: true なら `/workspaces/:id/agents`（ワークスペース ID 付き）ルートをマウントする。
// - trusted: false ならワークスペースを未信頼として扱う。
// parseClientId / safeBody は本番の server.ts 相当の処理を簡略化して再現したもの
// （safeBody は __proto__ 等のキーを捨ててプロトタイプ汚染を防ぐ）。
function buildApp(opts: {
  bridge: AcpSessionBridge;
  boundWorkspace: string;
  strictNoToken?: boolean;
  captureGenerationAssertion?: () => (() => void) | undefined;
  qualified?: boolean;
  trusted?: boolean;
}) {
  const app = express();
  app.use(express.json({ limit: '10mb' }));
  const mutate = createMutationGate({
    tokenConfigured: opts.strictNoToken !== true,
    requireAuth: false,
  });
  const deps: WorkspaceAgentsRouteDeps = {
    bridge: opts.bridge,
    boundWorkspace: opts.boundWorkspace,
    mutate,
    parseClientId: (req, res) => {
      const raw = req.get('x-qwen-client-id');
      if (raw === undefined || raw === '') return undefined;
      if (raw.length > 128 || !/^[A-Za-z0-9._:-]+$/.test(raw)) {
        res.status(400).json({
          error: '`X-Qwen-Client-Id` must be a non-empty token',
          code: 'invalid_client_id',
        });
        return null;
      }
      return raw;
    },
    safeBody: (req) => {
      const raw = req.body;
      if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
        return Object.create(null) as Record<string, unknown>;
      }
      const out = Object.create(null) as Record<string, unknown>;
      for (const [k, v] of Object.entries(raw as Record<string, unknown>)) {
        if (k === '__proto__' || k === 'constructor' || k === 'prototype') {
          continue;
        }
        out[k] = v;
      }
      return out;
    },
    isWorkspaceTrusted: () => opts.trusted !== false,
    ...(opts.captureGenerationAssertion
      ? { captureGenerationAssertion: opts.captureGenerationAssertion }
      : {}),
  };
  if (opts.qualified) {
    mountWorkspaceQualifiedAgentsRoutes(app, {
      ...deps,
      workspaceRegistry: createSingleWorkspaceRegistry({
        workspaceId: 'selected',
        workspaceCwd: opts.boundWorkspace,
        primary: true,
        trusted: opts.trusted !== false,
        bridge: opts.bridge,
      } as WorkspaceRuntime),
    });
  } else {
    mountWorkspaceAgentsRoutes(app, deps);
  }
  return app;
}

describe('workspace agents routes', () => {
  let tmp: string;
  let workspace: string;
  let globalDir: string;
  let getGlobalQwenDirSpy: MockInstance<typeof Storage.getGlobalQwenDir>;

  // 【補足】一時ディレクトリにワークスペースとグローバル設定ディレクトリを作り、
  // Storage.getGlobalQwenDir（通常は ~/.qwen）をスパイで一時ディレクトリへ向ける。
  // これで実ユーザーのホームディレクトリを汚さずに user レベルのエージェントを試せる。
  beforeEach(async () => {
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-serve-agents-'));
    workspace = path.join(tmp, 'workspace');
    globalDir = path.join(tmp, 'global');
    await fs.mkdir(workspace, { recursive: true });
    await fs.mkdir(globalDir, { recursive: true });
    getGlobalQwenDirSpy = vi
      .spyOn(Storage, 'getGlobalQwenDir')
      .mockReturnValue(globalDir);
  });

  afterEach(async () => {
    getGlobalQwenDirSpy.mockRestore();
    await fs.rm(tmp, { recursive: true, force: true });
  });

  // 【補足】一時ディレクトリ名を付けて、組み込みや他テストのエージェントと衝突しない名前を作る。
  function missingAgentName(prefix = 'missing-agent') {
    return `${prefix}-${path.basename(tmp)}`;
  }

  // 【補足】executionBackend（実行バックエンド指定）はデーモン経由では受け付けないことを、
  // 通常ルートとワークスペース ID 付きルートの両方（describe.each）で検証する。
  describe.each([false, true])(
    'backend rejection (qualified=%s)',
    (qualified) => {
      const prefix = qualified
        ? '/workspaces/selected/agents'
        : '/workspace/agents';

      // 【補足】作成・更新のどちらでも、executionBackend を含めると値に関係なく 422 で拒否し、
      // ファイルを書かず、イベントも配信しないことを確認する。
      it.each(['container', 'local', null])(
        'rejects create and mixed update with executionBackend=%j without writes or events',
        async (executionBackend) => {
          const bridge = buildBridgeStub();
          const app = buildApp({
            bridge,
            boundWorkspace: workspace,
            qualified,
          });
          const agentDir = path.join(workspace, QWEN_DIR, 'agents');
          await fs.mkdir(agentDir, { recursive: true });
          const original =
            '---\nname: policy-agent\ndescription: Original\n---\nComplete the requested task.\n';
          const file = path.join(agentDir, 'policy-agent.md');
          await fs.writeFile(file, original);

          const create = await request(app).post(prefix).send({
            name: 'new-policy-agent',
            description: 'New agent',
            systemPrompt: 'Complete the requested task.',
            scope: 'workspace',
            executionBackend,
          });
          expect(create.status).toBe(422);
          expect(create.body.error).toBe(
            'Daemon agents do not support executionBackend.',
          );
          const update = await request(app)
            .post(`${prefix}/policy-agent`)
            .send({
              description: 'Changed',
              executionBackend,
            });
          expect(update.status).toBe(422);
          expect(update.body.error).toBe(
            'Daemon agents do not support executionBackend.',
          );
          expect(await fs.readdir(agentDir)).toEqual(['policy-agent.md']);
          expect(await fs.readFile(file, 'utf8')).toBe(original);
          expect(bridge.events).toEqual([]);
        },
      );

      // 【補足】ただし手で書かれたファイルに既に executionBackend がある場合、無関係な項目を
      // 更新してもその値は消さずに残す。
      it('retains a manually authored backend during unrelated edits', async () => {
        const bridge = buildBridgeStub();
        const app = buildApp({ bridge, boundWorkspace: workspace, qualified });
        const agentDir = path.join(workspace, QWEN_DIR, 'agents');
        await fs.mkdir(agentDir, { recursive: true });
        const file = path.join(agentDir, 'policy-agent.md');
        await fs.writeFile(
          file,
          '---\nname: policy-agent\ndescription: Original\nexecutionBackend: container\n---\nComplete the requested task.\n',
        );
        const update = await request(app)
          .post(`${prefix}/policy-agent`)
          .send({ description: 'Changed' });
        expect(update.status).toBe(200);
        expect(await fs.readFile(file, 'utf8')).toContain(
          'executionBackend: container',
        );
      });

      // 【補足】未信頼ワークスペースでは、executionBackend の検証より先に信頼チェックで 403 になる
      // （チェックの順序が変わっていないことの確認）。
      it('retains the workspace trust refusal before processing the backend field', async () => {
        const bridge = buildBridgeStub();
        const app = buildApp({
          bridge,
          boundWorkspace: workspace,
          qualified,
          trusted: false,
        });
        const response = await request(app)
          .post(prefix)
          .send({ scope: 'workspace', executionBackend: 'container' });
        expect(response.status).toBe(403);
        expect(response.body.code).toBe('untrusted_workspace');
        expect(bridge.events).toEqual([]);
      });
    },
  );

  // 【補足】一覧には組み込みエージェント（general-purpose 等）とディスク上のプロジェクト
  // エージェントの両方が含まれ、レスポンスサイズを抑えるため systemPrompt は省かれる。
  it('lists built-in agents alongside on-disk project agents', async () => {
    const projectAgentsDir = path.join(workspace, QWEN_DIR, 'agents');
    await fs.mkdir(projectAgentsDir, { recursive: true });
    await fs.writeFile(
      path.join(projectAgentsDir, 'reviewer.md'),
      `---\nname: reviewer\ndescription: reviews PRs\n---\nyou are a reviewer agent\n`,
      'utf8',
    );

    const bridge = buildBridgeStub();
    const app = buildApp({ bridge, boundWorkspace: workspace });
    const res = await request(app).get('/workspace/agents');

    expect(res.status).toBe(200);
    const names = (res.body.agents as Array<{ name: string }>).map(
      (a) => a.name,
    );
    expect(names).toContain('reviewer');
    expect(names).toContain('general-purpose');
    const reviewerEntry = (
      res.body.agents as Array<{
        name: string;
        level: string;
        systemPrompt?: string;
      }>
    ).find((a) => a.name === 'reviewer');
    expect(reviewerEntry?.level).toBe('project');
    // Listings exclude the systemPrompt for bounded payload.
    // 一覧ではペイロードの大きさを抑えるため systemPrompt を含めない。
    expect(reviewerEntry?.systemPrompt).toBeUndefined();
  });

  // 【補足】全メタデータ項目（tools、model、mcpServers、hooks など）が作成→一覧→詳細で
  // 失われずに往復することを検証する。scope はファイルの保存先を決めるだけで永続化されないので
  // 分割代入（`{ scope: _scope, ...rest }`）で除いて比較する。一覧では mcpServers / hooks は
  // 名前の配列（mcpServerNames / hookEvents）に要約される。
  it('round-trips complete frontmatter metadata through create, list, and detail', async () => {
    const bridge = buildBridgeStub();
    const app = buildApp({ bridge, boundWorkspace: workspace });
    const config = {
      name: 'complete-agent',
      description: 'Exercises the complete daemon Agent contract',
      systemPrompt: 'You are a complete test agent.',
      scope: 'workspace',
      tools: ['read_file', 'mcp__github__search'],
      disallowedTools: ['run_shell_command', 'mcp__slack'],
      model: 'fast',
      approvalMode: 'bubble',
      maxTurns: 12,
      color: 'cyan',
      mcpServers: {
        filesystem: { type: 'stdio', command: 'node', args: ['server.js'] },
      },
      hooks: {
        PreToolUse: [
          {
            matcher: 'run_shell_command',
            hooks: [{ type: 'command', command: 'echo checking' }],
          },
        ],
      },
    };

    const create = await request(app).post('/workspace/agents').send(config);
    expect(create.status).toBe(201);
    const { scope: _scope, ...persistedConfig } = config;
    expect(create.body.agent).toMatchObject({
      ...persistedConfig,
      level: 'project',
    });

    const list = await request(app).get('/workspace/agents');
    const summary = list.body.agents.find(
      (agent: { name: string }) => agent.name === config.name,
    );
    expect(summary).toMatchObject({
      name: config.name,
      tools: config.tools,
      disallowedTools: config.disallowedTools,
      model: config.model,
      approvalMode: config.approvalMode,
      maxTurns: config.maxTurns,
      color: config.color,
      mcpServerNames: ['filesystem'],
      hookEvents: ['PreToolUse'],
    });
    expect(summary.systemPrompt).toBeUndefined();

    const detail = await request(app).get(`/workspace/agents/${config.name}`);
    expect(detail.status).toBe(200);
    expect(detail.body).toMatchObject({
      ...persistedConfig,
      level: 'project',
    });
  });

  // 【補足】クライアントには MCP サーバーの秘密値が '__redacted__' として見えている。その値のまま
  // 送り返されたら、settings.json の実際の秘密値に復元してからファイルに書き込み、
  // レスポンスでは再び redact して返すことを検証する（秘密値をクライアントへ漏らさないため）。
  it('restores selected MCP server secrets before writing an agent', async () => {
    const settingsDir = path.join(workspace, QWEN_DIR);
    await fs.mkdir(settingsDir, { recursive: true });
    await fs.writeFile(
      path.join(settingsDir, 'settings.json'),
      JSON.stringify({
        mcpServers: {
          private: {
            command: 'private-server',
            env: { PRIVATE_TOKEN: 'secret-value' },
          },
        },
      }),
      'utf8',
    );
    const app = buildApp({
      bridge: buildBridgeStub(),
      boundWorkspace: workspace,
    });

    const create = await request(app)
      .post('/workspace/agents')
      .send({
        name: 'private-agent',
        description: 'Uses a selected private MCP server',
        systemPrompt: 'Use the private MCP server.',
        scope: 'workspace',
        mcpServers: {
          private: {
            command: 'private-server',
            env: { PRIVATE_TOKEN: '__redacted__' },
          },
        },
      });

    expect(create.status).toBe(201);
    expect(create.body.agent.mcpServers.private.env).toEqual({
      PRIVATE_TOKEN: '__redacted__',
    });
    const onDisk = await fs.readFile(
      path.join(workspace, QWEN_DIR, 'agents', 'private-agent.md'),
      'utf8',
    );
    expect(onDisk).toContain('PRIVATE_TOKEN: secret-value');
    expect(onDisk).not.toContain('__redacted__');
  });

  // 【補足】LLM によるエージェント定義生成ルート（/generate）がブリッジの generateWorkspaceAgent に
  // 説明文を渡し、その結果をそのまま返すことを検証する。
  it('keeps the existing structured agent generation route unchanged', async () => {
    const bridge = buildBridgeStub();
    const generateWorkspaceAgent = vi.fn().mockResolvedValue({
      name: 'generated-agent',
      description: 'generated description',
      systemPrompt: 'generated prompt',
    });
    bridge.generateWorkspaceAgent = generateWorkspaceAgent;
    const app = buildApp({ bridge, boundWorkspace: workspace });

    const res = await request(app)
      .post('/workspace/agents/generate')
      .send({ description: 'generate an agent' });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      name: 'generated-agent',
      description: 'generated description',
      systemPrompt: 'generated prompt',
    });
    expect(generateWorkspaceAgent).toHaveBeenCalledWith(
      'generate an agent',
      undefined,
    );
  });

  // 【補足】詳細メタデータを更新でき、null や空配列/空オブジェクトを送るとその項目が削除される
  // （クリア操作）ことを検証する。
  it('updates advanced agent metadata', async () => {
    const bridge = buildBridgeStub();
    const app = buildApp({ bridge, boundWorkspace: workspace });
    await request(app).post('/workspace/agents').send({
      name: 'editable-agent',
      description: 'before',
      systemPrompt: 'before prompt',
      scope: 'workspace',
    });

    const update = await request(app)
      .post('/workspace/agents/editable-agent')
      .send({
        description: 'after',
        systemPrompt: 'after prompt',
        tools: ['read_file', 'mcp__github__search'],
        disallowedTools: ['run_shell_command'],
        model: 'fast',
        approvalMode: 'bubble',
        maxTurns: 8,
        color: 'purple',
        mcpServers: { github: { type: 'http', url: 'https://example.com' } },
        hooks: { PreToolUse: [] },
      });

    expect(update.status).toBe(200);
    expect(update.body.agent).toMatchObject({
      description: 'after',
      systemPrompt: 'after prompt',
      tools: ['read_file', 'mcp__github__search'],
      disallowedTools: ['run_shell_command'],
      model: 'fast',
      approvalMode: 'bubble',
      maxTurns: 8,
      color: 'purple',
      mcpServers: { github: { type: 'http', url: 'https://example.com' } },
      hooks: { PreToolUse: [] },
    });

    const clear = await request(app)
      .post('/workspace/agents/editable-agent')
      .send({
        model: null,
        approvalMode: null,
        maxTurns: null,
        color: null,
        tools: [],
        disallowedTools: [],
        mcpServers: {},
        hooks: {},
      });
    expect(clear.status).toBe(200);
    expect(clear.body.agent).not.toHaveProperty('model');
    expect(clear.body.agent).not.toHaveProperty('approvalMode');
    expect(clear.body.agent).not.toHaveProperty('maxTurns');
    expect(clear.body.agent).not.toHaveProperty('color');
    expect(clear.body.agent).not.toHaveProperty('mcpServers');
    expect(clear.body.agent).not.toHaveProperty('hooks');
  });

  // 【補足】デーモンを経由せずに追加されたファイルも、次の一覧取得で反映されることを検証する。
  it('GET /workspace/agents reflects out-of-band agent file changes', async () => {
    const bridge = buildBridgeStub();
    const app = buildApp({ bridge, boundWorkspace: workspace });

    // First call populates SubagentManager's cache.
    // 最初の呼び出しで SubagentManager のキャッシュが埋まる。
    let res = await request(app).get('/workspace/agents');
    expect(res.status).toBe(200);
    const before = (res.body.agents as Array<{ name: string }>).map(
      (a) => a.name,
    );
    expect(before).not.toContain('fresh-out-of-band');

    // Out-of-band: a developer / IDE adapter writes a new agent file
    // directly to disk, bypassing the daemon's POST route. Without
    // `force: true` on the LIST handler, `listSubagents()` would
    // serve the stale cache from the first call and silently miss
    // the new entry — diverging from the detail route, which always
    // re-reads disk.
    //
    // 日本語
    // 帯域外（out-of-band）の変更: 開発者や IDE アダプターがデーモンの POST ルートを通さず、
    // 新しいエージェントファイルを直接ディスクに書く。一覧ハンドラーで `force: true` を
    // 指定していなければ、`listSubagents()` は最初の呼び出し時の古いキャッシュを返し、
    // 新しいエントリを黙って見落としてしまう — 常にディスクを読み直す詳細ルートと食い違う。
    const projectAgentsDir = path.join(workspace, QWEN_DIR, 'agents');
    await fs.mkdir(projectAgentsDir, { recursive: true });
    await fs.writeFile(
      path.join(projectAgentsDir, 'fresh-out-of-band.md'),
      `---\nname: fresh-out-of-band\ndescription: out-of-band agent description\n---\nyou are the fresh out-of-band agent\n`,
      'utf8',
    );

    res = await request(app).get('/workspace/agents');
    expect(res.status).toBe(200);
    const after = (res.body.agents as Array<{ name: string }>).map(
      (a) => a.name,
    );
    expect(after).toContain('fresh-out-of-band');
  });

  // 【補足】一覧処理の途中（2 回目の世代確認時）でワークスペースランタイムの世代が閉じたら、
  // 古いランタイムの結果を返さず 503 workspace_runtime_unavailable にする。
  it('rejects a list result when the runtime generation closes in flight', async () => {
    const bridge = buildBridgeStub();
    let assertions = 0;
    const app = buildApp({
      bridge,
      boundWorkspace: workspace,
      captureGenerationAssertion: () => () => {
        assertions += 1;
        if (assertions === 2) {
          throw Object.assign(new Error('generation closed'), {
            code: 'workspace_generation_closed',
          });
        }
      },
    });

    const res = await request(app).get('/workspace/agents');

    expect(res.status).toBe(503);
    expect(res.body.code).toBe('workspace_runtime_unavailable');
    expect(assertions).toBe(2);
  });

  // 【補足】詳細ルートは一覧と異なり systemPrompt を含む完全な定義を返す。
  it('returns the full detail (with systemPrompt) on GET /workspace/agents/:agentType', async () => {
    const bridge = buildBridgeStub();
    const app = buildApp({ bridge, boundWorkspace: workspace });
    const create = await request(app).post('/workspace/agents').send({
      name: 'detail-agent',
      description: 'detail agent description',
      systemPrompt: 'you are the detail agent',
      scope: 'workspace',
    });
    expect(create.status).toBe(201);

    const res = await request(app).get('/workspace/agents/detail-agent');
    expect(res.status).toBe(200);
    expect(res.body.name).toBe('detail-agent');
    expect(res.body.systemPrompt).toBe('you are the detail agent');
    expect(res.body.isBuiltin).toBe(false);
    expect(res.body.level).toBe('project');
  });

  // 【補足】同名のエージェントが project と user の両レベルにあると通常は project が優先
  // （user 側が隠れる = shadowed）。?scope=global を付ければ user 側を取得できる。
  it('returns a shadowed user agent when GET specifies global scope', async () => {
    const bridge = buildBridgeStub();
    const app = buildApp({ bridge, boundWorkspace: workspace });
    await request(app).post('/workspace/agents').send({
      name: 'shadowed-agent',
      description: 'project description',
      systemPrompt: 'project prompt',
      scope: 'workspace',
    });
    await request(app).post('/workspace/agents').send({
      name: 'shadowed-agent',
      description: 'user description',
      systemPrompt: 'user prompt',
      scope: 'global',
    });

    const res = await request(app).get(
      '/workspace/agents/shadowed-agent?scope=global',
    );

    expect(res.status).toBe(200);
    expect(res.body.level).toBe('user');
    expect(res.body.systemPrompt).toBe('user prompt');
  });

  // 【補足】存在しないエージェント名は 404 agent_not_found。
  it('returns 404 agent_not_found for unknown agent', async () => {
    const bridge = buildBridgeStub();
    const app = buildApp({ bridge, boundWorkspace: workspace });
    const name = missingAgentName();
    const res = await request(app).get(`/workspace/agents/${name}`);
    expect(res.status).toBe(404);
    expect(res.body.code).toBe('agent_not_found');
  });

  // 【補足】ファイル名ではなくフロントマターの name で、大文字小文字を区別せずに検索する。
  it('matches frontmatter name case-insensitively', async () => {
    const projectAgentsDir = path.join(workspace, QWEN_DIR, 'agents');
    await fs.mkdir(projectAgentsDir, { recursive: true });
    await fs.writeFile(
      path.join(projectAgentsDir, 'casey.md'),
      `---\nname: CaseInsensitive-Agent\ndescription: case insensitive lookup test\n---\nyou are a test agent\n`,
      'utf8',
    );

    const bridge = buildBridgeStub();
    const app = buildApp({ bridge, boundWorkspace: workspace });
    const res = await request(app).get(
      '/workspace/agents/caseinsensitive-agent',
    );
    expect(res.status).toBe(200);
    expect(res.body.name).toBe('CaseInsensitive-Agent');
  });

  // 【補足】scope=workspace で作成すると `<workspace>/.qwen/agents/<name>.md` に書かれ、
  // 'agent_changed'（change: 'created'）イベントが 1 件配信される。
  it('creates a project-level agent and emits agent_changed', async () => {
    const bridge = buildBridgeStub();
    const app = buildApp({ bridge, boundWorkspace: workspace });
    const res = await request(app).post('/workspace/agents').send({
      name: 'tester',
      description: 'runs tests in the project',
      systemPrompt: 'you are a tester agent',
      scope: 'workspace',
    });
    expect(res.status).toBe(201);
    expect(res.body.ok).toBe(true);
    expect(res.body.agent.name).toBe('tester');
    expect(res.body.agent.level).toBe('project');

    const events = (bridge as unknown as { events: RecordedEvent[] }).events;
    expect(events).toHaveLength(1);
    expect(events[0]?.type).toBe('agent_changed');
    expect(events[0]?.data).toMatchObject({
      change: 'created',
      name: 'tester',
      level: 'project',
    });

    // File was actually written.
    // ファイルが実際に書き込まれたこと。
    const onDisk = await fs.readFile(
      path.join(workspace, QWEN_DIR, 'agents', 'tester.md'),
      'utf8',
    );
    expect(onDisk).toContain('name: tester');
  });

  // 【補足】書き込み直前（3 回目の世代確認）でランタイムが閉じたら 503 で拒否し、ファイルも
  // イベントも残さない。古いランタイムに対する変更が確定するのを防ぐ。
  it('rejects agent creation when the runtime closes at commit', async () => {
    const bridge = buildBridgeStub();
    let assertions = 0;
    const app = buildApp({
      bridge,
      boundWorkspace: workspace,
      captureGenerationAssertion: () => () => {
        assertions += 1;
        if (assertions === 3) {
          const error = new Error('generation closed');
          error.name = 'WorkspaceGenerationClosedError';
          Object.assign(error, { code: 'workspace_generation_closed' });
          throw error;
        }
      },
    });

    const res = await request(app).post('/workspace/agents').send({
      scope: 'workspace',
      name: 'blocked-agent',
      description: 'must not persist',
      systemPrompt: 'must not persist',
    });

    expect(res.status).toBe(503);
    expect(res.body.code).toBe('workspace_runtime_unavailable');
    await expect(
      fs.access(path.join(workspace, QWEN_DIR, 'agents', 'blocked-agent.md')),
    ).rejects.toMatchObject({ code: 'ENOENT' });
    expect(bridge.events).toEqual([]);
  });

  // 【補足】scope=global ならグローバル設定ディレクトリ（~/.qwen 相当）の agents に書く。
  it('creates a user-level agent when scope=global', async () => {
    const bridge = buildBridgeStub();
    const app = buildApp({ bridge, boundWorkspace: workspace });
    const res = await request(app).post('/workspace/agents').send({
      name: 'global-helper',
      description: 'cross-workspace helper',
      systemPrompt: 'you are a helper agent',
      scope: 'global',
    });
    expect(res.status).toBe(201);
    expect(res.body.agent.level).toBe('user');
    const onDisk = await fs.readFile(
      path.join(globalDir, 'agents', 'global-helper.md'),
      'utf8',
    );
    expect(onDisk).toContain('name: global-helper');
  });

  // 【補足】同じレベルに同名のエージェントがあれば 409 で拒否する（上書きしない）。
  it('returns 409 agent_already_exists when name collides at the same level', async () => {
    const bridge = buildBridgeStub();
    const app = buildApp({ bridge, boundWorkspace: workspace });
    const body = {
      name: 'duplicate',
      description: 'first description',
      systemPrompt: 'you are the duplicate agent',
      scope: 'workspace' as const,
    };
    const first = await request(app).post('/workspace/agents').send(body);
    expect(first.status).toBe(201);
    const second = await request(app).post('/workspace/agents').send(body);
    expect(second.status).toBe(409);
    expect(second.body.code).toBe('agent_already_exists');
  });

  // 【補足】組み込みエージェントと同じ名前での作成は 422 で拒否する（組み込みの乗っ取り防止）。
  it.each(['general-purpose', 'explore'])(
    'rejects 422 invalid_config when create uses builtin agent name %s',
    async (name) => {
      const bridge = buildBridgeStub();
      const app = buildApp({ bridge, boundWorkspace: workspace });
      const res = await request(app).post('/workspace/agents').send({
        name,
        description: 'a description longer than ten chars',
        systemPrompt: 'this is a system prompt',
        scope: 'workspace',
      });
      expect(res.status).toBe(422);
      expect(res.body.code).toBe('invalid_config');
      expect(res.body.error).toMatch(/built-in/i);
    },
  );

  // 【補足】name / description / systemPrompt などの必須項目が無ければ 422。
  it('returns 422 invalid_config for missing required fields', async () => {
    const bridge = buildBridgeStub();
    const app = buildApp({ bridge, boundWorkspace: workspace });
    const res = await request(app)
      .post('/workspace/agents')
      .send({ scope: 'workspace' });
    expect(res.status).toBe(422);
    expect(res.body.code).toBe('invalid_config');
  });

  // 【補足】scope は 'workspace' か 'global' のみ。'project' などは 400 invalid_scope。
  it('returns 400 invalid_scope for bad scope value', async () => {
    const bridge = buildBridgeStub();
    const app = buildApp({ bridge, boundWorkspace: workspace });
    const res = await request(app).post('/workspace/agents').send({
      name: 'a-name',
      description: 'a description longer than ten chars',
      systemPrompt: 'this is the system prompt',
      scope: 'project',
    });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_scope');
  });

  // 【補足】更新すると 2 件目の agent_changed（change: 'updated'）が配信される（1 件目は作成時）。
  it('updates an existing project-level agent and emits agent_changed', async () => {
    const bridge = buildBridgeStub();
    const app = buildApp({ bridge, boundWorkspace: workspace });
    await request(app).post('/workspace/agents').send({
      name: 'updatable',
      description: 'old description',
      systemPrompt: 'you are an updatable agent',
      scope: 'workspace',
    });
    const res = await request(app)
      .post('/workspace/agents/updatable')
      .send({ description: 'new description' });
    expect(res.status).toBe(200);
    expect(res.body.agent.description).toBe('new description');
    const events = (bridge as unknown as { events: RecordedEvent[] }).events;
    const changeEvents = events.filter((e) => e.type === 'agent_changed');
    expect(changeEvents).toHaveLength(2);
    expect(changeEvents[1]?.data).toMatchObject({
      change: 'updated',
      name: 'updatable',
      level: 'project',
    });
  });

  // 【補足】存在しないエージェントの更新は 404。
  it('returns 404 agent_not_found when updating an unknown agent', async () => {
    const bridge = buildBridgeStub();
    const app = buildApp({ bridge, boundWorkspace: workspace });
    const name = missingAgentName();
    const res = await request(app)
      .post(`/workspace/agents/${name}`)
      .send({ description: 'x' });
    expect(res.status).toBe(404);
    expect(res.body.code).toBe('agent_not_found');
  });

  // 【補足】組み込みエージェントは読み取り専用で、更新は 403 agent_readonly。
  it('returns 403 agent_readonly when updating a built-in agent', async () => {
    const bridge = buildBridgeStub();
    const app = buildApp({ bridge, boundWorkspace: workspace });
    const res = await request(app)
      .post('/workspace/agents/general-purpose')
      .send({ description: 'rewritten' });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('agent_readonly');
  });

  // 【補足】削除は 204（本文なし）を返し、最後に change: 'deleted' のイベントが配信される。
  it('deletes a project-level agent and emits agent_changed', async () => {
    const bridge = buildBridgeStub();
    const app = buildApp({ bridge, boundWorkspace: workspace });
    await request(app).post('/workspace/agents').send({
      name: 'temporary',
      description: 'temp description',
      systemPrompt: 'you are a temp agent',
      scope: 'workspace',
    });
    const res = await request(app).delete('/workspace/agents/temporary');
    expect(res.status).toBe(204);
    const events = (bridge as unknown as { events: RecordedEvent[] }).events;
    const changeEvents = events.filter((e) => e.type === 'agent_changed');
    expect(changeEvents.at(-1)?.data).toMatchObject({
      change: 'deleted',
      name: 'temporary',
      level: 'project',
    });
  });

  // 【補足】組み込みエージェントの削除は scope 指定の有無にかかわらず 403。
  it.each(['', '?scope=workspace'])(
    'returns 403 agent_readonly when deleting a built-in agent with scope %s',
    async (scope) => {
      const bridge = buildBridgeStub();
      const app = buildApp({ bridge, boundWorkspace: workspace });
      const res = await request(app).delete(
        `/workspace/agents/general-purpose${scope}`,
      );
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('agent_readonly');
    },
  );

  // 【補足】存在しないエージェントの削除は 404。
  it('returns 404 when deleting a missing agent', async () => {
    const bridge = buildBridgeStub();
    const app = buildApp({ bridge, boundWorkspace: workspace });
    const name = missingAgentName();
    const res = await request(app).delete(`/workspace/agents/${name}`);
    expect(res.status).toBe(404);
    expect(res.body.code).toBe('agent_not_found');
  });

  // 【補足】トークン未設定で strict な変更系ゲートを使った場合、変更系 POST は 401 token_required で
  // 拒否される（フェイルクローズ）。ルートが mutate ゲートを正しく適用していることの確認。
  it('refuses POST when the injected strict gate fails closed', async () => {
    const bridge = buildBridgeStub();
    const app = buildApp({
      bridge,
      boundWorkspace: workspace,
      strictNoToken: true,
    });
    const res = await request(app).post('/workspace/agents').send({
      name: 'a-name',
      description: 'a description longer than ten chars',
      systemPrompt: 'this is the system prompt',
      scope: 'workspace',
    });
    expect(res.status).toBe(401);
    expect(res.body.code).toBe('token_required');
  });

  // 【補足】X-Qwen-Client-Id ヘッダーの値がブリッジの既知クライアントに無ければ 400。
  // イベントの発信元（originatorClientId）を詐称させないため。
  it('rejects 400 invalid_client_id for unknown X-Qwen-Client-Id', async () => {
    const bridge = buildBridgeStub({ knownIds: ['client_known'] });
    const app = buildApp({ bridge, boundWorkspace: workspace });
    const res = await request(app)
      .post('/workspace/agents')
      .set('X-Qwen-Client-Id', 'client_stranger')
      .send({
        name: 'a-name',
        description: 'a description longer than ten chars',
        systemPrompt: 'this is the system prompt',
        scope: 'workspace',
      });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_client_id');
  });

  // 【補足】名前の前後の空白は除去してから保存する。
  it('trims leading/trailing whitespace on the agent name', async () => {
    const bridge = buildBridgeStub();
    const app = buildApp({ bridge, boundWorkspace: workspace });
    const res = await request(app).post('/workspace/agents').send({
      name: '  trimmed-name  ',
      description: 'a description longer than ten chars',
      systemPrompt: 'you are a trimmed name agent',
      scope: 'workspace',
    });
    expect(res.status).toBe(201);
    expect(res.body.agent.name).toBe('trimmed-name');
    // File on disk uses the trimmed name; the original-with-spaces
    // version must NOT exist (would otherwise be unfindable via
    // case-insensitive lookup).
    //
    // 日本語
    // ディスク上のファイルは空白除去後の名前を使う。空白付きの元の名前のファイルは
    // 存在してはならない（存在すると大文字小文字を区別しない検索で見つけられなくなる）。
    const onDisk = await fs.readFile(
      path.join(workspace, QWEN_DIR, 'agents', 'trimmed-name.md'),
      'utf8',
    );
    expect(onDisk).toContain('name: trimmed-name');
  });

  // 【補足】model に数値を渡すなど、スカラー項目の型が違えば 422（エラーに項目名と期待型を含む）。
  it('returns 422 invalid_config when scalar field has wrong type on create', async () => {
    const bridge = buildBridgeStub();
    const app = buildApp({ bridge, boundWorkspace: workspace });
    const res = await request(app).post('/workspace/agents').send({
      name: 'wrong-type',
      description: 'a description longer than ten chars',
      systemPrompt: 'you are a wrong-type test agent',
      scope: 'workspace',
      model: 123,
    });
    expect(res.status).toBe(422);
    expect(res.body.code).toBe('invalid_config');
    expect(res.body.error).toMatch(/model.*string/);
  });

  // 【補足】approvalMode は既定の値（APPROVAL_MODES）以外を拒否する。
  it('returns 422 invalid_config for unknown approvalMode', async () => {
    const bridge = buildBridgeStub();
    const app = buildApp({ bridge, boundWorkspace: workspace });
    const res = await request(app).post('/workspace/agents').send({
      name: 'bad-mode',
      description: 'a description longer than ten chars',
      systemPrompt: 'you are a bad-mode test agent',
      scope: 'workspace',
      approvalMode: 'rampage',
    });
    expect(res.status).toBe(422);
    expect(res.body.code).toBe('invalid_config');
    expect(res.body.error).toMatch(/approvalMode/);
  });

  // 【補足】permissionMode（互換用の別名項目）も未知の値は拒否する。
  it('returns 422 invalid_config for unknown permissionMode', async () => {
    const bridge = buildBridgeStub();
    const app = buildApp({ bridge, boundWorkspace: workspace });
    const res = await request(app).post('/workspace/agents').send({
      name: 'bad-permission-mode',
      description: 'a description longer than ten chars',
      systemPrompt: 'you are a bad permission mode test agent',
      scope: 'workspace',
      permissionMode: 'invalid',
    });
    expect(res.status).toBe(422);
    expect(res.body.code).toBe('invalid_config');
    expect(res.body.error).toMatch(/permissionMode/);
  });

  // 【補足】permissionMode 単独で保存・取得でき、null 送信で削除できる。
  it('round-trips and clears permissionMode without approvalMode', async () => {
    const bridge = buildBridgeStub();
    const app = buildApp({ bridge, boundWorkspace: workspace });
    const create = await request(app).post('/workspace/agents').send({
      name: 'permission-mode-agent',
      description: 'an agent using the compatibility permission mode',
      systemPrompt: 'you are a permission mode test agent',
      scope: 'workspace',
      permissionMode: 'plan',
    });

    expect(create.status).toBe(201);
    expect(create.body.agent.permissionMode).toBe('plan');

    const clear = await request(app)
      .post('/workspace/agents/permission-mode-agent')
      .send({ permissionMode: null });

    expect(clear.status).toBe(200);
    expect(clear.body.agent).not.toHaveProperty('permissionMode');
  });

  // 【補足】runConfig（実行上限: max_turns / max_time_minutes）は未知のキーを黙って捨て、
  // 既知キーの値が不正（負数など）なら 422 にする。
  it('strips unknown runConfig keys and rejects malformed values', async () => {
    const bridge = buildBridgeStub();
    const app = buildApp({ bridge, boundWorkspace: workspace });
    // Unknown keys are silently dropped, valid known keys preserved.
    // 未知のキーは黙って捨て、有効な既知キーは保持する。
    const res = await request(app)
      .post('/workspace/agents')
      .send({
        name: 'run-config',
        description: 'a description longer than ten chars',
        systemPrompt: 'you are a run-config test agent',
        scope: 'workspace',
        runConfig: { max_turns: 5, mystery_field: 'oops' },
      });
    expect(res.status).toBe(201);
    expect(res.body.agent.runConfig).toEqual({ max_turns: 5 });

    // Malformed known field fails closed.
    // 既知の項目が不正な形ならフェイルクローズ（拒否）する。
    const res2 = await request(app)
      .post('/workspace/agents')
      .send({
        name: 'run-config-bad',
        description: 'a description longer than ten chars',
        systemPrompt: 'you are a run-config bad agent',
        scope: 'workspace',
        runConfig: { max_turns: -1 },
      });
    expect(res2.status).toBe(422);
    expect(res2.body.code).toBe('invalid_config');
  });

  // 【補足】?scope= を複数指定した場合は配列として解釈されるので、曖昧さを避けて 400 にする。
  it('rejects 400 invalid_scope on repeated ?scope= query', async () => {
    const bridge = buildBridgeStub();
    const app = buildApp({ bridge, boundWorkspace: workspace });
    // Express parses repeated query params as an array; we should
    // fail-closed rather than treating it as absent.
    // Express は繰り返されたクエリパラメーターを配列として解析する。指定なしとして扱うのではなく
    // フェイルクローズ（拒否）すべき。
    const res = await request(app).delete(
      '/workspace/agents/some-name?scope=workspace&scope=global',
    );
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_scope');
  });

  // 【補足】更新項目が 1 つも無い空ボディの更新は 400。
  it('rejects 400 invalid_config for empty update body', async () => {
    const bridge = buildBridgeStub();
    const app = buildApp({ bridge, boundWorkspace: workspace });
    await request(app).post('/workspace/agents').send({
      name: 'has-fields',
      description: 'a description longer than ten chars',
      systemPrompt: 'you are a has-fields test agent',
      scope: 'workspace',
    });
    const res = await request(app)
      .post('/workspace/agents/has-fields')
      .send({});
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_config');
  });

  // 【補足】既知のクライアント ID を付けて作成・更新・削除すると、3 件の agent_changed すべてに
  // originatorClientId が付き、created → updated → deleted の順で配信されることを検証する。
  it('stamps originatorClientId on agent_changed for known clients (create / update / delete)', async () => {
    const bridge = buildBridgeStub({ knownIds: ['client_audit'] });
    const app = buildApp({ bridge, boundWorkspace: workspace });

    // Create with a stamped client id.
    // クライアント ID を付けて作成する。
    const createRes = await request(app)
      .post('/workspace/agents')
      .set('X-Qwen-Client-Id', 'client_audit')
      .send({
        name: 'audited',
        description: 'a description longer than ten chars',
        systemPrompt: 'you are an audited agent',
        scope: 'workspace',
      });
    expect(createRes.status).toBe(201);

    // Update with the same client id.
    // 同じクライアント ID で更新する。
    const updateRes = await request(app)
      .post('/workspace/agents/audited')
      .set('X-Qwen-Client-Id', 'client_audit')
      .send({ description: 'a NEW description longer than ten chars' });
    expect(updateRes.status).toBe(200);
    expect(updateRes.body.changed).toBe(true);

    // Delete with the same client id.
    // 同じクライアント ID で削除する。
    const deleteRes = await request(app)
      .delete('/workspace/agents/audited')
      .set('X-Qwen-Client-Id', 'client_audit');
    expect(deleteRes.status).toBe(204);

    const events = (bridge as unknown as { events: RecordedEvent[] }).events;
    const agentEvents = events.filter((e) => e.type === 'agent_changed');
    expect(agentEvents).toHaveLength(3);
    // All three must be stamped with the originator id so audit /
    // echo-suppression on the SDK side can attribute them.
    // 3 件すべてに発信元 ID が付いていなければならない。そうすれば SDK 側の監査や
    // エコー抑止（自分の操作で発生したイベントを無視する処理）が発信元を特定できる。
    for (const evt of agentEvents) {
      expect(evt.originatorClientId).toBe('client_audit');
    }
    // Sequence: created → updated → deleted.
    // 配信される順序は created → updated → deleted の順。
    expect(
      agentEvents.map((e) => (e.data as { change: string }).change),
    ).toEqual(['created', 'updated', 'deleted']);
  });

  // 【補足】`../etc/passwd` のようなパストラバーサル形の名前はルートの入口で 400 にする。
  it('returns 400 invalid_agent_type for path-traversal-shaped agentType', async () => {
    const bridge = buildBridgeStub();
    const app = buildApp({ bridge, boundWorkspace: workspace });
    // The readdir-based scan in `findSubagentByNameAtLevel` already
    // protects against path traversal (filenames are matched, not
    // joined-and-resolved), but the route-level regex check fails
    // fast at the boundary so unsafe-shaped names never reach
    // SubagentManager.
    //
    // 日本語
    // `findSubagentByNameAtLevel` の readdir ベースの走査は、すでにパストラバーサルを防いでいる
    // （ファイル名を照合するだけで、パスを連結・解決しない）。しかしルート層の正規表現チェックで
    // 境界において早期に失敗させ、危険な形の名前が SubagentManager に届かないようにしている。
    const res = await request(app).get('/workspace/agents/..%2Fetc%2Fpasswd');
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_agent_type');
  });

  // 【補足】65 文字以上（上限超過）の名前も 400。
  it('rejects 400 invalid_agent_type for over-long agentType', async () => {
    const bridge = buildBridgeStub();
    const app = buildApp({ bridge, boundWorkspace: workspace });
    const longName = 'a'.repeat(65);
    const res = await request(app).delete(`/workspace/agents/${longName}`);
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_agent_type');
  });

  // Where permission bits do not bind (Windows ignores them; root holding
  // CAP_DAC_OVERRIDE bypasses them) the user-agents directory stays
  // writable, the unlink succeeds, and the partial-delete path this test
  // exercises is unreachable. SubagentManager's `unlink` import
  // (`import * as fs from 'fs/promises'`) creates a sealed namespace
  // object that vitest can't `spyOn`, so a per-platform mock is also
  // off-limits. The route logic itself is platform-agnostic; the Ubuntu +
  // macOS runs cover it.
  //
  // 日本語
  // パーミッションビットが効かない環境（Windows は無視する。CAP_DAC_OVERRIDE を持つ root は
  // 迂回する）では、ユーザーエージェントのディレクトリは書き込み可能なままで unlink が成功し、
  // このテストが試す「部分的な削除」の経路には到達できない。SubagentManager の `unlink` の
  // インポート（`import * as fs from 'fs/promises'`）は封印された名前空間オブジェクトになり、
  // vitest で `spyOn` できないので、プラットフォーム別のモックも使えない。ルートの処理自体は
  // プラットフォームに依存しないので、Ubuntu と macOS の実行で網羅できる。
  // 【補足】it.skipIf(条件) は条件が真ならテストをスキップする。
  it.skipIf(!arePermissionBitsEnforced())(
    'returns 500 agent_delete_partial when one level unlink silently fails',
    async () => {
      const bridge = buildBridgeStub();
      const app = buildApp({ bridge, boundWorkspace: workspace });

      // Set up a project-level agent.
      // project レベルのエージェントを用意する。
      await request(app).post('/workspace/agents').send({
        name: 'partial-target',
        description: 'a description longer than ten chars',
        systemPrompt: 'you are a partial-target agent',
        scope: 'workspace',
      });
      // Set up a user-level shadow with the same name.
      // 同名の user レベルのエージェント（隠れる側）を用意する。
      await request(app).post('/workspace/agents').send({
        name: 'partial-target',
        description: 'a description longer than ten chars',
        systemPrompt: 'you are a partial-target user agent',
        scope: 'global',
      });

      // Lock the user-level agent's containing directory so the unlink
      // raises EACCES — `SubagentManager.deleteSubagent` swallows the
      // error and returns "success" because the project-level unlink
      // worked. Without this PR's per-level `fs.access` verification,
      // the route would 204 and publish a misleading `agent_changed`
      // event for the user-level file that's still on disk.
      //
      // 日本語
      // user レベルのエージェントを含むディレクトリをロックして unlink に EACCES を起こさせる。
      // `SubagentManager.deleteSubagent` はこのエラーを握りつぶし、project レベルの unlink が
      // 成功したので「成功」を返す。この PR で入ったレベルごとの `fs.access` による確認が無ければ、
      // ルートは 204 を返し、まだディスクに残っている user レベルのファイルについて誤解を招く
      // `agent_changed` イベントを配信してしまう。
      const userAgentsDir = path.join(globalDir, 'agents');
      const userPath = path.join(userAgentsDir, 'partial-target.md');
      const originalMode = (await fs.stat(userAgentsDir)).mode;
      await fs.chmod(userAgentsDir, 0o555); // r-x: blocks unlink （読み取り+実行のみ: unlink を阻止）
      try {
        const res = await request(app).delete(
          '/workspace/agents/partial-target',
        );
        expect(res.status).toBe(500);
        expect(res.body.code).toBe('agent_delete_partial');
        expect(res.body.removedLevels).toEqual(['project']);
        expect(res.body.remainingLevels).toEqual(['user']);

        // Event fan-out: only one event for the level that actually
        // disappeared. The remaining level (still on disk) must NOT
        // emit a misleading deleted event.
        //
        // 日本語
        // イベント配信: 実際に消えたレベルについてのみ 1 件。残っている（まだディスク上にある）
        // レベルについて誤解を招く deleted イベントを出してはならない。
        const events = (bridge as unknown as { events: RecordedEvent[] })
          .events;
        const deletedEvents = events.filter(
          (e) =>
            e.type === 'agent_changed' &&
            (e.data as { change: string }).change === 'deleted',
        );
        expect(deletedEvents).toHaveLength(1);
        expect((deletedEvents[0]?.data as { level: string }).level).toBe(
          'project',
        );

        // Verify the user-level file is still on disk.
        // user レベルのファイルがまだディスク上にあることを確認する。
        await expect(fs.access(userPath)).resolves.toBeUndefined();
      } finally {
        // Restore permissions so afterEach's rmdir succeeds.
        // afterEach のディレクトリ削除が成功するよう、パーミッションを元に戻す。
        await fs.chmod(userAgentsDir, originalMode);
      }
    },
  );

  // 【補足】?scope=workspace 付きの削除は project レベルのファイルだけを消し、同名の user レベルは
  // 残す。イベントも project レベルの 1 件だけ。
  it('DELETE /workspace/agents/:agentType?scope=workspace removes only the project shadow', async () => {
    const bridge = buildBridgeStub();
    const app = buildApp({ bridge, boundWorkspace: workspace });
    await request(app).post('/workspace/agents').send({
      name: 'scoped-delete',
      description: 'a description longer than ten chars',
      systemPrompt: 'you are a scoped-delete project agent',
      scope: 'workspace',
    });
    await request(app).post('/workspace/agents').send({
      name: 'scoped-delete',
      description: 'a description longer than ten chars',
      systemPrompt: 'you are a scoped-delete user agent',
      scope: 'global',
    });

    const res = await request(app).delete(
      '/workspace/agents/scoped-delete?scope=workspace',
    );
    expect(res.status).toBe(204);

    // Project file gone; user file still exists.
    // project のファイルは消え、user のファイルは残っている。
    await expect(
      fs.access(path.join(workspace, QWEN_DIR, 'agents', 'scoped-delete.md')),
    ).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(
      fs.access(path.join(globalDir, 'agents', 'scoped-delete.md')),
    ).resolves.toBeUndefined();

    // Exactly one agent_changed event, at project level.
    // agent_changed イベントは project レベルの 1 件のみ。
    const events = (bridge as unknown as { events: RecordedEvent[] }).events;
    const deleteEvents = events.filter(
      (e) =>
        e.type === 'agent_changed' &&
        (e.data as { change: string }).change === 'deleted',
    );
    expect(deleteEvents).toHaveLength(1);
    expect((deleteEvents[0]?.data as { level: string }).level).toBe('project');
  });

  // 【補足】?scope=global 付きの更新は、project に隠れている user レベルの定義を更新し、
  // project レベルの定義には触れない。
  it('POST /workspace/agents/:agentType?scope=global updates the user shadow', async () => {
    const bridge = buildBridgeStub();
    const app = buildApp({ bridge, boundWorkspace: workspace });
    await request(app).post('/workspace/agents').send({
      name: 'scoped-update',
      description: 'a description longer than ten chars',
      systemPrompt: 'you are a scoped-update project agent',
      scope: 'workspace',
    });
    await request(app).post('/workspace/agents').send({
      name: 'scoped-update',
      description: 'a description longer than ten chars',
      systemPrompt: 'you are a scoped-update user agent',
      scope: 'global',
    });

    const res = await request(app)
      .post('/workspace/agents/scoped-update?scope=global')
      .send({ description: 'NEW user-level description (longer than ten)' });
    expect(res.status).toBe(200);
    expect(res.body.changed).toBe(true);
    expect(res.body.agent.level).toBe('user');
    expect(res.body.agent.description).toBe(
      'NEW user-level description (longer than ten)',
    );

    // Project-level definition is untouched.
    // project レベルの定義は変更されていない。
    const projectFile = await fs.readFile(
      path.join(workspace, QWEN_DIR, 'agents', 'scoped-update.md'),
      'utf8',
    );
    expect(projectFile).toContain('a description longer than ten chars');
  });

  // 【補足】空白だけの systemPrompt は作成時に 422。
  it('rejects 422 when create has whitespace-only systemPrompt', async () => {
    const bridge = buildBridgeStub();
    const app = buildApp({ bridge, boundWorkspace: workspace });
    const res = await request(app).post('/workspace/agents').send({
      name: 'whitespace-prompt',
      description: 'a description longer than ten chars',
      systemPrompt: '   \n  \t  ',
      scope: 'workspace',
    });
    expect(res.status).toBe(422);
    expect(res.body.code).toBe('invalid_config');
    expect(res.body.error).toMatch(/systemPrompt.*non-empty/);
  });

  // 【補足】更新時も空白だけの systemPrompt は 422。
  it('rejects 422 when update has whitespace-only systemPrompt', async () => {
    const bridge = buildBridgeStub();
    const app = buildApp({ bridge, boundWorkspace: workspace });
    await request(app).post('/workspace/agents').send({
      name: 'prompt-target',
      description: 'a description longer than ten chars',
      systemPrompt: 'you are a prompt-target agent',
      scope: 'workspace',
    });
    const res = await request(app)
      .post('/workspace/agents/prompt-target')
      .send({ systemPrompt: '\n\n  \t' });
    expect(res.status).toBe(422);
    expect(res.body.code).toBe('invalid_config');
  });

  // 【補足】詳細レスポンスの runConfig は許可リストのキーだけを出力する（core 側の型拡張が無断で漏れないように）。
  it('toDetail.runConfig only emits the documented fields', async () => {
    const bridge = buildBridgeStub();
    const app = buildApp({ bridge, boundWorkspace: workspace });
    await request(app)
      .post('/workspace/agents')
      .send({
        name: 'detail-pick',
        description: 'a description longer than ten chars',
        systemPrompt: 'you are a detail-pick agent',
        scope: 'workspace',
        runConfig: { max_time_minutes: 5, max_turns: 7 },
      });
    const res = await request(app).get('/workspace/agents/detail-pick');
    expect(res.status).toBe(200);
    // Detail must contain ONLY the whitelisted runConfig keys; if
    // `SubagentConfig.runConfig` ever gains a new field in core, this
    // assertion fails until the route schema is updated explicitly.
    //
    // 日本語
    // 詳細には許可リストにある runConfig のキーだけが含まれなければならない。core の
    // `SubagentConfig.runConfig` に新しい項目が増えたら、ルートのスキーマを明示的に更新するまで
    // この検証は失敗する。
    expect(Object.keys(res.body.runConfig).sort()).toEqual([
      'max_time_minutes',
      'max_turns',
    ]);
  });

  // 【補足】空白だけの description は更新時も 422（作成時と挙動をそろえる）。
  it('rejects 422 when update body has whitespace-only description', async () => {
    const bridge = buildBridgeStub();
    const app = buildApp({ bridge, boundWorkspace: workspace });
    await request(app).post('/workspace/agents').send({
      name: 'whitespace-target',
      description: 'a description longer than ten chars',
      systemPrompt: 'you are a whitespace target agent',
      scope: 'workspace',
    });
    // Update path used to silently accept "   " and overwrite the
    // description with blank — divergent from create which 422s.
    // 以前は更新経路が "   " を黙って受け入れ、説明を空白で上書きしていた — 422 を返す作成と食い違っていた。
    const res = await request(app)
      .post('/workspace/agents/whitespace-target')
      .send({ description: '   ' });
    expect(res.status).toBe(422);
    expect(res.body.code).toBe('invalid_config');
    expect(res.body.error).toMatch(/non-empty/);
  });

  // 【補足】runConfig の一部だけを同じ値で送った場合、省略したキーは既存値を保持するとみなし、
  // 変更なし（changed: false）と判定してファイル書き込みもイベント配信もしない。
  it('detects no-op partial runConfig update (preserves omitted keys)', async () => {
    const bridge = buildBridgeStub();
    const app = buildApp({ bridge, boundWorkspace: workspace });
    await request(app)
      .post('/workspace/agents')
      .send({
        name: 'runconfig-noop',
        description: 'a description longer than ten chars',
        systemPrompt: 'you are a runconfig-noop agent',
        scope: 'workspace',
        runConfig: { max_time_minutes: 30, max_turns: 10 },
      });
    const eventsBefore = (bridge as unknown as { events: RecordedEvent[] })
      .events.length;

    // Partial update with the SAME max_time_minutes value. Without the
    // fix, isNoOpUpdate compared `undefined !== existing.max_turns` →
    // true and re-wrote the file + emitted agent_changed.
    //
    // 日本語
    // 同じ max_time_minutes 値での部分更新。修正前は isNoOpUpdate が `undefined !== existing.max_turns`
    // を比較して true になり、ファイルを書き直して agent_changed を配信していた。
    const res = await request(app)
      .post('/workspace/agents/runconfig-noop')
      .send({ runConfig: { max_time_minutes: 30 } });
    expect(res.status).toBe(200);
    expect(res.body.changed).toBe(false);

    const events = (bridge as unknown as { events: RecordedEvent[] }).events;
    expect(events.length).toBe(eventsBefore);
  });

  // 【補足】runConfig の一部が実際に変われば書き込み、省略したキーは既存値とマージされる。
  it('detects real partial runConfig change and writes', async () => {
    const bridge = buildBridgeStub();
    const app = buildApp({ bridge, boundWorkspace: workspace });
    await request(app)
      .post('/workspace/agents')
      .send({
        name: 'runconfig-real',
        description: 'a description longer than ten chars',
        systemPrompt: 'you are a runconfig-real agent',
        scope: 'workspace',
        runConfig: { max_time_minutes: 30, max_turns: 10 },
      });
    const res = await request(app)
      .post('/workspace/agents/runconfig-real')
      .send({ runConfig: { max_time_minutes: 45 } });
    expect(res.status).toBe(200);
    expect(res.body.changed).toBe(true);
    // Merged result preserves max_turns from existing.
    // マージ結果は既存の max_turns を保持する。
    expect(res.body.agent.runConfig).toEqual({
      max_time_minutes: 45,
      max_turns: 10,
    });
  });

  // 【補足】mcpServers / hooks のような入れ子オブジェクトも深い比較で同一なら変更なしと判定する。
  it('detects unchanged MCP servers and hooks as a no-op', async () => {
    const bridge = buildBridgeStub();
    const app = buildApp({ bridge, boundWorkspace: workspace });
    const mcpServers = {
      filesystem: { type: 'stdio', command: 'node', args: ['server.js'] },
    };
    const hooks = {
      PreToolUse: [{ matcher: 'read_file', hooks: [] }],
    };
    await request(app).post('/workspace/agents').send({
      name: 'record-noop',
      description: 'a description longer than ten chars',
      systemPrompt: 'you are a record-noop agent',
      scope: 'workspace',
      mcpServers,
      hooks,
    });
    const eventsBefore = (bridge as unknown as { events: RecordedEvent[] })
      .events.length;

    const res = await request(app)
      .post('/workspace/agents/record-noop')
      .send({ mcpServers, hooks });

    expect(res.status).toBe(200);
    expect(res.body.changed).toBe(false);
    const events = (bridge as unknown as { events: RecordedEvent[] }).events;
    expect(events.length).toBe(eventsBefore);
  });

  // 【補足】同じ値での更新は changed: false を返し、イベントを配信しない（不要な再描画を防ぐ）。
  it('short-circuits no-op updates with changed: false and no event', async () => {
    const bridge = buildBridgeStub();
    const app = buildApp({ bridge, boundWorkspace: workspace });
    await request(app).post('/workspace/agents').send({
      name: 'noop-target',
      description: 'a description longer than ten chars',
      systemPrompt: 'you are a noop-target agent',
      scope: 'workspace',
    });
    const eventsBefore = (bridge as unknown as { events: RecordedEvent[] })
      .events.length;

    const res = await request(app)
      .post('/workspace/agents/noop-target')
      .send({ description: 'a description longer than ten chars' });
    expect(res.status).toBe(200);
    expect(res.body.changed).toBe(false);

    // No new agent_changed event for the no-op update.
    // 変更なしの更新では新しい agent_changed イベントは出ない。
    const events = (bridge as unknown as { events: RecordedEvent[] }).events;
    expect(events.length).toBe(eventsBefore);
  });
});
