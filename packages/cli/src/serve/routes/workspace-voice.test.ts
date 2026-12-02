/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: workspace-voice.ts の registerWorkspaceVoiceRoutes() が登録する音声入力（voice）ルート
// （GET/POST /workspace/voice と POST /workspace/voice/transcribe）の単体テスト。
// 2 種類の組み立て方を使い分けている:
//   1. makeHarness(): server.ts の createServeApp() で本物のサーバーアプリを作り、一時ディレクトリの
//      QWEN_HOME / ワークスペースに実際の settings.json を書いて、認証（Bearer トークン）・Host 検査・
//      設定読み込み・スコープ判定まで含めた統合寄りの検証をする。
//   2. registerWorkspaceVoiceRoutes() を素の express アプリへ直接登録し、依存（persistSettings、
//      broadcastSettingsChanged、acquireVoiceLease、transcribe 等）を vi.fn() で差し替えて細かい分岐を検証する。
// 文字起こし本体（ASR API 呼び出し）は常にモック（transcribe）で、外部通信は発生しない。
// 主な観点: 秘密情報（API キー・URL の認証情報）を漏らさないこと、設定の保存スコープ（User / Workspace）、
// 入力検証、部分保存失敗時の通知、受付リース（admission lease）の取得・返却と中断（drain）時の 503。
import { randomBytes } from 'node:crypto';
import { promises as fsp } from 'node:fs';
import { request as httpRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import * as os from 'node:os';
import * as path from 'node:path';
import express, {
  type NextFunction,
  type Request,
  type Response,
} from 'express';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import {
  SettingScope,
  resetHomeEnvBootstrapForTesting,
} from '../../config/settings.js';
import {
  resetTrustedFoldersForTesting,
  TRUSTED_FOLDERS_FILENAME,
  TrustLevel,
} from '../../config/trustedFolders.js';
import { createServeApp } from '../server.js';
import type { ServeOptions } from '../types.js';
import { registerWorkspaceVoiceRoutes } from './workspace-voice.js';
import { WorkspaceSettingsPartialPersistError } from '../workspace-service/types.js';
import { WorkspaceGenerationClosedError } from '../workspace-registry.js';

// 【補足】stderr への出力（writeStderrLine）をモックし、ログ内容（秘密情報のマスクなど）を検証できるようにする。
// vi.hoisted() で作るのは、vi.mock() のファクトリがファイル先頭へ巻き上げられて先に評価されるため。
const mockWriteStderrLine = vi.hoisted(() => vi.fn());

vi.mock('../../utils/stdioHelpers.js', () => ({
  writeStderrLine: mockWriteStderrLine,
}));

// 【補足】createServeApp() に渡す基本のサーバー設定。トークン 'secret' 付きの HTTP ブリッジモード。
// hostHeader は Host ヘッダー検査（DNS リバインディング対策）を通すために各リクエストへ付ける値。
const baseOpts: ServeOptions = {
  hostname: '127.0.0.1',
  port: 4170,
  mode: 'http-bridge',
  token: 'secret',
};
const hostHeader = `127.0.0.1:${baseOpts.port}`;

// 【補足】テストで書き換える環境変数の元の値。teardown() で復元し、他のテストへ影響を残さない。
const originalQwenHome = process.env['QWEN_HOME'];
const originalTrustedFoldersPath =
  process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'];

// 【補足】makeHarness() が返すテスト用一式。scratch は一時ディレクトリのルート、home は QWEN_HOME、
// workspace はバインドするワークスペース、persistSetting / transcribe は検証用のモック。
interface Harness {
  scratch: string;
  home: string;
  workspace: string;
  persistSetting: ReturnType<typeof vi.fn>;
  transcribe: ReturnType<typeof vi.fn>;
  app: ReturnType<typeof createServeApp>;
}

// 【補足】親ディレクトリを作成してから JSON ファイルを書き出すヘルパー（設定ファイルの準備用）。
async function writeJson(file: string, value: unknown): Promise<void> {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  await fsp.writeFile(file, JSON.stringify(value, null, 2), 'utf8');
}

// 【補足】一時ディレクトリに home / workspace を作り、QWEN_HOME と信頼フォルダーファイルのパスを
// 環境変数で差し替えたうえで createServeApp() を組み立てる。
//   - trusted: 指定時は信頼フォルダーファイルにワークスペースの信頼レベルを書く（未指定なら信頼状態は未設定）。
//   - persistSetting: false なら設定保存関数を渡さない（501 not_implemented の検証用）。
//   - token / hostname: 認証トークンなしやループバック以外のホストでの挙動検証用。
// 設定・信頼フォルダーはモジュール内にキャッシュされるため、reset*ForTesting() でキャッシュを消している。
async function makeHarness(
  opts: {
    persistSetting?: boolean;
    token?: string;
    trusted?: boolean;
    hostname?: string;
  } = {},
): Promise<Harness> {
  const scratch = await fsp.mkdtemp(
    path.join(
      os.tmpdir(),
      `qwen-workspace-voice-${randomBytes(4).toString('hex')}-`,
    ),
  );
  const home = path.join(scratch, 'home');
  const workspace = path.join(scratch, 'workspace');
  await fsp.mkdir(home, { recursive: true });
  await fsp.mkdir(workspace, { recursive: true });
  process.env['QWEN_HOME'] = home;
  process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'] = path.join(
    home,
    TRUSTED_FOLDERS_FILENAME,
  );
  if (opts.trusted !== undefined) {
    await writeJson(path.join(home, TRUSTED_FOLDERS_FILENAME), {
      [workspace]: opts.trusted
        ? TrustLevel.TRUST_FOLDER
        : TrustLevel.DO_NOT_TRUST,
    });
  }
  resetHomeEnvBootstrapForTesting();
  resetTrustedFoldersForTesting();

  const persistSetting = vi.fn(
    async (
      _workspace: string,
      _scope: SettingScope,
      _key: string,
      _value: unknown,
    ) => {},
  );
  const transcribe = vi.fn(async () => ({
    text: 'hello from audio',
    model: 'qwen3-asr-flash',
    transport: 'qwen-asr-chat',
  }));
  const serveOpts: ServeOptions = { ...baseOpts };
  serveOpts.hostname = opts.hostname ?? baseOpts.hostname;
  if ('token' in opts) {
    serveOpts.token = opts.token;
  }
  const deps = {
    boundWorkspace: workspace,
    voiceTranscriber: transcribe,
    ...(opts.persistSetting === false ? {} : { persistSetting }),
  };
  const app = createServeApp(serveOpts, undefined, deps as never);

  return { scratch, home, workspace, persistSetting, transcribe, app };
}

// 【補足】一時ディレクトリを削除し、環境変数とキャッシュを元に戻す後片付け。
async function teardown(h: Harness): Promise<void> {
  await fsp.rm(h.scratch, { recursive: true, force: true });
  if (originalQwenHome === undefined) {
    delete process.env['QWEN_HOME'];
  } else {
    process.env['QWEN_HOME'] = originalQwenHome;
  }
  if (originalTrustedFoldersPath === undefined) {
    delete process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'];
  } else {
    process.env['QWEN_CODE_TRUSTED_FOLDERS_PATH'] = originalTrustedFoldersPath;
  }
  resetHomeEnvBootstrapForTesting();
  resetTrustedFoldersForTesting();
}

