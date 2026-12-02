/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ./workspace-settings.ts の設定 API のテスト。
// - registerWorkspaceSettingsRoutes(): `GET/POST /workspace/settings`（プライマリ、user/workspace 両スコープ）
// - registerWorkspaceQualifiedSettingsRoutes(): `/workspaces/:workspace/settings`（選択ワークスペース、
//   workspace スコープのみ）と `/workspaces/:workspace/settings/vision-bridge`
// 主な検証観点:
//   1. 公開・書き込み可能なキーの許可リスト（TUI 専用・セキュリティ上重要・ワークスペースから無視されるキーの扱い）
//   2. 秘密情報（URL の userinfo、MCP サーバーの環境変数・ヘッダー）を応答・通知に出さないこと
//   3. `experimental.sessionWorkflow` の稼働中セッションへの即時反映（live push）と兄弟ワークスペースへの展開、
//      および書き込みの直列化
//   4. 画像モデル同期・モデルプロバイダー再読込・世代（generation）チェックなどの副作用とエラー変換
// 設定ファイルの実 I/O は避け、loadSettings を vi.mock で差し替え、persistSetting 等の依存は vi.fn() で記録する。

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { beforeEach, describe, it, expect, vi } from 'vitest';
import express from 'express';
import request from 'supertest';
import {
  getAllowedKeys,
  registerWorkspaceQualifiedSettingsRoutes,
  registerWorkspaceSettingsRoutes,
} from './workspace-settings.js';
import { loadSettings, SettingScope } from '../../config/settings.js';
import {
  WORKSPACE_RESTRICTED_ROOT_SETTINGS,
  WORKSPACE_RESTRICTED_SETTINGS,
} from '../../config/settingsUtils.js';
import { WorkspaceGenerationClosedError } from '../workspace-registry.js';
import { WorkspaceSettingsPartialPersistError } from '../workspace-service/types.js';
import { ModelsConfig } from '@qwen-code/qwen-code-core/models/modelsConfig.js';
import { buildAcpModelOptions } from '../../utils/acpModelUtils.js';

// 【補足】settings.js のうち loadSettings だけをモック化し、SettingScope などの他の export は本物を使う。
// ルートは設定ファイルを直接読む代わりにこのモックの戻り値（merged / user / workspace）を参照する。
vi.mock('../../config/settings.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../../config/settings.js')>();
  return { ...actual, loadSettings: vi.fn() };
});

// 【補足】各テストの前に「全スコープ空の設定」を返すよう初期化する。`as never` は
// LoadedSettings の全プロパティを用意せずに型チェックを通すためのキャスト。
beforeEach(() => {
  vi.mocked(loadSettings).mockReturnValue({
    merged: {},
    user: { settings: {} },
    workspace: { settings: {} },
    forScope: vi.fn().mockReturnValue({ settings: {} }),
  } as never);
});

// 【補足】fastModel（補助の高速モデル）を ACP のルート ID 形式で書き込むケースのテスト群。
// 同じ id 'shared' のモデルが baseUrl 違いで 2 件ある構成を用意し、ルート ID から「どちらの行か」を
// 正確に解決できること、保存値には baseUrl（認証情報入り）を残しつつ応答・通知からは認証情報を除くことを検証する。
// - route: buildAcpModelOptions() が 2 件目（privateUrl）に付ける ACP ルート ID（`!` は find 結果の非 null アサーション）
// - pinned: 保存される値 `authType:id\0baseUrl`（\0 は NUL 文字の区切り）
// - publicPin: 通知用の値。baseUrl から userinfo（user:secret@）とクエリ（?token=value）を除いたもの
describe('fast-model ACP settings writes', () => {
  const privateUrl = 'https://user:secret@second.example/v1?token=value';
  const modelProviders = {
    openai: [
      { id: 'shared', name: 'First', baseUrl: 'https://first.example/v1' },
      { id: 'shared', name: 'Second', baseUrl: privateUrl },
    ],
  };
  const route = buildAcpModelOptions(
    new ModelsConfig({
      modelProvidersConfig: modelProviders,
    }).getAllConfiguredModels(),
  ).find((option) => option.model.registryBaseUrl === privateUrl)!.modelId;
  const pinned = `openai:shared\0${privateUrl}`;
  const publicPin = 'openai:shared\0https://second.example/v1';

  // 【補足】user / workspace どちらのスコープでも、ルート ID が pinned に解決されて保存され、
  // 通知には publicPin が使われ、応答本文に secret や token=value が含まれないことを検証する。
  it.each(['user', 'workspace'])(
    'resolves an exact registered row for %s scope',
    async (scope) => {
      const { app, persistSetting, broadcastSettingsChanged } = makeApp({
        userSettings: { modelProviders },
      });
      const response = await request(app).post('/workspace/settings').send({
        key: 'fastModel',
        scope,
        value: route,
      });
      expect(response.status).toBe(200);
      expect(persistSetting).toHaveBeenCalledWith(
        '/workspace',
        scope === 'user' ? SettingScope.User : SettingScope.Workspace,
        'fastModel',
        pinned,
      );
      expect(broadcastSettingsChanged).toHaveBeenCalledWith(
        'fastModel',
        publicPin,
        scope,
        undefined,
      );
      expect(JSON.stringify(response.body)).toContain('second.example');
      expect(JSON.stringify(response.body)).not.toContain('secret');
      expect(JSON.stringify(response.body)).not.toContain('token=value');
    },
  );

  // 【補足】qualified ルートでは、選択ワークスペース（/selected-workspace）の設定からモデル一覧を作って解決し、
  // .env 読み込み（環境変数の注入）を伴わない loadSettings（skipLoadEnvironment: true）を使うことを検証する。
  // プライマリの環境・モデル定義が混ざらないことが重要。persistSetting の第 5 引数は世代チェック用の関数。
  it('uses the selected workspace registry without loading primary environment', async () => {
    const { app, persistSetting } = makeQualifiedApp({
      workspaceCwd: '/selected-workspace',
    });
    vi.mocked(loadSettings).mockImplementation(
      (workspace) =>
        ({
          merged: workspace === '/selected-workspace' ? { modelProviders } : {},
          user: { settings: {} },
          workspace: { settings: {} },
          forScope: vi.fn().mockReturnValue({ settings: {} }),
        }) as never,
    );
    const response = await request(app)
      .post('/workspaces/primary/settings')
      .send({
        key: 'fastModel',
        scope: 'workspace',
        value: route,
      });
    expect(response.status).toBe(200);
    expect(persistSetting).toHaveBeenCalledWith(
      '/selected-workspace',
      SettingScope.Workspace,
      'fastModel',
      pinned,
      expect.any(Function),
    );
    expect(loadSettings).toHaveBeenCalledWith('/selected-workspace', {
      skipLoadEnvironment: true,
      skipWorkspaceSettings: false,
      workspaceTrusted: true,
    });
  });

  // 【補足】設定済みモデルに存在しない（古い）ルート ID は解決できず 500 になり、保存も通知もしないことを検証する。
  it('does not persist an unavailable ACP route', async () => {
    const { app, persistSetting, broadcastSettingsChanged } = makeApp();
    const response = await request(app).post('/workspace/settings').send({
      key: 'fastModel',
      scope: 'workspace',
      value: 'qwen-route:v1:stale',
    });
    expect(response.status).toBe(500);
    expect(persistSetting).not.toHaveBeenCalled();
    expect(broadcastSettingsChanged).not.toHaveBeenCalled();
  });
});

// 【補足】プライマリ用ルート（registerWorkspaceSettingsRoutes）を登録したテスト用アプリを作る。
// - userSettings / workspaceSettings を渡すと、本物のマージ規則を真似た merged を組み立てて loadSettings に返させる
// - persistSetting / syncImageModel / updateSessionWorkflow / updateSiblingSessionWorkflows /
//   broadcastSettingsChanged は vi.fn() で、呼び出しを検証する
// - captureGenerationAssertion: 書き込み前に世代（ワークスペースの入れ替え）を確認する関数を差し込む口
// - afterPersist: 保存直後に任意の処理（例: 世代を閉じる）を割り込ませる口
// - imageSyncStatus: 画像モデル同期の結果（applied / deferred / failed）
function makeApp(
  overrides: {
    captureGenerationAssertion?: () => (() => void) | undefined;
    afterPersist?: () => void;
    imageSyncStatus?: 'applied' | 'deferred' | 'failed';
    userSettings?: Record<string, unknown>;
    workspaceSettings?: Record<string, unknown>;
  } = {},
) {
  const app = express();
  app.use(express.json());

  // The route derives the live Session Workflow value from the post-write
  // merged settings, so tests that exercise it seed the scopes `loadSettings`
  // should report. Only applied when seeded, so tests that install their own
  // `loadSettings` mock after makeApp() keep control of it.
  //
  // 日本語
  // ルートは書き込み後のマージ済み設定から稼働中の Session Workflow の値を導出するので、それを試すテストは
  // `loadSettings` が返すべき各スコープの値を事前に用意（seed）する。用意したときだけ適用するので、
  // makeApp() の後で独自の `loadSettings` モックを設定するテストはその制御を保てる。
  // 【補足】structuredClone はディープコピー。テスト側のオブジェクトを書き換えても影響しないようにする。
  if (overrides.userSettings || overrides.workspaceSettings) {
    const user = structuredClone(overrides.userSettings ?? {});
    const workspace = structuredClone(overrides.workspaceSettings ?? {});
    // Mirror the real merge: a workspace value for a restricted key — either
    // list — is stripped before merging, though the raw workspace scope is
    // still reported under `workspace`.
    //
    // 日本語
    // 本物のマージを再現する: 制限付きキー（ルート直下・セクション内のどちらのリストでも）の
    // ワークスペース値はマージ前に取り除かれるが、生のワークスペーススコープの値は `workspace` に残して報告される。
    const mergeableWorkspace = structuredClone(workspace);
    for (const key of WORKSPACE_RESTRICTED_ROOT_SETTINGS) {
      delete (mergeableWorkspace as Record<string, unknown>)[key];
    }
    for (const { section, key } of WORKSPACE_RESTRICTED_SETTINGS) {
      const sectionValue = mergeableWorkspace[section];
      if (sectionValue && typeof sectionValue === 'object')
        delete (sectionValue as Record<string, unknown>)[key];
    }
    // Mirror the real precedence (workspace over user), merging one level deep
    // so sibling keys under `experimental` are not lost.
    // 本物の優先順位（user よりワークスペースが優先）を再現する。1 階層だけ深くマージし、
    // `experimental` 配下の兄弟キーが失われないようにする。
    const merged: Record<string, unknown> = { ...user };
    for (const [key, value] of Object.entries(mergeableWorkspace)) {
      const base = merged[key];
      merged[key] =
        base &&
        typeof base === 'object' &&
        !Array.isArray(base) &&
        value &&
        typeof value === 'object' &&
        !Array.isArray(value)
          ? { ...(base as object), ...(value as object) }
          : value;
    }
    vi.mocked(loadSettings).mockReturnValue({
      merged,
      user: { settings: user },
      workspace: { settings: workspace },
      forScope: vi.fn().mockReturnValue({ settings: {} }),
    } as never);
  }

  const persistSetting = vi.fn(async () => {
    overrides.afterPersist?.();
  });
  const syncImageModel = vi
    .fn()
    .mockResolvedValue({ status: overrides.imageSyncStatus ?? 'applied' });
  const updateSessionWorkflow = vi.fn().mockResolvedValue(undefined);
  const broadcastSettingsChanged = vi.fn();
  const updateSiblingSessionWorkflows = vi.fn().mockResolvedValue(undefined);

  registerWorkspaceSettingsRoutes(app, {
    boundWorkspace: '/workspace',
    mutate: () => (_req, _res, next) => next(),
    safeBody: (req) =>
      req.body && typeof req.body === 'object' ? req.body : {},
    persistSetting,
    syncImageModel,
    updateSessionWorkflow,
    updateSiblingSessionWorkflows,
    broadcastSettingsChanged,
    parseAndValidateClientId: () => undefined,
    captureGenerationAssertion: overrides.captureGenerationAssertion,
    includeLiveVoice: true,
  });

  return {
    app,
    persistSetting,
    syncImageModel,
    updateSessionWorkflow,
    updateSiblingSessionWorkflows,
    broadcastSettingsChanged,
  };
}

