/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { SessionStartupConfigError } from '@qwen-code/acp-bridge/sessionStartupConfig';
import express, { type RequestHandler } from 'express';
import { request as httpRequest } from 'node:http';
import type { AddressInfo } from 'node:net';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  StandaloneSessionServiceError,
  type ListStandaloneSessionsOptions,
  type StandaloneSessionService,
} from '../conversations/standalone-session-service.js';
import { SystemOverloadedError } from '@qwen-code/acp-bridge/bridgeErrors';
import { sendBridgeError } from '../server/error-response.js';
import { InvalidCursorError } from '../server/session-list.js';
import { registerStandaloneSessionRoutes } from './standalone-sessions.js';

// 【補足】このファイルの役割: ./standalone-sessions.ts の registerStandaloneSessionRoutes() が登録する
// `/standalone/...` REST ルート群（プロジェクトに属さない単独会話＝スタンドアロンセッションの作成・一覧・
// 読み込み・再開・名前変更・エクスポート・アーカイブ・削除など）を検証するテスト。
// - 実処理を担う StandaloneSessionService
//   （packages/cli/src/serve/conversations/standalone-session-service.ts）は vi.fn() の偽物に置き換え、
//   ルート層が行う「入力検証」「サービスへの引数の受け渡し」「エラーの HTTP 変換」「応答の秘匿化（redaction）」
//   「クライアント切断時の後始末」だけを検証する。
// - 多くのテストは supertest で Express アプリへ直接リクエストを送るが、切断（disconnect）を扱うテストは
//   実際にポートで listen し、node:http のリクエストを途中で destroy() して接続断を再現している。

// 【補足】UUID v4 形式の固定セッション ID（ルートは UUID 形式を検証するため、形式として正しい値を使う）。
const sessionId = '11111111-1111-4111-8111-111111111111';

// 【補足】テスト用ハーネス。成功応答を返す偽の StandaloneSessionService、何もしない mutate ミドルウェア
// （本番では変更系ルートの認可ゲート。../auth.ts の createMutationGate()）、ルート登録済みの Express アプリを返す。
// isWorkspaceTrusted を false にすると「信頼されていないワークスペース」としてワークフロー情報の秘匿化を検証できる。
// 引数の `{ ... } = {}` は分割代入＋既定値の構文（Java のオーバーロードの代わりに使われる）。
function createHarness({
  isWorkspaceTrusted = () => true,
}: {
  isWorkspaceTrusted?: () => boolean;
} = {}) {
  const service = {
    getOptions: vi.fn(async () => ({
      v: 1 as const,
      initialized: true,
      current: { authType: 'openai', modelId: 'qwen-test' },
      approvalMode: 'default' as const,
      providers: [],
    })),
    create: vi.fn(async () => ({
      session: {
        sessionId,
        clientId: 'client-1',
        workspaceCwd: '/conversations',
        attached: false,
        sourceType: 'standalone',
      },
      projectlessOutputDirectory: '/conversations/conversation-child',
      workingDirectory: { state: 'ready' as const },
    })),
    list: vi.fn(async (_options: ListStandaloneSessionsOptions = {}) => ({
      sessions: [],
    })),
    get: vi.fn(async () => ({
      sessionId,
      workspaceCwd: '/conversations',
      sourceType: 'standalone',
      context: { kind: 'standalone' as const },
      clientCount: 0,
      hasActivePrompt: false,
      isArchived: false,
    })),
    load: vi.fn(async () => ({ sessionId, action: 'load' })),
    resume: vi.fn(async () => ({ sessionId, action: 'resume' })),
    repairDirectory: vi.fn(async () => ({
      sessionId,
      projectlessOutputDirectory: '/conversations/conversation-child',
      workingDirectory: { state: 'ready' as const },
    })),
    rename: vi.fn(async (_id, displayName: string) => ({
      sessionId,
      displayName,
    })),
    export: vi.fn(async () => ({
      format: 'md' as const,
      filename: 'session.md',
      mimeType: 'text/markdown; charset=utf-8',
      content: '# Session',
    })),
    archive: vi.fn(async () => ({
      archived: [sessionId],
      alreadyArchived: [],
      notFound: [],
      errors: [],
    })),
    unarchive: vi.fn(async () => ({
      unarchived: [sessionId],
      alreadyActive: [],
      notFound: [],
      errors: [],
    })),
    delete: vi.fn(async () => ({
      removed: [sessionId],
      notFound: [],
      errors: [],
      fileCleanupPending: [],
    })),
    cleanupDisconnectedCreate: vi.fn(async () => undefined),
    cleanupDisconnectedRestore: vi.fn(async () => undefined),
  };
  const mutate = vi.fn(() => ((_req, _res, next) => next()) as RequestHandler);
  const app = express();
  app.use(express.json());
  registerStandaloneSessionRoutes(app, {
    service: service as unknown as StandaloneSessionService,
    mutate,
    sendBridgeError,
    isWorkspaceTrusted,
  });
  return { app, service, mutate };
}