// 【補足】ユーザー設定に音声モデル（qwen3-asr-flash）と通常のチャットモデル（gpt-4o）を登録し、
// 音声入力を有効（tap モード、中国語）にする。API キーは env に 'sk-secret' として入れ、
// レスポンスに漏れないことの検証に使う。baseUrl は引数で差し替え可能（認証情報入り URL の検証用）。
async function writeVoiceModelSettings(
  h: Harness,
  baseUrl = 'https://dashscope.example/compatible-mode/v1',
): Promise<void> {
  await writeJson(path.join(h.home, 'settings.json'), {
    modelProviders: {
      openai: [
        {
          id: 'qwen3-asr-flash',
          name: 'Qwen ASR',
          baseUrl,
          envKey: 'DASHSCOPE_API_KEY',
          generationConfig: { contextWindowSize: 65536 },
        },
        {
          id: 'gpt-4o',
          label: 'GPT',
          baseUrl: 'https://example.invalid/v1',
          envKey: 'OPENAI_API_KEY',
        },
      ],
    },
    env: { DASHSCOPE_API_KEY: 'sk-secret' },
    voiceModel: 'qwen3-asr-flash',
    general: { voice: { enabled: true, mode: 'tap', language: 'chinese' } },
  });
}

// 【補足】音声モデルだけを登録し、general.voice は書かない最小構成のユーザー設定。
// folderTrustEnabled=true ならフォルダー信頼機能を有効にする（信頼状態が「不明」のケースを作るため）。
async function writeVoiceProviderSettings(
  h: Harness,
  opts: { folderTrustEnabled?: boolean } = {},
): Promise<void> {
  await writeJson(path.join(h.home, 'settings.json'), {
    modelProviders: {
      openai: [
        {
          id: 'qwen3-asr-flash',
          label: 'Qwen ASR',
          baseUrl: 'https://dashscope.example/compatible-mode/v1',
          envKey: 'DASHSCOPE_API_KEY',
        },
      ],
    },
    env: { DASHSCOPE_API_KEY: 'sk-secret' },
    voiceModel: 'qwen3-asr-flash',
    ...(opts.folderTrustEnabled
      ? { security: { folderTrust: { enabled: true } } }
      : {}),
  });
}

// 【補足】ワークスペース側 .qwen/settings.json に general.voice.enabled を書く。
// ワークスペースが音声設定を「持っている」状態（オプトイン済み）を作り、保存スコープ判定の検証に使う。
async function writeWorkspaceVoiceEnabled(
  h: Harness,
  enabled: boolean,
): Promise<void> {
  await writeJson(path.join(h.workspace, '.qwen', 'settings.json'), {
    general: { voice: { enabled } },
  });
}