/** Minimal registry for the workspace-qualified routes: one active, trusted entry. （workspace-qualified ルート用の最小限のレジストリ: active で信頼済みのエントリ 1 件） */
// 【補足】セレクター 'primary' は overrides.workspaceCwd（既定 /workspace）、'secondary' は /selected-workspace に
// 解決され、それ以外は未知（undefined）。オプション:
// - ssh: リモート（SSH）ワークスペースとして扱う（ローカルファイル前提の操作が拒否されるかの検証用）
// - trusted: 信頼済みかどうか
// - invokeWorkspaceCommand: ブリッジ経由で ACP 子プロセスへコマンドを送る関数の差し替え
// ランタイムの workspaceService.reloadModelProviders はモデルプロバイダー設定変更時の再読込を記録する。
function makeQualifiedApp(
  overrides: {
    ssh?: boolean;
    trusted?: boolean;
    workspaceCwd?: string;
    invokeWorkspaceCommand?: (
      method: string,
      params: Record<string, unknown>,
    ) => Promise<unknown>;
  } = {},
) {
  const app = express();
  app.use(express.json());
  const reloadModelProviders = vi.fn().mockResolvedValue({ status: 'applied' });
  const persistSetting = vi.fn(async () => {});
  const persistSettings = vi.fn().mockResolvedValue(undefined);
  const invokeWorkspaceCommand =
    overrides.invokeWorkspaceCommand ?? vi.fn().mockResolvedValue(undefined);
  const publishWorkspaceEvent = vi.fn();
  const invalidateServeFeaturesCache = vi.fn();
  const entryFor = (workspaceCwd: string) => ({
    state: 'active',
    current: {
      runtime: {
        trusted: overrides.trusted ?? true,
        workspaceCwd,
        routeFileSystemFactory: overrides.ssh
          ? {
              sshWorkspace: { host: 'host', directory: '/srv/project' },
            }
          : {},
        bridge: {
          invokeWorkspaceCommand,
          publishWorkspaceEvent,
        },
        workspaceService: { reloadModelProviders },
        generationGuard: undefined,
      },
    },
  });
  const registry = {
    getEntryByWorkspaceId: (selector: string) =>
      selector === 'primary'
        ? entryFor(overrides.workspaceCwd ?? '/workspace')
        : selector === 'secondary'
          ? entryFor('/selected-workspace')
          : undefined,
  };

  registerWorkspaceQualifiedSettingsRoutes(app, {
    mutate: () => (_req, _res, next) => next(),
    safeBody: (req) =>
      req.body && typeof req.body === 'object' ? req.body : {},
    persistSetting,
    persistSettings,
    workspaceRegistry: registry as unknown as Parameters<
      typeof registerWorkspaceQualifiedSettingsRoutes
    >[1]['workspaceRegistry'],
    invalidateServeFeaturesCache,
  });

  return {
    app,
    reloadModelProviders,
    persistSetting,
    persistSettings,
    invokeWorkspaceCommand,
    publishWorkspaceEvent,
    invalidateServeFeaturesCache,
  };
}

// 【補足】`experimental.mods`（Mods 機能のフラグ）がプライマリ・qualified どちらのルートでも
// GET で公開され、POST で書き込める（persistSetting が 1 回呼ばれる）ことを検証する。
// Web Shell がそのセッション描画を担うため、Web Shell から設定できる必要がある。
describe('Mods settings', () => {
  it.each([
    { route: '/workspace/settings', scope: 'user', qualified: false },
    {
      route: '/workspaces/primary/settings',
      scope: 'workspace',
      qualified: true,
    },
  ])(
    'serves Mods in $route, whose sessions the Web Shell draws',
    async ({ route, scope, qualified }) => {
      const { app, persistSetting } = qualified
        ? makeQualifiedApp()
        : makeApp();

      const read = await request(app).get(route);
      expect(read.status).toBe(200);
      expect(
        read.body.settings.map((setting: { key: string }) => setting.key),
      ).toContain('experimental.mods');

      const write = await request(app).post(route).send({
        scope,
        key: 'experimental.mods',
        value: true,
      });
      expect(write.status).toBe(200);
      expect(persistSetting).toHaveBeenCalledTimes(1);
    },
  );
});

