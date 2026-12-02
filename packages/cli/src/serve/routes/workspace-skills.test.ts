// 【補足】このファイルの役割: ./workspace-skills.ts のスキル（Skills）管理 REST API のテスト。
// スキルは SKILL.md 等で定義され、エージェントが必要時に読み込む手順書のパッケージ。テスト対象のルート:
// - `PUT /skills/activation`（ユーザー設定でのスキル有効/無効の一括保存と全ランタイムへの伝播）
// - 設定系 `/workspace/config/skills...`（global スコープ）と `/workspaces/:workspace/config/skills...`
//   （workspace スコープ）の一覧・スナップショット・インストール（JSON / ZIP アーカイブ）・削除・有効化
// - ランタイム系 `.../runtime/skills`、従来系 `.../skills/...`（refresh / install / delete / enable）
// 主な検証観点: 信頼（trust）チェックとプライマリへのフォールバック禁止、入力検証、イベント配信の宛先、
// ランタイムへの再照合（reconcile）の依頼と activation / propagation の値、世代クローズ時の 503、
// アーカイブインストールの受領証（receipt）と冪等性、エラー時の秘密情報・パスの非公開。
// ワークスペースサービスやブリッジは createHarness() の vi.fn() で置き換え、実際のファイル操作は
// 一部のアーカイブ系テストでのみ一時ディレクトリを使う。
// 【補足】このファイルには他のファイルにあるライセンスヘッダーが無い（元のソースのまま）。
import { createHash, randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import express, {
  type NextFunction,
  type Request,
  type Response,
} from 'express';
import request from 'supertest';
import { SessionNotFoundError } from '@qwen-code/acp-bridge/bridgeErrors';
import { BridgeChannelClosedError } from '@qwen-code/acp-bridge/status';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { sendBridgeError } from '../server/error-response.js';
import type { DaemonTrustPolicySnapshot } from '../../config/daemon-trust-policy.js';
import { SkillInstallAttemptStore } from '../skill-install-attempts.js';
import {
  createWorkspaceRegistry,
  WorkspaceGenerationClosedError,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import {
  WorkspaceSkillManagementError,
  WorkspaceSkillRecoveryError,
  type WorkspaceSkillInstallOptions,
  type WorkspaceSkillInstallRequest,
} from '../workspace-skill-management.js';
import { getWorkspaceRuntimeCoordinator } from '../workspace-runtime-coordinator.js';
import {
  WorkspaceSkillNotFoundError,
  type PersistUserSkillsActivationResult,
  type WorkspaceSkillBatchToggleResult,
  type WorkspaceSkillToggleResult,
} from '../workspace-service/types.js';
import {
  registerWorkspaceQualifiedSkillsRoutes,
  registerWorkspaceSkillsRoutes,
} from './workspace-skills.js';
import type { UserSkillActivation } from '../../config/skill-settings.js';

// 【補足】テスト用のハーネスを作る。引数:
// - trusted: プライマリランタイムが信頼済みか / runtimeLive: ランタイム（ACP 子プロセス）が稼働中か
// - getWorkspaceTrustPolicySnapshot: デーモンの信頼ポリシーのスナップショット取得関数（信頼判定の差し替え用）
// 用意するもの:
// - configStatus: ディスク上のスキル構成（同名 'configured' の project / user 2 件）
// - runtimeStatus: 稼働中ランタイムが読み込んでいるスキル（extension 由来の 'runtime'）
// - workspaceService の各メソッド（インストール・削除・有効化など）の vi.fn()。installWorkspaceSkill は
//   beforePublish / onCommitted のコールバックも呼ぶ（公開直前・確定直後のフックの順序を再現）
// - bridge: イベント配信・既知クライアント ID・セッション要約（'session-1' 以外は SessionNotFoundError）・
//   ライフサイクルスナップショット
// - persistUserSkillsActivation: ユーザー設定への保存。activation に応じて変更されたキー名
//   （skills.enabled / skills.defaultDisabled / skills.disabled）を返す
// 最後にプライマリ用（registerWorkspaceSkillsRoutes）と qualified 用（registerWorkspaceQualifiedSkillsRoutes）の
// 両方を同じアプリに登録し、モック一式を返す。
function createHarness(
  trusted = true,
  runtimeLive = false,
  getWorkspaceTrustPolicySnapshot?: () => DaemonTrustPolicySnapshot,
) {
  const configStatus = {
    v: 1 as const,
    workspaceCwd: '/workspace',
    initialized: true,
    skills: [
      {
        kind: 'skill' as const,
        status: 'ok' as const,
        name: 'configured',
        description: 'Configured Skill',
        level: 'project' as const,
        modelInvocable: true,
      },
      {
        kind: 'skill' as const,
        status: 'ok' as const,
        name: 'configured',
        description: 'Configured user Skill',
        level: 'user' as const,
        modelInvocable: true,
        installedPath: '/global/skills/configured/SKILL.md',
      },
    ],
  };
  const runtimeStatus = {
    v: 1 as const,
    workspaceCwd: '/workspace',
    initialized: true,
    runtimeEpoch: 2,
    skills: [{ name: 'runtime', level: 'extension' }],
  };
  const getWorkspaceSkillsConfigStatus = vi
    .fn()
    .mockResolvedValue(configStatus);
  const getWorkspaceSkillsRuntimeStatus = vi
    .fn()
    .mockResolvedValue(runtimeStatus);
  const getSkillsConfigStatus = vi.fn().mockResolvedValue(configStatus);
  const getSkillsSnapshot = vi.fn(async (workspaceCwd: string) => ({
    workspaceCwd,
    skills: [{ name: 'enabled', description: 'Test', body: 'BODY' }],
  }));
  const invalidateSkillsConfigStatus = vi.fn();
  const invalidateWorkspaceSkillsStatus = vi.fn();
  const installWorkspaceSkill = vi.fn(
    async (
      _ctx: unknown,
      input: WorkspaceSkillInstallRequest,
      options?: WorkspaceSkillInstallOptions,
    ) => {
      options?.beforePublish?.();
      const result = {
        skillName: input.name,
        scope: input.scope,
        installedPath: '/workspace/.qwen/skills/demo-skill/SKILL.md',
      };
      options?.onCommitted?.(result);
      return result;
    },
  );
  const deleteWorkspaceSkill = vi.fn().mockResolvedValue({
    skillName: 'demo-skill',
    scope: 'global',
    deleted: true,
  });
  const setWorkspaceSkillEnabled = vi.fn(
    async (
      _ctx: unknown,
      skillName: string,
      enabled: boolean,
    ): Promise<WorkspaceSkillToggleResult> => ({
      skillName: skillName.toLowerCase(),
      enabled,
      changed: true,
      activation: 'applied',
      sessionsRefreshed: 1,
      sessionsFailed: 0,
    }),
  );
  const setWorkspaceSkillsEnabled = vi.fn(
    async (
      _ctx: unknown,
      skillNames: readonly string[],
      enabled: boolean,
    ): Promise<WorkspaceSkillBatchToggleResult> => ({
      enabled,
      activation: 'applied',
      sessionsRefreshed: 1,
      sessionsFailed: 0,
      results: skillNames.map((skillName) => ({
        skillName: skillName.toLowerCase(),
        enabled,
        changed: true,
      })),
      errors: [],
    }),
  );
  const bridge = {
    publishWorkspaceEvent: vi.fn(),
    knownClientIds: () => new Set(['client-1']),
    getSessionSummary: vi.fn((sessionId: string) => {
      if (sessionId === 'session-1') return { sessionId };
      throw new SessionNotFoundError(sessionId);
    }),
    getWorkspaceRuntimeLifecycleSnapshot: () => ({
      state: runtimeLive ? ('idle' as const) : ('cold' as const),
      runtimeLive,
      runtimeEpoch: runtimeLive ? 1 : 0,
      activeWork: false,
    }),
  };
  const refreshWorkspaceSkills = vi.fn().mockResolvedValue({
    sessionsRefreshed: 1,
    sessionsFailed: 0,
    configsRefreshed: 1,
    configsFailed: 0,
    reason: 'all',
  });
  const runtime = {
    workspaceId: 'workspace-1',
    workspaceCwd: '/workspace',
    primary: true,
    trusted,
    bridge,
    workspaceService: {
      refreshWorkspaceSkills,
      getWorkspaceSkillsConfigStatus,
      getWorkspaceSkillsRuntimeStatus,
      invalidateWorkspaceSkillsStatus,
      installWorkspaceSkill,
      deleteWorkspaceSkill,
      setWorkspaceSkillEnabled,
      setWorkspaceSkillsEnabled,
    },
  } as unknown as WorkspaceRuntime;
  const workspaceRegistry = createWorkspaceRegistry([runtime]);
  const persistUserSkillsActivation = vi.fn(
    async (
      names: readonly string[],
      activation: UserSkillActivation,
    ): Promise<PersistUserSkillsActivationResult> => ({
      outcomes: names.map((skillName) => ({ skillName, changed: true })),
      settingsChanges: [
        {
          key:
            activation.state === 'enabled'
              ? 'skills.enabled'
              : activation.mode === 'default'
                ? 'skills.defaultDisabled'
                : 'skills.disabled',
          value: [...names],
        },
      ],
    }),
  );
  const app = express();
  app.use(express.json({ limit: '10mb' }));
  const routeDeps = {
    archiveInstalls: new SkillInstallAttemptStore(),
    getWorkspaceTrustPolicySnapshot,
    mutate: () => (_req: Request, _res: Response, next: NextFunction) => next(),
    safeBody: (req: Request) => req.body as Record<string, unknown>,
    sendBridgeError,
    getSkillsConfigStatus,
    getSkillsSnapshot,
    invalidateSkillsConfigStatus,
  };
  registerWorkspaceSkillsRoutes(app, {
    ...routeDeps,
    workspaceRuntime: runtime,
    workspaceRegistry,
    installSkillConfig: (workspaceCwd, request, options) =>
      options
        ? installWorkspaceSkill(workspaceCwd, request, options)
        : installWorkspaceSkill(workspaceCwd, request),
    deleteSkillConfig: (workspaceCwd, scope, skillName, installedPath) =>
      deleteWorkspaceSkill(workspaceCwd, scope, skillName, installedPath),
    parseAndValidateClientId: () => 'client-1',
    persistUserSkillsActivation,
  });
  registerWorkspaceQualifiedSkillsRoutes(app, {
    ...routeDeps,
    workspaceRegistry,
  });
  return {
    app,
    archiveInstalls: routeDeps.archiveInstalls,
    bridge,
    persistUserSkillsActivation,
    runtime,
    refreshWorkspaceSkills,
    workspaceRegistry,
    configStatus,
    runtimeStatus,
    getWorkspaceSkillsConfigStatus,
    getWorkspaceSkillsRuntimeStatus,
    getSkillsConfigStatus,
    getSkillsSnapshot,
    invalidateSkillsConfigStatus,
    installWorkspaceSkill,
    deleteWorkspaceSkill,
    setWorkspaceSkillEnabled,
    setWorkspaceSkillsEnabled,
  };
}

describe('workspace Skill management routes', () => {
  // 【補足】PUT /skills/activation はユーザー設定（user スコープ）への保存なので、ワークスペースが未信頼でも
  // 実行できることを検証する。あわせて:
  // - スキル名は前後の空白除去・小文字化・重複除去される（' rust:pdf ' と 'RUST:PDF' は 1 件にまとまる）
  // - ランタイム未稼働なので propagation は 'deferred'（次回起動時に反映）
  // - activation に対応するキーの settings_changed が要求元クライアント ID 付きで配信される
  // - スキル構成キャッシュを無効化するだけで、その場で再取得（getSkillsConfigStatus）はしない
  // %j はテスト名にオブジェクトを JSON で埋め込む書式指定子。
  it.each([
    { state: 'enabled' },
    { state: 'disabled', mode: 'hard' },
    { state: 'disabled', mode: 'default' },
  ])(
    'saves User activation without workspace trust and broadcasts ordinary events: %j',
    async (activation) => {
      const h = createHarness(false);
      const result = await request(h.app)
        .put('/skills/activation')
        .set('X-Qwen-Client-Id', 'client-1')
        .send({
          skillNames: [' rust:pdf ', 'RUST:PDF', 'future'],
          ...activation,
        })
        .expect(200);
      expect(result.body).toEqual({
        scope: 'user',
        ...activation,
        propagation: 'deferred',
        results: [
          { skillName: 'rust:pdf', changed: true },
          { skillName: 'future', changed: true },
        ],
      });
      expect(h.persistUserSkillsActivation).toHaveBeenCalledWith(
        ['rust:pdf', 'future'],
        activation,
      );
      expect(h.bridge.publishWorkspaceEvent).toHaveBeenCalledWith({
        type: 'settings_changed',
        data: {
          scope: 'user',
          key:
            activation.state === 'enabled'
              ? 'skills.enabled'
              : activation.mode === 'default'
                ? 'skills.defaultDisabled'
                : 'skills.disabled',
          value: ['rust:pdf', 'future'],
        },
        originatorClientId: 'client-1',
      });
      expect(h.invalidateSkillsConfigStatus).toHaveBeenCalledWith('/workspace');
      expect(h.getSkillsConfigStatus).not.toHaveBeenCalled();
    },
  );

  // 【補足】ランタイムの稼働状態にかかわらず、コーディネーターの reconcileSkillsConfiguration({ userSettings: true })
  // （ユーザー設定の再読込）が予約され、propagation が稼働中なら 'queued'、未稼働なら 'deferred' になることを検証する。
  // vi.spyOn は本物のメソッドを残したまま呼び出しを記録する。
  it.each([true, false])(
    'schedules a User settings reload with runtimeLive=%s',
    async (runtimeLive) => {
      const h = createHarness(true, runtimeLive);
      const reconcile = vi.spyOn(
        getWorkspaceRuntimeCoordinator(h.runtime),
        'reconcileSkillsConfiguration',
      );

      const result = await request(h.app)
        .put('/skills/activation')
        .send({ skillNames: ['pdf'], state: 'enabled' })
        .expect(200);

      expect(result.body.propagation).toBe(runtimeLive ? 'queued' : 'deferred');
      expect(reconcile).toHaveBeenCalledWith({ userSettings: true });
    },
  );

  // 【補足】mode 省略の disabled は 'hard' に正規化されること、保存結果が「変更なし」なら
  // propagation: 'not_required' となり、イベント配信もキャッシュ無効化も行わないことを検証する。
  it('normalizes the default disable mode and skips all propagation after an unchanged save', async () => {
    const h = createHarness();
    h.persistUserSkillsActivation.mockResolvedValue({
      outcomes: [{ skillName: 'pdf', changed: false }],
      settingsChanges: [],
    });
    const result = await request(h.app)
      .put('/skills/activation')
      .send({ skillNames: ['pdf'], state: 'disabled' })
      .expect(200);
    expect(result.body).toMatchObject({
      state: 'disabled',
      mode: 'hard',
      propagation: 'not_required',
    });
    expect(h.persistUserSkillsActivation).toHaveBeenCalledWith(['pdf'], {
      state: 'disabled',
      mode: 'hard',
    });
    expect(h.bridge.publishWorkspaceEvent).not.toHaveBeenCalled();
    expect(h.invalidateSkillsConfigStatus).not.toHaveBeenCalled();
  });

  it.each([
    {},
    { skillNames: [] },
    { skillNames: ['valid', ''] },
    { skillNames: ['valid', 1] },
    { skillNames: Array(101).fill('same') },
    { skillNames: ['x'.repeat(257)] },
    { state: 'other' },
    { mode: 'default' },
    { state: 'disabled', mode: null },
    { state: 'disabled', mode: 'other' },
  ])('rejects invalid batches before mutation: %j', async (invalid) => {
    // 【補足】不正な本文（空・空配列・空文字や数値の混在・101 件超・257 文字超の名前・未知の state、
    // enabled なのに mode 指定、mode が null や未知の値）はいずれも 400 になり、保存も配信もしないことを検証する。
    // 空オブジェクト以外は有効な本文に不正部分だけを上書きして作る。
    const h = createHarness();
    const body = Object.keys(invalid).length
      ? { skillNames: ['valid'], state: 'enabled', ...invalid }
      : {};
    await request(h.app).put('/skills/activation').send(body).expect(400);
    expect(h.persistUserSkillsActivation).not.toHaveBeenCalled();
    expect(h.bridge.publishWorkspaceEvent).not.toHaveBeenCalled();
  });

  // 【補足】削除処理中（draining）のワークスペースに属するクライアントからの要求も、削除完了までは受け付け、
  // そのワークスペースのブリッジへイベントを配信しキャッシュを無効化することを検証する。
  // completeDrain() で削除が完了した後は、そのクライアント ID が未知になり 400 で拒否される。
  it('accepts and broadcasts to draining clients until removal', async () => {
    const h = createHarness(false);
    const secondaryBridge = {
      ...h.bridge,
      knownClientIds: () => new Set(['draining-client']),
      publishWorkspaceEvent: vi.fn(),
    };
    const secondary = {
      ...h.runtime,
      workspaceId: 'secondary',
      workspaceCwd: '/secondary',
      primary: false,
      bridge: secondaryBridge,
    } as unknown as WorkspaceRuntime;
    h.workspaceRegistry.add(secondary);
    h.workspaceRegistry.beginDrain(secondary);
    expect(h.workspaceRegistry.list()).not.toContain(secondary);
    await request(h.app)
      .put('/skills/activation')
      .set('X-Qwen-Client-Id', 'draining-client')
      .send({ skillNames: ['future'], state: 'enabled' })
      .expect(200);
    expect(secondaryBridge.publishWorkspaceEvent).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'settings_changed',
        data: expect.objectContaining({ scope: 'user' }),
        originatorClientId: 'draining-client',
      }),
    );
    expect(h.invalidateSkillsConfigStatus).toHaveBeenCalledWith('/secondary');
    h.workspaceRegistry.completeDrain(secondary);
    await request(h.app)
      .put('/skills/activation')
      .set('X-Qwen-Client-Id', 'draining-client')
      .send({ skillNames: ['future'], state: 'disabled' })
      .expect(400);
    expect(h.persistUserSkillsActivation).toHaveBeenCalledOnce();
  });

  // 【補足】保存中にプライマリの世代が閉じた場合、Retry-After: 1 付きの 503 を返し、イベントを配信しないことを検証する。
  it('returns a retryable 503 for a closed primary generation without events', async () => {
    const h = createHarness();
    h.persistUserSkillsActivation.mockRejectedValue(
      new WorkspaceGenerationClosedError(),
    );
    const response = await request(h.app)
      .put('/skills/activation')
      .send({ skillNames: ['pdf'], state: 'enabled' })
      .expect(503);
    expect(response.headers['retry-after']).toBe('1');
    expect(h.bridge.publishWorkspaceEvent).not.toHaveBeenCalled();
  });

  // 【補足】スキルのスナップショット（本文 body を含む有効スキル一覧のエクスポート）について:
  // 1. 明示的に選択した信頼済みワークスペースなら 200（キャッシュさせないよう Cache-Control: no-store）
  // 2. 未知のセレクターは 400、未信頼は 403 で、スナップショットを取得しない
  // 3. 取得中に世代ガードが閉じたら 4xx/5xx を返し、本文（BODY）を応答に含めない（古い世代の内容を漏らさない）
  it('exports only the explicitly selected trusted source and rejects missing or untrusted sources', async () => {
    const h = createHarness();
    const response = await request(h.app)
      .get('/workspaces/workspace-1/config/skills/snapshot')
      .expect(200);
    expect(response.body).toMatchObject({
      workspaceCwd: '/workspace',
      skills: [{ body: 'BODY' }],
    });
    expect(response.headers['cache-control']).toBe('no-store');
    await request(h.app)
      .get('/workspaces/missing/config/skills/snapshot')
      .expect(400);
    expect(h.getSkillsSnapshot).toHaveBeenCalledTimes(1);
    const untrusted = createHarness(false);
    await request(untrusted.app)
      .get('/workspaces/workspace-1/config/skills/snapshot')
      .expect(403);
    expect(untrusted.getSkillsSnapshot).not.toHaveBeenCalled();
    h.getSkillsSnapshot.mockImplementation(async (cwd) => {
      h.workspaceRegistry
        .getManagedEntryByWorkspaceId('workspace-1')!
        .current!.guard.close();
      return {
        workspaceCwd: cwd,
        skills: [{ name: 'enabled', description: 'Test', body: 'BODY' }],
      };
    });
    const stale = await request(h.app).get(
      '/workspaces/workspace-1/config/skills/snapshot',
    );
    expect(stale.status).toBeGreaterThanOrEqual(400);
    expect(stale.text).not.toContain('BODY');
  });

  // 【補足】secondary ワークスペースのスキル再読込（refresh）は secondary のサービスだけを呼び、
  // プライマリ所有のセッション ID（'session-1'）を指定すると 404 になることを検証する
  // （他ワークスペースのセッションを ID 指定で巻き込めないようにする）。
  it('refreshes only the selected secondary runtime and rejects primary-owned IDs', async () => {
    const h = createHarness();
    const secondaryRefresh = vi.fn().mockResolvedValue({
      sessionsRefreshed: 1,
      sessionsFailed: 0,
      configsRefreshed: 1,
      configsFailed: 0,
      reason: 'all',
    });
    h.workspaceRegistry.add({
      ...h.runtime,
      workspaceId: 'workspace-2',
      workspaceCwd: '/secondary',
      primary: false,
      bridge: {
        ...h.runtime.bridge,
        getSessionSummary: (sessionId) => {
          if (sessionId !== 'secondary-session') {
            throw new SessionNotFoundError(sessionId);
          }
          return {} as ReturnType<
            WorkspaceRuntime['bridge']['getSessionSummary']
          >;
        },
      },
      workspaceService: {
        ...h.runtime.workspaceService,
        refreshWorkspaceSkills: secondaryRefresh,
      },
    });
    const selected = await request(h.app)
      .post('/workspaces/workspace-2/skills/refresh')
      .send({ sessionIds: ['secondary-session'] });
    expect(selected.status).toBe(200);
    expect(secondaryRefresh).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceCwd: '/secondary' }),
      ['secondary-session'],
    );
    const foreign = await request(h.app)
      .post('/workspaces/workspace-2/skills/refresh')
      .send({ sessionIds: ['session-1'] });
    expect(foreign.status).toBe(404);
    expect(secondaryRefresh).toHaveBeenCalledOnce();
    expect(h.refreshWorkspaceSkills).not.toHaveBeenCalled();
  });

  // 【補足】従来系の refresh ルートについて、プライマリ版と qualified 版の両方で同じ検証を行う。
  describe.each([
    '/workspace/skills/refresh',
    '/workspaces/workspace-1/skills/refresh',
  ])('explicit refresh at %s', (path) => {
    // 【補足】本文がオブジェクトでなく JSON 配列そのものなら 400 invalid_request_body で拒否することを検証する。
    it.each(['[]', '["session-1"]'])(
      'rejects the bare array %s before refreshing',
      async (body) => {
        const h = createHarness();
        const response = await request(h.app)
          .post(path)
          .set('Content-Type', 'application/json')
          .send(body);
        expect(response.status).toBe(400);
        expect(response.body.code).toBe('invalid_request_body');
        expect(h.refreshWorkspaceSkills).not.toHaveBeenCalled();
      },
    );

    // 【補足】再読込中にブリッジのチャネルが切れて失敗した場合でも、スキル構成のキャッシュを 1 回無効化する
    // ことを検証する（途中まで反映された可能性があるので、古いキャッシュを残さない）。
    it('invalidates config status when the refresh loses its channel', async () => {
      const h = createHarness();
      h.refreshWorkspaceSkills.mockRejectedValue(
        new BridgeChannelClosedError('mid-request'),
      );

      const response = await request(h.app).post(path).send({});

      expect(response.status).toBe(500);
      expect(h.invalidateSkillsConfigStatus).toHaveBeenCalledExactlyOnceWith(
        '/workspace',
      );
    });

    // 【補足】sessionIds 未指定はそのまま undefined（全セッション）、配列は重複除去してサービスへ渡すことを検証する。
    it.each([undefined, [], ['session-1', 'session-1']])(
      'passes the selection %j to the bound workspace service',
      async (sessionIds) => {
        const h = createHarness();
        const response = await request(h.app)
          .post(path)
          .send(sessionIds === undefined ? {} : { sessionIds });
        expect(response.status).toBe(200);
        expect(response.body.reason).toBe('all');
        expect(h.refreshWorkspaceSkills).toHaveBeenCalledWith(
          expect.objectContaining({ workspaceCwd: '/workspace' }),
          sessionIds === undefined ? undefined : [...new Set(sessionIds)],
        );
      },
    );

    // 【補足】null・配列でない文字列・数値要素・空白だけの要素は 400 invalid_session_ids で拒否する。
    it.each([null, 'session-1', [1], [' ']])(
      'rejects malformed selection %j before refreshing',
      async (sessionIds) => {
        const h = createHarness();
        const response = await request(h.app).post(path).send({ sessionIds });
        expect(response.status).toBe(400);
        expect(response.body.code).toBe('invalid_session_ids');
        expect(h.refreshWorkspaceSkills).not.toHaveBeenCalled();
      },
    );

    // 【補足】1 つでも未知（または他ワークスペース）のセッションが混ざっていれば、既知の分も含めて何も再読込せず
    // 404 session_not_found を返すことを検証する（全か無か）。
    it('rejects an unknown or foreign session before refreshing any selection', async () => {
      const h = createHarness();
      const response = await request(h.app)
        .post(path)
        .send({ sessionIds: ['session-1', 'foreign-session'] });
      expect(response.status).toBe(404);
      expect(response.body.code).toBe('session_not_found');
      expect(h.refreshWorkspaceSkills).not.toHaveBeenCalled();
    });

    // 【補足】未信頼ワークスペースでは再読込を 403 で拒否する（未信頼リポジトリのスキルを読み込ませない）。
    it('rejects refresh on an untrusted workspace', async () => {
      const h = createHarness(false);
      const response = await request(h.app).post(path).send({ sessionIds: [] });
      expect(response.status).toBe(403);
      expect(h.refreshWorkspaceSkills).not.toHaveBeenCalled();
    });
  });

  // 【補足】設定系の一覧（/workspace/config/skills）はデーモン内で直接ディスクを読む getSkillsConfigStatus を使い
  // （第 2 引数 true は信頼済みフラグ）、ランタイム（ACP 子プロセス）には問い合わせないこと、
  // ランタイム系（/workspace/runtime/skills）は明示的にランタイムの状態を取得することを検証する。
  it('keeps config reads daemon-local and runtime reads explicit', async () => {
    const harness = createHarness();

    const config = await request(harness.app).get('/workspace/config/skills');
    expect(config.status).toBe(200);
    expect(config.body).toEqual(harness.configStatus);
    expect(harness.getWorkspaceSkillsConfigStatus).not.toHaveBeenCalled();
    expect(harness.getSkillsConfigStatus).toHaveBeenCalledWith(
      '/workspace',
      true,
    );
    expect(harness.getWorkspaceSkillsRuntimeStatus).not.toHaveBeenCalled();

    const runtime = await request(harness.app).get('/workspace/runtime/skills');
    expect(runtime.status).toBe(200);
    expect(runtime.body).toEqual(harness.runtimeStatus);
    expect(harness.getWorkspaceSkillsRuntimeStatus).toHaveBeenCalledOnce();
  });

  // 【補足】未信頼ワークスペースでも global 構成の読み取りは可能（信頼フラグ false で読む＝プロジェクトのスキルは
  // 含めない【推測】）だが、インストール・削除の書き込みは 403 で拒否されることを検証する。
  it('keeps global config reads available but rejects untrusted writes', async () => {
    const harness = createHarness(false);
    const body = {
      name: 'demo-skill',
      scope: 'global',
      source: { type: 'folder', path: '/tmp/demo-skill' },
    };

    const config = await request(harness.app).get('/workspace/config/skills');
    const install = await request(harness.app)
      .post('/workspace/config/skills/install')
      .send(body);
    const remove = await request(harness.app).delete(
      '/workspace/config/skills/configured?scope=global',
    );

    expect(config.status).toBe(200);
    expect(install.status).toBe(403);
    expect(remove.status).toBe(403);
    expect(harness.getSkillsConfigStatus).toHaveBeenCalledWith(
      '/workspace',
      false,
    );
    expect(harness.installWorkspaceSkill).not.toHaveBeenCalled();
    expect(harness.deleteWorkspaceSkill).not.toHaveBeenCalled();
  });

  // 【補足】スキル構成の列挙自体が失敗した（errors あり）場合、削除対象を「存在しない（404）」と誤報せず
  // 503 skills_config_unavailable を返すことを検証する。
  it('does not report a missing Skill when config enumeration fails', async () => {
    const harness = createHarness();
    harness.getSkillsConfigStatus.mockResolvedValueOnce({
      v: 1,
      workspaceCwd: '/workspace',
      initialized: false,
      skills: [],
      errors: [{ kind: 'skills', status: 'error', error: 'boom' }],
    });

    const response = await request(harness.app).delete(
      '/workspace/config/skills/configured?scope=global',
    );

    expect(response.status).toBe(503);
    expect(response.body.code).toBe('skills_config_unavailable');
    expect(harness.deleteWorkspaceSkill).not.toHaveBeenCalled();
  });

  // 【補足】大文字小文字だけが違う同名スキル（Configured と configured）がある場合、URL の名前と完全一致する方を
  // 削除対象に選ぶことを検証する。
  it('prefers an exact-case configured Skill when names differ only by case', async () => {
    const harness = createHarness();
    const configured = harness.configStatus.skills.find(
      (skill) => skill.level === 'user',
    )!;
    harness.configStatus.skills = [
      {
        ...configured,
        name: 'Configured',
        installedPath: '/global/skills/Configured/SKILL.md',
      },
      configured,
    ];

    const response = await request(harness.app).delete(
      '/workspace/config/skills/configured?scope=global',
    );

    expect(response.status).toBe(200);
    expect(harness.deleteWorkspaceSkill).toHaveBeenCalledWith(
      '/workspace',
      'global',
      'configured',
      '/global/skills/configured/SKILL.md',
    );
  });

  // 【補足】完全一致が無い場合、大文字小文字を無視して一意に決まればそれを削除し（configured → Configured）、
  // 複数候補（Configured と CONFIGURED）があって曖昧なら 409 skill_not_managed で拒否することを検証する。
  it('handles unique and ambiguous case-insensitive config deletes', async () => {
    const harness = createHarness();
    const configured = harness.configStatus.skills.find(
      (skill) => skill.level === 'user',
    )!;
    harness.configStatus.skills = [
      {
        ...configured,
        name: 'Configured',
        installedPath: '/global/skills/Configured/SKILL.md',
      },
    ];

    const unique = await request(harness.app).delete(
      '/workspace/config/skills/configured?scope=global',
    );
    expect(unique.status).toBe(200);
    expect(harness.deleteWorkspaceSkill).toHaveBeenCalledWith(
      '/workspace',
      'global',
      'Configured',
      '/global/skills/Configured/SKILL.md',
    );

    harness.deleteWorkspaceSkill.mockClear();
    harness.configStatus.skills.push({
      ...configured,
      name: 'CONFIGURED',
      installedPath: '/global/skills/CONFIGURED/SKILL.md',
    });
    const ambiguous = await request(harness.app).delete(
      '/workspace/config/skills/configured?scope=global',
    );
    expect(ambiguous.status).toBe(409);
    expect(ambiguous.body.code).toBe('skill_not_managed');
    expect(harness.deleteWorkspaceSkill).not.toHaveBeenCalled();
  });

  // 【補足】qualified の構成読み取りは、未信頼ワークスペースや入れ替え中（beginReplacement で transitioning）の
  // ワークスペースでも 200 で返せる（信頼フラグ false で読む）こと、一方で入れ替え中の global インストールは
  // 403 で拒否されることを検証する。
  it('reads qualified config for untrusted and transitioning workspaces', async () => {
    const untrusted = createHarness(false);
    const first = await request(untrusted.app).get(
      '/workspaces/workspace-1/config/skills',
    );
    const replacing = createHarness(true);
    replacing.workspaceRegistry.beginReplacement(
      replacing.workspaceRegistry.primaryEntry,
      'next-policy',
    );
    const transitioning = await request(replacing.app).get(
      '/workspaces/workspace-1/config/skills',
    );
    const globalInstall = await request(replacing.app)
      .post('/workspace/config/skills/install')
      .send({
        name: 'global-during-replacement',
        scope: 'global',
        source: { type: 'folder', path: '/tmp/global-during-replacement' },
      });

    expect(first.status).toBe(200);
    expect(transitioning.status).toBe(200);
    expect(globalInstall.status).toBe(403);
    expect(untrusted.getSkillsConfigStatus).toHaveBeenNthCalledWith(
      1,
      '/workspace',
      false,
    );
    expect(replacing.getSkillsConfigStatus).toHaveBeenCalledWith(
      '/workspace',
      false,
    );
  });

  // 【補足】変更が無かった（changed: false）有効化は、サービスが返した activation: 'applied' をそのまま返すこと、
  // 要求元クライアント ID（originatorClientId）をサービスへ引き継ぐこと、ルート側ではランタイム再読込を
  // 直接行わない（refreshRuntime: false、再照合はコーディネーターに任せる）ことを検証する。
  it('preserves qualified no-op activation and client identity', async () => {
    const harness = createHarness(true, true);
    harness.setWorkspaceSkillEnabled.mockResolvedValueOnce({
      skillName: 'configured',
      enabled: false,
      changed: false,
      activation: 'applied',
      sessionsRefreshed: 0,
      sessionsFailed: 0,
    });

    const response = await request(harness.app)
      .post('/workspaces/workspace-1/config/skills/configured/enable')
      .set('X-Qwen-Client-Id', 'client-1')
      .send({ enabled: false });

    expect(response.status).toBe(200);
    expect(response.body.activation).toBe('applied');
    expect(harness.setWorkspaceSkillEnabled).toHaveBeenCalledWith(
      expect.objectContaining({ originatorClientId: 'client-1' }),
      'configured',
      false,
      { refreshRuntime: false },
    );
  });

  // 【補足】ランタイム稼働中に実際に変更があった有効化は activation: 'reconciling'（再照合中）を返すことを検証する。
  it('reports a live qualified toggle as reconciling', async () => {
    const harness = createHarness(true, true);

    const response = await request(harness.app)
      .post('/workspaces/workspace-1/config/skills/configured/enable')
      .set('X-Qwen-Client-Id', 'client-1')
      .send({ enabled: false });

    expect(response.status).toBe(200);
    expect(response.body.activation).toBe('reconciling');
  });

  // 【補足】ライフサイクル API を持たない旧ブリッジでは、qualified の構成書き込みが
  // 501 workspace_runtime_not_supported になり、インストールを実行しないことを検証する。
  // Reflect.deleteProperty はオブジェクトからプロパティを削除する（delete 演算子と同等）。
  it('returns a structured error for qualified config writes on a legacy bridge', async () => {
    const harness = createHarness();
    Reflect.deleteProperty(
      harness.runtime.bridge,
      'getWorkspaceRuntimeLifecycleSnapshot',
    );

    const response = await request(harness.app)
      .post('/workspaces/workspace-1/config/skills/install')
      .send({
        name: 'demo-skill',
        scope: 'workspace',
        source: { type: 'folder', path: '/tmp/demo-skill' },
      });

    expect(response.status).toBe(501);
    expect(response.body.code).toBe('workspace_runtime_not_supported');
    expect(harness.installWorkspaceSkill).not.toHaveBeenCalled();
  });

  // 【補足】サービスが WorkspaceSkillNotFoundError を投げたら 404 skill_not_found に変換することを検証する。
  it('returns 404 when a qualified config Skill is not found', async () => {
    const harness = createHarness();
    harness.deleteWorkspaceSkill.mockRejectedValueOnce(
      new WorkspaceSkillNotFoundError('missing'),
    );

    const response = await request(harness.app).delete(
      '/workspaces/workspace-1/config/skills/missing?scope=workspace',
    );

    expect(response.status).toBe(404);
    expect(response.body.code).toBe('skill_not_found');
  });

  // 【補足】qualified のインストールが世代クローズ（code: workspace_generation_closed）で失敗したら 503 を返し、
  // そのワークスペースのスキル構成キャッシュを無効化することを検証する。
  it('invalidates config status when a qualified mutation fails', async () => {
    const harness = createHarness();
    harness.installWorkspaceSkill.mockRejectedValueOnce(
      Object.assign(new Error('closed'), {
        code: 'workspace_generation_closed',
      }),
    );

    const response = await request(harness.app)
      .post('/workspaces/workspace-1/config/skills/install')
      .send({
        name: 'demo-skill',
        scope: 'workspace',
        source: { type: 'folder', path: '/tmp/demo-skill' },
      });

    expect(response.status).toBe(503);
    expect(harness.invalidateSkillsConfigStatus).toHaveBeenCalledWith(
      '/workspace',
    );
  });

  // 【補足】global スコープの変更はすべてのワークスペースに影響するので、失敗時もプライマリ以外
  // （/workspace-2）を含む各ワークスペースのスキル構成キャッシュを無効化することを検証する。
  it('invalidates global config status when mutations fail', async () => {
    const install = createHarness();
    install.workspaceRegistry.add({
      ...install.runtime,
      workspaceId: 'workspace-2',
      workspaceCwd: '/workspace-2',
      primary: false,
    });
    install.installWorkspaceSkill.mockRejectedValueOnce(new Error('failed'));

    const installResponse = await request(install.app)
      .post('/workspace/config/skills/install')
      .send({
        name: 'demo-skill',
        scope: 'global',
        source: { type: 'folder', path: '/tmp/demo-skill' },
      });

    expect(installResponse.status).toBe(500);
    expect(install.invalidateSkillsConfigStatus).toHaveBeenCalledWith(
      '/workspace-2',
    );

    const remove = createHarness();
    remove.workspaceRegistry.add({
      ...remove.runtime,
      workspaceId: 'workspace-2',
      workspaceCwd: '/workspace-2',
      primary: false,
    });
    remove.deleteWorkspaceSkill.mockRejectedValueOnce(new Error('failed'));

    const deleteResponse = await request(remove.app).delete(
      '/workspace/config/skills/configured?scope=global',
    );

    expect(deleteResponse.status).toBe(500);
    expect(remove.invalidateSkillsConfigStatus).toHaveBeenCalledWith(
      '/workspace-2',
    );
  });

  // 【補足】構成一覧には存在したが削除時にファイルが消えていた（ENOENT）場合、404 skill_not_found に変換し、
  // キャッシュを無効化することを検証する（一覧と実ディスクのずれを解消させる）。
  it('maps a vanished configured Skill to not found', async () => {
    const harness = createHarness();
    harness.deleteWorkspaceSkill.mockRejectedValueOnce(
      Object.assign(new Error('gone'), { code: 'ENOENT' }),
    );

    const response = await request(harness.app).delete(
      '/workspace/config/skills/configured?scope=global',
    );

    expect(response.status).toBe(404);
    expect(response.body.code).toBe('skill_not_found');
    expect(harness.invalidateSkillsConfigStatus).toHaveBeenCalledWith(
      '/workspace',
    );
  });

  // 【補足】qualified ルート（ワークスペース指定）で global スコープを書こうとすると
  // 400 global_scope_requires_singular_owner（global は単数形ルート専用）、未信頼ワークスペースへの
  // workspace スコープの書き込みは 403 untrusted_workspace になることを検証する。
  it('rejects wrong scopes and untrusted qualified config writes', async () => {
    const harness = createHarness();
    const wrongScope = await request(harness.app)
      .post('/workspaces/workspace-1/config/skills/install')
      .send({
        name: 'demo-skill',
        scope: 'global',
        source: { type: 'folder', path: '/tmp/demo-skill' },
      });
    const untrusted = createHarness(false);
    const trustRejected = await request(untrusted.app)
      .post('/workspaces/workspace-1/config/skills/install')
      .send({
        name: 'demo-skill',
        scope: 'workspace',
        source: { type: 'folder', path: '/tmp/demo-skill' },
      });

    expect(wrongScope.status).toBe(400);
    expect(wrongScope.body.code).toBe('global_scope_requires_singular_owner');
    expect(trustRejected.status).toBe(403);
    expect(trustRejected.body.code).toBe('untrusted_workspace');
  });

  // 【補足】単数形ルートの global インストールは、従来のランタイム再読込を使わずにディスクへ確定し
  // （ランタイム未稼働なので activation: 'deferred'）、全ワークスペースのキャッシュを無効化すること、
  // 逆に単数形ルートで workspace スコープを指定すると 400 workspace_scope_requires_qualified_workspace に
  // なることを検証する（どのワークスペースか曖昧な書き込みを許さない）。
  it('commits global config without using the legacy runtime refresh', async () => {
    const harness = createHarness();
    harness.workspaceRegistry.add({
      ...harness.runtime,
      workspaceId: 'workspace-2',
      workspaceCwd: '/workspace-2',
      primary: false,
    });
    const body = {
      name: 'demo-skill',
      scope: 'global',
      source: { type: 'folder', path: '/tmp/demo-skill' },
    };

    const response = await request(harness.app)
      .post('/workspace/config/skills/install')
      .send(body);

    expect(response.status).toBe(200);
    expect(response.body.activation).toBe('deferred');
    expect(harness.installWorkspaceSkill).toHaveBeenCalledWith(
      '/workspace',
      body,
    );
    expect(harness.invalidateSkillsConfigStatus).toHaveBeenCalledWith(
      '/workspace',
    );
    expect(harness.invalidateSkillsConfigStatus).toHaveBeenCalledWith(
      '/workspace-2',
    );

    const wrongOwner = await request(harness.app)
      .post('/workspace/config/skills/install')
      .send({ ...body, scope: 'workspace' });
    expect(wrongOwner.status).toBe(400);
    expect(wrongOwner.body.code).toBe(
      'workspace_scope_requires_qualified_workspace',
    );
  });

  // 【補足】従来系のインストール（/workspace/skills/install）は本文をそのままワークスペースサービスへ渡し、
  // コンテキストに cwd とクライアント ID を含め、キャッシュを無効化することを検証する。
  it('forwards an install request to the workspace service', async () => {
    const harness = createHarness();
    const body = {
      name: 'demo-skill',
      scope: 'workspace',
      source: {
        type: 'github',
        url: 'https://github.com/owner/repo/blob/main/demo/SKILL.md',
      },
    };

    const response = await request(harness.app)
      .post('/workspace/skills/install')
      .send(body);

    expect(response.status).toBe(200);
    expect(harness.installWorkspaceSkill).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceCwd: '/workspace',
        originatorClientId: 'client-1',
      }),
      body,
    );
    expect(harness.invalidateSkillsConfigStatus).toHaveBeenCalledWith(
      '/workspace',
    );
  });

  // 【補足】QWEN_HOME を /workspace/.qwen にすると、global のスキルディレクトリとワークスペースの
  // .qwen/skills が同じ場所（別名＝alias）になる。この状態で workspace と global のインストールを同時に送り、
  // 同時実行数の最大値 maxActive が 1 のまま＝パス単位のミューテックスで直列化されることを検証する。
  // 1 件目を pause で止め（entered で開始を通知）、2 件目を送って 50ms 待ってから解放する。
  // finally で release() と QWEN_HOME の復元を必ず行い、失敗時もハングや環境汚染を残さない。
  it('serializes aliased workspace and global installs on one directory', async () => {
    const harness = createHarness();
    const previousQwenHome = process.env['QWEN_HOME'];
    process.env['QWEN_HOME'] = '/workspace/.qwen';
    let release!: () => void;
    const pause = new Promise<void>((resolve) => {
      release = resolve;
    });
    let entered!: () => void;
    const firstEntered = new Promise<void>((resolve) => {
      entered = resolve;
    });
    let active = 0;
    let maxActive = 0;
    harness.installWorkspaceSkill.mockImplementation(
      async (...args: unknown[]) => {
        const install = args[1] as WorkspaceSkillInstallRequest;
        active += 1;
        maxActive = Math.max(maxActive, active);
        if (install.scope === 'workspace') {
          entered();
          await pause;
        }
        active -= 1;
        return {
          skillName: install.name,
          scope: install.scope,
          installedPath: '/workspace/.qwen/skills/demo-skill/SKILL.md',
        };
      },
    );
    try {
      const first = Promise.resolve(
        request(harness.app)
          .post('/workspace/skills/install')
          .send({
            name: 'demo-skill',
            scope: 'workspace',
            source: { type: 'folder', path: '/tmp/demo-skill' },
          }),
      );
      await firstEntered;
      const second = Promise.resolve(
        request(harness.app)
          .post('/workspace/skills/install')
          .send({
            name: 'demo-skill',
            scope: 'global',
            source: { type: 'folder', path: '/tmp/demo-skill' },
          }),
      );
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(maxActive).toBe(1);
      release();
      const [firstResponse, secondResponse] = await Promise.all([
        first,
        second,
      ]);
      expect(firstResponse.status).toBe(200);
      expect(secondResponse.status).toBe(200);
      expect(maxActive).toBe(1);
    } finally {
      release();
      if (previousQwenHome === undefined) delete process.env['QWEN_HOME'];
      else process.env['QWEN_HOME'] = previousQwenHome;
    }
  });

  // 【補足】qualified 版の従来系 4 操作（インストール・削除・一括有効化・単体有効化）がすべて成功し、
  // それぞれキャッシュ無効化を 1 回ずつ（計 4 回）行うことを検証する。
  it('invalidates config status after qualified legacy mutations', async () => {
    const harness = createHarness();

    const responses = await Promise.all([
      request(harness.app)
        .post('/workspaces/workspace-1/skills/install')
        .send({
          name: 'demo-skill',
          scope: 'workspace',
          source: { type: 'folder', path: '/tmp/demo-skill' },
        }),
      request(harness.app).delete(
        '/workspaces/workspace-1/skills/demo-skill?scope=workspace',
      ),
      request(harness.app)
        .post('/workspaces/workspace-1/skills/enable')
        .send({ skillNames: ['demo-skill'], enabled: false }),
      request(harness.app)
        .post('/workspaces/workspace-1/skills/demo-skill/enable')
        .send({ enabled: false }),
    ]);

    expect(responses.map(({ status }) => status)).toEqual([200, 200, 200, 200]);
    expect(harness.invalidateSkillsConfigStatus).toHaveBeenCalledTimes(4);
    expect(harness.invalidateSkillsConfigStatus).toHaveBeenCalledWith(
      '/workspace',
    );
  });

  // 【補足】削除のクエリ scope（global）をサービスへ渡すこと、extension などの不正なスコープは
  // 400 invalid_skill_scope で拒否することを検証する（拡張機能由来のスキルは API から削除させない）。
  it('forwards delete scope and rejects invalid scopes', async () => {
    const harness = createHarness();

    const response = await request(harness.app).delete(
      '/workspace/skills/demo-skill?scope=global',
    );
    const invalid = await request(harness.app).delete(
      '/workspace/skills/demo-skill?scope=extension',
    );

    expect(response.status).toBe(200);
    expect(harness.deleteWorkspaceSkill).toHaveBeenCalledWith(
      expect.objectContaining({ originatorClientId: 'client-1' }),
      'demo-skill',
      'global',
    );
    expect(invalid.status).toBe(400);
    expect(invalid.body.code).toBe('invalid_skill_scope');
    expect(harness.invalidateSkillsConfigStatus).toHaveBeenCalledWith(
      '/workspace',
    );
  });

  // 【補足】WorkspaceSkillManagementError（例: ZIP に SKILL.md が無い）は、そのコードとメッセージを持つ
  // 400 の構造化エラーとして返すことを検証する。
  it('returns structured management errors', async () => {
    const harness = createHarness();
    harness.installWorkspaceSkill.mockRejectedValueOnce(
      new WorkspaceSkillManagementError(
        'skill_manifest_missing',
        'Skill package must contain a root SKILL.md',
      ),
    );

    const response = await request(harness.app)
      .post('/workspace/skills/install')
      .send({
        name: 'demo-skill',
        scope: 'workspace',
        source: { type: 'zip', contentBase64: 'eA==' },
      });

    expect(response.status).toBe(400);
    expect(response.body).toEqual({
      error: 'Skill package must contain a root SKILL.md',
      code: 'skill_manifest_missing',
    });
  });

  // 【補足】257 文字のスキル名はサービスを呼ぶ前に 400 invalid_skill_name で拒否することを検証する。
  it('rejects an oversized install name before calling the service', async () => {
    const harness = createHarness();
    const response = await request(harness.app)
      .post('/workspace/skills/install')
      .send({
        name: 'x'.repeat(257),
        scope: 'workspace',
        source: { type: 'folder', path: '/tmp/skill' },
      });

    expect(response.status).toBe(400);
    expect(response.body.code).toBe('invalid_skill_name');
    expect(harness.installWorkspaceSkill).not.toHaveBeenCalled();
  });

  // 【補足】空白を含む（URL エンコードされた）不正なスキル名の削除は 400 invalid_skill_name で拒否することを検証する。
  it('rejects an invalid delete name before calling the service', async () => {
    const harness = createHarness();
    const response = await request(harness.app).delete(
      '/workspace/skills/invalid%20name?scope=workspace',
    );

    expect(response.status).toBe(400);
    expect(response.body.code).toBe('invalid_skill_name');
    expect(harness.deleteWorkspaceSkill).not.toHaveBeenCalled();
  });

  // 【補足】一括有効化では、名前の前後空白を除いたうえで大文字小文字を無視して重複除去し
  // （' Review ' と 'review' → 最初の表記 'Review' の 1 件）、サービスの応答をそのまま返すことを検証する。
  it('forwards a deduplicated Skill batch response', async () => {
    const harness = createHarness();
    harness.setWorkspaceSkillsEnabled.mockResolvedValueOnce({
      enabled: false,
      activation: 'applied',
      sessionsRefreshed: 1,
      sessionsFailed: 0,
      results: [
        { skillName: 'review', enabled: false, changed: true },
        { skillName: 'missing', enabled: false, changed: true },
        { skillName: 'locked', enabled: false, changed: true },
      ],
      errors: [],
    });

    const response = await request(harness.app)
      .post('/workspace/skills/enable')
      .send({
        skillNames: [' Review ', 'review', 'missing', 'locked'],
        enabled: false,
      });

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      enabled: false,
      activation: 'applied',
      sessionsRefreshed: 1,
      sessionsFailed: 0,
      results: [
        {
          skillName: 'review',
          enabled: false,
          changed: true,
        },
        {
          skillName: 'missing',
          enabled: false,
          changed: true,
        },
        {
          skillName: 'locked',
          enabled: false,
          changed: true,
        },
      ],
      errors: [],
    });
    expect(harness.setWorkspaceSkillsEnabled).toHaveBeenCalledWith(
      expect.objectContaining({
        route: 'POST /workspace/skills/enable',
        originatorClientId: 'client-1',
      }),
      ['Review', 'missing', 'locked'],
      false,
    );
    expect(harness.invalidateSkillsConfigStatus).toHaveBeenCalledWith(
      '/workspace',
    );
  });

  // 【補足】単体の有効化切り替え後もキャッシュを無効化することを検証する。
  it('invalidates config status after a singular Skill toggle', async () => {
    const harness = createHarness();

    const response = await request(harness.app)
      .post('/workspace/skills/demo-skill/enable')
      .send({ enabled: false });

    expect(response.status).toBe(200);
    expect(harness.invalidateSkillsConfigStatus).toHaveBeenCalledWith(
      '/workspace',
    );
  });

  // 【補足】一括有効化の入力検証を網羅する: 空配列・101 件・重複 101 件・空白名・真偽値でない enabled・
  // 文字列以外の要素・257 文字名・skillNames 欠落・配列でない skillNames はすべて 400、ちょうど 100 件は 200。
  // サービスが呼ばれるのは境界値 100 件の 1 回だけであることも確認する。
  it('validates Skill batch request shape before calling the service', async () => {
    const harness = createHarness();

    const empty = await request(harness.app)
      .post('/workspace/skills/enable')
      .send({ skillNames: [], enabled: false });
    const tooMany = await request(harness.app)
      .post('/workspace/skills/enable')
      .send({
        skillNames: Array.from({ length: 101 }, (_, i) => `s${i}`),
        enabled: false,
      });
    // The cap counts raw entries before deduplication (contract stated in
    // docs/developers/qwen-serve-protocol.md), so duplicates cannot bypass it.
    // 上限は重複除去前の生の件数で数える（docs/developers/qwen-serve-protocol.md に記載の契約）ので、
    // 重複を使って上限をすり抜けることはできない。
    const duplicatesOverCap = await request(harness.app)
      .post('/workspace/skills/enable')
      .send({
        skillNames: Array.from({ length: 101 }, () => 'review'),
        enabled: false,
      });
    const blank = await request(harness.app)
      .post('/workspace/skills/enable')
      .send({ skillNames: ['  '], enabled: false });
    const invalidFlag = await request(harness.app)
      .post('/workspace/skills/enable')
      .send({ skillNames: ['review'], enabled: 'no' });
    const nonString = await request(harness.app)
      .post('/workspace/skills/enable')
      .send({ skillNames: ['review', 42], enabled: false });
    const tooLong = await request(harness.app)
      .post('/workspace/skills/enable')
      .send({ skillNames: ['x'.repeat(257)], enabled: false });
    const exactLimit = await request(harness.app)
      .post('/workspace/skills/enable')
      .send({
        skillNames: Array.from({ length: 100 }, (_, i) => `s${i}`),
        enabled: false,
      });

    const missingNames = await request(harness.app)
      .post('/workspace/skills/enable')
      .send({ enabled: false });
    const nonArrayNames = await request(harness.app)
      .post('/workspace/skills/enable')
      .send({ skillNames: 'review', enabled: false });

    expect(empty.status).toBe(400);
    expect(empty.body.code).toBe('invalid_skill_names');
    expect(tooMany.status).toBe(400);
    expect(tooMany.body.code).toBe('invalid_skill_names');
    expect(duplicatesOverCap.status).toBe(400);
    expect(duplicatesOverCap.body.code).toBe('invalid_skill_names');
    expect(blank.status).toBe(400);
    expect(blank.body.code).toBe('invalid_skill_name');
    expect(invalidFlag.status).toBe(400);
    expect(invalidFlag.body.code).toBe('invalid_enabled_flag');
    expect(nonString.status).toBe(400);
    expect(nonString.body.code).toBe('invalid_skill_names');
    expect(missingNames.status).toBe(400);
    expect(missingNames.body.code).toBe('invalid_skill_names');
    expect(nonArrayNames.status).toBe(400);
    expect(nonArrayNames.body.code).toBe('invalid_skill_names');
    expect(tooLong.status).toBe(400);
    expect(tooLong.body.code).toBe('invalid_skill_name');
    expect(exactLimit.status).toBe(200);
    expect(harness.setWorkspaceSkillsEnabled).toHaveBeenCalledTimes(1);
  });

  // 【補足】一括処理中に世代が閉じたら、部分成功を返さずバッチ全体を 503 workspace_runtime_unavailable で
  // 失敗させることを検証する。
  it('fails the whole batch when the workspace generation closes', async () => {
    const harness = createHarness();
    harness.setWorkspaceSkillsEnabled.mockRejectedValueOnce(
      Object.assign(new Error('closed'), {
        code: 'workspace_generation_closed',
      }),
    );

    const response = await request(harness.app)
      .post('/workspace/skills/enable')
      .send({ skillNames: ['review', 'deploy'], enabled: false });

    expect(response.status).toBe(503);
    expect(response.body.code).toBe('workspace_runtime_unavailable');
    expect(harness.setWorkspaceSkillsEnabled).toHaveBeenCalledOnce();
  });
});

