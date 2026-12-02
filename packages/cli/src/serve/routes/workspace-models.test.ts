/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// routes/workspace-models.ts の registerWorkspaceModelsRoutes() が登録する
// GET / PATCH / DELETE /workspace/models（settings.json の modelProviders に登録したモデルの一覧・
// コンテキストウィンドウ上限の変更・モデル定義の削除）を検証するテスト。
// - 一時ディレクトリを QWEN_HOME（ユーザー設定）とワークスペースに見立て、本物の settings.json を読み書きする。
//   永続化（persistSettings）も本物の LoadedSettings.setValues() を使うので、ファイル内容を直接検証できる。
// - 中心は DELETE の「選択の後始末」ロジック: 削除したモデルを参照していた選択（model.name / baseUrl、
//   imageModel 等のロール別ピン、voiceModel、modelFallbacks）を、どのスコープ（user / workspace）で、
//   どの条件のときに空文字（tombstone＝墓石。下位スコープの値を上書きして「未選択」を表す）にするか。
// - 世代チェック（generation closed → 503）、クライアント ID 検証、変更通知（broadcastSettingsChanged）、
//   ランタイム同期（syncModelProvidersRuntime）の呼ばれ方も確認する。
// 本番では packages/cli/src/serve/server.ts が同じ関数を本物の依存で呼び出して登録する。
import { afterEach, beforeEach, describe, it, expect, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import express from 'express';
import request from 'supertest';
import type { WorkspaceSettingsWrite } from '../workspace-service/types.js';
import { registerWorkspaceModelsRoutes } from './workspace-models.js';
import { updateModelContextWindow } from '../model-configuration.js';
import { loadSettings, SettingScope } from '../../config/settings.js';
import { WorkspaceSettingsPartialPersistError } from '../workspace-service/types.js';
import { WorkspaceGenerationClosedError } from '../workspace-registry.js';
import * as jsoncEditor from '../../utils/jsonc-editor.js';

// The DELETE route resolves the User-scope selection env from the real home
// (`~/.env`, plus the legacy `~/.qwen/.env` whenever `QWEN_HOME` points
// elsewhere), so a contributor's own credentials there would reach
// `selectionEnv` and flip the active-selection decision. Pin `os.homedir()`
// to the per-test home instead; `os.tmpdir()` and the rest stay real.
//
// 日本語
// DELETE ルートはユーザースコープの選択判定に使う環境変数を実際のホームディレクトリ
// （`~/.env` と、`QWEN_HOME` が別の場所を指すときは旧来の `~/.qwen/.env` も）から読む。
// そのため開発者自身の認証情報がそこにあると `selectionEnv` に混入し、「アクティブな選択か」の判定が
// 変わってしまう。そこで `os.homedir()` だけをテストごとのホームに固定し、`os.tmpdir()` などは本物のままにする。
// 【補足】vi.hoisted() は vi.mock() のファクトリーより先に評価される値を作るための仕組み
// （vi.mock は import より前に巻き上げられるため、普通の変数はまだ初期化されていない）。
// ESM の named export（homedir）と default export（os.default.homedir）の両方を差し替えている点に注意。
const mockedHome = vi.hoisted(() => ({ dir: '' }));
vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const homedir = () => mockedHome.dir || actual.homedir();
  return { ...actual, default: { ...actual, homedir }, homedir };
});

// 【補足】テストごとに作り直す一時ディレクトリ（ユーザー設定のホーム / ワークスペース）と、退避した QWEN_HOME。
let home: string;
let workspace: string;
let prevHome: string | undefined;

// 【補足】ユーザー / ワークスペースの settings.json を直接読み書きするヘルパー。
// ルート経由ではなくファイルを直接見ることで、「実際に何が永続化されたか」を検証できる。
function writeUserSettings(settings: Record<string, unknown>): void {
  fs.writeFileSync(
    path.join(home, 'settings.json'),
    JSON.stringify(settings, null, 2),
  );
}

function readUserSettings(): Record<string, unknown> {
  return JSON.parse(fs.readFileSync(path.join(home, 'settings.json'), 'utf8'));
}

function writeWorkspaceSettings(settings: Record<string, unknown>): void {
  const dir = path.join(workspace, '.qwen');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'settings.json'),
    JSON.stringify(settings, null, 2),
  );
}

function readWorkspaceSettings(): Record<string, unknown> {
  return JSON.parse(
    fs.readFileSync(path.join(workspace, '.qwen', 'settings.json'), 'utf8'),
  );
}

// 【補足】テスト用の express アプリを組み立てる。overrides で以下を差し替えられる:
// - env / baseEnv: 選択判定に使う環境変数（env はこのワークスペースの実行時環境、baseEnv はユーザー共通の環境）
// - parseAndValidateClientId: クライアント ID 検証（null を返すと「応答済み」として処理中断）
// - captureGenerationAssertion: ワークスペース世代が閉じたかを検査する関数を返す（閉じていれば例外）
// - beforePersist / afterPersist: 永続化の直前・直後に割り込むフック（競合や世代クローズの再現に使う）
// - trusted: ワークスペースの信頼状態（false ならワークスペース設定を読まない）
// - syncModelProvidersRuntime: 稼働中ランタイムへのモデル定義再同期のモック
// 戻り値の mutate / persistSettings / broadcastSettingsChanged は vi.fn なので呼び出し内容を検証できる。
function makeApp(
  overrides: {
    env?: Readonly<Record<string, string | undefined>>;
    baseEnv?: Readonly<Record<string, string | undefined>>;
    parseAndValidateClientId?: (
      req: express.Request,
      res: express.Response,
    ) => string | undefined | null;
    captureGenerationAssertion?: () => (() => void) | undefined;
    afterPersist?: () => void;
    beforePersist?: () => Promise<void>;
    trusted?: boolean;
    syncModelProvidersRuntime?: () => Promise<{
      status: 'applied' | 'deferred' | 'failed';
    }>;
  } = {},
) {
  const app = express();
  app.use(express.json());
  const broadcastSettingsChanged = vi.fn();
  // Spy on the mutation wrapper so tests can assert the route requests strict
  // mutation gating (a regression that dropped `{ strict: true }` would
  // otherwise pass unnoticed with an unconditional pass-through).
  // （訳）変更系ゲート（mutate ラッパー）をスパイにして、ルートが厳格な変更ゲート（strict）を
  // 要求していることをテストで確認できるようにする（`{ strict: true }` を落とす退行があっても、
  // 無条件に素通しするだけの実装では気付けないため）。
  const mutate = vi.fn(
    (_opts?: { strict?: boolean }) =>
      (_req: express.Request, _res: express.Response, next: () => void) =>
        next(),
  );
  // Real persistence: mirrors the daemon's batch persist (setValues).
  // （訳）本物の永続化: デーモンの一括書き込み（setValues）と同じ動きをする。
  // 【補足】毎回 loadSettings() で読み直してから書くので、他のリクエストによる変更（競合）も反映される。
  const load = (ws: string) =>
    loadSettings(ws, {
      skipLoadEnvironment: true,
      workspaceTrusted: overrides.trusted ?? true,
      skipWorkspaceSettings: overrides.trusted === false,
    });
  const persistSettings = vi.fn(
    async (
      ws: string,
      writes: WorkspaceSettingsWrite[],
      assertOpen?: () => void,
    ) => {
      await overrides.beforePersist?.();
      assertOpen?.();
      const fresh = load(ws);
      fresh.setValues(writes, undefined, assertOpen);
      overrides.afterPersist?.();
    },
  );
  registerWorkspaceModelsRoutes(app, {
    boundWorkspace: workspace,
    env: overrides.env,
    baseEnv: overrides.baseEnv ?? overrides.env,
    isWorkspaceTrusted: () => overrides.trusted ?? true,
    mutate,
    safeBody: (req) =>
      req.body && typeof req.body === 'object' ? req.body : {},
    persistSettings,
    updateModelContextWindow: async (ws, key, size, assertOpen) =>
      updateModelContextWindow(load(ws), key, size, assertOpen),
    broadcastSettingsChanged,
    parseAndValidateClientId:
      overrides.parseAndValidateClientId ?? (() => undefined),
    captureGenerationAssertion: overrides.captureGenerationAssertion,
    ...(overrides.syncModelProvidersRuntime
      ? { syncModelProvidersRuntime: overrides.syncModelProvidersRuntime }
      : {}),
  });
  return { app, mutate, persistSettings, broadcastSettingsChanged };
}

// 【補足】各テストの前に一時ホーム / ワークスペースを作り、QWEN_HOME と os.homedir() をそこへ向ける。
// 後処理で環境変数を復元し、一時ディレクトリを削除する（テスト間で設定ファイルが混ざらないように）。
beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-models-home-'));
  workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-models-ws-'));
  prevHome = process.env['QWEN_HOME'];
  process.env['QWEN_HOME'] = home;
  mockedHome.dir = home;
});

afterEach(() => {
  if (prevHome === undefined) delete process.env['QWEN_HOME'];
  else process.env['QWEN_HOME'] = prevHome;
  mockedHome.dir = '';
  fs.rmSync(home, { recursive: true, force: true });
  fs.rmSync(workspace, { recursive: true, force: true });
});