describe('POST /workspace/settings', () => {
  // 【補足】Session Workflow を変更すると、稼働中セッションへ新しい実効値（true）が push されることを検証する。
  it('updates live sessions when Session Workflow changes', async () => {
    // Seeded as the post-write state: the route reads back the effective value.
    // 書き込み後の状態として用意する: ルートは実効値を読み戻す。
    const { app, updateSessionWorkflow } = makeApp({
      workspaceSettings: { experimental: { sessionWorkflow: true } },
    });

    const res = await request(app).post('/workspace/settings').send({
      scope: 'workspace',
      key: 'experimental.sessionWorkflow',
      value: true,
    });

    expect(res.status).toBe(200);
    expect(updateSessionWorkflow).toHaveBeenCalledWith(true);
  });

  it('still broadcasts when the live Session Workflow push fails after persist', async () => {
    // The persist succeeded (the file now carries the new value) but the
    // push to live sessions failed with a generic transport error (bridge
    // channel closed, push timeout — anything that is not
    // SessionNotFoundError). The requester gets the 500, but every other
    // observer must still hear about the disk change instead of staying
    // stale until the next write or daemon restart.
    //
    // 日本語
    // 保存は成功した（ファイルは新しい値を持つ）が、稼働中セッションへの push が一般的な通信エラー
    // （ブリッジのチャネル切断、push タイムアウトなど SessionNotFoundError 以外のもの）で失敗したケース。
    // 要求者には 500 を返すが、他の購読者にはディスク上の変更を通知しなければならない。
    // そうしないと次の書き込みかデーモン再起動まで古い値のままになる。
    const {
      app,
      updateSessionWorkflow,
      broadcastSettingsChanged,
      persistSetting,
    } = makeApp({
      workspaceSettings: { experimental: { sessionWorkflow: true } },
    });
    updateSessionWorkflow.mockRejectedValueOnce(new Error('channel closed'));

    const res = await request(app).post('/workspace/settings').send({
      scope: 'workspace',
      key: 'experimental.sessionWorkflow',
      value: true,
    });

    expect(res.status).toBe(500);
    expect(res.body).toMatchObject({ code: 'runtime_update_error' });
    expect(persistSetting).toHaveBeenCalledTimes(1);
    expect(updateSessionWorkflow).toHaveBeenCalledWith(true);
    expect(broadcastSettingsChanged).toHaveBeenCalledWith(
      'experimental.sessionWorkflow',
      true,
      'workspace',
      undefined,
    );
  });

  // 【補足】user スコープの書き込みでプライマリへの push が失敗しても、兄弟ワークスペースへの展開
  // （updateSiblingSessionWorkflows）は実行されることを検証する（他ワークスペースを古い値のまま残さない）。
  it('still fans out a user write when the primary live push fails', async () => {
    const { app, updateSessionWorkflow, updateSiblingSessionWorkflows } =
      makeApp({
        workspaceSettings: { experimental: { sessionWorkflow: true } },
      });
    updateSessionWorkflow.mockRejectedValueOnce(new Error('channel closed'));

    const res = await request(app).post('/workspace/settings').send({
      scope: 'user',
      key: 'experimental.sessionWorkflow',
      value: true,
    });

    expect(res.status).toBe(500);
    expect(updateSiblingSessionWorkflows).toHaveBeenCalledOnce();
  });

  it('applies the effective value when a user write is shadowed by workspace', async () => {
    // A user-scoped write persists to the user file but stays shadowed by the
    // workspace value, so live sessions must keep following the merged value.
    // user スコープの書き込みは user ファイルに保存されるが、ワークスペースの値に覆い隠されたままなので、
    // 稼働中セッションはマージ後の値に従い続けなければならない。
    // 【補足】つまり書き込んだ false ではなく、実効値 true を push することを検証している。
    const { app, updateSessionWorkflow, persistSetting } = makeApp({
      workspaceSettings: { experimental: { sessionWorkflow: true } },
    });

    const res = await request(app).post('/workspace/settings').send({
      scope: 'user',
      key: 'experimental.sessionWorkflow',
      value: false,
    });

    expect(res.status).toBe(200);
    expect(persistSetting).toHaveBeenCalled();
    expect(updateSessionWorkflow).toHaveBeenCalledWith(true);
    expect(updateSessionWorkflow).not.toHaveBeenCalledWith(false);
  });

  it('fans a user-scope Session Workflow write out to sibling workspaces', async () => {
    // A user-scope write lands in the global user file and flips the gate
    // for every workspace; the route must fan the re-derivation out to the
    // non-primary runtimes after the primary push succeeds.
    // user スコープの書き込みはグローバルな user ファイルに入り、すべてのワークスペースのゲートを切り替える。
    // ルートはプライマリへの push 成功後、非プライマリのランタイムへ再導出を展開（fan out）しなければならない。
    const { app, updateSiblingSessionWorkflows } = makeApp({
      workspaceSettings: { experimental: { sessionWorkflow: true } },
    });

    const res = await request(app).post('/workspace/settings').send({
      scope: 'user',
      key: 'experimental.sessionWorkflow',
      value: true,
    });

    expect(res.status).toBe(200);
    expect(updateSiblingSessionWorkflows).toHaveBeenCalledTimes(1);
  });

  it('does not fan out a workspace-scope Session Workflow write', async () => {
    // A workspace-scope write only touches this workspace's file; siblings
    // keep their own value, so no fan-out may fire.
    // workspace スコープの書き込みはこのワークスペースのファイルにしか触れない。兄弟は自分の値を保つので、
    // 展開を発火させてはならない。
    const { app, updateSiblingSessionWorkflows } = makeApp({
      workspaceSettings: { experimental: { sessionWorkflow: true } },
    });

    const res = await request(app).post('/workspace/settings').send({
      scope: 'workspace',
      key: 'experimental.sessionWorkflow',
      value: true,
    });

    expect(res.status).toBe(200);
    expect(updateSiblingSessionWorkflows).not.toHaveBeenCalled();
  });

  it('holds a second Session Workflow write until the first write finished its live push', async () => {
    // The daemon-side settings lock only covers the persist; the readback +
    // live push happen after it. The route must serialize the whole
    // persist → readback → push critical section per workspace, otherwise a
    // second write's persist + push can overtake the first write's push and
    // live sessions end on a value that contradicts the file.
    //
    // 日本語
    // デーモン側の設定ロックは保存（persist）だけを守り、読み戻しと live push はその後に行われる。
    // ルートはワークスペースごとに「保存 → 読み戻し → push」のクリティカルセクション全体を直列化しなければならない。
    // そうしないと 2 つ目の書き込みの保存と push が 1 つ目の push を追い越し、稼働中セッションが
    // ファイルと矛盾する値で終わってしまう。
    // 【補足】手順: diskValue をディスクの代わりにし（getter で毎回最新値を返す）、1 回目の push を
    // firstPushBlocked で止めたまま 2 回目の要求を送り、50ms 待っても 2 回目の保存が始まらないことを確認する。
    // その後 1 回目を解放し、保存・push の順序が要求順（false → true）になることを確かめる。
    const app = express();
    app.use(express.json());

    let diskValue = false;
    vi.mocked(loadSettings).mockImplementation(
      () =>
        ({
          get merged() {
            return { experimental: { sessionWorkflow: diskValue } };
          },
          user: { settings: {} },
          workspace: { settings: {} },
          forScope: vi.fn().mockReturnValue({ settings: {} }),
        }) as never,
    );

    let releaseFirstPush: (() => void) | undefined;
    const firstPushBlocked = new Promise<void>((resolve) => {
      releaseFirstPush = resolve;
    });
    const persistedValues: boolean[] = [];
    const persistSetting = vi.fn(
      async (
        _workspace: string,
        _scope: SettingScope,
        _key: string,
        value: unknown,
      ) => {
        persistedValues.push(value === true);
        diskValue = value === true;
      },
    );
    const pushedValues: boolean[] = [];
    const updateSessionWorkflow = vi.fn(async (enabled: boolean) => {
      if (pushedValues.length === 0) {
        // Hold the first live push; the second write must not be able to
        // start its persist while this push is still in flight.
        // 1 回目の live push を保留する。この push が進行中の間、2 回目の書き込みは保存を開始できてはならない。
        await firstPushBlocked;
      }
      pushedValues.push(enabled);
    });

    registerWorkspaceSettingsRoutes(app, {
      boundWorkspace: '/workspace',
      mutate: () => (_req, _res, next) => next(),
      safeBody: (req) =>
        req.body && typeof req.body === 'object' ? req.body : {},
      persistSetting,
      updateSessionWorkflow,
      broadcastSettingsChanged: vi.fn(),
      parseAndValidateClientId: () => undefined,
    });

    // supertest requests are lazy until consumed; `.then()` both starts the
    // request and yields a plain promise we can await later.
    // supertest のリクエストは消費されるまで送信されない（遅延実行）。`.then()` はリクエストを開始させると同時に、
    // 後で await できる普通の Promise を返す。
    const first = request(app)
      .post('/workspace/settings')
      .send({
        scope: 'workspace',
        key: 'experimental.sessionWorkflow',
        value: false,
      })
      .then((res) => res);
    await vi.waitFor(() =>
      expect(updateSessionWorkflow).toHaveBeenCalledTimes(1),
    );

    const second = request(app)
      .post('/workspace/settings')
      .send({
        scope: 'workspace',
        key: 'experimental.sessionWorkflow',
        value: true,
      })
      .then((res) => res);
    // Give the second request time to reach the route handler. Without the
    // write-chain it would persist (and push) right here, overtaking the
    // first write's in-flight push.
    // 2 回目のリクエストがルートハンドラーに到達する時間を与える。書き込みチェーンが無ければここで保存（と push）が
    // 行われ、1 回目の進行中の push を追い越してしまう。
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(persistSetting).toHaveBeenCalledTimes(1);

    releaseFirstPush!();
    const [firstRes, secondRes] = await Promise.all([first, second]);
    expect(firstRes.status).toBe(200);
    expect(secondRes.status).toBe(200);

    // Persists, readbacks, and pushes all serialized in request order: each
    // push carries its own post-write effective value and the final disk
    // state (true) is the final pushed state.
    // 保存・読み戻し・push はすべて要求順に直列化される: 各 push はその書き込み直後の実効値を運び、
    // 最終的なディスクの状態（true）が最後に push された状態と一致する。
    expect(persistedValues).toEqual([false, true]);
    expect(pushedValues).toEqual([false, true]);
    expect(diskValue).toBe(true);
  });

  // 【補足】Live 音声のショートカット（experimental.liveVoice.shortcut）は Live 機能自身が管理する
  // user グローバルな設定（LIVE_MANAGED_SETTINGS）。GET では user 値（Command+E）を実効値・既定値として返し、
  // ワークスペース値（Command+W）は報告しないこと、汎用の POST からは user/workspace どちらも
  // 400 live_managed_setting で書き込めないことを検証する。
  it('exposes the Live shortcut as user-global and rejects generic writes', async () => {
    vi.mocked(loadSettings).mockReturnValue({
      merged: { experimental: { liveVoice: { shortcut: 'Command+W' } } },
      user: {
        settings: {
          experimental: {
            liveVoice: { enabled: true, shortcut: 'Command+E' },
          },
        },
      },
      workspace: {
        settings: {
          experimental: { liveVoice: { shortcut: 'Command+W' } },
        },
      },
      forScope: vi.fn().mockReturnValue({ settings: {} }),
    } as never);
    const { app, persistSetting } = makeApp();

    const read = await request(app).get('/workspace/settings');
    const shortcut = read.body.settings.find(
      (setting: { key?: string }) =>
        setting.key === 'experimental.liveVoice.shortcut',
    );
    expect(shortcut).toMatchObject({
      requiresRestart: false,
      default: 'Command+E',
      values: { effective: 'Command+E', user: 'Command+E' },
    });
    expect(shortcut.values.workspace).toBeUndefined();

    for (const scope of ['user', 'workspace']) {
      const write = await request(app).post('/workspace/settings').send({
        scope,
        key: 'experimental.liveVoice.shortcut',
        value: 'Command+K',
      });
      expect(write.status).toBe(400);
      expect(write.body.code).toBe('live_managed_setting');
    }
    expect(persistSetting).not.toHaveBeenCalled();
  });

  // 【補足】includeLiveVoice: true の構成では、Live が無効でもその設定項目（enabled / shortcut）が
  // GET の一覧に含まれ、Web Shell から有効化できることを検証する。
  it('exposes disabled Live setup settings on the supported WebShell surface', async () => {
    const { app } = makeApp();

    const read = await request(app).get('/workspace/settings');

    expect(
      read.body.settings.map((setting: { key?: string }) => setting.key),
    ).toEqual(
      expect.arrayContaining([
        'experimental.liveVoice.enabled',
        'experimental.liveVoice.shortcut',
      ]),
    );
  });

  // 【補足】保存直後にランタイムの世代が閉じた（ワークスペースが入れ替わった）場合、世代チェック関数が
  // WorkspaceGenerationClosedError を投げ、503 workspace_runtime_unavailable を返して通知しないことを検証する。
  // captureGenerationAssertion は「書き込み開始時の世代を捕まえ、後で同じ世代か確認する関数」を返す。
  it('returns 503 without broadcasting when the runtime closes after persist', async () => {
    let generationOpen = true;
    const { app, broadcastSettingsChanged } = makeApp({
      captureGenerationAssertion: () => () => {
        if (!generationOpen) throw new WorkspaceGenerationClosedError();
      },
      afterPersist: () => {
        generationOpen = false;
      },
    });

    const res = await request(app).post('/workspace/settings').send({
      scope: 'user',
      key: 'general.cleanupPeriodDays',
      value: 7,
    });

    expect(res.status).toBe(503);
    expect(res.body.code).toBe('workspace_runtime_unavailable');
    expect(broadcastSettingsChanged).not.toHaveBeenCalled();
  });

  // 【補足】値の検証。セッション掃除の保持日数（general.cleanupPeriodDays）に負数は 400 invalid_value で拒否する。
  it('rejects negative general.cleanupPeriodDays values', async () => {
    const { app, persistSetting, broadcastSettingsChanged } = makeApp();

    for (const value of [-1, -5]) {
      const res = await request(app).post('/workspace/settings').send({
        scope: 'workspace',
        key: 'general.cleanupPeriodDays',
        value,
      });

      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({
        code: 'invalid_value',
        error: 'Value must be >= 0',
      });
    }

    expect(persistSetting).not.toHaveBeenCalled();
    expect(broadcastSettingsChanged).not.toHaveBeenCalled();
  });

  // 【補足】境界値 0 と通常値 30 は受理され、応答（requiresRestart: true を含む）・保存・通知が行われることを検証する。
  it.each([0, 30])('accepts general.cleanupPeriodDays=%s', async (value) => {
    const { app, persistSetting, broadcastSettingsChanged } = makeApp();

    const res = await request(app).post('/workspace/settings').send({
      scope: 'workspace',
      key: 'general.cleanupPeriodDays',
      value,
    });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      key: 'general.cleanupPeriodDays',
      scope: 'workspace',
      value,
      requiresRestart: true,
    });
    expect(persistSetting).toHaveBeenCalledWith(
      '/workspace',
      expect.any(String),
      'general.cleanupPeriodDays',
      value,
    );
    expect(broadcastSettingsChanged).toHaveBeenCalledWith(
      'general.cleanupPeriodDays',
      value,
      'workspace',
      undefined,
    );
  });

  // 【補足】scope: 'user' が SettingScope.User に対応付けられ、ユーザー設定ファイルへ保存されることを検証する。
  it('persists to the user scope (~/.qwen/settings.json)', async () => {
    const { app, persistSetting, broadcastSettingsChanged } = makeApp();

    const res = await request(app).post('/workspace/settings').send({
      scope: 'user',
      key: 'general.cleanupPeriodDays',
      value: 7,
    });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      key: 'general.cleanupPeriodDays',
      scope: 'user',
      value: 7,
    });
    // 'user' must map to SettingScope.User ('User') so the value lands in
    // ~/.qwen/settings.json rather than the workspace file.
    // 'user' は SettingScope.User（'User'）に対応付けられなければならない。そうすれば値はワークスペースのファイルではなく
    // ~/.qwen/settings.json に保存される。
    expect(persistSetting).toHaveBeenCalledWith(
      '/workspace',
      'User',
      'general.cleanupPeriodDays',
      7,
    );
    expect(broadcastSettingsChanged).toHaveBeenCalledWith(
      'general.cleanupPeriodDays',
      7,
      'user',
      undefined,
    );
  });

  // 【補足】'system' など workspace/user 以外のスコープは 400 invalid_scope で拒否する（システム設定は API から書かせない）。
  it('rejects scopes other than workspace/user', async () => {
    const { app, persistSetting } = makeApp();

    const res = await request(app).post('/workspace/settings').send({
      scope: 'system',
      key: 'general.cleanupPeriodDays',
      value: 7,
    });

    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ code: 'invalid_scope' });
    expect(persistSetting).not.toHaveBeenCalled();
  });

  // R8-1: `stripWorkspaceRestrictedSettings` drops these before every merge, so
  // a workspace-scope write persists a committable dead entry into the repo's
  // .qwen/settings.json and answers 200 + requiresRestart while the feature
  // never turns on. The TUI dialog already filters them; the API did not.
  //
  // 日本語
  // R8-1（レビュー指摘番号）: `stripWorkspaceRestrictedSettings` はマージのたびにこれらのキーを取り除くので、
  // workspace スコープの書き込みはリポジトリの .qwen/settings.json に（コミットされうる）無意味なエントリを保存し、
  // 200 + requiresRestart を返すのに機能は決して有効にならない。TUI のダイアログは既にこれらを除外していたが、
  // API はしていなかった。
  // 【補足】ワークスペースから無視されるキーは 400 workspace_restricted_setting で拒否することを検証する。
  // 信頼していないリポジトリが設定ファイル経由で機能を勝手に有効化できないよう制限されているキー群。
  it.each([
    ['tools.workflowsEnabled', true],
    ['general.displayLanguage', 'zh-CN'],
  ])('rejects the workspace-restricted setting %s', async (key, value) => {
    const { app, persistSetting } = makeApp();

    const res = await request(app).post('/workspace/settings').send({
      scope: 'workspace',
      key,
      value,
    });

    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ code: 'workspace_restricted_setting' });
    expect(persistSetting).not.toHaveBeenCalled();
  });

  it('rejects a root-level workspace-restricted key at workspace scope', async () => {
    // `advisorModel` is served to the Web Shell, whose model panel persists to
    // the scope of the active settings tab, so it reaches this route; its
    // Workspace value is stripped on merge, since the root list has no section
    // to flatten into WORKSPACE_RESTRICTED_SETTING_KEYS.
    //
    // 日本語
    // `advisorModel` は Web Shell に提供され、そのモデルパネルは開いている設定タブのスコープに保存するので、
    // このルートに到達する。ルート直下の制限リストには WORKSPACE_RESTRICTED_SETTING_KEYS へ平坦化する
    // セクションが無いが、そのワークスペース値はマージ時に取り除かれる。
    // 【補足】workspace スコープは 400、同じ値でも user スコープなら 200 で保存されることを検証する。
    const { app, persistSetting } = makeApp();

    const workspace = await request(app).post('/workspace/settings').send({
      scope: 'workspace',
      key: 'advisorModel',
      value: 'openai:configured-test-model',
    });

    expect(workspace.status).toBe(400);
    expect(workspace.body).toMatchObject({
      code: 'workspace_restricted_setting',
    });
    expect(persistSetting).not.toHaveBeenCalled();

    const user = await request(app).post('/workspace/settings').send({
      scope: 'user',
      key: 'advisorModel',
      value: 'openai:configured-test-model',
    });

    expect(user.status).toBe(200);
    expect(persistSetting).toHaveBeenCalled();
  });

  it('still accepts the same key at user scope', async () => {
    // User scope honors the setting — the guard must not reach beyond
    // workspace scope, or this PR's whole enablement path dies with it.
    // user スコープはこの設定を尊重する — ガードが workspace スコープ以外に及んではならない。
    // さもないとこの PR の有効化経路そのものが使えなくなる。
    const { app, persistSetting } = makeApp();

    const res = await request(app).post('/workspace/settings').send({
      scope: 'user',
      key: 'tools.workflowsEnabled',
      value: true,
    });

    expect(res.status).toBe(200);
    expect(persistSetting).toHaveBeenCalled();
  });

  it('serves visionBridgeTimeoutMs to the Web Shell and writes it at workspace scope', async () => {
    // showInDialog: false; Web Shell's /model --vision --timeout writes it.
    // showInDialog: false だが、Web Shell の /model --vision --timeout がこれを書き込む。
    // 【補足】TUI ダイアログ非表示のキーでも WEB_SHELL_SETTINGS 経由で公開され、workspace スコープに保存できることを検証する。
    const { app, persistSetting } = makeApp();

    const list = await request(app).get('/workspace/settings');
    expect(
      list.body.settings.some(
        (setting: { key: string }) => setting.key === 'visionBridgeTimeoutMs',
      ),
    ).toBe(true);

    const res = await request(app).post('/workspace/settings').send({
      scope: 'workspace',
      key: 'visionBridgeTimeoutMs',
      value: 60_000,
    });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ requiresRestart: true });
    expect(persistSetting).toHaveBeenCalledWith(
      '/workspace',
      SettingScope.Workspace,
      'visionBridgeTimeoutMs',
      60_000,
    );
  });

  it('serves serve.maxSessions to the Web Shell and writes it at user scope only', async () => {
    // The key is showInDialog: false, so WEB_SHELL_SETTINGS is what puts it in
    // the panel; the workspace restriction still refuses a workspace write.
    // このキーは showInDialog: false なので、パネルに載せているのは WEB_SHELL_SETTINGS。
    // それでもワークスペース制限により workspace スコープへの書き込みは拒否される。
    const { app, persistSetting } = makeApp();

    const list = await request(app).get('/workspace/settings');
    expect(list.status).toBe(200);
    expect(
      list.body.settings.some(
        (setting: { key: string }) => setting.key === 'serve.maxSessions',
      ),
    ).toBe(true);

    const workspace = await request(app)
      .post('/workspace/settings')
      .send({ scope: 'workspace', key: 'serve.maxSessions', value: 64 });
    expect(workspace.status).toBe(400);
    expect(workspace.body).toMatchObject({
      code: 'workspace_restricted_setting',
    });
    expect(persistSetting).not.toHaveBeenCalled();

    const user = await request(app)
      .post('/workspace/settings')
      .send({ scope: 'user', key: 'serve.maxSessions', value: 64 });
    expect(user.status).toBe(200);
    expect(user.body).toMatchObject({ requiresRestart: true });
    expect(persistSetting).toHaveBeenCalled();
  });

  // 【補足】プラグインの運用者向けオプション（pluginConfigs）を workspace スコープで書き込もうとすると 400 になり、
  // 保存されないことを検証する（リポジトリ側から運用者設定を注入させない）。
  it('refuses workspace pluginConfigs without persisting operator options', async () => {
    const { app, persistSetting } = makeApp();
    const response = await request(app)
      .post('/workspace/settings')
      .send({
        scope: 'workspace',
        key: 'pluginConfigs',
        value: { example: { options: { greeting: 'injected' } } },
      });
    expect(response.status).toBe(400);
    expect(persistSetting).not.toHaveBeenCalled();
  });

  describe('aux-model selector credential scrubbing', () => {
    // visionModel / imageModel / advisorModel / fastModel persist as
    // `authType:id\0baseUrl`; a userinfo-bearing baseUrl is a credential and
    // must never leave this route verbatim.
    // visionModel / imageModel / advisorModel / fastModel は `authType:id\0baseUrl` 形式で保存される。
    // userinfo（user:password@）を含む baseUrl は認証情報なので、このルートからそのまま外に出してはならない。
    // 【補足】AUX_VALUE は認証情報入りの保存値、SCRUBBED はそれを取り除いた公開用の値。
    const AUX_VALUE = 'openai:vm\0https://user:sk-secret@host.example/v1';
    const SCRUBBED = 'openai:vm\0https://host.example/v1';

    // 【補足】GET の応答で 4 つの補助モデルキーすべての実効値が SCRUBBED になり、
    // 応答全体のどこにも 'sk-secret' が含まれないことを検証する。
    it('redacts userinfo from aux-model selectors served by GET /workspace/settings', async () => {
      const { app } = makeApp({
        userSettings: {
          visionModel: AUX_VALUE,
          imageModel: AUX_VALUE,
          advisorModel: AUX_VALUE,
          fastModel: AUX_VALUE,
        },
      });

      const res = await request(app).get('/workspace/settings');

      expect(res.status).toBe(200);
      expect(JSON.stringify(res.body)).not.toContain('sk-secret');
      const byKey = new Map<string, { values: { effective: unknown } }>(
        res.body.settings.map(
          (s: { key: string; values: { effective: unknown } }) => [s.key, s],
        ),
      );
      for (const key of [
        'visionModel',
        'imageModel',
        'advisorModel',
        'fastModel',
      ]) {
        expect(byKey.get(key)?.values.effective).toBe(SCRUBBED);
      }
    });

    // 【補足】POST では生の値（AUX_VALUE）をそのまま保存し、応答と通知には SCRUBBED を使うことを検証する。
    it('persists the raw selector but answers and broadcasts the scrubbed value', async () => {
      const { app, persistSetting, broadcastSettingsChanged } = makeApp();

      const res = await request(app).post('/workspace/settings').send({
        scope: 'user',
        key: 'imageModel',
        value: AUX_VALUE,
      });

      expect(res.status).toBe(200);
      // Persistence keeps the raw selector: the suffix is the endpoint
      // disambiguator runtime routing resolves against.
      // 保存は生のセレクターのまま: 接尾部はランタイムのルーティングが解決に使うエンドポイントの識別子だから。
      expect(persistSetting).toHaveBeenCalledWith(
        '/workspace',
        expect.anything(),
        'imageModel',
        AUX_VALUE,
      );
      expect(JSON.stringify(res.body)).not.toContain('sk-secret');
      expect(res.body.value).toBe(SCRUBBED);
      expect(broadcastSettingsChanged).toHaveBeenCalledWith(
        'imageModel',
        SCRUBBED,
        'user',
        undefined,
      );
    });

    // 【補足】認証情報を含まない値は加工されず、そのまま返されることを検証する（余計な正規化をしない）。
    it('serves a clean aux-model selector byte-identically', async () => {
      const { app } = makeApp({
        userSettings: { visionModel: SCRUBBED },
      });

      const res = await request(app).get('/workspace/settings');

      expect(res.status).toBe(200);
      const descriptor = res.body.settings.find(
        (s: { key: string }) => s.key === 'visionModel',
      );
      expect(descriptor?.values.effective).toBe(SCRUBBED);
    });
  });

  it('rejects a security-sensitive key even at user scope', async () => {
    // Enabling user-scope writes must not expose SECURITY_SENSITIVE_SETTINGS
    // (e.g. tools.approvalMode) — getAllowedKeys() filters them out regardless
    // of scope. Guards against a future allowlist change leaking them.
    // user スコープの書き込みを有効にしても SECURITY_SENSITIVE_SETTINGS（例: tools.approvalMode）を
    // 公開してはならない — getAllowedKeys() はスコープに関係なくそれらを除外する。将来の許可リスト変更で
    // 漏れるのを防ぐためのテスト。
    // 【補足】承認モードを 'yolo'（全ツール自動承認）にする操作をブラウザから許すと危険なため。
    const { app, persistSetting } = makeApp();

    const res = await request(app).post('/workspace/settings').send({
      scope: 'user',
      key: 'tools.approvalMode',
      value: 'yolo',
    });

    expect(res.status).toBe(400);
    // 'disallowed_key' (recognized but blocked), not 'invalid_key' (unknown).
    // 'invalid_key'（未知のキー）ではなく 'disallowed_key'（認識はしているがブロック）であること。
    expect(res.body).toMatchObject({ code: 'disallowed_key' });
    expect(persistSetting).not.toHaveBeenCalled();
  });

  it.each(['ui.mouseTracking', 'ui.showScrollbar', 'ui.showToolCallArgs'])(
    'rejects a TUI-only key (%s) that has no effect in the web shell',
    async (key) => {
      // These keys are read only inside the ink TUI (mouseTracking also
      // requires a TTY), so exposing them here would be dead toggles in serve
      // mode. They are filtered out via TUI_ONLY_SETTINGS even though they
      // declare showInDialog: true.
      // これらのキーは ink の TUI 内でしか読まれない（mouseTracking は TTY も必要）ので、ここで公開すると
      // serve モードでは効果のないトグルになる。showInDialog: true を宣言していても TUI_ONLY_SETTINGS で除外される。
      const { app, persistSetting } = makeApp();

      const res = await request(app).post('/workspace/settings').send({
        scope: 'user',
        key,
        value: false,
      });

      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({ code: 'disallowed_key' });
      expect(persistSetting).not.toHaveBeenCalled();
    },
  );

  // 【補足】出力言語（general.outputLanguage）は読み取り専用で公開される。GET では実効値と、
  // スキーマに無い言語候補（OUTPUT_LANGUAGE_OPTIONS、値は 'Chinese' 等のフルネーム）を返し、
  // POST での書き込みは 400 disallowed_key になることを検証する。
  it('serves general.outputLanguage read-only for host display', async () => {
    const { app, persistSetting } = makeApp({
      userSettings: { general: { outputLanguage: '中文' } },
    });

    const read = await request(app).get('/workspace/settings');
    expect(read.status).toBe(200);
    const descriptor = read.body.settings.find(
      (setting: { key?: string }) => setting.key === 'general.outputLanguage',
    );
    expect(descriptor?.values.effective).toBe('中文');
    expect(descriptor?.options).toEqual(
      expect.arrayContaining([
        { value: 'Chinese', label: '中文 (Chinese)' },
        { value: 'English', label: 'English' },
      ]),
    );
    // Suggestions carry the full names the command persists, not locale codes.
    // 候補はロケールコードではなく、コマンドが保存するフルネームを持つ。
    expect(
      (descriptor?.options ?? []).map(
        (option: { value: string }) => option.value,
      ),
    ).not.toContain('zh');

    // Persisting this key alone would leave output-language.md and running
    // sessions stale, so the language command stays the only write path.
    // このキーだけを保存すると output-language.md や実行中のセッションが古いままになるので、
    // 言語コマンドが唯一の書き込み経路であり続ける。
    const write = await request(app).post('/workspace/settings').send({
      scope: 'user',
      key: 'general.outputLanguage',
      value: 'English',
    });
    expect(write.status).toBe(400);
    expect(write.body).toMatchObject({ code: 'disallowed_key' });
    expect(persistSetting).not.toHaveBeenCalled();
  });

  it.each(['ui.brand', 'ui.brand.name', 'ui.brand.logoPath'])(
    'keeps the web shell brand (%s) off the settings surface',
    async (key) => {
      // Brand is deployment configuration served by `GET /brand` from the
      // system and user layers only. Exposing it here would make it writable
      // from any connected browser, and would report a merged effective value
      // that includes the workspace layer `GET /brand` deliberately excludes.
      // ブランドは `GET /brand` がシステム層とユーザー層だけから提供するデプロイ設定。ここで公開すると、接続した
      // 任意のブラウザから書き込めるようになり、`GET /brand` が意図的に除外しているワークスペース層を含んだ
      // マージ済みの実効値を報告してしまう。
      // 【補足】GET 一覧に含まれず、POST は 400 disallowed_key になることを検証する。
      const { app, persistSetting } = makeApp();

      const read = await request(app).get('/workspace/settings');
      expect(
        read.body.settings.map((setting: { key?: string }) => setting.key),
      ).not.toContain(key);

      const res = await request(app).post('/workspace/settings').send({
        scope: 'user',
        key,
        value: 'QiuQiu Code',
      });
      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({ code: 'disallowed_key' });
      expect(persistSetting).not.toHaveBeenCalled();
    },
  );

  // 【補足】MCP マネージャー（Web Shell の MCP サーバー管理画面）向けに、mcpServers を workspace / user
  // どちらのスコープでも書き込め、requiresRestart: false で応答・保存されることを検証する。
  it.each(['workspace', 'user'] as const)(
    'accepts %s mcpServers for the MCP manager',
    async (scope) => {
      const { app, persistSetting, broadcastSettingsChanged } = makeApp();
      const value = {
        filesystem: {
          command: 'npx',
          args: ['-y', '@modelcontextprotocol/server-filesystem'],
        },
      };

      const res = await request(app).post('/workspace/settings').send({
        scope,
        key: 'mcpServers',
        value,
      });

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        key: 'mcpServers',
        scope,
        value,
        requiresRestart: false,
      });
      expect(persistSetting).toHaveBeenCalledWith(
        '/workspace',
        expect.any(String),
        'mcpServers',
        value,
      );
      expect(broadcastSettingsChanged).toHaveBeenCalledWith(
        'mcpServers',
        value,
        scope,
        undefined,
      );
    },
  );

  // 【補足】mcpServerMutation（operation: 'set'）付きの書き込みは mcpServers 全体を置き換えず、
  // 既存の定義（docs）を残したまま指定名（new）の 1 件だけを追加して保存することを検証する。
  // 複数のクライアントが同時に別々のサーバーを追加しても互いの変更を消さないための仕組み。
  it('atomically adds one MCP server without replacing existing servers', async () => {
    const existing = { docs: { command: 'docs-server' } };
    vi.mocked(loadSettings).mockReturnValue({
      merged: { mcpServers: existing },
      user: { settings: {} },
      workspace: { settings: { mcpServers: existing } },
      forScope: vi.fn().mockReturnValue({
        settings: { mcpServers: existing },
      }),
    } as never);
    const { app, persistSetting } = makeApp();

    const res = await request(app)
      .post('/workspace/settings')
      .send({
        scope: 'workspace',
        key: 'mcpServers',
        value: { command: 'new-server' },
        mcpServerMutation: { operation: 'set', name: 'new' },
      });

    expect(res.status).toBe(200);
    expect(persistSetting).toHaveBeenCalledWith(
      '/workspace',
      expect.any(String),
      'mcpServers',
      {
        docs: { command: 'docs-server' },
        new: { command: 'new-server' },
      },
    );
  });

  // 【補足】operation: 'remove' では指定名（docs）だけを削除し、他（keep）は残すことを検証する。
  // value は無視される（ここでは空オブジェクト）。
  it('atomically removes only the named MCP server', async () => {
    const existing = {
      docs: { command: 'docs-server' },
      keep: { command: 'keep-server' },
    };
    vi.mocked(loadSettings).mockReturnValue({
      merged: { mcpServers: existing },
      user: { settings: {} },
      workspace: { settings: { mcpServers: existing } },
      forScope: vi.fn().mockReturnValue({
        settings: { mcpServers: existing },
      }),
    } as never);
    const { app, persistSetting } = makeApp();

    const res = await request(app)
      .post('/workspace/settings')
      .send({
        scope: 'workspace',
        key: 'mcpServers',
        value: {},
        mcpServerMutation: { operation: 'remove', name: 'docs' },
      });

    expect(res.status).toBe(200);
    expect(persistSetting).toHaveBeenCalledWith(
      '/workspace',
      expect.any(String),
      'mcpServers',
      { keep: { command: 'keep-server' } },
    );
  });

  // 【補足】MCP サーバー定義の秘密値（env、headers、oauth.clientSecret）の往復を検証する。
  // 1. GET では秘密値が '__redacted__' に伏せられ、元の値は応答に含まれない
  // 2. その伏せ字のままの値を POST で送り返すと、保存時に既存の実際の秘密値へ復元される（existing と同じ値で保存）
  // 3. POST の応答・通知にも秘密値は含まれない
  // UI が GET → 編集 → POST と往復しても秘密値が '__redacted__' で上書きされて消えないことが重要。
  it('redacts MCP secrets in reads and restores them on writes', async () => {
    const existing = {
      secure: {
        command: 'node',
        env: { API_TOKEN: 'env-secret' },
        headers: { Authorization: 'Bearer header-secret' },
        oauth: { clientId: 'client', clientSecret: 'oauth-secret' },
      },
    };
    vi.mocked(loadSettings).mockReturnValue({
      merged: { mcpServers: existing },
      user: { settings: {} },
      workspace: { settings: { mcpServers: existing } },
      forScope: vi.fn().mockReturnValue({
        settings: { mcpServers: existing },
      }),
    } as never);
    const { app, persistSetting, broadcastSettingsChanged } = makeApp();

    const read = await request(app).get('/workspace/settings');
    expect(read.status).toBe(200);
    expect(JSON.stringify(read.body)).not.toContain('env-secret');
    expect(JSON.stringify(read.body)).not.toContain('header-secret');
    expect(JSON.stringify(read.body)).not.toContain('oauth-secret');
    expect(JSON.stringify(read.body)).toContain('__redacted__');

    const redacted = read.body.settings.find(
      (setting: { key?: string }) => setting.key === 'mcpServers',
    ).values.workspace;
    const write = await request(app).post('/workspace/settings').send({
      scope: 'workspace',
      key: 'mcpServers',
      value: redacted,
    });

    expect(write.status).toBe(200);
    expect(JSON.stringify(write.body)).not.toContain('env-secret');
    expect(persistSetting).toHaveBeenCalledWith(
      '/workspace',
      'Workspace',
      'mcpServers',
      existing,
    );
    expect(JSON.stringify(broadcastSettingsChanged.mock.calls)).not.toContain(
      'env-secret',
    );
  });

  // 【補足】セッション要約（recap）を出すまでの離席時間しきい値は 1 以上が必要で、0 や負数は
  // 400 invalid_value で拒否し、保存も通知もしないことを検証する。
  it('rejects non-positive general.sessionRecapAwayThresholdMinutes values', async () => {
    const { app, persistSetting, broadcastSettingsChanged } = makeApp();

    for (const value of [0, -1]) {
      const res = await request(app).post('/workspace/settings').send({
        scope: 'workspace',
        key: 'general.sessionRecapAwayThresholdMinutes',
        value,
      });

      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({
        code: 'invalid_value',
        error: 'Value must be >= 1',
      });
    }

    expect(persistSetting).not.toHaveBeenCalled();
    expect(broadcastSettingsChanged).not.toHaveBeenCalled();
  });

  // 【補足】境界値 1 と通常値 5 は受理され、再起動不要（requiresRestart: false）として保存・通知されることを検証する。
  it.each([1, 5])(
    'accepts general.sessionRecapAwayThresholdMinutes=%s',
    async (value) => {
      const { app, persistSetting, broadcastSettingsChanged } = makeApp();

      const res = await request(app).post('/workspace/settings').send({
        scope: 'workspace',
        key: 'general.sessionRecapAwayThresholdMinutes',
        value,
      });

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        key: 'general.sessionRecapAwayThresholdMinutes',
        scope: 'workspace',
        value,
        requiresRestart: false,
      });
      expect(persistSetting).toHaveBeenCalledWith(
        '/workspace',
        expect.any(String),
        'general.sessionRecapAwayThresholdMinutes',
        value,
      );
      expect(broadcastSettingsChanged).toHaveBeenCalledWith(
        'general.sessionRecapAwayThresholdMinutes',
        value,
        'workspace',
        undefined,
      );
    },
  );
});