// 【補足】ZIP アーカイブのバイナリを本文（application/octet-stream）で直接受け取ってスキルをインストールする
// ルート（`.../config/skills/install-archive?name=...&attemptId=...`）と、その結果を後から確認する受領証
// （`.../install-attempts/:attemptId`）のテスト群。実処理は ./skill-archive-install.ts と
// ../skill-install-attempts.ts の SkillInstallAttemptStore。attemptId はクライアントが生成する UUID で、
// 同じ試行の再送（冪等性）や、通信が切れた後の結果確認に使う。
// - payload / sha256: アーカイブ本文の代わりのバイト列と、その SHA-256 ダイジェスト（整合性検証用）
// - afterEach の vi.restoreAllMocks() で、各テストの vi.spyOn（fs.mkdtemp や performance.now 等）を元に戻す
describe('native Skill archive routes', () => {
  afterEach(() => vi.restoreAllMocks());
  const payload = Buffer.from('owned binary archive fixture');
  const sha256 = createHash('sha256').update(payload).digest('hex');

  // 【補足】アーカイブインストール後のランタイム在庫（読み込み済みスキル状態）キャッシュの無効化範囲を検証する。
  // 内部用（live-conversation）ランタイムは公開一覧 list() には出ないが listManaged() には含まれ、
  // global スコープ（単数形ルート）なら内部ランタイムも無効化され、workspace スコープなら対象外になる。
  it.each([
    ['/workspace/config/skills', true],
    ['/workspaces/workspace-1/config/skills', false],
  ])(
    'refreshes the owned runtime inventory after an archive install at %s',
    async (base, globalScope) => {
      const h = createHarness();
      const invalidateInternal = vi.fn();
      const internal = {
        ...h.runtime,
        workspaceId: 'live-conversation',
        workspaceCwd: '/live-conversation',
        primary: false,
        provenance: 'live-conversation' as const,
        workspaceService: {
          ...h.runtime.workspaceService,
          invalidateWorkspaceSkillsStatus: invalidateInternal,
        },
      };
      h.workspaceRegistry.add(internal);
      expect(h.workspaceRegistry.list()).not.toContain(internal);
      expect(h.workspaceRegistry.listManaged()).toContain(internal);

      await request(h.app)
        .post(
          `${base}/install-archive?name=demo-skill&attemptId=${randomUUID()}`,
        )
        .type('application/octet-stream')
        .send(payload)
        .expect(200);

      expect(
        h.runtime.workspaceService.invalidateWorkspaceSkillsStatus,
      ).toHaveBeenCalledOnce();
      expect(invalidateInternal).toHaveBeenCalledTimes(globalScope ? 1 : 0);
    },
  );

  // 【補足】インストール中に信頼ポリシーのリビジョンだけが進んだ（advancePolicyRevision、ランタイムの入れ替えは
  // 伴わない）場合、世代ガードは同じまま有効で、受領証は 'committed' になることを検証する（無関係な更新で失敗させない）。
  it.each([
    '/workspace/config/skills',
    '/workspaces/workspace-1/config/skills',
  ])(
    'keeps a valid generation through a policy-only update at %s',
    async (base) => {
      const h = createHarness();
      const original = h.installWorkspaceSkill.getMockImplementation()!;
      const guard = h.workspaceRegistry.primaryEntry.current!.guard;
      h.installWorkspaceSkill.mockImplementationOnce(async (...args) => {
        h.workspaceRegistry.advancePolicyRevision(
          h.workspaceRegistry.primaryEntry,
          'unrelated-policy-change',
        );
        expect(h.workspaceRegistry.primaryEntry.current!.guard).toBe(guard);
        return original(...args);
      });
      const id = randomUUID();
      await request(h.app)
        .post(`${base}/install-archive?name=demo-skill&attemptId=${id}`)
        .type('application/octet-stream')
        .send(payload)
        .expect(200);
      const receipt = await request(h.app).get(
        `${base}/install-attempts/${id}`,
      );
      expect(receipt.body.state).toBe('committed');
    },
  );

  // 【補足】インストール失敗後の復元（ロールバック）にも失敗した WorkspaceSkillRecoveryError の場合、500 を返し、
  // ディスクの状態が不確かなのでスキル構成キャッシュを無効化することを検証する。
  it.each([
    '/workspace/config/skills',
    '/workspaces/workspace-1/config/skills',
  ])(
    'invalidates cached config after recovery is required at %s',
    async (base) => {
      const h = createHarness();
      h.installWorkspaceSkill.mockRejectedValueOnce(
        new WorkspaceSkillRecoveryError(
          ['/backup'],
          new Error('restore failed'),
        ),
      );
      await request(h.app)
        .post(
          `${base}/install-archive?name=demo-skill&attemptId=${randomUUID()}`,
        )
        .type('application/octet-stream')
        .send(payload)
        .expect(500);
      expect(h.invalidateSkillsConfigStatus).toHaveBeenCalledWith('/workspace');
    },
  );

  // 【補足】JSON 版インストールで復元に失敗した場合、手動復旧のために残したバックアップのパス（retainedPaths）を
  // 500 skill_install_recovery_required の応答に含めることを検証する。
  it.each([
    ['/workspace/config/skills/install', 'global'],
    ['/workspaces/workspace-1/config/skills/install', 'workspace'],
  ])(
    'exposes retained recovery paths for an existing source at %s',
    async (route, scope) => {
      const h = createHarness();
      const retainedPaths = ['/workspace/.skills-demo.backup-1'];
      h.installWorkspaceSkill.mockRejectedValueOnce(
        new WorkspaceSkillRecoveryError(
          retainedPaths,
          new Error('restore failed'),
        ),
      );
      const response = await request(h.app)
        .post(route)
        .send({
          name: 'demo-skill',
          scope,
          source: { type: 'folder', path: '/fixture' },
        });
      expect(response.status).toBe(500);
      expect(response.body).toMatchObject({
        code: 'skill_install_recovery_required',
        retainedPaths,
      });
    },
  );

  // 【補足】アーカイブ版でも同様に retainedPaths を応答に含め、さらに受領証にも state: 'recovery_required' と
  // 復旧材料を記録することを検証する（応答を受け取り損ねても後から確認できる）。
  it('records recovery materials when a native publication cannot be restored', async () => {
    const h = createHarness();
    const retainedPaths = ['/workspace/.skills-demo.backup-1'];
    h.installWorkspaceSkill.mockRejectedValueOnce(
      new WorkspaceSkillRecoveryError(
        retainedPaths,
        new Error('restore failed'),
      ),
    );
    const id = randomUUID();
    const response = await startUpload(h, id).done;
    expect(response?.status).toBe(500);
    expect(response?.body.retainedPaths).toEqual(retainedPaths);
    const receipt = await request(h.app).get(
      `/workspace/config/skills/install-attempts/${id}`,
    );
    expect(receipt.body).toMatchObject({
      state: 'recovery_required',
      error: { retainedPaths },
    });
  });

  // 【補足】単数形ルートへのアーカイブアップロードを開始し、中断用の upload（supertest の Test オブジェクト、
  // abort() で通信を切れる）と、結果を待つ done（失敗・中断時は undefined に解決し reject しない Promise）を返す。
  function startUpload(h: ReturnType<typeof createHarness>, id: string) {
    const upload = request(h.app)
      .post(
        `/workspace/config/skills/install-archive?name=demo-skill&attemptId=${id}`,
      )
      .type('application/octet-stream')
      .send(payload);
    return {
      upload,
      done: upload.then(
        (response) => response,
        () => undefined,
      ),
    };
  }

  // 【補足】アーカイブインストールの同時実行制御を検証する。手順:
  // 1. A のインストールを holding で止める（実行中 1 件）
  // 2. B を送ると受領証の phase が 'waiting'（ロック待ちの待機列）になる
  // 3. さらに 3 件目を送ると上限超過で 429 Too Many Requests（Retry-After: 1）
  // 4. B の通信を abort() すると、B は 'not_committed' として確定（settle）し、A には影響しない
  // 5. C を送ると waiting になり、A を解放すると A・C とも 200（インストールは計 2 回）
  // finally で必ず解放し、残ったアップロードの完了を待ってテスト間に処理を残さない。
  it('cancels a queued request, preserves its predecessor, and limits active operations', async () => {
    const h = createHarness();
    const settle = vi.spyOn(h.archiveInstalls, 'settle');
    const original = h.installWorkspaceSkill.getMockImplementation()!;
    let release!: () => void;
    const holding = new Promise<void>((resolve) => {
      release = resolve;
    });
    h.installWorkspaceSkill.mockImplementationOnce(async (...args) => {
      await holding;
      return original(...args);
    });
    const a = startUpload(h, randomUUID());
    const uploads = [a];
    try {
      await vi.waitFor(() =>
        expect(h.installWorkspaceSkill).toHaveBeenCalledOnce(),
      );
      const bid = randomUUID();
      const b = startUpload(h, bid);
      uploads.push(b);
      await vi.waitFor(async () => {
        const response = await request(h.app).get(
          `/workspace/config/skills/install-attempts/${bid}`,
        );
        expect(response.body.phase).toBe('waiting');
      });
      const overflow = await request(h.app)
        .post(
          `/workspace/config/skills/install-archive?name=demo-skill&attemptId=${randomUUID()}`,
        )
        .type('application/octet-stream')
        .send(payload);
      expect(overflow.status).toBe(429);
      expect(overflow.headers['retry-after']).toBe('1');
      b.upload.abort();
      await b.done;
      await vi.waitFor(() =>
        expect(settle.mock.calls.some(([, id]) => id === bid)).toBe(true),
      );
      const cancelled = await request(h.app).get(
        `/workspace/config/skills/install-attempts/${bid}`,
      );
      expect(cancelled.body.state).toBe('not_committed');
      const cid = randomUUID();
      const c = startUpload(h, cid);
      uploads.push(c);
      await vi.waitFor(async () => {
        const response = await request(h.app).get(
          `/workspace/config/skills/install-attempts/${cid}`,
        );
        expect(response.body.phase).toBe('waiting');
      });
      expect(h.installWorkspaceSkill).toHaveBeenCalledOnce();
      release();
      expect((await a.done)?.status).toBe(200);
      expect((await c.done)?.status).toBe(200);
      expect(h.installWorkspaceSkill).toHaveBeenCalledTimes(2);
    } finally {
      release();
      await Promise.all(uploads.map(({ done }) => done));
    }
  });

  // 【補足】公開（publish）段階に入った後（beforePublish 呼び出し後）にクライアントが通信を切っても、
  // インストールは途中で止めずに最後まで完了させ、受領証が 'committed' になることを検証する。
  // ディスクへの反映途中で中断して壊れた状態を残さないための設計。
  it('finishes publication after a late HTTP cancellation and exposes its committed receipt', async () => {
    const h = createHarness();
    let admitted = false;
    let release!: () => void;
    const publishing = new Promise<void>((resolve) => {
      release = resolve;
    });
    h.installWorkspaceSkill.mockImplementationOnce(
      async (_ctx, input, options) => {
        options?.beforePublish?.();
        admitted = true;
        await publishing;
        const result = {
          skillName: input.name,
          scope: input.scope,
          installedPath: '/workspace/.qwen/skills/demo-skill/SKILL.md',
        };
        options?.onCommitted?.(result);
        return result;
      },
    );
    const id = randomUUID();
    const { upload, done } = startUpload(h, id);
    try {
      await vi.waitFor(() => expect(admitted).toBe(true));
      upload.abort();
      await done;
      release();
      await vi.waitFor(async () => {
        const receipt = await request(h.app).get(
          `/workspace/config/skills/install-attempts/${id}`,
        );
        expect(receipt.body.state).toBe('committed');
      });
    } finally {
      release();
      await done;
    }
  });

  // 【補足】1 件目がロックを保持している間に 2 件目を受け付け、その取り込み（intake: 一時ディレクトリ作成時）中に
  // ワークスペースの入れ替えを開始させる。2 件目はロック待ちに入る前に世代の無効化を検出して 409 を返し
  // （1.5 秒のタイムアウト内＝ロック解放を待たない）、受領証は 'not_committed' になることを検証する。
  // fs.mkdtemp を spyOn し、元の実装（bind で this を固定）を呼んだ直後に入れ替えを起こしている。
  it('rejects a generation invalidated during intake before waiting on a held mutation lock', async () => {
    const h = createHarness();
    const original = h.installWorkspaceSkill.getMockImplementation()!;
    let release!: () => void;
    const holding = new Promise<void>((resolve) => {
      release = resolve;
    });
    h.installWorkspaceSkill.mockImplementationOnce(async (...args) => {
      await holding;
      return original(...args);
    });
    const first = startUpload(h, randomUUID());
    try {
      await vi.waitFor(() =>
        expect(h.installWorkspaceSkill).toHaveBeenCalledOnce(),
      );
      const temporaryDirectory = fs.mkdtemp.bind(fs);
      vi.spyOn(fs, 'mkdtemp').mockImplementationOnce(async (...args) => {
        const directory = await temporaryDirectory(...args);
        h.workspaceRegistry.beginReplacement(
          h.workspaceRegistry.primaryEntry,
          'changed-during-intake',
        );
        return directory;
      });
      const id = randomUUID();
      const response = await request(h.app)
        .post(
          `/workspace/config/skills/install-archive?name=demo-skill&attemptId=${id}`,
        )
        .type('application/octet-stream')
        .send(payload)
        .timeout(1500);
      expect(response.status).toBe(409);
      expect(h.installWorkspaceSkill).toHaveBeenCalledOnce();
      const receipt = await request(h.app).get(
        `/workspace/config/skills/install-attempts/${id}`,
      );
      expect(receipt.body.state).toBe('not_committed');
    } finally {
      release();
      await first.done;
    }
  });

  it.each([
    '/workspace/config/skills',
    '/workspaces/workspace-1/config/skills',
  ])('returns a historical commit receipt through %s', async (base) => {
    // 【補足】受領証の一連の性質を検証する:
    // - 応答に attemptId・SHA-256・activation: 'deferred' が含まれ、受領証（no-store）は 'committed'
    // - サービスには一時ファイルとして保存した 'prepared-zip' が渡され、処理後にその一時ファイルは削除済み
    // - 同じ attemptId で再送すると 409 skill_attempt_conflict（二重インストールしない）
    // - その後ワークスペースが入れ替え中になっても、過去の受領証は参照できる
    const h = createHarness();
    const id = randomUUID();
    const response = await request(h.app)
      .post(`${base}/install-archive?name=demo-skill&attemptId=${id}`)
      .type('application/octet-stream')
      .send(payload);
    expect(response.status).toBe(200);
    expect(response.body).toMatchObject({
      attemptId: id,
      archiveSha256: sha256,
      activation: 'deferred',
    });
    const receipt = await request(h.app).get(`${base}/install-attempts/${id}`);
    expect(receipt.status).toBe(200);
    expect(receipt.headers['cache-control']).toBe('no-store');
    expect(receipt.body).toMatchObject({
      state: 'committed',
      archiveSha256: sha256,
      workspaceId: 'workspace-1',
    });
    const source = h.installWorkspaceSkill.mock.calls[0][1].source;
    expect(source.type).toBe('prepared-zip');
    if (source.type !== 'prepared-zip')
      throw new Error('missing owned archive');
    await expect(fs.access(source.path)).rejects.toThrow();
    const duplicate = await request(h.app)
      .post(`${base}/install-archive?name=demo-skill&attemptId=${id}`)
      .type('application/octet-stream')
      .send(payload);
    expect(duplicate.status).toBe(409);
    expect(duplicate.body.code).toBe('skill_attempt_conflict');
    expect(h.installWorkspaceSkill).toHaveBeenCalledOnce();
    h.workspaceRegistry.beginReplacement(
      h.workspaceRegistry.primaryEntry,
      'next-policy',
    );
    const historical = await request(h.app).get(
      `${base}/install-attempts/${id}`,
    );
    expect(historical.body.state).toBe('committed');
  });

  // 【補足】secondary 宛てのアーカイブは secondary のサービスだけでインストールされ、受領証は secondary の
  // ルートからのみ参照でき、プライマリ（単数形・qualified）のルートからは 404 で見えないことを検証する
  // （他ワークスペースの試行の存在を漏らさない）。
  it('binds a secondary archive to its selected runtime and hides its receipt from other owners', async () => {
    const h = createHarness();
    const install = vi.fn(h.installWorkspaceSkill.getMockImplementation()!);
    h.workspaceRegistry.add({
      ...h.runtime,
      workspaceId: 'secondary',
      workspaceCwd: '/secondary',
      primary: false,
      workspaceService: {
        ...h.runtime.workspaceService,
        installWorkspaceSkill: install,
      },
    });
    const id = randomUUID();
    const response = await request(h.app)
      .post(
        `/workspaces/secondary/config/skills/install-archive?name=demo-skill&attemptId=${id}`,
      )
      .type('application/octet-stream')
      .send(payload);
    expect(response.status).toBe(200);
    expect(h.installWorkspaceSkill).not.toHaveBeenCalled();
    expect(install.mock.calls[0][0]).toMatchObject({
      workspaceCwd: '/secondary',
    });
    const selected = await request(h.app).get(
      `/workspaces/secondary/config/skills/install-attempts/${id}`,
    );
    expect(selected.body).toMatchObject({
      workspaceId: 'secondary',
      state: 'committed',
    });
    for (const owner of ['/workspace', '/workspaces/workspace-1']) {
      const hidden = await request(h.app).get(
        `${owner}/config/skills/install-attempts/${id}`,
      );
      expect(hidden.status).toBe(404);
    }
  });

  // 【補足】source.type 'zip-file'（デーモンのマシン上にある ZIP ファイルのパス指定）では、ファイルをコピーして
  // SHA-256 を検証し、元ファイルは削除しないことを検証する。ダイジェスト不一致なら
  // skill_archive_digest_mismatch で拒否し、受領証は 'not_committed'、インストールは 1 回目の分だけ。
  it('copies a daemon file, verifies its digest and never removes the source', async () => {
    const h = createHarness();
    const directory = await fs.mkdtemp(
      path.join(os.tmpdir(), 'skill-route-input-'),
    );
    const file = path.join(directory, 'source.zip');
    try {
      await fs.writeFile(file, payload);
      const response = await request(h.app)
        .post('/workspace/config/skills/install')
        .send({
          name: 'demo-skill',
          scope: 'global',
          attemptId: randomUUID(),
          source: { type: 'zip-file', path: file, sha256 },
        });
      expect(response.status).toBe(200);
      await expect(fs.readFile(file)).resolves.toEqual(payload);
      const id = randomUUID();
      const mismatch = await request(h.app)
        .post('/workspace/config/skills/install')
        .send({
          name: 'demo-skill',
          scope: 'global',
          attemptId: id,
          source: { type: 'zip-file', path: file, sha256: '0'.repeat(64) },
        });
      expect(mismatch.body.code).toBe('skill_archive_digest_mismatch');
      const receipt = await request(h.app).get(
        `/workspace/config/skills/install-attempts/${id}`,
      );
      expect(receipt.body.state).toBe('not_committed');
      expect(h.installWorkspaceSkill).toHaveBeenCalledOnce();
    } finally {
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  it.each([
    '/workspace/skills/install',
    '/workspaces/workspace-1/skills/install',
  ])('rejects zip-file on legacy runtime route %s', async (route) => {
    // 【補足】'zip-file' ソースは設定系ルート専用で、従来系ルートでは 400 skill_source_requires_config_route に
    // なることを検証する。
    const h = createHarness();
    const response = await request(h.app)
      .post(route)
      .send({
        name: 'demo-skill',
        scope: 'workspace',
        attemptId: randomUUID(),
        source: { type: 'zip-file', path: '/tmp/source.zip' },
      });
    expect(response.status).toBe(400);
    expect(response.body.code).toBe('skill_source_requires_config_route');
    expect(h.installWorkspaceSkill).not.toHaveBeenCalled();
  });

  // 【補足】Content-Type が octet-stream 以外、または Content-Encoding（gzip 等の圧縮）付きの本文は
  // 415 Unsupported Media Type で拒否し、attemptId を予約しない（受領証の照会で unknown になる）ことを検証する。
  it('validates media and encoding before reserving an attempt', async () => {
    const h = createHarness();
    const id = randomUUID();
    const route = `/workspace/config/skills/install-archive?name=demo-skill&attemptId=${id}`;
    const wrongType = await request(h.app)
      .post(route)
      .type('text/plain')
      .send('ZIP');
    expect(wrongType.status).toBe(415);
    const encoded = await request(h.app)
      .post(route)
      .type('application/octet-stream')
      .set('Content-Encoding', 'gzip')
      .send(payload);
    expect(encoded.status).toBe(415);
    const lookup = await request(h.app).get(
      `/workspace/config/skills/install-attempts/${id}`,
    );
    expect(lookup.body.code).toBe('skill_install_attempt_unknown');
    expect(h.installWorkspaceSkill).not.toHaveBeenCalled();
  });

  // 【補足】ディスクへの確定後に行うランタイムへの反映（activation）が失敗しても、インストール自体は成功（200）として
  // 扱い、activationWarning を応答と受領証の両方に記録することを検証する。
  it('preserves commit when later activation fails', async () => {
    const h = createHarness();
    vi.mocked(
      h.runtime.workspaceService.invalidateWorkspaceSkillsStatus,
    ).mockImplementationOnce(() => {
      throw new Error('activation unavailable');
    });
    const id = randomUUID();
    const response = await request(h.app)
      .post(
        `/workspace/config/skills/install-archive?name=demo-skill&attemptId=${id}`,
      )
      .type('application/octet-stream')
      .send(payload);
    expect(response.status).toBe(200);
    expect(response.body.activationWarning).toBe('activation unavailable');
    const receipt = await request(h.app).get(
      `/workspace/config/skills/install-attempts/${id}`,
    );
    expect(receipt.body).toMatchObject({
      state: 'committed',
      result: { activationWarning: 'activation unavailable' },
    });
  });

  // 【補足】処理時間の上限（単調増加時計 performance.now() で計測、120 秒）を公開直前に確認することを検証する。
  // performance.now を spyOn で 0 → 120_001ms に進め、beforePublish() で時間切れを検出させる。
  // 結果は 408 Request Timeout、受領証は 'not_committed'（skill_install_timeout）で、公開は行われない。
  // 単調時計を使うのは、システム時刻の変更（NTP 補正など）に影響されないため。
  it('checks the monotonic budget immediately before publication', async () => {
    const h = createHarness();
    const now = vi.spyOn(performance, 'now').mockReturnValue(0);
    h.installWorkspaceSkill.mockImplementationOnce(
      async (_ctx, input, options) => {
        now.mockReturnValue(120_001);
        options?.beforePublish?.();
        throw new Error(`unexpected publication of ${input.name}`);
      },
    );
    const id = randomUUID();
    const response = await request(h.app)
      .post(
        `/workspace/config/skills/install-archive?name=demo-skill&attemptId=${id}`,
      )
      .type('application/octet-stream')
      .send(payload);
    expect(response.status).toBe(408);
    const receipt = await request(h.app).get(
      `/workspace/config/skills/install-attempts/${id}`,
    );
    expect(receipt.body).toMatchObject({
      state: 'not_committed',
      error: { code: 'skill_install_timeout' },
    });
  });

  // 【補足】受領証の照会は、その時点の信頼ポリシーで判定することを検証する。最初はフォルダー信頼が無効
  // （＝全フォルダー信頼扱い）で 'committed' を参照できるが、ポリシーでフォルダー信頼を有効化し（信頼済み一覧は空）
  // 入れ替えを開始すると、古いランタイムの trusted がまだ true のままでも 403 になる。
  it('rejects history immediately after configured trust is revoked, even with the old trusted runtime', async () => {
    let folderTrustEnabled = false;
    const h = createHarness(true, false, () => ({
      revision: 'policy',
      folderTrustEnabled,
      ideTrust: undefined,
      trustedFolders: {},
    }));
    const id = randomUUID();
    await request(h.app)
      .post(
        `/workspace/config/skills/install-archive?name=demo-skill&attemptId=${id}`,
      )
      .type('application/octet-stream')
      .send(payload)
      .expect(200);
    const trustedReceipt = await request(h.app)
      .get(`/workspace/config/skills/install-attempts/${id}`)
      .expect(200);
    expect(trustedReceipt.body.state).toBe('committed');
    folderTrustEnabled = true;
    h.workspaceRegistry.beginReplacement(
      h.workspaceRegistry.primaryEntry,
      'revoked',
    );
    expect(h.runtime.trusted).toBe(true);
    const receipt = await request(h.app).get(
      `/workspace/config/skills/install-attempts/${id}`,
    );
    expect(receipt.status).toBe(403);
  });
});