// 【補足】DELETE /workspace/models（モデル定義の削除と、それを参照する選択の整理）の振る舞いを網羅的に検証する。
describe('DELETE /workspace/models', () => {
  // 【補足】ユーザー設定の 'gateway' プロバイダー（openai プロトコルに対応付け）と、読み取り専用の
  // システム設定 / システム既定ファイル（環境変数でパスを指定）に同じモデル（id と baseUrl が同一）がある状況。
  // key なし（authType / modelId / baseUrl 指定）の削除と、key 指定の PATCH は「読み取り専用側と経路を共有して
  // 曖昧」なので 409 になり、書き込みは起きない。一覧で得た key 付きの対象を送ると削除でき、
  // システム側の同じ経路が残るので現在の選択（model）は消されない。システムファイル自体は変更されない。
  // vi.stubEnv / vi.unstubAllEnvs で環境変数を一時的に差し替え、finally で必ず戻す。
  it.each([
    ['QWEN_CODE_SYSTEM_SETTINGS_PATH', 'openai'],
    ['QWEN_CODE_SYSTEM_DEFAULTS_PATH', 'managed'],
  ])(
    'requires the saved key to delete an alias sharing a read-only route (%s)',
    async (variable, provider) => {
      const model = { id: 'shared', baseUrl: 'https://models.example/v1' };
      writeUserSettings({
        providerProtocol: { gateway: 'openai', managed: 'openai' },
        modelProviders: { openai: [], gateway: [model] },
        model: { name: model.id, baseUrl: model.baseUrl },
      });
      const systemFile = path.join(home, 'system-models.json');
      const system = JSON.stringify({
        $version: 4,
        modelProviders: { [provider]: [model] },
      });
      fs.writeFileSync(systemFile, system);
      vi.stubEnv(variable, systemFile);
      try {
        const { app, persistSettings } = makeApp();
        const listed = await request(app).get('/workspace/models');
        const target = listed.body.models[0];
        expect(listed.body.models).toHaveLength(1);
        expect(
          (
            await request(app).delete('/workspace/models').send({
              authType: 'openai',
              modelId: model.id,
              baseUrl: model.baseUrl,
            })
          ).status,
        ).toBe(409);
        expect(
          (
            await request(app).patch('/workspace/models').send({
              key: target.key,
              contextWindowSize: 65536,
            })
          ).status,
        ).toBe(409);
        expect(persistSettings).not.toHaveBeenCalled();
        expect(readUserSettings()['modelProviders']).toEqual({
          openai: [],
          gateway: [model],
        });
        const deleted = await request(app)
          .delete('/workspace/models')
          .send(target);
        expect(deleted.status).toBe(200);
        expect(deleted.body.clearedActiveModel).toBe(false);
        expect(readUserSettings()['modelProviders']).toEqual({
          openai: [],
          gateway: [],
        });
        expect(readUserSettings()['model']).toEqual({
          name: model.id,
          baseUrl: model.baseUrl,
        });
        expect(fs.readFileSync(systemFile, 'utf8')).toBe(system);
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  // 【補足】削除後に同じ id / baseUrl で「勝つ」（最初に登録された）別名が用途限定（imageOnly / voiceOnly /
  // fastOnly / visionOnly）の場合、チャット用の主選択（model.name / baseUrl）は空にされることを検証する。
  // 後ろにチャット可能な別名（shadowed-chat）があっても、優先される別名が用途限定なら選択は維持できない。
  // auth の selectedType 未指定 / 'openai' の両方を、flatMap で 4 用途 × 4 組み合わせのケースに展開している。
  it.each(
    ['imageOnly', 'voiceOnly', 'fastOnly', 'visionOnly'].flatMap(
      (purpose) =>
        [
          [purpose, false, undefined],
          [purpose, true, undefined],
          [purpose, false, 'openai'],
          [purpose, true, 'openai'],
        ] as const,
    ),
  )(
    'clears primary selection when the winning alias is %s (shadowed chat: %s, auth: %s)',
    async (purpose, shadowedChat, selectedType) => {
      const model = { id: 'shared', baseUrl: 'https://models.example/v1' };
      writeUserSettings({
        security: { auth: { selectedType } },
        providerProtocol: { service: 'openai', spare: 'openai' },
        modelProviders: {
          openai: [model, { id: 'fallback' }],
          service: [{ ...model, name: 'service-alias', [purpose]: true }],
          ...(shadowedChat
            ? { spare: [{ ...model, name: 'shadowed-chat' }] }
            : {}),
        },
        model: { name: model.id, baseUrl: model.baseUrl },
      });
      const { app } = makeApp();
      const listed = await request(app).get('/workspace/models');
      const target = listed.body.models.find(
        (entry: { modelId: string; name?: string }) =>
          entry.modelId === model.id && !entry.name,
      );
      const deleted = await request(app)
        .delete('/workspace/models')
        .send(target);
      expect(deleted.status).toBe(200);
      expect(deleted.body.clearedActiveModel).toBe(true);
      expect(readUserSettings()['model']).toEqual({ name: '', baseUrl: '' });
      expect(readUserSettings()['modelProviders']).toEqual({
        openai: [{ id: 'fallback' }],
        service: [{ ...model, name: 'service-alias', [purpose]: true }],
        ...(shadowedChat
          ? { spare: [{ ...model, name: 'shadowed-chat' }] }
          : {}),
      });
    },
  );

  // 【補足】ロール別のピン（imageModel / advisorModel / visionModel / fastModel / compactionModel）は、
  // 削除後に残る別名（alternate プロバイダー側）がそのロールに使える場合だけ残すことを検証する。
  // 例: imageOnly の別名なら imageModel のみ維持、voiceOnly なら全部消す、supportsImageGeneration: false や
  // envKey が空（認証情報なし）なら imageModel を消す。voiceModel / modelFallbacks の素の id は維持される。
  // 最後に persistSettings に渡された書き込みキーが「消したロールだけ」であることも確認する。
  // ピンの値 `openai:<id>\0<baseUrl>` は「プロバイダー:モデル id」と NUL 区切りのエンドポイントの組。
  it.each<{
    flags: Record<string, boolean | string>;
    keeps: string[];
  }>([
    {
      flags: {},
      keeps: [
        'imageModel',
        'advisorModel',
        'visionModel',
        'fastModel',
        'compactionModel',
      ],
    },
    { flags: { imageOnly: true }, keeps: ['imageModel'] },
    { flags: { voiceOnly: true }, keeps: [] },
    { flags: { fastOnly: true }, keeps: ['fastModel'] },
    { flags: { visionOnly: true }, keeps: ['imageModel', 'visionModel'] },
    {
      flags: { supportsImageGeneration: false },
      keeps: ['advisorModel', 'visionModel', 'fastModel', 'compactionModel'],
    },
    {
      flags: { envKey: '' },
      keeps: ['advisorModel', 'visionModel', 'fastModel', 'compactionModel'],
    },
  ])(
    'preserves only role-eligible survivors with $flags',
    async ({ flags, keeps }) => {
      const model = {
        id: 'shared',
        baseUrl: 'https://models.example/v1',
        envKey: 'MODEL_KEY',
        supportsImageGeneration: true,
      };
      const pins = {
        imageModel: `openai:${model.id}\0${model.baseUrl}`,
        advisorModel: `openai:${model.id}\0${model.baseUrl}`,
        visionModel: `openai:${model.id}\0${model.baseUrl}`,
        fastModel: `openai:${model.id}`,
        compactionModel: `openai:${model.id}`,
      };
      writeUserSettings({
        providerProtocol: { alternate: 'openai' },
        modelProviders: {
          openai: [model],
          alternate: [{ ...model, ...flags }],
        },
        ...pins,
        voiceModel: model.id,
        modelFallbacks: model.id,
      });
      const { app, persistSettings } = makeApp();
      const listed = await request(app).get('/workspace/models');
      const deleted = await request(app)
        .delete('/workspace/models')
        .send(listed.body.models[0]);
      expect(deleted.status).toBe(200);
      expect(readUserSettings()).toMatchObject({
        modelProviders: { openai: [], alternate: [{ ...model, ...flags }] },
        voiceModel: model.id,
        modelFallbacks: model.id,
        ...Object.fromEntries(
          Object.entries(pins).map(([key, value]) => [
            key,
            keeps.includes(key) ? value : '',
          ]),
        ),
      });
      const cleared = persistSettings.mock.calls[0]![1].filter(
        (write) => write.key !== 'modelProviders',
      ).map((write) => write.key);
      expect(cleared).toEqual(
        Object.keys(pins).filter((key) => !keeps.includes(key)),
      );
    },
  );

  // 【補足】残る別名が複数あるとき、判定には「最初に登録された」生存者を使うことを検証する。
  // 先頭がチャット・各ロール可能なモデルなら全選択を維持し、先頭が voiceOnly なら主選択もロールもすべて消す。
  it.each([false, true])(
    'uses the first registered survivor for role cleanup (eligible first: %s)',
    async (eligibleFirst) => {
      const model = {
        id: 'shared',
        baseUrl: 'https://models.example/v1',
        envKey: 'MODEL_KEY',
        supportsImageGeneration: true,
      };
      const voice = { ...model, voiceOnly: true };
      const survivors = eligibleFirst ? [model, voice] : [voice, model];
      const pins = {
        imageModel: `openai:${model.id}\0${model.baseUrl}`,
        advisorModel: `openai:${model.id}\0${model.baseUrl}`,
        visionModel: `openai:${model.id}\0${model.baseUrl}`,
        fastModel: `openai:${model.id}`,
        compactionModel: `openai:${model.id}`,
      };
      writeUserSettings({
        providerProtocol: { first: 'openai', second: 'openai' },
        modelProviders: {
          openai: [model],
          first: [survivors[0]],
          second: [survivors[1]],
        },
        model: { name: model.id, baseUrl: model.baseUrl },
        ...pins,
      });
      const { app } = makeApp();
      const listed = await request(app).get('/workspace/models');
      const deleted = await request(app)
        .delete('/workspace/models')
        .send(listed.body.models[0]);
      expect(deleted.status).toBe(200);
      expect(deleted.body.clearedActiveModel).toBe(!eligibleFirst);
      expect(readUserSettings()).toMatchObject({
        model: eligibleFirst
          ? { name: model.id, baseUrl: model.baseUrl }
          : { name: '', baseUrl: '' },
        ...Object.fromEntries(
          Object.entries(pins).map(([key, value]) => [
            key,
            eligibleFirst ? value : '',
          ]),
        ),
      });
    },
  );

  // 【補足】同じ id のモデルが 2 つあり、一覧上は baseUrl が同じに見える（URL の認証情報部分が
  // サニタイズされる場合と、別プロバイダーに同じ URL がある場合）状況を検証する。
  // key なしの削除は曖昧なので 409 でファイル不変、key 付きなら指定した 1 件だけが消える。
  it.each(['sanitized URLs', 'provider keys'])(
    'deletes only the selected configuration despite same-id collisions (%s)',
    async (collision) => {
      const separateProviders = collision === 'provider keys';
      const first = {
        id: 'shared',
        baseUrl: separateProviders
          ? 'https://api.example/v1'
          : 'https://one:secret@api.example/v1?token=one',
      };
      const second = {
        id: 'shared',
        baseUrl: separateProviders
          ? first.baseUrl
          : 'https://two:secret@api.example/v1?token=two',
      };
      writeUserSettings({
        providerProtocol: { alternate: 'openai' },
        modelProviders: separateProviders
          ? { openai: [first], alternate: [second] }
          : { openai: [first, second] },
      });
      const { app } = makeApp();
      const listed = await request(app).get('/workspace/models');
      expect(listed.status).toBe(200);
      const [keep, target] = listed.body.models;
      expect(target.key).not.toBe(keep.key);
      expect(target.baseUrl).toBe(keep.baseUrl);
      const before = fs.readFileSync(path.join(home, 'settings.json'), 'utf8');
      const keyless = {
        authType: target.authType,
        modelId: target.modelId,
        baseUrl: target.baseUrl,
      };
      expect(
        (await request(app).delete('/workspace/models').send(keyless)).status,
      ).toBe(409);
      expect(fs.readFileSync(path.join(home, 'settings.json'), 'utf8')).toBe(
        before,
      );
      const result = await request(app)
        .delete('/workspace/models')
        .send(target);
      expect(result.status).toBe(200);
      expect(readUserSettings()['modelProviders']).toEqual(
        separateProviders
          ? { openai: [first], alternate: [] }
          : { openai: [first] },
      );
      const remaining = await request(app).get('/workspace/models');
      expect(remaining.body.models).toHaveLength(1);
      expect(remaining.body.models[0].key).toBe(keep.key);
    },
  );

  // 【補足】楽観的な競合検出を検証する。削除を beforePersist で一時停止させ（Promise を手動で解決する
  // バリア）、その間に別クライアントが PATCH でコンテキストウィンドウを保存する。
  // 再開した削除は「読み込んだ時点から設定が変わった」として 409 になり、PATCH の結果だけが残る。
  // 通知も PATCH の 1 回だけ。`let release!: () => void` の `!` は「後で必ず代入する」という明確な代入アサーション。
  it('rejects a stale deletion after another client saves a context window', async () => {
    writeUserSettings({
      modelProviders: {
        openai: [
          { id: 'keep', generationConfig: { contextWindowSize: 8192 } },
          { id: 'remove' },
        ],
      },
    });
    let release!: () => void;
    let reached!: () => void;
    const parked = new Promise<void>((resolve) => {
      reached = resolve;
    });
    const barrier = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { app, broadcastSettingsChanged } = makeApp({
      beforePersist: async () => {
        reached();
        await barrier;
      },
    });
    const listed = await request(app).get('/workspace/models');
    const [keep, target] = listed.body.models;
    const deletion = request(app)
      .delete('/workspace/models')
      .send(target)
      .then((response) => response);
    await parked;
    try {
      const patch = await request(app)
        .patch('/workspace/models')
        .send({ key: keep.key, contextWindowSize: 65536 });
      expect(patch.status).toBe(200);
    } finally {
      release();
    }
    expect((await deletion).status).toBe(409);
    expect(readUserSettings()['modelProviders']).toEqual({
      openai: [
        { id: 'keep', generationConfig: { contextWindowSize: 65536 } },
        { id: 'remove' },
      ],
    });
    expect(broadcastSettingsChanged).toHaveBeenCalledTimes(1);
  });

  // 【補足】別のモデルの apiKey に書かれた `${MODEL_DELETE_TEST_SECRET}` のような環境変数プレースホルダーは、
  // 削除時の書き戻しで展開されずに元の文字列のまま残ることを検証する（秘密値がファイルへ書き出されるのを防ぐ）。
  it('keeps raw placeholders when deleting another model', async () => {
    vi.stubEnv('MODEL_DELETE_TEST_SECRET', 'resolved-test-secret');
    try {
      const sibling = { id: 'keep', apiKey: '${MODEL_DELETE_TEST_SECRET}' };
      writeUserSettings({
        modelProviders: { openai: [sibling, { id: 'remove' }] },
      });
      const { app } = makeApp();
      const listed = await request(app).get('/workspace/models');
      const response = await request(app)
        .delete('/workspace/models')
        .send(listed.body.models[1]);
      expect(response.status).toBe(200);
      expect(readUserSettings()['modelProviders']).toEqual({
        openai: [sibling],
      });
    } finally {
      vi.unstubAllEnvs();
    }
  });

  // 【補足】'custom(openai)' のように表示用サフィックスに似た id でも、key で対象を特定するので
  // modelId を 'custom' と送っても正しく削除できることを検証する。
  it('uses the configuration key for raw IDs that resemble display suffixes', async () => {
    writeUserSettings({
      modelProviders: { openai: [{ id: 'custom(openai)' }] },
    });
    const { app } = makeApp();
    const listed = await request(app).get('/workspace/models');
    const response = await request(app)
      .delete('/workspace/models')
      .send({ ...listed.body.models[0], modelId: 'custom' });
    expect(response.status).toBe(200);
    expect(readUserSettings()['modelProviders']).toEqual({ openai: [] });
  });

  // 【補足】エンドポイント付きの厳密なロール指定（`openai:shared\0https://first...`）は、削除したエンドポイントを
  // 指すものだけがユーザー / ワークスペース両スコープで空になり、別エンドポイントのピンや素の id（'shared' 等）は残る。
  // 同じ id の最後の 1 件を削除すると、素の id や `openai:shared` のピンも消える、という 2 段階を検証する。
  it('clears deleted exact role selections across scopes but preserves another endpoint and bare IDs', async () => {
    const first = { id: 'shared', baseUrl: 'https://first.example/v1' };
    const second = { id: 'shared', baseUrl: 'https://second.example/v1' };
    writeUserSettings({
      modelProviders: { openai: [first, second] },
      imageModel: 'openai:shared\0https://first.example/v1',
      advisorModel: 'openai:shared\0https://second.example/v1',
      voiceModel: 'shared',
      visionModel: 'openai:shared\0https://first.example/v1',
      fastModel: 'shared',
      compactionModel: 'openai:shared',
    });
    writeWorkspaceSettings({
      modelProviders: { gemini: [{ id: 'gem' }] },
      advisorModel: 'openai:shared\0https://first.example/v1',
      visionModel: 'openai:shared\0https://second.example/v1',
      fastModel: 'shared',
      compactionModel: 'openai:shared',
    });
    const { app } = makeApp();
    const listed = await request(app).get('/workspace/models');
    const target = listed.body.models.find(
      (model: { baseUrl?: string }) => model.baseUrl === first.baseUrl,
    );
    expect(
      (await request(app).delete('/workspace/models').send(target)).status,
    ).toBe(200);
    expect(readUserSettings()).toMatchObject({
      imageModel: '',
      advisorModel: 'openai:shared\0https://second.example/v1',
      voiceModel: 'shared',
      visionModel: '',
      fastModel: 'shared',
      compactionModel: 'openai:shared',
      modelProviders: { openai: [second] },
    });
    expect(readWorkspaceSettings()).toMatchObject({
      advisorModel: '',
      visionModel: 'openai:shared\0https://second.example/v1',
      fastModel: 'shared',
      compactionModel: 'openai:shared',
      modelProviders: { gemini: [{ id: 'gem' }] },
    });
    const remaining = await request(app).get('/workspace/models');
    const last = remaining.body.models.find(
      (model: { modelId: string }) => model.modelId === 'shared',
    );
    expect(
      (await request(app).delete('/workspace/models').send(last)).status,
    ).toBe(200);
    expect(readUserSettings()).toMatchObject({
      advisorModel: '',
      voiceModel: '',
      fastModel: '',
      compactionModel: '',
    });
    expect(readWorkspaceSettings()).toMatchObject({
      visionModel: '',
      fastModel: '',
      compactionModel: '',
    });
  });

  // 【補足】ピン文字列の解釈が実行時のセレクター解釈と一致することを検証する表駆動テスト。
  // 例: 'openai:shared' は「openai プロバイダーのモデル shared」なので、id 'shared' の削除で消え、
  // id 'openai:shared' の削除では消えない。'openai:openai:shared' はその逆。
  // 'shared:online' はプロバイダー接頭辞ではないので id そのもの。'openai:'（空）や 'inherit' / 'fast'
  // （予約語）はモデル参照ではないので消さない。
  it.each([
    { selector: 'openai:shared', removed: 'openai:shared', clears: false },
    { selector: 'openai:shared', removed: 'shared', clears: true },
    {
      selector: 'openai:openai:shared',
      removed: 'openai:shared',
      clears: true,
    },
    { selector: 'openai:openai:shared', removed: 'shared', clears: false },
    { selector: 'shared:online', removed: 'shared:online', clears: true },
    { selector: 'openai:', removed: 'shared', clears: false },
    { selector: 'inherit', removed: 'inherit', clears: false },
    { selector: 'fast', removed: 'fast', clears: false },
  ])(
    'uses runtime selector semantics when deleting $removed with pin $selector',
    async ({ selector, removed, clears }) => {
      const roles = [
        'imageModel',
        'advisorModel',
        'visionModel',
        'fastModel',
        'compactionModel',
      ];
      const pins = Object.fromEntries(roles.map((key) => [key, selector]));
      writeUserSettings({
        modelProviders: {
          openai: [
            'shared',
            'openai:shared',
            'shared:online',
            'inherit',
            'fast',
          ].map((id) => ({ id })),
        },
        ...pins,
      });
      const { app } = makeApp();
      const listed = await request(app).get('/workspace/models');
      const target = listed.body.models.find(
        (model: { modelId: string }) => model.modelId === removed,
      );
      expect(target).toBeDefined();
      const deleted = await request(app)
        .delete('/workspace/models')
        .send(target);
      expect(deleted.status).toBe(200);
      expect(readUserSettings()).toMatchObject(
        Object.fromEntries(roles.map((key) => [key, clears ? '' : selector])),
      );
      expect(
        (await request(app).get('/workspace/models')).body.models.some(
          (model: { modelId: string }) => model.modelId === removed,
        ),
      ).toBe(false);
    },
  );

  // 【補足】alternate プロバイダーの providerProtocol が未指定 / 不正 / 'qwen-oauth' / 'openai' の 4 パターン。
  // ルーティング可能な別名（'openai' に対応付けられた場合）が残るときだけ、素の id による参照
  // （各ロールや modelFallbacks）を維持し、それ以外は空にする / フォールバック一覧から除くことを検証する。
  it.each([undefined, 'invalid-protocol', 'qwen-oauth', 'openai'])(
    'only preserves deleted bare references for a routable provider alias (%s)',
    async (protocol) => {
      const model = {
        id: 'shared',
        baseUrl: 'https://models.example/v1',
        envKey: 'MODEL_KEY',
        supportsImageGeneration: true,
      };
      writeUserSettings({
        ...(protocol ? { providerProtocol: { alternate: protocol } } : {}),
        modelProviders: {
          openai: [model, { id: 'other' }],
          alternate: [model],
        },
        advisorModel: model.id,
        imageModel: model.id,
        voiceModel: model.id,
        visionModel: model.id,
        fastModel: model.id,
        compactionModel: model.id,
        modelFallbacks: 'shared,other',
      });
      const { app } = makeApp();
      const listed = await request(app).get('/workspace/models');
      expect(listed.status).toBe(200);
      const target = listed.body.models[0];
      expect(target.modelId).toBe(model.id);
      const deleted = await request(app)
        .delete('/workspace/models')
        .send(target);
      expect(deleted.status).toBe(200);
      const stillConfigured = protocol === 'openai';
      expect(readUserSettings()).toMatchObject({
        modelProviders: {
          openai: [{ id: 'other' }],
          alternate: [model],
        },
        advisorModel: stillConfigured ? model.id : '',
        imageModel: stillConfigured ? model.id : '',
        voiceModel: stillConfigured ? model.id : '',
        visionModel: stillConfigured ? model.id : '',
        fastModel: stillConfigured ? model.id : '',
        compactionModel: stillConfigured ? model.id : '',
        modelFallbacks: stillConfigured ? 'shared,other' : 'other',
      });
      const remaining = await request(app).get('/workspace/models');
      expect(remaining.status).toBe(200);
      expect(
        remaining.body.models.map(
          (entry: { modelId: string }) => entry.modelId,
        ),
      ).toEqual(stillConfigured ? ['other', 'shared'] : ['other']);
    },
  );

  // 【補足】未信頼ワークスペースでは、ワークスペース側の modelProviders を一覧に出さず、
  // 編集（PATCH）してもワークスペースのファイルに書き込まないことを検証する（第三者リポジトリの設定対策）。
  it('does not expose or edit untrusted workspace model settings', async () => {
    writeUserSettings({ modelProviders: { openai: [{ id: 'user' }] } });
    writeWorkspaceSettings({
      modelProviders: { openai: [{ id: 'untrusted' }] },
    });
    const before = readWorkspaceSettings();
    const { app } = makeApp({ trusted: false });
    const listed = await request(app).get('/workspace/models');
    expect(
      listed.body.models.map((model: { modelId: string }) => model.modelId),
    ).toEqual(['user']);
    expect(
      (
        await request(app)
          .patch('/workspace/models')
          .send({ key: listed.body.models[0].key, contextWindowSize: 32768 })
      ).status,
    ).toBe(200);
    expect(readWorkspaceSettings()).toEqual(before);
  });

  // 【補足】永続化の直後に世代が閉じた（ワークスペースのランタイムが停止・差し替えられた）場合、
  // 503 を返し、変更通知は送らないことを検証する。
  it('returns 503 without broadcasting when the runtime closes after persist', async () => {
    writeUserSettings({ modelProviders: { openai: [{ id: 'gpt-4o' }] } });
    let generationOpen = true;
    const { app, broadcastSettingsChanged } = makeApp({
      captureGenerationAssertion: () => () => {
        if (!generationOpen) throw new WorkspaceGenerationClosedError();
      },
      afterPersist: () => {
        generationOpen = false;
      },
    });

    const res = await request(app)
      .delete('/workspace/models')
      .send({ authType: 'openai', modelId: 'gpt-4o' });

    expect(res.status).toBe(503);
    expect(res.body.code).toBe('workspace_runtime_unavailable');
    expect(broadcastSettingsChanged).not.toHaveBeenCalled();
  });

  // 【補足】ルートに入った時点で世代が閉じていれば、永続化も通知もせず 503 + Retry-After: 1 を返す。
  it('returns 503 when the generation is already closed at route entry', async () => {
    writeUserSettings({ modelProviders: { openai: [{ id: 'gpt-4o' }] } });
    const { app, persistSettings, broadcastSettingsChanged } = makeApp({
      captureGenerationAssertion: () => () => {
        throw new WorkspaceGenerationClosedError();
      },
    });

    const res = await request(app)
      .delete('/workspace/models')
      .send({ authType: 'openai', modelId: 'gpt-4o' });

    expect(res.status).toBe(503);
    expect(res.body.code).toBe('workspace_runtime_unavailable');
    expect(res.headers['retry-after']).toBe('1');
    expect(persistSettings).not.toHaveBeenCalled();
    expect(broadcastSettingsChanged).not.toHaveBeenCalled();
  });

  // 【補足】基本ケース: ユーザー設定から 1 件削除し、兄弟エントリは残る。
  // 通知は（キー, 新しい値, スコープ, 変更元クライアント ID）の形で 1 回送られる。
  it('removes a model from ~/.qwen/settings.json and keeps siblings', async () => {
    writeUserSettings({
      modelProviders: {
        openai: [{ id: 'gpt-4o' }, { id: 'deepseek-v4' }],
      },
    });
    const { app, persistSettings, broadcastSettingsChanged } = makeApp();

    const res = await request(app)
      .delete('/workspace/models')
      .send({ authType: 'openai', modelId: 'gpt-4o' });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      removed: true,
      clearedActiveModel: false,
    });
    expect(persistSettings).toHaveBeenCalledTimes(1);
    expect(broadcastSettingsChanged).toHaveBeenCalledWith(
      'modelProviders',
      { openai: [{ id: 'deepseek-v4' }] },
      'user',
      undefined,
    );
    const saved = readUserSettings();
    expect(saved['modelProviders']).toEqual({
      openai: [{ id: 'deepseek-v4' }],
    });
  });

  // 【補足】無関係なエントリに不正な wireApi（'bogus'）があっても削除は成功し、そのエントリは保持される。
  // 選択中のモデルを削除した場合（selected=target）だけ model.name が空になる。
  it.each(['keep', 'target'])(
    'deletes a valid model despite an unrelated invalid wireApi (selected=%s)',
    async (selected) => {
      writeUserSettings({
        modelProviders: {
          openai: [
            { id: 'keep' },
            { id: 'target' },
            { id: 'broken', wireApi: 'bogus' },
          ],
        },
        model: { name: selected },
        security: { auth: { selectedType: 'openai' } },
      });
      const { app } = makeApp();
      const res = await request(app)
        .delete('/workspace/models')
        .send({ authType: 'openai', modelId: 'target' });
      expect(res.status).toBe(200);
      expect(res.body.clearedActiveModel).toBe(selected === 'target');
      expect(readUserSettings()).toMatchObject({
        model: { name: selected === 'target' ? '' : 'keep' },
        modelProviders: {
          openai: [{ id: 'keep' }, { id: 'broken', wireApi: 'bogus' }],
        },
      });
    },
  );

  // 【補足】ランタイム同期が失敗しても、削除は永続化済みなので 200 で返し、runtimeSync: failed を添えることを検証。
  // 同期時点で既にファイルが更新されていること、通知が同期より先に行われること
  // （mock.invocationCallOrder で呼び出し順を比較）も確認する。
  it('reports degraded runtime sync after the model removal is persisted', async () => {
    writeUserSettings({ modelProviders: { openai: [{ id: 'gpt-4o' }] } });
    let modelProvidersAtSync: unknown;
    const syncModelProvidersRuntime = vi.fn(async () => {
      modelProvidersAtSync = readUserSettings()['modelProviders'];
      return { status: 'failed' as const };
    });
    const { app, broadcastSettingsChanged } = makeApp({
      syncModelProvidersRuntime,
    });

    const res = await request(app)
      .delete('/workspace/models')
      .send({ authType: 'openai', modelId: 'gpt-4o' });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      removed: true,
      runtimeSync: { status: 'failed' },
    });
    expect(syncModelProvidersRuntime).toHaveBeenCalledOnce();
    expect(syncModelProvidersRuntime).toHaveBeenCalledWith(
      SettingScope.User,
      'DELETE',
    );
    expect(modelProvidersAtSync).toEqual({ openai: [] });
    expect(broadcastSettingsChanged.mock.invocationCallOrder[0]).toBeLessThan(
      syncModelProvidersRuntime.mock.invocationCallOrder[0]!,
    );
  });

  // 【補足】ワークスペース設定が modelProviders を所有している場合、書き込み・通知・同期が
  // ワークスペーススコープで行われることを検証する。
  it('writes to the workspace scope when the workspace owns modelProviders', async () => {
    writeWorkspaceSettings({
      modelProviders: { openai: [{ id: 'gpt-4o' }, { id: 'deepseek-v4' }] },
    });
    const syncModelProvidersRuntime = vi
      .fn()
      .mockResolvedValue({ status: 'applied' });
    const { app, broadcastSettingsChanged } = makeApp({
      syncModelProvidersRuntime,
    });

    const res = await request(app)
      .delete('/workspace/models')
      .send({ authType: 'openai', modelId: 'gpt-4o' });

    expect(res.status).toBe(200);
    expect(syncModelProvidersRuntime).toHaveBeenCalledWith(
      SettingScope.Workspace,
      'DELETE',
    );
    expect(broadcastSettingsChanged).toHaveBeenCalledWith(
      'modelProviders',
      { openai: [{ id: 'deepseek-v4' }] },
      'workspace',
      undefined,
    );
    expect(readWorkspaceSettings()['modelProviders']).toEqual({
      openai: [{ id: 'deepseek-v4' }],
    });
  });

  // 【補足】同じ id / baseUrl で Chat（wireApi なし）と Responses（wireApi: 'responses'）の 2 経路がある状況。
  // 選択の経路が設定（selectedType: openai-responses）または実行時環境変数（OPENAI_* → Chat）で決まり、
  // 選ばれていない側の兄弟を削除しても、アクティブな選択（model）は維持されることを検証する。
  it.each(['settings', 'runtime env'])(
    'keeps the active API selection from %s when deleting its sibling',
    async (source) => {
      const baseUrl = 'https://api.example/v1';
      const responses = { id: 'same', baseUrl, wireApi: 'responses' };
      writeUserSettings({
        modelProviders: { openai: [{ id: 'same', baseUrl }, responses] },
        model: { name: 'same', baseUrl },
        ...(source === 'settings'
          ? { security: { auth: { selectedType: 'openai-responses' } } }
          : {}),
      });
      const { app } = makeApp({
        env:
          source === 'runtime env'
            ? {
                OPENAI_API_KEY: 'sk-runtime',
                OPENAI_MODEL: 'same',
                OPENAI_BASE_URL: baseUrl,
              }
            : {},
      });
      const res = await request(app)
        .delete('/workspace/models')
        .send({
          authType: source === 'settings' ? 'openai' : 'openai-responses',
          modelId: 'same',
          baseUrl,
        });
      expect(res.status).toBe(200);
      expect(readUserSettings()).toMatchObject({
        model: { name: 'same', baseUrl },
        modelProviders: {
          openai: [source === 'settings' ? responses : { id: 'same', baseUrl }],
        },
      });
    },
  );

  // 【補足】上の逆。Chat 経路が選択中で、その Chat エントリを削除し Responses だけが残る場合は選択を空にする。
  it('clears the selected Chat route when only its Responses sibling survives', async () => {
    const baseUrl = 'https://api.example/v1';
    const responses = { id: 'same', baseUrl, wireApi: 'responses' };
    writeUserSettings({
      modelProviders: { openai: [{ id: 'same', baseUrl }, responses] },
      model: { name: 'same', baseUrl },
      security: { auth: { selectedType: 'openai' } },
    });
    const { app } = makeApp();
    const res = await request(app).delete('/workspace/models').send({
      authType: 'openai',
      modelId: 'same',
      baseUrl,
    });
    expect(res.status).toBe(200);
    expect(res.body.clearedActiveModel).toBe(true);
    expect(readUserSettings()).toMatchObject({
      model: { name: '', baseUrl: '' },
      modelProviders: { openai: [responses] },
    });
  });

  // 【補足】エンドポイント未固定（baseUrl が undefined / 空）の Chat 選択がワークスペース側の selectedType で
  // 決まっている状況で、Responses を削除するケース。ユーザースコープの選択は空にされるが、
  // このワークスペースでは model.name を固定（ピン）して有効な選択を保つ（clearedActiveModel: false）。
  // 他のワークスペースから見ると選択は空になっていることも loadSettings() で確認する。
  it.each([undefined, ''])(
    'preserves an unpinned Chat selection when deleting Responses (baseUrl=%s)',
    async (selectedBaseUrl) => {
      const baseUrl = 'https://gateway.example/v1';
      writeUserSettings({
        modelProviders: {
          openai: [
            { id: 'same', baseUrl },
            { id: 'same', baseUrl, wireApi: 'responses' },
          ],
        },
        model: { name: 'same', baseUrl: selectedBaseUrl },
        security: { auth: { selectedType: 'openai-responses' } },
      });
      writeWorkspaceSettings({
        security: { auth: { selectedType: 'openai' } },
      });
      const { app } = makeApp();
      const res = await request(app)
        .delete('/workspace/models')
        .send({ authType: 'openai-responses', modelId: 'same', baseUrl });
      expect(res.status).toBe(200);
      expect(res.body.clearedActiveModel).toBe(false);
      expect(readUserSettings()['model']).toEqual({ name: '', baseUrl: '' });
      expect(readWorkspaceSettings()['model']).toMatchObject({ name: 'same' });
      const current = loadSettings(workspace, {
        skipLoadEnvironment: true,
        workspaceTrusted: true,
      }).merged;
      expect(current.model?.name).toBe('same');
      expect(current.security?.auth?.selectedType).toBe('openai');
      const otherWorkspace = fs.mkdtempSync(
        path.join(os.tmpdir(), 'qwen-empty-workspace-'),
      );
      try {
        expect(
          loadSettings(otherWorkspace, {
            skipLoadEnvironment: true,
            workspaceTrusted: true,
          }).merged.model?.name,
        ).toBe('');
      } finally {
        fs.rmSync(otherWorkspace, { recursive: true, force: true });
      }
    },
  );

  // 【補足】baseUrl 未設定の Chat 選択は、別エンドポイントの Responses エントリを削除しても維持される。
  it('preserves an unpinned Chat route with no configured URL when deleting another endpoint', async () => {
    const baseUrl = 'https://responses.example/v1';
    writeUserSettings({
      modelProviders: {
        openai: [{ id: 'same' }, { id: 'same', baseUrl, wireApi: 'responses' }],
      },
      model: { name: 'same' },
      security: { auth: { selectedType: 'openai' } },
    });
    const { app } = makeApp();
    const response = await request(app)
      .delete('/workspace/models')
      .send({ authType: 'openai-responses', modelId: 'same', baseUrl });
    expect(response.status).toBe(200);
    expect(response.body.clearedActiveModel).toBe(false);
    expect(readUserSettings()['model']).toEqual({ name: 'same' });
  });

  // 【補足】Responses 経路が選択中で、その Responses エントリを削除し Chat だけが残る場合は選択を空にする。
  it('clears the selection when the surviving sibling cannot carry its Responses route', async () => {
    const baseUrl = 'https://api.example/v1';
    writeUserSettings({
      modelProviders: {
        openai: [
          { id: 'same', baseUrl },
          { id: 'same', baseUrl, wireApi: 'responses' },
        ],
      },
      model: { name: 'same', baseUrl },
      security: { auth: { selectedType: 'openai-responses' } },
    });
    const { app } = makeApp();
    const res = await request(app).delete('/workspace/models').send({
      authType: 'openai-responses',
      modelId: 'same',
      baseUrl,
    });
    expect(res.status).toBe(200);
    // The surviving Chat sibling has no `wireApi`, so it can never carry an
    // openai-responses selection — the persisted selection is dangling and
    // must be tombstoned.
    // （訳）残った Chat の兄弟には `wireApi` が無いので openai-responses の選択を担えない。
    // 保存されている選択は宙に浮いた状態なので、tombstone（空文字）にしなければならない。
    expect(res.body.clearedActiveModel).toBe(true);
    expect(readUserSettings()).toMatchObject({
      model: { name: '', baseUrl: '' },
      modelProviders: { openai: [{ id: 'same', baseUrl }] },
    });
  });

  // 【補足】エンドポイント未固定の選択で、同じ id だが別エンドポイント・別認証情報のエントリだけが残る場合は
  // 選択を空にすることを検証する（意図しない接続先へ黙って切り替わるのを防ぐ）。
  it('clears an unpinned selection when only a same-id entry at another endpoint survives', async () => {
    writeUserSettings({
      modelProviders: {
        openai: [
          { id: 'gpt-4o', envKey: 'OPENAI_API_KEY' },
          { id: 'gpt-4o', baseUrl: 'https://gw.internal/v1', envKey: 'GW_KEY' },
        ],
      },
      model: { name: 'gpt-4o', baseUrl: '' },
      security: { auth: { selectedType: 'openai' } },
    });
    const { app } = makeApp();
    const listed = await request(app).get('/workspace/models');
    const target = listed.body.models.find(
      (model: { baseUrl?: string }) => !model.baseUrl,
    );
    const res = await request(app)
      .delete('/workspace/models')
      .send({ ...target, authType: 'openai', modelId: 'gpt-4o' });
    expect(res.status).toBe(200);
    // The selection was not pinned to an endpoint; the surviving same-id entry
    // dials a different endpoint under different credentials, so the selection
    // must not silently re-anchor to it.
    // （訳）選択はエンドポイントに固定されていなかった。残った同じ id のエントリは別の認証情報で別の
    // エンドポイントに接続するので、選択を黙ってそちらに付け替えてはならない。
    expect(res.body.clearedActiveModel).toBe(true);
    expect(readUserSettings()).toMatchObject({
      model: { name: '', baseUrl: '' },
    });
  });

  // 【補足】削除したのがその選択を担える最後のエントリなら、selectedType の種類にかかわらず選択を空にする。
  it('clears the selection when the deleted route was the last entry carrying it', async () => {
    const baseUrl = 'https://api.example/v1';
    writeUserSettings({
      modelProviders: { openai: [{ id: 'same', baseUrl }] },
      model: { name: 'same', baseUrl },
      security: { auth: { selectedType: 'openai-responses' } },
    });
    const { app } = makeApp();
    const res = await request(app)
      .delete('/workspace/models')
      .send({ authType: 'openai', modelId: 'same', baseUrl });
    expect(res.status).toBe(200);
    // selectedType stays 'openai-responses' (an api-less entry cannot carry
    // it), so the cross-wire veto must not suppress the tombstone — otherwise
    // model.name/baseUrl keep pointing at a model that no longer exists.
    // （訳）selectedType は 'openai-responses' のまま（api 指定の無いエントリはそれを担えない）。
    // そのため「経路（wire）が違うので消さない」という拒否判定（veto）が tombstone を抑止してはならない。
    // さもないと model.name / baseUrl が既に存在しないモデルを指したままになる。
    expect(res.body.clearedActiveModel).toBe(true);
    expect(readUserSettings()).toMatchObject({
      model: { name: '', baseUrl: '' },
      modelProviders: { openai: [] },
    });
  });

  // 【補足】環境変数（ANTHROPIC_*）だけで Anthropic が選ばれている場合、同じ id の OpenAI エントリを削除しても
  // 選択は維持されることを検証する（環境変数由来の authType も判定に使う）。
  it('keeps an env-only non-OpenAI selection when deleting a same-id OpenAI entry', async () => {
    const baseUrl = 'https://api.example/v1';
    writeUserSettings({
      modelProviders: { openai: [{ id: 'gpt-4o', baseUrl }] },
      model: { name: 'gpt-4o', baseUrl },
    });
    const { app } = makeApp({
      env: {
        ANTHROPIC_API_KEY: 'sk-ant',
        ANTHROPIC_MODEL: 'gpt-4o',
        ANTHROPIC_BASE_URL: baseUrl,
      },
    });
    const res = await request(app)
      .delete('/workspace/models')
      .send({ authType: 'openai', modelId: 'gpt-4o', baseUrl });
    expect(res.status).toBe(200);
    // The runtime resolves to Anthropic through the environment, so the
    // selection is not anchored to the deleted OpenAI entry's wire — without
    // the env-derived authType this would tombstone a live selection.
    // （訳）実行時は環境変数によって Anthropic に解決されるので、選択は削除した OpenAI エントリの経路に
    // 紐付いていない。環境変数から導出した authType が無ければ、生きている選択を誤って tombstone にしてしまう。
    expect(res.body.clearedActiveModel).toBe(false);
    expect(readUserSettings()).toMatchObject({
      model: { name: 'gpt-4o', baseUrl },
    });
  });

  // 【補足】このワークスペースだけの環境変数（env）で Anthropic が選ばれ、ユーザー共通の環境（baseEnv）は空の場合。
  // ユーザースコープの選択は（ユーザー全体から見れば削除済みモデルを指すので）空にするが、
  // 現在のワークスペースの有効な選択を保つため、ワークスペース設定に model をピンとして書き込む。
  // 別のワークスペースでは選択が空になっていることも確認する。
  it.each(['gpt-4o', 'claude-other'])(
    'does not use workspace-only env to preserve a deleted User selection (%s)',
    async (modelId) => {
      const baseUrl = 'https://api.example/v1';
      writeUserSettings({
        modelProviders: { openai: [{ id: 'gpt-4o', baseUrl }] },
        model: { name: 'gpt-4o', baseUrl },
      });
      const { app } = makeApp({
        baseEnv: {},
        env: {
          ANTHROPIC_API_KEY: 'test-only-key',
          ANTHROPIC_MODEL: modelId,
          ANTHROPIC_BASE_URL: baseUrl,
        },
      });
      const res = await request(app).delete('/workspace/models').send({
        authType: 'openai',
        modelId: 'gpt-4o',
        baseUrl,
      });
      expect(res.status).toBe(200);
      expect(res.body.clearedActiveModel).toBe(false);
      expect(readUserSettings()).toMatchObject({
        model: { name: '', baseUrl: '' },
        modelProviders: { openai: [] },
      });
      expect(readWorkspaceSettings()).toMatchObject({
        model: { name: 'gpt-4o', baseUrl },
      });
      const otherWorkspace = fs.mkdtempSync(
        path.join(os.tmpdir(), 'qwen-other-ws-'),
      );
      try {
        expect(
          loadSettings(otherWorkspace, { skipLoadEnvironment: true }).merged
            .model,
        ).toMatchObject({ name: '', baseUrl: '' });
      } finally {
        fs.rmSync(otherWorkspace, { recursive: true, force: true });
      }
    },
  );

  // 【補足】設定の selectedType が 'anthropic' の場合、同じ id の OpenAI エントリを削除しても選択は維持される。
  it('keeps a non-OpenAI settings selection when deleting a same-id OpenAI entry', async () => {
    const baseUrl = 'https://api.example/v1';
    writeUserSettings({
      modelProviders: {
        anthropic: [{ id: 'gpt-4o', baseUrl, envKey: 'ANTHROPIC_API_KEY' }],
        openai: [{ id: 'gpt-4o', baseUrl }],
      },
      model: { name: 'gpt-4o', baseUrl },
      security: { auth: { selectedType: 'anthropic' } },
    });
    const { app } = makeApp();
    const res = await request(app)
      .delete('/workspace/models')
      .send({ authType: 'openai', modelId: 'gpt-4o', baseUrl });
    expect(res.status).toBe(200);
    // No same-id sibling survives on the selection's wire, so the cross-family
    // veto is what spares the Anthropic selection.
    // （訳）選択の経路上に同じ id の兄弟は残らないので、Anthropic の選択を守っているのは
    // 「プロトコルファミリーが異なる」ことによる拒否判定（cross-family veto）である。
    expect(res.body.clearedActiveModel).toBe(false);
    expect(readUserSettings()).toMatchObject({
      model: { name: 'gpt-4o', baseUrl },
      modelProviders: {
        anthropic: [{ id: 'gpt-4o', baseUrl, envKey: 'ANTHROPIC_API_KEY' }],
        openai: [],
      },
    });
  });

  // 【補足】独自名のプロバイダー（'my-proxy'）でも、providerProtocol で openai に対応付けられていれば、
  // 残った兄弟（Chat）が選択を担えると判定され、選択は維持されることを検証する。
  it('keeps the active selection when a custom-mapped provider has a surviving API sibling', async () => {
    const baseUrl = 'https://p.example/v1';
    writeUserSettings({
      modelProviders: {
        'my-proxy': [
          { id: 'same', baseUrl },
          { id: 'same', baseUrl, wireApi: 'responses' },
        ],
      },
      providerProtocol: { 'my-proxy': 'openai' },
      model: { name: 'same', baseUrl },
      security: { auth: { selectedType: 'openai' } },
    });
    const { app } = makeApp();
    const res = await request(app)
      .delete('/workspace/models')
      .send({ authType: 'openai-responses', modelId: 'same', baseUrl });
    expect(res.status).toBe(200);
    // Only the providerProtocol mapping lets the custom id resolve into the
    // OpenAI family — without it no survivor is recognized and the live
    // selection would be tombstoned.
    // （訳）独自 id を OpenAI ファミリーに解決できるのは providerProtocol の対応付けがあるからこそ。
    // それが無ければ生存者が認識されず、生きている選択が tombstone にされてしまう。
    expect(res.body.clearedActiveModel).toBe(false);
    expect(readUserSettings()).toMatchObject({
      model: { name: 'same', baseUrl },
      modelProviders: {
        'my-proxy': [{ id: 'same', baseUrl }],
      },
    });
  });

  // 【補足】selectedType が共通の 'openai' でも、実体が Responses だけのモデルを削除すれば選択は空になる。
  it('clears canonical Responses selected through the shared OpenAI auth type', async () => {
    const baseUrl = 'https://api.example/v1';
    writeUserSettings({
      modelProviders: {
        openai: [{ id: 'same', baseUrl, wireApi: 'responses' }],
      },
      model: { name: 'same', baseUrl },
      security: { auth: { selectedType: 'openai' } },
    });
    const { app } = makeApp();
    const res = await request(app).delete('/workspace/models').send({
      authType: 'openai-responses',
      modelId: 'same',
      baseUrl,
    });
    expect(res.status).toBe(200);
    expect(readUserSettings()).toMatchObject({
      model: { name: '', baseUrl: '' },
    });
  });

  // 【補足】基本ケース: 選択中のモデルを削除すると model.name が空になり、clearedActiveModel: true が返る。
  it('clears the active model when the deleted model was selected', async () => {
    writeUserSettings({
      modelProviders: { openai: [{ id: 'gpt-4o' }] },
      model: { name: 'gpt-4o' },
    });
    const { app } = makeApp();

    const res = await request(app)
      .delete('/workspace/models')
      .send({ authType: 'openai', modelId: 'gpt-4o' });

    expect(res.status).toBe(200);
    expect(res.body.clearedActiveModel).toBe(true);
    const saved = readUserSettings();
    expect((saved['model'] as { name?: string }).name).toBe('');
    expect(saved['modelProviders']).toEqual({ openai: [] });
  });

  // 【補足】ルートが mutate({ strict: true })（運用者権限を要求する厳格な変更ゲート）付きで登録されていることを検証。
  it('registers the route behind strict mutation gating', async () => {
    writeUserSettings({ modelProviders: { openai: [{ id: 'gpt-4o' }] } });
    const { app, mutate } = makeApp();
    // Force registration to run the handler at least once.
    // （訳）ハンドラーを少なくとも 1 回実行させるためにリクエストを送る。
    await request(app)
      .delete('/workspace/models')
      .send({ authType: 'openai', modelId: 'gpt-4o' });
    expect(mutate).toHaveBeenCalledWith({ strict: true });
  });

  // 【補足】クライアント ID 検証が拒否（自分で 4xx を書いて null を返す）した場合、永続化も通知もせずに終わる。
  it('aborts without persisting when client-id validation rejects', async () => {
    writeUserSettings({ modelProviders: { openai: [{ id: 'gpt-4o' }] } });
    const { app, persistSettings, broadcastSettingsChanged } = makeApp({
      // Emulate the daemon writing a 4xx and returning null to signal "handled".
      // （訳）デーモンが 4xx を書き込み、「処理済み」の合図として null を返す動きを模擬する。
      parseAndValidateClientId: (_req, res) => {
        res.status(400).json({ error: 'bad client id' });
        return null;
      },
    });

    const res = await request(app)
      .delete('/workspace/models')
      .send({ authType: 'openai', modelId: 'gpt-4o' });

    expect(res.status).toBe(400);
    expect(persistSettings).not.toHaveBeenCalled();
    expect(broadcastSettingsChanged).not.toHaveBeenCalled();
  });

  // 【補足】検証済みのクライアント ID が通知に渡されることを検証する。
  // 受け取ったクライアント側は自分が発端の通知を無視できる（二重反映の防止）。
  it('forwards the validated client id to broadcasts so the origin is skipped', async () => {
    writeUserSettings({ modelProviders: { openai: [{ id: 'gpt-4o' }] } });
    const { app, broadcastSettingsChanged } = makeApp({
      parseAndValidateClientId: () => 'client-123',
    });

    const res = await request(app)
      .delete('/workspace/models')
      .send({ authType: 'openai', modelId: 'gpt-4o' });

    expect(res.status).toBe(200);
    expect(broadcastSettingsChanged).toHaveBeenCalledWith(
      'modelProviders',
      { openai: [] },
      'user',
      'client-123',
    );
  });

  // 【補足】登録されていないモデルの削除は 404（model_not_found）で、書き込みは起きない。
  it('returns 404 when the model is not configured', async () => {
    writeUserSettings({ modelProviders: { openai: [{ id: 'gpt-4o' }] } });
    const { app, persistSettings } = makeApp();

    const res = await request(app)
      .delete('/workspace/models')
      .send({ authType: 'openai', modelId: 'missing' });

    expect(res.status).toBe(404);
    expect(res.body).toMatchObject({ code: 'model_not_found' });
    expect(persistSettings).not.toHaveBeenCalled();
  });

  // 【補足】baseUrl まで固定された選択でも、同じ id / baseUrl のモデルを削除すれば name と baseUrl の両方が空になる。
  it('clears the active model by base id even when a baseUrl is pinned', async () => {
    writeUserSettings({
      modelProviders: {
        openai: [{ id: 'gpt-4o', baseUrl: 'https://api.openai.com' }],
      },
      model: { name: 'gpt-4o', baseUrl: 'https://api.openai.com' },
    });
    const { app } = makeApp();

    const res = await request(app).delete('/workspace/models').send({
      authType: 'openai',
      modelId: 'gpt-4o',
      baseUrl: 'https://api.openai.com',
    });

    expect(res.status).toBe(200);
    expect(res.body.clearedActiveModel).toBe(true);
    const saved = readUserSettings();
    const model = saved['model'] as { name?: string; baseUrl?: string };
    expect(model.name).toBe('');
    expect(model.baseUrl).toBe('');
  });

  // 【補足】入力検証: modelId が無ければ 400（invalid_model_id）。
  it('rejects a request missing modelId', async () => {
    writeUserSettings({ modelProviders: { openai: [{ id: 'gpt-4o' }] } });
    const { app, persistSettings } = makeApp();

    const res = await request(app)
      .delete('/workspace/models')
      .send({ authType: 'openai' });

    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ code: 'invalid_model_id' });
    expect(persistSettings).not.toHaveBeenCalled();
  });

  // 【補足】その他の不正入力の表: authType 欠落、baseUrl が文字列でない / 長すぎる、フィールドが長すぎる。
  const invalidCases: Array<[Record<string, unknown>, string]> = [
    [{ modelId: 'gpt-4o' }, 'invalid_auth_type'],
    [
      { authType: 'openai', modelId: 'gpt-4o', baseUrl: 42 },
      'invalid_base_url',
    ],
    // A too-long baseUrl reports invalid_base_url (not the misleading
    // "must be a string") — length and type are validated separately.
    // （訳）長すぎる baseUrl は（誤解を招く「文字列でなければならない」ではなく）invalid_base_url を返す。
    // 長さと型は別々に検証している。
    [
      { authType: 'openai', modelId: 'gpt-4o', baseUrl: 'a'.repeat(2000) },
      'invalid_base_url',
    ],
    [{ authType: 'a'.repeat(2000), modelId: 'gpt-4o' }, 'invalid_field'],
  ];
  it.each(invalidCases)('rejects invalid input (%o)', async (payload, code) => {
    writeUserSettings({ modelProviders: { openai: [{ id: 'gpt-4o' }] } });
    const { app, persistSettings } = makeApp();

    const res = await request(app).delete('/workspace/models').send(payload);

    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ code });
    expect(persistSettings).not.toHaveBeenCalled();
  });

  // 【補足】永続化が例外で失敗した場合は 500（internal_error）で、変更通知は送らない。
  it('returns 500 when persistence fails', async () => {
    writeUserSettings({ modelProviders: { openai: [{ id: 'gpt-4o' }] } });
    const { app, persistSettings, broadcastSettingsChanged } = makeApp();
    persistSettings.mockRejectedValueOnce(new Error('disk full'));

    const res = await request(app)
      .delete('/workspace/models')
      .send({ authType: 'openai', modelId: 'gpt-4o' });

    expect(res.status).toBe(500);
    expect(res.body).toMatchObject({ code: 'internal_error' });
    expect(broadcastSettingsChanged).not.toHaveBeenCalled();
  });

  // 【補足】複数キーの書き込みが途中で失敗した（WorkspaceSettingsPartialPersistError）場合、
  // 500 + committedKeys を返しつつ、書き込み済みのキー（modelProviders）だけは通知・ランタイム同期することを検証。
  // クライアントの表示がファイルの実際の状態とずれないようにするため。
  it('broadcasts committed writes on a partial persistence failure', async () => {
    writeUserSettings({
      modelProviders: { openai: [{ id: 'gpt-4o' }] },
      model: { name: 'gpt-4o' },
    });
    const syncModelProvidersRuntime = vi
      .fn()
      .mockResolvedValue({ status: 'applied' as const });
    const { app, persistSettings, broadcastSettingsChanged } = makeApp({
      syncModelProvidersRuntime,
    });
    persistSettings.mockImplementationOnce(async (_ws, writes) => {
      // modelProviders committed, model.name/baseUrl did not.
      // （訳）modelProviders は書き込み済み、model.name / baseUrl は未書き込み、という状況を作る。
      throw new WorkspaceSettingsPartialPersistError(
        'partial',
        [writes[0]],
        new Error('disk full'),
      );
    });

    const res = await request(app)
      .delete('/workspace/models')
      .send({ authType: 'openai', modelId: 'gpt-4o' });

    expect(res.status).toBe(500);
    expect(res.body).toMatchObject({
      code: 'partial_persist_error',
      committedKeys: ['modelProviders'],
    });
    // The committed modelProviders write is broadcast; the uncommitted ones are not.
    // （訳）書き込み済みの modelProviders だけを通知し、未書き込みのキーは通知しない。
    expect(broadcastSettingsChanged).toHaveBeenCalledTimes(1);
    expect(broadcastSettingsChanged).toHaveBeenCalledWith(
      'modelProviders',
      { openai: [] },
      'user',
      undefined,
    );
    expect(syncModelProvidersRuntime).toHaveBeenCalledExactlyOnceWith(
      SettingScope.User,
      'DELETE',
    );
  });

  // 【補足】ワークスペースが modelProviders と imageModel を、ユーザーが voiceModel を持つ「複数スコープにまたがる削除」。
  // 全部成功した場合と、ワークスペース分だけ書き込めてユーザー分が失敗した場合（user-uncommitted）で、
  // ランタイム同期に渡すスコープが「実際に書き込めたスコープ」に一致することを検証する。
  // 【推測】両方成功時に User を渡すのは、User スコープの変更が全ワークスペースに影響するより広い範囲だから。
  // getMockImplementation() で本物の永続化を取り出し、ワークスペース分だけ書いてから部分失敗を投げている。
  it.each(['success', 'user-uncommitted'] as const)(
    'synchronizes the actual committed scopes after a mixed-scope deletion (%s)',
    async (scenario) => {
      writeWorkspaceSettings({
        modelProviders: { openai: [{ id: 'removed' }] },
        imageModel: 'removed',
      });
      writeUserSettings({ voiceModel: 'removed' });
      const syncModelProvidersRuntime = vi
        .fn()
        .mockResolvedValue({ status: 'applied' as const });
      const { app, persistSettings } = makeApp({ syncModelProvidersRuntime });
      if (scenario !== 'success') {
        const persist = persistSettings.getMockImplementation()!;
        persistSettings.mockImplementationOnce(
          async (ws, writes, assertOpen) => {
            const committed = writes.filter(
              (write) => write.scope === SettingScope.Workspace,
            );
            await persist(ws, committed, assertOpen);
            throw new WorkspaceSettingsPartialPersistError(
              'partial',
              committed,
              new Error('disk full'),
            );
          },
        );
      }
      const res = await request(app).delete('/workspace/models').send({
        authType: 'openai',
        modelId: 'removed',
      });
      expect(res.status).toBe(scenario === 'success' ? 200 : 500);
      expect(readWorkspaceSettings()).toMatchObject({
        modelProviders: { openai: [] },
        imageModel: '',
      });
      expect(readUserSettings()['voiceModel']).toBe(
        scenario === 'user-uncommitted' ? 'removed' : '',
      );
      expect(syncModelProvidersRuntime).toHaveBeenCalledExactlyOnceWith(
        scenario === 'user-uncommitted'
          ? SettingScope.Workspace
          : SettingScope.User,
        'DELETE',
      );
    },
  );

  // 【補足】前後に空白のある authType / modelId も trim してから照合することを検証する。
  it('trims whitespace-padded fields before matching', async () => {
    writeUserSettings({
      modelProviders: { openai: [{ id: 'gpt-4o' }, { id: 'deepseek-v4' }] },
    });
    const { app } = makeApp();

    const res = await request(app)
      .delete('/workspace/models')
      .send({ authType: '  openai ', modelId: ' gpt-4o  ' });

    expect(res.status).toBe(200);
    expect(readUserSettings()['modelProviders']).toEqual({
      openai: [{ id: 'deepseek-v4' }],
    });
  });

  // 【補足】削除したモデルはカンマ区切りの modelFallbacks からも取り除かれ、その変更が通知されることを検証。
  it('scrubs the deleted model from modelFallbacks', async () => {
    writeUserSettings({
      modelProviders: { openai: [{ id: 'gpt-4o' }, { id: 'deepseek-v4' }] },
      modelFallbacks: 'gpt-4o,deepseek-v4',
    });
    const { app, broadcastSettingsChanged } = makeApp();

    const res = await request(app)
      .delete('/workspace/models')
      .send({ authType: 'openai', modelId: 'gpt-4o' });

    expect(res.status).toBe(200);
    // modelFallbacks requiresRestart, so the response flags it.
    // （訳）modelFallbacks は再起動が必要な設定（requiresRestart）なので、応答でそれを知らせる。
    expect(res.body.requiresRestart).toBe(true);
    expect(readUserSettings()['modelFallbacks']).toBe('deepseek-v4');
    expect(broadcastSettingsChanged).toHaveBeenCalledWith(
      'modelFallbacks',
      'deepseek-v4',
      'user',
      undefined,
    );
  });

  it('clears a workspace-scoped active selection when providers are user-owned', async () => {
    // modelProviders live in user scope, but the active model selection lives in
    // workspace scope. Clearing must target the workspace scope, since a
    // user-scope tombstone wouldn't override the higher-precedence workspace
    // value.
    //
    // 日本語
    // modelProviders はユーザースコープにあるが、アクティブなモデル選択はワークスペーススコープにある。
    // ユーザースコープに tombstone を書いても優先度の高いワークスペースの値を上書きできないので、
    // 選択の消去はワークスペーススコープに対して行わなければならない。
    writeUserSettings({ modelProviders: { openai: [{ id: 'gpt-4o' }] } });
    writeWorkspaceSettings({ model: { name: 'gpt-4o' } });
    const { app, broadcastSettingsChanged } = makeApp();

    const res = await request(app)
      .delete('/workspace/models')
      .send({ authType: 'openai', modelId: 'gpt-4o' });

    expect(res.status).toBe(200);
    expect(res.body.clearedActiveModel).toBe(true);
    // Providers emptied in user scope; active selection cleared in workspace.
    // （訳）プロバイダーはユーザースコープで空になり、アクティブな選択はワークスペースで消去される。
    expect(readUserSettings()['modelProviders']).toEqual({ openai: [] });
    expect((readWorkspaceSettings()['model'] as { name?: string }).name).toBe(
      '',
    );
    expect(broadcastSettingsChanged).toHaveBeenCalledWith(
      'model.name',
      '',
      'workspace',
      undefined,
    );
  });

  it('clears the active model when the stored baseUrl carries credentials the request sanitized', async () => {
    // The providers status sanitizes credential-bearing URLs, so the delete
    // target's baseUrl differs from the stored one. Removal still succeeds via
    // the id-only fallback, and the active clear must compare against the stored
    // (raw) baseUrl — not the sanitized request — to recognize the selection.
    //
    // 日本語
    // プロバイダー状態の応答は認証情報を含む URL をサニタイズするので、削除対象の baseUrl は保存値と異なる。
    // 削除自体は id のみでの照合（フォールバック）で成功するが、アクティブな選択の消去判定は、
    // サニタイズ済みのリクエスト値ではなく保存されている（生の）baseUrl と比較して選択を認識しなければならない。
    writeUserSettings({
      modelProviders: {
        openai: [{ id: 'gpt-4o', baseUrl: 'https://key@api.example.com' }],
      },
      model: { name: 'gpt-4o', baseUrl: 'https://key@api.example.com' },
    });
    const { app } = makeApp();

    const res = await request(app).delete('/workspace/models').send({
      authType: 'openai',
      modelId: 'gpt-4o',
      baseUrl: 'https://api.example.com',
    });

    expect(res.status).toBe(200);
    expect(res.body.clearedActiveModel).toBe(true);
    const model = readUserSettings()['model'] as {
      name?: string;
      baseUrl?: string;
    };
    expect(model.name).toBe('');
    expect(model.baseUrl).toBe('');
  });

  it('tombstones an inherited workspace selection when its own provider entry shadowed a surviving User entry', async () => {
    // `modelProviders` replaces on merge, so the workspace-owned `openai` list
    // shadows the User's. Deleting the workspace entry leaves the inherited
    // `model.name` dangling in this workspace while the User view still
    // resolves its own entry — so the User must keep its selection and the
    // Workspace must get the tombstone pair, else the merge keeps 'gpt-4o'
    // over an empty provider list.
    //
    // 日本語
    // `modelProviders` はマージ時に置き換えられるので、ワークスペースが持つ `openai` リストがユーザーのものを覆い隠す。
    // ワークスペース側のエントリを削除すると、このワークスペースでは継承した `model.name` が宙に浮く一方、
    // ユーザー側の見え方では自分のエントリに解決できる。したがってユーザーは選択を保ち、ワークスペースには
    // tombstone の組（name / baseUrl の空文字）を書く必要がある。さもないとマージ結果が空のプロバイダー一覧の上で
    // 'gpt-4o' を保持してしまう。
    writeUserSettings({
      modelProviders: {
        openai: [
          { id: 'gpt-4o', baseUrl: 'https://user-gw/v1', envKey: 'USER_KEY' },
        ],
      },
      model: { name: 'gpt-4o' },
      security: { auth: { selectedType: 'openai' } },
    });
    writeWorkspaceSettings({
      modelProviders: {
        openai: [
          { id: 'gpt-4o', baseUrl: 'https://ws-gw/v1', envKey: 'WS_KEY' },
        ],
      },
    });
    const { app, broadcastSettingsChanged } = makeApp();

    const res = await request(app).delete('/workspace/models').send({
      authType: 'openai',
      modelId: 'gpt-4o',
      baseUrl: 'https://ws-gw/v1',
    });

    expect(res.status).toBe(200);
    expect(res.body.clearedActiveModel).toBe(true);
    expect(readWorkspaceSettings()['modelProviders']).toEqual({ openai: [] });
    expect(readWorkspaceSettings()['model']).toEqual({ name: '', baseUrl: '' });
    expect(readUserSettings()['model']).toEqual({ name: 'gpt-4o' });
    expect(readUserSettings()['modelProviders']).toEqual({
      openai: [
        { id: 'gpt-4o', baseUrl: 'https://user-gw/v1', envKey: 'USER_KEY' },
      ],
    });
    expect(
      loadSettings(workspace, {
        skipLoadEnvironment: true,
        workspaceTrusted: true,
      }).merged.model?.name,
    ).toBe('');
    expect(broadcastSettingsChanged).toHaveBeenCalledWith(
      'model.name',
      '',
      'workspace',
      undefined,
    );
    expect(broadcastSettingsChanged).toHaveBeenCalledWith(
      'model.baseUrl',
      '',
      'workspace',
      undefined,
    );
  });

  it('pins the inherited name but never a credential-bearing baseUrl into the workspace file', async () => {
    // Same shape as 'does not use workspace-only env to preserve a deleted
    // User selection', but the stored baseUrl carries userinfo. The pin must
    // keep the name and tombstone the baseUrl rather than copy the credential
    // out of ~/.qwen/settings.json into the shareable .qwen/settings.json.
    //
    // 日本語
    // 'does not use workspace-only env to preserve a deleted User selection' と同じ構図だが、
    // 保存されている baseUrl に userinfo（認証情報）が含まれる。ピン留めでは name は残し、baseUrl は tombstone にする。
    // 認証情報を ~/.qwen/settings.json から共有されうる .qwen/settings.json へ複製してはならないため。
    // 【補足】ワークスペースのファイルだけでなく、すべての通知内容にも 'key@' が含まれないことを確認している。
    const storedBaseUrl = 'https://key@api.example.com';
    writeUserSettings({
      modelProviders: { openai: [{ id: 'gpt-4o', baseUrl: storedBaseUrl }] },
      model: { name: 'gpt-4o', baseUrl: storedBaseUrl },
    });
    const { app, broadcastSettingsChanged } = makeApp({
      baseEnv: {},
      env: {
        ANTHROPIC_API_KEY: 'test-only-key',
        ANTHROPIC_MODEL: 'claude-other',
        ANTHROPIC_BASE_URL: 'https://api.example/v1',
      },
    });

    const res = await request(app).delete('/workspace/models').send({
      authType: 'openai',
      modelId: 'gpt-4o',
      baseUrl: 'https://api.example.com',
    });

    expect(res.status).toBe(200);
    expect(res.body.clearedActiveModel).toBe(false);
    expect(readUserSettings()).toMatchObject({
      model: { name: '', baseUrl: '' },
      modelProviders: { openai: [] },
    });
    expect(readWorkspaceSettings()['model']).toEqual({
      name: 'gpt-4o',
      baseUrl: '',
    });
    expect(JSON.stringify(readWorkspaceSettings())).not.toContain('key@');
    for (const call of broadcastSettingsChanged.mock.calls) {
      expect(JSON.stringify(call)).not.toContain('key@');
    }
    expect(broadcastSettingsChanged).toHaveBeenCalledWith(
      'model.name',
      'gpt-4o',
      'workspace',
      undefined,
    );
  });

  it('does not pin half of the model pair next to a workspace-owned model.name', async () => {
    // `model` deep-merges field-wise, so the workspace's own name is paired
    // with the User's baseUrl in the merged view. Clearing the User source
    // must not copy that baseUrl up into the workspace file, where it would be
    // paired with a name it never belonged to.
    //
    // 日本語
    // `model` はフィールド単位で深いマージ（deep merge）をされるので、マージ後の見え方ではワークスペース自身の name と
    // ユーザーの baseUrl が組になる。ユーザー側の選択を消すときに、その baseUrl をワークスペースのファイルへ
    // 持ち上げてはならない。そこでは本来無関係な name と組になってしまうため。
    const baseUrl = 'https://my-gw/v1';
    writeWorkspaceSettings({ model: { name: 'ws-model' } });
    writeUserSettings({
      model: { name: 'gpt-4o', baseUrl },
      modelProviders: { openai: [{ id: 'gpt-4o', baseUrl }] },
    });
    const { app, broadcastSettingsChanged } = makeApp();

    const res = await request(app).delete('/workspace/models').send({
      authType: 'openai',
      modelId: 'gpt-4o',
      baseUrl,
    });

    expect(res.status).toBe(200);
    expect(res.body.clearedActiveModel).toBe(false);
    expect(readWorkspaceSettings()['model']).toEqual({ name: 'ws-model' });
    expect(readUserSettings()).toMatchObject({
      model: { name: '', baseUrl: '' },
      modelProviders: { openai: [] },
    });
    expect(
      broadcastSettingsChanged.mock.calls.filter(
        ([key, , scope]) =>
          scope === 'workspace' && String(key).startsWith('model.'),
      ),
    ).toEqual([]);
  });

  it('does not create a workspace settings file on an ordinary User-only delete', async () => {
    // Control for the Workspace tombstone: when the User scope owns the whole
    // selection and clears it itself, nothing may be written to the workspace
    // — a stray empty pair there would override every later /model pick that
    // persists to the User scope.
    //
    // 日本語
    // ワークスペースへの tombstone に対する対照実験: ユーザースコープが選択全体を所有し、自分で消去する場合は
    // ワークスペースに何も書いてはならない。そこに余計な空の組が残ると、以後ユーザースコープに保存される
    // /model での選択をすべて上書きしてしまう。
    writeUserSettings({
      modelProviders: { openai: [{ id: 'gpt-4o' }] },
      model: { name: 'gpt-4o' },
    });
    const { app, broadcastSettingsChanged } = makeApp();

    const res = await request(app)
      .delete('/workspace/models')
      .send({ authType: 'openai', modelId: 'gpt-4o' });

    expect(res.status).toBe(200);
    expect(res.body.clearedActiveModel).toBe(true);
    expect(readUserSettings()['model']).toEqual({ name: '', baseUrl: '' });
    expect(fs.existsSync(path.join(workspace, '.qwen', 'settings.json'))).toBe(
      false,
    );
    expect(
      broadcastSettingsChanged.mock.calls.filter(
        ([, , scope]) => scope === 'workspace',
      ),
    ).toEqual([]);
  });

  it('scrubs modelFallbacks in its own owning scope, not the providers scope', async () => {
    // Providers are user-owned but modelFallbacks lives in workspace scope; the
    // scrub must read and rewrite the workspace value.
    // （訳）プロバイダーはユーザー所有だが modelFallbacks はワークスペーススコープにある。
    // 除去処理はワークスペースの値を読み、書き換えなければならない。
    writeUserSettings({
      modelProviders: { openai: [{ id: 'gpt-4o' }, { id: 'deepseek-v4' }] },
    });
    writeWorkspaceSettings({ modelFallbacks: 'gpt-4o,deepseek-v4' });
    const { app, broadcastSettingsChanged } = makeApp();

    const res = await request(app)
      .delete('/workspace/models')
      .send({ authType: 'openai', modelId: 'gpt-4o' });

    expect(res.status).toBe(200);
    expect(readWorkspaceSettings()['modelFallbacks']).toBe('deepseek-v4');
    // The user scope never carried modelFallbacks, so it isn't written there.
    // （訳）ユーザースコープには元々 modelFallbacks が無いので、そこには書き込まない。
    expect(readUserSettings()['modelFallbacks']).toBeUndefined();
    expect(broadcastSettingsChanged).toHaveBeenCalledWith(
      'modelFallbacks',
      'deepseek-v4',
      'workspace',
      undefined,
    );
  });

  // 【補足】同じ id（gpt-4o）の別エンドポイントがまだ残る場合、素の id で書かれたフォールバックは維持し、
  // requiresRestart も false、modelFallbacks の通知も送らないことを検証する。
  it('keeps a fallback when another provider still has the same base id', async () => {
    writeUserSettings({
      modelProviders: {
        openai: [
          { id: 'gpt-4o', baseUrl: 'https://api.openai.com' },
          { id: 'gpt-4o', baseUrl: 'https://azure.example' },
        ],
      },
      modelFallbacks: 'gpt-4o,deepseek-v4',
    });
    const { app, broadcastSettingsChanged } = makeApp();

    const res = await request(app).delete('/workspace/models').send({
      authType: 'openai',
      modelId: 'gpt-4o',
      baseUrl: 'https://api.openai.com',
    });

    expect(res.status).toBe(200);
    // The other gpt-4o variant remains, so the bare-id fallback is kept.
    // （訳）もう一方の gpt-4o が残るので、素の id によるフォールバックは保持される。
    expect(readUserSettings()['modelFallbacks']).toBe('gpt-4o,deepseek-v4');
    expect(res.body.requiresRestart).toBe(false);
    expect(broadcastSettingsChanged).not.toHaveBeenCalledWith(
      'modelFallbacks',
      expect.anything(),
      expect.anything(),
      expect.anything(),
    );
  });
});