describe('POST /workspaces/:workspace/settings', () => {
  // R8-1, second call site: the qualified route accepts workspace scope only,
  // so without the guard it is the easier of the two paths to write a dead
  // entry through. Fixing the sibling route does not fix this one.
  //
  // 日本語
  // R8-1 の 2 つ目の呼び出し箇所: qualified ルートは workspace スコープしか受け付けないので、ガードが無ければ
  // 2 つの経路のうちこちらの方が無意味なエントリを書き込みやすい。兄弟ルートを直してもこちらは直らない。
  it('rejects a workspace-restricted key', async () => {
    const { app, persistSetting } = makeQualifiedApp();

    const res = await request(app).post('/workspaces/primary/settings').send({
      scope: 'workspace',
      key: 'tools.workflowsEnabled',
      value: true,
    });

    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ code: 'workspace_restricted_setting' });
    expect(persistSetting).not.toHaveBeenCalled();
  });

  it('still publishes settings_changed when the live Session Workflow push fails after persist', async () => {
    // Same contract as the legacy route: the on-disk value changed, so the
    // qualified route must invalidate the serve-features cache and publish
    // settings_changed even though the requester got the push-failure 500.
    //
    // 日本語
    // 旧ルートと同じ契約: ディスク上の値は変わったので、要求者が push 失敗の 500 を受け取ったとしても、
    // qualified ルートは serve-features キャッシュを無効化し、settings_changed を配信しなければならない。
    // 【補足】qualified ルートでは live push を bridge.invokeWorkspaceCommand() で ACP 子プロセスへ
    // 'qwen/control/workspace/session-workflow' コマンドとして送る。ここではそれを reject させて失敗を再現する。
    vi.mocked(loadSettings).mockReturnValue({
      merged: { experimental: { sessionWorkflow: true } },
      user: { settings: {} },
      workspace: { settings: {} },
      forScope: vi.fn().mockReturnValue({ settings: {} }),
    } as never);
    const {
      app,
      persistSetting,
      invokeWorkspaceCommand,
      publishWorkspaceEvent,
      invalidateServeFeaturesCache,
    } = makeQualifiedApp({
      invokeWorkspaceCommand: vi
        .fn()
        .mockRejectedValue(new Error('bridge channel closed')),
    });

    const res = await request(app).post('/workspaces/primary/settings').send({
      scope: 'workspace',
      key: 'experimental.sessionWorkflow',
      value: true,
    });

    expect(res.status).toBe(500);
    expect(res.body).toMatchObject({ code: 'runtime_update_error' });
    expect(persistSetting).toHaveBeenCalledTimes(1);
    expect(invokeWorkspaceCommand).toHaveBeenCalledWith(
      'qwen/control/workspace/session-workflow',
      { enabled: true },
    );
    expect(invalidateServeFeaturesCache).toHaveBeenCalledTimes(1);
    expect(publishWorkspaceEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'settings_changed',
        data: {
          key: 'experimental.sessionWorkflow',
          value: true,
          scope: 'workspace',
        },
      }),
    );
  });
});

