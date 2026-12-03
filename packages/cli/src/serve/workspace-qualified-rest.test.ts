/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `qwen serve` デーモンの「ワークスペース修飾（workspace-qualified）REST」、
// つまり /workspaces/:workspace/... 形式のルート群を、./server.ts の createServeApp() で組み立てた
// 実際の Express アプリに supertest でリクエストして検証する結合テスト。
// デーモンは 1 プロセスで複数ワークスペース（起動時の primary と追加の secondary 等）を扱うため、
// 「URL で指定したワークスペースのランタイム（ブリッジ・サービス・ファイルシステム）だけに処理が届き、
// primary に誤ってフォールバックしない」ことが最重要の検証観点。
// ほかに、信頼されていない（untrusted）ワークスペースの拒否、server.ts でのルート登録・配線の有無、
// 設定の永続化（persistSetting）や機能告知（/capabilities）なども確認する。
// ブリッジ（AcpSessionBridge）とワークスペースサービス（DaemonWorkspaceService）は vi.fn() のスタブで代用する。

import * as os from 'node:os';
import * as path from 'node:path';
import { promises as fsp, realpathSync } from 'node:fs';
import { describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import {
  getTokenUsageFilePath,
  hashDaemonWorkspace,
  Storage,
} from '@qwen-code/qwen-code-core';
import { createServeApp } from './server.js';
import { ClientMcpSenderRegistry } from './acp-http/client-mcp-sender-registry.js';
import type { AcpHttpHandle } from './acp-http/index.js';
import {
  canonicalizeWorkspace,
  createWorkspaceFileSystemFactory,
} from './fs/index.js';
import { SettingScope } from '../config/settings.js';
import type { ServeOptions } from './types.js';
import {
  createWorkspaceGenerationGuard,
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from './workspace-registry.js';
import type { AcpSessionBridge } from './acp-session-bridge.js';
import type { ConversationRuntimeActivityGate } from './conversations/conversation-runtime-activity.js';
import type { DaemonWorkspaceService } from './workspace-service/types.js';

// 【補足】デーモン起動オプションの共通部分。実際にポートを listen するわけではなく（supertest がアプリを直接呼ぶ）、
// Host ヘッダー検証（DNS リバインディング対策）用の許可ホスト名として使われる。
const baseOpts: ServeOptions = {
  hostname: '127.0.0.1',
  port: 4197,
  mode: 'http-bridge',
};

// 【補足】各リクエストに付ける Host ヘッダー値。デーモンは許可外の Host を拒否するため必須。
function host(): string {
  return `127.0.0.1:${baseOpts.port}`;
}

// 【補足】ワークスペースごとの ACP セッションブリッジのスタブ。各メソッドは vi.fn() で、呼び出し引数を後から検証できる。
// 既知のクライアント ID は 'client-1' のみ。`as unknown as AcpSessionBridge` は、インターフェースの一部しか
// 実装していないオブジェクトを型チェックを迂回して代入するための二段キャスト（Java の無検査キャストに近い）。
function makeBridge(): AcpSessionBridge {
  return {
    permissionPolicy: 'first-responder',
    knownClientIds: () => new Set<string>(['client-1']),
    publishWorkspaceEvent: vi.fn(),
    invokeWorkspaceCommand: vi.fn(async () => ({})),
    isWorkspaceMemoryRememberAvailable: vi.fn(async () => true),
    runWorkspaceMemoryRemember: vi.fn(async () => ({
      summary: 'saved',
      filesTouched: ['/mem/project/secondary.md'],
      touchedScopes: ['project'],
    })),
    runWorkspaceMemoryForget: vi.fn(async () => ({
      summary: 'forgot',
      removedEntries: [],
      touchedTopics: ['project'],
      touchedScopes: ['project'],
    })),
    runWorkspaceMemoryDream: vi.fn(async () => ({
      summary: 'dreamed',
      touchedTopics: ['project'],
      dedupedEntries: 1,
    })),
    manageMcpServer: vi.fn(async (serverName, action, clientId) => ({
      serverName,
      action,
      clientId,
      ok: true,
    })),
    addRuntimeMcpServer: vi.fn(async (name, _config, clientId) => ({
      name,
      replaced: false,
      originatorClientId: clientId,
    })),
    removeRuntimeMcpServer: vi.fn(async (name, clientId) => ({
      name,
      removed: true,
      originatorClientId: clientId,
    })),
    getWorkspaceToolsStatus: vi.fn(async () => ({ v: 1, tools: [] })),
    getWorkspaceMcpToolsStatus: vi.fn(async () => ({ v: 1, tools: [] })),
    getWorkspaceMcpResourcesStatus: vi.fn(async () => ({
      v: 1,
      resources: [],
    })),
    getWorkspaceRuntimeLifecycleSnapshot: vi.fn(() => ({
      state: 'idle',
      runtimeLive: true,
      runtimeEpoch: 1,
      activeWork: false,
    })),
    preheat: vi.fn(async () => {}),
    initializeWorkspaceMcp: vi.fn(async () => ({ accepted: true })),
    reloadWorkspaceMcp: vi.fn(async () => ({ accepted: true })),
    getDaemonStatusSnapshot: vi.fn(() => ({
      limits: {
        maxSessions: 20,
        maxPendingPromptsPerSession: 5,
        eventRingSize: 8000,
        eventRingMaxBytes: 8 * 1024 * 1024,
        compactedReplayMaxBytes: 4 * 1024 * 1024,
        maxJournalEvents: 10_000,
        maxJournalBytes: 8 * 1024 * 1024,
        journalGrowth: null,
        channelIdleTimeoutMs: 0,
        sessionIdleTimeoutMs: 1_800_000,
      },
      sessionCount: 0,
      pendingPermissionCount: 0,
      channelLive: false,
      permissionPolicy: 'first-responder',
      sessions: [],
    })),
    listWorkspaceSessions: vi.fn(() => []),
    getSessionGoal: vi.fn(async () => ({
      snapshot: {
        v: 2,
        activity: 'idle',
        goal: {
          goalId: 'goal-1',
          revision: 1,
          objective: 'qualified objective',
          status: 'active',
          evidenceCursor: { recordId: null },
          turnCount: 0,
          activeTimeMs: 0,
          createdAt: 1000,
          updatedAt: 1000,
        },
      },
    })),
    getSessionSummary: vi.fn(() => {
      throw new Error('not found');
    }),
    sessionCount: 0,
    activePromptCount: 0,
    pendingPromptTotal: 0,
    lastActivityAt: null,
  } as unknown as AcpSessionBridge;
}

// 【補足】ワークスペースサービス（信頼状態・権限ルール・ツール／スキルの有効化・MCP 状態など）のスタブ。
// 多くのメソッドは受け取ったコンテキストの workspaceCwd をそのまま返すので、応答からどのワークスペースに
// 届いたかを判別できる。label は MCP 状態の servers 名に入り、primary / secondary の識別に使う。
function makeWorkspaceService(label: string): DaemonWorkspaceService {
  return {
    getWorkspaceTrustStatus: vi.fn(async (ctx) => ({
      v: 1,
      workspaceCwd: ctx.workspaceCwd,
      trusted: true,
      folderTrustEnabled: true,
    })),
    requestWorkspaceTrustChange: vi.fn(async (ctx, request) => ({
      v: 1,
      workspaceCwd: ctx.workspaceCwd,
      requestedState: request.desiredState,
      accepted: true,
    })),
    setWorkspacePermissionRules: vi.fn(async (ctx, request) => ({
      v: 1,
      workspaceCwd: ctx.workspaceCwd,
      user: {
        path: '/user/settings.json',
        rules: { allow: [], ask: [], deny: [] },
      },
      workspace: {
        path: `${ctx.workspaceCwd}/.qwen/settings.json`,
        rules: {
          allow: request.ruleType === 'allow' ? request.rules : [],
          ask: request.ruleType === 'ask' ? request.rules : [],
          deny: request.ruleType === 'deny' ? request.rules : [],
        },
      },
    })),
    setWorkspaceToolEnabled: vi.fn(async (_ctx, toolName, enabled) => ({
      toolName,
      enabled,
    })),
    setWorkspaceSkillEnabled: vi.fn(async (_ctx, skillName, enabled) => ({
      skillName,
      enabled,
      changed: true,
      activation: 'deferred' as const,
      sessionsRefreshed: 0,
      sessionsFailed: 0,
    })),
    setWorkspaceSkillsEnabled: vi.fn(
      async (_ctx, skillNames: readonly string[], enabled) => ({
        enabled,
        activation: 'deferred' as const,
        sessionsRefreshed: 0,
        sessionsFailed: 0,
        results: skillNames.map((skillName) => ({
          skillName,
          enabled,
          changed: true,
        })),
        errors: [],
      }),
    ),
    initWorkspace: vi.fn(async (ctx) => ({
      path: `${ctx.workspaceCwd}/QWEN.md`,
      action: 'created' as const,
    })),
    restartMcpServer: vi.fn(async (_ctx, serverName) => ({
      serverName,
      restarted: true,
    })),
    reloadModelProviders: vi.fn(async () => ({ status: 'applied' as const })),
    reload: vi.fn(async (ctx) => ({
      workspaceCwd: ctx.workspaceCwd,
      env: { reloaded: false },
      settings: { reloaded: true },
    })),
    getWorkspaceMcpStatus: vi.fn(async (ctx) => ({
      v: 1,
      workspaceCwd: ctx.workspaceCwd,
      initialized: true,
      runtimeEpoch: 1,
      source: 'live' as const,
      discoveryState: 'completed' as const,
      servers: [{ name: label }],
    })),
    getWorkspaceSkillsStatus: vi.fn(async (ctx) => ({
      v: 1,
      workspaceCwd: ctx.workspaceCwd,
      skills: [],
    })),
    getWorkspaceProvidersStatus: vi.fn(async (ctx) => ({
      v: 1,
      workspaceCwd: ctx.workspaceCwd,
      providers: [],
    })),
    getWorkspaceEnvStatus: vi.fn(async (ctx) => ({
      v: 1,
      workspaceCwd: ctx.workspaceCwd,
      env: {},
    })),
    getWorkspacePreflightStatus: vi.fn(async (ctx) => ({
      v: 1,
      workspaceCwd: ctx.workspaceCwd,
      checks: [],
    })),
    getWorkspaceHooksStatus: vi.fn(async (ctx) => ({
      v: 1,
      workspaceCwd: ctx.workspaceCwd,
      hooks: [],
    })),
  } as unknown as DaemonWorkspaceService;
}

// 【補足】テスト環境（ハーネス）を組み立てる:
//   1. 一時ディレクトリに primary / secondary ワークスペースを作り、どちらにも同名の target.txt（内容は別）を置く。
//      同名ファイルにすることで「どちらのワークスペースに処理が届いたか」を内容で判別できる。
//   2. 各ワークスペースのファイルシステムファクトリを作る。primaryWriteHold 指定時は書き込みを保留できる版にする。
//   3. primary（起動時に紐づくワークスペース、workspaceId は 'same-as-path'）と secondary（ID はパスのハッシュ）の
//      WorkspaceRuntime を作る。liveConversation 指定時は会話（Conversations）用のランタイムも追加する。
//   4. 設定書き込み関数 persistSetting を用意し、ワークスペースレジストリと createServeApp でアプリを作る。
// オプション: primaryTrusted / secondaryTrusted（信頼状態）、secondaryDirName（ディレクトリ名）、token（認証トークン）、
// persistSetting=false（設定永続化を無効化）、primaryWriteHold（書き込みの保留）、liveConversation。
async function makeHarness(opts?: {
  primaryTrusted?: boolean;
  secondaryTrusted?: boolean;
  secondaryDirName?: string;
  token?: string;
  persistSetting?: boolean;
  primaryWriteHold?: { hold: Promise<void>; onWriteStart?: () => void };
  liveConversation?: boolean;
}) {
  const scratch = await fsp.mkdtemp(
    path.join(os.tmpdir(), 'qwen-workspace-qualified-rest-'),
  );
  const primaryCwd = canonicalizeWorkspace(path.join(scratch, 'primary'));
  const secondaryCwd = canonicalizeWorkspace(
    path.join(scratch, opts?.secondaryDirName ?? 'secondary'),
  );
  await fsp.mkdir(primaryCwd, { recursive: true });
  await fsp.mkdir(secondaryCwd, { recursive: true });
  await fsp.writeFile(path.join(primaryCwd, 'target.txt'), 'primary');
  await fsp.writeFile(path.join(secondaryCwd, 'target.txt'), 'secondary');

  const primaryFsFactoryBase = createWorkspaceFileSystemFactory({
    boundWorkspaces: [primaryCwd],
    trusted: opts?.primaryTrusted ?? true,
    emit: () => {},
  });
  // A Proxy (not a spread) so prototype methods like resolve/stat are
  // preserved; only writeBytesAtomic is intercepted to hold the gate slot.
  //
  // 日本語
  // スプレッド構文（{...obj}）ではなく Proxy を使うのは、resolve / stat のようなプロトタイプ上のメソッドを
  // 失わないため（スプレッドは自身の列挙可能プロパティしかコピーしない）。writeBytesAtomic だけを横取りし、
  // 書き込み開始を通知（onWriteStart）したうえで hold の Promise が解決するまで書き込みを保留し、
  // ゲート（同時実行枠）を占有し続ける状況を作る。
  const primaryFsFactory = opts?.primaryWriteHold
    ? {
        assertCanWrite: () => {},
        forRequest: (
          ctx: Parameters<typeof primaryFsFactoryBase.forRequest>[0],
        ) => {
          const realFs = primaryFsFactoryBase.forRequest(ctx);
          return new Proxy(realFs, {
            get(target, prop, receiver) {
              if (prop === 'writeBytesAtomic') {
                return (
                  p: Parameters<typeof realFs.writeBytesAtomic>[0],
                  data: Buffer,
                ) => {
                  opts.primaryWriteHold?.onWriteStart?.();
                  return opts.primaryWriteHold!.hold.then(() =>
                    target.writeBytesAtomic(p, data),
                  );
                };
              }
              const value = Reflect.get(target, prop, receiver);
              return typeof value === 'function' ? value.bind(target) : value;
            },
          });
        },
      }
    : primaryFsFactoryBase;
  const secondaryFsFactory = createWorkspaceFileSystemFactory({
    boundWorkspaces: [secondaryCwd],
    trusted: true,
    emit: () => {},
  });
  const untrustedFsFactory = createWorkspaceFileSystemFactory({
    boundWorkspaces: [secondaryCwd],
    trusted: false,
    emit: () => {},
  });

  const primaryWorkspaceService = makeWorkspaceService('primary');
  const secondaryWorkspaceService = makeWorkspaceService('secondary');
  const primary: WorkspaceRuntime = {
    workspaceId: 'same-as-path',
    workspaceCwd: primaryCwd,
    sessionRuntimeBaseDir: path.join(primaryCwd, '.runtime'),
    primary: true,
    trusted: opts?.primaryTrusted ?? true,
    env: { mode: 'parent-process', overlayKeys: [] },
    bridge: makeBridge(),
    workspaceService: primaryWorkspaceService,
    routeFileSystemFactory: primaryFsFactory,
    clientMcpSenderRegistry: new ClientMcpSenderRegistry(),
    generationGuard: createWorkspaceGenerationGuard(),
  };
  const secondary: WorkspaceRuntime = {
    workspaceId: hashDaemonWorkspace(secondaryCwd),
    workspaceCwd: secondaryCwd,
    sessionRuntimeBaseDir: path.join(secondaryCwd, '.runtime'),
    primary: false,
    trusted: opts?.secondaryTrusted ?? true,
    env: { mode: 'parent-process', overlayKeys: [] },
    bridge: makeBridge(),
    workspaceService: secondaryWorkspaceService,
    routeFileSystemFactory:
      opts?.secondaryTrusted === false
        ? untrustedFsFactory
        : secondaryFsFactory,
    clientMcpSenderRegistry: new ClientMcpSenderRegistry(),
    generationGuard: createWorkspaceGenerationGuard(),
  };

  const conversationsCwd = canonicalizeWorkspace(
    path.join(scratch, 'conversations'),
  );
  const conversations: WorkspaceRuntime | undefined = opts?.liveConversation
    ? {
        workspaceId: 'conversations-id',
        workspaceCwd: conversationsCwd,
        sessionRuntimeBaseDir: path.join(conversationsCwd, '.runtime'),
        primary: false,
        trusted: true,
        provenance: 'live-conversation',
        env: { mode: 'parent-process', overlayKeys: [] },
        bridge: makeBridge(),
        workspaceService: makeWorkspaceService('conversations'),
        routeFileSystemFactory: createWorkspaceFileSystemFactory({
          boundWorkspaces: [conversationsCwd],
          trusted: true,
          emit: () => {},
        }),
        clientMcpSenderRegistry: new ClientMcpSenderRegistry(),
      }
    : undefined;

  // Really apply Workspace-scope writes to the workspace settings file. The
  // Session Workflow route pushes the post-write EFFECTIVE value read back
  // via loadSettings, so a pure spy would leave the read-back at the mercy of
  // the host machine's own user/system settings files.
  //
  // 日本語
  // Workspace スコープの書き込みは実際にワークスペースの設定ファイルへ反映する。Session Workflow ルートは、
  // 書き込み後に loadSettings で読み直した「実効値」をクライアントへ送るため、単なるスパイ（何もしない関数）だと
  // 読み直しの結果がテスト実行マシン自身のユーザー／システム設定ファイルに左右されてしまう。
  // 【補足】key は 'a.b.c' のようなドット区切りのパスで、途中のオブジェクトを作りながら末尾のキーに値を設定する。
  const persistSetting = vi.fn(
    async (cwd: string, scope: SettingScope, key: string, value: unknown) => {
      if (scope !== SettingScope.Workspace) return;
      const file = path.join(cwd, '.qwen', 'settings.json');
      let current: Record<string, unknown> = {};
      try {
        current = JSON.parse(await fsp.readFile(file, 'utf8'));
      } catch {
        // No settings file yet — start fresh.
        // 設定ファイルがまだ無い — 空の状態から始める。
      }
      const segments = key.split('.');
      let node = current;
      for (const segment of segments.slice(0, -1)) {
        const next = node[segment];
        node[segment] =
          next && typeof next === 'object' && !Array.isArray(next) ? next : {};
        node = node[segment] as Record<string, unknown>;
      }
      node[segments.at(-1)!] = value;
      await fsp.mkdir(path.dirname(file), { recursive: true });
      await fsp.writeFile(file, JSON.stringify(current, null, 2));
    },
  );
  const workspaceRegistry = createWorkspaceRegistry([
    primary,
    secondary,
    ...(conversations ? [conversations] : []),
  ]);
  const app = createServeApp(
    { ...baseOpts, workspace: primaryCwd, token: opts?.token },
    undefined,
    {
      workspaceRegistry,
      ...(opts?.persistSetting === false ? {} : { persistSetting }),
    },
  );

  return {
    app,
    scratch,
    primaryCwd,
    secondaryCwd,
    secondaryId: secondary.workspaceId,
    conversationsId: conversations?.workspaceId,
    primaryBridge: primary.bridge,
    secondaryBridge: secondary.bridge,
    secondaryWorkspaceService,
    persistSetting,
    workspaceRegistry,
  };
}

// 【補足】Windows 形式のパス（C:\repo）を workspaceCwd に持つランタイムを登録したハーネス。
// URL のワークスペース指定子（selector）としてドライブレター付きパスが扱えるかを、実行 OS に関係なく検証するために使う。
async function makeWindowsSelectorHarness() {
  const scratch = await fsp.mkdtemp(
    path.join(os.tmpdir(), 'qwen-workspace-qualified-rest-win-'),
  );
  const primaryCwd = canonicalizeWorkspace(path.join(scratch, 'primary'));
  await fsp.mkdir(primaryCwd, { recursive: true });
  const windowsCwd = 'C:\\repo';
  const primaryFsFactory = createWorkspaceFileSystemFactory({
    boundWorkspaces: [primaryCwd],
    trusted: true,
    emit: () => {},
  });
  const windowsFsFactory = createWorkspaceFileSystemFactory({
    boundWorkspaces: [windowsCwd],
    trusted: true,
    emit: () => {},
  });
  const primary: WorkspaceRuntime = {
    workspaceId: 'primary-id',
    workspaceCwd: primaryCwd,
    sessionRuntimeBaseDir: path.join(primaryCwd, '.runtime'),
    primary: true,
    trusted: true,
    env: { mode: 'parent-process', overlayKeys: [] },
    bridge: makeBridge(),
    workspaceService: makeWorkspaceService('primary'),
    routeFileSystemFactory: primaryFsFactory,
    clientMcpSenderRegistry: new ClientMcpSenderRegistry(),
  };
  const windowsRuntime: WorkspaceRuntime = {
    workspaceId: 'windows-id',
    workspaceCwd: windowsCwd,
    sessionRuntimeBaseDir: '/runtime/windows',
    primary: false,
    trusted: true,
    env: { mode: 'parent-process', overlayKeys: [] },
    bridge: makeBridge(),
    workspaceService: makeWorkspaceService('windows'),
    routeFileSystemFactory: windowsFsFactory,
    clientMcpSenderRegistry: new ClientMcpSenderRegistry(),
  };
  const persistSetting = vi.fn(async () => {});
  const app = createServeApp(
    { ...baseOpts, workspace: primaryCwd },
    undefined,
    {
      workspaceRegistry: createWorkspaceRegistry([primary, windowsRuntime]),
      persistSetting,
    },
  );
  return { app, scratch, windowsCwd };
}

// 【補足】ファイル削除の分離性: secondary を指定した削除が primary の同名ファイルに影響しないことを確認する。
describe('workspace-qualified file deletion isolation', () => {
  // 【補足】トークン認証付きで secondary の target.txt を削除し、secondary 側は消え（ENOENT）、primary 側は残ることを確認。
  // try/finally で一時ディレクトリを必ず削除する（以降のテストも同じパターン）。
  it('deletes only the secondary file and preserves the primary namesake', async () => {
    const h = await makeHarness({ token: 'secret' });
    try {
      const res = await request(h.app)
        .post(`/workspaces/${encodeURIComponent(h.secondaryId)}/file/delete`)
        .set('Host', host())
        .set('Authorization', 'Bearer secret')
        .send({ path: 'target.txt' });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ kind: 'file_delete', path: 'target.txt' });
      await expect(
        fsp.stat(path.join(h.secondaryCwd, 'target.txt')),
      ).rejects.toMatchObject({ code: 'ENOENT' });
      expect(
        await fsp.readFile(path.join(h.primaryCwd, 'target.txt'), 'utf8'),
      ).toBe('primary');
    } finally {
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });
});

// 【補足】ワークスペース修飾 REST の中核ルート群（goals / file / capabilities / 設定 / 権限 / ツール / MCP / メモリ等）の検証。
describe('workspace-qualified core REST', () => {
  // 【補足】secondary の goals 一覧がそのワークスペースのブリッジ（listWorkspaceSessions）から作られ、
  // primary の /goals には混ざらないことを確認する。
  it('serves the workspace-qualified goals listing through createServeApp', async () => {
    // Pins the server.ts registration itself: deleting it would 404 the
    // qualified path while every route-local suite stayed green.
    // 日本語: server.ts でのルート登録そのものを固定する。登録を消すと、ルート単体のテストはすべて
    // 成功したまま、修飾付きパスだけが 404 になってしまう（それをここで検出する）。
    const h = await makeHarness();
    try {
      const sessions = h.secondaryBridge
        .listWorkspaceSessions as unknown as ReturnType<typeof vi.fn>;
      sessions.mockReturnValue([
        {
          sessionId: 'sec-goal-session',
          workspaceCwd: h.secondaryCwd,
          createdAt: new Date(0).toISOString(),
          clientCount: 1,
          hasActivePrompt: false,
        },
      ]);

      const res = await request(h.app)
        .get(`/workspaces/${encodeURIComponent(h.secondaryId)}/goals`)
        .set('Host', host());

      expect(res.status).toBe(200);
      expect(res.body.v).toBe(1);
      expect(res.body.goals).toHaveLength(1);
      expect(res.body.goals[0]).toMatchObject({
        sessionId: 'sec-goal-session',
        condition: 'qualified objective',
      });
      expect(sessions).toHaveBeenCalledWith(h.secondaryCwd);

      const primaryRes = await request(h.app).get('/goals').set('Host', host());
      expect(primaryRes.status).toBe(200);
      expect(primaryRes.body.goals).toEqual([]);
    } finally {
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  // 【補足】信頼されていないワークスペースの goals 一覧は 403 untrusted_workspace で拒否されることを確認。
  it('rejects the qualified goals listing for an untrusted workspace', async () => {
    const h = await makeHarness({ secondaryTrusted: false });
    try {
      const res = await request(h.app)
        .get(`/workspaces/${encodeURIComponent(h.secondaryId)}/goals`)
        .set('Host', host());
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('untrusted_workspace');
    } finally {
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  it('wires the Conversations activity gate into the qualified goals listing', async () => {
    // Pins the server.ts wiring itself: dropping conversationRuntimeActivity
    // from the registration would turn every live-conversation listing into
    // 503 conversation_runtime_unavailable while every route-local suite
    // stayed green. The open-gate 200 reds on that mutation; the sealed-gate
    // 503 additionally pins that the listing runs INSIDE the gate.
    //
    // 日本語
    // server.ts での配線そのものを固定する。登録から conversationRuntimeActivity を外すと、ルート単体のテストは
    // すべて成功したまま、生きている会話（live-conversation）の一覧がすべて 503 conversation_runtime_unavailable に
    // なってしまう。ゲートが開いている状態の 200 がその改変を検出し、ゲートを封印（seal）した状態の 503 は
    // 一覧処理がゲートの「内側」で実行されていることを追加で固定する。
    // 【補足】sealAndWait() はデーモン停止（draining）時の動作を模し、以降の処理を 503 daemon_draining で拒否させる。
    const h = await makeHarness({ liveConversation: true });
    try {
      const goalsPath = `/workspaces/${encodeURIComponent(h.conversationsId!)}/goals`;
      const open = await request(h.app).get(goalsPath).set('Host', host());
      expect(open.status).toBe(200);
      expect(open.body.v).toBe(1);

      const gate = (
        h.app.locals as {
          conversationRuntimeActivity?: ConversationRuntimeActivityGate;
        }
      ).conversationRuntimeActivity;
      expect(gate).toBeDefined();
      await gate!.sealAndWait();

      const sealed = await request(h.app).get(goalsPath).set('Host', host());
      expect(sealed.status).toBe(503);
      expect(sealed.body.code).toBe('daemon_draining');
    } finally {
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  // 【補足】ID 指定のファイル読み込みが secondary の target.txt（内容 'secondary'）を返すことを確認。
  it('routes file reads to the workspace selected by id', async () => {
    const h = await makeHarness();
    try {
      const res = await request(h.app)
        .get(`/workspaces/${encodeURIComponent(h.secondaryId)}/file`)
        .query({ path: 'target.txt' })
        .set('Host', host());
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        kind: 'file',
        path: 'target.txt',
        content: 'secondary',
      });
    } finally {
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  // 【補足】/capabilities の features に workspace_qualified_rest_core が含まれる（クライアントが機能の有無を判定できる）ことを確認。
  it('advertises the workspace-qualified core REST capability', async () => {
    const h = await makeHarness();
    try {
      const res = await request(h.app).get('/capabilities').set('Host', host());
      expect(res.status).toBe(200);
      expect(res.body.features).toContain('workspace_qualified_rest_core');
    } finally {
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  // 【補足】persistSetting が注入されていない構成では、中核機能は告知するが workspace_settings（設定書き込み）は告知しない。
  it('advertises core workspace-qualified REST without settings persistence', async () => {
    const h = await makeHarness({ persistSetting: false });
    try {
      const res = await request(h.app).get('/capabilities').set('Host', host());
      expect(res.status).toBe(200);
      expect(res.body.features).toContain('workspace_qualified_rest_core');
      expect(res.body.features).not.toContain('workspace_settings');
    } finally {
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  // 【補足】ID の代わりに URL エンコードしたワークスペースの絶対パス（cwd）でも選択できることを確認。
  it('routes file reads to the workspace selected by encoded cwd', async () => {
    const h = await makeHarness();
    try {
      const res = await request(h.app)
        .get(`/workspaces/${encodeURIComponent(h.secondaryCwd)}/file`)
        .query({ path: 'target.txt' })
        .set('Host', host());
      expect(res.status).toBe(200);
      expect(res.body.content).toBe('secondary');
    } finally {
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  // 【補足】secondary を指すシンボリックリンクのパスで指定しても、正規化（実パス化）により secondary と同一視されることを確認。
  // シンボリックリンクを作る権限が無い環境（Windows の一般ユーザー等で EPERM / EACCES）ではテストを早期 return でスキップする。
  it('routes cwd selectors through local canonical symlink equivalence', async () => {
    const h = await makeHarness();
    try {
      const link = path.join(path.dirname(h.secondaryCwd), 'secondary-link');
      try {
        await fsp.symlink(h.secondaryCwd, link, 'dir');
      } catch (err) {
        if (
          err &&
          typeof err === 'object' &&
          'code' in err &&
          ((err as { code?: unknown }).code === 'EPERM' ||
            (err as { code?: unknown }).code === 'EACCES')
        ) {
          return;
        }
        throw err;
      }
      const res = await request(h.app)
        .get(`/workspaces/${encodeURIComponent(link)}/file`)
        .query({ path: 'target.txt' })
        .set('Host', host());
      expect(res.status).toBe(200);
      expect(res.body.content).toBe('secondary');
    } finally {
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  // 【補足】ディレクトリ名そのものに '%2F' という文字列を含む場合、二重デコードして '/' と誤解釈せず、文字どおり扱うことを確認。
  it('preserves literal percent-encoded text in cwd selectors', async () => {
    const h = await makeHarness({ secondaryDirName: 'secondary%2Fencoded' });
    try {
      const res = await request(h.app)
        .get(`/workspaces/${encodeURIComponent(h.secondaryCwd)}/file`)
        .query({ path: 'target.txt' })
        .set('Host', host());
      expect(res.status).toBe(200);
      expect(res.body.content).toBe('secondary');
    } finally {
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  // 【補足】指定子がワークスペース ID と一致すれば、パスとしての解釈より ID を優先することを確認
  // （primary の ID 'same-as-path' で primary が選ばれる）。
  it('prefers workspace id over an absolute cwd-shaped selector', async () => {
    const h = await makeHarness();
    try {
      const res = await request(h.app)
        .get('/workspaces/same-as-path/file')
        .query({ path: 'target.txt' })
        .set('Host', host());
      expect(res.status).toBe(200);
      expect(res.body.content).toBe('primary');
    } finally {
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  // 【補足】未登録のワークスペース指定は 400 workspace_mismatch で拒否し、primary へフォールバックしないこと、
  // そして応答に登録済み・要求されたパスを一切含めない（ローカルパスの漏えい防止）ことを確認する。
  it('rejects unknown workspace selectors with workspace_mismatch', async () => {
    const h = await makeHarness();
    try {
      const res = await request(h.app)
        .get(
          `/workspaces/${encodeURIComponent(path.join(h.scratch, 'nope'))}/file`,
        )
        .query({ path: 'target.txt' })
        .set('Host', host());
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('workspace_mismatch');
      expect(res.body.boundWorkspace).toBeUndefined();
      expect(res.body.requestedWorkspace).toBeUndefined();
      expect(JSON.stringify(res.body)).not.toContain(h.primaryCwd);
      expect(JSON.stringify(res.body)).not.toContain(
        path.join(h.scratch, 'nope'),
      );
    } finally {
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  // 【補足】未登録の絶対パス（ここでは Windows の UNC パス \\attacker\share）に対しては realpath を呼ばないことを確認する。
  // 攻撃者指定のパスを解決しようとすると、ネットワーク共有へのアクセス（認証情報の送信など）を誘発しうるため。
  it('does not canonicalize unregistered absolute cwd selectors', async () => {
    const h = await makeHarness();
    const realpathSpy = vi.spyOn(realpathSync, 'native');
    try {
      const uncSelector = '\\\\attacker\\share';
      const res = await request(h.app)
        .get(`/workspaces/${encodeURIComponent(uncSelector)}/file`)
        .query({ path: 'target.txt' })
        .set('Host', host());
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('workspace_mismatch');
      expect(realpathSpy).not.toHaveBeenCalled();
    } finally {
      realpathSpy.mockRestore();
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  // 【補足】セッション一覧ルートでも、実行 OS に依存しない（portable な）パス比較で Windows 形式の cwd を解決できることを確認。
  it('uses portable cwd selector resolution for workspace session routes', async () => {
    const h = await makeWindowsSelectorHarness();
    try {
      const res = await request(h.app)
        .get(`/workspaces/${encodeURIComponent(h.windowsCwd)}/sessions`)
        .set('Host', host());
      expect(res.status).toBe(200);
      expect(res.body.sessions).toEqual([]);
    } finally {
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  // 【補足】信頼されていないワークスペースでも、ファイルの読み取りは許可する（内容を確認して信頼を判断するため）。
  // 一方 MCP・スキル・プロバイダー・環境変数・設定・権限・メモリ・エージェント等の読み取りは 403 で拒否し、
  // エラー応答に workspaceCwd / workspaceId を含めないことを確認する。
  it('allows untrusted workspace file reads but rejects non-catalog core reads', async () => {
    const h = await makeHarness({ secondaryTrusted: false });
    try {
      const file = await request(h.app)
        .get(`/workspaces/${encodeURIComponent(h.secondaryId)}/file`)
        .query({ path: 'target.txt' })
        .set('Host', host());
      expect(file.status).toBe(200);
      expect(file.body.content).toBe('secondary');

      for (const route of [
        'mcp',
        'runtime/mcp',
        'skills',
        'providers',
        'env',
        'preflight',
        'tools',
        'settings',
        'permissions',
        'memory',
        'agents',
      ]) {
        const res = await request(h.app)
          .get(`/workspaces/${encodeURIComponent(h.secondaryId)}/${route}`)
          .set('Host', host());
        expect(res.status).toBe(403);
        expect(res.body.code).toBe('untrusted_workspace');
        expect(res.body.error).toBe('Workspace is not trusted.');
        expect(res.body).not.toHaveProperty('workspaceCwd');
        expect(res.body).not.toHaveProperty('workspaceId');
      }
    } finally {
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  // 【補足】未信頼ワークスペースでも hooks 状態は返す。そこに含まれる承認待ちフック（pendingApprovalHooks）と
  // そのハッシュを使って、ユーザーが信頼の判断を行えるようにするため（Issue #16387 の回帰テスト）。
  it('serves the hooks trust decision on an untrusted workspace (#16387)', async () => {
    const h = await makeHarness({ secondaryTrusted: false });
    const pendingApprovalHash = 'a'.repeat(64);
    vi.mocked(
      h.secondaryWorkspaceService.getWorkspaceHooksStatus,
    ).mockResolvedValueOnce({
      v: 1,
      workspaceCwd: h.secondaryCwd,
      initialized: true,
      disabled: false,
      hooks: [],
      events: {},
      pendingApproval: true,
      pendingApprovalHooks: ['SessionStart: echo untrusted'],
      pendingApprovalHash,
    });
    try {
      const res = await request(h.app)
        .get(`/workspaces/${encodeURIComponent(h.secondaryId)}/hooks`)
        .set('Host', host());
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        workspaceCwd: h.secondaryCwd,
        pendingApproval: true,
        pendingApprovalHooks: ['SessionStart: echo untrusted'],
        pendingApprovalHash,
      });
    } finally {
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  // 【補足】各種状態取得ルート（mcp / skills / providers / env / preflight / hooks / tools / MCP サーバー単位の
  // tools・resources / runtime/mcp）が、すべて secondary のサービス・ブリッジから応答を作ることを確認する。
  it('routes workspace-qualified status reads to the selected workspace', async () => {
    const h = await makeHarness();
    try {
      for (const route of [
        'mcp',
        'skills',
        'providers',
        'env',
        'preflight',
        'hooks',
      ]) {
        const res = await request(h.app)
          .get(`/workspaces/${encodeURIComponent(h.secondaryId)}/${route}`)
          .set('Host', host());
        expect(res.status).toBe(200);
        expect(res.body.workspaceCwd).toBe(h.secondaryCwd);
      }

      const tools = await request(h.app)
        .get(`/workspaces/${encodeURIComponent(h.secondaryId)}/tools`)
        .set('Host', host());
      expect(tools.status).toBe(200);
      expect(tools.body).toEqual({ v: 1, tools: [] });

      const mcpTools = await request(h.app)
        .get(`/workspaces/${encodeURIComponent(h.secondaryId)}/mcp/docs/tools`)
        .set('Host', host());
      expect(mcpTools.status).toBe(200);
      expect(mcpTools.body).toEqual({ v: 1, tools: [] });

      const mcpResources = await request(h.app)
        .get(
          `/workspaces/${encodeURIComponent(h.secondaryId)}/mcp/docs/resources`,
        )
        .set('Host', host());
      expect(mcpResources.status).toBe(200);
      expect(mcpResources.body).toEqual({ v: 1, resources: [] });

      const runtimeMcp = await request(h.app)
        .get(`/workspaces/${encodeURIComponent(h.secondaryId)}/runtime/mcp`)
        .set('Host', host());
      expect(runtimeMcp.status).toBe(200);
      expect(runtimeMcp.body).toMatchObject({
        workspaceCwd: h.secondaryCwd,
        runtimeEpoch: 1,
        source: 'live',
      });
    } finally {
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  // 【補足】設定ルートの検証:
  //   1. GET と POST（workspace スコープ）が secondary の cwd で persistSetting を呼ぶ。
  //   2. experimental.sessionWorkflow の変更は secondary のブリッジにだけ制御コマンドとして通知され、primary には届かない。
  //   3. user スコープ（ユーザー全体の設定）はワークスペース修飾ルートでは 400 invalid_scope。
  //   4. 未信頼ワークスペースの設定取得は 403（パス情報なし）。
  it('routes workspace-qualified settings and rejects user scope or untrusted access', async () => {
    const h = await makeHarness({ token: 'secret' });
    try {
      const get = await request(h.app)
        .get(`/workspaces/${encodeURIComponent(h.secondaryId)}/settings`)
        .set('Authorization', 'Bearer secret')
        .set('Host', host());
      expect(get.status).toBe(200);

      const post = await request(h.app)
        .post(`/workspaces/${encodeURIComponent(h.secondaryId)}/settings`)
        .set('Authorization', 'Bearer secret')
        .set('Host', host())
        .send({
          scope: 'workspace',
          key: 'general.cleanupPeriodDays',
          value: 30,
        });
      expect(post.status).toBe(200);
      expect(h.persistSetting).toHaveBeenCalledWith(
        h.secondaryCwd,
        expect.any(String),
        'general.cleanupPeriodDays',
        30,
        expect.any(Function),
      );

      const workflowSetting = await request(h.app)
        .post(`/workspaces/${encodeURIComponent(h.secondaryId)}/settings`)
        .set('Authorization', 'Bearer secret')
        .set('Host', host())
        .send({
          scope: 'workspace',
          key: 'experimental.sessionWorkflow',
          value: true,
        });
      expect(workflowSetting.status).toBe(200);
      expect(h.secondaryBridge.invokeWorkspaceCommand).toHaveBeenCalledWith(
        'qwen/control/workspace/session-workflow',
        { enabled: true },
      );
      expect(h.primaryBridge.invokeWorkspaceCommand).not.toHaveBeenCalled();

      const badScope = await request(h.app)
        .post(`/workspaces/${encodeURIComponent(h.secondaryId)}/settings`)
        .set('Authorization', 'Bearer secret')
        .set('Host', host())
        .send({
          scope: 'user',
          key: 'general.cleanupPeriodDays',
          value: 30,
        });
      expect(badScope.status).toBe(400);
      expect(badScope.body.code).toBe('invalid_scope');
    } finally {
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }

    const untrusted = await makeHarness({
      secondaryTrusted: false,
      token: 'secret',
    });
    try {
      const res = await request(untrusted.app)
        .get(
          `/workspaces/${encodeURIComponent(untrusted.secondaryId)}/settings`,
        )
        .set('Authorization', 'Bearer secret')
        .set('Host', host());
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('untrusted_workspace');
      expect(res.body.error).toBe('Workspace is not trusted.');
      expect(res.body).not.toHaveProperty('workspaceCwd');
      expect(res.body).not.toHaveProperty('workspaceId');
    } finally {
      await fsp.rm(untrusted.scratch, { recursive: true, force: true });
    }
  });

  // 【補足】書き込み値ではなく、他スコープとマージした後の実効値をセッションへ通知することを確認する。
  it('pushes the effective Session Workflow value when a system setting shadows the workspace write', async () => {
    const h = await makeHarness({ token: 'secret' });
    // A fleet-managed system file wins the merge over the workspace write
    // (mergeSettings precedence: system last), so live sessions must receive
    // the effective false, not the raw written true.
    //
    // 日本語
    // 組織で一括管理される（fleet-managed）システム設定ファイルは、マージ時にワークスペースへの書き込みより優先される
    // （mergeSettings の優先順位ではシステムが最後＝最優先）。そのため実行中のセッションには、書き込んだ生の値 true ではなく
    // 実効値の false が届かなければならない。
    // 【補足】QWEN_CODE_SYSTEM_SETTINGS_PATH を一時ファイルに向けてシステム設定を模擬し、finally で元に戻す。
    const systemSettingsPath = path.join(h.scratch, 'system-settings.json');
    await fsp.writeFile(
      systemSettingsPath,
      JSON.stringify({ experimental: { sessionWorkflow: false } }),
    );
    const previousSystemPath = process.env['QWEN_CODE_SYSTEM_SETTINGS_PATH'];
    process.env['QWEN_CODE_SYSTEM_SETTINGS_PATH'] = systemSettingsPath;
    try {
      const res = await request(h.app)
        .post(`/workspaces/${encodeURIComponent(h.secondaryId)}/settings`)
        .set('Authorization', 'Bearer secret')
        .set('Host', host())
        .send({
          scope: 'workspace',
          key: 'experimental.sessionWorkflow',
          value: true,
        });
      expect(res.status).toBe(200);
      expect(h.secondaryBridge.invokeWorkspaceCommand).toHaveBeenCalledWith(
        'qwen/control/workspace/session-workflow',
        { enabled: false },
      );
      expect(h.secondaryBridge.invokeWorkspaceCommand).not.toHaveBeenCalledWith(
        'qwen/control/workspace/session-workflow',
        {
          enabled: true,
        },
      );
    } finally {
      if (previousSystemPath === undefined) {
        delete process.env['QWEN_CODE_SYSTEM_SETTINGS_PATH'];
      } else {
        process.env['QWEN_CODE_SYSTEM_SETTINGS_PATH'] = previousSystemPath;
      }
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  // 【補足】設定書き込み中にワークスペースの「世代（generation）」が閉じられた（ランタイムの入れ替え・削除を模擬）場合、
  // 503 workspace_runtime_unavailable を返し、古い世代のブリッジへ変更イベントを配信しないことを確認する。
  // getEntryByWorkspaceId(...)! の `!` は「null / undefined ではない」と型チェッカーに伝える非 null アサーション。
  it('does not publish qualified settings from a closed generation', async () => {
    const h = await makeHarness({ token: 'secret' });
    try {
      const entry = h.workspaceRegistry.getEntryByWorkspaceId(h.secondaryId)!;
      h.persistSetting.mockImplementationOnce(async () => {
        entry.current!.guard.close();
      });

      const res = await request(h.app)
        .post(`/workspaces/${encodeURIComponent(h.secondaryId)}/settings`)
        .set('Authorization', 'Bearer secret')
        .set('Host', host())
        .send({
          scope: 'workspace',
          key: 'general.cleanupPeriodDays',
          value: 30,
        });

      expect(res.status).toBe(503);
      expect(res.body.code).toBe('workspace_runtime_unavailable');
      expect(
        entry.current!.runtime.bridge.publishWorkspaceEvent,
      ).not.toHaveBeenCalled();
    } finally {
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  // 【補足】権限ルール（allow / ask / deny、例: 'Shell(ls)'）の取得・書き込みが secondary に届き、
  // user スコープは 400 global_scope_not_supported_for_workspace_route、未信頼なら 403 になることを確認する。
  it('routes workspace-qualified permissions and rejects non-workspace scope', async () => {
    const h = await makeHarness({ token: 'secret' });
    try {
      const get = await request(h.app)
        .get(`/workspaces/${encodeURIComponent(h.secondaryId)}/permissions`)
        .set('Authorization', 'Bearer secret')
        .set('Host', host());
      expect(get.status).toBe(200);

      const post = await request(h.app)
        .post(`/workspaces/${encodeURIComponent(h.secondaryId)}/permissions`)
        .set('Authorization', 'Bearer secret')
        .set('Host', host())
        .send({ scope: 'workspace', ruleType: 'allow', rules: ['Shell(ls)'] });
      expect(post.status).toBe(200);
      expect(post.body.workspace.rules.allow).toEqual(['Shell(ls)']);

      const badScope = await request(h.app)
        .post(`/workspaces/${encodeURIComponent(h.secondaryId)}/permissions`)
        .set('Authorization', 'Bearer secret')
        .set('Host', host())
        .send({ scope: 'user', ruleType: 'allow', rules: ['Shell(ls)'] });
      expect(badScope.status).toBe(400);
      expect(badScope.body.code).toBe(
        'global_scope_not_supported_for_workspace_route',
      );
    } finally {
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }

    const untrusted = await makeHarness({
      secondaryTrusted: false,
      token: 'secret',
    });
    try {
      const res = await request(untrusted.app)
        .get(
          `/workspaces/${encodeURIComponent(untrusted.secondaryId)}/permissions`,
        )
        .set('Authorization', 'Bearer secret')
        .set('Host', host());
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('untrusted_workspace');
    } finally {
      await fsp.rm(untrusted.scratch, { recursive: true, force: true });
    }
  });

  // 【補足】信頼状態の取得と信頼変更の要求（202 Accepted）は、未信頼のワークスペースでも許可されることを確認
  // （そうでなければ信頼を得る手段が無くなる）。
  it('allows workspace-qualified trust status and requests while untrusted', async () => {
    const h = await makeHarness({ secondaryTrusted: false, token: 'secret' });
    try {
      const get = await request(h.app)
        .get(`/workspaces/${encodeURIComponent(h.secondaryId)}/trust`)
        .set('Authorization', 'Bearer secret')
        .set('Host', host());
      expect(get.status).toBe(200);
      expect(get.body.workspaceCwd).toBe(h.secondaryCwd);

      const post = await request(h.app)
        .post(`/workspaces/${encodeURIComponent(h.secondaryId)}/trust/request`)
        .set('Authorization', 'Bearer secret')
        .set('Host', host())
        .send({ desiredState: 'trusted', reason: 'tests' });
      expect(post.status).toBe(202);
      expect(post.body.requestedState).toBe('trusted');
    } finally {
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  // 【補足】ディレクトリ作成の検証:
  //   1. 非 ASCII・空白を含む名前（src/新 folder）でも secondary にだけ作成され（201）、primary には何も作られない。
  //   2. 既存ディレクトリや既存ファイルと同名なら 409 Conflict（既存ファイルの内容は変わらない）。
  //   3. 認証なしは 401 で何も作らない。修飾なしの旧ルート /directory/create は存在しない（404）。
  it('creates directories exclusively in the selected workspace', async () => {
    const h = await makeHarness({ token: 'secret' });
    try {
      await fsp.mkdir(path.join(h.secondaryCwd, 'src'));
      const create = (directory: string) =>
        request(h.app)
          .post(
            `/workspaces/${encodeURIComponent(h.secondaryId)}/directory/create`,
          )
          .set('Authorization', 'Bearer secret')
          .set('Host', host())
          .send({ path: directory });
      const result = await create('src/新 folder');
      expect(result.status).toBe(201);
      expect(result.body).toEqual({
        kind: 'directory_create',
        path: 'src/新 folder',
      });
      expect(
        (
          await fsp.stat(path.join(h.secondaryCwd, 'src/新 folder'))
        ).isDirectory(),
      ).toBe(true);
      await expect(
        fsp.stat(path.join(h.primaryCwd, 'src')),
      ).rejects.toMatchObject({ code: 'ENOENT' });
      expect((await create('src/新 folder')).status).toBe(409);
      expect((await create('target.txt')).status).toBe(409);
      expect(
        await fsp.readFile(path.join(h.secondaryCwd, 'target.txt'), 'utf8'),
      ).toBe('secondary');
      const unauthorized = await request(h.app)
        .post(
          `/workspaces/${encodeURIComponent(h.secondaryId)}/directory/create`,
        )
        .set('Host', host())
        .send({ path: 'blocked' });
      expect(unauthorized.status).toBe(401);
      await expect(
        fsp.stat(path.join(h.secondaryCwd, 'blocked')),
      ).rejects.toMatchObject({ code: 'ENOENT' });
      expect(
        (
          await request(h.app)
            .post('/directory/create')
            .set('Host', host())
            .set('Authorization', 'Bearer secret')
            .send({ path: 'blocked' })
        ).status,
      ).toBe(404);
    } finally {
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  // 【補足】未信頼ワークスペースへのディレクトリ作成は 403 で拒否し、primary にも secondary にも作られないことを確認。
  it('refuses untrusted directory creation without primary fallback', async () => {
    const h = await makeHarness({ token: 'secret', secondaryTrusted: false });
    try {
      const result = await request(h.app)
        .post(
          `/workspaces/${encodeURIComponent(h.secondaryId)}/directory/create`,
        )
        .set('Authorization', 'Bearer secret')
        .set('Host', host())
        .send({ path: 'blocked' });
      expect(result.status).toBe(403);
      expect(result.body.code).toBe('untrusted_workspace');
      for (const cwd of [h.primaryCwd, h.secondaryCwd]) {
        await expect(fsp.stat(path.join(cwd, 'blocked'))).rejects.toMatchObject(
          { code: 'ENOENT' },
        );
      }
    } finally {
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  // 【補足】ワークスペースのライフサイクル状態ごとの拒否を確認する: 未知 → 400、停止処理中（beginDrain 後の draining）→ 503、
  // 削除完了（completeDrain 後）→ 未知と同じ 400。いずれの場合も primary に作成がフォールバックしない。
  it('refuses directory creation for unknown, draining and removed owners', async () => {
    const h = await makeHarness({ token: 'secret' });
    try {
      const create = (selector: string) =>
        request(h.app)
          .post(`/workspaces/${encodeURIComponent(selector)}/directory/create`)
          .set('Authorization', 'Bearer secret')
          .set('Host', host())
          .send({ path: 'blocked' });
      expect((await create('unknown')).status).toBe(400);
      const runtime = h.workspaceRegistry.getByWorkspaceId(h.secondaryId)!;
      expect(h.workspaceRegistry.beginDrain(runtime)).toBe(true);
      expect((await create(h.secondaryId)).status).toBe(503);
      h.workspaceRegistry.completeDrain(runtime);
      expect((await create(h.secondaryId)).status).toBe(400);
      for (const cwd of [h.primaryCwd, h.secondaryCwd]) {
        await expect(fsp.stat(path.join(cwd, 'blocked'))).rejects.toMatchObject(
          { code: 'ENOENT' },
        );
      }
    } finally {
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  // 【補足】ディレクトリ作成をサポートしないファイルシステムの扱いを確認する:
  //   - ssh: ファクトリに sshWorkspace を定義して SSH 越しのワークスペースを模擬 → 501 ssh_workspace_operation_unsupported
  //   - custom: forRequest をスパイして createDirectory を undefined にした独自実装 → 422
  it.each(['ssh', 'custom'])(
    'refuses unsupported %s directory creation',
    async (kind) => {
      const h = await makeHarness({ token: 'secret' });
      const factory = h.workspaceRegistry.getByWorkspaceId(
        h.secondaryId,
      )!.routeFileSystemFactory;
      const original = factory.forRequest.bind(factory);
      const spy = vi.spyOn(factory, 'forRequest').mockImplementation((ctx) => {
        const fs = original(ctx);
        if (kind === 'custom') fs.createDirectory = undefined;
        return fs;
      });
      if (kind === 'ssh')
        Object.defineProperty(factory, 'sshWorkspace', {
          value: { host: 'remote', directory: '/workspace' },
        });
      try {
        const result = await request(h.app)
          .post(
            `/workspaces/${encodeURIComponent(h.secondaryId)}/directory/create`,
          )
          .set('Authorization', 'Bearer secret')
          .set('Host', host())
          .send({ path: 'blocked' });
        expect(result.status).toBe(kind === 'ssh' ? 501 : 422);
        if (kind === 'ssh')
          expect(result.body.code).toBe('ssh_workspace_operation_unsupported');
        await expect(
          fsp.stat(path.join(h.secondaryCwd, 'blocked')),
        ).rejects.toMatchObject({ code: 'ENOENT' });
      } finally {
        spy.mockRestore();
        await fsp.rm(h.scratch, { recursive: true, force: true });
      }
    },
  );

  // 【補足】空でないディレクトリの削除: 認証なし 401、未知のクライアント ID は 400 invalid_client_id（いずれも何も消さない）、
  // 正しい認証とクライアント ID なら secondary のディレクトリだけを中身ごと削除し、primary の同名ディレクトリは残る。
  // 修飾なしの /directory/delete は存在しない（404）。
  it('deletes nonempty directories only in the selected workspace and requires authentication', async () => {
    const h = await makeHarness({ token: 'secret' });
    try {
      for (const cwd of [h.primaryCwd, h.secondaryCwd]) {
        await fsp.mkdir(path.join(cwd, 'folder/nested'), { recursive: true });
        await fsp.writeFile(path.join(cwd, 'folder/nested/keep.txt'), 'keep');
      }
      const route = `/workspaces/${encodeURIComponent(h.secondaryId)}/directory/delete`;
      const denied = await request(h.app)
        .post(route)
        .set('Host', host())
        .send({ path: 'folder' });
      expect(denied.status).toBe(401);
      const unknownClient = await request(h.app)
        .post(route)
        .set('Host', host())
        .set('Authorization', 'Bearer secret')
        .set('X-Qwen-Client-Id', 'unknown')
        .send({ path: 'folder' });
      expect(unknownClient.status).toBe(400);
      expect(unknownClient.body.code).toBe('invalid_client_id');
      expect(
        await fsp.readFile(
          path.join(h.secondaryCwd, 'folder/nested/keep.txt'),
          'utf8',
        ),
      ).toBe('keep');
      const deleted = await request(h.app)
        .post(route)
        .set('Host', host())
        .set('Authorization', 'Bearer secret')
        .set('X-Qwen-Client-Id', 'client-1')
        .send({ path: 'folder' });
      expect(deleted.status).toBe(200);
      expect(deleted.body).toEqual({
        kind: 'directory_delete',
        path: 'folder',
      });
      await expect(
        fsp.stat(path.join(h.secondaryCwd, 'folder')),
      ).rejects.toMatchObject({ code: 'ENOENT' });
      expect(
        await fsp.readFile(
          path.join(h.primaryCwd, 'folder/nested/keep.txt'),
          'utf8',
        ),
      ).toBe('keep');
      expect(
        (
          await request(h.app)
            .post('/directory/delete')
            .set('Host', host())
            .set('Authorization', 'Bearer secret')
            .send({ path: 'folder' })
        ).status,
      ).toBe(404);
    } finally {
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  // 【補足】ディレクトリ削除を 未知 400 / 未信頼 403 / 停止処理中 503 / 削除済み 400 で拒否し、どちらのディレクトリも残ることを確認。
  it('refuses directory deletion for untrusted, unknown, draining and removed owners', async () => {
    const h = await makeHarness({ token: 'secret', secondaryTrusted: false });
    try {
      for (const cwd of [h.primaryCwd, h.secondaryCwd])
        await fsp.mkdir(path.join(cwd, 'keep'));
      const remove = (selector: string) =>
        request(h.app)
          .post(`/workspaces/${encodeURIComponent(selector)}/directory/delete`)
          .set('Host', host())
          .set('Authorization', 'Bearer secret')
          .send({ path: 'keep' });
      expect((await remove('unknown')).status).toBe(400);
      expect((await remove(h.secondaryId)).status).toBe(403);
      const runtime = h.workspaceRegistry.getByWorkspaceId(h.secondaryId)!;
      expect(h.workspaceRegistry.beginDrain(runtime)).toBe(true);
      expect((await remove(h.secondaryId)).status).toBe(503);
      h.workspaceRegistry.completeDrain(runtime);
      expect((await remove(h.secondaryId)).status).toBe(400);
      for (const cwd of [h.primaryCwd, h.secondaryCwd])
        expect((await fsp.stat(path.join(cwd, 'keep'))).isDirectory()).toBe(
          true,
        );
    } finally {
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  // 【補足】削除版: SSH ワークスペースは 501、deleteDirectory を持たない独自ファイルシステムは 422 で、ディレクトリは残る。
  it.each(['ssh', 'custom'])(
    'refuses unsupported %s directory deletion',
    async (kind) => {
      const h = await makeHarness({ token: 'secret' });
      const factory = h.workspaceRegistry.getByWorkspaceId(
        h.secondaryId,
      )!.routeFileSystemFactory;
      const original = factory.forRequest.bind(factory);
      const spy = vi.spyOn(factory, 'forRequest').mockImplementation((ctx) => {
        const fs = original(ctx);
        if (kind === 'custom') fs.deleteDirectory = undefined;
        return fs;
      });
      if (kind === 'ssh')
        Object.defineProperty(factory, 'sshWorkspace', {
          value: { host: 'remote', directory: '/workspace' },
        });
      try {
        await fsp.mkdir(path.join(h.secondaryCwd, 'keep'));
        const result = await request(h.app)
          .post(
            `/workspaces/${encodeURIComponent(h.secondaryId)}/directory/delete`,
          )
          .set('Host', host())
          .set('Authorization', 'Bearer secret')
          .send({ path: 'keep' });
        expect(result.status).toBe(kind === 'ssh' ? 501 : 422);
        expect(
          (await fsp.stat(path.join(h.secondaryCwd, 'keep'))).isDirectory(),
        ).toBe(true);
      } finally {
        spy.mockRestore();
        await fsp.rm(h.scratch, { recursive: true, force: true });
      }
    },
  );

  // 【補足】ファイル書き込み（mode: 'create'）が secondary に作成され（201）、未信頼なら 403 になることを確認。
  it('routes workspace-qualified file writes and trust-gates untrusted writes', async () => {
    const h = await makeHarness({ token: 'secret' });
    try {
      const res = await request(h.app)
        .post(`/workspaces/${encodeURIComponent(h.secondaryId)}/file/write`)
        .set('Authorization', 'Bearer secret')
        .set('Host', host())
        .send({ path: 'created.txt', content: 'created', mode: 'create' });
      expect(res.status).toBe(201);
      expect(res.body.path).toBe('created.txt');
      await expect(
        fsp.readFile(path.join(h.secondaryCwd, 'created.txt'), 'utf8'),
      ).resolves.toBe('created');
    } finally {
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }

    const untrusted = await makeHarness({
      secondaryTrusted: false,
      token: 'secret',
    });
    try {
      const res = await request(untrusted.app)
        .post(
          `/workspaces/${encodeURIComponent(untrusted.secondaryId)}/file/write`,
        )
        .set('Authorization', 'Bearer secret')
        .set('Host', host())
        .send({ path: 'blocked.txt', content: 'blocked', mode: 'create' });
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('untrusted_workspace');
    } finally {
      await fsp.rm(untrusted.scratch, { recursive: true, force: true });
    }
  });

  // 【補足】シンボリックリンク（alias.txt → fresh.txt）を経由した新規作成は、リンク先の有無にかかわらず
  // 400 symlink_escape で拒否し、リンク自体もリンク先も変更しないことを確認する
  // （リンクを辿って意図しないファイルを作成・上書きされる攻撃を防ぐ）。
  it.each([false, true])(
    'refuses qualified file create through a symlink when its target exists=%s',
    async (targetExists) => {
      const h = await makeHarness({ token: 'secret' });
      try {
        const target = path.join(h.secondaryCwd, 'fresh.txt');
        const alias = path.join(h.secondaryCwd, 'alias.txt');
        if (targetExists) await fsp.writeFile(target, 'keep');
        await fsp.symlink('fresh.txt', alias, 'file');
        const result = await request(h.app)
          .post(`/workspaces/${encodeURIComponent(h.secondaryId)}/file/write`)
          .set('Authorization', 'Bearer secret')
          .set('Host', host())
          .send({ path: 'alias.txt', content: '', mode: 'create' });
        expect(result.status).toBe(400);
        expect(result.body.errorKind).toBe('symlink_escape');
        expect((await fsp.lstat(alias)).isSymbolicLink()).toBe(true);
        expect(await fsp.readlink(alias)).toBe('fresh.txt');
        if (targetExists)
          expect(await fsp.readFile(target, 'utf8')).toBe('keep');
        else
          await expect(fsp.stat(target)).rejects.toMatchObject({
            code: 'ENOENT',
          });
        await expect(
          fsp.stat(path.join(h.primaryCwd, 'fresh.txt')),
        ).rejects.toMatchObject({ code: 'ENOENT' });
      } finally {
        await fsp.rm(h.scratch, { recursive: true, force: true });
      }
    },
  );

  // 【補足】バイナリのアップロード（application/octet-stream）が secondary にだけ保存され、
  // 未信頼なら 403 で primary にも書かれないことを確認する。
  it('routes workspace-qualified file uploads and never falls back to primary', async () => {
    const h = await makeHarness({ token: 'secret' });
    try {
      const data = Buffer.from([1, 2, 3, 4]);
      const res = await request(h.app)
        .post(`/workspaces/${encodeURIComponent(h.secondaryId)}/file/upload`)
        .set('Authorization', 'Bearer secret')
        .set('Host', host())
        .set('Content-Type', 'application/octet-stream')
        .query({ path: 'blob.bin' })
        .send(data);
      expect(res.status).toBe(201);
      expect(res.body.path).toBe('blob.bin');
      // Landed in the SECONDARY workspace, not the primary.
      // primary ではなく SECONDARY ワークスペースに保存されたこと。
      await expect(
        fsp.readFile(path.join(h.secondaryCwd, 'blob.bin')),
      ).resolves.toEqual(data);
      await expect(
        fsp.stat(path.join(h.primaryCwd, 'blob.bin')),
      ).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }

    // Untrusted secondary: 403, and nothing is written to primary either.
    // 未信頼の secondary: 403 になり、primary にも何も書き込まれないこと。
    const untrusted = await makeHarness({
      secondaryTrusted: false,
      token: 'secret',
    });
    try {
      const res = await request(untrusted.app)
        .post(
          `/workspaces/${encodeURIComponent(untrusted.secondaryId)}/file/upload`,
        )
        .set('Authorization', 'Bearer secret')
        .set('Host', host())
        .set('Content-Type', 'application/octet-stream')
        .query({ path: 'blocked.bin' })
        .send(Buffer.from('x'));
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('untrusted_workspace');
      await expect(
        fsp.stat(path.join(untrusted.primaryCwd, 'blocked.bin')),
      ).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await fsp.rm(untrusted.scratch, { recursive: true, force: true });
    }
  });

  // 【補足】ワークスペースのルートパス自体が「不審なパス」パターンに該当しても、その中へのアップロードは成功することを確認する。
  it('uploads into a workspace whose root path trips the suspicious-pattern check', async () => {
    // A canonical root with a trailing-dot segment matches
    // hasSuspiciousPathPattern; candidates must re-resolve from the
    // workspace-relative admission dir rather than the absolute root.
    //
    // 日本語
    // 末尾がドットのパス要素（'my proj.'）を含む正規化済みルートは hasSuspiciousPathPattern（不審なパスの検出）に
    // 一致してしまう。そのため保存先候補は絶対パスのルートからではなく、ワークスペース相対の受け入れ（admission）
    // ディレクトリから解決し直さなければならない。
    const h = await makeHarness({
      token: 'secret',
      secondaryDirName: 'my proj.',
    });
    try {
      const res = await request(h.app)
        .post(`/workspaces/${encodeURIComponent(h.secondaryId)}/file/upload`)
        .set('Authorization', 'Bearer secret')
        .set('Host', host())
        .set('Content-Type', 'application/octet-stream')
        .query({ path: 'report.txt' })
        .send(Buffer.from('hi'));
      expect(res.status).toBe(201);
      expect(res.body.path).toBe('report.txt');
      await expect(
        fsp.readFile(path.join(h.secondaryCwd, 'report.txt'), 'utf-8'),
      ).resolves.toBe('hi');
    } finally {
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  // 【補足】アップロードの同時実行数制限（ゲート、ここでは 4 枠）が旧ルート /file/upload と修飾ルートで共有されることを確認する:
  //   1. primary の書き込みを保留できるハーネスで、旧ルートのアップロードを 4 件同時に開始し、4 件とも書き込み開始まで待つ。
  //   2. その状態で修飾ルートからアップロードすると、共有ゲートが満杯のため 429 upload_busy で断られる。
  //   3. 保留を解除すると先行 4 件はすべて 201 で完了する。
  // ルートごとに別のゲートだと、合計の同時実行数が想定の倍になってしまうため。
  it('shares one upload gate between legacy and qualified routes', async () => {
    let started = 0;
    let releaseWrites: () => void = () => {};
    const hold = new Promise<void>((resolve) => {
      releaseWrites = resolve;
    });
    const h = await makeHarness({
      token: 'secret',
      primaryWriteHold: { hold, onWriteStart: () => (started += 1) },
    });
    try {
      const legacyUpload = (name: string) =>
        request(h.app)
          .post('/file/upload')
          .set('Authorization', 'Bearer secret')
          .set('Host', host())
          .set('Content-Type', 'application/octet-stream')
          .query({ path: name })
          .send(Buffer.from('x'));

      const inFlight = [
        legacyUpload('a.bin'),
        legacyUpload('b.bin'),
        legacyUpload('c.bin'),
        legacyUpload('d.bin'),
      ];
      // Supertest Tests are lazy thenables — attach a catch to actually
      // send each request without awaiting it (they hang in the held write).
      // 日本語: supertest の Test は遅延評価の thenable（then を呼ばれるまで送信しない）なので、catch を付けて
      // 実際に各リクエストを送信させつつ await はしない（保留中の書き込みで止まったままになるため）。
      inFlight.forEach((p) => void p.catch(() => {}));
      await vi.waitFor(() => {
        expect(started).toBe(4);
      });

      // All four gate slots are held through the LEGACY route; a qualified
      // upload must draw from the same shared gate and be turned away.
      // 日本語: ゲートの 4 枠すべてが旧（LEGACY）ルート経由で占有されている。修飾ルートのアップロードも同じ共有ゲートから
      // 枠を取るので、断られなければならない。
      const qualified = await request(h.app)
        .post(`/workspaces/${encodeURIComponent(h.secondaryId)}/file/upload`)
        .set('Authorization', 'Bearer secret')
        .set('Host', host())
        .set('Content-Type', 'application/octet-stream')
        .query({ path: 'q.bin' })
        .send(Buffer.from('x'));
      expect(qualified.status).toBe(429);
      expect(qualified.body).toMatchObject({
        errorKind: 'upload_busy',
        status: 429,
      });

      releaseWrites();
      const results = await Promise.all(inFlight);
      for (const res of results) {
        expect(res.status).toBe(201);
      }
    } finally {
      releaseWrites();
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  // 【補足】アップロードを 未知 400 workspace_mismatch / 停止処理中 503 workspace_runtime_unavailable / 削除済み 400 で拒否し、
  // どの場合も primary にファイルが作られないことを確認する。
  it('rejects qualified uploads for unknown, draining, and already removed workspaces', async () => {
    const h = await makeHarness({ token: 'secret' });
    try {
      const unknown = await request(h.app)
        .post('/workspaces/does-not-exist/file/upload')
        .set('Authorization', 'Bearer secret')
        .set('Host', host())
        .set('Content-Type', 'application/octet-stream')
        .query({ path: 'a.bin' })
        .send(Buffer.from('x'));
      expect(unknown.status).toBe(400);
      expect(unknown.body.code).toBe('workspace_mismatch');
      await expect(
        fsp.stat(path.join(h.primaryCwd, 'a.bin')),
      ).rejects.toMatchObject({ code: 'ENOENT' });

      const secondaryRuntime = h.workspaceRegistry.getByWorkspaceId(
        h.secondaryId,
      );
      expect(secondaryRuntime).toBeDefined();
      expect(h.workspaceRegistry.beginDrain(secondaryRuntime!)).toBe(true);

      const draining = await request(h.app)
        .post(`/workspaces/${encodeURIComponent(h.secondaryId)}/file/upload`)
        .set('Authorization', 'Bearer secret')
        .set('Host', host())
        .set('Content-Type', 'application/octet-stream')
        .query({ path: 'b.bin' })
        .send(Buffer.from('x'));
      expect(draining.status).toBe(503);
      expect(draining.body.code).toBe('workspace_runtime_unavailable');
      await expect(
        fsp.stat(path.join(h.primaryCwd, 'b.bin')),
      ).rejects.toMatchObject({ code: 'ENOENT' });

      h.workspaceRegistry.completeDrain(secondaryRuntime!);
      const removed = await request(h.app)
        .post(`/workspaces/${encodeURIComponent(h.secondaryId)}/file/upload`)
        .set('Authorization', 'Bearer secret')
        .set('Host', host())
        .set('Content-Type', 'application/octet-stream')
        .query({ path: 'c.bin' })
        .send(Buffer.from('x'));
      expect(removed.status).toBe(400);
      expect(removed.body.code).toBe('workspace_mismatch');
      await expect(
        fsp.stat(path.join(h.primaryCwd, 'c.bin')),
      ).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  // 【補足】モデル再読み込み（models/reload）は secondary の reloadModelProviders だけを呼び、設定全体の reload や
  // 他ランタイムへのコマンド・イベント配信を行わないことを確認する。
  it('reloads models only in the selected runtime without broadcasting settings', async () => {
    const h = await makeHarness({ token: 'secret' });
    try {
      const res = await request(h.app)
        .post(`/workspaces/${encodeURIComponent(h.secondaryId)}/models/reload`)
        .set('Authorization', 'Bearer secret')
        .set('Host', host())
        .set('X-Qwen-Client-Id', 'client-1')
        .send({});
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ status: 'applied' });
      expect(
        h.secondaryWorkspaceService.reloadModelProviders,
      ).toHaveBeenCalledWith(
        expect.objectContaining({ workspaceCwd: h.secondaryCwd }),
      );
      expect(h.secondaryWorkspaceService.reload).not.toHaveBeenCalled();
      expect(h.primaryBridge.invokeWorkspaceCommand).not.toHaveBeenCalled();
      expect(h.primaryBridge.publishWorkspaceEvent).not.toHaveBeenCalled();
      expect(h.secondaryBridge.publishWorkspaceEvent).not.toHaveBeenCalled();
    } finally {
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  // 【補足】モデル再読み込みの拒否条件（未信頼・未知・停止処理中・未認証・不正なクライアント ID）のいずれでも 4xx/5xx を返し、
  // secondary のサービスも primary のブリッジも呼ばれない（primary へフォールバックしない）ことを確認する。
  it.each([
    'untrusted',
    'unknown',
    'draining',
    'unauthenticated',
    'invalid-client',
  ])('rejects %s model reload without primary fallback', async (state) => {
    const h = await makeHarness({
      token: 'secret',
      secondaryTrusted: state !== 'untrusted',
    });
    try {
      if (state === 'draining')
        h.workspaceRegistry.beginDrain(
          h.workspaceRegistry.getByWorkspaceId(h.secondaryId)!,
        );
      const selector = state === 'unknown' ? 'missing' : h.secondaryId;
      const req = request(h.app)
        .post(`/workspaces/${encodeURIComponent(selector)}/models/reload`)
        .set('Host', host());
      if (state !== 'unauthenticated')
        req.set('Authorization', 'Bearer secret');
      if (state === 'invalid-client')
        req.set('X-Qwen-Client-Id', 'unknown-client');
      const res = await req.send({});
      expect(res.status).toBeGreaterThanOrEqual(400);
      expect(
        h.secondaryWorkspaceService.reloadModelProviders,
      ).not.toHaveBeenCalled();
      expect(h.primaryBridge.invokeWorkspaceCommand).not.toHaveBeenCalled();
    } finally {
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  // 【補足】ライフサイクル操作（init: QWEN.md の初期化、reload: 設定の再読み込み）が secondary に届くこと、
  // force フラグが真偽値でなければ 400 invalid_force_flag、未信頼なら 403 になることを確認する。
  it('routes workspace-qualified lifecycle mutations and trust-gates them', async () => {
    const h = await makeHarness({ token: 'secret' });
    try {
      const init = await request(h.app)
        .post(`/workspaces/${encodeURIComponent(h.secondaryId)}/init`)
        .set('Authorization', 'Bearer secret')
        .set('Host', host())
        .send({ force: true });
      expect(init.status).toBe(200);
      expect(init.body.path).toBe(`${h.secondaryCwd}/QWEN.md`);

      const reload = await request(h.app)
        .post(`/workspaces/${encodeURIComponent(h.secondaryId)}/reload`)
        .set('Authorization', 'Bearer secret')
        .set('Host', host())
        .send({});
      expect(reload.status).toBe(200);
      expect(reload.body.workspaceCwd).toBe(h.secondaryCwd);

      const badForce = await request(h.app)
        .post(`/workspaces/${encodeURIComponent(h.secondaryId)}/init`)
        .set('Authorization', 'Bearer secret')
        .set('Host', host())
        .send({ force: 'yes' });
      expect(badForce.status).toBe(400);
      expect(badForce.body.code).toBe('invalid_force_flag');
    } finally {
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }

    const untrusted = await makeHarness({
      secondaryTrusted: false,
      token: 'secret',
    });
    try {
      const res = await request(untrusted.app)
        .post(`/workspaces/${encodeURIComponent(untrusted.secondaryId)}/reload`)
        .set('Authorization', 'Bearer secret')
        .set('Host', host())
        .send({});
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('untrusted_workspace');
    } finally {
      await fsp.rm(untrusted.scratch, { recursive: true, force: true });
    }
  });

  // 【補足】MCP（Model Context Protocol）サーバーの制御ルートを検証する:
  //   1. 設定ベースの restart と、ランタイム（runtime/mcp）経由の restart がどちらも secondary に届く。
  //   2. サーバー名にドットを含む（foo-bar.io）場合も正しくルーティングされる。
  //   3. constructor / __proto__ / prototype という予約名は 400 invalid_server_name（プロトタイプ汚染対策）。
  //   4. enable・実行時サーバーの追加（POST mcp/servers）・削除（DELETE）が、クライアント ID 付きで secondary のブリッジに届く。
  //   5. 未信頼ワークスペースでの restart は 403。
  it('routes workspace-qualified MCP control through the selected runtime', async () => {
    const h = await makeHarness({ token: 'secret' });
    try {
      const restart = await request(h.app)
        .post(
          `/workspaces/${encodeURIComponent(h.secondaryId)}/mcp/docs/restart`,
        )
        .set('Authorization', 'Bearer secret')
        .set('Host', host())
        .send({});
      expect(restart.status).toBe(200);
      expect(restart.body).toMatchObject({
        serverName: 'docs',
        restarted: true,
      });

      const runtimeRestart = await request(h.app)
        .post(
          `/workspaces/${encodeURIComponent(h.secondaryId)}/runtime/mcp/docs/restart`,
        )
        .set('Authorization', 'Bearer secret')
        .set('Host', host())
        .send({});
      expect(runtimeRestart.status).toBe(200);
      expect(runtimeRestart.body).toMatchObject({
        serverName: 'docs',
        restarted: true,
      });

      const dottedRestart = await request(h.app)
        .post(
          `/workspaces/${encodeURIComponent(h.secondaryId)}/runtime/mcp/foo-bar.io/restart`,
        )
        .set('Authorization', 'Bearer secret')
        .set('Host', host())
        .send({});
      expect(dottedRestart.status).toBe(200);
      expect(dottedRestart.body).toMatchObject({
        serverName: 'foo-bar.io',
        restarted: true,
      });

      for (const name of ['constructor', '__proto__', 'prototype']) {
        const reserved = await request(h.app)
          .post(
            `/workspaces/${encodeURIComponent(h.secondaryId)}/runtime/mcp/${name}/clear-auth`,
          )
          .set('Authorization', 'Bearer secret')
          .set('Host', host())
          .send({});
        expect(reserved.status).toBe(400);
        expect(reserved.body.code).toBe('invalid_server_name');
      }

      const enable = await request(h.app)
        .post(
          `/workspaces/${encodeURIComponent(h.secondaryId)}/mcp/docs/enable`,
        )
        .set('Authorization', 'Bearer secret')
        .set('X-Qwen-Client-Id', 'client-1')
        .set('Host', host())
        .send({});
      expect(enable.status).toBe(200);
      expect(enable.body).toMatchObject({
        serverName: 'docs',
        action: 'enable',
        clientId: 'client-1',
      });

      const add = await request(h.app)
        .post(`/workspaces/${encodeURIComponent(h.secondaryId)}/mcp/servers`)
        .set('Authorization', 'Bearer secret')
        .set('X-Qwen-Client-Id', 'client-1')
        .set('Host', host())
        .send({ name: 'runtime', config: { command: 'node' } });
      expect(add.status).toBe(200);
      expect(add.body.name).toBe('runtime');

      const remove = await request(h.app)
        .delete(
          `/workspaces/${encodeURIComponent(h.secondaryId)}/mcp/servers/runtime`,
        )
        .set('Authorization', 'Bearer secret')
        .set('X-Qwen-Client-Id', 'client-1')
        .set('Host', host());
      expect(remove.status).toBe(200);
      expect(remove.body.removed).toBe(true);
    } finally {
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }

    const untrusted = await makeHarness({
      secondaryTrusted: false,
      token: 'secret',
    });
    try {
      const res = await request(untrusted.app)
        .post(
          `/workspaces/${encodeURIComponent(untrusted.secondaryId)}/mcp/docs/restart`,
        )
        .set('Authorization', 'Bearer secret')
        .set('Host', host())
        .send({});
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('untrusted_workspace');
    } finally {
      await fsp.rm(untrusted.scratch, { recursive: true, force: true });
    }
  });

  // 【補足】ブリッジがランタイムのライフサイクル情報（getWorkspaceRuntimeLifecycleSnapshot）を提供しない場合、
  // ランタイム MCP の変更操作は 501 workspace_runtime_not_supported になることを確認する。
  it('reports unsupported lifecycle for runtime MCP mutations', async () => {
    const h = await makeHarness({ token: 'secret' });
    try {
      const runtime = h.workspaceRegistry.getByWorkspaceId(h.secondaryId)!;
      delete (runtime.bridge as Partial<typeof runtime.bridge>)
        .getWorkspaceRuntimeLifecycleSnapshot;

      const res = await request(h.app)
        .post(
          `/workspaces/${encodeURIComponent(h.secondaryId)}/runtime/mcp/reload`,
        )
        .set('Authorization', 'Bearer secret')
        .set('Host', host())
        .send({});

      expect(res.status).toBe(501);
      expect(res.body.code).toBe('workspace_runtime_not_supported');
    } finally {
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  // 【補足】MCP の再起動処理の途中で世代（generation）が閉じられた場合、処理自体は完了しても結果を成功として返さず
  // 503 workspace_runtime_unavailable にすることを確認する（入れ替え済みの古いランタイムの結果を信用しない）。
  it('rejects an MCP mutation completed by a closed generation', async () => {
    const h = await makeHarness({ token: 'secret' });
    try {
      const runtime = h.workspaceRegistry.getByWorkspaceId(h.secondaryId)!;
      vi.mocked(
        runtime.workspaceService.restartMcpServer,
      ).mockImplementationOnce(async (_ctx, serverName) => {
        runtime.generationGuard?.close();
        return { serverName, restarted: true, durationMs: 0 };
      });

      const res = await request(h.app)
        .post(
          `/workspaces/${encodeURIComponent(h.secondaryId)}/runtime/mcp/docs/restart`,
        )
        .set('Authorization', 'Bearer secret')
        .set('Host', host())
        .send({});

      expect(res.status).toBe(503);
      expect(res.body.code).toBe('workspace_runtime_unavailable');
    } finally {
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  // 【補足】MCP サーバー設定の保存（PUT config/mcp/servers/docs）が secondary の mcpServers として永続化され、
  // activation 'reconciling'（各セッションへ順次反映中）を返すことを確認する。変更イベントの配信が例外を投げても
  // 保存自体は成功扱いになる（配信失敗で永続化済みの変更を失敗と報告しない）ことも検証している。
  it('persists workspace MCP configuration through the selected workspace route', async () => {
    const h = await makeHarness({ token: 'secret' });
    vi.mocked(h.secondaryBridge.publishWorkspaceEvent).mockImplementationOnce(
      () => {
        throw new Error('subscriber unavailable');
      },
    );
    try {
      const response = await request(h.app)
        .put(
          `/workspaces/${encodeURIComponent(h.secondaryId)}/config/mcp/servers/docs`,
        )
        .set('Authorization', 'Bearer secret')
        .set('Host', host())
        .send({
          scope: 'workspace',
          config: { command: 'node', args: ['server.js'] },
        });

      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({
        name: 'docs',
        scope: 'workspace',
        activation: 'reconciling',
      });
      expect(h.persistSetting).toHaveBeenCalledWith(
        h.secondaryCwd,
        expect.any(String),
        'mcpServers',
        { docs: { command: 'node', args: ['server.js'] } },
        expect.any(Function),
      );
    } finally {
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  // 【補足】既に有効（除外されていない）サーバーを enable しても changed=false となり、変更イベントを配信しないことを確認。
  it('does not publish unchanged workspace MCP exclusions', async () => {
    const h = await makeHarness({ token: 'secret' });
    try {
      const response = await request(h.app)
        .post(
          `/workspaces/${encodeURIComponent(h.secondaryId)}/config/mcp/docs/enable`,
        )
        .set('Authorization', 'Bearer secret')
        .set('Host', host())
        .send({ scope: 'workspace' });

      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({ changed: false });
      expect(h.secondaryBridge.publishWorkspaceEvent).not.toHaveBeenCalled();
    } finally {
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  // 【補足】設定の mcp.excluded にワイルドカード（docs*）があると、個別の enable では解除できないため
  // 409 mcp_excluded_by_pattern（該当パターン付き）を返し、設定を書き換えないことを確認する。
  it('rejects enabling an MCP server blocked by a wildcard exclusion', async () => {
    const h = await makeHarness({ token: 'secret' });
    try {
      await fsp.mkdir(path.join(h.secondaryCwd, '.qwen'), { recursive: true });
      await fsp.writeFile(
        path.join(h.secondaryCwd, '.qwen', 'settings.json'),
        JSON.stringify({ mcp: { excluded: ['docs*'] } }),
      );

      const response = await request(h.app)
        .post(
          `/workspaces/${encodeURIComponent(h.secondaryId)}/config/mcp/docs/enable`,
        )
        .set('Authorization', 'Bearer secret')
        .set('Host', host())
        .send({ scope: 'workspace' });

      expect(response.status).toBe(409);
      expect(response.body).toMatchObject({
        code: 'mcp_excluded_by_pattern',
        patterns: ['docs*'],
      });
      expect(h.persistSetting).not.toHaveBeenCalled();
    } finally {
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  // 【補足】user スコープ（全ワークスペース共通）の MCP 設定変更は、管理下のすべてのワークスペース（primary と secondary）へ
  // settings_changed イベントとして通知されることを確認する。
  it('reconciles user MCP configuration across managed workspaces', async () => {
    const h = await makeHarness({ token: 'secret' });
    try {
      const response = await request(h.app)
        .put('/workspace/config/mcp/servers/global-docs')
        .set('Authorization', 'Bearer secret')
        .set('Host', host())
        .send({ scope: 'user', config: { command: 'node' } });

      expect(response.status).toBe(200);
      expect(response.body.activation).toBe('reconciling');
      expect(h.primaryBridge.publishWorkspaceEvent).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'settings_changed' }),
      );
      expect(h.secondaryBridge.publishWorkspaceEvent).toHaveBeenCalledWith(
        expect.objectContaining({ type: 'settings_changed' }),
      );
    } finally {
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  // 【補足】primary が未信頼かつ入れ替え中（beginReplacement）で、生きている信頼済みランタイムが無くても、
  // user スコープの MCP 設定は保存できる（世代確認関数なし＝第 5 引数 undefined で永続化される）ことを確認する。
  it('persists user MCP configuration without a live trusted primary runtime', async () => {
    const h = await makeHarness({ primaryTrusted: false, token: 'secret' });
    h.workspaceRegistry.beginReplacement(
      h.workspaceRegistry.primaryEntry,
      'policy-2',
    );
    try {
      const response = await request(h.app)
        .put('/workspace/config/mcp/servers/global-docs')
        .set('Authorization', 'Bearer secret')
        .set('Host', host())
        .send({ scope: 'user', config: { command: 'node' } });

      expect(h.persistSetting).toHaveBeenCalledWith(
        h.primaryCwd,
        expect.any(String),
        'mcpServers',
        expect.objectContaining({
          'global-docs': expect.objectContaining({ command: 'node' }),
        }),
        undefined,
      );
      expect(response.status).toBe(200);
    } finally {
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  // 【補足】未信頼ワークスペースでも MCP 設定の読み取りは可能（信頼判断の材料）だが、変更は 403 で拒否されることを確認。
  it('reads untrusted workspace MCP configuration but rejects its mutation', async () => {
    const h = await makeHarness({ secondaryTrusted: false, token: 'secret' });
    try {
      const path = `/workspaces/${encodeURIComponent(h.secondaryId)}/config/mcp/servers`;
      const read = await request(h.app)
        .get(path)
        .set('Authorization', 'Bearer secret')
        .set('Host', host());
      expect(read.status).toBe(200);
      expect(read.body).toMatchObject({ v: 1 });

      const mutation = await request(h.app)
        .put(`${path}/docs`)
        .set('Authorization', 'Bearer secret')
        .set('Host', host())
        .send({ scope: 'workspace', config: { command: 'node' } });
      expect(mutation.status).toBe(403);
      expect(mutation.body.code).toBe('untrusted_workspace');
    } finally {
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  // 【補足】ツールの有効／無効切り替えが secondary に届き、enabled が真偽値でなければ 400 invalid_enabled_flag になることを確認。
  it('routes workspace-qualified tool toggles and validates mutation bodies', async () => {
    const h = await makeHarness({ token: 'secret' });
    try {
      const enabled = await request(h.app)
        .post(
          `/workspaces/${encodeURIComponent(h.secondaryId)}/tools/Bash/enable`,
        )
        .set('Authorization', 'Bearer secret')
        .set('Host', host())
        .send({ enabled: false });
      expect(enabled.status).toBe(200);
      expect(enabled.body).toEqual({ toolName: 'Bash', enabled: false });

      const badBody = await request(h.app)
        .post(
          `/workspaces/${encodeURIComponent(h.secondaryId)}/tools/Bash/enable`,
        )
        .set('Authorization', 'Bearer secret')
        .set('Host', host())
        .send({ enabled: 'no' });
      expect(badBody.status).toBe(400);
      expect(badBody.body.code).toBe('invalid_enabled_flag');
    } finally {
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }

    const untrusted = await makeHarness({
      secondaryTrusted: false,
      token: 'secret',
    });
    try {
      const res = await request(untrusted.app)
        .post(
          `/workspaces/${encodeURIComponent(untrusted.secondaryId)}/tools/Bash/enable`,
        )
        .set('Authorization', 'Bearer secret')
        .set('Host', host())
        .send({ enabled: false });
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('untrusted_workspace');
    } finally {
      await fsp.rm(untrusted.scratch, { recursive: true, force: true });
    }
  });

  // 【補足】スキルの有効／無効切り替え（単体 skills/:name/enable と一括 skills/enable）を詳しく検証する:
  //   1. 未インストールのスキル名でも、スキル一覧を引かずに（getWorkspaceSkillsStatus を呼ばずに）設定へ書き込める
  //      （先に無効化しておく用途）。サービスには secondary の cwd と originatorClientId が渡る。
  //   2. 一括版は skillNames ごとの結果（results）と errors を返す。activation 'deferred' は「次のセッションから反映」の意。
  //   3. サービスの例外は 500（エラーメッセージ付き）、偽装されたクライアント ID は 400 invalid_client_id、
  //      空の skillNames は 400 invalid_skill_names。拒否時はサービスが呼ばれないことを呼び出し回数で確認する。
  //   4. 未信頼ワークスペースでは単体・一括とも 403 で、サービスは呼ばれない。
  it('routes workspace-qualified skill toggles and trust-gates writes', async () => {
    const h = await makeHarness({ token: 'secret' });
    try {
      const res = await request(h.app)
        .post(
          `/workspaces/${encodeURIComponent(h.secondaryId)}/skills/not-installed/enable`,
        )
        .set('Authorization', 'Bearer secret')
        .set('X-Qwen-Client-Id', 'client-1')
        .set('Host', host())
        .send({ enabled: false });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        skillName: 'not-installed',
        enabled: false,
        changed: true,
        activation: 'deferred',
        sessionsRefreshed: 0,
        sessionsFailed: 0,
      });
      expect(
        h.secondaryWorkspaceService.getWorkspaceSkillsStatus,
      ).not.toHaveBeenCalled();
      expect(
        h.secondaryWorkspaceService.setWorkspaceSkillEnabled,
      ).toHaveBeenCalledWith(
        expect.objectContaining({
          workspaceCwd: h.secondaryCwd,
          originatorClientId: 'client-1',
        }),
        'not-installed',
        false,
      );

      const batch = await request(h.app)
        .post(`/workspaces/${encodeURIComponent(h.secondaryId)}/skills/enable`)
        .set('Authorization', 'Bearer secret')
        .set('X-Qwen-Client-Id', 'client-1')
        .set('Host', host())
        .send({ skillNames: ['review', 'deploy'], enabled: false });
      expect(batch.status).toBe(200);
      expect(batch.body).toEqual({
        enabled: false,
        activation: 'deferred',
        sessionsRefreshed: 0,
        sessionsFailed: 0,
        results: [
          {
            skillName: 'review',
            enabled: false,
            changed: true,
          },
          {
            skillName: 'deploy',
            enabled: false,
            changed: true,
          },
        ],
        errors: [],
      });
      expect(
        h.secondaryWorkspaceService.setWorkspaceSkillsEnabled,
      ).toHaveBeenCalledWith(
        expect.objectContaining({
          workspaceCwd: h.secondaryCwd,
          originatorClientId: 'client-1',
        }),
        ['review', 'deploy'],
        false,
      );

      vi.mocked(
        h.secondaryWorkspaceService.setWorkspaceSkillEnabled,
      ).mockRejectedValueOnce(new Error('settings write failed'));
      const failedWrite = await request(h.app)
        .post(
          `/workspaces/${encodeURIComponent(h.secondaryId)}/skills/not-installed/enable`,
        )
        .set('Authorization', 'Bearer secret')
        .set('Host', host())
        .send({ enabled: false });
      expect(failedWrite.status).toBe(500);
      expect(failedWrite.body.error).toBe('settings write failed');

      const invalidClient = await request(h.app)
        .post(
          `/workspaces/${encodeURIComponent(h.secondaryId)}/skills/review/enable`,
        )
        .set('Authorization', 'Bearer secret')
        .set('X-Qwen-Client-Id', 'forged-client')
        .set('Host', host())
        .send({ enabled: false });
      expect(invalidClient.status).toBe(400);
      expect(invalidClient.body.code).toBe('invalid_client_id');

      const invalidBatchClient = await request(h.app)
        .post(`/workspaces/${encodeURIComponent(h.secondaryId)}/skills/enable`)
        .set('Authorization', 'Bearer secret')
        .set('X-Qwen-Client-Id', 'forged-client')
        .set('Host', host())
        .send({ skillNames: ['review'], enabled: false });
      expect(invalidBatchClient.status).toBe(400);
      expect(invalidBatchClient.body.code).toBe('invalid_client_id');
      expect(
        h.secondaryWorkspaceService.setWorkspaceSkillsEnabled,
      ).toHaveBeenCalledTimes(1);

      const badBatchBody = await request(h.app)
        .post(`/workspaces/${encodeURIComponent(h.secondaryId)}/skills/enable`)
        .set('Authorization', 'Bearer secret')
        .set('X-Qwen-Client-Id', 'client-1')
        .set('Host', host())
        .send({ skillNames: [], enabled: false });
      expect(badBatchBody.status).toBe(400);
      expect(badBatchBody.body.code).toBe('invalid_skill_names');
      expect(
        h.secondaryWorkspaceService.setWorkspaceSkillsEnabled,
      ).toHaveBeenCalledTimes(1);

      const enableBatch = await request(h.app)
        .post(`/workspaces/${encodeURIComponent(h.secondaryId)}/skills/enable`)
        .set('Authorization', 'Bearer secret')
        .set('X-Qwen-Client-Id', 'client-1')
        .set('Host', host())
        .send({ skillNames: ['review'], enabled: true });
      expect(enableBatch.status).toBe(200);
      expect(enableBatch.body).toMatchObject({
        enabled: true,
        results: [{ skillName: 'review', enabled: true, changed: true }],
      });
      expect(
        h.secondaryWorkspaceService.setWorkspaceSkillsEnabled,
      ).toHaveBeenCalledWith(
        expect.objectContaining({
          workspaceCwd: h.secondaryCwd,
          originatorClientId: 'client-1',
        }),
        ['review'],
        true,
      );
      expect(
        h.secondaryWorkspaceService.setWorkspaceSkillsEnabled,
      ).toHaveBeenCalledTimes(2);

      vi.mocked(
        h.secondaryWorkspaceService.setWorkspaceSkillsEnabled,
      ).mockRejectedValueOnce(new Error('disk full'));
      const failedBatch = await request(h.app)
        .post(`/workspaces/${encodeURIComponent(h.secondaryId)}/skills/enable`)
        .set('Authorization', 'Bearer secret')
        .set('X-Qwen-Client-Id', 'client-1')
        .set('Host', host())
        .send({ skillNames: ['review'], enabled: false });
      expect(failedBatch.status).toBe(500);
      expect(failedBatch.body.error).toBe('disk full');
      expect(
        h.secondaryWorkspaceService.setWorkspaceSkillsEnabled,
      ).toHaveBeenCalledTimes(3);
    } finally {
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }

    const untrusted = await makeHarness({
      secondaryTrusted: false,
      token: 'secret',
    });
    try {
      const res = await request(untrusted.app)
        .post(
          `/workspaces/${encodeURIComponent(untrusted.secondaryId)}/skills/review/enable`,
        )
        .set('Authorization', 'Bearer secret')
        .set('Host', host())
        .send({ enabled: false });
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('untrusted_workspace');

      const batch = await request(untrusted.app)
        .post(
          `/workspaces/${encodeURIComponent(untrusted.secondaryId)}/skills/enable`,
        )
        .set('Authorization', 'Bearer secret')
        .set('Host', host())
        .send({ skillNames: ['review'], enabled: false });
      expect(batch.status).toBe(403);
      expect(batch.body.code).toBe('untrusted_workspace');
      expect(
        untrusted.secondaryWorkspaceService.setWorkspaceSkillsEnabled,
      ).not.toHaveBeenCalled();
    } finally {
      await fsp.rm(untrusted.scratch, { recursive: true, force: true });
    }
  });

  // 【補足】組み込み（builtin）のサブエージェント（general-purpose）は読み取り専用で、削除は 403 agent_readonly になることを確認。
  it('refuses to delete a builtin agent from the selected workspace', async () => {
    const h = await makeHarness({ token: 'secret' });
    try {
      const response = await request(h.app)
        .delete(
          `/workspaces/${encodeURIComponent(h.secondaryId)}/agents/general-purpose`,
        )
        .set('Authorization', 'Bearer secret')
        .set('Host', host());
      expect(response.status).toBe(403);
      expect(response.body.code).toBe('agent_readonly');
    } finally {
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  // 【補足】プロジェクト（ワークスペース）レベルのサブエージェントの作成（201）→ 一覧 → 詳細 → 更新 → 削除（204）が
  // すべて secondary に対して行われ、primary の一覧には現れないことを確認する。
  it('routes project agents to the selected workspace', async () => {
    const h = await makeHarness({ token: 'secret' });
    try {
      const create = await request(h.app)
        .post(`/workspaces/${encodeURIComponent(h.secondaryId)}/agents`)
        .set('Authorization', 'Bearer secret')
        .set('Host', host())
        .send({
          name: 'ws-agent',
          description: 'secondary agent',
          systemPrompt: 'Operate in the secondary workspace.',
          scope: 'workspace',
        });
      expect(create.status).toBe(201);
      expect(create.body.agent).toMatchObject({
        name: 'ws-agent',
        level: 'project',
      });

      const selected = await request(h.app)
        .get(`/workspaces/${encodeURIComponent(h.secondaryId)}/agents`)
        .set('Authorization', 'Bearer secret')
        .set('Host', host());
      expect(selected.status).toBe(200);
      expect(
        (selected.body.agents as Array<{ name: string }>).map((a) => a.name),
      ).toContain('ws-agent');

      const detail = await request(h.app)
        .get(`/workspaces/${encodeURIComponent(h.secondaryId)}/agents/ws-agent`)
        .set('Authorization', 'Bearer secret')
        .set('Host', host());
      expect(detail.status).toBe(200);
      expect(detail.body).toMatchObject({
        name: 'ws-agent',
        description: 'secondary agent',
        level: 'project',
      });

      const update = await request(h.app)
        .post(
          `/workspaces/${encodeURIComponent(h.secondaryId)}/agents/ws-agent`,
        )
        .set('Authorization', 'Bearer secret')
        .set('Host', host())
        .send({ description: 'updated secondary agent' });
      expect(update.status).toBe(200);
      expect(update.body).toMatchObject({
        changed: true,
        agent: {
          name: 'ws-agent',
          description: 'updated secondary agent',
          level: 'project',
        },
      });

      const primary = await request(h.app)
        .get('/workspaces/same-as-path/agents')
        .set('Authorization', 'Bearer secret')
        .set('Host', host());
      expect(primary.status).toBe(200);
      expect(
        (primary.body.agents as Array<{ name: string }>).map((a) => a.name),
      ).not.toContain('ws-agent');

      const deleted = await request(h.app)
        .delete(
          `/workspaces/${encodeURIComponent(h.secondaryId)}/agents/ws-agent`,
        )
        .set('Authorization', 'Bearer secret')
        .set('Host', host());
      expect(deleted.status).toBe(204);
    } finally {
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  // 【補足】ワークスペース修飾のエージェントルートでは global / user スコープ（ユーザー全体のエージェント）を扱わず、
  // 作成・一覧・詳細・更新のいずれも 400 global_scope_not_supported_for_workspace_route になることを確認する。
  it('rejects global and user scope on workspace-qualified agents routes', async () => {
    const h = await makeHarness({ token: 'secret' });
    try {
      const create = await request(h.app)
        .post(`/workspaces/${encodeURIComponent(h.secondaryId)}/agents`)
        .set('Authorization', 'Bearer secret')
        .set('Host', host())
        .send({
          name: 'bad-agent',
          description: 'bad agent',
          systemPrompt: 'Do not create.',
          scope: 'global',
        });
      expect(create.status).toBe(400);
      expect(create.body.code).toBe(
        'global_scope_not_supported_for_workspace_route',
      );

      const list = await request(h.app)
        .get(
          `/workspaces/${encodeURIComponent(h.secondaryId)}/agents?scope=global`,
        )
        .set('Authorization', 'Bearer secret')
        .set('Host', host());
      expect(list.status).toBe(400);
      expect(list.body.code).toBe(
        'global_scope_not_supported_for_workspace_route',
      );

      const detail = await request(h.app)
        .get(
          `/workspaces/${encodeURIComponent(h.secondaryId)}/agents/ws-agent?scope=user`,
        )
        .set('Authorization', 'Bearer secret')
        .set('Host', host());
      expect(detail.status).toBe(400);
      expect(detail.body.code).toBe(
        'global_scope_not_supported_for_workspace_route',
      );

      const update = await request(h.app)
        .post(
          `/workspaces/${encodeURIComponent(h.secondaryId)}/agents/ws-agent?scope=user`,
        )
        .set('Authorization', 'Bearer secret')
        .set('Host', host())
        .send({ description: 'bad update' });
      expect(update.status).toBe(400);
      expect(update.body.code).toBe(
        'global_scope_not_supported_for_workspace_route',
      );
    } finally {
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  // 【補足】メモリ（QWEN.md）の書き込みと読み込みが secondary のファイルに対して行われることを確認する
  // （実装は ./workspace-memory.ts の mountWorkspaceQualifiedMemoryRoutes）。
  it('routes workspace-qualified memory reads and writes to the selected workspace', async () => {
    const h = await makeHarness({ token: 'secret' });
    try {
      const write = await request(h.app)
        .post(`/workspaces/${encodeURIComponent(h.secondaryId)}/memory`)
        .set('Authorization', 'Bearer secret')
        .set('Host', host())
        .send({
          scope: 'workspace',
          mode: 'replace',
          content: '# Secondary memory\n',
        });
      expect(write.status).toBe(200);
      expect(write.body.filePath).toBe(path.join(h.secondaryCwd, 'QWEN.md'));
      expect(write.body.changed).toBe(true);

      const read = await request(h.app)
        .get(`/workspaces/${encodeURIComponent(h.secondaryId)}/memory`)
        .set('Authorization', 'Bearer secret')
        .set('Host', host());
      expect(read.status).toBe(200);
      expect(read.body.workspaceCwd).toBe(h.secondaryCwd);
      expect(read.body.files).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: path.join(h.secondaryCwd, 'QWEN.md'),
            scope: 'workspace',
          }),
        ]),
      );
    } finally {
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  // 【補足】管理メモリ（managed memory）の非同期タスクを検証する。remember（記憶）/ forget（忘却）/ dream（整理・重複排除）は
  // 202 Accepted でタスク ID を返し、バックグラウンドで secondary のブリッジの run* が実行される（vi.waitFor で完了を待つ）。
  //   1. remember は contextMode 'workspace' と scope 付きで secondary に届き、primary には届かない。タスク ID で完了状態を取得できる。
  //   2. scope は project / user が有効で、global は 400 invalid_scope（ブリッジは呼ばれない）。
  //   3. forget は remember が利用不可（isWorkspaceMemoryRememberAvailable=false）でも受け付けられる。
  //   4. dream も secondary にだけ届く。
  it('routes managed-memory tasks to the selected workspace bridge', async () => {
    const h = await makeHarness({ token: 'secret' });
    try {
      const queued = await request(h.app)
        .post(
          `/workspaces/${encodeURIComponent(h.secondaryId)}/memory/remember`,
        )
        .set('Authorization', 'Bearer secret')
        .set('Host', host())
        .send({ content: 'Secondary only', scope: 'project' });
      expect(queued.status).toBe(202);

      await vi.waitFor(() => {
        expect(
          h.secondaryBridge.runWorkspaceMemoryRemember,
        ).toHaveBeenCalledWith({
          content: 'Secondary only',
          contextMode: 'workspace',
          scope: 'project',
        });
      });
      expect(h.primaryBridge.runWorkspaceMemoryRemember).not.toHaveBeenCalled();

      const completed = await request(h.app)
        .get(
          `/workspaces/${encodeURIComponent(h.secondaryId)}/memory/remember/${queued.body.taskId}`,
        )
        .set('Authorization', 'Bearer secret')
        .set('Host', host());
      expect(completed.status).toBe(200);
      expect(completed.body).toMatchObject({
        status: 'completed',
        result: { touchedScopes: ['project'] },
      });

      const userScope = await request(h.app)
        .post(
          `/workspaces/${encodeURIComponent(h.secondaryId)}/memory/remember`,
        )
        .set('Authorization', 'Bearer secret')
        .set('Host', host())
        .send({ content: 'Shared preference', scope: 'user' });
      expect(userScope.status).toBe(202);
      await vi.waitFor(() => {
        expect(
          h.secondaryBridge.runWorkspaceMemoryRemember,
        ).toHaveBeenNthCalledWith(2, {
          content: 'Shared preference',
          contextMode: 'workspace',
          scope: 'user',
        });
      });

      const invalidScope = await request(h.app)
        .post(
          `/workspaces/${encodeURIComponent(h.secondaryId)}/memory/remember`,
        )
        .set('Authorization', 'Bearer secret')
        .set('Host', host())
        .send({ content: 'Wrong scope', scope: 'global' });
      expect(invalidScope.status).toBe(400);
      expect(invalidScope.body).toMatchObject({ code: 'invalid_scope' });
      expect(
        h.secondaryBridge.runWorkspaceMemoryRemember,
      ).toHaveBeenCalledTimes(2);

      vi.mocked(
        h.secondaryBridge.isWorkspaceMemoryRememberAvailable,
      ).mockResolvedValue(false);
      const forget = await request(h.app)
        .post(`/workspaces/${encodeURIComponent(h.secondaryId)}/memory/forget`)
        .set('Authorization', 'Bearer secret')
        .set('Host', host())
        .send({ query: 'Secondary only', scope: 'user' });
      expect(forget.status).toBe(202);
      await vi.waitFor(() => {
        expect(h.secondaryBridge.runWorkspaceMemoryForget).toHaveBeenCalledWith(
          { query: 'Secondary only', scope: 'user' },
        );
      });
      expect(h.primaryBridge.runWorkspaceMemoryForget).not.toHaveBeenCalled();

      const invalidForgetScope = await request(h.app)
        .post(`/workspaces/${encodeURIComponent(h.secondaryId)}/memory/forget`)
        .set('Authorization', 'Bearer secret')
        .set('Host', host())
        .send({ query: 'Wrong scope', scope: 'global' });
      expect(invalidForgetScope.status).toBe(400);
      expect(invalidForgetScope.body).toMatchObject({ code: 'invalid_scope' });
      expect(h.secondaryBridge.runWorkspaceMemoryForget).toHaveBeenCalledTimes(
        1,
      );

      vi.mocked(
        h.secondaryBridge.isWorkspaceMemoryRememberAvailable,
      ).mockResolvedValue(true);
      const dream = await request(h.app)
        .post(`/workspaces/${encodeURIComponent(h.secondaryId)}/memory/dream`)
        .set('Authorization', 'Bearer secret')
        .set('Host', host())
        .send({});
      expect(dream.status).toBe(202);
      await vi.waitFor(() => {
        expect(h.secondaryBridge.runWorkspaceMemoryDream).toHaveBeenCalled();
      });
      expect(h.primaryBridge.runWorkspaceMemoryDream).not.toHaveBeenCalled();
    } finally {
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  // 【補足】未信頼ワークスペースでは remember / forget / dream のすべてを 403 で拒否し、どのブリッジも呼ばれないことを確認。
  it('rejects managed-memory tasks for an untrusted workspace', async () => {
    const h = await makeHarness({
      secondaryTrusted: false,
      token: 'secret',
    });
    try {
      const res = await request(h.app)
        .post(
          `/workspaces/${encodeURIComponent(h.secondaryId)}/memory/remember`,
        )
        .set('Authorization', 'Bearer secret')
        .set('Host', host())
        .send({ content: 'Do not save' });

      expect(res.status).toBe(403);
      expect(res.body.code).toBe('untrusted_workspace');
      expect(
        h.secondaryBridge.runWorkspaceMemoryRemember,
      ).not.toHaveBeenCalled();
      expect(h.primaryBridge.runWorkspaceMemoryRemember).not.toHaveBeenCalled();

      const forget = await request(h.app)
        .post(`/workspaces/${encodeURIComponent(h.secondaryId)}/memory/forget`)
        .set('Authorization', 'Bearer secret')
        .set('Host', host())
        .send({ query: 'Do not forget' });
      expect(forget.status).toBe(403);
      expect(forget.body.code).toBe('untrusted_workspace');
      expect(h.secondaryBridge.runWorkspaceMemoryForget).not.toHaveBeenCalled();
      expect(h.primaryBridge.runWorkspaceMemoryForget).not.toHaveBeenCalled();

      const dream = await request(h.app)
        .post(`/workspaces/${encodeURIComponent(h.secondaryId)}/memory/dream`)
        .set('Authorization', 'Bearer secret')
        .set('Host', host())
        .send({});
      expect(dream.status).toBe(403);
      expect(dream.body.code).toBe('untrusted_workspace');
      expect(h.secondaryBridge.runWorkspaceMemoryDream).not.toHaveBeenCalled();
      expect(h.primaryBridge.runWorkspaceMemoryDream).not.toHaveBeenCalled();
    } finally {
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  // 【補足】アプリ生成後にレジストリへ追加（registry.add）されたワークスペースでも、最初の remember 要求時に
  // そのワークスペース用の処理レーン（lane: タスクを順に実行するキュー）が作られ、正しいブリッジで実行されることを確認する。
  it('creates a managed-memory lane on demand for a dynamically-added workspace', async () => {
    const h = await makeHarness({ token: 'secret' });
    try {
      const lateCwd = canonicalizeWorkspace(path.join(h.scratch, 'late'));
      await fsp.mkdir(lateCwd, { recursive: true });
      const lateId = hashDaemonWorkspace(lateCwd);
      const lateBridge = makeBridge();
      h.workspaceRegistry.add({
        workspaceId: lateId,
        workspaceCwd: lateCwd,
        sessionRuntimeBaseDir: path.join(lateCwd, '.runtime'),
        primary: false,
        trusted: true,
        env: { mode: 'parent-process', overlayKeys: [] },
        bridge: lateBridge,
        workspaceService: makeWorkspaceService('late'),
        routeFileSystemFactory: createWorkspaceFileSystemFactory({
          boundWorkspaces: [lateCwd],
          trusted: true,
          emit: () => {},
        }),
        clientMcpSenderRegistry: new ClientMcpSenderRegistry(),
        generationGuard: createWorkspaceGenerationGuard(),
      });

      const res = await request(h.app)
        .post(`/workspaces/${encodeURIComponent(lateId)}/memory/remember`)
        .set('Authorization', 'Bearer secret')
        .set('Host', host())
        .send({ content: 'Late workspace' });

      expect(res.status).toBe(202);
      await vi.waitFor(() => {
        expect(lateBridge.runWorkspaceMemoryRemember).toHaveBeenCalledWith({
          content: 'Late workspace',
          contextMode: 'workspace',
        });
      });
      expect(h.primaryBridge.runWorkspaceMemoryRemember).not.toHaveBeenCalled();
    } finally {
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  // 【補足】primary については、旧ルート /workspace/memory/remember と修飾ルート /workspaces/<primary の ID>/... が
  // 同じレーンを共有し、旧ルートで登録したタスクを修飾ルートから取得できることを確認する。
  it('shares the singular lane for the primary workspace qualified route', async () => {
    const h = await makeHarness({ token: 'secret' });
    try {
      const queued = await request(h.app)
        .post('/workspace/memory/remember')
        .set('Authorization', 'Bearer secret')
        .set('Host', host())
        .send({ content: 'Primary via singular' });
      expect(queued.status).toBe(202);
      const taskId = queued.body.taskId as string;

      await vi.waitFor(() => {
        expect(h.primaryBridge.runWorkspaceMemoryRemember).toHaveBeenCalled();
      });

      const viaQualified = await request(h.app)
        .get(`/workspaces/same-as-path/memory/remember/${taskId}`)
        .set('Authorization', 'Bearer secret')
        .set('Host', host());
      expect(viaQualified.status).toBe(200);
      expect(viaQualified.body).toMatchObject({ taskId, status: 'completed' });
    } finally {
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  // 【補足】secondary で登録したタスク ID を primary の修飾ルートで照会しても 404 remember_task_not_found になる
  // （タスクはワークスペースごとに分離され、他ワークスペースの結果を覗けない）ことを確認する。
  it('returns 404 when reading a task id from another workspace', async () => {
    const h = await makeHarness({ token: 'secret' });
    try {
      const queued = await request(h.app)
        .post(
          `/workspaces/${encodeURIComponent(h.secondaryId)}/memory/remember`,
        )
        .set('Authorization', 'Bearer secret')
        .set('Host', host())
        .send({ content: 'Secondary only' });
      expect(queued.status).toBe(202);
      const taskId = queued.body.taskId as string;

      const crossRead = await request(h.app)
        .get(`/workspaces/same-as-path/memory/remember/${taskId}`)
        .set('Authorization', 'Bearer secret')
        .set('Host', host());
      expect(crossRead.status).toBe(404);
      expect(crossRead.body.code).toBe('remember_task_not_found');
    } finally {
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  // 【補足】一度もタスクを登録していないワークスペースへの照会は 404 となり、照会だけでレーンが作られない
  // （acpHandle.getWorkspaceRememberLane が undefined のまま）ことを確認する。GET で資源を確保させないため。
  it('returns 404 when polling a task on a workspace that never enqueued one', async () => {
    const h = await makeHarness({ token: 'secret' });
    try {
      const lateCwd = canonicalizeWorkspace(path.join(h.scratch, 'late'));
      await fsp.mkdir(lateCwd, { recursive: true });
      const lateId = hashDaemonWorkspace(lateCwd);
      const lateBridge = makeBridge();
      h.workspaceRegistry.add({
        workspaceId: lateId,
        workspaceCwd: lateCwd,
        sessionRuntimeBaseDir: path.join(lateCwd, '.runtime'),
        primary: false,
        trusted: true,
        env: { mode: 'parent-process', overlayKeys: [] },
        bridge: lateBridge,
        workspaceService: makeWorkspaceService('late'),
        routeFileSystemFactory: createWorkspaceFileSystemFactory({
          boundWorkspaces: [lateCwd],
          trusted: true,
          emit: () => {},
        }),
        clientMcpSenderRegistry: new ClientMcpSenderRegistry(),
        generationGuard: createWorkspaceGenerationGuard(),
      });

      // No POST first, so the workspace has no lane: the poll must answer a
      // permanent 404 rather than allocate a mount or report a retryable 503.
      // 日本語: 先に POST していないので、このワークスペースにはレーンが無い。照会（poll）は、レーンを新たに割り当てたり
      // 再試行可能な 503 を返したりせず、恒久的な 404 を返さなければならない。
      const res = await request(h.app)
        .get(
          `/workspaces/${encodeURIComponent(lateId)}/memory/remember/never-enqueued`,
        )
        .set('Authorization', 'Bearer secret')
        .set('Host', host());
      expect(res.status).toBe(404);
      expect(res.body.code).toBe('remember_task_not_found');
      expect(lateBridge.runWorkspaceMemoryRemember).not.toHaveBeenCalled();
      const acpHandle = h.app.locals['acpHandle'] as AcpHttpHandle | undefined;
      expect(acpHandle?.getWorkspaceRememberLane(lateId)).toBeUndefined();
    } finally {
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  // 【補足】管理メモリでも、未知のワークスペースは 400 workspace_mismatch、停止処理中は 503 で「安全側に閉じる」ことを確認。
  it('fails closed for unknown and draining workspace runtimes', async () => {
    const h = await makeHarness({ token: 'secret' });
    try {
      const unknown = await request(h.app)
        .post('/workspaces/does-not-exist/memory/remember')
        .set('Authorization', 'Bearer secret')
        .set('Host', host())
        .send({ content: 'x' });
      expect(unknown.status).toBe(400);
      expect(unknown.body.code).toBe('workspace_mismatch');

      const secondaryRuntime = h.workspaceRegistry.getByWorkspaceId(
        h.secondaryId,
      );
      expect(secondaryRuntime).toBeDefined();
      expect(h.workspaceRegistry.beginDrain(secondaryRuntime!)).toBe(true);

      const draining = await request(h.app)
        .post(
          `/workspaces/${encodeURIComponent(h.secondaryId)}/memory/remember`,
        )
        .set('Authorization', 'Bearer secret')
        .set('Host', host())
        .send({ content: 'x' });
      expect(draining.status).toBe(503);
      expect(draining.body.code).toBe('workspace_runtime_unavailable');
      expect(
        h.secondaryBridge.runWorkspaceMemoryRemember,
      ).not.toHaveBeenCalled();
    } finally {
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  // 【補足】QWEN_SERVE_ACP_HTTP=0 で ACP-over-HTTP を無効化した構成でも、primary の管理メモリは旧来の経路で動作し続ける。
  // 一方 secondary は 501 workspace_memory_unavailable（Retry-After なし＝再試行しても無駄な恒久的エラー）になることを確認する。
  it('keeps the primary qualified route alive when ACP HTTP is disabled', async () => {
    const original = process.env['QWEN_SERVE_ACP_HTTP'];
    process.env['QWEN_SERVE_ACP_HTTP'] = '0';
    const h = await makeHarness({ token: 'secret' });
    try {
      const primary = await request(h.app)
        .post('/workspaces/same-as-path/memory/remember')
        .set('Authorization', 'Bearer secret')
        .set('Host', host())
        .send({ content: 'Primary without ACP HTTP' });
      expect(primary.status).toBe(202);
      await vi.waitFor(() => {
        expect(h.primaryBridge.runWorkspaceMemoryRemember).toHaveBeenCalled();
      });

      const secondary = await request(h.app)
        .post(
          `/workspaces/${encodeURIComponent(h.secondaryId)}/memory/remember`,
        )
        .set('Authorization', 'Bearer secret')
        .set('Host', host())
        .send({ content: 'Secondary without ACP HTTP' });
      expect(secondary.status).toBe(501);
      expect(secondary.body.code).toBe('workspace_memory_unavailable');
      expect(secondary.headers['retry-after']).toBeUndefined();
      expect(
        h.secondaryBridge.runWorkspaceMemoryRemember,
      ).not.toHaveBeenCalled();
    } finally {
      if (original === undefined) {
        delete process.env['QWEN_SERVE_ACP_HTTP'];
      } else {
        process.env['QWEN_SERVE_ACP_HTTP'] = original;
      }
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  // 【補足】修飾付きメモリ書き込みでは global / user スコープを受け付けず 400 になることを確認
  // （グローバルメモリの書き込みは修飾なしの /workspace/memory 側の責務）。
  it('rejects global and user scope on workspace-qualified memory routes', async () => {
    const h = await makeHarness({ token: 'secret' });
    try {
      for (const scope of ['global', 'user']) {
        const res = await request(h.app)
          .post(`/workspaces/${encodeURIComponent(h.secondaryId)}/memory`)
          .set('Authorization', 'Bearer secret')
          .set('Host', host())
          .send({ scope, mode: 'replace', content: '# ignored\n' });

        expect(res.status).toBe(400);
        expect(res.body.code).toBe(
          'global_scope_not_supported_for_workspace_route',
        );
      }
    } finally {
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  // 【補足】修飾ルートでも、16 MiB 超の既存ファイルへの追記は 413 memory_file_too_large（bytes / limit 付き、パスは含めない）
  // という型付きエラーで返ることを確認する（修飾なしルートと同じエラー変換を共有している）。
  it('returns typed memory write errors on workspace-qualified routes', async () => {
    const h = await makeHarness({ token: 'secret' });
    try {
      await fsp.writeFile(
        path.join(h.secondaryCwd, 'QWEN.md'),
        'x'.repeat(17 * 1024 * 1024),
        'utf8',
      );

      const res = await request(h.app)
        .post(`/workspaces/${encodeURIComponent(h.secondaryId)}/memory`)
        .set('Authorization', 'Bearer secret')
        .set('Host', host())
        .send({ scope: 'workspace', mode: 'append', content: '- entry' });

      expect(res.status).toBe(413);
      expect(res.body.code).toBe('memory_file_too_large');
      expect(res.body.scope).toBe('workspace');
      expect(res.body.mode).toBe('append');
      expect(res.body.bytes).toBe(17 * 1024 * 1024);
      expect(res.body.limit).toBe(16 * 1024 * 1024);
      expect(res.body.filePath).toBeUndefined();
      expect(res.body.error).not.toContain(h.secondaryCwd);
    } finally {
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });
});

// 【補足】使用量ダッシュボード（/usage/dashboard）が、どのランタイムディレクトリのトークン使用量台帳（ledger）を
// 集計対象にするかを検証する。各テストは Date だけを偽の時計（vi.useFakeTimers({ toFake: ['Date'] })）にして
// 「今日」を固定し、seed() で指定ディレクトリに使用量レコード（JSON Lines 1 行）を書き込んでから集計結果を確認する。
// QWEN_HOME / QWEN_RUNTIME_DIR と Storage のランタイム基準ディレクトリはプロセス全体の状態なので、finally で必ず元に戻す。
describe('usage dashboard runtime roots', () => {
  // 【補足】primary ワークスペースのランタイム（500+100）と、共有の CLI ランタイム（QWEN_HOME 配下、800+200）の両方が
  // 集計され、合計 1600 トークン・2 リクエストになることを確認する。
  it('includes both the workspace and shared CLI ledgers through createServeApp', async () => {
    const originalHome = process.env['QWEN_HOME'];
    const originalRuntime = process.env['QWEN_RUNTIME_DIR'];
    let h: Awaited<ReturnType<typeof makeHarness>> | undefined;
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-05-25T10:00:00.000Z'));
    try {
      h = await makeHarness();
      const sharedRoot = path.join(h.scratch, 'shared-cli-runtime');
      process.env['QWEN_HOME'] = sharedRoot;
      process.env['QWEN_RUNTIME_DIR'] = path.join(h.scratch, 'ambient-runtime');
      Storage.setRuntimeBaseDir(null);
      const seed = async (
        root: string,
        sessionId: string,
        inputTokens: number,
        outputTokens: number,
      ) => {
        await Storage.runWithResolvedRuntimeBaseDir(root, async () => {
          const file = getTokenUsageFilePath('2026-05');
          await fsp.mkdir(path.dirname(file), { recursive: true });
          await fsp.writeFile(
            file,
            JSON.stringify({
              schemaVersion: 1,
              id: `${sessionId}-request`,
              timestamp: '2026-05-25T10:00:00.000Z',
              localDate: '2026-05-25',
              localMonth: '2026-05',
              sessionId,
              model: 'mock-model',
              authType: 'openai',
              source: 'main',
              inputTokens,
              outputTokens,
              cachedTokens: 0,
              thoughtsTokens: 0,
              totalTokens: inputTokens + outputTokens,
              apiDurationMs: 50,
            }) + '\n',
            'utf8',
          );
        });
      };
      await seed(
        path.join(h.primaryCwd, '.runtime'),
        'workspace-session',
        500,
        100,
      );
      await seed(sharedRoot, 'default-cli-session', 800, 200);

      const response = await request(h.app)
        .get('/usage/dashboard?range=today')
        .set('Host', host());
      expect(response.status).toBe(200);
      expect(response.body.summary).toMatchObject({
        totalTokens: 1600,
        requests: 2,
      });
    } finally {
      Storage.setRuntimeBaseDir(null);
      vi.useRealTimers();
      if (originalHome === undefined) delete process.env['QWEN_HOME'];
      else process.env['QWEN_HOME'] = originalHome;
      if (originalRuntime === undefined) delete process.env['QWEN_RUNTIME_DIR'];
      else process.env['QWEN_RUNTIME_DIR'] = originalRuntime;
      if (h) await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  // 【補足】信頼済みの会話ランタイム（live-conversation）は集計に含め、未信頼の secondary（9000+999）は除外することを確認する。
  // 期待値: primary 600 + 会話 300 + 共有 CLI 1000 = 1900 トークン、3 リクエスト。
  it('includes trusted live-conversation runtimes and excludes untrusted workspaces in /usage/dashboard', async () => {
    const originalHome = process.env['QWEN_HOME'];
    const originalRuntime = process.env['QWEN_RUNTIME_DIR'];
    let h: Awaited<ReturnType<typeof makeHarness>> | undefined;
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-05-25T10:00:00.000Z'));
    try {
      h = await makeHarness({
        secondaryTrusted: false,
        liveConversation: true,
      });
      const sharedRoot = path.join(h.scratch, 'shared-cli-runtime');
      process.env['QWEN_HOME'] = sharedRoot;
      process.env['QWEN_RUNTIME_DIR'] = path.join(h.scratch, 'ambient-runtime');
      Storage.setRuntimeBaseDir(null);
      const seed = async (
        root: string,
        sessionId: string,
        inputTokens: number,
        outputTokens: number,
      ) => {
        await Storage.runWithResolvedRuntimeBaseDir(root, async () => {
          const file = getTokenUsageFilePath('2026-05');
          await fsp.mkdir(path.dirname(file), { recursive: true });
          await fsp.writeFile(
            file,
            JSON.stringify({
              schemaVersion: 1,
              id: `${sessionId}-request`,
              timestamp: '2026-05-25T10:00:00.000Z',
              localDate: '2026-05-25',
              localMonth: '2026-05',
              sessionId,
              model: 'mock-model',
              authType: 'openai',
              source: 'main',
              inputTokens,
              outputTokens,
              cachedTokens: 0,
              thoughtsTokens: 0,
              totalTokens: inputTokens + outputTokens,
              apiDurationMs: 50,
            }) + '\n',
            'utf8',
          );
        });
      };
      await seed(path.join(h.primaryCwd, '.runtime'), 'primary-sess', 500, 100);
      await seed(
        path.join(h.secondaryCwd, '.runtime'),
        'untrusted-sess',
        9000,
        999,
      );
      await seed(
        path.join(h.scratch, 'conversations', '.runtime'),
        'live-conv-sess',
        250,
        50,
      );
      await seed(sharedRoot, 'default-cli-sess', 800, 200);

      const response = await request(h.app)
        .get('/usage/dashboard?range=today')
        .set('Host', host());
      expect(response.status).toBe(200);
      expect(response.body.summary).toMatchObject({
        totalTokens: 1900,
        requests: 3,
      });
    } finally {
      Storage.setRuntimeBaseDir(null);
      vi.useRealTimers();
      if (originalHome === undefined) delete process.env['QWEN_HOME'];
      else process.env['QWEN_HOME'] = originalHome;
      if (originalRuntime === undefined) delete process.env['QWEN_RUNTIME_DIR'];
      else process.env['QWEN_RUNTIME_DIR'] = originalRuntime;
      if (h) await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });
});
