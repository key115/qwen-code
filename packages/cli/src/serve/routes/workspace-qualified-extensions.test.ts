/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// 拡張機能管理 v2 の REST API（routes/workspace-extensions.ts の registerWorkspaceExtensionRoutes() が登録）を、
// createServeApp()（packages/cli/src/serve/server.ts）で作った本物のデーモンアプリに対して検証する結合寄りのテスト。
// 対象は大きく 3 系統:
//   1. デーモン全体のカタログ `/extensions/...`（既定の有効化・インストール・更新・アンインストール）
//   2. ワークスペース単位 `/workspaces/:workspace/extensions/...`（ワークスペースごとの有効化上書き、
//      拡張内スキルの有効/無効、明示的な再読み込み refresh）
//   3. 従来の単数形 `/workspace/extensions/...`（primary ワークスペース専用の旧 API）
// 変更系は 202 + operationId を返す非同期オペレーションなので、pollOperation() で完了まで待って結果を検証する。
// core の ExtensionManager はプロトタイプのメソッドを vi.spyOn で差し替え（mockExtensionManager()）、
// ACP ブリッジやワークスペースサービスは最小限のモック（makeBridge() / makeWorkspaceService()）にしている。
// 重要な概念: 拡張ストアの「世代（generation）」。desiredGeneration（ストア上の最新）と appliedGeneration
// （そのワークスペースのセッションへ反映済み）を比べ、30 秒ごとの照合（reconciler）や明示 refresh で追い付かせる。
import * as os from 'node:os';
import * as path from 'node:path';
import { promises as fsp } from 'node:fs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import { SessionNotFoundError } from '@qwen-code/acp-bridge/bridgeErrors';
import {
  ExtensionManager,
  hashDaemonWorkspace,
  type Extension,
  type ExtensionStoreSnapshot,
} from '@qwen-code/qwen-code-core';
import { createServeApp } from '../server.js';
import { ClientMcpSenderRegistry } from '../acp-http/client-mcp-sender-registry.js';
import {
  canonicalizeWorkspace,
  createWorkspaceFileSystemFactory,
} from '../fs/index.js';
import type { ServeOptions } from '../types.js';
import {
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import type { AcpSessionBridge } from '../acp-session-bridge.js';
import { ConversationWorkspace } from '../conversations/conversation-workspace.js';
import type { DaemonWorkspaceService } from '../workspace-service/types.js';
import * as settingsModule from '../../config/settings.js';

// 【補足】テスト全体で使う定数。拡張 ID は 64 桁の 16 進文字列（ストア上の識別子）という形式を満たす値にしている。
// activeApps は作成したアプリを記録し、afterEach で世代照合タイマー（reconciler）を止めるために使う。
const extensionId = 'a'.repeat(64);
const secondExtensionId = 'b'.repeat(64);
const baseOpts: ServeOptions = {
  hostname: '127.0.0.1',
  port: 4198,
  mode: 'http-bridge',
};
const activeApps = new Set<ReturnType<typeof createServeApp>>();

// 【補足】デーモンが検査する Host ヘッダーの値（DNS リバインディング対策で Host を照合するため）。
function host(): string {
  return `127.0.0.1:${baseOpts.port}`;
}

// 【補足】ワークスペースごとの ACP セッションブリッジ（AcpSessionBridge）の最小モック。
// 拡張の再読み込み（refreshExtensionsForAllSessions）は呼び出し回数・引数の検証に、
// knownClientIds は X-Qwen-Client-Id の検証（'client-1' のみ既知）に使われる。
// getDaemonStatusSnapshot などはアプリ起動時・状態取得で参照されるためダミー値を返す。
function makeBridge(): AcpSessionBridge {
  return {
    permissionPolicy: 'first-responder',
    knownClientIds: () => new Set<string>(['client-1']),
    publishWorkspaceEvent: vi.fn(),
    refreshExtensionsForAllSessions: vi.fn(async () => ({
      refreshed: 1,
      failed: 0,
    })),
    broadcastExtensionsChanged: vi.fn(),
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
    getSessionSummary: vi.fn(() => {
      throw new Error('not found');
    }),
    sessionCount: 0,
    activePromptCount: 0,
    pendingPromptTotal: 0,
    lastActivityAt: null,
  } as unknown as AcpSessionBridge;
}

// 【補足】ワークスペースサービスのモック。スキル状態キャッシュの無効化と拡張再読み込みだけを持つ。
function makeWorkspaceService(): DaemonWorkspaceService {
  return {
    invalidateWorkspaceSkillsStatus: vi.fn(),
    refreshExtensionsForAllSessions: vi.fn(async () => ({
      refreshed: 1,
      failed: 0,
    })),
  } as unknown as DaemonWorkspaceService;
}

// 【補足】ワークスペースレジストリに登録するランタイム（1 ワークスペース分の実行環境）を組み立てる。
// primary / trusted / workspaceId / provenance（'live-conversation' は会話用の内部ワークスペース）などを指定できる。
// ファイルシステムファクトリーは本物（createWorkspaceFileSystemFactory）を使い、境界をそのワークスペースに限定する。
function makeRuntime(
  workspaceCwd: string,
  opts: {
    primary: boolean;
    trusted: boolean;
    workspaceId: string;
    provenance?: 'live-conversation';
    removable?: boolean;
  },
): WorkspaceRuntime {
  return {
    workspaceId: opts.workspaceId,
    workspaceCwd,
    sessionRuntimeBaseDir: path.join(workspaceCwd, '.runtime'),
    primary: opts.primary,
    trusted: opts.trusted,
    ...(opts.provenance ? { provenance: opts.provenance } : {}),
    ...(opts.removable === undefined ? {} : { removable: opts.removable }),
    env: { mode: 'parent-process', overlayKeys: [] },
    bridge: makeBridge(),
    workspaceService: makeWorkspaceService(),
    routeFileSystemFactory: createWorkspaceFileSystemFactory({
      boundWorkspaces: [workspaceCwd],
      trusted: opts.trusted,
      emit: () => {},
    }),
    clientMcpSenderRegistry: new ClientMcpSenderRegistry(),
  };
}

// 【補足】テスト用の試験台を作る:
// 1. 一時ディレクトリに primary / secondary のワークスペースを作り、正規化（canonicalize: シンボリックリンク解決等）
// 2. primary（信頼済み）、secondary（信頼状態は指定可能、ID は hashDaemonWorkspace() のハッシュ）のランタイムを作成
// 3. internalRuntime 指定時は会話用の内部ワークスペース（ConversationWorkspace）のランタイムも追加
// 4. createWorkspaceRegistry() でレジストリを作り、createServeApp() で本物のデーモンアプリを生成（token 'secret'）
// singleWorkspace: true なら primary だけを登録する。
async function makeHarness(opts?: {
  internalRuntime?: boolean;
  secondaryTrusted?: boolean;
  singleWorkspace?: boolean;
}) {
  const scratch = await fsp.mkdtemp(
    path.join(os.tmpdir(), 'qwen-extension-management-v2-'),
  );
  const primaryCwd = path.join(scratch, 'primary');
  const secondaryCwd = path.join(scratch, 'secondary');
  const conversationWorkspace = opts?.internalRuntime
    ? new ConversationWorkspace({ homeDir: scratch })
    : undefined;
  await fsp.mkdir(primaryCwd, { recursive: true });
  await fsp.mkdir(secondaryCwd, { recursive: true });
  const canonicalPrimary = canonicalizeWorkspace(primaryCwd);
  const canonicalSecondary = canonicalizeWorkspace(secondaryCwd);
  const primary = makeRuntime(canonicalPrimary, {
    primary: true,
    trusted: true,
    workspaceId: 'primary-id',
  });
  const secondary = makeRuntime(canonicalSecondary, {
    primary: false,
    trusted: opts?.secondaryTrusted ?? true,
    workspaceId: hashDaemonWorkspace(canonicalSecondary),
  });
  const conversationRoot = conversationWorkspace
    ? (await conversationWorkspace.getRoot()).canonicalRoot
    : undefined;
  const internal = conversationRoot
    ? makeRuntime(conversationRoot, {
        primary: false,
        trusted: true,
        workspaceId: hashDaemonWorkspace(conversationRoot),
        provenance: 'live-conversation',
        removable: false,
      })
    : undefined;
  const registry = createWorkspaceRegistry(
    opts?.singleWorkspace
      ? [primary]
      : [primary, secondary, ...(internal ? [internal] : [])],
  );
  const app = createServeApp(
    { ...baseOpts, workspace: canonicalPrimary, token: 'secret' },
    undefined,
    {
      workspaceRegistry: registry,
      ...(conversationWorkspace
        ? {
            liveConversationWorkspace: conversationWorkspace,
            checkLegacyConversationOwner: vi.fn(async () => undefined),
          }
        : {}),
    },
  );
  activeApps.add(app);
  return { app, scratch, primary, secondary, internal, registry };
}

// 【補足】認証済みリクエストにするヘルパー。Host、Bearer トークン、既知のクライアント ID を付与する。
function auth(pending: request.Test): request.Test {
  return pending
    .set('Host', host())
    .set('Authorization', 'Bearer secret')
    .set('X-Qwen-Client-Id', 'client-1');
}

// 【補足】ExtensionManager のプロトタイプメソッドを一括でスパイ（vi.spyOn）して、ディスク上の実物を使わずに
// 「demo」拡張 1 件・世代 7・既定は無効（disabled）というストア状態を返すようにする。
// installType でインストール種別（archive-url / local / snapshot）を変えられ、更新可否のテストに使う。
// 戻り値の extension オブジェクトを書き換えると、各テストで拡張の中身（skills や isActive）を調整できる。
// プロトタイプをスパイするので、ルート内部で new された ExtensionManager にも効く点がポイント。
function mockExtensionManager(
  installType: 'archive-url' | 'local' | 'snapshot' = 'archive-url',
): Extension {
  const extension = {
    id: extensionId,
    name: 'demo',
    version: '1.0.0',
    path: '/extensions/demo',
    isActive: true,
    config: { name: 'demo', version: '1.0.0' },
    installMetadata: {
      type: installType,
      source:
        installType === 'archive-url'
          ? 'https://example.com/demo.zip'
          : installType === 'snapshot'
            ? 'snapshot'
            : '/extensions/demo.zip',
    },
    contextFiles: [],
  } as Extension;
  const snapshot: ExtensionStoreSnapshot = {
    version: 2,
    generation: 7,
    legacyProjectionHash: 'hash',
    extensions: {
      [extensionId]: {
        name: 'demo',
        defaultActivation: 'disabled',
        workspaceOverrides: {},
      },
    },
  };
  vi.spyOn(ExtensionManager.prototype, 'refreshCache').mockResolvedValue();
  vi.spyOn(
    ExtensionManager.prototype,
    'refreshCacheWithSnapshot',
  ).mockResolvedValue(snapshot);
  vi.spyOn(
    ExtensionManager.prototype,
    'refreshCatalogSnapshot',
  ).mockResolvedValue({ snapshot, extensions: [extension] });
  vi.spyOn(ExtensionManager.prototype, 'getLoadedExtensions').mockReturnValue([
    extension,
  ]);
  vi.spyOn(
    ExtensionManager.prototype,
    'getExtensionStoreSnapshot',
  ).mockResolvedValue(snapshot);
  vi.spyOn(
    ExtensionManager.prototype,
    'getExtensionActivation',
  ).mockResolvedValue({
    default: 'disabled',
    workspace: 'inherit',
    effective: 'disabled',
    source: 'default',
  });
  vi.spyOn(
    ExtensionManager.prototype,
    'getExtensionActivationFromSnapshot',
  ).mockReturnValue({
    default: 'disabled',
    workspace: 'inherit',
    effective: 'disabled',
    source: 'default',
  });
  vi.spyOn(
    ExtensionManager.prototype,
    'getExtensionActivationForIdentityFromSnapshot',
  ).mockReturnValue({
    default: 'disabled',
    workspace: 'inherit',
    effective: 'disabled',
    source: 'default',
  });
  vi.spyOn(
    ExtensionManager.prototype,
    'getExtensionActivationForNameFromSnapshot',
  ).mockReturnValue({
    default: 'disabled',
    workspace: 'inherit',
    effective: 'disabled',
    source: 'default',
  });
  vi.spyOn(
    ExtensionManager.prototype,
    'setExtensionDefaultActivation',
  ).mockResolvedValue(snapshot);
  vi.spyOn(
    ExtensionManager.prototype,
    'setExtensionDefaultActivations',
  ).mockResolvedValue(snapshot);
  vi.spyOn(
    ExtensionManager.prototype,
    'setExtensionWorkspaceActivation',
  ).mockResolvedValue(snapshot);
  vi.spyOn(
    ExtensionManager.prototype,
    'setExtensionWorkspaceActivations',
  ).mockResolvedValue(snapshot);
  vi.spyOn(
    ExtensionManager.prototype,
    'clearExtensionWorkspaceActivation',
  ).mockResolvedValue(snapshot);
  vi.spyOn(
    ExtensionManager.prototype,
    'uninstallExtensionById',
  ).mockResolvedValue(snapshot);
  return extension;
}

/**
 * GETs the owned skill state of the mocked `demo` extension carrying one skill
 * the extension authored as `pdf`, which registers as `demo:pdf`. Both
 * spellings go in verbatim so a caller can ask which entry the surface blames.
 *
 * 日本語
 * モック化した `demo` 拡張について、所有するスキルの状態を GET で取得する。この拡張は 1 つのスキルを
 * `pdf` という名前で作成しており、登録時には `demo:pdf` となる。設定には両方の綴りをそのまま入れられるので、
 * 呼び出し側は「どの設定エントリが原因（blame）と表示されるか」を確認できる。
 * 【補足】loadSettings を差し替えて skills.disabled / skills.enabled を任意に与え、
 * secondary ワークスペースの `/extensions/:id/state` の応答ボディを返す。
 */
async function prefixedSkillStateBody(opts: {
  disabled?: string[];
  enabled?: string[];
  defaultEnabled?: boolean;
}) {
  const h = await makeHarness();
  const extension = mockExtensionManager();
  extension.config.skillStates = { pdf: opts.defaultEnabled ?? true };
  extension.skills = [
    {
      name: 'pdf',
      description: 'pdf',
      body: 'pdf',
      level: 'extension',
      filePath: '/extensions/demo/pdf/SKILL.md',
      extensionName: 'demo',
    },
  ];
  vi.mocked(
    ExtensionManager.prototype.getExtensionActivationFromSnapshot,
  ).mockReturnValue({
    default: 'enabled',
    workspace: 'inherit',
    effective: 'enabled',
    source: 'default',
  });
  vi.spyOn(settingsModule, 'loadSettings').mockReturnValue({
    merged: {
      skills: {
        disabled: opts.disabled ?? [],
        enabled: opts.enabled ?? [],
      },
    },
    forScope: () => ({ settings: {} }),
  } as unknown as settingsModule.LoadedSettings);
  try {
    const response = await auth(
      request(h.app).get(
        `/workspaces/${h.secondary.workspaceId}/extensions/${extensionId}/state`,
      ),
    );
    expect(response.status).toBe(200);
    return response.body as { skills: Array<Record<string, unknown>> };
  } finally {
    await fsp.rm(h.scratch, { recursive: true, force: true });
  }
}

// 【補足】非同期オペレーションの完了待ち。GET /extensions/operations/:id を 10ms 間隔で最大 100 回ポーリングし、
// status が queued / running 以外（succeeded / failed 等）になったらボディを返す。
// 旧 API のオペレーションは operationBasePath に '/workspace/extensions/operations' を渡して照会する。
async function pollOperation(
  app: ReturnType<typeof createServeApp>,
  operationId: string,
  operationBasePath = '/extensions/operations',
) {
  for (let i = 0; i < 100; i++) {
    const response = await auth(
      request(app).get(
        `${operationBasePath}/${encodeURIComponent(operationId)}`,
      ),
    );
    if (
      response.status === 200 &&
      response.body.status !== 'queued' &&
      response.body.status !== 'running'
    ) {
      return response.body;
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`operation ${operationId} did not settle`);
}

// 【補足】拡張機能管理 v2 REST の全テスト。afterEach で各アプリの世代照合タイマーを止め、
// vi.restoreAllMocks() でプロトタイプのスパイを元に戻す（テスト間でモックが漏れないように）。
describe('extension management v2 REST', () => {
  afterEach(() => {
    for (const app of activeApps) {
      (
        app.locals as { stopExtensionGenerationReconciler?: () => void }
      ).stopExtensionGenerationReconciler?.();
    }
    activeApps.clear();
    vi.restoreAllMocks();
  });

  // 【補足】旧 primary 用の概要一覧（/workspace/extensions/summary）が軽量であることを検証する:
  // 有効状態はストアのスナップショットから計算（isActive: false）、インストール元 URL の認証情報・クエリ・
  // フラグメントは伏せ字化、capabilities / details は含めない。カタログの軽量読み込み（refreshCatalogSnapshot）
  // だけを使い、重い全読み込み（refreshCache）はしない。
  it('serves lightweight legacy-primary summaries with snapshot activation and redacted sources', async () => {
    const h = await makeHarness();
    try {
      const extension = mockExtensionManager();
      extension.installMetadata!.source =
        'https://user:secret@example.com/demo.zip?token=private#fragment';
      const response = await auth(
        request(h.app).get('/workspace/extensions/summary'),
      );
      expect(response.status).toBe(200);
      expect(response.body.workspaceCwd).toBe(h.primary.workspaceCwd);
      expect(response.body.extensions).toEqual([
        expect.objectContaining({
          name: 'demo',
          isActive: false,
          source: 'https://***REDACTED***@example.com/demo.zip',
        }),
      ]);
      expect(response.body.extensions[0]).not.toHaveProperty('capabilities');
      expect(response.body.extensions[0]).not.toHaveProperty('details');
      expect(
        ExtensionManager.prototype.refreshCatalogSnapshot,
      ).toHaveBeenCalledOnce();
      expect(ExtensionManager.prototype.refreshCache).not.toHaveBeenCalled();
      expect(
        ExtensionManager.prototype
          .getExtensionActivationForIdentityFromSnapshot,
      ).toHaveBeenCalledWith(
        extension,
        expect.objectContaining({ generation: 7 }),
        h.primary.workspaceCwd,
      );
    } finally {
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  // 【補足】詳細（/workspace/extensions/:name/details）は 1 件分の完全な情報（コマンド数・コマンド一覧）を返し、
  // 存在しない拡張は 404（extension_not_found）になることを検証する。詳細専用の読み込み関数を使い、全読み込みはしない。
  it('serves one complete detail entry and returns 404 for an absent extension', async () => {
    const h = await makeHarness();
    try {
      const extension = mockExtensionManager();
      extension.commands = ['hello'];
      const snapshot = await new ExtensionManager({
        workspaceDir: h.primary.workspaceCwd,
        isWorkspaceTrusted: true,
      }).getExtensionStoreSnapshot();
      const load = vi
        .spyOn(ExtensionManager.prototype, 'refreshExtensionDetailsSnapshot')
        .mockResolvedValueOnce({ snapshot, extension })
        .mockResolvedValueOnce({ snapshot, extension: null });
      const response = await auth(
        request(h.app).get('/workspace/extensions/demo/details'),
      );
      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({
        name: 'demo',
        isActive: false,
        capabilities: { commandCount: 1 },
        details: { commands: ['hello'] },
      });
      expect(load).toHaveBeenCalledWith('demo');
      expect(ExtensionManager.prototype.refreshCache).not.toHaveBeenCalled();
      const missing = await auth(
        request(h.app).get('/workspace/extensions/missing/details'),
      );
      expect(missing.status).toBe(404);
      expect(missing.body.code).toBe('extension_not_found');
    } finally {
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  // 【補足】/capabilities が拡張管理 v2 系の機能フラグを広告し、廃止された 'workspace_qualified_extensions' は
  // 広告しないことを検証する（クライアントは機能フラグで利用可能な API を判断するため）。
  it('advertises extension_management_v2 but not the abandoned capability', async () => {
    const h = await makeHarness({ singleWorkspace: true });
    try {
      const response = await auth(request(h.app).get('/capabilities'));
      expect(response.status).toBe(200);
      expect(response.body.features).toContain('extension_management_v2');
      expect(response.body.features).toContain('extension_list_details');
      expect(response.body.features).toContain('extension_state');
      expect(response.body.features).toContain('extension_git_credentials');
      expect(response.body.features).toContain('extension_local_path_install');
      expect(response.body.features).toContain('extension_batch_activation_v2');
      expect(response.body.features).toContain(
        'extension_activation_explicit_refresh',
      );
      expect(response.body.features).not.toContain(
        'workspace_qualified_extensions',
      );
      expect(response.body.workspaces).toEqual([
        expect.objectContaining({
          id: h.primary.workspaceId,
          cwd: h.primary.workspaceCwd,
          primary: true,
        }),
      ]);
    } finally {
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  // 【補足】グローバルカタログ（GET /extensions）が世代と既定の有効化状態を返し、軽量読み込みだけを使うことを検証。
  it('returns a global catalog with generation and default activation', async () => {
    const h = await makeHarness();
    mockExtensionManager();
    try {
      const response = await auth(request(h.app).get('/extensions'));
      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({
        v: 1,
        generation: 7,
        extensions: [
          {
            id: extensionId,
            name: 'demo',
            installType: 'archive-url',
            defaultActivation: 'disabled',
            workspaceOverrideCount: 0,
          },
        ],
      });
      expect(
        ExtensionManager.prototype.refreshCatalogSnapshot,
      ).toHaveBeenCalledOnce();
      expect(
        ExtensionManager.prototype.refreshCacheWithSnapshot,
      ).not.toHaveBeenCalled();
      expect(
        ExtensionManager.prototype.getExtensionStoreSnapshot,
      ).not.toHaveBeenCalled();
    } finally {
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  // 【補足】モックを使わずに実ファイルで検証するテスト。QWEN_HOME 配下に通常の拡張とリンク型インストール
  // （.qwen-extension-install.json で別ディレクトリを参照）を作り、カタログ応答が本物の ExtensionManager の
  // 読み込み結果と一致することを確認する。さらに secondary ワークスペースで linked を無効化し、
  // ワークスペース単位の一覧が上書き（workspace_override）を反映し、全読み込みを使わないことを確認する。
  it('serves an unmocked catalog and selected-workspace activation projection', async () => {
    // No manager mocks: real fixture files on disk, real manifest-head load.
    // Pins the response mapping against entries built by the head-only path,
    // including a linked install's extension id and install type.
    //
    // 日本語
    // マネージャーのモックなし: ディスク上の実際のフィクスチャファイルと、本物のマニフェスト先頭部分の読み込みを使う。
    // 先頭部分のみを読む経路で作られたエントリに対して、リンク型インストールの拡張 ID とインストール種別も含めて
    // 応答の対応付けを固定（pin）する。
    const previousQwenHome = process.env['QWEN_HOME'];
    const qwenHome = await fsp.mkdtemp(path.join(os.tmpdir(), 'qwen-catalog-'));
    process.env['QWEN_HOME'] = qwenHome;
    const extensionsDir = path.join(qwenHome, 'extensions');
    await fsp.mkdir(path.join(extensionsDir, 'plain'), { recursive: true });
    await fsp.writeFile(
      path.join(extensionsDir, 'plain', 'qwen-extension.json'),
      JSON.stringify({ name: 'plain', version: '1.1.0' }),
    );
    const linkedSource = path.join(qwenHome, 'linked-source');
    await fsp.mkdir(linkedSource, { recursive: true });
    await fsp.writeFile(
      path.join(linkedSource, 'qwen-extension.json'),
      JSON.stringify({ name: 'linked', version: '2.0.0' }),
    );
    await fsp.mkdir(path.join(extensionsDir, 'linked-install'), {
      recursive: true,
    });
    await fsp.writeFile(
      path.join(
        extensionsDir,
        'linked-install',
        '.qwen-extension-install.json',
      ),
      JSON.stringify({ type: 'link', source: linkedSource }),
    );
    try {
      const h = await makeHarness();
      const manager = new ExtensionManager({
        workspaceDir: h.primary.workspaceCwd,
        isWorkspaceTrusted: true,
      });
      const full = await manager.refreshCacheWithSnapshot();
      const expected = manager
        .getLoadedExtensions()
        .map((extension) => {
          const policy = full.extensions[extension.id];
          return {
            id: extension.id,
            name: extension.name,
            version: extension.version,
            ...(extension.installMetadata?.type
              ? { installType: extension.installMetadata.type }
              : {}),
            defaultActivation: policy?.defaultActivation ?? 'enabled',
            workspaceOverrideCount: 0,
          };
        })
        .sort((a, b) => a.name.localeCompare(b.name));

      const response = await auth(request(h.app).get('/extensions'));
      expect(response.status).toBe(200);
      expect(response.body.v).toBe(1);
      expect(
        response.body.extensions.sort(
          (a: { name: string }, b: { name: string }) =>
            a.name.localeCompare(b.name),
        ),
      ).toEqual(expected);
      expect(expected.map((e) => e.name)).toEqual(['linked', 'plain']);
      expect(expected.find((e) => e.name === 'linked')?.installType).toBe(
        'link',
      );

      const linked = manager
        .getLoadedExtensions()
        .find((e) => e.name === 'linked')!;
      const activation = await manager.setExtensionWorkspaceActivation(
        linked.id,
        h.secondary.workspaceCwd,
        'disabled',
      );
      const fullRefresh = vi.spyOn(
        ExtensionManager.prototype,
        'refreshCacheWithSnapshot',
      );
      const projection = await auth(
        request(h.app).get(
          `/workspaces/${encodeURIComponent(h.secondary.workspaceId)}/extensions`,
        ),
      );
      expect(projection.status).toBe(200);
      expect(projection.body).toMatchObject({
        workspaceId: h.secondary.workspaceId,
        workspaceCwd: h.secondary.workspaceCwd,
        desiredGeneration: activation.generation,
        appliedGeneration: 0,
      });
      expect(projection.body.extensions).toHaveLength(2);
      expect(projection.body.extensions).toEqual(
        expect.arrayContaining([
          {
            extensionId: linked.id,
            name: 'linked',
            version: '2.0.0',
            defaultActivation: 'enabled',
            workspaceActivation: 'disabled',
            effectiveActivation: 'disabled',
            activationSource: 'workspace_override',
          },
          expect.objectContaining({
            name: 'plain',
            workspaceActivation: null,
            effectiveActivation: 'enabled',
            activationSource: 'default',
          }),
        ]),
      );
      expect(fullRefresh).not.toHaveBeenCalled();
    } finally {
      if (previousQwenHome === undefined) {
        delete process.env['QWEN_HOME'];
      } else {
        process.env['QWEN_HOME'] = previousQwenHome;
      }
      await fsp.rm(qwenHome, { recursive: true, force: true });
    }
  });

  // 【補足】スキル状態の一括変更（PUT .../extensions/:id/state）の入力検証。配列ボディ、skills 欠落・空、
  // 大文字小文字違いの重複、'inherit' 状態、不正な名前、101 件超え、未知のキー（mcpServers）、
  // プロトタイプ汚染を狙う 'constructor' キーなどをすべて 400 にし、オペレーションを作らず、
  // 書き込みや再読み込みも起こさないことを検証する。
  it('rejects malformed state batches before queuing or refreshing', async () => {
    const h = await makeHarness();
    mockExtensionManager();
    const setStates = vi.spyOn(
      ExtensionManager.prototype,
      'setExtensionSkillStates',
    );
    const enabled = { name: 'alpha', state: 'enabled' };
    try {
      for (const body of [
        [],
        {},
        { skills: [] },
        { skills: [enabled, { name: 'Alpha', state: 'disabled' }] },
        { skills: [enabled, { name: 'beta', state: 'inherit' }] },
        { skills: [enabled, { name: 'invalid/name', state: 'enabled' }] },
        {
          skills: Array.from({ length: 101 }, (_, index) => ({
            ...enabled,
            name: `s${index}`,
          })),
        },
        { skills: [enabled], mcpServers: [] },
        { skills: [enabled], constructor: {} },
      ]) {
        const response = await auth(
          request(h.app)
            .put(
              `/workspaces/${h.secondary.workspaceId}/extensions/${extensionId}/state`,
            )
            .send(body),
        );
        expect(response.status).toBe(400);
        expect(response.body.operationId).toBeUndefined();
      }
      expect(setStates).not.toHaveBeenCalled();
      expect(
        h.secondary.bridge.refreshExtensionsForAllSessions,
      ).not.toHaveBeenCalled();
      expect(
        h.primary.bridge.refreshExtensionsForAllSessions,
      ).not.toHaveBeenCalled();
    } finally {
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  // 【補足】スキル状態の更新と取得の一連の流れを検証する:
  // 1. PUT で Beta 無効・alpha 有効を送ると 202 → オペレーション成功、結果は送った順に並ぶ
  // 2. secondary だけがスキルのみの再読み込み（skillsOnly）をされ、primary は触られない
  // 3. GET で取得した状態はワークスペース上書きよりも設定（skills.disabled / enabled）が優先される
  //    （alpha は設定で無効化されているので 'hard' 理由で無効）
  // 4. 拡張自体が非アクティブになると全スキルが 'inactive_extension' 理由で無効になる
  it('returns complete owned state and ordered results with selected settings precedence', async () => {
    const h = await makeHarness();
    const extension = mockExtensionManager();
    extension.config.skillStates = { alpha: false, beta: true };
    extension.skills = ['alpha', 'beta'].map((name) => ({
      name,
      description: name,
      body: name,
      level: 'extension',
      filePath: `/extensions/demo/${name}/SKILL.md`,
      extensionName: 'demo',
    }));
    vi.mocked(
      ExtensionManager.prototype.getExtensionActivationFromSnapshot,
    ).mockReturnValue({
      default: 'enabled',
      workspace: 'inherit',
      effective: 'enabled',
      source: 'default',
    });
    const loadSettings = vi
      .spyOn(settingsModule, 'loadSettings')
      .mockReturnValue({
        // `alpha` is disabled under the authored spelling the entry was
        // written with; the `beta` grant has to carry the registry identity
        // (`demo:beta`) because a grant is not a restriction — a bare
        // `enabled: ['beta']` opts nothing in once the skill is prefixed.
        //
        // 日本語
        // `alpha` はエントリが作成されたときの綴り（作成時の名前）で無効化されている。一方 `beta` の許可は
        // レジストリ上の識別子（`demo:beta`）で書く必要がある。許可は制限ではないので、スキルに接頭辞が付いた後は
        // 素の `enabled: ['beta']` では何も有効にならないからである。
        merged: { skills: { disabled: ['alpha'], enabled: ['demo:beta'] } },
        forScope: () => ({ settings: {} }),
      } as unknown as settingsModule.LoadedSettings);
    const snapshot =
      await ExtensionManager.prototype.getExtensionStoreSnapshot();
    snapshot.extensions[extensionId]!.defaultActivation = 'enabled';
    const committed = {
      ...snapshot,
      generation: 8,
      extensions: {
        ...snapshot.extensions,
        [extensionId]: {
          ...snapshot.extensions[extensionId]!,
          skillWorkspaceOverrides: {
            [h.secondary.workspaceCwd]: { alpha: true, beta: false },
          },
        },
      },
    };
    const setStates = vi
      .spyOn(ExtensionManager.prototype, 'setExtensionSkillStates')
      .mockResolvedValue(committed);
    vi.mocked(
      ExtensionManager.prototype.refreshCacheWithSnapshot,
    ).mockResolvedValue(committed);
    const route = `/workspaces/${h.secondary.workspaceId}/extensions/${extensionId}/state`;
    const beta = {
      name: 'beta',
      defaultEnabled: true,
      workspaceEnabled: false,
      effectiveEnabled: true,
    };
    const alpha = {
      name: 'alpha',
      defaultEnabled: false,
      workspaceEnabled: true,
      effectiveEnabled: false,
      disabledReason: 'hard',
    };
    try {
      const response = await auth(
        request(h.app)
          .put(route)
          .send({
            skills: [
              { name: 'Beta', state: 'disabled' },
              { name: 'alpha', state: 'enabled' },
            ],
          }),
      );
      expect(response.status).toBe(202);
      await expect(
        pollOperation(h.app, response.body.operationId),
      ).resolves.toMatchObject({
        operation: 'set_extension_state',
        status: 'succeeded',
        result: {
          status: 'updated',
          resourceStates: { skills: [beta, alpha] },
          refreshed: 1,
          failed: 0,
        },
      });
      expect(setStates).toHaveBeenCalledExactlyOnceWith(
        extensionId,
        h.secondary.workspaceCwd,
        [
          { name: 'Beta', state: 'disabled' },
          { name: 'alpha', state: 'enabled' },
        ],
        expect.any(Function),
        expect.any(Function),
      );
      expect(
        h.secondary.bridge.refreshExtensionsForAllSessions,
      ).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ status: 'updated' }),
        { skillsOnly: true },
      );
      expect(
        h.primary.bridge.refreshExtensionsForAllSessions,
      ).not.toHaveBeenCalled();
      expect(
        h.secondary.workspaceService.invalidateWorkspaceSkillsStatus,
      ).toHaveBeenCalledTimes(2);
      const state = await auth(request(h.app).get(route));
      expect(state.body).toEqual({
        v: 1,
        workspaceId: h.secondary.workspaceId,
        workspaceCwd: h.secondary.workspaceCwd,
        extensionId,
        name: 'demo',
        skills: [alpha, beta],
      });
      expect(loadSettings).toHaveBeenCalledWith(h.secondary.workspaceCwd, {
        consumeCorruptionEnvVars: false,
        skipLoadEnvironment: true,
        skipWorkspaceSettings: false,
        workspaceTrusted: true,
      });
      extension.isActive = false;
      const inactive = await auth(request(h.app).get(route));
      expect(inactive.body.skills).toEqual([
        { ...alpha, disabledReason: 'inactive_extension' },
        {
          ...beta,
          effectiveEnabled: false,
          disabledReason: 'inactive_extension',
        },
      ]);
    } finally {
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  // 【補足】旧来の素の名前（'pdf'）による無効化も、接頭辞付きスキル（demo:pdf）を止める原因として報告されることを検証。
  it('reports a legacy bare disable entry as blocking the prefixed skill', async () => {
    // skills.disabled: ['pdf']; the extension authors `pdf`, which registers as
    // `demo:pdf`. The picker must show it disabled rather than offer a toggle
    // that appears to do nothing.
    //
    // 日本語
    // skills.disabled: ['pdf']。拡張は `pdf` を作成し、それは `demo:pdf` として登録される。
    // ピッカー（選択 UI）は、押しても何も起きないように見えるトグルを出すのではなく、無効として表示しなければならない。
    const body = await prefixedSkillStateBody({ disabled: ['pdf'] });
    expect(body.skills).toEqual([
      expect.objectContaining({
        name: 'pdf',
        effectiveEnabled: false,
        disabledReason: 'hard',
      }),
    ]);
  });

  // 【補足】接頭辞付きの名前（'demo:pdf'）による無効化も、同じく 'hard' 理由として報告されることを検証。
  it('reports the prefixed disable entry as blocking the prefixed skill', async () => {
    // The spelling the picker itself writes. A surface that only knows the
    // authored name blames nothing and shows an enabled row for a skill the
    // config has already blocked.
    //
    // 日本語
    // ピッカー自身が書き込む綴り。作成時の名前しか知らない画面だと何も原因として示せず、
    // 設定で既にブロックされているスキルを有効な行として表示してしまう。
    const body = await prefixedSkillStateBody({ disabled: ['demo:pdf'] });
    expect(body.skills).toEqual([
      expect.objectContaining({
        name: 'pdf',
        effectiveEnabled: false,
        disabledReason: 'hard',
      }),
    ]);
  });

  // 【補足】旧来の素の名前（'pdf'）での許可は、既定無効のスキルを有効にしないことを検証する。
  it('does not let a legacy bare enable opt the prefixed skill in', async () => {
    // skills.enabled: ['pdf'] with the skill declared default-disabled. The
    // grant is keyed by the registry identity, so it opens nothing.
    //
    // 日本語
    // skills.enabled: ['pdf'] で、スキルは既定で無効と宣言されている。許可はレジストリ上の識別子で照合されるので、
    // これでは何も有効にならない。
    const body = await prefixedSkillStateBody({
      enabled: ['pdf'],
      defaultEnabled: false,
    });
    // `default`, not `hard`: nothing blocks the skill by name — no grant opened
    // it. Attributing the denial to the wrong entry would point the user at a
    // settings line that does not gate the skill.
    //
    // 日本語
    // `hard` ではなく `default`: 名前でスキルをブロックしているものは無く、単にどの許可も有効にしていないだけ。
    // 無効の原因を誤ったエントリに帰すと、実際にはスキルを制御していない設定行をユーザーに示してしまう。
    expect(body.skills[0]).toMatchObject({
      effectiveEnabled: false,
      disabledReason: 'default',
    });
  });

  // 【補足】他の拡張に属するスキルを指定した場合などの書き込み失敗は、オペレーションが failed になり、
  // どちらのワークスペースも再読み込みしないことを検証する。続けて、ワークスペースが差し替え中
  // （beginReplacement）のときは GET / PUT とも 503、未知のワークスペース ID は 400 になることも確認する。
  it('records state ownership failures without refreshing either workspace', async () => {
    const h = await makeHarness();
    mockExtensionManager();
    const setStates = vi
      .spyOn(ExtensionManager.prototype, 'setExtensionSkillStates')
      .mockRejectedValue(
        new Error('Skill "foreign" does not belong to extension "demo"'),
      );
    try {
      const response = await auth(
        request(h.app)
          .put(
            `/workspaces/${h.secondary.workspaceId}/extensions/${extensionId}/state`,
          )
          .send({ skills: [{ name: 'foreign', state: 'enabled' }] }),
      );
      expect(response.status).toBe(202);
      await expect(
        pollOperation(h.app, response.body.operationId),
      ).resolves.toMatchObject({
        status: 'failed',
        error: expect.stringContaining('does not belong'),
      });
      expect(
        h.secondary.bridge.refreshExtensionsForAllSessions,
      ).not.toHaveBeenCalled();
      expect(
        h.primary.bridge.refreshExtensionsForAllSessions,
      ).not.toHaveBeenCalled();
      setStates.mockClear();
      h.registry.beginReplacement(
        h.registry.getEntryByWorkspaceId(h.secondary.workspaceId)!,
        'next',
      );
      const unavailableRoute = `/workspaces/${h.secondary.workspaceId}/extensions/${extensionId}/state`;
      expect((await auth(request(h.app).get(unavailableRoute))).status).toBe(
        503,
      );
      expect(
        (
          await auth(
            request(h.app)
              .put(unavailableRoute)
              .send({ skills: [{ name: 'alpha', state: 'enabled' }] }),
          )
        ).status,
      ).toBe(503);
      expect(
        (
          await auth(
            request(h.app).get(
              `/workspaces/unknown/extensions/${extensionId}/state`,
            ),
          )
        ).status,
      ).toBe(400);
      expect(setStates).not.toHaveBeenCalled();
    } finally {
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  // 【補足】グローバルの既定有効化を一括変更（PUT /extensions/activation）すると、大文字小文字違いの重複（DEMO）を
  // 除いて 1 回の書き込みで反映され、未インストールの名前（future-demo）も宣言として受け付けることを検証。
  // 既定値の変更は各ランタイムを直接再読み込みしない（反映は世代照合に任せる）。
  it('changes global defaults in one batch without refreshing runtimes', async () => {
    const h = await makeHarness();
    const first = mockExtensionManager();
    const second = {
      ...first,
      id: secondExtensionId,
      name: 'second-demo',
      config: { ...first.config, name: 'second-demo' },
    } as Extension;
    vi.mocked(ExtensionManager.prototype.getLoadedExtensions).mockReturnValue([
      first,
      second,
    ]);
    try {
      const started = await auth(
        request(h.app)
          .put('/extensions/activation')
          .send({
            extensionNames: ['demo', 'future-demo', 'second-demo', 'DEMO'],
            state: 'disabled',
          }),
      );

      expect(started.status).toBe(202);
      await expect(
        pollOperation(h.app, started.body.operationId),
      ).resolves.toMatchObject({
        operation: 'set_default_activation_batch',
        status: 'succeeded',
        result: {
          status: 'updated',
          results: [
            {
              name: 'demo',
              defaultActivation: 'disabled',
            },
            {
              name: 'future-demo',
              defaultActivation: 'disabled',
            },
            {
              name: 'second-demo',
              defaultActivation: 'disabled',
            },
          ],
        },
      });
      expect(
        ExtensionManager.prototype.setExtensionDefaultActivations,
      ).toHaveBeenCalledWith(
        ['demo', 'future-demo', 'second-demo'],
        'disabled',
        expect.any(Function),
      );
      expect(
        h.primary.bridge.refreshExtensionsForAllSessions,
      ).not.toHaveBeenCalled();
      expect(
        h.secondary.bridge.refreshExtensionsForAllSessions,
      ).not.toHaveBeenCalled();
    } finally {
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  // 【補足】未インストールの拡張だけを指定したグローバル一括変更も成功し（事前の宣言として保存）、再読み込みは起きない。
  it('declares an all-uninstalled global batch without refreshing runtimes', async () => {
    const h = await makeHarness();
    mockExtensionManager();
    try {
      const started = await auth(
        request(h.app)
          .put('/extensions/activation')
          .send({
            extensionNames: ['future-demo'],
            state: 'enabled',
          }),
      );

      expect(started.status).toBe(202);
      const completed = await pollOperation(h.app, started.body.operationId);
      expect(completed).toMatchObject({
        operation: 'set_default_activation_batch',
        status: 'succeeded',
        result: {
          status: 'updated',
          results: [
            {
              name: 'future-demo',
              defaultActivation: 'enabled',
            },
          ],
        },
      });
      expect(
        ExtensionManager.prototype.setExtensionDefaultActivations,
      ).toHaveBeenCalledWith(['future-demo'], 'enabled', expect.any(Function));
      expect(
        h.primary.bridge.refreshExtensionsForAllSessions,
      ).not.toHaveBeenCalled();
      expect(
        h.secondary.bridge.refreshExtensionsForAllSessions,
      ).not.toHaveBeenCalled();
    } finally {
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  // 【補足】不正な拡張 ID を拒否した後に処理を続けてしまい、二重に応答を書こうとして
  // 'Cannot set headers after they are sent' エラーが出る、という退行がないことを検証する（グローバル・ワークスペース両方）。
  it('stops request parsing after rejecting an invalid extension id', async () => {
    const h = await makeHarness();
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      const globalResponse = await auth(
        request(h.app)
          .put('/extensions/not-an-extension-id/activation')
          .send({ state: 'invalid' }),
      );
      const workspaceResponse = await auth(
        request(h.app)
          .put(
            `/workspaces/${encodeURIComponent(h.secondary.workspaceId)}/extensions/not-an-extension-id/activation`,
          )
          .send({ state: 'invalid' }),
      );

      expect(globalResponse.body).toMatchObject({
        code: 'invalid_extension_id',
      });
      expect(workspaceResponse.body).toMatchObject({
        code: 'invalid_extension_id',
      });
      expect(stderr).not.toHaveBeenCalledWith(
        expect.stringContaining('Cannot set headers after they are sent'),
      );
    } finally {
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  // 【補足】有効化の一括変更（グローバル / ワークスペース）の入力検証を網羅する:
  // 配列でない・欠落・空・文字列以外を含む・101 件超え → invalid_extension_names、不正な名前 → invalid_extension_name、
  // 不正な状態やグローバルでの 'inherit'（グローバル既定には継承元が無い）→ invalid_extension_activation。
  // いずれもオペレーションを作らず、書き込みも二重応答も起きないことを確認する。
  it('rejects malformed v2 batches before queueing an operation', async () => {
    const h = await makeHarness();
    mockExtensionManager();
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      const nonArrayGlobal = await auth(
        request(h.app)
          .put('/extensions/activation')
          .send({ extensionNames: 'demo', state: 'enabled' }),
      );
      const missingGlobal = await auth(
        request(h.app).put('/extensions/activation').send({ state: 'enabled' }),
      );
      const emptyGlobal = await auth(
        request(h.app)
          .put('/extensions/activation')
          .send({ extensionNames: [], state: 'enabled' }),
      );
      const nonStringGlobal = await auth(
        request(h.app)
          .put('/extensions/activation')
          .send({
            extensionNames: ['demo', 42],
            state: 'enabled',
          }),
      );
      const oversizedGlobal = await auth(
        request(h.app)
          .put('/extensions/activation')
          .send({
            extensionNames: Array.from(
              { length: 101 },
              (_, index) => `demo-${index}`,
            ),
            state: 'enabled',
          }),
      );
      const invalidNameGlobal = await auth(
        request(h.app)
          .put('/extensions/activation')
          .send({
            extensionNames: ['not/a/name'],
            state: 'enabled',
          }),
      );
      const nonArrayWorkspace = await auth(
        request(h.app)
          .put(
            `/workspaces/${encodeURIComponent(h.secondary.workspaceId)}/extensions/activation`,
          )
          .send({ extensionNames: 'demo' }),
      );
      const emptyWorkspace = await auth(
        request(h.app)
          .put(
            `/workspaces/${encodeURIComponent(h.secondary.workspaceId)}/extensions/activation`,
          )
          .send({ extensionNames: [] }),
      );
      const invalidWorkspace = await auth(
        request(h.app)
          .put(
            `/workspaces/${encodeURIComponent(h.secondary.workspaceId)}/extensions/activation`,
          )
          .send({
            extensionNames: ['demo'],
            state: 'invalid',
          }),
      );
      const inheritedGlobal = await auth(
        request(h.app)
          .put('/extensions/activation')
          .send({
            extensionNames: ['demo'],
            state: 'inherit',
          }),
      );

      expect(nonArrayGlobal.status).toBe(400);
      expect(missingGlobal.status).toBe(400);
      expect(emptyGlobal.status).toBe(400);
      expect(nonStringGlobal.status).toBe(400);
      expect(oversizedGlobal.status).toBe(400);
      expect(invalidNameGlobal.status).toBe(400);
      expect(nonArrayWorkspace.status).toBe(400);
      expect(emptyWorkspace.status).toBe(400);
      expect(invalidWorkspace.status).toBe(400);
      expect(inheritedGlobal.status).toBe(400);
      expect(oversizedGlobal.body).toMatchObject({
        code: 'invalid_extension_names',
      });
      expect(invalidNameGlobal.body).toMatchObject({
        code: 'invalid_extension_name',
      });
      expect(invalidWorkspace.body).toMatchObject({
        code: 'invalid_extension_activation',
      });
      expect(inheritedGlobal.body).toMatchObject({
        code: 'invalid_extension_activation',
      });
      for (const response of [
        nonArrayGlobal,
        missingGlobal,
        emptyGlobal,
        nonStringGlobal,
        nonArrayWorkspace,
        emptyWorkspace,
      ]) {
        expect(response.body).toMatchObject({
          code: 'invalid_extension_names',
        });
      }
      expect(
        ExtensionManager.prototype.setExtensionDefaultActivations,
      ).not.toHaveBeenCalled();
      expect(
        ExtensionManager.prototype.setExtensionWorkspaceActivations,
      ).not.toHaveBeenCalled();
      expect(stderr).not.toHaveBeenCalledWith(
        expect.stringContaining('Cannot set headers after they are sent'),
      );
    } finally {
      stderr.mockRestore();
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  // 【補足】上限ちょうど 100 件の一括変更が 1 回の書き込み（コミット）で適用され、結果が入力順に 100 件並ぶことを検証。
  it('applies a batch at the 100-extension limit in one commit', async () => {
    const h = await makeHarness();
    const template = mockExtensionManager();
    const extensionIds = Array.from({ length: 100 }, (_, index) =>
      index.toString(16).padStart(64, '0'),
    );
    const extensions = extensionIds.map(
      (id, index) =>
        ({
          ...template,
          id,
          name: `demo-${index}`,
          config: { ...template.config, name: `demo-${index}` },
        }) as Extension,
    );
    const names = extensions.map(({ name }) => name);
    vi.mocked(ExtensionManager.prototype.getLoadedExtensions).mockReturnValue(
      extensions,
    );
    try {
      const started = await auth(
        request(h.app)
          .put('/extensions/activation')
          .send({ extensionNames: names, state: 'enabled' }),
      );

      expect(started.status).toBe(202);
      const completed = await pollOperation(h.app, started.body.operationId);
      expect(completed).toMatchObject({
        operation: 'set_default_activation_batch',
        status: 'succeeded',
        result: {
          status: 'updated',
        },
      });
      expect(completed.result.results).toHaveLength(100);
      expect(
        completed.result.results.map((result: { name: string }) => result.name),
      ).toEqual(names);
      expect(
        completed.result.results.every(
          (result: { defaultActivation: string }) =>
            result.defaultActivation === 'enabled',
        ),
      ).toBe(true);
      expect(
        ExtensionManager.prototype.setExtensionDefaultActivations,
      ).toHaveBeenCalledOnce();
      expect(
        ExtensionManager.prototype.setExtensionDefaultActivations,
      ).toHaveBeenCalledWith(names, 'enabled', expect.any(Function));
      expect(
        h.primary.bridge.refreshExtensionsForAllSessions,
      ).not.toHaveBeenCalled();
      expect(
        h.secondary.bridge.refreshExtensionsForAllSessions,
      ).not.toHaveBeenCalled();
    } finally {
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  // 【補足】未信頼のワークスペースでも読み取り（ワークスペース単位の一覧・スキル状態）は 200 で返ることを検証する。
  // 有効状態はスナップショットから「識別子（id と name）」で計算し、重い読み込みは使わない。
  // スキル状態の取得ではワークスペース設定を読まない（skipWorkspaceSettings: true）ことも確認する。
  it('returns the selected workspace projection, including when untrusted', async () => {
    const h = await makeHarness({ secondaryTrusted: false });
    mockExtensionManager();
    const loadSettings = vi.spyOn(settingsModule, 'loadSettings');
    try {
      const response = await auth(
        request(h.app).get(
          `/workspaces/${encodeURIComponent(h.secondary.workspaceId)}/extensions`,
        ),
      );
      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({
        v: 1,
        workspaceId: h.secondary.workspaceId,
        workspaceCwd: h.secondary.workspaceCwd,
        desiredGeneration: 7,
        extensions: [
          {
            extensionId,
            defaultActivation: 'disabled',
            workspaceActivation: null,
            effectiveActivation: 'disabled',
            activationSource: 'default',
          },
        ],
      });
      expect(
        ExtensionManager.prototype
          .getExtensionActivationForIdentityFromSnapshot,
      ).toHaveBeenCalledWith(
        { id: extensionId, name: 'demo' },
        expect.objectContaining({ generation: 7 }),
        h.secondary.workspaceCwd,
      );
      expect(
        ExtensionManager.prototype.getExtensionActivation,
      ).not.toHaveBeenCalled();
      expect(
        ExtensionManager.prototype.refreshCatalogSnapshot,
      ).toHaveBeenCalledOnce();
      expect(
        ExtensionManager.prototype.refreshCacheWithSnapshot,
      ).not.toHaveBeenCalled();
      expect(
        ExtensionManager.prototype.getLoadedExtensions,
      ).not.toHaveBeenCalled();
      expect(
        ExtensionManager.prototype.getExtensionStoreSnapshot,
      ).not.toHaveBeenCalled();
      const state = await auth(
        request(h.app).get(
          `/workspaces/${h.secondary.workspaceId}/extensions/${extensionId}/state`,
        ),
      );
      expect(state.status).toBe(200);
      expect(state.body).toMatchObject({
        workspaceId: h.secondary.workspaceId,
        skills: [],
      });
      expect(loadSettings).toHaveBeenCalledWith(
        h.secondary.workspaceCwd,
        expect.objectContaining({
          skipWorkspaceSettings: true,
          workspaceTrusted: false,
        }),
      );
    } finally {
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  // 【補足】ワークスペース単位の有効化変更（PUT .../extensions/:id/activation）は対象ワークスペースだけに書き込み、
  // 202 + Location ヘッダー（オペレーション照会 URL）を返し、どのランタイムも即座には再読み込みしないことを検証。
  // 結果に refreshed / failed が含まれないのは、反映を明示 refresh または世代照合に分離しているため。
  it('changes only the target workspace activation without refreshing its runtime', async () => {
    const h = await makeHarness();
    mockExtensionManager();
    try {
      const started = await auth(
        request(h.app)
          .put(
            `/workspaces/${encodeURIComponent(h.secondary.workspaceId)}/extensions/${extensionId}/activation`,
          )
          .send({ state: 'enabled' }),
      );
      expect(started.status).toBe(202);
      expect(started.headers['location']).toBe(
        `/extensions/operations/${started.body.operationId}`,
      );
      const operation = await pollOperation(h.app, started.body.operationId);
      expect(operation).toMatchObject({
        status: 'succeeded',
        result: {
          status: 'enabled',
          name: 'demo',
        },
      });
      expect(operation.result).not.toHaveProperty('refreshed');
      expect(operation.result).not.toHaveProperty('failed');
      expect(
        ExtensionManager.prototype.setExtensionWorkspaceActivation,
      ).toHaveBeenCalledWith(
        extensionId,
        h.secondary.workspaceCwd,
        'enabled',
        expect.any(Function),
      );
      expect(
        h.secondary.bridge.refreshExtensionsForAllSessions,
      ).not.toHaveBeenCalled();
      expect(
        h.primary.bridge.refreshExtensionsForAllSessions,
      ).not.toHaveBeenCalled();
    } finally {
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  // 【補足】ワークスペース上書きの一括解除（state: 'inherit'）が 1 回の書き込みで行われ、結果の実効状態は
  // 書き込み後のスナップショット（committedSnapshot）から名前ごとに計算されることを検証する。
  it('clears selected workspace overrides in one targeted batch', async () => {
    const h = await makeHarness();
    const first = mockExtensionManager();
    const second = {
      ...first,
      id: secondExtensionId,
      name: 'second-demo',
      config: { ...first.config, name: 'second-demo' },
    } as Extension;
    vi.mocked(ExtensionManager.prototype.getLoadedExtensions).mockReturnValue([
      first,
      second,
    ]);
    const committedSnapshot: ExtensionStoreSnapshot = {
      version: 2,
      generation: 8,
      legacyProjectionHash: 'hash',
      extensions: {
        [extensionId]: {
          name: 'demo',
          defaultActivation: 'disabled',
          workspaceOverrides: {},
        },
        [secondExtensionId]: {
          name: 'second-demo',
          defaultActivation: 'enabled',
          workspaceOverrides: {},
        },
      },
    };
    vi.mocked(
      ExtensionManager.prototype.setExtensionWorkspaceActivations,
    ).mockResolvedValueOnce(committedSnapshot);
    vi.mocked(
      ExtensionManager.prototype.getExtensionActivationForNameFromSnapshot,
    ).mockImplementation((name) => ({
      default: name === 'demo' ? 'disabled' : 'enabled',
      workspace: 'inherit',
      effective: name === 'demo' ? 'disabled' : 'enabled',
      source: 'default',
    }));
    try {
      const started = await auth(
        request(h.app)
          .put(
            `/workspaces/${encodeURIComponent(h.secondary.workspaceId)}/extensions/activation`,
          )
          .send({
            extensionNames: ['demo', 'second-demo'],
            state: 'inherit',
          }),
      );

      expect(started.status).toBe(202);
      await expect(
        pollOperation(h.app, started.body.operationId),
      ).resolves.toMatchObject({
        operation: 'set_workspace_activation_batch',
        status: 'succeeded',
        result: {
          status: 'updated',
          results: [
            {
              name: 'demo',
              workspaceActivation: null,
              effectiveActivation: 'disabled',
            },
            {
              name: 'second-demo',
              workspaceActivation: null,
              effectiveActivation: 'enabled',
            },
          ],
        },
      });
      expect(
        ExtensionManager.prototype.setExtensionWorkspaceActivations,
      ).toHaveBeenCalledWith(
        ['demo', 'second-demo'],
        h.secondary.workspaceCwd,
        'inherit',
        expect.any(Function),
      );
      expect(
        ExtensionManager.prototype.getExtensionActivationForNameFromSnapshot,
      ).toHaveBeenNthCalledWith(
        1,
        'demo',
        committedSnapshot,
        h.secondary.workspaceCwd,
      );
      expect(
        ExtensionManager.prototype.getExtensionActivationForNameFromSnapshot,
      ).toHaveBeenNthCalledWith(
        2,
        'second-demo',
        committedSnapshot,
        h.secondary.workspaceCwd,
      );
      expect(
        h.secondary.bridge.refreshExtensionsForAllSessions,
      ).not.toHaveBeenCalled();
      expect(
        h.primary.bridge.refreshExtensionsForAllSessions,
      ).not.toHaveBeenCalled();
    } finally {
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  // 【補足】ワークスペース上書きの一括設定（state: 'enabled'）。未インストールの拡張（future-demo）も
  // 宣言のみ（declarationOnly）として上書きを保存でき、結果に含まれることを検証する。
  it('sets selected workspace overrides in one targeted batch', async () => {
    const h = await makeHarness();
    mockExtensionManager();
    const missingExtensionId = 'c'.repeat(64);
    const committedSnapshot: ExtensionStoreSnapshot = {
      version: 2,
      generation: 8,
      legacyProjectionHash: 'hash',
      extensions: {
        [extensionId]: {
          name: 'demo',
          defaultActivation: 'disabled',
          workspaceOverrides: {
            [h.secondary.workspaceCwd]: 'enabled',
          },
        },
        [missingExtensionId]: {
          name: 'future-demo',
          declarationOnly: true,
          defaultActivation: 'enabled',
          workspaceOverrides: {
            [h.secondary.workspaceCwd]: 'enabled',
          },
        },
      },
    };
    vi.mocked(
      ExtensionManager.prototype.setExtensionWorkspaceActivations,
    ).mockResolvedValueOnce(committedSnapshot);
    vi.mocked(
      ExtensionManager.prototype.getExtensionActivationForNameFromSnapshot,
    ).mockReturnValue({
      default: 'disabled',
      workspace: 'enabled',
      effective: 'enabled',
      source: 'workspace_override',
    });
    try {
      const started = await auth(
        request(h.app)
          .put(
            `/workspaces/${encodeURIComponent(h.secondary.workspaceId)}/extensions/activation`,
          )
          .send({
            extensionNames: ['demo', 'future-demo'],
            state: 'enabled',
          }),
      );

      expect(started.status).toBe(202);
      const completed = await pollOperation(h.app, started.body.operationId);
      expect(completed).toMatchObject({
        operation: 'set_workspace_activation_batch',
        status: 'succeeded',
        result: {
          status: 'updated',
          results: [
            {
              name: 'demo',
              workspaceActivation: 'enabled',
              effectiveActivation: 'enabled',
            },
            {
              name: 'future-demo',
              workspaceActivation: 'enabled',
              effectiveActivation: 'enabled',
            },
          ],
        },
      });
      expect(
        ExtensionManager.prototype.setExtensionWorkspaceActivations,
      ).toHaveBeenCalledWith(
        ['demo', 'future-demo'],
        h.secondary.workspaceCwd,
        'enabled',
        expect.any(Function),
      );
      expect(
        ExtensionManager.prototype.getExtensionActivationForNameFromSnapshot,
      ).toHaveBeenCalledWith(
        'demo',
        committedSnapshot,
        h.secondary.workspaceCwd,
      );
      expect(
        ExtensionManager.prototype.getExtensionActivationForNameFromSnapshot,
      ).toHaveBeenCalledTimes(2);
      expect(
        h.secondary.bridge.refreshExtensionsForAllSessions,
      ).not.toHaveBeenCalled();
      expect(
        h.primary.bridge.refreshExtensionsForAllSessions,
      ).not.toHaveBeenCalled();
    } finally {
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  // 【補足】未インストールの拡張だけを対象にしたワークスペース一括変更も成功し、再読み込みは起きない。
  it('declares an all-uninstalled workspace batch without refreshing', async () => {
    const h = await makeHarness();
    mockExtensionManager();
    try {
      const started = await auth(
        request(h.app)
          .put(
            `/workspaces/${encodeURIComponent(h.secondary.workspaceId)}/extensions/activation`,
          )
          .send({
            extensionNames: ['future-demo'],
            state: 'disabled',
          }),
      );

      expect(started.status).toBe(202);
      const completed = await pollOperation(h.app, started.body.operationId);
      expect(completed).toMatchObject({
        operation: 'set_workspace_activation_batch',
        status: 'succeeded',
        result: {
          status: 'updated',
          results: [
            {
              name: 'future-demo',
              workspaceActivation: 'disabled',
              effectiveActivation: 'disabled',
            },
          ],
        },
      });
      expect(
        ExtensionManager.prototype.setExtensionWorkspaceActivations,
      ).toHaveBeenCalledWith(
        ['future-demo'],
        h.secondary.workspaceCwd,
        'disabled',
        expect.any(Function),
      );
      expect(
        h.secondary.bridge.refreshExtensionsForAllSessions,
      ).not.toHaveBeenCalled();
      expect(
        h.primary.bridge.refreshExtensionsForAllSessions,
      ).not.toHaveBeenCalled();
    } finally {
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  // 【補足】ワークスペース上書きの解除（DELETE .../activation）後の結果は、非同期の getExtensionActivation()
  // ではなくコミット済みスナップショットから計算した実効状態（ここでは既定の disabled）であることを検証する。
  it('returns the effective activation after clearing a workspace override', async () => {
    const h = await makeHarness();
    mockExtensionManager();
    vi.mocked(
      ExtensionManager.prototype.getExtensionActivation,
    ).mockResolvedValue({
      default: 'enabled',
      workspace: 'inherit',
      effective: 'enabled',
      source: 'default',
    });
    try {
      const started = await auth(
        request(h.app).delete(
          `/workspaces/${encodeURIComponent(h.secondary.workspaceId)}/extensions/${extensionId}/activation`,
        ),
      );

      expect(started.status).toBe(202);
      await expect(
        pollOperation(h.app, started.body.operationId),
      ).resolves.toMatchObject({
        status: 'succeeded',
        result: { status: 'disabled', name: 'demo' },
      });
      expect(
        ExtensionManager.prototype.getExtensionActivation,
      ).not.toHaveBeenCalled();
    } finally {
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  // 【補足】ランタイムの再読み込みが永遠に終わらない状況でも、有効化のオペレーションはコミット後に成功として完了する
  // （再読み込みの完了を待たない）ことを検証する。そもそも有効化は再読み込みを直接呼ばない。
  it('does not wait for a pending runtime refresh after activation commits', async () => {
    const h = await makeHarness();
    mockExtensionManager();
    vi.mocked(
      h.secondary.bridge.refreshExtensionsForAllSessions,
    ).mockImplementation(async () => await new Promise(() => {}));
    try {
      const started = await auth(
        request(h.app).delete(
          `/workspaces/${encodeURIComponent(h.secondary.workspaceId)}/extensions/${extensionId}/activation`,
        ),
      );

      expect(started.status).toBe(202);
      await expect(
        pollOperation(h.app, started.body.operationId),
      ).resolves.toMatchObject({
        status: 'succeeded',
        result: { status: 'disabled', name: 'demo' },
      });
      expect(
        h.secondary.bridge.refreshExtensionsForAllSessions,
      ).not.toHaveBeenCalled();
    } finally {
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  // 【補足】ランタイムの再読み込みが失敗しても、有効化オペレーションに警告（warnings）として混入しないことを検証。
  it('does not turn a runtime refresh failure into an activation warning', async () => {
    const h = await makeHarness();
    mockExtensionManager();
    vi.mocked(
      h.secondary.bridge.refreshExtensionsForAllSessions,
    ).mockRejectedValue(new Error('runtime refresh failed'));
    try {
      const started = await auth(
        request(h.app).delete(
          `/workspaces/${encodeURIComponent(h.secondary.workspaceId)}/extensions/${extensionId}/activation`,
        ),
      );

      await expect(
        pollOperation(h.app, started.body.operationId),
      ).resolves.toMatchObject({
        status: 'succeeded',
        result: { status: 'disabled', name: 'demo' },
      });
      const operation = await auth(
        request(h.app).get(
          `/extensions/operations/${started.body.operationId}`,
        ),
      );
      expect(operation.body.warnings).toBeUndefined();
      expect(
        h.secondary.bridge.refreshExtensionsForAllSessions,
      ).not.toHaveBeenCalled();
    } finally {
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  // 【補足】偽タイマー（vi.useFakeTimers）で 30 秒周期の世代照合を進めるテスト。
  // secondary の再読み込みが止まっている間は、次の周期が来ても同じワークスペースへの再読み込みを重ねて
  // 起動しない（直列化）ことを検証する。解放後、世代が安定していれば追加の再読み込みは起きない。
  it('keeps generation polling serialized while a runtime refresh is in flight', async () => {
    vi.useFakeTimers();
    const h = await makeHarness();
    mockExtensionManager();
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    let releaseRefresh = () => {};
    const refreshGate = new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    });
    vi.mocked(h.secondary.bridge.refreshExtensionsForAllSessions)
      .mockImplementationOnce(async () => {
        await refreshGate;
        return { refreshed: 1, failed: 0 };
      })
      .mockResolvedValue({ refreshed: 1, failed: 0 });
    try {
      await vi.advanceTimersByTimeAsync(30_000);
      expect(
        h.secondary.bridge.refreshExtensionsForAllSessions,
      ).toHaveBeenCalledOnce();

      await vi.advanceTimersByTimeAsync(90_000);

      expect(
        h.secondary.bridge.refreshExtensionsForAllSessions,
      ).toHaveBeenCalledOnce();
      expect(
        h.primary.bridge.refreshExtensionsForAllSessions,
      ).toHaveBeenCalledOnce();

      releaseRefresh();
      await vi.advanceTimersByTimeAsync(30_000);

      expect(
        h.secondary.bridge.refreshExtensionsForAllSessions,
      ).toHaveBeenCalledOnce();
    } finally {
      releaseRefresh();
      vi.useRealTimers();
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  // 【補足】世代照合での再読み込みが失敗した場合、次の周期（30 秒後）に再試行されることを検証する。
  it('retries generation reconciliation after a runtime refresh fails', async () => {
    vi.useFakeTimers();
    const h = await makeHarness();
    mockExtensionManager();
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    vi.mocked(h.secondary.bridge.refreshExtensionsForAllSessions)
      .mockRejectedValueOnce(new Error('refresh failed'))
      .mockResolvedValue({ refreshed: 1, failed: 0 });
    try {
      await vi.advanceTimersByTimeAsync(30_000);
      expect(
        h.secondary.bridge.refreshExtensionsForAllSessions,
      ).toHaveBeenCalledOnce();

      await vi.advanceTimersByTimeAsync(30_000);

      expect(
        h.secondary.bridge.refreshExtensionsForAllSessions,
      ).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  // 【補足】世代 8（有効化の変更）の全体再読み込みが失敗した後に、世代 9（スキル状態の変更）のスキルのみ再読み込みが
  // 成功しても、appliedGeneration が 9 に進まない（7 のまま）ことを検証する。スキルのみの再読み込みは
  // 全体の変更を含まないため、成功扱いにすると世代 8 の反映漏れを隠してしまう。
  // 次の照合周期で引数なしの全体再読み込みが行われ、ようやく applied が 9 に追い付く。
  it('does not let successful skill state refresh conceal a failed full generation', async () => {
    vi.useFakeTimers();
    const h = await makeHarness();
    const extension = mockExtensionManager();
    extension.skills = [
      {
        name: 'alpha',
        description: 'alpha',
        body: 'alpha',
        level: 'extension',
        filePath: '/extensions/demo/alpha/SKILL.md',
      },
    ];
    const snapshot =
      await ExtensionManager.prototype.getExtensionStoreSnapshot();
    vi.spyOn(settingsModule, 'loadSettings').mockReturnValue({
      merged: {},
      forScope: () => ({ settings: {} }),
    } as unknown as settingsModule.LoadedSettings);
    vi.mocked(
      ExtensionManager.prototype.setExtensionWorkspaceActivation,
    ).mockImplementation(async (_id, _workspace, _activation, committed) => {
      snapshot.generation = 8;
      committed?.(8);
      return snapshot;
    });
    vi.spyOn(
      ExtensionManager.prototype,
      'setExtensionSkillStates',
    ).mockImplementation(async (_id, _workspace, _updates, committed) => {
      snapshot.generation = 9;
      committed?.(9);
      return snapshot;
    });
    const base = `/workspaces/${h.secondary.workspaceId}/extensions`;
    try {
      await vi.advanceTimersByTimeAsync(30_000);
      vi.mocked(
        h.secondary.bridge.refreshExtensionsForAllSessions,
      ).mockResolvedValueOnce({ refreshed: 0, failed: 1 });
      const activation = await auth(
        request(h.app)
          .put(`${base}/${extensionId}/activation`)
          .send({ state: 'enabled' }),
      );
      await expect(
        pollOperation(h.app, activation.body.operationId),
      ).resolves.toMatchObject({ status: 'succeeded' });
      await vi.advanceTimersByTimeAsync(30_000);
      const state = await auth(
        request(h.app)
          .put(`${base}/${extensionId}/state`)
          .send({ skills: [{ name: 'alpha', state: 'disabled' }] }),
      );
      await expect(
        pollOperation(h.app, state.body.operationId),
      ).resolves.toMatchObject({ status: 'succeeded' });
      expect(
        h.secondary.bridge.refreshExtensionsForAllSessions,
      ).toHaveBeenLastCalledWith(
        expect.objectContaining({ status: 'updated' }),
        { skillsOnly: true },
      );
      const pending = await auth(request(h.app).get(base));
      expect(pending.body).toMatchObject({
        desiredGeneration: 9,
        appliedGeneration: 7,
      });
      expect(
        h.primary.bridge.refreshExtensionsForAllSessions,
      ).toHaveBeenCalledTimes(2);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(
        h.secondary.bridge.refreshExtensionsForAllSessions,
      ).toHaveBeenCalledTimes(4);
      expect(
        h.secondary.bridge.refreshExtensionsForAllSessions,
      ).toHaveBeenLastCalledWith();
      const refreshed = await auth(request(h.app).get(base));
      expect(refreshed.body).toMatchObject({
        desiredGeneration: 9,
        appliedGeneration: 9,
      });
    } finally {
      vi.useRealTimers();
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  // 【補足】ストアの世代が巻き戻った（7 → 6）場合も「変化」とみなしてランタイムを再照合し、
  // desired / applied がともに 6 になることを検証する（単純な大小比較で無視しない）。
  it('reconciles runtimes when the authoritative generation rolls back', async () => {
    vi.useFakeTimers();
    const h = await makeHarness();
    mockExtensionManager();
    const rolledBackSnapshot: ExtensionStoreSnapshot = {
      version: 2,
      generation: 6,
      legacyProjectionHash: 'rolled-back-hash',
      extensions: {
        [extensionId]: {
          name: 'demo',
          defaultActivation: 'disabled',
          workspaceOverrides: {},
        },
      },
    };
    try {
      await vi.advanceTimersByTimeAsync(30_000);
      expect(
        h.secondary.bridge.refreshExtensionsForAllSessions,
      ).toHaveBeenCalledOnce();

      vi.mocked(
        ExtensionManager.prototype.getExtensionStoreSnapshot,
      ).mockResolvedValue(rolledBackSnapshot);
      vi.mocked(
        ExtensionManager.prototype.refreshCacheWithSnapshot,
      ).mockResolvedValue(rolledBackSnapshot);
      vi.mocked(
        ExtensionManager.prototype.refreshCatalogSnapshot,
      ).mockResolvedValue({
        snapshot: rolledBackSnapshot,
        extensions: ExtensionManager.prototype.getLoadedExtensions(),
      });
      await vi.advanceTimersByTimeAsync(30_000);

      expect(
        h.secondary.bridge.refreshExtensionsForAllSessions,
      ).toHaveBeenCalledTimes(2);
      const projection = await auth(
        request(h.app).get(
          `/workspaces/${encodeURIComponent(h.secondary.workspaceId)}/extensions`,
        ),
      );
      expect(projection.body).toMatchObject({
        desiredGeneration: 6,
        appliedGeneration: 6,
      });
    } finally {
      vi.useRealTimers();
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  // 【補足】世代が安定した後に追加されたワークスペースランタイムも、次の照合周期で再読み込みされ追い付くことを検証。
  it('reconciles a runtime added after the generation stabilizes', async () => {
    vi.useFakeTimers();
    const h = await makeHarness();
    mockExtensionManager();
    try {
      await vi.advanceTimersByTimeAsync(30_000);

      const lateCwd = path.join(h.scratch, 'late-stable');
      await fsp.mkdir(lateCwd, { recursive: true });
      const late = makeRuntime(canonicalizeWorkspace(lateCwd), {
        primary: false,
        trusted: true,
        workspaceId: 'late-stable-id',
      });
      h.registry.add(late);

      await vi.advanceTimersByTimeAsync(30_000);

      expect(
        late.bridge.refreshExtensionsForAllSessions,
      ).toHaveBeenCalledOnce();
      const projection = await auth(
        request(h.app).get('/workspaces/late-stable-id/extensions'),
      );
      expect(projection.body).toMatchObject({
        desiredGeneration: 7,
        appliedGeneration: 7,
      });
    } finally {
      vi.useRealTimers();
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  // 【補足】再読み込み（POST .../extensions/refresh）に配列そのもの（'[]' や '["selected-session"]'）を
  // ボディとして送ると invalid_request_body の 400 になり、オペレーションを作らないことを検証する
  // （正しくは { sessionIds: [...] } のオブジェクト）。単数形（旧）とワークスペース修飾ルートの両方を確認。
  it.each([false, true])(
    'rejects bare array refresh bodies before submission (qualified=%s)',
    async (qualified) => {
      const h = await makeHarness();
      mockExtensionManager();
      try {
        const route = qualified
          ? '/workspaces/' +
            encodeURIComponent(h.secondary.workspaceId) +
            '/extensions/refresh'
          : '/workspace/extensions/refresh';
        for (const body of ['[]', '["selected-session"]']) {
          const response = await auth(
            request(h.app)
              .post(route)
              .set('Content-Type', 'application/json')
              .send(body),
          );
          expect(response.status).toBe(400);
          expect(response.body.code).toBe('invalid_request_body');
          expect(response.body.operationId).toBeUndefined();
        }
        expect(
          h.secondary.bridge.refreshExtensionsForAllSessions,
        ).not.toHaveBeenCalled();
        expect(
          h.primary.bridge.refreshExtensionsForAllSessions,
        ).not.toHaveBeenCalled();
      } finally {
        await fsp.rm(h.scratch, { recursive: true, force: true });
      }
    },
  );

  // 【補足】特定セッションだけを選んだ再読み込み（sessionIds 指定。空配列や重複を含む）は、重複を除いて
  // ブリッジへ渡されるが、ワークスペース全体の appliedGeneration は進めないことを検証する
  // （一部のセッションしか反映していないため）。
  it.each([
    { sessionIds: [] },
    { sessionIds: ['selected-session', 'selected-session'] },
  ])(
    'refreshes selection $sessionIds without advancing workspace applied generation',
    async ({ sessionIds }) => {
      const h = await makeHarness();
      mockExtensionManager();
      vi.mocked(h.secondary.bridge.getSessionSummary).mockReturnValue(
        {} as ReturnType<AcpSessionBridge['getSessionSummary']>,
      );
      try {
        const response = await auth(
          request(h.app)
            .post(
              `/workspaces/${encodeURIComponent(h.secondary.workspaceId)}/extensions/refresh`,
            )
            .send({ sessionIds }),
        );
        expect(response.status).toBe(202);
        await expect(
          pollOperation(h.app, response.body.operationId),
        ).resolves.toMatchObject({ status: 'succeeded' });
        expect(
          h.secondary.bridge.refreshExtensionsForAllSessions,
        ).toHaveBeenCalledWith(expect.any(Object), {
          sessionIds: [...new Set(sessionIds)],
        });
        expect(
          h.primary.bridge.refreshExtensionsForAllSessions,
        ).not.toHaveBeenCalled();
        const projection = await auth(
          request(h.app).get(
            `/workspaces/${encodeURIComponent(h.secondary.workspaceId)}/extensions`,
          ),
        );
        expect(projection.body).toMatchObject({
          desiredGeneration: 7,
          appliedGeneration: 0,
        });
      } finally {
        await fsp.rm(h.scratch, { recursive: true, force: true });
      }
    },
  );

  // 【補足】sessionIds が null / 文字列 / 数値を含む / 空白のみ → 400、そのワークスペースに存在しない
  // セッション（SessionNotFoundError）→ 404 で、いずれもオペレーションを作らず再読み込みもしないことを検証。
  it.each([null, 'session', [1], [' '], ['foreign-session']])(
    'rejects an invalid or foreign refresh selection %j before submission',
    async (sessionIds) => {
      const h = await makeHarness();
      mockExtensionManager();
      vi.mocked(h.secondary.bridge.getSessionSummary).mockImplementation(
        (sessionId) => {
          throw new SessionNotFoundError(sessionId);
        },
      );
      try {
        const response = await auth(
          request(h.app)
            .post(
              `/workspaces/${encodeURIComponent(h.secondary.workspaceId)}/extensions/refresh`,
            )
            .send({ sessionIds }),
        );
        expect(response.status).toBe(
          Array.isArray(sessionIds) && sessionIds[0] === 'foreign-session'
            ? 404
            : 400,
        );
        expect(response.body.operationId).toBeUndefined();
        expect(
          h.secondary.bridge.refreshExtensionsForAllSessions,
        ).not.toHaveBeenCalled();
        expect(
          h.primary.bridge.refreshExtensionsForAllSessions,
        ).not.toHaveBeenCalled();
      } finally {
        await fsp.rm(h.scratch, { recursive: true, force: true });
      }
    },
  );

  // 【補足】有効化変更だけでは appliedGeneration は 0 のまま（ずれた状態 drifted）で、
  // 明示的なワークスペース全体の refresh を実行して初めて 7 に追い付く（converged）ことを検証する。
  it('advances applied generation only after an explicit workspace refresh', async () => {
    const h = await makeHarness();
    mockExtensionManager();
    vi.mocked(
      h.secondary.bridge.refreshExtensionsForAllSessions,
    ).mockResolvedValue({ refreshed: 1, failed: 0 });
    try {
      const activation = await auth(
        request(h.app)
          .put(
            `/workspaces/${encodeURIComponent(h.secondary.workspaceId)}/extensions/${extensionId}/activation`,
          )
          .send({ state: 'enabled' }),
      );
      expect(activation.status).toBe(202);
      await expect(
        pollOperation(h.app, activation.body.operationId),
      ).resolves.toMatchObject({ status: 'succeeded' });
      expect(
        h.secondary.bridge.refreshExtensionsForAllSessions,
      ).not.toHaveBeenCalled();

      const drifted = await auth(
        request(h.app).get(
          `/workspaces/${encodeURIComponent(h.secondary.workspaceId)}/extensions`,
        ),
      );
      expect(drifted.body).toMatchObject({
        desiredGeneration: 7,
        appliedGeneration: 0,
      });

      const refresh = await auth(
        request(h.app).post(
          `/workspaces/${encodeURIComponent(h.secondary.workspaceId)}/extensions/refresh`,
        ),
      );
      expect(refresh.status).toBe(202);
      await expect(
        pollOperation(h.app, refresh.body.operationId),
      ).resolves.toMatchObject({ status: 'succeeded' });

      const converged = await auth(
        request(h.app).get(
          `/workspaces/${encodeURIComponent(h.secondary.workspaceId)}/extensions`,
        ),
      );
      expect(converged.body).toMatchObject({
        desiredGeneration: 7,
        appliedGeneration: 7,
      });
    } finally {
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  // 【補足】最初の有効化のコミット後処理が止まっている間に、2 つ目の有効化を送っても後ろで待たされず
  // 先に成功することを検証する（コミット後の処理で後続の変更を直列化しない）。
  // いずれも再読み込みは直接起こさず、applied は 0 のまま、desired は最新の 9 になる。
  it('does not serialize later activation behind earlier post-commit work', async () => {
    const h = await makeHarness();
    mockExtensionManager();
    const snapshot = (generation: number): ExtensionStoreSnapshot => ({
      version: 2,
      generation,
      legacyProjectionHash: 'hash',
      extensions: {
        [extensionId]: {
          name: 'demo',
          defaultActivation: 'disabled',
          workspaceOverrides: {},
        },
      },
    });
    let releaseFirstCommit: (() => void) | undefined;
    vi.mocked(ExtensionManager.prototype.setExtensionWorkspaceActivation)
      .mockImplementationOnce(
        async (_id, _workspace, _activation, committed) => {
          committed?.(8);
          await new Promise<void>((resolve) => {
            releaseFirstCommit = resolve;
          });
          return snapshot(8);
        },
      )
      .mockImplementationOnce(
        async (_id, _workspace, _activation, committed) => {
          committed?.(9);
          return snapshot(9);
        },
      );
    vi.mocked(
      ExtensionManager.prototype.getExtensionStoreSnapshot,
    ).mockResolvedValue(snapshot(9));
    vi.mocked(
      ExtensionManager.prototype.refreshCacheWithSnapshot,
    ).mockResolvedValue(snapshot(9));
    vi.mocked(
      ExtensionManager.prototype.refreshCatalogSnapshot,
    ).mockResolvedValue({
      snapshot: snapshot(9),
      extensions: ExtensionManager.prototype.getLoadedExtensions(),
    });
    vi.mocked(
      h.secondary.bridge.refreshExtensionsForAllSessions,
    ).mockResolvedValue({ refreshed: 1, failed: 0 });
    try {
      const first = await auth(
        request(h.app)
          .put(
            `/workspaces/${encodeURIComponent(h.secondary.workspaceId)}/extensions/${extensionId}/activation`,
          )
          .send({ state: 'enabled' }),
      );
      await vi.waitFor(() => expect(releaseFirstCommit).toBeDefined());

      const second = await auth(
        request(h.app)
          .put(
            `/workspaces/${encodeURIComponent(h.secondary.workspaceId)}/extensions/${extensionId}/activation`,
          )
          .send({ state: 'disabled' }),
      );
      await expect(
        pollOperation(h.app, second.body.operationId),
      ).resolves.toMatchObject({ status: 'succeeded' });
      expect(
        h.secondary.bridge.refreshExtensionsForAllSessions,
      ).not.toHaveBeenCalled();

      releaseFirstCommit?.();
      await expect(
        pollOperation(h.app, first.body.operationId),
      ).resolves.toMatchObject({ status: 'succeeded' });
      expect(
        h.secondary.bridge.refreshExtensionsForAllSessions,
      ).not.toHaveBeenCalled();
      const projection = await auth(
        request(h.app).get(
          `/workspaces/${encodeURIComponent(h.secondary.workspaceId)}/extensions`,
        ),
      );
      expect(projection.body).toMatchObject({
        desiredGeneration: 9,
        appliedGeneration: 0,
      });
    } finally {
      releaseFirstCommit?.();
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  // 【補足】単一拡張のグローバル既定変更（PUT /extensions/:id/activation）も、primary / secondary / 内部会話用の
  // どのランタイムにも直接再読み込みを配らない（fan-out しない）ことを検証する。
  it('does not directly fan a global default change out to runtimes', async () => {
    const h = await makeHarness({ internalRuntime: true });
    mockExtensionManager();
    try {
      const started = await auth(
        request(h.app)
          .put(`/extensions/${extensionId}/activation`)
          .send({ state: 'disabled' }),
      );
      expect(started.status).toBe(202);
      const operation = await pollOperation(h.app, started.body.operationId);
      expect(operation.status).toBe('succeeded');
      expect(
        h.primary.bridge.refreshExtensionsForAllSessions,
      ).not.toHaveBeenCalled();
      expect(
        h.secondary.bridge.refreshExtensionsForAllSessions,
      ).not.toHaveBeenCalled();
      expect(
        h.internal?.bridge.refreshExtensionsForAllSessions,
      ).not.toHaveBeenCalled();
    } finally {
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  // 【補足】会話ランタイムの活動が封印（seal: シャットダウン準備で新規活動を受け付けない状態）された後は、
  // 世代照合のタイマーが来てもどのランタイムも再読み込みしないことを検証する。
  it('does not reconcile extension generations after runtime activity seals', async () => {
    vi.useFakeTimers();
    const h = await makeHarness({ internalRuntime: true });
    mockExtensionManager();
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const activity = (
      h.app.locals as {
        conversationRuntimeActivity?: { sealAndWait(): Promise<void> };
      }
    ).conversationRuntimeActivity;
    try {
      expect(activity).toBeDefined();
      await activity!.sealAndWait();

      await vi.advanceTimersByTimeAsync(30_000);

      expect(
        h.primary.bridge.refreshExtensionsForAllSessions,
      ).not.toHaveBeenCalled();
      expect(
        h.secondary.bridge.refreshExtensionsForAllSessions,
      ).not.toHaveBeenCalled();
      expect(
        h.internal?.bridge.refreshExtensionsForAllSessions,
      ).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  // 【補足】有効化のコミット中に新しく登録されたランタイムには、その変更による再読み込みを行わないことを検証する
  // （登録時点の世代は照合で扱う）。新ランタイムの applied は 0 のまま。
  it('does not refresh runtimes registered while activation is committing', async () => {
    const h = await makeHarness();
    mockExtensionManager();
    let commitStarted = false;
    let releaseCommit = () => {};
    const commitGate = new Promise<void>((resolve) => {
      releaseCommit = resolve;
    });
    vi.mocked(
      ExtensionManager.prototype.setExtensionDefaultActivation,
    ).mockImplementation(async () => {
      commitStarted = true;
      await commitGate;
      return {
        version: 2,
        generation: 7,
        legacyProjectionHash: 'hash',
        extensions: {
          [extensionId]: {
            name: 'demo',
            defaultActivation: 'disabled',
            workspaceOverrides: {},
          },
        },
      };
    });
    try {
      const started = await auth(
        request(h.app)
          .put(`/extensions/${extensionId}/activation`)
          .send({ state: 'disabled' }),
      );
      expect(started.status).toBe(202);
      await vi.waitFor(() => expect(commitStarted).toBe(true));

      const lateCwd = path.join(h.scratch, 'late');
      await fsp.mkdir(lateCwd, { recursive: true });
      const late = makeRuntime(canonicalizeWorkspace(lateCwd), {
        primary: false,
        trusted: true,
        workspaceId: 'late-id',
      });
      h.registry.add(late);
      releaseCommit();

      await expect(
        pollOperation(h.app, started.body.operationId),
      ).resolves.toMatchObject({ status: 'succeeded' });
      expect(
        late.bridge.refreshExtensionsForAllSessions,
      ).not.toHaveBeenCalled();
      const projection = await auth(
        request(h.app).get('/workspaces/late-id/extensions'),
      );
      expect(projection.body).toMatchObject({
        desiredGeneration: 7,
        appliedGeneration: 0,
      });
    } finally {
      releaseCommit();
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  // 【補足】変更系リクエストのクライアント ID は「対象となるランタイム」のブリッジで検証されることを検証する。
  // secondary 向けの変更に primary のクライアント ID を付けると 400（invalid_client_id）、
  // secondary のクライアントなら成功。グローバル変更は登録済みのいずれかのランタイムで既知なら受け付ける。
  it('validates mutation clients against the targeted runtime set', async () => {
    const h = await makeHarness();
    mockExtensionManager();
    vi.spyOn(h.primary.bridge, 'knownClientIds').mockReturnValue(
      new Set(['primary-client']),
    );
    vi.spyOn(h.secondary.bridge, 'knownClientIds').mockReturnValue(
      new Set(['secondary-client']),
    );
    const secondaryAuth = (pending: request.Test) =>
      pending
        .set('Host', host())
        .set('Authorization', 'Bearer secret')
        .set('X-Qwen-Client-Id', 'secondary-client');
    try {
      const wrongRuntime = await request(h.app)
        .put(
          `/workspaces/${encodeURIComponent(h.secondary.workspaceId)}/extensions/${extensionId}/activation`,
        )
        .set('Host', host())
        .set('Authorization', 'Bearer secret')
        .set('X-Qwen-Client-Id', 'primary-client')
        .send({ state: 'enabled' });
      expect(wrongRuntime.status).toBe(400);
      expect(wrongRuntime.body).toMatchObject({ code: 'invalid_client_id' });

      const targeted = await secondaryAuth(
        request(h.app)
          .put(
            `/workspaces/${encodeURIComponent(h.secondary.workspaceId)}/extensions/${extensionId}/activation`,
          )
          .send({ state: 'enabled' }),
      );
      expect(targeted.status).toBe(202);
      await expect(
        pollOperation(h.app, targeted.body.operationId),
      ).resolves.toMatchObject({ status: 'succeeded' });

      const global = await secondaryAuth(
        request(h.app)
          .put(`/extensions/${extensionId}/activation`)
          .send({ state: 'disabled' }),
      );
      expect(global.status).toBe(202);
      await expect(
        pollOperation(h.app, global.body.operationId),
      ).resolves.toMatchObject({ status: 'succeeded' });
    } finally {
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  // 【補足】グローバルのインストール（POST /extensions/install）は Bearer 認証だけで、クライアント ID なしでも
  // 受け付けることを検証する。'@scope/demo:plugin' は npm パッケージ + プラグイン名として解析される。
  it('allows bearer-authenticated global install without a workspace client id', async () => {
    const h = await makeHarness();
    mockExtensionManager();
    const prepareInstall = vi
      .spyOn(ExtensionManager.prototype, 'prepareExtensionInstall')
      .mockResolvedValue({} as never);
    vi.spyOn(
      ExtensionManager.prototype,
      'commitPreparedExtension',
    ).mockResolvedValue({
      identity: { id: extensionId, name: 'demo' },
      version: '1.0.0',
      generation: 7,
    } as never);
    vi.spyOn(
      ExtensionManager.prototype,
      'disposePreparedExtension',
    ).mockResolvedValue();
    try {
      const started = await request(h.app)
        .post('/extensions/install')
        .set('Host', host())
        .set('Authorization', 'Bearer secret')
        .send({
          source: '@scope/demo:plugin',
          consent: true,
          activation: { scope: 'user' },
        });

      expect(started.status).toBe(202);
      await expect(
        pollOperation(h.app, started.body.operationId),
      ).resolves.toMatchObject({
        status: 'succeeded',
        result: { status: 'installed', name: 'demo' },
      });
      expect(prepareInstall).toHaveBeenCalledWith(
        expect.objectContaining({
          installMetadata: expect.objectContaining({
            source: '@scope/demo',
            type: 'npm',
            pluginName: 'plugin',
          }),
        }),
      );
    } finally {
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  // 【補足】デーモンホスト上の絶対パスを指定したローカルインストールが type: 'local' で準備され、
  // workspaceId 指定の初期有効化がワークスペースのパスに変換されて渡ることを検証する。
  it('installs a daemon-local path through the global V2 route', async () => {
    const h = await makeHarness();
    mockExtensionManager();
    const source = path.join(h.scratch, 'local-extension');
    await fsp.mkdir(source);
    const prepareInstall = vi
      .spyOn(ExtensionManager.prototype, 'prepareExtensionInstall')
      .mockResolvedValue({} as never);
    vi.spyOn(
      ExtensionManager.prototype,
      'commitPreparedExtension',
    ).mockResolvedValue({
      identity: { id: extensionId, name: 'local-extension' },
      version: '1.0.0',
      generation: 7,
    } as never);
    vi.spyOn(
      ExtensionManager.prototype,
      'disposePreparedExtension',
    ).mockResolvedValue();
    try {
      const started = await auth(
        request(h.app)
          .post('/extensions/install')
          .send({
            source,
            consent: true,
            activation: {
              scope: 'workspace',
              workspaceId: h.secondary.workspaceId,
            },
          }),
      );

      expect(started.status).toBe(202);
      await expect(
        pollOperation(h.app, started.body.operationId),
      ).resolves.toMatchObject({
        status: 'succeeded',
        result: {
          status: 'installed',
          source,
          name: 'local-extension',
        },
      });
      expect(prepareInstall).toHaveBeenCalledWith(
        expect.objectContaining({
          installMetadata: expect.objectContaining({ source, type: 'local' }),
          initialActivation: {
            scope: 'workspace',
            workspacePath: h.secondary.workspaceCwd,
          },
        }),
      );
    } finally {
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  // 【補足】相対パス（'.'）のローカルインストールは、デーモン側のカレントディレクトリに依存して危険・曖昧なため、
  // オペレーションとしては受け付けるが failed になり、準備処理も呼ばれないことを検証する。
  it('does not install a relative local path through the global V2 route', async () => {
    const h = await makeHarness();
    mockExtensionManager();
    const prepareInstall = vi.spyOn(
      ExtensionManager.prototype,
      'prepareExtensionInstall',
    );
    try {
      const started = await auth(
        request(h.app)
          .post('/extensions/install')
          .send({
            source: '.',
            consent: true,
            activation: { scope: 'user' },
          }),
      );

      expect(started.status).toBe(202);
      await expect(
        pollOperation(h.app, started.body.operationId),
      ).resolves.toMatchObject({
        status: 'failed',
        error:
          'Local extension sources must be absolute daemon-host paths; relative paths are not supported over the daemon endpoint.',
      });
      expect(prepareInstall).not.toHaveBeenCalled();
    } finally {
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  // 【補足】ローカルパスのインストールに ref（Git のブランチ/タグ）や autoUpdate を付けると、意味を持たないので失敗する。
  it.each([
    { option: 'ref', installOptions: { ref: 'v1' } },
    { option: 'autoUpdate', installOptions: { autoUpdate: true } },
  ])(
    'does not install a daemon-local path with $option through the global V2 route',
    async ({ installOptions }) => {
      const h = await makeHarness();
      mockExtensionManager();
      const source = path.join(h.scratch, 'local-extension');
      await fsp.mkdir(source);
      const prepareInstall = vi.spyOn(
        ExtensionManager.prototype,
        'prepareExtensionInstall',
      );
      try {
        const started = await auth(
          request(h.app)
            .post('/extensions/install')
            .send({
              source,
              ...installOptions,
              consent: true,
              activation: { scope: 'user' },
            }),
        );

        expect(started.status).toBe(202);
        await expect(
          pollOperation(h.app, started.body.operationId),
        ).resolves.toMatchObject({
          status: 'failed',
          error:
            '`ref` and `autoUpdate` are not applicable for local extensions.',
        });
        expect(prepareInstall).not.toHaveBeenCalled();
      } finally {
        await fsp.rm(h.scratch, { recursive: true, force: true });
      }
    },
  );

  // 【補足】認証情報付きの HTTPS Git URL からのインストール。URL からユーザー名・トークンを取り出して
  // gitCredential として渡し、installMetadata.source には認証情報を除いた URL を保存することを検証する。
  // credentialPersistence 未指定 / one_time は一時利用（結果に source を含めない）、stored は暗号化ファイルに保存。
  // オペレーション結果やブリッジのどこにもトークン文字列が残らないことも確認する（秘密情報の漏洩防止）。
  it.each([
    { persistence: undefined, expected: 'one_time' as const },
    { persistence: 'one_time' as const, expected: 'one_time' as const },
    { persistence: 'stored' as const, expected: 'stored' as const },
  ])(
    'installs a credentialed HTTPS Git source through V2 with $expected persistence',
    async ({ persistence, expected }) => {
      const h = await makeHarness();
      mockExtensionManager();
      const prepareInstall = vi
        .spyOn(ExtensionManager.prototype, 'prepareExtensionInstall')
        .mockResolvedValue({
          ...(expected === 'stored'
            ? { credentialStorage: 'encrypted_file' }
            : {}),
        } as never);
      vi.spyOn(
        ExtensionManager.prototype,
        'commitPreparedExtension',
      ).mockResolvedValue({
        identity: { id: extensionId, name: 'demo' },
        version: '1.0.0',
        generation: 7,
      } as never);
      vi.spyOn(
        ExtensionManager.prototype,
        'disposePreparedExtension',
      ).mockResolvedValue();
      try {
        const started = await request(h.app)
          .post('/extensions/install')
          .set('Host', host())
          .set('Authorization', 'Bearer secret')
          .send({
            source:
              'https://user:fine-grained-token@git.example.com/org/repository.git',
            consent: true,
            activation: { scope: 'user' },
            ...(persistence ? { credentialPersistence: persistence } : {}),
          });

        expect(started.status).toBe(202);
        const operation = await pollOperation(h.app, started.body.operationId);
        expect(operation).toMatchObject({
          status: 'succeeded',
          result: {
            status: 'installed',
            name: 'demo',
            credentialPersistence: expected,
            ...(expected === 'stored'
              ? {
                  source: 'https://git.example.com/org/repository.git',
                  credentialStorage: 'encrypted_file',
                }
              : {}),
          },
        });
        if (expected === 'one_time') {
          expect(operation.result).not.toHaveProperty('source');
        }
        expect(prepareInstall).toHaveBeenCalledWith(
          expect.objectContaining({
            installMetadata: expect.objectContaining({
              source: 'https://git.example.com/org/repository.git',
              type: 'git',
            }),
            gitCredential: {
              username: 'user',
              password: 'fine-grained-token',
              persistence: expected,
            },
          }),
        );
        expect(
          prepareInstall.mock.calls.at(-1)?.[0].installMetadata,
        ).not.toHaveProperty('networkPolicy');
        expect(JSON.stringify(operation)).not.toContain('fine-grained-token');
        expect(JSON.stringify(h.primary.bridge)).not.toContain(
          'fine-grained-token',
        );
      } finally {
        await fsp.rm(h.scratch, { recursive: true, force: true });
      }
    },
  );

  // 【補足】更新確認の結果を拡張名をキーにしたオブジェクトで返すとき、'__proto__' という名前でも
  // プロトタイプ汚染にならず、通常のキーとして保持されることを検証する（旧 API と v2 の両方）。
  it('preserves prototype-named extension update states', async () => {
    const h = await makeHarness();
    mockExtensionManager();
    vi.spyOn(
      ExtensionManager.prototype,
      'checkForAllExtensionUpdates',
    ).mockImplementation(async (onResult) => {
      onResult('__proto__', 'update available' as never);
    });
    try {
      const legacy = await auth(
        request(h.app).post('/workspace/extensions/check-updates'),
      );
      expect(legacy.status).toBe(200);
      expect(Object.hasOwn(legacy.body.states, '__proto__')).toBe(true);
      expect(legacy.body.states['__proto__']).toBe('update available');

      const started = await auth(
        request(h.app).post('/extensions/check-updates'),
      );
      expect(started.status).toBe(202);
      const operation = await pollOperation(h.app, started.body.operationId);
      expect(operation.status).toBe('succeeded');
      expect(Object.hasOwn(operation.result.states, '__proto__')).toBe(true);
      expect(operation.result.states['__proto__']).toBe('update available');
    } finally {
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  // 【補足】旧 API の更新確認で、キャッシュの再読み込みが止まったまま 2 分経つとタイムアウト
  // （extension_prepare_timeout の 500）になり、次の更新確認は正常に動くことを検証する（ロックが残らない）。
  it('times out a legacy update check while its cache refresh stalls', async () => {
    vi.useFakeTimers();
    const h = await makeHarness();
    mockExtensionManager();
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const stalledRefresh = new Promise<void>(() => {});
    const refreshCache = vi
      .spyOn(ExtensionManager.prototype, 'refreshCache')
      .mockImplementationOnce(async () => await stalledRefresh)
      .mockResolvedValue(undefined);
    try {
      const response = auth(
        request(h.app).post('/workspace/extensions/check-updates'),
      ).then((result) => result);
      await vi.waitFor(() => expect(refreshCache).toHaveBeenCalledOnce());

      await vi.advanceTimersByTimeAsync(2 * 60_000);

      await expect(response).resolves.toMatchObject({
        status: 500,
        body: { code: 'extension_prepare_timeout' },
      });
      const next = await auth(
        request(h.app).post('/workspace/extensions/check-updates'),
      );
      expect(next.status).toBe(200);
    } finally {
      vi.useRealTimers();
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  // 【補足】旧 API のグローバル変更（インストール）は、従来どおりランタイムへの反映まで行うので、
  // secondary の applied も 7 に追い付いた状態で報告されることを検証する。
  it('reports legacy global mutations as applied after runtime reconciliation', async () => {
    const h = await makeHarness();
    mockExtensionManager();
    vi.spyOn(
      ExtensionManager.prototype,
      'prepareExtensionInstall',
    ).mockResolvedValue({} as never);
    vi.spyOn(
      ExtensionManager.prototype,
      'commitPreparedExtension',
    ).mockResolvedValue({
      identity: { id: extensionId, name: 'demo' },
      version: '1.0.0',
      generation: 7,
    } as never);
    vi.spyOn(
      ExtensionManager.prototype,
      'disposePreparedExtension',
    ).mockResolvedValue();
    try {
      const started = await auth(
        request(h.app)
          .post('/workspace/extensions/install')
          .send({ source: '@scope/demo', consent: true }),
      );

      expect(started.status).toBe(202);
      await expect(
        pollOperation(
          h.app,
          started.body.operationId,
          '/workspace/extensions/operations',
        ),
      ).resolves.toMatchObject({ status: 'succeeded' });

      const projection = await auth(
        request(h.app).get(
          `/workspaces/${encodeURIComponent(h.secondary.workspaceId)}/extensions`,
        ),
      );
      expect(projection.body).toMatchObject({
        desiredGeneration: 7,
        appliedGeneration: 7,
      });
    } finally {
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  // 【補足】旧 API のワークスペース有効化（enable / disable, scope: workspace）は書き込みだけ行い、
  // 即座には反映しない（desired だけ進み applied は 0、再読み込みも呼ばれない）ことを検証する。
  it('commits legacy workspace activation without applying it immediately', async () => {
    const h = await makeHarness();
    mockExtensionManager();
    vi.spyOn(ExtensionManager.prototype, 'enableExtension').mockResolvedValue({
      generation: 7,
    } as never);
    vi.spyOn(ExtensionManager.prototype, 'disableExtension').mockResolvedValue({
      generation: 8,
    } as never);
    try {
      const enable = await auth(
        request(h.app)
          .post('/workspace/extensions/demo/enable')
          .send({ scope: 'workspace' }),
      );
      expect(enable.status).toBe(202);
      await expect(
        pollOperation(
          h.app,
          enable.body.operationId,
          '/workspace/extensions/operations',
        ),
      ).resolves.toMatchObject({ status: 'succeeded' });

      const enabledProjection = await auth(
        request(h.app).get(
          `/workspaces/${encodeURIComponent(h.primary.workspaceId)}/extensions`,
        ),
      );
      expect(enabledProjection.body).toMatchObject({
        desiredGeneration: 7,
        appliedGeneration: 0,
      });
      expect(
        h.primary.bridge.refreshExtensionsForAllSessions,
      ).not.toHaveBeenCalled();

      vi.mocked(
        ExtensionManager.prototype.getExtensionStoreSnapshot,
      ).mockResolvedValue({
        version: 2,
        generation: 8,
        legacyProjectionHash: 'hash',
        extensions: {},
      });
      vi.mocked(
        ExtensionManager.prototype.refreshCacheWithSnapshot,
      ).mockResolvedValue({
        version: 2,
        generation: 8,
        legacyProjectionHash: 'hash',
        extensions: {},
      });
      vi.mocked(
        ExtensionManager.prototype.refreshCatalogSnapshot,
      ).mockResolvedValue({
        snapshot: {
          version: 2,
          generation: 8,
          legacyProjectionHash: 'hash',
          extensions: {},
        },
        extensions: ExtensionManager.prototype.getLoadedExtensions(),
      });
      const disable = await auth(
        request(h.app)
          .post('/workspace/extensions/demo/disable')
          .send({ scope: 'workspace' }),
      );
      expect(disable.status).toBe(202);
      await expect(
        pollOperation(
          h.app,
          disable.body.operationId,
          '/workspace/extensions/operations',
        ),
      ).resolves.toMatchObject({ status: 'succeeded' });

      const disabledProjection = await auth(
        request(h.app).get(
          `/workspaces/${encodeURIComponent(h.primary.workspaceId)}/extensions`,
        ),
      );
      expect(disabledProjection.status).toBe(200);
      expect(disabledProjection.body).toMatchObject({
        desiredGeneration: 8,
        appliedGeneration: 0,
      });
      expect(
        h.primary.bridge.refreshExtensionsForAllSessions,
      ).not.toHaveBeenCalled();
    } finally {
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  // 【補足】アーカイブ URL 型の拡張を v2 の更新ルートで更新する流れを検証する:
  // prepareExtensionUpdate（中断シグナル AbortSignal 付き）→ commitPreparedExtension → disposePreparedExtension
  // （準備した一時ファイルの後片付け）の順に呼ばれ、新しいバージョンが結果に入る。
  it('updates archive URL extensions through the global V2 route', async () => {
    const h = await makeHarness();
    mockExtensionManager();
    const prepared = {} as never;
    const prepareUpdate = vi
      .spyOn(ExtensionManager.prototype, 'prepareExtensionUpdate')
      .mockResolvedValue({ upToDate: false, prepared });
    const commitPrepared = vi
      .spyOn(ExtensionManager.prototype, 'commitPreparedExtension')
      .mockResolvedValue({
        identity: { id: extensionId, name: 'demo' },
        version: '2.0.0',
        generation: 8,
      } as never);
    const disposePrepared = vi
      .spyOn(ExtensionManager.prototype, 'disposePreparedExtension')
      .mockResolvedValue();
    try {
      const started = await auth(
        request(h.app).post(`/extensions/${extensionId}/update`),
      );

      expect(started.status).toBe(202);
      await expect(
        pollOperation(h.app, started.body.operationId),
      ).resolves.toMatchObject({
        status: 'succeeded',
        result: {
          status: 'updated',
          name: 'demo',
          updated: true,
          version: '2.0.0',
        },
      });
      expect(prepareUpdate).toHaveBeenCalledWith({
        extension: expect.objectContaining({
          id: extensionId,
          installMetadata: expect.objectContaining({ type: 'archive-url' }),
        }),
        signal: expect.any(AbortSignal),
      });
      expect(commitPrepared).toHaveBeenCalledWith(
        prepared,
        expect.any(Function),
      );
      expect(disposePrepared).toHaveBeenCalledWith(prepared);
    } finally {
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  // 【補足】既に最新（upToDate）なら、コミットせずに status: 'checked'、reason: 'up_to_date' を返す。
  it('reports an up-to-date V2 update as checked without committing', async () => {
    const h = await makeHarness();
    const extension = mockExtensionManager();
    const prepareUpdate = vi
      .spyOn(ExtensionManager.prototype, 'prepareExtensionUpdate')
      .mockResolvedValue({ upToDate: true, extension });
    const commitPrepared = vi.spyOn(
      ExtensionManager.prototype,
      'commitPreparedExtension',
    );
    try {
      const started = await auth(
        request(h.app).post(`/extensions/${extensionId}/update`),
      );

      expect(started.status).toBe(202);
      await expect(
        pollOperation(h.app, started.body.operationId),
      ).resolves.toMatchObject({
        status: 'succeeded',
        result: {
          status: 'checked',
          name: 'demo',
          updated: false,
          reason: 'up_to_date',
        },
      });
      expect(commitPrepared).not.toHaveBeenCalled();
    } finally {
      prepareUpdate.mockRestore();
      commitPrepared.mockRestore();
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  // 【補足】更新準備の構造化エラーコード（extension_prepare_timeout）がオペレーション結果に保たれること、
  // エラーメッセージ中の改行や ANSI エスケープシーケンス（端末の表示を偽装しうる）が除去され、
  // 標準エラー出力にも流れないことを検証する（ログ偽装の防止）。
  it('preserves structured update preparation error codes', async () => {
    const h = await makeHarness();
    mockExtensionManager();
    const timeout = Object.assign(
      new Error('preparation timed out\n\u001b[31mforged\u001b[0m'),
      {
        code: 'extension_prepare_timeout',
      },
    );
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    vi.spyOn(
      ExtensionManager.prototype,
      'prepareExtensionUpdate',
    ).mockRejectedValue(timeout);
    try {
      const started = await auth(
        request(h.app).post('/workspace/extensions/demo/update'),
      );

      expect(started.status).toBe(202);
      await expect(
        pollOperation(h.app, started.body.operationId),
      ).resolves.toMatchObject({
        status: 'failed',
        code: 'extension_prepare_timeout',
        error:
          'Update check failed for extension "demo": preparation timed outforged',
      });
      expect(stderr).not.toHaveBeenCalledWith(
        expect.stringContaining('\nforged'),
      );
      expect(stderr).not.toHaveBeenCalledWith(
        expect.stringContaining('\u001b'),
      );
    } finally {
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  // 【補足】スナップショット型（リモート更新元を持たない）拡張の更新は、安定したエラーコード extension_not_updatable で失敗する。
  it('returns the stable not-updatable code for snapshot extensions', async () => {
    const h = await makeHarness();
    mockExtensionManager('snapshot');
    vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    const prepareUpdate = vi.spyOn(
      ExtensionManager.prototype,
      'prepareExtensionUpdate',
    );
    try {
      const started = await auth(
        request(h.app).post(`/extensions/${extensionId}/update`),
      );

      expect(started.status).toBe(202);
      await expect(
        pollOperation(h.app, started.body.operationId),
      ).resolves.toMatchObject({
        status: 'failed',
        code: 'extension_not_updatable',
        error: 'Extension "demo" is not remotely updatable.',
      });
      expect(prepareUpdate).not.toHaveBeenCalled();
    } finally {
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  // 【補足】アンインストールでは、拡張の状態を読む前にクライアント ID を検証し、不正なら 400 で終わることを検証。
  it('validates uninstall clients before reading extension state', async () => {
    const h = await makeHarness();
    mockExtensionManager();
    try {
      const response = await request(h.app)
        .delete(`/extensions/${extensionId}`)
        .set('Host', host())
        .set('Authorization', 'Bearer secret')
        .set('X-Qwen-Client-Id', 'invalid client id');

      expect(response.status).toBe(400);
      expect(response.body).toMatchObject({ code: 'invalid_client_id' });
      expect(
        ExtensionManager.prototype.getExtensionStoreSnapshot,
      ).not.toHaveBeenCalled();
    } finally {
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  // 【補足】アンインストール時のストア参照失敗は、共通のブリッジエラーハンドラー経由で 500 になり、
  // 「未処理エラー（unhandled error）」としては扱われないことを検証する。
  it('routes uninstall store lookup failures through the bridge error handler', async () => {
    const h = await makeHarness();
    mockExtensionManager();
    vi.mocked(
      ExtensionManager.prototype.getExtensionStoreSnapshot,
    ).mockRejectedValueOnce(new Error('extension lookup failed'));
    const stderr = vi.spyOn(process.stderr, 'write').mockReturnValue(true);
    try {
      const response = await auth(
        request(h.app).delete(`/extensions/${extensionId}`),
      );

      expect(response.status).toBe(500);
      expect(stderr).toHaveBeenCalledWith(
        expect.stringContaining(
          'bridge error (DELETE /extensions/:extensionId)',
        ),
      );
      expect(stderr).not.toHaveBeenCalledWith(
        expect.stringContaining('unhandled error'),
      );
    } finally {
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  // 【補足】読み込めない（壊れている等の）拡張でも、ストア上の識別子（ID）でアンインストールできることを検証する。
  it('uninstalls by store identity when the extension is not loadable', async () => {
    const h = await makeHarness();
    mockExtensionManager();
    vi.mocked(ExtensionManager.prototype.getLoadedExtensions).mockReturnValue(
      [],
    );
    try {
      const started = await auth(
        request(h.app).delete(`/extensions/${extensionId}`),
      );

      expect(started.status).toBe(202);
      await expect(
        pollOperation(h.app, started.body.operationId),
      ).resolves.toMatchObject({
        status: 'succeeded',
        result: { status: 'uninstalled', name: 'demo' },
      });
      expect(
        ExtensionManager.prototype.uninstallExtensionById,
      ).toHaveBeenCalledWith(
        extensionId,
        false,
        undefined,
        expect.any(Function),
      );
    } finally {
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  // 【補足】有効化の宣言だけ（declarationOnly: 実体が未インストール）のエントリは、アンインストール時に
  // 「存在しない」とみなして 204 を返し、アンインストール処理を呼ばないことを検証する。
  it('treats an activation declaration as absent during uninstall', async () => {
    const h = await makeHarness();
    mockExtensionManager();
    vi.mocked(
      ExtensionManager.prototype.getExtensionStoreSnapshot,
    ).mockResolvedValueOnce({
      version: 2,
      generation: 8,
      legacyProjectionHash: 'hash',
      extensions: {
        [extensionId]: {
          name: 'demo',
          declarationOnly: true,
          defaultActivation: 'disabled',
          workspaceOverrides: {},
        },
      },
    });
    try {
      const response = await auth(
        request(h.app).delete(`/extensions/${extensionId}`),
      );

      expect(response.status).toBe(204);
      expect(
        ExtensionManager.prototype.uninstallExtensionById,
      ).not.toHaveBeenCalled();
    } finally {
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  // 【補足】未信頼のワークスペースに対しては、単一 / 一括の有効化変更やスキル状態変更がすべて 403（untrusted_workspace）。
  // 読み取りは許すが書き込みは許さない、という信頼境界の確認。
  it('rejects singular and batch activation on an untrusted target', async () => {
    const h = await makeHarness({ secondaryTrusted: false });
    mockExtensionManager();
    try {
      const response = await auth(
        request(h.app)
          .put(
            `/workspaces/${encodeURIComponent(h.secondary.workspaceId)}/extensions/${extensionId}/activation`,
          )
          .send({ state: 'enabled' }),
      );
      expect(response.status).toBe(403);
      expect(response.body.code).toBe('untrusted_workspace');
      const batchResponse = await auth(
        request(h.app)
          .put(
            `/workspaces/${encodeURIComponent(h.secondary.workspaceId)}/extensions/activation`,
          )
          .send({
            extensionNames: ['demo'],
            state: 'inherit',
          }),
      );
      expect(batchResponse.status).toBe(403);
      expect(batchResponse.body.code).toBe('untrusted_workspace');
      const stateResponse = await auth(
        request(h.app)
          .put(
            `/workspaces/${h.secondary.workspaceId}/extensions/${extensionId}/state`,
          )
          .send({ skills: [{ name: 'alpha', state: 'disabled' }] }),
      );
      expect(stateResponse.status).toBe(403);
      expect(stateResponse.body.code).toBe('untrusted_workspace');
      expect(
        ExtensionManager.prototype.setExtensionWorkspaceActivations,
      ).not.toHaveBeenCalled();
    } finally {
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });

  // 【補足】インストール / 更新 / アンインストールはデーモン全体（/extensions）の操作であり、
  // ワークスペース修飾ルート（/workspaces/:id/extensions/install など）は存在しない（404）ことを検証する。
  it('does not expose workspace-qualified install/update/uninstall routes', async () => {
    const h = await makeHarness();
    mockExtensionManager();
    try {
      const response = await auth(
        request(h.app)
          .post(
            `/workspaces/${encodeURIComponent(h.secondary.workspaceId)}/extensions/install`,
          )
          .send({ source: 'https://github.com/example/extension' }),
      );
      expect(response.status).toBe(404);
    } finally {
      await fsp.rm(h.scratch, { recursive: true, force: true });
    }
  });
});