// 【補足】vision-bridge ルート（画像を理解できないモデル向けに、別の視覚モデルで画像を説明させる機能の設定）の
// テスト群。visionModel と visionBridgeTimeoutMs の 2 キーを 1 回の書き込みでまとめて保存する。
describe('POST /workspaces/:workspace/settings/vision-bridge', () => {
  const route = '/workspaces/secondary/settings/vision-bridge';

  // 【補足】2 キーが persistSettings（複数キー一括保存）で 1 回だけ、選択ワークスペース（/selected-workspace）の
  // workspace スコープに保存されること（単一キー用 persistSetting は使わない）、応答は timeout 側の情報になること、
  // settings_changed が 2 件配信され、visionModel の値からは認証情報（user:secret@）が除かれることを検証する。
  it('commits both settings to the selected workspace in one write', async () => {
    const { app, persistSetting, persistSettings, publishWorkspaceEvent } =
      makeQualifiedApp();
    const model = 'openai:qwen-vl\0https://user:secret@vision.example/v1';
    const result = await request(app)
      .post(route)
      .send({ model, timeoutMs: 60_000 });

    expect(result.status).toBe(200);
    expect(result.body).toEqual({
      key: 'visionBridgeTimeoutMs',
      scope: 'workspace',
      value: 60_000,
      requiresRestart: true,
    });
    expect(persistSetting).not.toHaveBeenCalled();
    expect(persistSettings).toHaveBeenCalledExactlyOnceWith(
      '/selected-workspace',
      [
        { scope: SettingScope.Workspace, key: 'visionModel', value: model },
        {
          scope: SettingScope.Workspace,
          key: 'visionBridgeTimeoutMs',
          value: 60_000,
        },
      ],
      expect.any(Function),
    );
    expect(publishWorkspaceEvent.mock.calls).toEqual([
      [
        {
          type: 'settings_changed',
          data: {
            key: 'visionModel',
            value: 'openai:qwen-vl\0https://vision.example/v1',
            scope: 'workspace',
          },
        },
      ],
      [
        {
          type: 'settings_changed',
          data: {
            key: 'visionBridgeTimeoutMs',
            value: 60_000,
            scope: 'workspace',
          },
        },
      ],
    ]);
  });

  // 【補足】入力検証の網羅テスト。タイムアウト・モデルの欠落、オプション風の文字列（'--global' 等、
  // コマンドライン引数として解釈されうる値）、認証種別だけでモデル名が無い値、長すぎるモデル名（1025 文字）、
  // 0 や 32bit 符号付き整数の上限を超えるタイムアウトは、いずれも 400 invalid_value になり、
  // 何も保存・配信しないことを検証する（片方だけ保存される中途半端な状態を作らない）。
  it.each([
    ['missing timeout', { model: 'qwen-vl' }],
    ['missing model', { timeoutMs: 60_000 }],
    ['option as model', { model: '--global', timeoutMs: 60_000 }],
    ['missing model after auth type', { model: 'openai:', timeoutMs: 60_000 }],
    ['trailing option separator', { model: 'qwen-vl  --', timeoutMs: 60_000 }],
    ['option after auth type', { model: 'openai:--global', timeoutMs: 60_000 }],
    ['model too long', { model: 'm'.repeat(1_025), timeoutMs: 60_000 }],
    ['zero timeout', { model: 'qwen-vl', timeoutMs: 0 }],
    ['timeout too large', { model: 'qwen-vl', timeoutMs: 2_147_483_648 }],
  ])(
    'rejects an invalid pair without any writes (%s)',
    async (_scenario, body) => {
      const { app, persistSetting, persistSettings, publishWorkspaceEvent } =
        makeQualifiedApp();
      const result = await request(app).post(route).send(body);

      expect(result.status).toBe(400);
      expect(result.body).toMatchObject({ code: 'invalid_value' });
      expect(persistSetting).not.toHaveBeenCalled();
      expect(persistSettings).not.toHaveBeenCalled();
      expect(publishWorkspaceEvent).not.toHaveBeenCalled();
    },
  );

  // 【補足】未信頼ワークスペースは保存前に 403 untrusted_workspace で拒否されることを検証する。
  it('refuses an untrusted workspace before persisting', async () => {
    const { app, persistSettings } = makeQualifiedApp({ trusted: false });
    const result = await request(app)
      .post(route)
      .send({ model: 'qwen-vl', timeoutMs: 60_000 });

    expect(result.status).toBe(403);
    expect(result.body).toMatchObject({ code: 'untrusted_workspace' });
    expect(persistSettings).not.toHaveBeenCalled();
  });

  // 【補足】一括保存中に世代が閉じた（WorkspaceSettingsPartialPersistError の原因が WorkspaceGenerationClosedError）
  // 場合、503 workspace_runtime_unavailable を返し、変更を配信しないことを検証する。
  it('reports a generation closed during the batch commit without broadcasting', async () => {
    const { app, persistSettings, publishWorkspaceEvent } = makeQualifiedApp();
    persistSettings.mockRejectedValue(
      new WorkspaceSettingsPartialPersistError(
        'commit refused',
        [],
        new WorkspaceGenerationClosedError(),
      ),
    );
    const result = await request(app)
      .post(route)
      .send({ model: 'qwen-vl', timeoutMs: 60_000 });

    expect(result.status).toBe(503);
    expect(result.body).toMatchObject({
      code: 'workspace_runtime_unavailable',
    });
    expect(publishWorkspaceEvent).not.toHaveBeenCalled();
  });
});