// 【補足】各テストの前に新しいハーネス（一時ディレクトリ + サーバーアプリ）を作り、後で必ず片付ける。
describe('workspace voice routes', () => {
  let h: Harness;

  beforeEach(async () => {
    mockWriteStderrLine.mockClear();
    h = await makeHarness();
  });

  afterEach(async () => {
    await teardown(h);
  });

  // 【補足】GET /workspace/voice が音声設定（有効・モード・言語・モデル）と、音声用に使えるモデル一覧
  // （ASR 用の qwen3-asr-flash のみ。gpt-4o は含まない）を返し、API キー・envKey、さらに baseUrl に含まれる
  // ユーザー名・パスワード・クエリ・フラグメントを返さない（baseUrl は正規化される）ことを検証する。
  it.each([
    'https://dashscope.example/compatible-mode/v1',
    'https://private-user:private-password@dashscope.example/compatible-mode/v1?token=private-query#private-fragment',
  ])('GET returns voice metadata without secrets from %s', async (baseUrl) => {
    await writeVoiceModelSettings(h, baseUrl);

    const res = await request(h.app)
      .get('/workspace/voice')
      .set('Host', hostHeader)
      .set('Authorization', 'Bearer secret');

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      v: 1,
      workspaceCwd: h.workspace,
      enabled: true,
      mode: 'tap',
      language: 'chinese',
      voiceModel: 'qwen3-asr-flash',
    });
    expect(res.body.availableVoiceModels).toEqual([
      {
        id: 'qwen3-asr-flash',
        name: 'Qwen ASR',
        baseUrl: 'https://dashscope.example/compatible-mode/v1',
        contextWindow: 65536,
        transport: 'qwen-asr-chat',
      },
    ]);
    const serialized = JSON.stringify(res.body);
    expect(serialized).not.toContain('sk-secret');
    expect(serialized).not.toContain('envKey');
    expect(serialized).not.toMatch(
      /private-user|private-password|private-query|private-fragment/,
    );
  });

  // 【補足】世代ガード（captureGenerationAssertion）が「世代クローズ」を投げる状態では、GET が
  // 503 workspace_runtime_unavailable と Retry-After: 1 を返すことを検証する（ランタイム入れ替え中の扱い）。
  it('GET returns 503 while the workspace generation is closed', async () => {
    const app = express();
    registerWorkspaceVoiceRoutes(app, {
      boundWorkspace: h.workspace,
      mutate: () => (_req: Request, _res: Response, next: NextFunction) =>
        next(),
      safeBody: () => ({}),
      persistSetting: h.persistSetting,
      broadcastSettingsChanged: vi.fn(),
      parseAndValidateClientId: vi.fn(),
      captureGenerationAssertion: () => () => {
        throw new WorkspaceGenerationClosedError();
      },
    });

    const res = await request(app).get('/workspace/voice');

    expect(res.status).toBe(503);
    expect(res.headers['retry-after']).toBe('1');
    expect(res.body.code).toBe('workspace_runtime_unavailable');
  });

  // 【補足】未信頼ワークスペース（isWorkspaceTrusted=false）かつランタイム固有 env が無い場合、
  // ワークスペースの .qwen/settings.json（enabled=true）も .env も読まないことを検証する。
  // 結果は ユーザー設定の enabled=false になり、.env の VOICE_TRUST_LEAK がプロセス環境変数へ漏れない。
  // 未信頼フォルダーの内容でプロセス環境が汚染されるのを防ぐセキュリティ上の確認。
  it('GET skips workspace voice settings for an untrusted runtime without an env snapshot', async () => {
    const originalTrustLeak = process.env['VOICE_TRUST_LEAK'];
    delete process.env['VOICE_TRUST_LEAK'];
    await writeJson(path.join(h.home, 'settings.json'), {
      general: { voice: { enabled: false } },
    });
    await writeWorkspaceVoiceEnabled(h, true);
    await fsp.writeFile(
      path.join(h.workspace, '.env'),
      'VOICE_TRUST_LEAK=project-value',
      'utf8',
    );
    const app = express();
    registerWorkspaceVoiceRoutes(app, {
      boundWorkspace: h.workspace,
      mutate: () => (_req: Request, _res: Response, next: NextFunction) =>
        next(),
      safeBody: () => ({}),
      persistSetting: h.persistSetting,
      broadcastSettingsChanged: vi.fn(),
      parseAndValidateClientId: vi.fn(),
      isWorkspaceTrusted: () => false,
    });

    try {
      const res = await request(app).get('/workspace/voice');

      expect(res.status).toBe(200);
      expect(res.body.enabled).toBe(false);
      expect(process.env['VOICE_TRUST_LEAK']).toBeUndefined();
    } finally {
      if (originalTrustLeak === undefined) {
        delete process.env['VOICE_TRUST_LEAK'];
      } else {
        process.env['VOICE_TRUST_LEAK'] = originalTrustLeak;
      }
    }
  });

  // 【補足】settings.json の位置にディレクトリを作って読み込みを失敗させ、500 internal_error の
  // 定型エラーを返す（例外の詳細を返さない）ことを検証する。
  it('GET returns a structured error when Voice settings are unreadable', async () => {
    await fsp.mkdir(path.join(h.home, 'settings.json'));

    const res = await request(h.app)
      .get('/workspace/voice')
      .set('Host', hostHeader)
      .set('Authorization', 'Bearer secret');

    expect(res.status).toBe(500);
    expect(res.body).toEqual({
      error: 'Failed to load voice settings',
      code: 'internal_error',
    });
  });

  // 【補足】POST /workspace/voice で 4 項目（voiceModel / mode / language / enabled）を更新すると、
  // 更新後の状態を検証した上で、それぞれ User スコープへ persistSetting で保存されることを検証する。
  // 最後の引数 expect.any(Function) は世代チェック用のコールバック（assertGenerationOpen）。
  it('POST updates voice settings only after validating the resulting state', async () => {
    await writeVoiceModelSettings(h);

    const res = await request(h.app)
      .post('/workspace/voice')
      .set('Host', hostHeader)
      .set('Authorization', 'Bearer secret')
      .send({
        enabled: true,
        mode: 'hold',
        language: 'english',
        voiceModel: 'qwen3-asr-flash',
      });

    expect(res.status).toBe(200);
    expect(h.persistSetting).toHaveBeenCalledWith(
      h.workspace,
      SettingScope.User,
      'voiceModel',
      'qwen3-asr-flash',
      expect.any(Function),
    );
    expect(h.persistSetting).toHaveBeenCalledWith(
      h.workspace,
      SettingScope.User,
      'general.voice.mode',
      'hold',
      expect.any(Function),
    );
    expect(h.persistSetting).toHaveBeenCalledWith(
      h.workspace,
      SettingScope.User,
      'general.voice.language',
      'english',
      expect.any(Function),
    );
    expect(h.persistSetting).toHaveBeenCalledWith(
      h.workspace,
      SettingScope.User,
      'general.voice.enabled',
      true,
      expect.any(Function),
    );
  });

  // 【補足】信頼済みワークスペースでも、ワークスペース設定に general.voice.enabled がまだ無ければ
  // User スコープへ保存することを検証する（getVoiceSettingsScope() の判定: 信頼済み かつ ワークスペースが
  // enabled を boolean で持つ場合のみ Workspace）。
  it('POST writes initial trusted workspace voice settings to user scope', async () => {
    await teardown(h);
    h = await makeHarness({ trusted: true });
    await writeVoiceProviderSettings(h);

    const res = await request(h.app)
      .post('/workspace/voice')
      .set('Host', hostHeader)
      .set('Authorization', 'Bearer secret')
      .send({
        enabled: true,
        mode: 'tap',
      });

    expect(res.status).toBe(200);
    expect(h.persistSetting).toHaveBeenCalledWith(
      h.workspace,
      SettingScope.User,
      'general.voice.mode',
      'tap',
      expect.any(Function),
    );
    expect(h.persistSetting).toHaveBeenCalledWith(
      h.workspace,
      SettingScope.User,
      'general.voice.enabled',
      true,
      expect.any(Function),
    );
  });

  // 【補足】信頼済みで、ワークスペース設定が general.voice.enabled を持つ（オプトイン済み）場合は
  // Workspace スコープへ保存することを検証する（ユーザー設定ではワークスペース設定に上書きされて効かないため）。
  it('POST writes trusted workspace voice settings to workspace scope after workspace opt-in', async () => {
    await teardown(h);
    h = await makeHarness({ trusted: true });
    await writeVoiceProviderSettings(h);
    await writeWorkspaceVoiceEnabled(h, false);

    const res = await request(h.app)
      .post('/workspace/voice')
      .set('Host', hostHeader)
      .set('Authorization', 'Bearer secret')
      .send({
        enabled: true,
        mode: 'tap',
      });

    expect(res.status).toBe(200);
    expect(h.persistSetting).toHaveBeenCalledWith(
      h.workspace,
      SettingScope.Workspace,
      'general.voice.mode',
      'tap',
      expect.any(Function),
    );
    expect(h.persistSetting).toHaveBeenCalledWith(
      h.workspace,
      SettingScope.Workspace,
      'general.voice.enabled',
      true,
      expect.any(Function),
    );
  });

  // 【補足】フォルダー信頼が有効だが、このワークスペースの信頼状態が未設定（不明）の場合は、ワークスペース設定が
  // enabled を持っていても User スコープへ保存することを検証する（信頼されていないフォルダーへ書き込まない）。
  it('POST writes unknown-trust workspace voice opt-in settings to user scope', async () => {
    await writeVoiceProviderSettings(h, { folderTrustEnabled: true });
    await writeWorkspaceVoiceEnabled(h, false);

    const res = await request(h.app)
      .post('/workspace/voice')
      .set('Host', hostHeader)
      .set('Authorization', 'Bearer secret')
      .send({
        enabled: true,
        mode: 'tap',
      });

    expect(res.status).toBe(200);
    expect(h.persistSetting).toHaveBeenCalledWith(
      h.workspace,
      SettingScope.User,
      'general.voice.mode',
      'tap',
      expect.any(Function),
    );
    expect(h.persistSetting).toHaveBeenCalledWith(
      h.workspace,
      SettingScope.User,
      'general.voice.enabled',
      true,
      expect.any(Function),
    );
  });

  // 【補足】既知の更新フィールド（enabled / mode / language / voiceModel）が 1 つも無いリクエスト
  // （ここではタイプミスの enabled_）を 400 invalid_voice_update で拒否し、何も保存しないことを検証する。
  it('POST rejects requests without recognized voice update fields', async () => {
    await writeVoiceModelSettings(h);

    const res = await request(h.app)
      .post('/workspace/voice')
      .set('Host', hostHeader)
      .set('Authorization', 'Bearer secret')
      .send({ enabled_: true });

    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({
      code: 'invalid_voice_update',
      error:
        'At least one of `enabled`, `mode`, `language`, or `voiceModel` must be provided',
    });
    expect(h.persistSetting).not.toHaveBeenCalled();
  });

  // 【補足】256 文字を超える voiceModel を 400 invalid_voice_model で拒否することを検証する（入力長の上限）。
  it('POST rejects overlong voiceModel values', async () => {
    await writeVoiceModelSettings(h);

    const res = await request(h.app)
      .post('/workspace/voice')
      .set('Host', hostHeader)
      .set('Authorization', 'Bearer secret')
      .send({ voiceModel: 'x'.repeat(257) });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_voice_model');
    expect(h.persistSetting).not.toHaveBeenCalled();
  });

  // 【補足】一括保存関数 persistSettings が渡されている場合は、個別保存（persistSetting）ではなく
  // persistSettings で 4 項目をまとめて保存し、保存した各項目について settings_changed イベントを
  // 書き込み順に配信（broadcastSettingsChanged）することを検証する。'client-1' は変更元クライアント ID
  // （クライアント側で自分の変更の通知を区別するため）。
  it('POST broadcasts settings_changed for persisted voice settings', async () => {
    await writeVoiceModelSettings(h);
    const broadcastSettingsChanged = vi.fn();
    const persistSettings = vi.fn(async () => {});
    const app = express();
    app.use(express.json({ limit: '10mb' }));
    registerWorkspaceVoiceRoutes(app, {
      boundWorkspace: h.workspace,
      mutate: () => (_req: Request, _res: Response, next: NextFunction) =>
        next(),
      safeBody: (req) => req.body as Record<string, unknown>,
      persistSetting: h.persistSetting,
      persistSettings,
      broadcastSettingsChanged,
      parseAndValidateClientId: vi.fn(() => 'client-1'),
      transcribe: h.transcribe,
    });

    const res = await request(app).post('/workspace/voice').send({
      enabled: true,
      mode: 'hold',
      language: 'english',
      voiceModel: 'qwen3-asr-flash',
    });

    expect(res.status).toBe(200);
    expect(h.persistSetting).not.toHaveBeenCalled();
    expect(persistSettings).toHaveBeenCalledWith(h.workspace, [
      {
        scope: SettingScope.User,
        key: 'voiceModel',
        value: 'qwen3-asr-flash',
      },
      {
        scope: SettingScope.User,
        key: 'general.voice.mode',
        value: 'hold',
      },
      {
        scope: SettingScope.User,
        key: 'general.voice.language',
        value: 'english',
      },
      {
        scope: SettingScope.User,
        key: 'general.voice.enabled',
        value: true,
      },
    ]);
    expect(broadcastSettingsChanged).toHaveBeenNthCalledWith(
      1,
      'voiceModel',
      'qwen3-asr-flash',
      'user',
      'client-1',
    );
    expect(broadcastSettingsChanged).toHaveBeenNthCalledWith(
      2,
      'general.voice.mode',
      'hold',
      'user',
      'client-1',
    );
    expect(broadcastSettingsChanged).toHaveBeenNthCalledWith(
      3,
      'general.voice.language',
      'english',
      'user',
      'client-1',
    );
    expect(broadcastSettingsChanged).toHaveBeenNthCalledWith(
      4,
      'general.voice.enabled',
      true,
      'user',
      'client-1',
    );
  });

  // 【補足】一括保存が途中で失敗した（WorkspaceSettingsPartialPersistError に「書き込み済み 1 件」が入る）場合、
  // 500 を返しつつ、実際に保存された項目（voiceModel）だけは settings_changed を配信することを検証する。
  // 他のクライアントの表示がディスク上の設定とずれないようにするため。
  it('POST broadcasts committed batch voice writes when batch persistence partially fails', async () => {
    await writeVoiceModelSettings(h);
    const broadcastSettingsChanged = vi.fn();
    const persistSettings = vi.fn(async (_workspace, writes) => {
      throw new WorkspaceSettingsPartialPersistError(
        'batch failed',
        [writes[0]!],
        new Error('disk full'),
      );
    });
    const app = express();
    app.use(express.json({ limit: '10mb' }));
    registerWorkspaceVoiceRoutes(app, {
      boundWorkspace: h.workspace,
      mutate: () => (_req: Request, _res: Response, next: NextFunction) =>
        next(),
      safeBody: (req) => req.body as Record<string, unknown>,
      persistSetting: h.persistSetting,
      persistSettings,
      broadcastSettingsChanged,
      parseAndValidateClientId: vi.fn(() => 'client-1'),
      transcribe: h.transcribe,
    });

    const res = await request(app).post('/workspace/voice').send({
      voiceModel: 'qwen3-asr-flash',
      mode: 'hold',
    });

    expect(res.status).toBe(500);
    expect(broadcastSettingsChanged).toHaveBeenCalledTimes(1);
    expect(broadcastSettingsChanged).toHaveBeenCalledWith(
      'voiceModel',
      'qwen3-asr-flash',
      'user',
      'client-1',
    );
  });

  // 【補足】一括保存関数が無く 1 件ずつ保存するフォールバック経路で、2 件目（mode）の保存が失敗した場合も、
  // 保存済みの 1 件目だけ通知し、stderr に「partial persist error … committed=1/2」と記録することを検証する。
  it('POST broadcasts committed fallback voice writes when a later write fails', async () => {
    await writeVoiceModelSettings(h);
    const broadcastSettingsChanged = vi.fn();
    const persistSetting = vi.fn(
      async (
        _workspace: string,
        _scope: SettingScope,
        key: string,
        _value: unknown,
      ) => {
        if (key === 'general.voice.mode') {
          throw new Error('disk full');
        }
      },
    );
    const app = express();
    app.use(express.json({ limit: '10mb' }));
    registerWorkspaceVoiceRoutes(app, {
      boundWorkspace: h.workspace,
      mutate: () => (_req: Request, _res: Response, next: NextFunction) =>
        next(),
      safeBody: (req) => req.body as Record<string, unknown>,
      persistSetting,
      broadcastSettingsChanged,
      parseAndValidateClientId: vi.fn(() => 'client-1'),
      transcribe: h.transcribe,
    });

    const res = await request(app).post('/workspace/voice').send({
      voiceModel: 'qwen3-asr-flash',
      mode: 'hold',
    });

    expect(res.status).toBe(500);
    expect(broadcastSettingsChanged).toHaveBeenCalledOnce();
    expect(broadcastSettingsChanged).toHaveBeenCalledWith(
      'voiceModel',
      'qwen3-asr-flash',
      'user',
      'client-1',
    );
    const error = mockWriteStderrLine.mock.calls[0]?.[0];
    expect(mockWriteStderrLine).toHaveBeenCalledWith(
      expect.stringContaining('partial persist error'),
    );
    expect(error).toContain('committed=1/2');
  });

  // 【補足】保存は成功したが、その後の設定再読み込みに失敗した（保存処理の中で settings.json の位置に
  // ディレクトリを作って読めなくする）場合、500 と「保存済みだが再読込に失敗」の定型エラーを返し、
  // 保存済みの変更通知は 1 回配信することを検証する。
  it('returns a structured error when persisted settings cannot be reloaded', async () => {
    const broadcastSettingsChanged = vi.fn();
    const persistSetting = vi.fn(async () => {
      await fsp.mkdir(path.join(h.home, 'settings.json'));
    });
    const app = express();
    app.use(express.json({ limit: '10mb' }));
    registerWorkspaceVoiceRoutes(app, {
      boundWorkspace: h.workspace,
      mutate: () => (_req: Request, _res: Response, next: NextFunction) =>
        next(),
      safeBody: (req) => req.body as Record<string, unknown>,
      persistSetting,
      broadcastSettingsChanged,
      parseAndValidateClientId: vi.fn(() => 'client-1'),
      transcribe: h.transcribe,
    });

    const res = await request(app)
      .post('/workspace/voice')
      .send({ enabled: false });

    expect(res.status).toBe(500);
    expect(res.body).toEqual({
      error: 'Voice settings persisted but failed to reload',
      code: 'internal_error',
    });
    expect(broadcastSettingsChanged).toHaveBeenCalledOnce();
  });

  // 【補足】音声モデルが未設定のまま有効化しようとすると 400 voice_model_required で拒否することを検証する。
  it('POST rejects enabling voice when no valid voice model is selected', async () => {
    const res = await request(h.app)
      .post('/workspace/voice')
      .set('Host', hostHeader)
      .set('Authorization', 'Bearer secret')
      .send({ enabled: true });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('voice_model_required');
    expect(h.persistSetting).not.toHaveBeenCalled();
  });

  // 【補足】不正な mode（'push'）は invalid_voice_mode、設定に存在しないモデルは unknown_voice_model として
  // 保存前に 400 で拒否することを検証する。
  it('POST rejects invalid voice settings before persisting', async () => {
    await writeVoiceModelSettings(h);

    const invalidMode = await request(h.app)
      .post('/workspace/voice')
      .set('Host', hostHeader)
      .set('Authorization', 'Bearer secret')
      .send({ mode: 'push' });

    expect(invalidMode.status).toBe(400);
    expect(invalidMode.body.code).toBe('invalid_voice_mode');

    const unknownModel = await request(h.app)
      .post('/workspace/voice')
      .set('Host', hostHeader)
      .set('Authorization', 'Bearer secret')
      .send({ voiceModel: 'not-configured' });

    expect(unknownModel.status).toBe(400);
    expect(unknownModel.body.code).toBe('unknown_voice_model');
    expect(h.persistSetting).not.toHaveBeenCalled();
  });

  // 【補足】選択中の音声モデルが使えない設定の場合に有効化を拒否することを検証する:
  //   1. envKey で指定した API キーの環境変数が無い → 'requires <変数名>' を含む invalid_voice_model
  //   2. baseUrl が http（平文）→ 'must use an https baseUrl' を含む invalid_voice_model
  // 音声データを平文で送らないための安全策の確認。
  it('POST rejects enabling voice when the selected model config is unusable', async () => {
    await writeJson(path.join(h.home, 'settings.json'), {
      modelProviders: {
        openai: [
          {
            id: 'qwen3-asr-flash',
            label: 'Qwen ASR',
            baseUrl: 'https://dashscope.example/compatible-mode/v1',
            envKey: 'QWEN_VOICE_TEST_MISSING_KEY',
          },
        ],
      },
      voiceModel: 'qwen3-asr-flash',
    });

    const missingKey = await request(h.app)
      .post('/workspace/voice')
      .set('Host', hostHeader)
      .set('Authorization', 'Bearer secret')
      .send({ enabled: true });

    expect(missingKey.status).toBe(400);
    expect(missingKey.body.code).toBe('invalid_voice_model');
    expect(missingKey.body.error).toContain(
      'requires QWEN_VOICE_TEST_MISSING_KEY',
    );

    await writeJson(path.join(h.home, 'settings.json'), {
      modelProviders: {
        openai: [
          {
            id: 'qwen3-asr-flash',
            label: 'Qwen ASR',
            baseUrl: 'http://dashscope.example/compatible-mode/v1',
          },
        ],
      },
      voiceModel: 'qwen3-asr-flash',
    });

    const insecureBaseUrl = await request(h.app)
      .post('/workspace/voice')
      .set('Host', hostHeader)
      .set('Authorization', 'Bearer secret')
      .send({ enabled: true });

    expect(insecureBaseUrl.status).toBe(400);
    expect(insecureBaseUrl.body.code).toBe('invalid_voice_model');
    expect(insecureBaseUrl.body.error).toContain('must use an https baseUrl');
    expect(h.persistSetting).not.toHaveBeenCalled();
  });

  // 【補足】ユーザー設定の security.allowedInsecureVoiceBaseUrls に完全一致で登録された http の
  // プライベート音声プロバイダーは例外的に許可され、有効化を保存できることを検証する。
  it('POST accepts an exactly allowlisted private voice provider', async () => {
    const baseUrl = 'http://voice.region-a.internal.example/v1';
    await writeJson(path.join(h.home, 'settings.json'), {
      modelProviders: {
        openai: [
          {
            id: 'qwen3-asr-flash',
            label: 'Private Qwen ASR',
            baseUrl,
            envKey: 'PRIVATE_ASR_KEY',
          },
        ],
      },
      env: { PRIVATE_ASR_KEY: 'sk-secret' },
      security: { allowedInsecureVoiceBaseUrls: [baseUrl] },
      voiceModel: 'qwen3-asr-flash',
    });

    const res = await request(h.app)
      .post('/workspace/voice')
      .set('Host', hostHeader)
      .set('Authorization', 'Bearer secret')
      .send({ enabled: true });

    expect(res.status).toBe(200);
    expect(h.persistSetting).toHaveBeenCalledWith(
      h.workspace,
      SettingScope.User,
      'general.voice.enabled',
      true,
      expect.any(Function),
    );
  });

  // 【補足】同じ許可リストをワークスペース設定にだけ書いた場合は無視され、http の baseUrl が拒否されることを検証する
  // （下の英語コメント参照: クローンしたリポジトリが自分で平文通信の許可を与えられないようにするため）。
  it('POST rejects a private voice provider allowlisted only in workspace scope', async () => {
    await teardown(h);
    h = await makeHarness({ trusted: true });
    const baseUrl = 'http://voice.region-a.internal.example/v1';
    // A cloned repo must not be able to self-grant HTTP/private-network voice
    // egress: security.allowedInsecureVoiceBaseUrls is stripped from workspace
    // scope, so the resolver still rejects the cleartext endpoint.
    //
    // 日本語
    // クローンしたリポジトリが、HTTP やプライベートネットワークへの音声送信（egress）の許可を
    // 自分自身に与えられてはならない。security.allowedInsecureVoiceBaseUrls はワークスペーススコープから
    // 取り除かれるため、リゾルバーは引き続きこの平文（cleartext）のエンドポイントを拒否する。
    await writeJson(path.join(h.workspace, '.qwen', 'settings.json'), {
      modelProviders: {
        openai: [
          {
            id: 'qwen3-asr-flash',
            label: 'Private Qwen ASR',
            baseUrl,
            envKey: 'PRIVATE_ASR_KEY',
          },
        ],
      },
      env: { PRIVATE_ASR_KEY: 'sk-secret' },
      security: { allowedInsecureVoiceBaseUrls: [baseUrl] },
      voiceModel: 'qwen3-asr-flash',
    });

    const res = await request(h.app)
      .post('/workspace/voice')
      .set('Host', hostHeader)
      .set('Authorization', 'Bearer secret')
      .send({ enabled: true });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_voice_model');
    expect(res.body.error).toContain('must use an https baseUrl');
    expect(h.persistSetting).not.toHaveBeenCalled();
  });

  // 【補足】無効化（enabled=false）はモデル未設定でも許可され、User スコープへ保存されることを検証する。
  it('POST allows disabling voice without a selected model', async () => {
    const res = await request(h.app)
      .post('/workspace/voice')
      .set('Host', hostHeader)
      .set('Authorization', 'Bearer secret')
      .send({ enabled: false });

    expect(res.status).toBe(200);
    expect(h.persistSetting).toHaveBeenCalledWith(
      h.workspace,
      SettingScope.User,
      'general.voice.enabled',
      false,
      expect.any(Function),
    );
  });

  // 【補足】設定保存関数が渡されていないサーバーでは、POST が 501 not_implemented になることを検証する。
  it('POST reports not implemented when voice settings persistence is unavailable', async () => {
    await teardown(h);
    h = await makeHarness({ persistSetting: false });

    const res = await request(h.app)
      .post('/workspace/voice')
      .set('Host', hostHeader)
      .set('Authorization', 'Bearer secret')
      .send({ enabled: false });

    expect(res.status).toBe(501);
    expect(res.body.code).toBe('not_implemented');
    expect(h.persistSetting).not.toHaveBeenCalled();
  });

  // 【補足】音声バイナリ（Content-Type: audio/wav）を受け取り、データ・MIME タイプ・クエリで指定した
  // 音声モデル・中断シグナル（AbortSignal）を transcribe に渡し、その結果を v: 1 付きで返すことを検証する。
  it('POST /workspace/voice/transcribe accepts binary audio and delegates transcription', async () => {
    await writeVoiceModelSettings(h);

    const res = await request(h.app)
      .post('/workspace/voice/transcribe?voiceModel=qwen3-asr-flash')
      .set('Host', hostHeader)
      .set('Authorization', 'Bearer secret')
      .set('Content-Type', 'audio/wav')
      .send(Buffer.from([1, 2, 3, 4]));

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      v: 1,
      text: 'hello from audio',
      model: 'qwen3-asr-flash',
      transport: 'qwen-asr-chat',
    });
    const call = h.transcribe.mock.calls[0]?.[0] as
      | {
          data: Uint8Array;
          mimeType: string;
          voiceModel: string;
          abortSignal?: AbortSignal;
        }
      | undefined;
    expect(call).toMatchObject({
      mimeType: 'audio/wav',
      voiceModel: 'qwen3-asr-flash',
      abortSignal: expect.any(AbortSignal),
    });
    expect(Array.from(call?.data ?? [])).toEqual([1, 2, 3, 4]);
  });

  // 【補足】音声入力が無効（general.voice.enabled=false）なら 403 voice_disabled で、文字起こしを呼ばないことを検証する。
  it('POST /workspace/voice/transcribe rejects when voice is disabled', async () => {
    await writeJson(path.join(h.home, 'settings.json'), {
      modelProviders: {
        openai: [
          {
            id: 'qwen3-asr-flash',
            label: 'Qwen ASR',
            baseUrl: 'https://dashscope.example/compatible-mode/v1',
            envKey: 'DASHSCOPE_API_KEY',
          },
        ],
      },
      env: { DASHSCOPE_API_KEY: 'sk-secret' },
      voiceModel: 'qwen3-asr-flash',
      general: { voice: { enabled: false } },
    });

    const res = await request(h.app)
      .post('/workspace/voice/transcribe?voiceModel=qwen3-asr-flash')
      .set('Host', hostHeader)
      .set('Authorization', 'Bearer secret')
      .set('Content-Type', 'audio/wav')
      .send(Buffer.from([1, 2, 3, 4]));

    expect(res.status).toBe(403);
    expect(res.body.code).toBe('voice_disabled');
    expect(h.transcribe).not.toHaveBeenCalled();
  });

  // 【補足】文字起こしは設定を書き換えないので、設定保存関数が無いサーバーでも動作する（501 にならない）ことを検証する。
  it('POST /workspace/voice/transcribe works without settings persistence', async () => {
    await teardown(h);
    h = await makeHarness({ persistSetting: false });
    await writeVoiceModelSettings(h);

    const res = await request(h.app)
      .post('/workspace/voice/transcribe?voiceModel=qwen3-asr-flash')
      .set('Host', hostHeader)
      .set('Authorization', 'Bearer secret')
      .set('Content-Type', 'audio/wav')
      .send(Buffer.from([1, 2, 3, 4]));

    expect(res.status).toBe(200);
    expect(h.transcribe).toHaveBeenCalledWith(
      expect.objectContaining({ voiceModel: 'qwen3-asr-flash' }),
    );
    expect(h.persistSetting).not.toHaveBeenCalled();
  });

  // 【補足】トークンが設定されたサーバーでは Authorization ヘッダー無しのリクエストを 401 で拒否することを検証する。
  it('POST /workspace/voice/transcribe is protected by bearer auth when configured', async () => {
    await writeVoiceModelSettings(h);

    const res = await request(h.app)
      .post('/workspace/voice/transcribe?voiceModel=qwen3-asr-flash')
      .set('Host', hostHeader)
      .set('Content-Type', 'audio/wav')
      .send(Buffer.from([1, 2, 3, 4]));

    expect(res.status).toBe(401);
    expect(res.body.error).toBe('Unauthorized');
    expect(h.transcribe).not.toHaveBeenCalled();
  });

  // 【補足】トークン未設定でもループバック（127.0.0.1）で待ち受ける信頼済み環境なら、認証なしで
  // 文字起こしできることを検証する。
  it('POST /workspace/voice/transcribe runs on trusted loopback without a token', async () => {
    await teardown(h);
    h = await makeHarness({ token: '' });
    await writeVoiceModelSettings(h);

    const res = await request(h.app)
      .post('/workspace/voice/transcribe?voiceModel=qwen3-asr-flash')
      .set('Host', hostHeader)
      .set('Content-Type', 'audio/wav')
      .send(Buffer.from([1, 2, 3, 4]));

    expect(res.status).toBe(200);
    expect(res.body.text).toBe('hello from audio');
    expect(h.transcribe).toHaveBeenCalledOnce();
  });

  // 【補足】トークン未設定でループバック以外（192.0.2.1、ドキュメント用アドレス）で待ち受ける場合は、
  // 401 token_required で拒否することを検証する（ネットワーク公開時は必ずトークンを要求する）。
  it('POST /workspace/voice/transcribe denies a non-trusted tokenless embed', async () => {
    await teardown(h);
    h = await makeHarness({ token: '', hostname: '192.0.2.1' });

    const res = await request(h.app)
      .post('/workspace/voice/transcribe')
      .set('Content-Type', 'audio/wav')
      .send(Buffer.from([1, 2, 3, 4]));

    expect(res.status).toBe(401);
    expect(res.body.code).toBe('token_required');
    expect(h.transcribe).not.toHaveBeenCalled();
  });

  // 【補足】設定更新と文字起こしの 2 つの POST ルートが mutate({ strict: true })（厳格な変更系ルートの認可）
  // で登録されることを検証する。文字起こしは設定を変えないが、課金のある外部 API を呼ぶため厳格扱い【推測】。
  it('registers transcription as a strict mutation route', () => {
    const mutate = vi.fn(
      () => (_req: Request, _res: Response, next: NextFunction) => next(),
    );

    registerWorkspaceVoiceRoutes(express(), {
      boundWorkspace: h.workspace,
      mutate,
      safeBody: () => ({}),
      persistSetting: h.persistSetting,
      broadcastSettingsChanged: vi.fn(),
      parseAndValidateClientId: vi.fn(),
      transcribe: h.transcribe,
    });

    expect(mutate).toHaveBeenNthCalledWith(1, { strict: true });
    expect(mutate).toHaveBeenNthCalledWith(2, { strict: true });
  });

  // 【補足】X-Qwen-Client-Id ヘッダーが省略されていても受け付け、voiceModel 未指定なら設定の音声モデルを
  // 使うことを検証する（application/octet-stream も音声として受け付ける）。
  it('POST /workspace/voice/transcribe accepts omitted client id', async () => {
    await writeVoiceModelSettings(h);

    const res = await request(h.app)
      .post('/workspace/voice/transcribe')
      .set('Host', hostHeader)
      .set('Authorization', 'Bearer secret')
      .set('Content-Type', 'application/octet-stream')
      .send(Buffer.from([9]));

    expect(res.status).toBe(200);
    expect(h.transcribe).toHaveBeenCalledWith(
      expect.objectContaining({
        voiceModel: 'qwen3-asr-flash',
        mimeType: 'application/octet-stream',
      }),
    );
  });

  // 【補足】ブリッジに登録されていない（切断済みなど）クライアント ID は 400 invalid_client_id で拒否することを検証する。
  it('POST /workspace/voice/transcribe rejects unknown client id', async () => {
    await writeVoiceModelSettings(h);

    const res = await request(h.app)
      .post('/workspace/voice/transcribe')
      .set('Host', hostHeader)
      .set('Authorization', 'Bearer secret')
      .set('X-Qwen-Client-Id', 'detached-client')
      .set('Content-Type', 'application/octet-stream')
      .send(Buffer.from([9]));

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_client_id');
    expect(h.transcribe).not.toHaveBeenCalled();
  });

  // 【補足】voiceModel クエリパラメーターが重複すると Express では配列になるため、曖昧な指定として
  // 400 invalid_voice_model で拒否することを検証する。
  it('POST /workspace/voice/transcribe rejects duplicate voiceModel query parameters', async () => {
    await writeVoiceModelSettings(h);

    const res = await request(h.app)
      .post(
        '/workspace/voice/transcribe?voiceModel=qwen3-asr-flash&voiceModel=other',
      )
      .set('Host', hostHeader)
      .set('Authorization', 'Bearer secret')
      .set('Content-Type', 'audio/wav')
      .send(Buffer.from([1]));

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_voice_model');
    expect(h.transcribe).not.toHaveBeenCalled();
  });

  // 【補足】クエリの voiceModel も 256 文字超を 400 invalid_voice_model で拒否することを検証する。
  it('POST /workspace/voice/transcribe rejects overlong voiceModel query parameters', async () => {
    await writeVoiceModelSettings(h);

    const res = await request(h.app)
      .post(`/workspace/voice/transcribe?voiceModel=${'x'.repeat(257)}`)
      .set('Host', hostHeader)
      .set('Authorization', 'Bearer secret')
      .set('Content-Type', 'audio/wav')
      .send(Buffer.from([1]));

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_voice_model');
    expect(h.transcribe).not.toHaveBeenCalled();
  });

  // 【補足】空の音声は 400 invalid_voice_audio、音声モデルが設定にもクエリにも無い場合は
  // 400 voice_model_required で拒否することを検証する。
  it('POST /workspace/voice/transcribe rejects empty audio and missing models', async () => {
    await writeVoiceModelSettings(h);

    const emptyAudio = await request(h.app)
      .post('/workspace/voice/transcribe')
      .set('Host', hostHeader)
      .set('Authorization', 'Bearer secret')
      .set('Content-Type', 'audio/wav')
      .send(Buffer.alloc(0));

    expect(emptyAudio.status).toBe(400);
    expect(emptyAudio.body.code).toBe('invalid_voice_audio');

    await writeJson(path.join(h.home, 'settings.json'), {
      general: { voice: { enabled: true, mode: 'hold' } },
    });

    const missingModel = await request(h.app)
      .post('/workspace/voice/transcribe')
      .set('Host', hostHeader)
      .set('Authorization', 'Bearer secret')
      .set('Content-Type', 'audio/wav')
      .send(Buffer.from([1]));

    expect(missingModel.status).toBe(400);
    expect(missingModel.body.code).toBe('voice_model_required');
    expect(h.transcribe).not.toHaveBeenCalledWith(
      expect.objectContaining({ voiceModel: expect.any(String) }),
    );
  });

  // 【補足】10 MB を 1 バイトでも超える音声は 413（ペイロード過大）で拒否し、文字起こしを呼ばないことを検証する。
  it('POST /workspace/voice/transcribe rejects audio over 10 MB', async () => {
    await writeVoiceModelSettings(h);

    const res = await request(h.app)
      .post('/workspace/voice/transcribe')
      .set('Host', hostHeader)
      .set('Authorization', 'Bearer secret')
      .set('Content-Type', 'audio/wav')
      .send(Buffer.alloc(10 * 1024 * 1024 + 1));

    expect(res.status).toBe(413);
    expect(res.body.error).toBe('Request body too large (max 10 MB)');
    expect(h.transcribe).not.toHaveBeenCalled();
  });

  // 【補足】文字起こしで想定外のエラーが起きた場合、レスポンスは定型の 502 voice_transcription_failed にし、
  // stderr のログでも API キー・Authorization ヘッダー値を [REDACTED] にマスクすることを検証する。
  it('POST /workspace/voice/transcribe redacts unexpected ASR errors', async () => {
    await writeVoiceModelSettings(h);
    h.transcribe.mockRejectedValueOnce(
      new Error(
        'upstream failed with Authorization: ApiKey top-secret and sk-secret',
      ),
    );

    const res = await request(h.app)
      .post('/workspace/voice/transcribe')
      .set('Host', hostHeader)
      .set('Authorization', 'Bearer secret')
      .set('Content-Type', 'audio/wav')
      .send(Buffer.from([1]));

    expect(res.status).toBe(502);
    expect(res.body.code).toBe('voice_transcription_failed');
    expect(res.body.error).toBe('Voice transcription failed');
    expect(JSON.stringify(res.body)).not.toContain('sk-secret');
    expect(JSON.stringify(res.body)).not.toContain('top-secret');
    const stderrOutput = mockWriteStderrLine.mock.calls
      .map((call) => String(call[0]))
      .join('\n');
    expect(stderrOutput).toContain('[REDACTED]');
    expect(stderrOutput).not.toContain('sk-secret');
    expect(stderrOutput).not.toContain('top-secret');
  });

  // 【補足】受付リースを取得して文字起こし中に、リースの AbortSignal が中断された（ワークスペース削除・
  // デーモン停止）場合、503 workspace_draining を返し、リースを 1 回だけ返却することを検証する。
  // transcribe のモックは中断シグナルを受けるまで完了しない Promise を返し、処理中の状態を再現している。
  it('POST /workspace/voice/transcribe reports draining when an active lease is aborted', async () => {
    await writeVoiceModelSettings(h);
    const leaseController = new AbortController();
    const release = vi.fn();
    const transcribe = vi.fn(
      async (input: { abortSignal?: AbortSignal }): Promise<never> =>
        await new Promise<never>((_resolve, reject) => {
          input.abortSignal?.addEventListener(
            'abort',
            () => reject(new Error('aborted')),
            { once: true },
          );
        }),
    );
    const app = express();
    registerWorkspaceVoiceRoutes(app, {
      boundWorkspace: h.workspace,
      mutate: () => (_req: Request, _res: Response, next: NextFunction) =>
        next(),
      safeBody: (req) => req.body as Record<string, unknown>,
      persistSetting: h.persistSetting,
      broadcastSettingsChanged: vi.fn(),
      parseAndValidateClientId: () => undefined,
      acquireVoiceLease: () => ({
        kind: 'admitted',
        lease: { signal: leaseController.signal, release },
      }),
      transcribe,
    });

    const response = request(app)
      .post('/workspace/voice/transcribe')
      .set('Content-Type', 'audio/wav')
      .send(Buffer.from([1]))
      .then((result) => result);
    await vi.waitFor(() => expect(transcribe).toHaveBeenCalledOnce());
    leaseController.abort();

    await expect(response).resolves.toMatchObject({
      status: 503,
      body: { code: 'workspace_draining' },
    });
    expect(release).toHaveBeenCalledOnce();
  });

  // 【補足】文字起こしが成功した場合もリースがちょうど 1 回返却されることを検証する（同時実行枠のリーク防止）。
  it('releases an admitted lease once after successful transcription', async () => {
    await writeVoiceModelSettings(h);
    const release = vi.fn();
    const app = express();
    registerWorkspaceVoiceRoutes(app, {
      boundWorkspace: h.workspace,
      mutate: () => (_req: Request, _res: Response, next: NextFunction) =>
        next(),
      safeBody: (req) => req.body as Record<string, unknown>,
      persistSetting: h.persistSetting,
      broadcastSettingsChanged: vi.fn(),
      parseAndValidateClientId: () => undefined,
      acquireVoiceLease: () => ({
        kind: 'admitted',
        lease: { signal: new AbortController().signal, release },
      }),
      transcribe: h.transcribe,
    });

    await expect(
      request(app)
        .post('/workspace/voice/transcribe')
        .set('Content-Type', 'audio/wav')
        .send(Buffer.from([1])),
    ).resolves.toMatchObject({ status: 200 });

    expect(release).toHaveBeenCalledOnce();
  });

  // 【補足】アップロード途中（Content-Length: 100 と宣言して 1 バイトだけ送り、body が届き切らない状態）で
  // リースが中断された場合、body の受信を待たずに 503 workspace_draining を返し、リースを返却し、
  // 文字起こしを開始しないことを検証する。supertest では送信途中の状態を作れないため、実際に
  // ポート 0（空きポート）でサーバーを起動し node:http で低レベルにリクエストしている。
  it('aborts a slow upload and releases its lease before transcription starts', async () => {
    const leaseController = new AbortController();
    const release = vi.fn();
    const transcribe = vi.fn();
    const acquireVoiceLease = vi.fn(() => ({
      kind: 'admitted' as const,
      lease: { signal: leaseController.signal, release },
    }));
    const app = express();
    registerWorkspaceVoiceRoutes(app, {
      boundWorkspace: h.workspace,
      mutate: () => (_req: Request, _res: Response, next: NextFunction) =>
        next(),
      safeBody: (req) => req.body as Record<string, unknown>,
      persistSetting: h.persistSetting,
      broadcastSettingsChanged: vi.fn(),
      parseAndValidateClientId: () => undefined,
      acquireVoiceLease,
      transcribe,
    });
    const server = await new Promise<Server>((resolve) => {
      const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
    });
    try {
      const port = (server.address() as AddressInfo).port;
      const response = new Promise<{ status: number; body: string }>(
        (resolve, reject) => {
          const req = httpRequest(
            {
              host: '127.0.0.1',
              port,
              path: '/workspace/voice/transcribe',
              method: 'POST',
              headers: {
                'Content-Type': 'audio/wav',
                'Content-Length': '100',
              },
            },
            (res) => {
              let body = '';
              res.setEncoding('utf8');
              res.on('data', (chunk) => {
                body += chunk;
              });
              res.on('end', () =>
                resolve({ status: res.statusCode ?? 0, body }),
              );
            },
          );
          req.on('error', reject);
          req.write(Buffer.from([1]));
        },
      );

      await vi.waitFor(() => expect(acquireVoiceLease).toHaveBeenCalledOnce());
      leaseController.abort(new Error('Workspace runtime was removed'));

      await expect(response).resolves.toMatchObject({
        status: 503,
        body: expect.stringContaining('workspace_draining'),
      });
      expect(release).toHaveBeenCalledOnce();
      expect(transcribe).not.toHaveBeenCalled();
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  // 【補足】文字起こし中にクライアントが切断（req.destroy()）した場合、文字起こしへの AbortSignal は
  // 中断されるが、文字起こし処理が実際に終わる（settle）まではリースを返却しないことを検証する。
  // 後片付けが終わる前に同時実行枠を空けると、上限を超えて ASR 呼び出しが走る恐れがあるため。
  it('retains the lease after disconnect until transcription cleanup settles', async () => {
    await writeVoiceModelSettings(h);
    const release = vi.fn();
    let operationSignal: AbortSignal | undefined;
    let settle:
      | ((value: Awaited<ReturnType<typeof h.transcribe>>) => void)
      | undefined;
    const transcribe = vi.fn(
      async (input: { abortSignal?: AbortSignal }) =>
        await new Promise<Awaited<ReturnType<typeof h.transcribe>>>(
          (resolve) => {
            operationSignal = input.abortSignal;
            settle = resolve;
          },
        ),
    );
    const app = express();
    registerWorkspaceVoiceRoutes(app, {
      boundWorkspace: h.workspace,
      mutate: () => (_req: Request, _res: Response, next: NextFunction) =>
        next(),
      safeBody: (req) => req.body as Record<string, unknown>,
      persistSetting: h.persistSetting,
      broadcastSettingsChanged: vi.fn(),
      parseAndValidateClientId: () => undefined,
      acquireVoiceLease: () => ({
        kind: 'admitted',
        lease: { signal: new AbortController().signal, release },
      }),
      transcribe,
    });
    const server = await new Promise<Server>((resolve) => {
      const listening = app.listen(0, '127.0.0.1', () => resolve(listening));
    });
    try {
      const port = (server.address() as AddressInfo).port;
      const req = httpRequest({
        host: '127.0.0.1',
        port,
        path: '/workspace/voice/transcribe',
        method: 'POST',
        headers: { 'Content-Type': 'audio/wav', 'Content-Length': '1' },
      });
      req.on('error', () => {});
      req.end(Buffer.from([1]));
      await vi.waitFor(() => expect(transcribe).toHaveBeenCalledOnce());

      req.destroy();
      await vi.waitFor(() => expect(operationSignal?.aborted).toBe(true));
      expect(release).not.toHaveBeenCalled();

      settle?.({
        text: 'discarded',
        model: 'qwen3-asr-flash',
        transport: 'qwen-asr-chat',
      });
      await vi.waitFor(() => expect(release).toHaveBeenCalledOnce());
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  // 【補足】JSON（base64 音声）など音声以外の Content-Type は 415 unsupported_voice_content_type で拒否することを検証する。
  it('POST /workspace/voice/transcribe rejects unsupported content types', async () => {
    const res = await request(h.app)
      .post('/workspace/voice/transcribe')
      .set('Host', hostHeader)
      .set('Authorization', 'Bearer secret')
      .set('Content-Type', 'application/json')
      .send({ audioBase64: 'AQID' });

    expect(res.status).toBe(415);
    expect(res.body.code).toBe('unsupported_voice_content_type');
    expect(h.transcribe).not.toHaveBeenCalled();
  });
});
