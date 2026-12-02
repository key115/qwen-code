/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: ./workspace-voice.ts の registerWorkspaceQualifiedVoiceRoutes() が登録する
// workspace-qualified 版の音声（Voice）ルート（`/workspaces/:workspace/voice`、
// `/workspaces/:workspace/voice/transcribe`）のテスト。
// 検証の主眼は「URL の :workspace セレクター（ID または URL エンコードした cwd）で選んだランタイムだけを
// 対象にし、未知・未信頼・内部（live-conversation）のランタイムではプライマリへフォールバックしない」こと、
// および文字起こし（transcribe）が選択ランタイムの cwd と実効環境変数（effectiveEnv）で実行されること。
// 実運用での登録元は packages/cli/src/serve/server.ts（registerWorkspaceQualifiedVoiceRoutes(app, {...})）。
// HTTP リクエストは supertest で Express アプリに直接送り、実ポートは開かない。

import { promises as fsp } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import express from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import request from 'supertest';
import {
  SettingScope,
  resetHomeEnvBootstrapForTesting,
} from '../../config/settings.js';
import { registerWorkspaceQualifiedVoiceRoutes } from './workspace-voice.js';
import {
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import {
  WorkspaceVoiceCoordinator,
  type VoiceAdmissionResult,
} from '../voice/workspace-voice-coordinator.js';

// 【補足】各テストで作った一時 QWEN_HOME ディレクトリ。afterEach でまとめて削除する。
const homes: string[] = [];

// 【補足】テスト用の WorkspaceRuntime を最小限の形で作るヘルパー。
// - primary: プライマリ（デーモン起動時の）ワークスペースかどうか
// - trusted: 信頼済みフォルダーかどうか（既定は true。false で未信頼ランタイムを作る）
// - envMode: 'parent-process' はデーモンの process.env をそのまま使う、
//   'runtime-overlay' はランタイム固有の effectiveEnv を重ねる（既定）
// - provenance: 'live-conversation' は会話用の内部ランタイムを表し、公開ルートからは選択できない
// `as unknown as WorkspaceRuntime` は必要なプロパティだけ持つ偽オブジェクトを型に合わせる二段キャスト
// （Java のような実装クラスを用意せず、テストで部分モックを作る TypeScript の定番手法）。
function runtime(
  workspaceId: string,
  workspaceCwd: string,
  opts: {
    primary?: boolean;
    trusted?: boolean;
    envMode?: 'parent-process' | 'runtime-overlay';
    effectiveEnv?: Readonly<Record<string, string | undefined>>;
    provenance?: 'live-conversation';
  } = {},
): WorkspaceRuntime {
  return {
    workspaceId,
    workspaceCwd,
    primary: opts.primary === true,
    trusted: opts.trusted !== false,
    env:
      opts.envMode === 'parent-process'
        ? { mode: 'parent-process', overlayKeys: [] }
        : {
            mode: 'runtime-overlay',
            overlayKeys: [],
            effectiveEnv: opts.effectiveEnv ?? {},
          },
    bridge: { publishWorkspaceEvent: vi.fn() },
    ...(opts.provenance ? { provenance: opts.provenance } : {}),
  } as unknown as WorkspaceRuntime;
}

// 【補足】テスト用の Express アプリと依存（deps）のモックを組み立てる。
// 1. 一時ディレクトリを QWEN_HOME にし、primary / secondary / untrusted の 3 つの cwd を作る
// 2. resetHomeEnvBootstrapForTesting() で QWEN_HOME 変更をユーザー設定の読み込み元へ反映させる
// 3. 3 つのランタイムを createWorkspaceRegistry() に登録する（secondary には固有の環境変数を持たせる）
// 4. persistSetting / acquireVoiceLease / transcribe / invalidateServeFeaturesCache を vi.fn() で差し替え、
//    呼ばれたかどうか・引数を検証できるようにする
// mutate は書き込み系ルートの認証ゲート（../auth.ts の createMutationGate()）だが、ここでは素通し（next()）にしている。
async function createApp(
  opts: {
    acquireVoiceLease?: (runtime: WorkspaceRuntime) => VoiceAdmissionResult;
    transcribe?: ReturnType<typeof vi.fn>;
    secondaryEnvMode?: 'parent-process' | 'runtime-overlay';
  } = {},
): Promise<{
  app: express.Application;
  secondary: WorkspaceRuntime;
  untrusted: WorkspaceRuntime;
  registry: ReturnType<typeof createWorkspaceRegistry>;
  persistSetting: ReturnType<typeof vi.fn>;
  acquireVoiceLease: ReturnType<typeof vi.fn>;
  transcribe: ReturnType<typeof vi.fn>;
  invalidateServeFeaturesCache: ReturnType<typeof vi.fn>;
}> {
  const home = await fsp.mkdtemp(path.join(os.tmpdir(), 'qwen-voice-home-'));
  homes.push(home);
  const primaryCwd = path.join(home, 'primary');
  const secondaryCwd = path.join(home, 'secondary');
  const untrustedCwd = path.join(home, 'untrusted');
  await Promise.all(
    [primaryCwd, secondaryCwd, untrustedCwd].map((cwd) =>
      fsp.mkdir(cwd, { recursive: true }),
    ),
  );
  process.env['QWEN_HOME'] = home;
  resetHomeEnvBootstrapForTesting();

  const primary = runtime('primary-id', primaryCwd, { primary: true });
  const secondary = runtime('secondary-id', secondaryCwd, {
    envMode: opts.secondaryEnvMode,
    effectiveEnv: { SECONDARY_VOICE_KEY: 'secondary-secret' },
  });
  const untrusted = runtime('untrusted-id', untrustedCwd, { trusted: false });
  const registry = createWorkspaceRegistry([primary, secondary, untrusted]);
  const persistSetting = vi.fn(async () => undefined);
  const acquireVoiceLease = vi.fn(
    opts.acquireVoiceLease ??
      (() => ({
        kind: 'admitted' as const,
        lease: { signal: new AbortController().signal, release: () => {} },
      })),
  );
  const transcribe =
    opts.transcribe ??
    vi.fn(async () => ({
      text: 'secondary transcript',
      model: 'secondary-asr',
      transport: 'qwen-asr-chat' as const,
    }));
  const invalidateServeFeaturesCache = vi.fn();
  const app = express();
  app.use(express.json());
  registerWorkspaceQualifiedVoiceRoutes(app, {
    workspaceRegistry: registry,
    mutate: () => (_req, _res, next) => next(),
    safeBody: (req) => req.body as Record<string, unknown>,
    persistSetting,
    acquireVoiceLease: (target) => acquireVoiceLease(target),
    transcribe,
    parseAndValidateClientId: () => undefined,
    invalidateServeFeaturesCache,
  });
  return {
    app,
    secondary,
    untrusted,
    registry,
    persistSetting,
    acquireVoiceLease,
    transcribe,
    invalidateServeFeaturesCache,
  };
}

// 【補足】対象ランタイムの `<cwd>/.qwen/settings.json`（ワークスペース設定）に音声を有効化する設定を書く。
// transcribe ルートは音声が無効だと拒否するため、文字起こし系のテストの前提条件として使う。
async function enableSecondaryVoice(runtime: WorkspaceRuntime): Promise<void> {
  await fsp.mkdir(path.join(runtime.workspaceCwd, '.qwen'), {
    recursive: true,
  });
  await fsp.writeFile(
    path.join(runtime.workspaceCwd, '.qwen', 'settings.json'),
    JSON.stringify({
      voiceModel: 'secondary-asr',
      general: { voice: { enabled: true } },
    }),
    'utf8',
  );
}

describe('workspace-qualified Voice routes', () => {
  const originalQwenHome = process.env['QWEN_HOME'];

  // 【補足】一時ディレクトリを削除し、QWEN_HOME を元の値に戻す（他テストファイルへの環境汚染防止）。
  // splice(0) は配列を空にしつつ中身を取り出すイディオム。
  afterEach(async () => {
    await Promise.all(
      homes
        .splice(0)
        .map((home) => fsp.rm(home, { recursive: true, force: true })),
    );
    if (originalQwenHome === undefined) delete process.env['QWEN_HOME'];
    else process.env['QWEN_HOME'] = originalQwenHome;
    resetHomeEnvBootstrapForTesting();
  });

  // 【補足】ID セレクターでも URL エンコードした cwd セレクターでも secondary が選ばれること、
  // 更新が SettingScope.Workspace（そのワークスペースの .qwen/settings.json）に保存されること、
  // 変更イベントが secondary 自身の bridge に配信されることを検証する。
  // secondary はプライマリではないので、プライマリ由来の features キャッシュは無効化されない。
  it('selects only the trusted target runtime and writes Voice settings in workspace scope', async () => {
    const { app, secondary, persistSetting, invalidateServeFeaturesCache } =
      await createApp();

    await expect(
      request(app).get('/workspaces/secondary-id/voice'),
    ).resolves.toMatchObject({
      status: 200,
      body: { workspaceCwd: secondary.workspaceCwd },
    });
    await expect(
      request(app)
        .post('/workspaces/secondary-id/voice')
        .send({ enabled: false }),
    ).resolves.toMatchObject({ status: 200 });
    await expect(
      request(app).get(
        `/workspaces/${encodeURIComponent(secondary.workspaceCwd)}/voice`,
      ),
    ).resolves.toMatchObject({
      status: 200,
      body: { workspaceCwd: secondary.workspaceCwd },
    });

    expect(persistSetting).toHaveBeenCalledWith(
      secondary.workspaceCwd,
      SettingScope.Workspace,
      'general.voice.enabled',
      false,
    );
    expect(
      secondary.bridge.publishWorkspaceEvent as ReturnType<typeof vi.fn>,
    ).toHaveBeenCalled();
    expect(invalidateServeFeaturesCache).not.toHaveBeenCalled();
  });

  // 【補足】プライマリの音声設定を更新した場合は、プライマリ設定から算出される features 情報の
  // キャッシュ（invalidateServeFeaturesCache）を 1 回だけ無効化することを検証する。
  it('invalidates the primary-derived feature cache for primary Voice updates', async () => {
    const { app, invalidateServeFeaturesCache } = await createApp();

    await expect(
      request(app)
        .post('/workspaces/primary-id/voice')
        .send({ enabled: false }),
    ).resolves.toMatchObject({ status: 200 });

    expect(invalidateServeFeaturesCache).toHaveBeenCalledOnce();
  });

  // 【補足】未知のセレクターは 400 workspace_mismatch、未信頼ワークスペースは 403 untrusted_workspace で
  // 拒否され、プライマリへフォールバックしないことを検証する。受付リースも取得されない。
  it('rejects an unknown selector before reading settings and untrusted targets without fallback', async () => {
    const { app, acquireVoiceLease } = await createApp();

    await expect(
      request(app).get('/workspaces/missing/voice'),
    ).resolves.toMatchObject({
      status: 400,
      body: { code: 'workspace_mismatch' },
    });
    await expect(
      request(app).get('/workspaces/untrusted-id/voice'),
    ).resolves.toMatchObject({
      status: 403,
      body: { code: 'untrusted_workspace' },
    });
    expect(acquireVoiceLease).not.toHaveBeenCalled();
  });

  // 【補足】provenance='live-conversation' の内部ランタイムは、ID でも cwd でも公開ルートから選択できず
  // 400 workspace_mismatch になることを検証する（内部用ランタイムの設定を外部から触らせないため）。
  // homes.at(-1)! は直前の createApp() が作った一時 HOME（`!` は非 null アサーション）。
  it('rejects the internal runtime by id and cwd without falling back', async () => {
    const { app, registry, acquireVoiceLease, transcribe } = await createApp();
    const liveCwd = path.join(homes.at(-1)!, 'conversations');
    await fsp.mkdir(liveCwd, { recursive: true });
    registry.add(
      runtime('live-id', liveCwd, { provenance: 'live-conversation' }),
    );

    for (const selector of ['live-id', encodeURIComponent(liveCwd)]) {
      await expect(
        request(app).get(`/workspaces/${selector}/voice`),
      ).resolves.toMatchObject({
        status: 400,
        body: { code: 'workspace_mismatch' },
      });
    }
    expect(acquireVoiceLease).not.toHaveBeenCalled();
    expect(transcribe).not.toHaveBeenCalled();
  });

  // 【補足】文字起こし（transcribe）が選択ランタイムの cwd・実効環境変数（effectiveEnv、ASR の API キー等を
  // 含みうる）・ワークスペース設定の voiceModel・中断用 AbortSignal を受け取ることを検証する。
  // デーモン本体の process.env を使うと別ワークスペースの認証情報が混ざるため、この分離が重要。
  it('transcribes with the selected runtime cwd and effective environment', async () => {
    const { app, secondary, transcribe } = await createApp();
    await enableSecondaryVoice(secondary);

    const response = await request(app)
      .post('/workspaces/secondary-id/voice/transcribe')
      .set('Content-Type', 'audio/wav')
      .send(Buffer.from([1, 2, 3]));

    expect(response.status).toBe(200);
    expect(transcribe).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceCwd: secondary.workspaceCwd,
        env: secondary.env.effectiveEnv,
        voiceModel: 'secondary-asr',
        abortSignal: expect.any(AbortSignal),
      }),
    );
  });

  // 【補足】env モードが 'parent-process' のランタイムでは env: undefined を渡し、
  // 文字起こし側がデーモンの process.env をそのまま使うことを検証する。
  it('inherits the parent process environment for parent-process runtimes', async () => {
    const { app, secondary, transcribe } = await createApp({
      secondaryEnvMode: 'parent-process',
    });
    await enableSecondaryVoice(secondary);

    const response = await request(app)
      .post('/workspaces/secondary-id/voice/transcribe')
      .set('Content-Type', 'audio/wav')
      .send(Buffer.from([1, 2, 3]));

    expect(response.status).toBe(200);
    expect(transcribe).toHaveBeenCalledWith(
      expect.objectContaining({ env: undefined }),
    );
  });

  // 【補足】同時実行数の上限（capacity）で受付リースが拒否された場合、音声ボディを読み込む前に
  // 503 + Retry-After: 5 + voice_capacity_exceeded を返し、transcribe を呼ばないことを検証する。
  // ボディ読み込み前に拒否することで、過負荷時に大きな音声データでメモリを消費しない。
  it('rejects capacity before reading the audio body', async () => {
    const { app, secondary, transcribe, acquireVoiceLease } = await createApp({
      acquireVoiceLease: () => ({ kind: 'rejected', reason: 'capacity' }),
    });
    await enableSecondaryVoice(secondary);

    const response = await request(app)
      .post('/workspaces/secondary-id/voice/transcribe')
      .set('Content-Type', 'audio/wav')
      .send(Buffer.from([1, 2, 3]));

    expect(response.status).toBe(503);
    expect(response.headers['retry-after']).toBe('5');
    expect(response.body.code).toBe('voice_capacity_exceeded');
    expect(acquireVoiceLease).toHaveBeenCalledOnce();
    expect(transcribe).not.toHaveBeenCalled();
  });

  // 【補足】本物の WorkspaceVoiceCoordinator を使い、ワークスペースが削除処理中（draining）になった後の
  // transcribe が 503 workspace_draining で拒否されることを検証する。
  // registry.beginDrain() で登録簿側のゲートを閉じ、coordinator.beginWorkspaceDrain() で新規リースを止める。
  // draining 中でもランタイム自体は解決される（includeDraining=true）ので、404 ではなく 503 になる。
  it('reports workspace draining after the registry drain gate closes', async () => {
    const coordinator = new WorkspaceVoiceCoordinator();
    const { app, secondary, registry, transcribe, acquireVoiceLease } =
      await createApp({
        acquireVoiceLease: (runtime) => coordinator.acquire(runtime),
      });
    await enableSecondaryVoice(secondary);
    expect(registry.beginDrain(secondary)).toBe(true);
    coordinator.beginWorkspaceDrain(secondary);

    const response = await request(app)
      .post('/workspaces/secondary-id/voice/transcribe')
      .set('Content-Type', 'audio/wav')
      .send(Buffer.from([1, 2, 3]));

    expect(response.status).toBe(503);
    expect(response.headers['retry-after']).toBe('5');
    expect(response.body.code).toBe('workspace_draining');
    expect(acquireVoiceLease).toHaveBeenCalledOnce();
    expect(transcribe).not.toHaveBeenCalled();
  });
});