// 【補足】画像生成モデル（imageModel）の書き込み後に、稼働中ランタイムへ設定を同期する処理のテスト群。
describe('image model settings', () => {
  // 【補足】実際に書き込んだスコープ（User / Workspace）を syncImageModel に渡すこと、
  // および保存（persistSetting）の後に同期が呼ばれる順序（mock.invocationCallOrder で比較）を検証する。
  it.each(['user', 'workspace'])(
    'syncs the actual %s write scope after persistence',
    async (scope) => {
      const { app, persistSetting, syncImageModel } = makeApp();
      const value = 'openai:image-01\0https://images.example/v1';
      const response = await request(app)
        .post('/workspace/settings')
        .send({ scope, key: 'imageModel', value });
      expect(response.status).toBe(200);
      expect(response.body).toMatchObject({ value, requiresRestart: false });
      expect(syncImageModel).toHaveBeenCalledWith(
        scope === 'user' ? 'User' : 'Workspace',
      );
      expect(persistSetting.mock.invocationCallOrder[0]).toBeLessThan(
        syncImageModel.mock.invocationCallOrder[0]!,
      );
    },
  );
  // 【補足】保存は成功したが実行時同期が失敗した場合、200 のまま requiresRestart: true を返し
  // （再起動すれば反映される）、通知は行うことを検証する。
  it('reports a required restart when persistence succeeds but runtime sync fails', async () => {
    const { app, broadcastSettingsChanged } = makeApp({
      imageSyncStatus: 'failed',
    });
    const response = await request(app)
      .post('/workspace/settings')
      .send({ scope: 'workspace', key: 'imageModel', value: '' });
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({ value: '', requiresRestart: true });
    expect(broadcastSettingsChanged).toHaveBeenCalledWith(
      'imageModel',
      '',
      'workspace',
      undefined,
    );
  });
});