describe('standalone session routes', () => {
  beforeEach(() => vi.restoreAllMocks());

  // 【補足】作成時の startupConfig（モデルサービス ID と推論強度）がそのままサービスへ渡されること、
  // および不正・矛盾する指定（空オブジェクト、257 文字の長すぎる ID、旧形式 modelServiceId との併用、
  // 未知フィールド）は 400 invalid_startup_config で拒否され、サービスが呼ばれないことを検証する。
  it('forwards startup selection and rejects malformed or conflicting selection before create', async () => {
    const { app, service } = createHarness();
    const startupConfig = {
      modelServiceId: 'gpt-5.4(openai)',
      reasoningEffort: 'high',
    };
    await request(app)
      .post('/standalone/sessions')
      .send({ sessionId, startupConfig })
      .expect(200);
    expect(service.create).toHaveBeenCalledWith({ sessionId, startupConfig });
    service.create.mockClear();
    for (const body of [
      { sessionId, startupConfig: {} },
      { sessionId, startupConfig: { modelServiceId: 'x'.repeat(257) } },
      { sessionId, startupConfig, modelServiceId: 'legacy' },
      { sessionId, startupConfig: { ...startupConfig, extra: true } },
    ]) {
      const response = await request(app)
        .post('/standalone/sessions')
        .send(body)
        .expect(400);
      expect(response.body.code).toBe('invalid_startup_config');
    }
    expect(service.create).not.toHaveBeenCalled();
  });

  // 【補足】サービスが「この起動設定は確定的に受け付けられない」（SessionStartupConfigError）と判断した場合、
  // 422（Unprocessable Entity）とエラーコード・メッセージを返すことを検証する。
  it('returns 422 for a definite startup selection rejection', async () => {
    const { app, service } = createHarness();
    service.create.mockRejectedValueOnce(
      new SessionStartupConfigError(
        'startup_config_rejected',
        'unsupported effort',
      ),
    );
    const response = await request(app)
      .post('/standalone/sessions')
      .send({
        sessionId,
        startupConfig: { modelServiceId: 'm', reasoningEffort: 'high' },
      })
      .expect(422);
    expect(response.body).toMatchObject({
      code: 'startup_config_rejected',
      error: 'unsupported effort',
    });
  });

  // 【補足】過負荷による受付拒否（SystemOverloadedError）が、503 + Retry-After: 15 秒 + 負荷の詳細
  // （理由・負荷比・イベントループ遅延の p99）付きの応答に変換されることを検証する。
  it('returns 503 system_overloaded with Retry-After 15 for a load refusal', async () => {
    const { app, service } = createHarness();
    service.create.mockRejectedValueOnce(
      new SystemOverloadedError('cpu_load', 2.5, 20),
    );
    const response = await request(app)
      .post('/standalone/sessions')
      .send({ sessionId })
      .expect(503);
    expect(response.headers['retry-after']).toBe('15');
    expect(response.body).toMatchObject({
      code: 'system_overloaded',
      reason: 'cpu_load',
      loadRatio: 2.5,
      eventLoopLagP99Ms: 20,
    });
  });

  // 【補足】load の compactedReplayMode（圧縮済み履歴の再送方式）に不正な値を渡すと 400 になり、
  // サービスが呼ばれないことを検証する。
  it('rejects invalid standalone compacted replay mode', async () => {
    const { app, service } = createHarness();
    const response = await request(app)
      .post(`/standalone/sessions/${sessionId}/load`)
      .send({ compactedReplayMode: 'invalid' });
    expect(response.status).toBe(400);
    expect(response.body.code).toBe('invalid_request');
    expect(service.load).not.toHaveBeenCalled();
  });

  // 【補足】作成オプションの取得が成功すること、およびスタンドアロンはワークスペースに属さないため
  // `cwd` などワークスペース指定のクエリを受け付けず 400 にすることを検証する。
  it('returns session options without accepting workspace inputs', async () => {
    const { app, service } = createHarness();

    const response = await request(app).get('/standalone/session-options');

    expect(response.status).toBe(200);
    expect(response.body).toEqual({
      v: 1,
      initialized: true,
      current: { authType: 'openai', modelId: 'qwen-test' },
      approvalMode: 'default',
      providers: [],
    });
    expect(service.getOptions).toHaveBeenCalledOnce();

    const invalid = await request(app).get(
      '/standalone/session-options?cwd=/tmp',
    );
    expect(invalid.status).toBe(400);
    expect(service.getOptions).toHaveBeenCalledOnce();
  });

  // 【補足】初回プロンプトなしでセッションを作成でき、応答に sourceType: 'standalone' と
  // context.kind: 'standalone' が付与されることを検証する（ルート層が応答を整形している）。
  it('creates a prompt-less standalone session without workspace inputs', async () => {
    const { app, service } = createHarness();

    const response = await request(app)
      .post('/standalone/sessions')
      .send({ sessionId, approvalMode: 'default' });

    expect(response.status).toBe(200);
    expect(service.create).toHaveBeenCalledWith({
      sessionId,
      approvalMode: 'default',
    });
    expect(response.body).toMatchObject({
      sessionId,
      sourceType: 'standalone',
      context: { kind: 'standalone' },
      workingDirectory: { state: 'ready' },
    });
  });

  // 【補足】作成処理がリクエストより長引き、その間にクライアントが切断した場合の後始末を検証する。
  // 手順: 作成を保留させた状態で生の HTTP リクエストを送り → destroy() で接続を切り → サーバー側の接続数が
  // 0 になるのを待ってから作成を完了させる。応答を受け取れなかったクライアント（client-1）だけを detach する
  // cleanupDisconnectedCreate が呼ばれること、かつ 1 回目が失敗（'transient'）しても 1 回だけ再試行して
  // 合計 2 回呼ばれることを確認する。セッション自体は削除しない（他のクライアントが使える）設計。
  it('detaches only the response client when creation outlives the request', async () => {
    const { app, service } = createHarness();
    service.cleanupDisconnectedCreate.mockRejectedValueOnce(
      new Error('transient'),
    );
    let finishCreate!: () => void;
    service.create.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finishCreate = () =>
            resolve({
              session: {
                sessionId,
                clientId: 'client-1',
                workspaceCwd: '/conversations',
                attached: false,
                sourceType: 'standalone',
              },
              projectlessOutputDirectory: '/conversations/conversation-child',
              workingDirectory: { state: 'ready' },
            });
        }),
    );
    // 【補足】ポート 0 を指定すると OS が空きポートを割り当てる。supertest では接続を途中で切る制御が
    // できないため、ここでは実サーバーを起動して node:http で直接リクエストする。
    const server = app.listen(0);
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const { port } = server.address() as AddressInfo;
    const body = JSON.stringify({ sessionId });
    const operation = httpRequest({
      hostname: '127.0.0.1',
      port,
      path: '/standalone/sessions',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(body),
      },
    });
    operation.on('error', () => undefined);
    operation.end(body);
    await vi.waitFor(() => expect(service.create).toHaveBeenCalledOnce());

    operation.destroy();
    await vi.waitFor(async () => {
      const connections = await new Promise<number>((resolve, reject) =>
        server.getConnections((error, count) =>
          error ? reject(error) : resolve(count),
        ),
      );
      expect(connections).toBe(0);
    });
    finishCreate();

    await vi.waitFor(() =>
      expect(service.cleanupDisconnectedCreate).toHaveBeenCalledWith(
        expect.objectContaining({
          session: expect.objectContaining({
            sessionId,
            clientId: 'client-1',
          }),
        }),
      ),
    );
    expect(service.cleanupDisconnectedCreate).toHaveBeenCalledTimes(2);
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  });

  // 【補足】作成リクエストのボディ検証: 未知のフィールド（cwd）、オブジェクトでない JSON（配列）、
  // 未知の承認モードは 400 となり、エラーメッセージに理由が含まれ、サービスが呼ばれないことを検証する。
  it.each([
    [{ sessionId, cwd: '/tmp' }, 'unknown fields'],
    [[], 'JSON object'],
    [{ sessionId, approvalMode: 'unknown' }, 'known approval mode'],
  ])(
    'rejects invalid create bodies before calling the service',
    async (body, message) => {
      const { app, service } = createHarness();

      const response = await request(app)
        .post('/standalone/sessions')
        .send(body);

      expect(response.status).toBe(400);
      expect(response.body.error).toContain(message);
      expect(service.create).not.toHaveBeenCalled();
    },
  );

  // 【補足】指定 ID のセッションがまだ作成中（state: 'creating'）なら、200 ではなく 202（Accepted）を返し、
  // クライアントに「後で再取得すべき」ことを伝えることを検証する。`as never` はモックの戻り値型を
  // 合わせるためのテスト用キャスト。
  it('returns 202 while an exact session id is still creating', async () => {
    const { app, service } = createHarness();
    service.get.mockResolvedValueOnce({
      sessionId,
      state: 'creating',
    } as never);

    const response = await request(app).get(
      `/standalone/sessions/${sessionId}`,
    );

    expect(response.status).toBe(202);
    expect(response.body).toEqual({ sessionId, state: 'creating' });
  });

  // 【補足】一覧のクエリ（cursor、size、archiveState）が型変換（size は数値化）されてサービスに渡ること、
  // 中断用の AbortSignal も渡されること、ワークスペース指定（cwd）は 400 で拒否されることを検証する。
  it('validates and forwards list query options', async () => {
    const { app, service } = createHarness();

    const response = await request(app).get(
      '/standalone/sessions?cursor=next&size=25&archiveState=archived',
    );

    expect(response.status).toBe(200);
    expect(service.list).toHaveBeenCalledWith(
      expect.objectContaining({
        cursor: 'next',
        size: 25,
        archiveState: 'archived',
        signal: expect.any(AbortSignal),
      }),
    );

    const invalid = await request(app).get('/standalone/sessions?cwd=/tmp');
    expect(invalid.status).toBe(400);
    expect(service.list).toHaveBeenCalledOnce();
  });

  it('returns invalid_cursor for an invalid standalone list cursor', async () => {
    const { app, service } = createHarness();
    // The standalone list passes `conversationKind: 'standalone-top-level'`,
    // so its cursor parser reports the metadata kind (see
    // listWorkspaceSessionsByMetadataForResponse).
    //
    // 日本語
    // スタンドアロンの一覧は `conversationKind: 'standalone-top-level'` を渡すので、そのカーソル解析器は
    // メタデータ種別（metadata）のカーソルとしてエラーを報告する
    // （listWorkspaceSessionsByMetadataForResponse を参照）。
    // 【補足】このテストは、サービスが投げた InvalidCursorError が 400 invalid_cursor に変換されることを検証する。
    service.list.mockRejectedValueOnce(
      new InvalidCursorError('invalid', 'metadata'),
    );

    const response = await request(app).get(
      '/standalone/sessions?cursor=invalid',
    );

    expect(response.status).toBe(400);
    expect(response.body).toEqual({
      error: 'Invalid cursor: "invalid" is not a valid metadata cursor',
      code: 'invalid_cursor',
    });
  });

  // 【補足】一覧取得（セッションカタログの走査）の途中でクライアントが切断すると、サービスに渡した
  // AbortSignal が中断状態になることを検証する。無駄なディスク走査を続けないための仕組み。
  // 偽の list は abort イベントが来るまで完了しないようにしてある。
  it('aborts a standalone catalog scan when the request disconnects', async () => {
    const { app, service } = createHarness();
    let listSignal: AbortSignal | undefined;
    service.list.mockImplementationOnce(
      async (options: ListStandaloneSessionsOptions = {}) => {
        listSignal = options.signal;
        await new Promise<void>((resolve) =>
          options.signal?.addEventListener('abort', () => resolve(), {
            once: true,
          }),
        );
        return { sessions: [] };
      },
    );
    const server = app.listen(0);
    await new Promise<void>((resolve) => server.once('listening', resolve));
    const { port } = server.address() as AddressInfo;
    const operation = httpRequest({
      hostname: '127.0.0.1',
      port,
      path: '/standalone/sessions',
      method: 'GET',
    });
    operation.on('error', () => undefined);
    operation.end();
    await vi.waitFor(() => expect(service.list).toHaveBeenCalledOnce());

    operation.destroy();

    await vi.waitFor(() => expect(listSignal?.aborted).toBe(true));
    await new Promise<void>((resolve, reject) =>
      server.close((error) => (error ? reject(error) : resolve())),
    );
  });

  // 【補足】load/resume が復元用オプション（履歴ページサイズ、再送モード、継承履歴の非表示）と
  // X-Qwen-Client-Id ヘッダーのクライアント ID をサービスへ渡すこと、ワークスペース指定（workspaceCwd）は
  // 400 で拒否することを検証する。`service[action]` は action 文字列でメソッドを動的に選ぶ書き方。
  it.each(['load', 'resume'] as const)(
    'accepts only restore options on %s',
    async (action) => {
      const { app, service } = createHarness();

      const response = await request(app)
        .post(`/standalone/sessions/${sessionId}/${action}`)
        .set('X-Qwen-Client-Id', 'client-1')
        .send({
          historyPageSize: 20,
          liveReplayMode: 'summary',
          compactedReplayMode: 'summary',
          hideInheritedHistory: true,
        });

      expect(response.status).toBe(200);
      expect(service[action]).toHaveBeenCalledWith(sessionId, {
        clientId: 'client-1',
        historyPageSize: 20,
        liveReplayMode: 'summary',
        compactedReplayMode: 'summary',
        hideInheritedHistory: true,
      });

      const forbidden = await request(app)
        .post(`/standalone/sessions/${sessionId}/${action}`)
        .send({ workspaceCwd: '/tmp' });
      expect(forbidden.status).toBe(400);
      expect(service[action]).toHaveBeenCalledOnce();
    },
  );

  // 【補足】load/resume がリクエスト切断後に完了した場合も、作成時と同様に cleanupDisconnectedRestore が
  // 復元結果を引数に呼ばれ、1 回目の失敗後に 1 回だけ再試行される（合計 2 回）ことを検証する。
  // attached は load では false、resume では true（resume はクライアントを接続する）という違いを表す。
  it.each([
    ['load', false],
    ['resume', true],
  ] as const)(
    'cleans up a %s restore that finishes after the request disconnects',
    async (action, attached) => {
      const { app, service } = createHarness();
      service.cleanupDisconnectedRestore.mockRejectedValueOnce(
        new Error('transient'),
      );
      let finishRestore!: () => void;
      const restored = {
        sessionId,
        clientId: 'response-client',
        workspaceCwd: '/conversations',
        currentCwd: '/conversations/conversation-child',
        attached,
        sourceType: 'standalone' as const,
        context: { kind: 'standalone' as const },
        projectlessOutputDirectory: '/conversations/conversation-child',
        workingDirectory: { state: 'ready' as const },
        state: {},
      };
      service[action].mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finishRestore = () => resolve(restored as never);
          }),
      );
      const server = app.listen(0);
      await new Promise<void>((resolve) => server.once('listening', resolve));
      const { port } = server.address() as AddressInfo;
      const operation = httpRequest({
        hostname: '127.0.0.1',
        port,
        path: `/standalone/sessions/${sessionId}/${action}`,
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
      });
      operation.on('error', () => undefined);
      operation.end('{}');
      await vi.waitFor(() => expect(service[action]).toHaveBeenCalledOnce());

      operation.destroy();
      await vi.waitFor(async () => {
        const connections = await new Promise<number>((resolve, reject) =>
          server.getConnections((error, count) =>
            error ? reject(error) : resolve(count),
          ),
        );
        expect(connections).toBe(0);
      });
      finishRestore();

      await vi.waitFor(() =>
        expect(service.cleanupDisconnectedRestore).toHaveBeenCalledWith(
          restored,
        ),
      );
      expect(service.cleanupDisconnectedRestore).toHaveBeenCalledTimes(2);
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    },
  );

  // 【補足】再送（replay）イベント内の `_meta.availableSkillDetails`（スキル本文を含む詳細）が応答から除去され、
  // スキル名一覧だけが残ることを検証する。応答サイズ削減と内容の漏洩防止のため
  // （../skill-details-redaction.ts の omitSkillDetailsFromReplayArrays）。
  it('redacts full skill details from standalone restore replay arrays', async () => {
    const { app, service } = createHarness();
    service.load.mockResolvedValueOnce({
      sessionId,
      compactedReplay: [
        {
          id: 1,
          v: 1,
          type: 'session_update',
          data: {
            sessionId,
            update: {
              sessionUpdate: 'available_commands_update',
              availableCommands: [],
              _meta: {
                availableSkills: ['bugfix'],
                availableSkillDetails: [
                  { name: 'bugfix', body: 'full skill body' },
                ],
              },
            },
          },
        },
      ],
    } as never);

    const response = await request(app)
      .post(`/standalone/sessions/${sessionId}/load`)
      .send({});

    expect(response.status).toBe(200);
    expect(response.body.compactedReplay[0].data.update._meta).toEqual({
      availableSkills: ['bugfix'],
    });
    expect(JSON.stringify(response.body)).not.toContain('full skill body');
  });

  // 【補足】ワークスペースが信頼されていない場合、3 種類の再送配列（compactedReplay / liveJournal /
  // lifecycleReplay）すべてから `workflows` コマンドが取り除かれることを検証する
  // （../workflow-session-gate.ts の redactWorkflowsFromReplayArrays）。
  it.each(['load', 'resume'] as const)(
    'redacts workflows from untrusted standalone %s replay arrays',
    async (action) => {
      const { app, service } = createHarness({
        isWorkspaceTrusted: () => false,
      });
      const commandsEvent = {
        id: 1,
        v: 1,
        type: 'session_update',
        data: {
          sessionId,
          update: {
            sessionUpdate: 'available_commands_update',
            availableCommands: [
              { name: 'help', description: 'Help' },
              { name: 'workflows', description: 'Manage workflows' },
            ],
          },
        },
      };
      service[action].mockResolvedValueOnce({
        sessionId,
        compactedReplay: [commandsEvent],
        liveJournal: [commandsEvent],
        lifecycleReplay: [commandsEvent],
      } as never);

      const response = await request(app)
        .post(`/standalone/sessions/${sessionId}/${action}`)
        .send({});

      expect(response.status).toBe(200);
      for (const replayKey of [
        'compactedReplay',
        'liveJournal',
        'lifecycleReplay',
      ] as const) {
        expect(
          response.body[replayKey][0].data.update.availableCommands.map(
            (command: { name: string }) => command.name,
          ),
        ).toEqual(['help']);
      }
    },
  );

  // 【補足】作業ディレクトリの修復（repair-directory）は空ボディでのみ受け付け、余計なフィールド
  // （prompt など）があれば 400 にすることを検証する。
  it('repairs an exact directory only with an empty object body', async () => {
    const { app, service } = createHarness();

    const response = await request(app).post(
      `/standalone/sessions/${sessionId}/repair-directory`,
    );

    expect(response.status).toBe(200);
    expect(service.repairDirectory).toHaveBeenCalledWith(sessionId);

    const invalid = await request(app)
      .post(`/standalone/sessions/${sessionId}/repair-directory`)
      .send({ prompt: 'do not replay' });
    expect(invalid.status).toBe(400);
    expect(service.repairDirectory).toHaveBeenCalledOnce();
  });

  // 【補足】セキュリティ検証: JSON に `__proto__` キー（プロトタイプ汚染攻撃に使われる）が含まれる場合、
  // 黙って取り除いて処理を続けるのではなく、未知フィールドとして 400 で拒否することを確認する。
  // 生の JSON 文字列を送っているのは、JS オブジェクト経由だと `__proto__` がキーとして残らないため。
  it('rejects prototype keys instead of dropping them during body cleanup', async () => {
    const { app, service } = createHarness();

    const response = await request(app)
      .post('/standalone/sessions')
      .set('Content-Type', 'application/json')
      .send(`{"sessionId":"${sessionId}","__proto__":{"cwd":"/tmp"}}`);

    expect(response.status).toBe(400);
    expect(response.body.error).toContain('unknown fields');
    expect(service.create).not.toHaveBeenCalled();
  });

  // 【補足】表示名の変更（PATCH metadata）で、リクエストヘッダーのクライアント ID がサービスへ渡されることを検証する。
  it('renames with the request client identity', async () => {
    const { app, service } = createHarness();

    const response = await request(app)
      .patch(`/standalone/sessions/${sessionId}/metadata`)
      .set('X-Qwen-Client-Id', 'client-1')
      .send({ displayName: 'Named session' });

    expect(response.status).toBe(200);
    expect(service.rename).toHaveBeenCalledWith(
      sessionId,
      'Named session',
      'client-1',
    );
  });

  // 【補足】エクスポートで、サービスが返した MIME タイプとファイル名が Content-Type /
  // Content-Disposition（ダウンロード用ヘッダー）に反映され、本文がそのまま返ることを検証する。
  it('streams an export with the existing renderer metadata', async () => {
    const { app, service } = createHarness();

    const response = await request(app).get(
      `/standalone/sessions/${sessionId}/export?format=md`,
    );

    expect(response.status).toBe(200);
    expect(response.headers['content-type']).toContain('text/markdown');
    expect(response.headers['content-disposition']).toBe(
      'attachment; filename="session.md"',
    );
    expect(response.text).toBe('# Session');
    expect(service.export).toHaveBeenCalledWith(sessionId, 'md');
  });

  // 【補足】一括操作（アーカイブ・アーカイブ解除・削除）が sessionIds 配列をそのまま（重複も含めて）
  // サービスへ渡すこと、空配列は 400 で拒否することを検証する。
  it.each(['archive', 'unarchive', 'delete'] as const)(
    'forwards validated %s batches',
    async (action) => {
      const { app, service } = createHarness();

      const response = await request(app)
        .post(`/standalone/sessions/${action}`)
        .send({ sessionIds: [sessionId, sessionId] });

      expect(response.status).toBe(200);
      expect(service[action]).toHaveBeenCalledWith([sessionId, sessionId]);

      const invalid = await request(app)
        .post(`/standalone/sessions/${action}`)
        .send({ sessionIds: [] });
      expect(invalid.status).toBe(400);
      expect(service[action]).toHaveBeenCalledOnce();
    },
  );

  // 【補足】サービス固有のエラー（StandaloneSessionServiceError）が、共通のエラー直列化処理によって
  // ステータス 409 と error / code / errorKind / retryable / sessionId を持つ応答に変換されることを検証する。
  it('uses the centralized standalone error serializer', async () => {
    const { app, service } = createHarness();
    service.get.mockRejectedValueOnce(
      new StandaloneSessionServiceError(
        'deletion_recovery_compromised',
        sessionId,
        'Deletion recovery is compromised.',
      ),
    );

    const response = await request(app).get(
      `/standalone/sessions/${sessionId}`,
    );

    expect(response.status).toBe(409);
    expect(response.body).toEqual({
      error: 'Deletion recovery is compromised.',
      code: 'deletion_recovery_compromised',
      errorKind: 'deletion_recovery_compromised',
      retryable: false,
      sessionId,
    });
  });
});
