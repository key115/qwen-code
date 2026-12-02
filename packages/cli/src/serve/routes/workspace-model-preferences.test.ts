/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// routes/workspace-model-preferences.ts（registerWorkspaceModelPreferencesRoutes）の HTTP 結合テスト。
// GET/PATCH /workspace/model-preferences と /workspaces/:workspace/model-preferences を、
// 一時ディレクトリに置いた本物の settings.json（user / workspace / system / system-defaults）に対して
// supertest で叩き、次を検証する:
// - スコープごとの値（user / workspace / effective / inherited）と由来（sources）の算出、ポリシーロック
// - PATCH によるフィールド単位の削除・JSONC コメント保持・一括（バッチ）の原子性
// - 保存後の再読み込み（ACP 拡張メソッド workspaceReload）と settings_changed イベントの配信先
// - 入力検証エラー（400）、カタログ不一致（409）、読み書き失敗（500）と診断ログの無害化
// ACP ブリッジ・ワークスペースランタイムはモック（createRuntime）、設定の永続化は
// readSettingsSnapshot を使う簡易 persistSettings で代用する（本番は run-qwen-serve.ts が注入）。
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SERVE_CONTROL_EXT_METHODS } from '@qwen-code/acp-bridge/status';
import { getModelPreferenceKey } from '@qwen-code/qwen-code-core/models/model-preferences.js';
import { readSettingsSnapshot } from '../../config/settings.js';
import { SessionNotFoundError } from '../acp-session-bridge.js';
import { parseJsoncObject } from '../../utils/jsonc-editor.js';
import * as stdio from '../../utils/stdioHelpers.js';
import {
  createWorkspaceGenerationGuard,
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import type { WorkspaceSettingsWrites } from '../workspace-service/types.js';
import { registerWorkspaceModelPreferencesRoutes } from './workspace-model-preferences.js';

// 【補足】テスト共通の定数。key / otherKey は core の getModelPreferenceKey() が生成する
// モデル設定キー（"<authType>/<モデル ID>#<endpoint のハッシュ>" 形式）で、settings.json の
// model.preferences のキーとして使われる。chat-a だけが reasoning（effort）対応モデル。
const route = '/workspace/model-preferences';
const endpoint = 'https://provider.example/v1';
const key = getModelPreferenceKey('openai', 'chat-a', endpoint);
const otherKey = getModelPreferenceKey('openai', 'chat-b', endpoint);
const modelProviders = {
  openai: [
    {
      id: 'chat-a',
      baseUrl: endpoint,
      generationConfig: { contextWindowSize: 200000 },
      capabilities: {
        reasoning: {
          profile: 'openai-effort',
          efforts: ['low', 'medium', 'high'],
          defaultEffort: 'medium',
        },
      },
    },
    {
      id: 'chat-b',
      baseUrl: endpoint,
      generationConfig: { contextWindowSize: 200000 },
    },
  ],
};

// 【補足】各テストの beforeEach で作り直す一時ディレクトリと設定ファイルのパス、
// および設定解決に使う環境変数（QWEN_HOME 等で設定ファイルの場所を一時ディレクトリへ向ける）。
let directory: string;
let workspace: string;
let userFile: string;
let workspaceFile: string;
let env: NodeJS.ProcessEnv;

// 【補足】設定スキーマのバージョン（$version: 4）付きで settings.json を書き出すヘルパー。
function writeSettings(file: string, settings: Record<string, unknown>) {
  fs.writeFileSync(file, JSON.stringify({ $version: 4, ...settings }, null, 2));
}

// 【補足】WorkspaceRuntime のモックを作る。ルートが使う部分だけを用意する:
// - generationGuard: 本物（close() でランタイム終了を模擬できる）
// - bridge.invokeWorkspaceCommand: ACP 子プロセスへの workspaceReload 呼び出し（vi.fn で記録）
// - bridge.publishWorkspaceEvent: クライアントへの SSE イベント配信（broadcast として返す）
// - bridge.knownClientIds: X-Qwen-Client-Id の検証用に 'browser' だけを既知とする
// `as unknown as WorkspaceRuntime` は二段キャストで、部分的なオブジェクトを型チェック抜きで
// 完全な型として扱う（Java の強制キャストに近いが、実行時チェックは一切ない）。
function createRuntime(
  workspaceId: string,
  workspaceCwd: string,
  options: Partial<
    Pick<WorkspaceRuntime, 'primary' | 'trusted' | 'provenance'>
  > = {},
) {
  const invokeWorkspaceCommand = vi.fn().mockResolvedValue({
    sessionsRefreshed: [],
    sessionsSkipped: [],
  });
  const broadcast = vi.fn();
  const runtime = {
    workspaceId,
    workspaceCwd,
    primary: false,
    trusted: true,
    ...options,
    generationGuard: createWorkspaceGenerationGuard(),
    bridge: {
      knownClientIds: () => new Set(['browser']),
      invokeWorkspaceCommand,
      publishWorkspaceEvent: broadcast,
    },
    routeFileSystemFactory: {},
  } as unknown as WorkspaceRuntime;
  return { runtime, invokeWorkspaceCommand, broadcast };
}

// 【補足】テスト用 Express アプリを組み立てる。
// - writeError: 指定すると persistSettings が書き込み直前にこの例外を投げる（書き込み失敗の模擬）
// - siblings: プライマリ（'local'）以外に登録するランタイム（ユーザースコープ変更の通知先判定用）
// - runtimeEnvironment: ランタイムごとの環境変数（QWEN_HOME を変えて別ユーザー設定を模擬できる）
// mutate は本番では書き込み系ルートの認可ミドルウェアを返すが、ここでは素通しし、
// 引数（{ strict: true } か）だけを検証に使う。
// persistSettings は本番（run-qwen-serve.ts）同様、ロック内で最新設定を読み直してから
// writes（関数なら現在の設定を渡して書き込み内容を得る）を適用する簡易版。
function makeApp(
  writeError?: Error,
  siblings: WorkspaceRuntime[] = [],
  runtimeEnvironment: (runtime: WorkspaceRuntime) => NodeJS.ProcessEnv = () =>
    env,
) {
  const app = express();
  app.use(express.json());
  const { runtime, broadcast, invokeWorkspaceCommand } = createRuntime(
    'local',
    workspace,
    { primary: true },
  );
  const mutate = vi.fn(
    (_options?: { strict?: boolean }): express.RequestHandler =>
      (_req, _res, next) =>
        next(),
  );
  const persistSettings = vi.fn(
    async (
      cwd: string,
      writes: WorkspaceSettingsWrites,
      assertOpen?: () => void,
      snapshotEnvironment?: Readonly<NodeJS.ProcessEnv>,
    ) => {
      assertOpen?.();
      const fresh = readSettingsSnapshot(cwd, {
        environment: snapshotEnvironment ?? env,
        workspaceTrusted: true,
      });
      if (writeError) throw writeError;
      fresh.setValues(
        typeof writes === 'function' ? writes(fresh) : writes,
        undefined,
        assertOpen,
      );
    },
  );
  registerWorkspaceModelPreferencesRoutes(app, {
    workspaceRegistry: createWorkspaceRegistry([runtime, ...siblings]),
    mutate,
    getEnv: runtimeEnvironment,
    persistSettings,
  });
  return {
    app,
    runtime,
    broadcast,
    invokeWorkspaceCommand,
    mutate,
    persistSettings,
  };
}

// 【補足】各テスト前に一時ディレクトリを作り、ユーザー設定（OpenAI 認証・chat-a 選択・
// モデルプロバイダー定義）を書き込む。system / system-defaults は環境変数でパスだけ指定し、
// 必要なテストでのみ中身を書く。afterEach でディレクトリごと削除し、スパイも元に戻す。
beforeEach(() => {
  directory = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-model-preferences-'));
  workspace = path.join(directory, 'workspace');
  const home = path.join(directory, 'user');
  fs.mkdirSync(home);
  fs.mkdirSync(path.join(workspace, '.qwen'), { recursive: true });
  userFile = path.join(home, 'settings.json');
  workspaceFile = path.join(workspace, '.qwen', 'settings.json');
  env = {
    QWEN_HOME: home,
    QWEN_CODE_SYSTEM_SETTINGS_PATH: path.join(directory, 'system.json'),
    QWEN_CODE_SYSTEM_DEFAULTS_PATH: path.join(
      directory,
      'system-defaults.json',
    ),
    OPENAI_API_KEY: 'test-key',
  };
  writeSettings(userFile, {
    security: { auth: { selectedType: 'openai' } },
    model: { name: 'chat-a' },
    modelProviders,
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(directory, { recursive: true, force: true });
});

// 【補足】モデル別設定 API（GET / PATCH）の全テスト。単数形 /workspace/model-preferences は
// プライマリワークスペース、複数形 /workspaces/:workspace/model-preferences は ID 指定のランタイムを対象にする。
describe('workspace model preferences', () => {
  // 【補足】旧来の設定キー model.reasoningEffort（モデル共通の effort）が、モデル別設定を
  // 継承するときにも「そのスコープで有効な値」として反映されることを検証する。
  // user=high / workspace=low なので、userEffective は high、effective（ワークスペースまで重ねた結果）は low。
  it('keeps the legacy effort from the active scope when inheriting a model preference', async () => {
    writeSettings(userFile, {
      security: { auth: { selectedType: 'openai' } },
      modelProviders,
      model: {
        name: 'chat-a',
        reasoningEffort: 'high',
        preferences: { [key]: { contextWindow: 128000 } },
      },
    });
    writeSettings(workspaceFile, {
      model: { reasoningEffort: 'low' },
    });

    const { app } = makeApp();
    const response = await request(app).get(route);
    expect(response.status).toBe(200);
    const model = response.body.models.find(
      (model: { key: string }) => model.key === key,
    );
    expect(model.values).toMatchObject({
      userEffective: { reasoning: { effort: 'high' } },
      effective: { reasoning: { effort: 'low' } },
      inherited: {
        user: { reasoning: { effort: 'high' } },
        workspace: { reasoning: { effort: 'low' } },
      },
    });
  });

  // 【補足】4 層の設定（system-defaults < user < workspace < system）を重ねたときの
  // values / sources / inheritedSources の算出と、system 設定（管理者ポリシー）で固定された
  // effort を workspace から消そうとすると 403 になり、ファイル・イベントとも変化しないことを検証する。
  // locked: ['effort'] はクライアント UI が編集不可として表示するための情報。
  it('reports effective and inherited fields by scope and rejects a policy-locked edit', async () => {
    writeSettings(env['QWEN_CODE_SYSTEM_DEFAULTS_PATH']!, {
      model: { preferences: { [key]: { contextWindow: 128000 } } },
    });
    writeSettings(env['QWEN_CODE_SYSTEM_SETTINGS_PATH']!, {
      model: { preferences: { [key]: { reasoning: { effort: 'high' } } } },
    });
    writeSettings(userFile, {
      modelProviders,
      model: {
        name: 'chat-a',
        preferences: { [key]: { reasoning: { enabled: true } } },
      },
    });
    writeSettings(workspaceFile, {
      model: { preferences: { [key]: { contextWindow: 96000 } } },
    });

    const { app, broadcast } = makeApp();
    const response = await request(app).get(
      '/workspaces/local/model-preferences',
    );
    expect(response.status).toBe(200);
    const model = response.body.models.find(
      (model: { key: string }) => model.key === key,
    );
    expect(model).toMatchObject({
      locked: ['effort'],
      values: {
        user: { reasoning: { enabled: true } },
        workspace: { contextWindow: 96000 },
        userEffective: {
          contextWindow: 128000,
          reasoning: { enabled: true, effort: 'high' },
        },
        effective: {
          contextWindow: 96000,
          reasoning: { enabled: true, effort: 'high' },
        },
        inherited: {
          user: { contextWindow: 128000 },
          workspace: { contextWindow: 128000 },
        },
      },
      sources: {
        contextWindow: 'workspace',
        enabled: 'user',
        effort: 'system',
      },
      inheritedSources: {
        user: { contextWindow: 'system', enabled: 'model', effort: 'system' },
        workspace: {
          contextWindow: 'system',
          enabled: 'user',
          effort: 'system',
        },
      },
    });

    const before = fs.readFileSync(workspaceFile, 'utf8');
    const result = await request(app)
      .patch(route)
      .send({
        scope: 'workspace',
        changes: [{ key, reasoning: { effort: null } }],
      });
    expect(result.status).toBe(403);
    expect(result.body.error).toBe(
      'This model preference is managed by policy',
    );
    expect(fs.readFileSync(workspaceFile, 'utf8')).toBe(before);
    expect(broadcast).not.toHaveBeenCalled();
  });

  // 【補足】PATCH の null 指定でフィールド単位に削除でき、全フィールドが消えたモデルエントリは
  // キーごと削除されること、他の設定・カタログに無いモデルのエントリ・JSONC のコメント
  // （テンプレート文字列内の "// Retained setting"）が保持されることを検証する。
  // あわせて mutate({ strict: true }) による厳格認可、persistSettings への引数、
  // workspaceReload（modelPreferencesOnly: true）の呼び出し、発信元クライアント ID 付きの
  // settings_changed 配信、GET での読み戻し（contextWindow が user 値へフォールバック）も確認する。
  it('removes individual fields and empty model entries from disk, preserving siblings', async () => {
    const user = parseJsoncObject(fs.readFileSync(userFile, 'utf8'));
    writeSettings(userFile, {
      ...user,
      model: {
        name: 'chat-a',
        preferences: { [key]: { contextWindow: 128000 } },
      },
    });
    fs.writeFileSync(
      workspaceFile,
      `{
  "$version": 4,
  // Retained setting
  "general": { "language": "en" },
  "model": {
    "name": "chat-a",
    "preferences": {
      "${key}": { "contextWindow": 96000, "reasoning": { "enabled": true, "effort": "high" } },
      "${otherKey}": { "contextWindow": 64000 },
      "openai/deleted-model": { "contextWindow": 48000 }
    }
  }
}
`,
    );

    const { app, broadcast, invokeWorkspaceCommand, persistSettings, mutate } =
      makeApp();
    const result = await request(app)
      .patch(route)
      .set('X-Qwen-Client-Id', 'browser')
      .send({
        scope: 'workspace',
        changes: [
          { key, contextWindow: null, reasoning: { effort: null } },
          { key: otherKey, contextWindow: null },
        ],
      });
    expect(result.status).toBe(200);
    expect(mutate).toHaveBeenCalledWith({ strict: true });
    const saved = fs.readFileSync(workspaceFile, 'utf8');
    expect(saved).toContain('// Retained setting');
    expect(parseJsoncObject(saved)).toEqual({
      $version: 4,
      general: { language: 'en' },
      model: {
        name: 'chat-a',
        preferences: {
          [key]: { reasoning: { enabled: true } },
          'openai/deleted-model': { contextWindow: 48000 },
        },
      },
    });
    expect(persistSettings).toHaveBeenCalledWith(
      workspace,
      expect.any(Function),
      expect.any(Function),
      env,
    );
    expect(invokeWorkspaceCommand).toHaveBeenCalledExactlyOnceWith(
      SERVE_CONTROL_EXT_METHODS.workspaceReload,
      { cwd: workspace, modelPreferencesOnly: true },
    );
    expect(broadcast).toHaveBeenCalledExactlyOnceWith({
      type: 'settings_changed',
      data: { key: 'model.preferences', value: undefined, scope: 'workspace' },
      originatorClientId: 'browser',
    });

    const readback = await request(app).get(route);
    expect(readback.status).toBe(200);
    const model = readback.body.models.find(
      (model: { key: string }) => model.key === key,
    );
    expect(model.values.workspace).toEqual({ reasoning: { enabled: true } });
    expect(model.values.effective.contextWindow).toBe(128000);
    expect(model.sources.contextWindow).toBe('user');
    expect(
      readback.body.models.find(
        (model: { key: string }) => model.key === otherKey,
      ).values.workspace,
    ).toEqual({});
  });

  // 【補足】user スコープの変更は同じユーザー設定ディレクトリ（QWEN_HOME）を共有する全ランタイムに
  // 影響するため、通知対象の絞り込みを検証する。
  // - sibling: QWEN_HOME をシンボリックリンク経由の別名にしても実パス比較で「同じ」と判定され通知される
  // - otherHome: 別の QWEN_HOME → 除外 / untrusted: 未信頼 → 除外 / internal: 内部用ランタイム → 除外
  // originatorClientId はリクエストを受けたランタイム（sibling）への配信にだけ付く。
  // sibling の再読み込み結果に sessionsSkipped があっても失敗扱いにならないことも暗に確認している。
  it('refreshes only eligible runtimes sharing the user settings file', async () => {
    const sibling = createRuntime('sibling', path.join(directory, 'sibling'));
    sibling.invokeWorkspaceCommand.mockResolvedValueOnce({
      sessionsRefreshed: [],
      sessionsSkipped: ['busy'],
    });
    const otherHome = createRuntime(
      'other-home',
      path.join(directory, 'other-home'),
    );
    const untrusted = createRuntime(
      'untrusted',
      path.join(directory, 'untrusted'),
      {
        trusted: false,
      },
    );
    const internal = createRuntime(
      'conversations',
      path.join(directory, 'conversations'),
      {
        provenance: 'live-conversation',
      },
    );
    for (const { runtime } of [sibling, otherHome, untrusted, internal]) {
      fs.mkdirSync(runtime.workspaceCwd);
    }
    const sharedHomeAlias = path.join(directory, 'settings-home-alias');
    fs.symlinkSync(env['QWEN_HOME']!, sharedHomeAlias, 'junction');
    const { app, invokeWorkspaceCommand, broadcast } = makeApp(
      undefined,
      [sibling.runtime, otherHome.runtime, untrusted.runtime, internal.runtime],
      (runtime) =>
        runtime === otherHome.runtime
          ? { ...env, QWEN_HOME: path.join(directory, 'different-user') }
          : runtime === sibling.runtime
            ? { ...env, QWEN_HOME: sharedHomeAlias }
            : env,
    );

    const result = await request(app)
      .patch('/workspaces/sibling/model-preferences')
      .set('X-Qwen-Client-Id', 'browser')
      .send({ scope: 'user', changes: [{ key, contextWindow: 128000 }] });

    expect(result.status).toBe(200);
    expect(invokeWorkspaceCommand).toHaveBeenCalledExactlyOnceWith(
      SERVE_CONTROL_EXT_METHODS.workspaceReload,
      { cwd: workspace, modelPreferencesOnly: true },
    );
    expect(sibling.invokeWorkspaceCommand).toHaveBeenCalledExactlyOnceWith(
      SERVE_CONTROL_EXT_METHODS.workspaceReload,
      { cwd: sibling.runtime.workspaceCwd, modelPreferencesOnly: true },
    );
    const event = {
      type: 'settings_changed',
      data: { key: 'model.preferences', value: undefined, scope: 'user' },
    };
    expect(sibling.broadcast).toHaveBeenCalledExactlyOnceWith({
      ...event,
      originatorClientId: 'browser',
    });
    expect(broadcast).toHaveBeenCalledExactlyOnceWith(event);
    for (const excluded of [otherHome, untrusted, internal]) {
      expect(excluded.invokeWorkspaceCommand).not.toHaveBeenCalled();
      expect(excluded.broadcast).not.toHaveBeenCalled();
    }
  });

  // 【補足】ACP 子プロセス（セッション）がまだ無い場合、workspaceReload は SessionNotFoundError に
  // なるが、これは「反映すべき対象が無い」だけなので 200 で成功し、保存とイベント配信は行われる。
  it('persists changes when there is no active ACP child', async () => {
    const { app, invokeWorkspaceCommand, broadcast } = makeApp();
    invokeWorkspaceCommand.mockRejectedValue(
      new SessionNotFoundError('offline'),
    );
    const result = await request(app)
      .patch(route)
      .send({ scope: 'user', changes: [{ key, contextWindow: 128000 }] });
    expect(result.status).toBe(200);
    expect(parseJsoncObject(fs.readFileSync(userFile, 'utf8'))).toMatchObject({
      model: { preferences: { [key]: { contextWindow: 128000 } } },
    });
    expect(broadcast).toHaveBeenCalledOnce();
  });

  // 【補足】自ランタイムの再読み込みが想定外のエラーで失敗した場合でも、設定は保存済みで
  // 他ランタイム（sibling）への再読み込み・イベント配信も行われたうえで、
  // 500 + requiresRestart（デーモン再起動を促す）を返すことを検証する。
  // writeStderrLine はエラーログ出力をテスト出力に出さないためにスパイで黙らせている。
  it('reports a live refresh failure after saving and notifying other runtimes', async () => {
    vi.spyOn(stdio, 'writeStderrLine').mockImplementation(() => {});
    const sibling = createRuntime('sibling', path.join(directory, 'sibling'));
    fs.mkdirSync(sibling.runtime.workspaceCwd);
    const { app, invokeWorkspaceCommand, broadcast } = makeApp(undefined, [
      sibling.runtime,
    ]);
    invokeWorkspaceCommand.mockRejectedValueOnce(new Error('ACP unavailable'));

    const result = await request(app)
      .patch(route)
      .set('X-Qwen-Client-Id', 'browser')
      .send({ scope: 'user', changes: [{ key, contextWindow: 128000 }] });

    expect(result.status).toBe(500);
    expect(result.body).toEqual({
      error:
        'Model preferences were saved. Restart the daemon to finish applying them.',
      code: 'runtime_update_error',
      requiresRestart: true,
    });
    expect(parseJsoncObject(fs.readFileSync(userFile, 'utf8'))).toMatchObject({
      model: { preferences: { [key]: { contextWindow: 128000 } } },
    });
    expect(sibling.invokeWorkspaceCommand).toHaveBeenCalledExactlyOnceWith(
      SERVE_CONTROL_EXT_METHODS.workspaceReload,
      { cwd: sibling.runtime.workspaceCwd, modelPreferencesOnly: true },
    );
    const event = {
      type: 'settings_changed',
      data: { key: 'model.preferences', value: undefined, scope: 'user' },
    };
    expect(broadcast).toHaveBeenCalledExactlyOnceWith({
      ...event,
      originatorClientId: 'browser',
    });
    expect(sibling.broadcast).toHaveBeenCalledExactlyOnceWith(event);
  });

  // 【補足】再読み込み中にリクエスト元ランタイムが閉じられた（generationGuard.close()、
  // ワークスペース削除・再起動に相当）場合、503 workspace_runtime_unavailable を返し、
  // 閉じたランタイムへはイベントを配信しないことを検証する。
  it('returns the generation error if the requesting runtime closes during refresh', async () => {
    vi.spyOn(stdio, 'writeStderrLine').mockImplementation(() => {});
    const { app, runtime, invokeWorkspaceCommand, broadcast } = makeApp();
    invokeWorkspaceCommand.mockImplementationOnce(async () => {
      runtime.generationGuard?.close();
      throw new Error('ACP unavailable');
    });

    const result = await request(app)
      .patch(route)
      .send({ scope: 'user', changes: [{ key, contextWindow: 128000 }] });

    expect(result.status).toBe(503);
    expect(result.body.code).toBe('workspace_runtime_unavailable');
    expect(broadcast).not.toHaveBeenCalled();
  });

  // 【補足】リクエスト本体の入力検証。scope 欠落・空配列・キー重複・0 や小数の上限・
  // 未知の effort 値・reasoning 非対応モデル（chat-b）への effort 指定は、すべて 400
  // invalid_model_preferences となり、ファイルは書き換わらずイベントも出ないことを検証する。
  // it.each はテーブル駆動テスト（JUnit の @ParameterizedTest 相当）で、%s に第 1 要素が入る。
  // `as const` で各行をタプル（読み取り専用の固定長配列）型にし、payload の型推論を保つ。
  it.each([
    ['a missing scope', { changes: [{ key, contextWindow: 1000 }] }],
    ['an empty batch', { scope: 'user', changes: [] }],
    [
      'a duplicate key',
      {
        scope: 'user',
        changes: [
          { key, contextWindow: 1000 },
          { key, contextWindow: 2000 },
        ],
      },
    ],
    ['a zero limit', { scope: 'user', changes: [{ key, contextWindow: 0 }] }],
    [
      'a fractional limit',
      { scope: 'user', changes: [{ key, contextWindow: 1.5 }] },
    ],
    [
      'an unknown effort',
      { scope: 'user', changes: [{ key, reasoning: { effort: 'turbo' } }] },
    ],
    [
      'an unsupported effort',
      {
        scope: 'user',
        changes: [{ key: otherKey, reasoning: { effort: 'high' } }],
      },
    ],
  ] as const)('rejects %s', async (_name, payload) => {
    const { app, broadcast } = makeApp();
    const before = fs.readFileSync(userFile, 'utf8');
    const response = await request(app).patch(route).send(payload);
    expect(response.status).toBe(400);
    expect(response.body.code).toBe('invalid_model_preferences');
    expect(fs.readFileSync(userFile, 'utf8')).toBe(before);
    expect(broadcast).not.toHaveBeenCalled();
  });

  // 【補足】バッチの原子性（all-or-nothing）を検証する。1 件目は正当でも、2 件目が
  // モデルのコンテキスト上限（200000）超過で 400、またはカタログに無いキー（古い endpoint）で 409 の場合、
  // 1 件目も含めてファイルは一切変更されない（persistSettings 内の writes 関数で例外が出て書き込み前に中断）。
  it.each([
    [400, { key: otherKey, contextWindow: 200001 }],
    [
      409,
      {
        key: getModelPreferenceKey(
          'openai',
          'chat-b',
          'https://old.example/v1',
        ),
        contextWindow: 64000,
      },
    ],
  ] as const)(
    'leaves the whole batch unchanged on %s',
    async (status, second) => {
      writeSettings(workspaceFile, {
        model: { preferences: { [key]: { contextWindow: 128000 } } },
      });
      const before = fs.readFileSync(workspaceFile, 'utf8');
      const { app, broadcast } = makeApp();
      const response = await request(app)
        .patch(route)
        .send({
          scope: 'workspace',
          changes: [{ key, contextWindow: 96000 }, second],
        });
      expect(response.status).toBe(status);
      expect(fs.readFileSync(workspaceFile, 'utf8')).toBe(before);
      expect(broadcast).not.toHaveBeenCalled();
    },
  );

  // 【補足】モデル定義に baseUrl が無い（暗黙のエンドポイント）場合、キーは実際に使われる
  // エンドポイント（ここでは OPENAI_BASE_URL のプロキシ）から作られる。既定の
  // api.openai.com で作ったキーは 409、実効エンドポイントのキーだけが受理されることを検証する。
  it('accepts only the effective endpoint key for an implicit route', async () => {
    const proxy = 'https://proxy.example/v1';
    env['OPENAI_BASE_URL'] = proxy;
    writeSettings(userFile, {
      model: { name: 'chat-a' },
      modelProviders: {
        openai: [{ ...modelProviders.openai[0], baseUrl: undefined }],
      },
    });
    const { app } = makeApp();
    const oldKey = getModelPreferenceKey(
      'openai',
      'chat-a',
      'https://api.openai.com/v1',
    );
    const newKey = getModelPreferenceKey('openai', 'chat-a', proxy);
    const update = (key: string) =>
      request(app)
        .patch(route)
        .send({
          scope: 'user',
          changes: [{ key, contextWindow: 128000 }],
        });
    expect((await update(oldKey)).status).toBe(409);
    const updated = await update(newKey);
    expect(updated.status).toBe(200);
    expect(
      updated.body.models.find(
        (model: { key: string }) => model.key === newKey,
      ),
    ).toMatchObject({
      values: {
        user: { contextWindow: 128000 },
        effective: { contextWindow: 128000 },
      },
    });
  });

  // 【補足】settings.json が壊れている（JSON として解析不能）場合、GET / PATCH とも 500 を返し、
  // 詳細はクライアントに返さず stderr のログ（ファイル名を含む）にだけ出すこと、
  // PATCH が壊れたファイルを上書きしないこと（ユーザーの手書き内容を失わない）を検証する。
  it('reports malformed settings as a read failure and leaves them untouched', async () => {
    const content = '{invalid settings';
    fs.writeFileSync(workspaceFile, content);
    const stderr = vi
      .spyOn(stdio, 'writeStderrLine')
      .mockImplementation(() => {});
    const { app, broadcast } = makeApp();
    const response = await request(app).get(route);
    expect(response.status).toBe(500);
    expect(response.body).toEqual({
      error: 'Unable to load model preferences',
    });
    expect(stderr.mock.calls[0]?.[0]).toContain('settings.json');
    const patch = await request(app)
      .patch(route)
      .send({
        scope: 'workspace',
        changes: [{ key, contextWindow: 128000 }],
      });
    expect(patch.status).toBe(500);
    expect(fs.readFileSync(workspaceFile, 'utf8')).toBe(content);
    expect(broadcast).not.toHaveBeenCalled();
  });

  // 【補足】書き込み失敗時の診断ログの無害化を検証する（logPreferenceError）。
  // エラーメッセージに含まれる URL の資格情報（user:credential）・Bearer トークン・
  // ANSI エスケープ（\u001b）・改行を除去し、長さを 600 文字未満に抑える（ログ注入と秘密漏洩の防止）。
  // クライアントには汎用メッセージだけを返す。
  it('writes a bounded, redacted write diagnostic without returning its details', async () => {
    const stderr = vi
      .spyOn(stdio, 'writeStderrLine')
      .mockImplementation(() => {});
    const message = `Write failed for https://user:credential@proxy.example/v1\u001b[31m Bearer example-secret\n ${'x'.repeat(1000)}`;
    const { app, broadcast } = makeApp(new Error(message));
    const response = await request(app)
      .patch(route)
      .send({
        scope: 'workspace',
        changes: [{ key, contextWindow: 128000 }],
      });
    expect(response.status).toBe(500);
    expect(response.body).toEqual({
      error: 'Unable to update model preferences',
    });
    const diagnostic = stderr.mock.calls[0]?.[0] ?? '';
    expect(diagnostic).toContain('Write failed for');
    expect(diagnostic).toContain('proxy.example');
    expect(diagnostic).not.toMatch(/credential|example-secret|\n/);
    expect(diagnostic).not.toContain('\u001b');
    expect(diagnostic.length).toBeLessThan(600);
    expect(broadcast).not.toHaveBeenCalled();
  });
});