// 【補足】qualified ルートで imageModel を書き込むと、解決されたランタイムの
// workspaceService.reloadModelProviders() だけが 1 回呼ばれ（ルート名と cwd を引数に）、
// 成功時は requiresRestart: false になることを検証する。
it('refreshes only the resolved runtime for a qualified image model write', async () => {
  const { app, reloadModelProviders } = makeQualifiedApp();
  const response = await request(app)
    .post('/workspaces/primary/settings')
    .send({ scope: 'workspace', key: 'imageModel', value: '' });
  expect(response.status).toBe(200);
  expect(response.body.requiresRestart).toBe(false);
  expect(reloadModelProviders).toHaveBeenCalledExactlyOnceWith({
    route: 'POST /workspaces/:workspace/settings imageModel',
    workspaceCwd: '/workspace',
  });
});

// 【補足】qualified ルートでの再読込結果ごとの応答を検証する（どの場合も保存は 1 回行われる）。
// - 'closed'（世代が閉じた）→ 503 workspace_runtime_unavailable
// - 'deferred'（後で反映予定）→ 200, requiresRestart: false
// - 'failed' / 'rejected'（同期失敗・例外）→ 200, requiresRestart: true
it.each(['failed', 'deferred', 'rejected', 'closed'] as const)(
  'reports a qualified image runtime sync outcome: %s',
  async (status) => {
    const { app, reloadModelProviders, persistSetting } = makeQualifiedApp();
    if (status === 'closed' || status === 'rejected') {
      reloadModelProviders.mockRejectedValueOnce(
        status === 'closed'
          ? new WorkspaceGenerationClosedError()
          : new Error('sync unavailable'),
      );
    } else {
      reloadModelProviders.mockResolvedValueOnce({ status });
    }
    const response = await request(app)
      .post('/workspaces/primary/settings')
      .send({ scope: 'workspace', key: 'imageModel', value: '' });
    expect(persistSetting).toHaveBeenCalledOnce();
    expect(response.status).toBe(status === 'closed' ? 503 : 200);
    if (status === 'closed')
      expect(response.body.code).toBe('workspace_runtime_unavailable');
    else expect(response.body.requiresRestart).toBe(status !== 'deferred');
  },
);

// The web shell settings panel (`packages/web-shell/client`) hides rows behind
// the stable public aliases in client/settings.ts, while the served key set
// drifts whenever the schema gains a showInDialog key — omni.enabled shipped
// days without an alias (#11975). Compare the live route output against the
// alias table so the next missing alias reddens CI instead of shipping.
//
// 日本語
// Web Shell の設定パネル（`packages/web-shell/client`）は、client/settings.ts の安定した公開エイリアスの裏に
// 行を隠しているが、提供されるキー集合はスキーマに showInDialog のキーが増えるたびにずれる —
// omni.enabled はエイリアス無しで数日間出荷されてしまった（#11975）。実際のルート出力とエイリアス表を比較し、
// 次にエイリアスが欠けたときは出荷前に CI を赤くする。
// 【補足】Web Shell のソースは import せずテキストとして読み、正規表現で定数定義を抜き出す。
describe('web-shell settings alias drift', () => {
  const webShellClientDir = join(
    dirname(fileURLToPath(import.meta.url)),
    '../../../../web-shell/client',
  );

  // 【補足】ソース中の `const <name> = new Set([...])` を探し、中の `//` 行コメントを除いてから
  // シングルクォートの文字列リテラルをすべて集めた Set を返す。見つからなければ例外。
  function parseKeySet(source: string, name: string): Set<string> {
    const match = source.match(
      new RegExp(`const ${name} = new Set\\(\\[([\\s\\S]*?)\\]\\)`),
    );
    if (!match) throw new Error(`${name} not found`);
    return new Set(
      [...match[1].replace(/\/\/[^\n]*/g, '').matchAll(/'([^']+)'/g)].map(
        (m) => m[1]!,
      ),
    );
  }

  // 【補足】手順:
  // 1. GET /workspace/settings で提供されるキー一覧を得る
  // 2. SettingsMessage.tsx の HIDDEN_SETTING_KEYS / LIVE_SETTING_KEYS を除き、パネルに描画される行（rendered）を求める
  // 3. settings.ts の SETTING_KEYS（エイリアス → 設定キーの表）から値側のキー（aliased）を集める
  // 4. aliased に重複が無く、rendered と aliased が過不足なく一致することを検証する
  it('aliases every rendered row and serves every published alias', async () => {
    const { app } = makeApp();
    const res = await request(app).get('/workspace/settings');
    expect(res.status).toBe(200);
    const servedKeys = (res.body.settings as Array<{ key: string }>).map(
      (setting) => setting.key,
    );

    // The panel drops HIDDEN/LIVE keys before rendering; parse both sets from
    // the component so a change on either side is caught here.
    // パネルは描画前に HIDDEN/LIVE のキーを落とす。どちら側の変更もここで検出できるよう、両方の集合を
    // コンポーネントのソースから解析する。
    const panelSource = readFileSync(
      join(webShellClientDir, 'components/messages/SettingsMessage.tsx'),
      'utf8',
    );
    const hidden = parseKeySet(panelSource, 'HIDDEN_SETTING_KEYS');
    const live = parseKeySet(panelSource, 'LIVE_SETTING_KEYS');
    const rendered = servedKeys.filter(
      (key) => !hidden.has(key) && !live.has(key),
    );

    const aliasSource = readFileSync(
      join(webShellClientDir, 'settings.ts'),
      'utf8',
    );
    const table = aliasSource.match(
      /const SETTING_KEYS = \{([\s\S]*?)\} as const/,
    );
    if (!table) throw new Error('SETTING_KEYS not found in settings.ts');
    const aliased = [...table[1].matchAll(/'[^']+':\s*'([^']+)'/g)].map(
      (m) => m[1]!,
    );

    // A second stable ID for one control is invisible to the two membership
    // checks below, and once published it cannot be removed without breaking
    // a host that adopted it.
    // 1 つのコントロールに 2 つ目の安定 ID があっても、下の 2 つの所属チェックでは見えない。そして一度公開すると、
    // それを採用したホストを壊さずに削除することはできない（そのため重複をここで禁止する）。
    expect(aliased.length).toBe(new Set(aliased).size);
    expect(rendered.filter((key) => !aliased.includes(key))).toEqual([]);
    expect(aliased.filter((key) => !rendered.includes(key))).toEqual([]);
  });
  // 【補足】SSH（リモート）ワークスペースでは Session Workflow の値を保存して settings_changed を配信するが、
  // 稼働中セッションへの live push（invokeWorkspaceCommand）は行わず 200 を返すことを検証する。
  // リモートではワークフロー制御が無効なため、push を試みて unsupported_operation で失敗させないようにしている。
  // 【補足】このテストは describe 名（alias drift）とは無関係の内容だが、同じ describe 内に置かれている。
  it('persists SSH workflow defaults without pushing disabled workflow controls to live sessions', async () => {
    const {
      app,
      persistSetting,
      invokeWorkspaceCommand,
      publishWorkspaceEvent,
    } = makeQualifiedApp({
      ssh: true,
      invokeWorkspaceCommand: vi
        .fn()
        .mockRejectedValue(new Error('unsupported_operation')),
    });
    const response = await request(app)
      .post('/workspaces/primary/settings')
      .send({
        scope: 'workspace',
        key: 'experimental.sessionWorkflow',
        value: true,
      });
    expect(response.status).toBe(200);
    expect(persistSetting).toHaveBeenCalledOnce();
    expect(invokeWorkspaceCommand).not.toHaveBeenCalled();
    expect(publishWorkspaceEvent).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'settings_changed' }),
    );
  });
});

// 【補足】廃止されたローディング中の一言（loading phrase / witty phrase）設定が、設定ファイルに値が残っていても
// プライマリ・qualified どちらの GET にも現れず、書き込みも 400 で拒否されることを検証するテスト群。
describe('Removed loading phrase settings', () => {
  it('omits deprecated loading phrase keys from GET /workspace/settings', async () => {
    const { app } = makeApp({
      userSettings: {
        ui: {
          accessibility: { enableLoadingPhrases: true },
          customWittyPhrases: ['legacy'],
        },
      },
    });
    const response = await request(app).get('/workspace/settings');
    expect(response.status).toBe(200);
    const keys = response.body.settings.map(
      (setting: { key: string }) => setting.key,
    );
    expect(keys).not.toContain('ui.accessibility.enableLoadingPhrases');
    expect(keys).not.toContain('ui.customWittyPhrases');
  });

  it('omits deprecated loading phrase keys from the qualified workspace route', async () => {
    const { app } = makeQualifiedApp();
    vi.mocked(loadSettings).mockImplementation(
      () =>
        ({
          merged: {
            ui: {
              accessibility: { enableLoadingPhrases: true },
              customWittyPhrases: ['legacy'],
            },
          },
          user: { settings: {} },
          workspace: { settings: {} },
          forScope: vi.fn().mockReturnValue({ settings: {} }),
        }) as never,
    );
    const response = await request(app).get('/workspaces/secondary/settings');
    expect(response.status).toBe(200);
    const keys = response.body.settings.map(
      (setting: { key: string }) => setting.key,
    );
    expect(keys).not.toContain('ui.accessibility.enableLoadingPhrases');
    expect(keys).not.toContain('ui.customWittyPhrases');
  });

  it('rejects writes to deprecated loading phrase keys', async () => {
    const { app, persistSetting } = makeApp();
    const response = await request(app).post('/workspace/settings').send({
      scope: 'user',
      key: 'ui.accessibility.enableLoadingPhrases',
      value: true,
    });
    expect(response.status).toBe(400);
    expect(persistSetting).not.toHaveBeenCalled();
  });
});