// 【補足】一覧（GET）とコンテキストウィンドウ更新（PATCH）を中心に、モデル設定ルート全般を検証する。
describe('model configuration routes', () => {
  // 【補足】ユーザーが openai、ワークスペースが無関係な gemini バケットを持つ状況で、ユーザーのモデルを
  // PATCH / DELETE すると、ランタイム同期に User スコープとメソッド名が渡り、ワークスペース設定は変わらない。
  // `request(app)[method](...)` は 'patch' / 'delete' を文字列で選んでメソッド呼び出しする書き方。
  it.each(['patch', 'delete'] as const)(
    'forwards the user write scope for %s beside an unrelated workspace bucket',
    async (method) => {
      writeUserSettings({ modelProviders: { openai: [{ id: 'user' }] } });
      writeWorkspaceSettings({
        modelProviders: { gemini: [{ id: 'workspace' }] },
      });
      const sync = vi.fn(async () => ({ status: 'applied' as const }));
      const { app } = makeApp({ syncModelProvidersRuntime: sync });
      const listed = await request(app).get('/workspace/models');
      const target = listed.body.models.find(
        (model: { modelId: string }) => model.modelId === 'user',
      );
      const response = await request(app)
        [method]('/workspace/models')
        .send({
          ...target,
          contextWindowSize: 65536,
        });
      expect(response.status).toBe(200);
      expect(sync).toHaveBeenCalledExactlyOnceWith(
        SettingScope.User,
        method.toUpperCase(),
      );
      expect(readWorkspaceSettings()['modelProviders']).toEqual({
        gemini: [{ id: 'workspace' }],
      });
    },
  );

  // 【補足】voiceModel の照合は音声ランタイムと同じ解釈（前後の空白・改行を除去）で行い、一致すれば空にする。
  // 文字列でない値（数値・真偽値）はモデル参照とみなさず、そのまま残すことを検証する。
  it.each([
    { voiceModel: ' qwen3-asr-flash ', expected: '' },
    { voiceModel: 'qwen3-asr-flash\n', expected: '' },
    { voiceModel: 5, expected: 5 },
    { voiceModel: false, expected: false },
  ])(
    'removes a model using voice runtime parsing ($voiceModel)',
    async ({ voiceModel, expected }) => {
      writeUserSettings({
        modelProviders: {
          openai: [
            {
              id: 'qwen3-asr-flash',
              baseUrl: 'https://voice.example/v1',
              envKey: 'VOICE_KEY',
              voiceOnly: true,
            },
          ],
        },
        voiceModel,
      });
      const { app } = makeApp();
      const listed = await request(app).get('/workspace/models');
      const response = await request(app)
        .delete('/workspace/models')
        .send(listed.body.models[0]);
      expect(response.status).toBe(200);
      expect(readUserSettings()['voiceModel']).toBe(expected);
    },
  );

  // 【補足】ロール別ピンが文字列でない（数値やオブジェクトの）場合、削除時に書き換えないことを検証する
  // （想定外の値を勝手に壊さない）。
  it.each([
    { key: 'imageModel', value: 5 },
    { key: 'imageModel', value: { id: 'model' } },
    { key: 'advisorModel', value: 5 },
    { key: 'advisorModel', value: { id: 'model' } },
    { key: 'visionModel', value: 5 },
    { key: 'fastModel', value: { id: 'model' } },
    { key: 'compactionModel', value: 5 },
  ])(
    'removes a model without rewriting a non-string $key ($value)',
    async ({ key, value }) => {
      writeUserSettings({
        modelProviders: { openai: [{ id: 'model' }] },
        [key]: value,
      });
      const { app } = makeApp();
      const listed = await request(app).get('/workspace/models');
      expect(listed.status).toBe(200);
      const response = await request(app)
        .delete('/workspace/models')
        .send(listed.body.models[0]);
      expect(response.status).toBe(200);
      expect(response.body.removed).toBe(true);
      const saved = readUserSettings();
      expect(saved[key]).toEqual(value);
      expect(saved['modelProviders']).toEqual({ openai: [] });
    },
  );

  // 【補足】ワークスペースが所有するモデルの contextWindowSize を PATCH すると、ワークスペースの
  // generationConfig.contextWindowSize に保存され、ユーザー設定ファイルはバイト単位で不変であることを検証。
  // ランタイム同期の失敗は runtimeSync: failed として応答に含める。
  it('persists a workspace-owned window and reports runtime sync failure without touching user settings', async () => {
    writeUserSettings({
      $version: 4,
      modelProviders: { openai: [{ id: 'user' }] },
    });
    writeWorkspaceSettings({
      $version: 4,
      modelProviders: {
        openai: [{ id: 'workspace', envKey: 'WORKSPACE_KEY' }],
      },
    });
    const before = fs.readFileSync(path.join(home, 'settings.json'), 'utf8');
    const sync = vi.fn(async () => ({ status: 'failed' as const }));
    const { app, broadcastSettingsChanged } = makeApp({
      syncModelProvidersRuntime: sync,
    });
    const listed = await request(app).get('/workspace/models');
    const target = listed.body.models.find(
      (model: { modelId: string }) => model.modelId === 'workspace',
    );
    const response = await request(app)
      .patch('/workspace/models')
      .send({ key: target.key, contextWindowSize: 65536 });
    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      updated: true,
      requiresRestart: true,
      runtimeSync: { status: 'failed' },
    });
    expect(sync).toHaveBeenCalledOnce();
    expect(sync).toHaveBeenCalledWith(SettingScope.Workspace, 'PATCH');
    expect(readWorkspaceSettings()).toMatchObject({
      modelProviders: {
        openai: [
          {
            id: 'workspace',
            envKey: 'WORKSPACE_KEY',
            generationConfig: { contextWindowSize: 65536 },
          },
        ],
      },
    });
    expect(fs.readFileSync(path.join(home, 'settings.json'), 'utf8')).toBe(
      before,
    );
    expect(broadcastSettingsChanged).toHaveBeenCalledWith(
      'modelProviders',
      undefined,
      'workspace',
      undefined,
    );
  });
  // 【補足】設定ファイル書き込み関数（updateSettingsFilePreservingFormat: JSONC のコメントや書式を保って更新）が
  // 失敗（false）を返した場合、500 で返し、通知もファイル変更も起きないことを検証する。
  // vi.spyOn で ESM モジュールの export を差し替え、finally で mockRestore() して元に戻す。
  it('returns 500 without broadcasting when the settings writer refuses a save', async () => {
    writeUserSettings({ modelProviders: { openai: [{ id: 'model' }] } });
    const { app, broadcastSettingsChanged } = makeApp();
    const listed = await request(app).get('/workspace/models');
    const before = fs.readFileSync(path.join(home, 'settings.json'), 'utf8');
    const writer = vi
      .spyOn(jsoncEditor, 'updateSettingsFilePreservingFormat')
      .mockReturnValue(false);
    try {
      const result = await request(app)
        .patch('/workspace/models')
        .send({ key: listed.body.models[0].key, contextWindowSize: 32768 });
      expect(result.status).toBe(500);
      expect(writer).toHaveBeenCalled();
      expect(broadcastSettingsChanged).not.toHaveBeenCalled();
      expect(fs.readFileSync(path.join(home, 'settings.json'), 'utf8')).toBe(
        before,
      );
    } finally {
      writer.mockRestore();
    }
  });

  // 【補足】一覧取得後に設定ファイルが書き換えられ、取得済みの key が古くなった（stale: baseUrl が変わった）
  // 場合や、同じ定義が 2 つあり key が曖昧（ambiguous）な場合、PATCH も DELETE も 409 で、
  // 書き込みも通知も起きないことを検証する（古い画面からの誤操作防止）。
  it.each(['stale', 'ambiguous'])(
    'rejects a %s configuration key without writing or broadcasting',
    async (shape) => {
      const model = { id: 'shared', baseUrl: 'https://original.example/v1' };
      writeUserSettings({ modelProviders: { openai: [model] } });
      const { app, broadcastSettingsChanged } = makeApp();
      const listed = await request(app).get('/workspace/models');
      const target = listed.body.models[0];
      writeUserSettings({
        $version: 4,
        modelProviders: {
          openai:
            shape === 'stale'
              ? [{ ...model, baseUrl: 'https://replacement.example/v1' }]
              : [model, model],
        },
      });
      const before = fs.readFileSync(path.join(home, 'settings.json'), 'utf8');
      const patched = await request(app)
        .patch('/workspace/models')
        .send({ key: target.key, contextWindowSize: 32768 });
      const deleted = await request(app)
        .delete('/workspace/models')
        .send(target);
      expect(patched.status).toBe(409);
      expect(deleted.status).toBe(409);
      expect(fs.readFileSync(path.join(home, 'settings.json'), 'utf8')).toBe(
        before,
      );
      expect(broadcastSettingsChanged).not.toHaveBeenCalled();
    },
  );

  // 【補足】voiceOnly の「サービス用」モデルも一覧に出ること、apiKey などの秘密値が応答に含まれないこと、
  // PATCH で上限を設定・null で解除できることを検証する。通知の値が undefined なのは、秘密値を含みうる
  // modelProviders 全体を送らず「変わったので再取得して」とだけ伝える安全な無効化（invalidation）のため【推測】。
  it('reads service models and saves a context override with safe invalidation', async () => {
    writeUserSettings({
      modelProviders: {
        openai: [
          {
            id: 'asr',
            voiceOnly: true,
            apiKey: 'private',
            generationConfig: { contextWindowSize: 1024 },
          },
        ],
      },
    });
    const { app, broadcastSettingsChanged } = makeApp();
    const response = await request(app).get('/workspace/models');
    expect(response.status).toBe(200);
    expect(JSON.stringify(response.body)).not.toContain('private');
    const key = response.body.models[0].key;
    const update = await request(app)
      .patch('/workspace/models')
      .send({ key, contextWindowSize: 65536 });
    expect(update.status).toBe(200);
    expect(update.body).toEqual({ updated: true, requiresRestart: true });
    expect(broadcastSettingsChanged).toHaveBeenCalledWith(
      'modelProviders',
      undefined,
      'user',
      undefined,
    );
    const configs = await request(app).get('/workspace/models');
    expect(configs.body.models[0].contextWindowSize).toBe(65536);
    const reset = await request(app)
      .patch('/workspace/models')
      .send({ key, contextWindowSize: null });
    expect(reset.status).toBe(200);
    expect(
      (await request(app).get('/workspace/models')).body.models[0]
        .contextWindowSize,
    ).toBeUndefined();
  });
  // 【補足】contextWindowSize の不正値（0、負数、小数、文字列、上限超過、未指定）はすべて 400 で、通知しない。
  it.each([0, -1, 1.5, '100', 10000001, undefined])(
    'rejects invalid context window %s',
    async (contextWindowSize) => {
      const { app, broadcastSettingsChanged } = makeApp();
      const result = await request(app)
        .patch('/workspace/models')
        .send({ key: 'a'.repeat(64), contextWindowSize });
      expect(result.status).toBe(400);
      expect(broadcastSettingsChanged).not.toHaveBeenCalled();
    },
  );
  // 【補足】存在しない key への PATCH は 409、世代が閉じている場合は GET / PATCH とも 503 になることを検証する。
  it('rejects stale targets and closed generations', async () => {
    const { app } = makeApp();
    expect(
      (
        await request(app)
          .patch('/workspace/models')
          .send({ key: 'a'.repeat(64), contextWindowSize: 1 })
      ).status,
    ).toBe(409);
    const { app: closed } = makeApp({
      captureGenerationAssertion: () => () => {
        throw new WorkspaceGenerationClosedError('closed');
      },
    });
    expect((await request(closed).get('/workspace/models')).status).toBe(503);
    expect(
      (
        await request(closed)
          .patch('/workspace/models')
          .send({ key: 'a'.repeat(64), contextWindowSize: 1 })
      ).status,
    ).toBe(503);
  });
});