// 【補足】Web Shell で選択可能な承認モード（approval mode）の許可リスト ui.allowedApprovalModes のテスト群。
// セキュリティに関わるため、ワークスペース（リポジトリ）側からは変更できない制限付きキーになっている。
describe('Web Shell approval mode allowlist settings', () => {
  // 【補足】実効値は user 値（ワークスペースの [] はマージ時に除去される）で、user・workspace の生の値も
  // それぞれ報告されることを検証する。
  it('serves the effective list and its settings scopes', async () => {
    const { app } = makeApp({
      userSettings: { ui: { allowedApprovalModes: ['default', 'auto'] } },
      workspaceSettings: { ui: { allowedApprovalModes: [] } },
    });
    const response = await request(app).get('/workspace/settings');
    expect(response.status).toBe(200);
    expect(
      response.body.settings.find(
        (setting: { key: string }) => setting.key === 'ui.allowedApprovalModes',
      ),
    ).toMatchObject({
      values: {
        effective: ['default', 'auto'],
        user: ['default', 'auto'],
        workspace: [],
      },
    });
  });

  // 【補足】許可リストの workspace スコープへの書き込みは 400 workspace_restricted_setting になることを検証する。
  it('rejects a workspace-scope write of the allowlist', async () => {
    const { app, persistSetting } = makeApp();
    const response = await request(app).post('/workspace/settings').send({
      scope: 'workspace',
      key: 'ui.allowedApprovalModes',
      value: [],
    });
    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({
      code: 'workspace_restricted_setting',
    });
    expect(persistSetting).not.toHaveBeenCalled();
  });

  it('reads the list from the selected runtime rather than primary', async () => {
    // Primary keeps its own cwd, so a route that falls back to it serves the
    // ['yolo'] list instead of the selected workspace's ['default'].
    // プライマリは自分の cwd を保つので、プライマリへフォールバックするルートは、選択ワークスペースの
    // ['default'] ではなく ['yolo'] のリストを返してしまう。
    const { app } = makeQualifiedApp();
    vi.mocked(loadSettings).mockImplementation(
      (cwd) =>
        ({
          merged: {
            ui: {
              allowedApprovalModes:
                cwd === '/selected-workspace' ? ['default'] : ['yolo'],
            },
          },
          user: { settings: {} },
          workspace: { settings: {} },
          forScope: vi.fn().mockReturnValue({ settings: {} }),
        }) as never,
    );
    const response = await request(app).get('/workspaces/secondary/settings');
    expect(response.status).toBe(200);
    expect(
      response.body.settings.find(
        (setting: { key: string }) => setting.key === 'ui.allowedApprovalModes',
      )?.values.effective,
    ).toEqual(['default']);
  });

  // 【補足】ルート直下の制限付きキー（advisorMaxUses）がワークスペースにも設定されていても、実効値は
  // 運用者（user）の値 3 になり、ワークスペースの 9 は生の値として報告されるだけであることを検証する。
  it('serves the operator value for a root-level restricted key set at workspace scope', async () => {
    const { app } = makeApp({
      userSettings: { advisorMaxUses: 3 },
      workspaceSettings: { advisorMaxUses: 9 },
    });
    const response = await request(app).get('/workspace/settings');
    expect(response.status).toBe(200);
    expect(
      response.body.settings.find(
        (setting: { key: string }) => setting.key === 'advisorMaxUses',
      )?.values,
    ).toMatchObject({ effective: 3, user: 3, workspace: 9 });
  });
});

// 【補足】新規セッションを既定で git worktree 上に作るかの設定 worktree.defaultForNewSessions のテスト群。
// 許可リストに含まれること、既定値 true、user/workspace の上書き（workspace 優先）、型検証を確認する。
describe('Web Shell worktree default setting', () => {
  it('is served to Web Shell clients with its default', async () => {
    expect(getAllowedKeys().has('worktree.defaultForNewSessions')).toBe(true);
    const { app } = makeApp();
    const response = await request(app).get('/workspace/settings');
    expect(response.status).toBe(200);
    expect(response.body.settings).toContainEqual(
      expect.objectContaining({
        key: 'worktree.defaultForNewSessions',
        type: 'boolean',
        default: true,
        values: { effective: true },
      }),
    );
  });

  it('serves user/workspace overrides with workspace precedence', async () => {
    const { app } = makeApp({
      userSettings: { worktree: { defaultForNewSessions: true } },
      workspaceSettings: { worktree: { defaultForNewSessions: false } },
    });
    const response = await request(app).get('/workspace/settings');
    expect(response.status).toBe(200);
    expect(response.body.settings).toContainEqual(
      expect.objectContaining({
        key: 'worktree.defaultForNewSessions',
        values: { effective: false, user: true, workspace: false },
      }),
    );
  });

  it.each(['user', 'workspace'] as const)(
    'accepts a %s override',
    async (scope) => {
      const { app, persistSetting, broadcastSettingsChanged } = makeApp();
      const response = await request(app).post('/workspace/settings').send({
        scope,
        key: 'worktree.defaultForNewSessions',
        value: false,
      });
      expect(response.status).toBe(200);
      expect(persistSetting).toHaveBeenCalledWith(
        '/workspace',
        scope === 'user' ? SettingScope.User : SettingScope.Workspace,
        'worktree.defaultForNewSessions',
        false,
      );
      expect(broadcastSettingsChanged).toHaveBeenCalledWith(
        'worktree.defaultForNewSessions',
        false,
        scope,
        undefined,
      );
    },
  );

  it('rejects a non-boolean value', async () => {
    const { app, persistSetting } = makeApp();
    const response = await request(app).post('/workspace/settings').send({
      scope: 'user',
      key: 'worktree.defaultForNewSessions',
      value: 'yes',
    });
    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({ code: 'invalid_value' });
    expect(persistSetting).not.toHaveBeenCalled();
  });
});

// 【補足】保持する worktree の最大数 worktree.maxRetained のテスト群。
describe('Web Shell worktree retention setting', () => {
  // 【補足】整数型・既定値 15 で公開されること、ワークスペースの 0 が falsy（偽値）として無視されず
  // 実効値 0 になることを検証する。
  it('serves its integer default and preserves a workspace zero', async () => {
    const { app } = makeApp({
      userSettings: { worktree: { maxRetained: 15 } },
      workspaceSettings: { worktree: { maxRetained: 0 } },
    });
    const response = await request(app).get('/workspace/settings');
    expect(response.status).toBe(200);
    expect(response.body.settings).toContainEqual(
      expect.objectContaining({
        key: 'worktree.maxRetained',
        type: 'integer',
        default: 15,
        values: { effective: 0, user: 15, workspace: 0 },
      }),
    );
  });

  it.each([
    ['user', 0],
    ['workspace', 1],
  ] as const)('accepts a %s integer override', async (scope, value) => {
    const { app, persistSetting } = makeApp();
    const response = await request(app).post('/workspace/settings').send({
      scope,
      key: 'worktree.maxRetained',
      value,
    });
    expect(response.status).toBe(200);
    expect(persistSetting).toHaveBeenCalledWith(
      '/workspace',
      scope === 'user' ? SettingScope.User : SettingScope.Workspace,
      'worktree.maxRetained',
      value,
    );
  });

  // 【補足】負数・小数・安全な整数の範囲外・文字列・null は 400 で拒否し、保存しないことを検証する。
  it.each([-1, 1.5, Number.MAX_SAFE_INTEGER + 1, '1', null])(
    'rejects invalid retention count %s without persisting it',
    async (value) => {
      const { app, persistSetting } = makeApp();
      const response = await request(app).post('/workspace/settings').send({
        scope: 'workspace',
        key: 'worktree.maxRetained',
        value,
      });
      expect(response.status).toBe(400);
      expect(persistSetting).not.toHaveBeenCalled();
    },
  );
});

// 【補足】worktree を作るディレクトリ worktree.root（リポジトリ相対パス）のテスト群。
// 既定値 '.qwen/worktrees' の公開と、安全なリポジトリ相対パスだけを受理することを検証する。
describe('worktree.root setting', () => {
  it('exposes worktree.root in GET /workspace/settings with default .qwen/worktrees', async () => {
    const { app } = makeApp();
    const response = await request(app).get('/workspace/settings');
    expect(response.status).toBe(200);
    const descriptor = response.body.settings.find(
      (setting: { key: string }) => setting.key === 'worktree.root',
    );
    expect(descriptor).toMatchObject({
      key: 'worktree.root',
      type: 'string',
      default: '.qwen/worktrees',
      values: { effective: '.qwen/worktrees' },
    });
  });

  it.each(['.worktrees', 'tmp/qwen-wt', '.qwen/wt'])(
    'persists valid repository-relative worktree.root %s',
    async (value) => {
      const { app, persistSetting } = makeApp();
      const response = await request(app).post('/workspace/settings').send({
        scope: 'workspace',
        key: 'worktree.root',
        value,
      });
      expect(response.status).toBe(200);
      expect(persistSetting).toHaveBeenCalledWith(
        '/workspace',
        SettingScope.Workspace,
        'worktree.root',
        value,
      );
    },
  );

  // 【補足】拒否されるべき値の一覧: 絶対パス、`..` によるリポジトリ外への脱出（パストラバーサル）、
  // .git 配下や .qwen 自体、カレント（.）や空文字、`~` 展開、Windows ドライブパス、改行を含む値
  // （.gitignore 等への行注入の恐れ【推測】）、文字列以外の型。いずれも 400 で保存しない。
  it.each([
    '/tmp/outside',
    '../escape',
    'a/../../escape',
    '.git',
    '.git/wt',
    '.qwen',
    '.',
    '',
    '~/wt',
    'C:\\wt',
    '.worktrees\n*',
    42,
    null,
  ])(
    'rejects invalid worktree.root %s without persisting it',
    async (value) => {
      const { app, persistSetting } = makeApp();
      const response = await request(app).post('/workspace/settings').send({
        scope: 'workspace',
        key: 'worktree.root',
        value,
      });
      expect(response.status).toBe(400);
      expect(persistSetting).not.toHaveBeenCalled();
    },
  );
});

// 【補足】スキーマに既定値が無い真偽値設定で、「未設定状態から最初に切り替えたときの値」
// （unsetToggleValue）を応答に含めるかどうかのテスト群。
describe('unset boolean settings', () => {
  it('serves the unset toggle value when the schema has no default', async () => {
    const { app } = makeApp();
    const response = await request(app).get('/workspace/settings');
    expect(response.status).toBe(200);
    const descriptor = response.body.settings.find(
      (setting: { key: string }) =>
        setting.key === 'experimental.unifiedAgentLoop',
    );
    // With no stored value and no schema default, a host needs the schema's
    // unset toggle value to know what the first flip means: the setting's
    // per-surface default keeps ACP/headless/TUIs on the shared loop, so the
    // first flip must not read as "off".
    // 保存値もスキーマの既定値も無い場合、ホストは最初の切り替えが何を意味するかを知るためにスキーマの
    // unsetToggleValue を必要とする: この設定は画面（surface）ごとの既定で ACP / headless / TUI を共通ループに
    // 載せているので、最初の切り替えを「オフ」と解釈してはならない。
    expect(descriptor).toMatchObject({
      type: 'boolean',
      unsetToggleValue: true,
      values: {},
    });
    expect(descriptor.default).toBeUndefined();
  });

  // 【補足】スキーマが unsetToggleValue を宣言していないキーでは、応答にそのプロパティ自体を含めないことを検証する。
  it('omits unsetToggleValue when the schema does not declare one', async () => {
    const { app } = makeApp();
    const response = await request(app).get('/workspace/settings');
    expect(response.status).toBe(200);
    const descriptor = response.body.settings.find(
      (setting: { key: string }) =>
        setting.key === 'worktree.defaultForNewSessions',
    );
    expect(descriptor).toBeDefined();
    expect(descriptor).not.toHaveProperty('unsetToggleValue');
  });
});
