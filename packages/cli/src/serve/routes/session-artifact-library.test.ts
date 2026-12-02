/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: セッションの「成果物ライブラリ（artifact library）」を扱う
// デーモンの HTTP ルート（packages/cli/src/serve/routes/session.ts の registerSessionRoutes() 内で登録）
// の結合寄り単体テスト。対象ルート:
//   - GET  /workspaces/:workspace/artifact-library            （ワークスペース内の全セッション分）
//   - POST /workspaces/:workspace/artifact-library/query      （指定セッション分を一括読み出し）
//   - POST /workspaces/:workspace/artifact-library/delete     （成果物の一括削除。操作者権限が必要）
//   - GET/DELETE /workspaces/:workspace/session/:id/artifact-library[/:artifactId]（単一セッション）
// 稼働中（live）のセッションは ACP ブリッジ（モック）経由、非稼働（cold）のセッションはディスク上の
// トランスクリプト JSONL（一時ディレクトリに実ファイルを作成）から読み書きする。
// 主な検証観点: アーカイブ用バリア（共有/排他）の取得、ライブ所有者の衝突・曖昧さの拒否、
// 信頼・永続化可否・権限のチェック順、読み出しキャッシュ（WorkspaceArtifactCache）の共有と無効化、
// SSE（Server-Sent Events）による逐次配信、同時読み込み数 4、SSE 接続数上限（admission）。
// 関連: packages/cli/src/serve/server/session-artifact-library.ts（読み出し・削除ヘルパー）、
//       packages/cli/src/serve/server/artifact-library-stream.ts（SSE 送信）。
import path from 'node:path';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import type { Server } from 'node:http';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import express from 'express';
import request from 'supertest';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SessionService } from '@qwen-code/qwen-code-core/services/sessionService.js';
import {
  SessionNotFoundError,
  type AcpSessionBridge,
} from '../acp-session-bridge.js';
import { createMutationGate } from '../auth.js';
import {
  createWorkspaceRegistry,
  createWorkspaceGenerationGuard,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import { SessionArchiveCoordinator } from '../server/session-archive.js';
import { sendBridgeError } from '../server/error-response.js';
import { ConversationRuntimeActivityGate } from '../conversations/conversation-runtime-activity.js';
import { registerSessionRoutes } from './session.js';
import { WorkspaceArtifactCache } from '../server/workspace-artifact-cache.js';
import { ArtifactLibraryStream } from '../server/artifact-library-stream.js';
import {
  resolveSseAdmissionCaps,
  type SseAdmissionCaps,
} from '../daemon-status.js';
import { countSseStream, getSseOccupancy } from '../sse-occupancy.js';
import type { WorkspaceSessionArtifactsEnvelope } from '../server/session-artifact-library.js';

// 【補足】内部ワークスペース（live-conversation）のセッション存在確認に使われる
// readLoadableLiveConversationMetadata を、常に「読み込み可能（空のメタデータ）」と答えるようにする。
// 他のエクスポートは本物のまま使う部分モック。
vi.mock('../../runtime/live-session-source.js', async (original) => ({
  ...(await original<typeof import('../../runtime/live-session-source.js')>()),
  readLoadableLiveConversationMetadata: vi.fn(async () => ({})),
}));

// 【補足】テスト対象のセッション ID と、単一セッション用ルートのパス。
const id = '550e8400-e29b-41d4-a716-446655440000';
const route = `/workspaces/primary/session/${id}/artifact-library`;
// 【補足】ワークスペースランタイムのテスト用ファクトリ。
// live=true ならブリッジがこのセッションを稼働中として報告する（getSessionSummary が成功し、
// listWorkspaceSessions に含まれる）。live=false なら SessionNotFoundError を投げ、
// ルートはディスク上の記録（cold 経路）へ進む。成果物の取得・削除は空の結果を返すモック。
function runtime(workspaceId = 'primary', live = true): WorkspaceRuntime {
  return {
    workspaceId,
    workspaceCwd: path.resolve('/workspace', workspaceId),
    sessionRuntimeBaseDir: path.resolve('/runtime', workspaceId),
    primary: workspaceId === 'primary',
    trusted: true,
    bridge: {
      getSessionSummary: vi.fn((sessionId: string) => {
        if (!live) throw new SessionNotFoundError(sessionId);
        return {
          sessionId,
          createdAt: '2026-10-26T00:00:00Z',
          displayName: 'Live task',
        };
      }),
      getSessionArtifacts: vi.fn(async () => ({
        v: 1,
        sessionId: id,
        artifacts: [],
      })),
      listWorkspaceSessions: vi.fn(() => (live ? [{ sessionId: id }] : [])),
      removeSessionArtifactForWorkspaceOwner: vi.fn(async () => ({
        v: 1,
        sessionId: id,
        changes: [],
      })),
    } as unknown as AcpSessionBridge,
  } as WorkspaceRuntime;
}
// 【補足】express アプリにセッションルートを登録するヘルパー。
// - persistence: 成果物の永続化が使えるか（false なら全操作が 409 artifact_library_unavailable）
// - authorized: trustedLoopbackMode を切り替え、削除などの変更操作に必要な操作者権限の有無を模擬する
//   （false だと mutate ゲートが 401 を返す）
// - caps: SSE 接続数の受付上限（admission caps）
// 実物の SessionArchiveCoordinator（アーカイブ用バリア）と ConversationRuntimeActivityGate
// （内部ランタイムの活動ゲート）を返し、テストからスパイ・操作できるようにする。
function setup(
  runtimes = [runtime()],
  persistence = true,
  authorized = true,
  caps?: SseAdmissionCaps,
) {
  const app = express();
  app.use(express.json());
  const registry = createWorkspaceRegistry(runtimes);
  const coordinator = new SessionArchiveCoordinator();
  const activity = new ConversationRuntimeActivityGate();
  registerSessionRoutes(app, {
    boundWorkspace: registry.primary.workspaceCwd,
    bridge: registry.primary.bridge,
    workspaceRegistry: registry,
    archiveCoordinator: coordinator,
    conversationRuntimeActivity: activity,
    mutate: createMutationGate({
      tokenConfigured: false,
      requireAuth: false,
      trustedLoopbackMode: authorized,
    }),
    sendBridgeError,
    sessionShellCommandEnabled: true,
    sessionArtifactsPersistenceAvailable: persistence,
    languageCodes: ['en'],
    sseAdmissionCaps: caps,
  });
  return { app, registry, coordinator, activity };
}
// 【補足】vi.spyOn で差し替えたプロトタイプメソッドをテストごとに元へ戻す。
afterEach(() => vi.restoreAllMocks());

const collectionRoute = '/workspaces/primary/artifact-library';
const secondId = '550e8400-e29b-41d4-a716-446655440001';

// 【補足】ワークスペース単位の一括ルート（GET 全件 / POST query / POST delete）のテスト群。
describe('workspace artifact collection routes', () => {
  // 【補足】稼働中セッションの成果物を、クライアント ID なしで繰り返し読めることを検証する。
  // 大文字小文字違いの同じ UUID は 1 件に重複排除され、応答は no-store（キャッシュ禁止）で、
  // セッション属性（作成日時・表示名・状態・起動元）が付与される。読み出しは毎回ブリッジに
  // 問い合わせ（ライブはキャッシュしない）、アーカイブ用の共有バリア（runSharedMany）下で行われる。
  it('reads live artifacts repeatedly without a client identity and deduplicates IDs', async () => {
    const owner = runtime();
    const { app, coordinator } = setup([owner]);
    const shared = vi.spyOn(coordinator, 'runSharedMany');
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await request(app)
        .post(`${collectionRoute}/query`)
        .send({ sessionIds: [id, id.toUpperCase()] });
      expect(response.status).toBe(200);
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.body).toEqual({
        v: 1,
        sessions: [
          {
            v: 1,
            sessionId: id,
            artifacts: [],
            session: {
              createdAt: '2026-10-26T00:00:00Z',
              displayName: 'Live task',
              archiveState: 'active',
              sourceType: 'default',
            },
          },
        ],
        errors: [],
      });
    }
    expect(owner.bridge.getSessionArtifacts).toHaveBeenCalledTimes(2);
    expect(owner.bridge.getSessionArtifacts).toHaveBeenCalledWith(id);
    expect(shared).toHaveBeenCalledWith([id], expect.any(Function));
  });

  // 【補足】一括削除の結果が (sessionId, artifactId) の組ごとに返ること。
  // 重複指定の 'a' は 1 回だけ削除され、警告（永続化失敗など）はその組の結果に保持される。
  // 2 回目の呼び出し（'b'）はセッション消失で 404 となり、その組だけがエラーになる。
  // 削除はセッション単位の排他バリア（runExclusiveMany）下で 1 回だけ実行される。
  it('returns per-pair mutation warnings and does not repeat duplicate removals', async () => {
    const owner = runtime();
    vi.mocked(owner.bridge.removeSessionArtifactForWorkspaceOwner)
      .mockResolvedValueOnce({
        v: 1,
        sessionId: id,
        changes: [],
        warnings: ['persistence failed; registration kept'],
      })
      .mockRejectedValueOnce(new SessionNotFoundError(id));
    const { app, coordinator } = setup([owner]);
    const exclusive = vi.spyOn(coordinator, 'runExclusiveMany');
    const response = await request(app)
      .post(`${collectionRoute}/delete`)
      .send({
        artifacts: [
          { sessionId: id, artifactId: 'a' },
          { sessionId: id, artifactId: 'a' },
          { sessionId: id, artifactId: 'b' },
        ],
      });
    expect(response.status).toBe(200);
    expect(response.body.results).toEqual([
      {
        v: 1,
        sessionId: id,
        artifactId: 'a',
        changes: [],
        warnings: ['persistence failed; registration kept'],
      },
      {
        sessionId: id,
        artifactId: 'b',
        error: expect.objectContaining({
          status: 404,
          code: 'session_not_found',
        }),
      },
    ]);
    expect(
      owner.bridge.removeSessionArtifactForWorkspaceOwner,
    ).toHaveBeenCalledTimes(2);
    expect(exclusive).toHaveBeenCalledOnce();
  });

  // 【補足】不正なボディ（必須欠落・空配列・未知キー・101 件超過・空白だけの ID・
  // delete に sessionIds を渡す・artifactId 欠落/空文字）を 400 で拒否し、
  // ブリッジに一切触れないことを確認する。
  it.each([
    ['query', {}],
    ['query', { sessionIds: [] }],
    ['query', { sessionIds: [id], extra: true }],
    ['query', { sessionIds: Array(101).fill(id) }],
    ['query', { sessionIds: [' '] }],
    ['delete', { sessionIds: [id] }],
    ['delete', { artifacts: [] }],
    ['delete', { artifacts: [{ sessionId: id }] }],
    ['delete', { artifacts: [{ sessionId: id, artifactId: '' }] }],
  ])('rejects malformed %s bodies', async (operation, body) => {
    const owner = runtime();
    const { app } = setup([owner]);
    expect(
      (await request(app).post(`${collectionRoute}/${operation}`).send(body))
        .status,
    ).toBe(400);
    expect(owner.bridge.getSessionArtifacts).not.toHaveBeenCalled();
    expect(
      owner.bridge.removeSessionArtifactForWorkspaceOwner,
    ).not.toHaveBeenCalled();
  });

  // 【補足】一括削除は変更操作なので、操作者権限が無ければ 401 で拒否されること。
  it('requires operator authority for batch removal', async () => {
    const owner = runtime();
    const { app } = setup([owner], true, false);
    const response = await request(app)
      .post(`${collectionRoute}/delete`)
      .send({ artifacts: [{ sessionId: id, artifactId: 'a' }] });
    expect(response.status).toBe(401);
    expect(
      owner.bridge.removeSessionArtifactForWorkspaceOwner,
    ).not.toHaveBeenCalled();
  });

  it.each(['query', 'delete'])(
    // 【補足】セッションが別ワークスペース（other）で稼働中の場合、選択したワークスペースの
    // ディスク（getMaintainableSessionLocation）を見る前に 409 session_workspace_conflict を
    // そのセッションのメンバーエラーとして返すこと（全体は 200）。他ワークスペースの所有物を触らない保証。
    'rejects a foreign live owner in %s before accessing storage',
    async (operation) => {
      const selected = runtime('primary', false);
      const owner = runtime('other');
      const { app } = setup([selected, owner]);
      const location = vi.spyOn(
        SessionService.prototype,
        'getMaintainableSessionLocation',
      );
      const response = await request(app)
        .post(`${collectionRoute}/${operation}`)
        .send(
          operation === 'query'
            ? { sessionIds: [id] }
            : { artifacts: [{ sessionId: id, artifactId: 'a' }] },
        );
      expect(response.status).toBe(200);
      const error =
        operation === 'query'
          ? response.body.errors[0]
          : response.body.results[0].error;
      expect(error).toMatchObject({
        status: 409,
        code: 'session_workspace_conflict',
      });
      expect(location).not.toHaveBeenCalled();
      expect(
        owner.bridge.removeSessionArtifactForWorkspaceOwner,
      ).not.toHaveBeenCalled();
    },
  );

  // 【補足】未信頼ワークスペースは 403、未知のワークスペースは 200 以外で拒否され、
  // セッションの列挙（discovery）に進まないこと。
  it('rejects untrusted and unavailable workspaces before discovery', async () => {
    const owner = { ...runtime(), trusted: false };
    const { app } = setup([owner]);
    expect((await request(app).get(collectionRoute)).status).toBe(403);
    expect(owner.bridge.listWorkspaceSessions).not.toHaveBeenCalled();
    expect(
      (await request(app).get('/workspaces/unknown/artifact-library')).status,
    ).not.toBe(200);
  });

  // 【補足】成果物の永続化が無効なデーモンでは、全件・query・delete のいずれも
  // 409 artifact_library_unavailable を返し、列挙も行わないこと。
  it('rejects all collection operations when persistence is disabled', async () => {
    const owner = runtime();
    const { app } = setup([owner], false);
    const responses = [
      await request(app).get(collectionRoute),
      await request(app)
        .post(`${collectionRoute}/query`)
        .send({ sessionIds: [id] }),
      await request(app)
        .post(`${collectionRoute}/delete`)
        .send({ artifacts: [{ sessionId: id, artifactId: 'a' }] }),
    ];
    for (const response of responses) {
      expect(response.status).toBe(409);
      expect(response.body.code).toBe('artifact_library_unavailable');
    }
    expect(owner.bridge.listWorkspaceSessions).not.toHaveBeenCalled();
  });

  // 【補足】cold（非稼働）セッションの読み出しキャッシュ（WorkspaceArtifactCache）の総合テスト。
  // 実ファイルとして、アクティブなセッション id（成果物 3 件）とアーカイブ済み secondId（0 件）の
  // スナップショット記録（session_artifact_snapshot）を chats/ と chats/archive/ に書く。
  // readSessionArtifactSnapshot の呼び出し回数（＝ディスク読み込み回数）で次を確認する:
  //   1. 単一ルートを 2 回 → 読み込み 1 回（2 回目はキャッシュ）
  //   2. 全件・query でも同じキャッシュを共有し、未知の ID は 404 のメンバーエラー
  //   3. アーカイブ済みセッションも単一ルートで読める（読み込み 2 回目）
  //   4. 読み込み中にセッションが稼働状態へ遷移する競合でも、キャッシュに入るのは永続化済みの記録だけ
  //   5. 一括削除（バルク削除は 1 回）後はキャッシュが無効化され、残り 1 件が見える
  //   6. 単一削除後も同様に無効化され、空になる
  it('shares cold projections across single, full and batch queries and refreshes after removal', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-library-batch-'));
    try {
      const owner = {
        ...runtime('primary', false),
        workspaceCwd: dir,
        sessionRuntimeBaseDir: path.join(dir, 'runtime'),
      };
      const storage = new Storage(dir, owner.sessionRuntimeBaseDir);
      const chats = path.join(storage.getProjectDir(), 'chats');
      await fs.mkdir(path.join(chats, 'archive'), { recursive: true });
      const artifact = (sessionId: string, artifactId: string) => ({
        id: artifactId,
        title: artifactId,
        kind: 'link',
        storage: 'external_url',
        url: `https://example.com/${artifactId}`,
        source: 'client',
        status: 'available',
        retention: 'restorable',
        clientRetained: false,
        createdAt: '2026-10-26T00:00:00Z',
        updatedAt: '2026-10-26T00:00:00Z',
      });
      // Use the same stable identities as real registrations.
      // 実際の登録時と同じ安定 ID（stable identity）を使う。
      // 【補足】stableSessionArtifactId はセッション ID と URL から決定的に成果物 ID を作る。
      // 削除リクエストで指定する ID と記録上の ID を一致させるために必要。
      const { stableSessionArtifactId } = await import(
        '@qwen-code/qwen-code-core/services/session-artifact-persistence.js'
      );
      const ids = ['a', 'b', 'c'].map((name) =>
        stableSessionArtifactId(id, `url:https://example.com/${name}`),
      );
      for (const sessionId of [id, secondId]) {
        const artifacts =
          sessionId === id
            ? ['a', 'b', 'c'].map((name, index) => ({
                ...artifact(sessionId, name),
                id: ids[index],
              }))
            : [];
        const record = {
          uuid: `snapshot-${sessionId}`,
          parentUuid: null,
          sessionId,
          cwd: dir,
          timestamp: '2026-10-26T00:00:00Z',
          version: '0.26.1',
          type: 'system',
          subtype: 'session_artifact_snapshot',
          systemPayload: {
            v: 2,
            sessionId,
            sequence: 0,
            recordedAt: '2026-10-26T00:00:00Z',
            artifacts,
            tombstonedIds: [],
            stickyEphemeralIds: [],
          },
        };
        await fs.writeFile(
          path.join(
            chats,
            sessionId === secondId ? 'archive' : '',
            `${sessionId}.jsonl`,
          ),
          `${JSON.stringify(record)}\n`,
        );
      }
      const { app } = setup([owner]);
      const read = vi.spyOn(
        SessionService.prototype,
        'readSessionArtifactSnapshot',
      );
      const bulkRemove = vi.spyOn(
        SessionService.prototype,
        'removeSessionArtifactsForLibrary',
      );
      for (let attempt = 0; attempt < 2; attempt++) {
        const single = await request(app).get(route);
        expect(single.status).toBe(200);
        expect(single.body.artifacts).toHaveLength(3);
      }
      expect(read).toHaveBeenCalledOnce();
      for (let attempt = 0; attempt < 2; attempt++) {
        const response = await request(app).get(collectionRoute);
        expect(response.status).toBe(200);
        expect(response.body.errors).toEqual([]);
        expect(response.body.sessions).toHaveLength(2);
        expect(
          response.body.sessions.find(
            (item: { sessionId: string }) => item.sessionId === id,
          ).artifacts,
        ).toHaveLength(3);
      }
      const batch = await request(app)
        .post(`${collectionRoute}/query`)
        .send({ sessionIds: [id, secondId, 'missing'] });
      expect(batch.body.sessions).toHaveLength(2);
      expect(batch.body.errors).toEqual([
        expect.objectContaining({ sessionId: 'missing', status: 404 }),
      ]);
      const archivedSingle = await request(app).get(
        `/workspaces/primary/session/${secondId}/artifact-library`,
      );
      expect(archivedSingle.status).toBe(200);
      expect(archivedSingle.body.artifacts).toEqual([]);
      expect(read).toHaveBeenCalledTimes(2);
      // Loading can overlap a cold read: only durable records may enter its cache.
      // セッションの読み込み（稼働化）が cold 読み出しと重なることがある。キャッシュに入れてよいのは
      // 永続化済みの記録だけである。
      // 【補足】getSessionSummary の戻り値を「稼働中」→「2 回だけ未検出、その後稼働中」→「常に未検出」と
      // 切り替え、ライブ/cold の判定が途中で揺れても結果（成果物 3 件）が正しく、
      // ディスク読み込みが 1 回しか増えないことを確認している。
      vi.mocked(owner.bridge.getSessionSummary).mockReturnValue({
        sessionId: id,
      } as never);
      await request(app)
        .post(`${collectionRoute}/query`)
        .send({ sessionIds: [id] });
      vi.mocked(owner.bridge.getSessionSummary)
        .mockImplementationOnce(() => {
          throw new SessionNotFoundError(id);
        })
        .mockImplementationOnce(() => {
          throw new SessionNotFoundError(id);
        })
        .mockReturnValue({ sessionId: id } as never);
      const racingRead = await request(app)
        .post(`${collectionRoute}/query`)
        .send({ sessionIds: [id] });
      expect(racingRead.body.sessions[0].artifacts).toHaveLength(3);
      vi.mocked(owner.bridge.getSessionSummary).mockImplementation(() => {
        throw new SessionNotFoundError(id);
      });
      expect(
        (
          await request(app)
            .post(`${collectionRoute}/query`)
            .send({ sessionIds: [id] })
        ).body.sessions[0].artifacts,
      ).toHaveLength(3);
      expect(read).toHaveBeenCalledTimes(3);
      const deletion = await request(app)
        .post(`${collectionRoute}/delete`)
        .send({
          artifacts: ids
            .slice(0, 2)
            .map((artifactId) => ({ sessionId: id, artifactId })),
        });
      expect(deletion.status).toBe(200);
      expect(deletion.body.results).toHaveLength(2);
      expect(
        deletion.body.results.every(
          (item: { changes: unknown[] }) => item.changes?.length === 1,
        ),
      ).toBe(true);
      expect(bulkRemove).toHaveBeenCalledOnce();
      const afterBatchSingle = await request(app).get(route);
      expect(afterBatchSingle.status).toBe(200);
      expect(afterBatchSingle.body.artifacts).toHaveLength(1);
      const refreshed = await request(app).get(collectionRoute);
      expect(refreshed.body.errors).toEqual([]);
      expect(
        refreshed.body.sessions
          .find((item: { sessionId: string }) => item.sessionId === id)
          .artifacts.map((item: { id: string }) => item.id),
      ).toEqual([ids[2]]);
      expect(read).toHaveBeenCalledTimes(4);
      const single = await request(app).delete(`${route}/${ids[2]}`);
      expect(single.status).toBe(200);
      const afterSingleGet = await request(app).get(route);
      expect(afterSingleGet.status).toBe(200);
      expect(afterSingleGet.body.artifacts).toEqual([]);
      const afterSingle = await request(app)
        .post(`${collectionRoute}/query`)
        .send({ sessionIds: [id] });
      expect(afterSingle.body.sessions[0].artifacts).toEqual([]);
      expect(read).toHaveBeenCalledTimes(5);
    } finally {
      await fs.rm(dir, { recursive: true, force: true });
    }
  });
});

// 【補足】単一セッション用ルート（GET 読み出し / DELETE 成果物削除）のテスト群。
describe('workspace artifact library routes', () => {
  // 【補足】稼働中セッションの成果物を、クライアント ID なしで共有バリア下で読み、no-store で返すこと。
  it('reads live artifacts without a client identity under the shared barrier', async () => {
    const owner = runtime();
    const { app, coordinator } = setup([owner]);
    const shared = vi.spyOn(coordinator, 'runSharedMany');
    const res = await request(app).get(route);
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(owner.bridge.getSessionArtifacts).toHaveBeenCalledWith(id);
    expect(shared).toHaveBeenCalledWith([id], expect.any(Function));
  });
  // 【補足】稼働していないアーカイブ済みセッションでも、ディスクのスナップショットから読み出せること。
  // 応答には成果物数の上限（limits.maxArtifacts = 200）と、セッション一覧項目から組み立てた
  // セッション属性（表示名は最初のプロンプト、状態 archived、起動元 sourceType/sourceId）が含まれ、
  // ブリッジには問い合わせない。
  it('reads an archived library without a live session and reports the live limit', async () => {
    const owner = runtime('primary', false);
    const { app } = setup([owner]);
    vi.spyOn(
      SessionService.prototype,
      'getMaintainableSessionLocation',
    ).mockResolvedValue('archived');
    vi.spyOn(
      SessionService.prototype,
      'readSessionArtifactSnapshot',
    ).mockResolvedValue({
      v: 2,
      sessionId: id,
      sequence: 0,
      artifacts: [],
      tombstonedIds: [],
      stickyEphemeralIds: [],
      warnings: [],
    });
    vi.spyOn(SessionService.prototype, 'getSessionListItem').mockResolvedValue({
      sessionId: id,
      cwd: owner.workspaceCwd,
      startTime: '2020-01-01T00:00:00Z',
      mtime: 0,
      prompt: 'Archived task',
      filePath: 'archived.jsonl',
      sourceType: 'resource_inspection',
      sourceId: 'inspection-1',
      isArchived: true,
    });
    const res = await request(app).get(route);
    expect(res.status).toBe(200);
    expect(res.body.artifacts).toEqual([]);
    expect(res.body.limits.maxArtifacts).toBe(200);
    expect(res.body.session).toEqual({
      displayName: 'Archived task',
      createdAt: '2020-01-01T00:00:00Z',
      archiveState: 'archived',
      sourceType: 'resource_inspection',
      sourceId: 'inspection-1',
    });
    expect(owner.bridge.getSessionArtifacts).not.toHaveBeenCalled();
  });

  // 【補足】稼働中セッションの成果物削除は、ワークスペース所有者としてブリッジ経由で行い、
  // 排他バリア（runExclusiveMany）下で実行されること。
  it('removes as the workspace owner under the exclusive barrier', async () => {
    const owner = runtime();
    const { app, coordinator } = setup([owner]);
    const exclusive = vi.spyOn(coordinator, 'runExclusiveMany');
    const res = await request(app).delete(`${route}/artifact-1`);
    expect(res.status).toBe(200);
    expect(
      owner.bridge.removeSessionArtifactForWorkspaceOwner,
    ).toHaveBeenCalledWith(id, 'artifact-1');
    expect(exclusive).toHaveBeenCalledWith([id], expect.any(Function));
  });
  // 【補足】操作者権限が無い場合、単一削除も 401 で拒否されること。
  it('requires operator authority before owner deletion', async () => {
    const owner = runtime();
    const { app } = setup([owner], true, false);
    expect((await request(app).delete(`${route}/artifact-1`)).status).toBe(401);
    expect(
      owner.bridge.removeSessionArtifactForWorkspaceOwner,
    ).not.toHaveBeenCalled();
  });
  it.each(['get', 'delete'] as const)(
    // 【補足】永続化が使えない場合、単一の GET/DELETE も 409 で拒否され、ブリッジに触れないこと。
    'rejects %s when persistence is unavailable',
    async (method) => {
      const owner = runtime();
      const { app } = setup([owner], false);
      const res = await request(app)[method](
        method === 'get' ? route : `${route}/artifact-1`,
      );
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('artifact_library_unavailable');
      expect(owner.bridge.getSessionArtifacts).not.toHaveBeenCalled();
      expect(
        owner.bridge.removeSessionArtifactForWorkspaceOwner,
      ).not.toHaveBeenCalled();
    },
  );
  it.each(['get', 'delete'] as const)(
    // 【補足】同じセッションが 2 つのワークスペースで稼働中と報告される（所有者が曖昧）場合は、
    // どちらの所有物とも決められないため 500 ambiguous_session_owner で拒否すること。
    'rejects ambiguous live ownership for %s',
    async (method) => {
      const a = runtime();
      const b = runtime('other');
      const { app } = setup([a, b]);
      const res = await request(app)[method](
        method === 'get' ? route : `${route}/artifact-1`,
      );
      expect(res.status).toBe(500);
      expect(res.body.code).toBe('ambiguous_session_owner');
      expect(a.bridge.getSessionArtifacts).not.toHaveBeenCalled();
      expect(
        a.bridge.removeSessionArtifactForWorkspaceOwner,
      ).not.toHaveBeenCalled();
    },
  );
  it.each(['get', 'delete'] as const)(
    // 【補足】別ワークスペースで稼働中のセッションに対しては、cold ストレージ
    // （getMaintainableSessionLocation）を見る前に 409 session_workspace_conflict で拒否すること。
    'rejects a different live owner before %s touches cold storage',
    async (method) => {
      const selected = runtime('primary', false);
      const { app } = setup([selected, runtime('other')]);
      const location = vi
        .spyOn(SessionService.prototype, 'getMaintainableSessionLocation')
        .mockResolvedValue('active');
      const res = await request(app)[method](
        method === 'get' ? route : `${route}/artifact-1`,
      );
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('session_workspace_conflict');
      expect(location).not.toHaveBeenCalled();
    },
  );
  // 【補足】ライブ所有者の解決結果が unavailable（ランタイムが利用不可）なら 503 を返すこと。
  it('rejects an unavailable owner', async () => {
    const { app, registry } = setup();
    vi.spyOn(registry, 'resolveLiveSessionOwner').mockReturnValue({
      kind: 'unavailable',
    });
    const res = await request(app).get(route);
    expect(res.status).toBe(503);
  });
  // 【補足】未信頼ワークスペースでは削除前に 403 で拒否すること。
  it('rejects an untrusted workspace before owner deletion', async () => {
    const owner = { ...runtime(), trusted: false };
    const { app } = setup([owner]);
    expect((await request(app).delete(`${route}/artifact-1`)).status).toBe(403);
    expect(
      owner.bridge.removeSessionArtifactForWorkspaceOwner,
    ).not.toHaveBeenCalled();
  });
  it.each(['active', 'archived'] as const)(
    // 【補足】cold セッションの削除では、アクティブなら書き込みリース（writer lease）、アーカイブ済みなら
    // 保守リース（maintenance lease）を取得してファイルを排他する。削除処理が例外で失敗（500）しても、
    // 正しい種類のリースだけを取得し、そのリースが必ず 1 回解放されること（ロックの取りこぼし防止）。
    'releases the correct %s lease when a cold mutation fails',
    async (state) => {
      const { app } = setup([runtime('primary', false)]);
      vi.spyOn(
        SessionService.prototype,
        'getMaintainableSessionLocation',
      ).mockResolvedValue(state);
      const lease = {
        release: vi.fn(async () => {}),
        assertOwnedAndUnchanged: vi.fn(async () => {}),
      };
      const writer = vi
        .spyOn(SessionService.prototype, 'acquireSessionWriterLease')
        .mockResolvedValue(lease as never);
      const maintenance = vi
        .spyOn(SessionService.prototype, 'acquireSessionMaintenanceLease')
        .mockResolvedValue(lease as never);
      vi.spyOn(
        SessionService.prototype,
        'removeSessionArtifactForLibrary',
      ).mockRejectedValue(new Error('write failed'));
      expect((await request(app).delete(`${route}/artifact-1`)).status).toBe(
        500,
      );
      expect(state === 'active' ? writer : maintenance).toHaveBeenCalledOnce();
      expect(state === 'active' ? maintenance : writer).not.toHaveBeenCalled();
      expect(lease.release).toHaveBeenCalledOnce();
    },
  );
  // 【補足】存在しない成果物の cold 削除は冪等（idempotent）に 200 を返し、実際には何も変わって
  // いないので changes は空であること（変更を捏造しない）。リースも解放される。
  it('returns no fabricated changes for an idempotent cold deletion', async () => {
    const { app } = setup([runtime('primary', false)]);
    vi.spyOn(
      SessionService.prototype,
      'getMaintainableSessionLocation',
    ).mockResolvedValue('archived');
    const lease = {
      release: vi.fn(async () => {}),
      assertOwnedAndUnchanged: vi.fn(async () => {}),
    };
    vi.spyOn(
      SessionService.prototype,
      'acquireSessionMaintenanceLease',
    ).mockResolvedValue(lease as never);
    vi.spyOn(
      SessionService.prototype,
      'removeSessionArtifactForLibrary',
    ).mockResolvedValue(false);
    const res = await request(app).delete(`${route}/absent`);
    expect(res.status).toBe(200);
    expect(res.body.changes).toEqual([]);
    expect(lease.release).toHaveBeenCalledOnce();
  });
  it.each(['get', 'delete'] as const)(
    // 【補足】ディスク上にセッション記録（journal）が無い場合は 404 session_not_found を返し、
    // スナップショットの読み込みを試みないこと。
    'returns 404 for an absent or empty journal on %s',
    async (method) => {
      const { app } = setup([runtime('primary', false)]);
      vi.spyOn(
        SessionService.prototype,
        'getMaintainableSessionLocation',
      ).mockResolvedValue(undefined);
      const read = vi.spyOn(
        SessionService.prototype,
        'readSessionArtifactSnapshot',
      );
      const res = await request(app)[method](
        method === 'get' ? route : `${route}/artifact-1`,
      );
      expect(res.status).toBe(404);
      expect(res.body.code).toBe('session_not_found');
      expect(read).not.toHaveBeenCalled();
    },
  );

  // 【補足】ライブ削除でブリッジが警告付き・変更なしの結果を返したら、その警告をそのまま返し、
  // changes を捏造しないこと。
  it('preserves the live removal warning result without fabricating a change', async () => {
    const owner = runtime();
    vi.mocked(
      owner.bridge.removeSessionArtifactForWorkspaceOwner,
    ).mockResolvedValue({
      v: 1,
      sessionId: id,
      changes: [],
      warnings: ['artifact removal not persisted; live artifact kept'],
    });
    const { app } = setup([owner]);
    const res = await request(app).delete(`${route}/artifact-1`);
    expect(res.status).toBe(200);
    expect(res.body.changes).toEqual([]);
    expect(res.body.warnings).toEqual([
      'artifact removal not persisted; live artifact kept',
    ]);
  });

  // 【補足】内部ランタイム（provenance: 'live-conversation'）では、活動ゲートが封鎖
  // （sealAndWait。デーモン停止中の drain）された後の削除を 503 daemon_draining で拒否すること。
  it('rejects an internal runtime after its activity gate is sealed', async () => {
    const owner = { ...runtime(), provenance: 'live-conversation' as const };
    const { app, activity } = setup([owner]);
    vi.spyOn(SessionService.prototype, 'getSessionLocation').mockResolvedValue(
      'active',
    );
    await activity.sealAndWait();
    const res = await request(app).delete(`${route}/artifact-1`);
    expect(res.status).toBe(503);
    expect(res.body.code).toBe('daemon_draining');
    expect(
      owner.bridge.removeSessionArtifactForWorkspaceOwner,
    ).not.toHaveBeenCalled();
  });
  // 【補足】すでに受け付けた削除が実行中の間は、活動ゲートの封鎖（drain）が完了しないこと。
  // 手順: 1) 削除をブリッジ内で保留 2) sealAndWait() を開始 3) まだ drained=false を確認
  //       4) 削除を完了させる 5) 応答 200 の後に drain が完了することを確認する。
  // 実行中の処理を途中で打ち切らずに停止するための保証。
  it('holds the internal activity gate until an admitted deletion completes', async () => {
    const owner = { ...runtime(), provenance: 'live-conversation' as const };
    const { app, activity } = setup([owner]);
    vi.spyOn(SessionService.prototype, 'getSessionLocation').mockResolvedValue(
      'active',
    );
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    vi.mocked(
      owner.bridge.removeSessionArtifactForWorkspaceOwner,
    ).mockImplementation(async () => {
      await pending;
      return { v: 1, sessionId: id, changes: [] };
    });
    const response = request(app)
      .delete(`${route}/artifact-1`)
      .then((res) => res);
    try {
      await vi.waitFor(() =>
        expect(
          owner.bridge.removeSessionArtifactForWorkspaceOwner,
        ).toHaveBeenCalledOnce(),
      );
      let drained = false;
      const drain = activity.sealAndWait().then(() => {
        drained = true;
      });
      await Promise.resolve();
      expect(drained).toBe(false);
      finish();
      expect((await response).status).toBe(200);
      await drain;
      expect(drained).toBe(true);
    } finally {
      finish();
      await response;
    }
  });
  it.each(['get', 'delete'] as const)(
    // 【補足】トランスクリプトのパスが通常ファイルでなくディレクトリになっている（実ファイルシステムで
    // 再現）場合、409 session_storage_conflict にマッピングされること。
    'maps a real non-regular storage entry on %s',
    async (method) => {
      const dir = await fs.mkdtemp(
        path.join(os.tmpdir(), 'qwen-library-route-'),
      );
      try {
        const owner = {
          ...runtime('primary', false),
          workspaceCwd: dir,
          sessionRuntimeBaseDir: path.join(dir, 'runtime'),
        };
        const storage = new Storage(dir, owner.sessionRuntimeBaseDir);
        await fs.mkdir(
          path.join(storage.getProjectDir(), 'chats', `${id}.jsonl`),
          { recursive: true },
        );
        const { app } = setup([owner]);
        const res = await request(app)[method](
          method === 'get' ? route : `${route}/artifact-1`,
        );
        expect(res.status).toBe(409);
        expect(res.body.code).toBe('session_storage_conflict');
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    },
  );
  // 【補足】自分自身を指すループしたシンボリックリンク（ELOOP）でも 409 session_storage_conflict を
  // 保つこと。Windows ではシンボリックリンク作成に権限が要るため skipIf でスキップする。
  it.skipIf(process.platform === 'win32')(
    'preserves storage conflict errors for a looping transcript symlink',
    async () => {
      const dir = await fs.mkdtemp(
        path.join(os.tmpdir(), 'qwen-library-link-'),
      );
      try {
        const owner = {
          ...runtime('primary', false),
          workspaceCwd: dir,
          sessionRuntimeBaseDir: path.join(dir, 'runtime'),
        };
        const storage = new Storage(dir, owner.sessionRuntimeBaseDir);
        const chats = path.join(storage.getProjectDir(), 'chats');
        await fs.mkdir(chats, { recursive: true });
        const file = path.join(chats, `${id}.jsonl`);
        await fs.symlink(file, file);
        const { app } = setup([owner]);
        const response = await request(app).get(route);
        expect(response.status).toBe(409);
        expect(response.body.code).toBe('session_storage_conflict');
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    },
  );
  it.each(['get', 'delete'] as const)(
    // 【補足】0 バイトのトランスクリプトは「セッション無し」とみなし 404 を返すこと。
    'returns 404 for a real zero-byte transcript on %s',
    async (method) => {
      const dir = await fs.mkdtemp(
        path.join(os.tmpdir(), 'qwen-empty-library-route-'),
      );
      try {
        const owner = {
          ...runtime('primary', false),
          workspaceCwd: dir,
          sessionRuntimeBaseDir: path.join(dir, 'runtime'),
        };
        const storage = new Storage(dir, owner.sessionRuntimeBaseDir);
        const chats = path.join(storage.getProjectDir(), 'chats');
        await fs.mkdir(chats, { recursive: true });
        await fs.writeFile(path.join(chats, `${id}.jsonl`), '');
        const { app } = setup([owner]);
        const res = await request(app)[method](
          method === 'get' ? route : `${route}/artifact-1`,
        );
        expect(res.status).toBe(404);
        expect(res.body.code).toBe('session_not_found');
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    },
  );
});

// 【補足】以降の SSE テスト用の、1 セッション分の成果物応答（エンベロープ）を作るヘルパー。
function streamEnvelope(sessionId: string): WorkspaceSessionArtifactsEnvelope {
  return {
    v: 1,
    sessionId,
    artifacts: [],
    generatedAt: '2026-10-26T00:00:00Z',
    limits: { maxArtifacts: 200 },
    session: {
      createdAt: '2026-10-25T00:00:00Z',
      archiveState: 'active',
      sourceType: 'default',
    },
  };
}

// 【補足】SSE の応答本文を解析するヘルパー。空行（\n\n）区切りのフレームごとに、
// 1 行目の `event: 名前` と 2 行目の `data: JSON` を取り出して { event, data } の配列にする。
function parseLibraryEvents(text: string) {
  return text.split('\n\n').flatMap((frame) => {
    const lines = frame.split('\n');
    if (!lines[0]?.startsWith('event: ')) return [];
    return [
      {
        event: lines[0].slice(7),
        data: JSON.parse(lines[1]!.slice(6)) as Record<string, unknown>,
      },
    ];
  });
}

// 【補足】実ポート（0 = 空きポートを自動割り当て）で express を起動するヘルパー。
// supertest は応答完了まで待つため、ストリームを途中で読む／切断するテストでは fetch と実サーバーを使う。
async function listen(app: express.Express): Promise<Server> {
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => resolve(server));
  });
}

// 【補足】起動したサーバーの query ルートの URL を組み立てる。
function serverUrl(server: Server) {
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No address');
  return `http://127.0.0.1:${address.port}${collectionRoute}/query`;
}

// 【補足】保持中の接続（SSE など）を強制的に閉じてからサーバーを停止する。
// closeAllConnections() が無いと、開いたままの接続のせいで close() が完了しない。
async function closeServer(server: Server) {
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) =>
    server.close((error) => (error ? reject(error) : resolve())),
  );
}

// 【補足】Accept: text/event-stream で要求したときの逐次配信（progressive query）のテスト群。
// SSE のイベント列は start → session / session_error（各セッション）→ complete（または error）。
describe('artifact library progressive queries', () => {
  // 【補足】全件・query の両方で、SSE の部分失敗の扱いを検証する。
  // id は成功、secondId は想定外の例外（500 artifact_library_failed。内部メッセージは漏らさない）、
  // 'missing' はセッション未検出。全件（all）では未検出は列挙後に消えたものとして skipped に数え、
  // query（明示指定）では failed に数える。complete イベントは最後に 1 回だけ送られる。
  it.each(['all', 'query'] as const)(
    'streams %s results and preserves partial failure semantics',
    async (operation) => {
      const { app } = setup();
      vi.spyOn(
        WorkspaceArtifactCache.prototype,
        'sessionIds',
      ).mockResolvedValue([id, secondId, 'missing']);
      vi.spyOn(WorkspaceArtifactCache.prototype, 'read').mockImplementation(
        async (sessionId) => {
          if (sessionId === secondId)
            throw new Error('private filesystem details');
          if (sessionId === 'missing')
            throw new SessionNotFoundError(sessionId);
          return streamEnvelope(sessionId);
        },
      );
      const query =
        operation === 'all'
          ? request(app).get(collectionRoute)
          : request(app)
              .post(`${collectionRoute}/query`)
              .send({ sessionIds: [id, secondId, 'missing'] });
      const response = await query.set('Accept', 'text/event-stream');
      expect(response.status).toBe(200);
      expect(response.headers['content-type']).toContain('text/event-stream');
      const events = parseLibraryEvents(response.text);
      expect(events[0]).toEqual({ event: 'start', data: { v: 1, total: 3 } });
      expect(events.find((event) => event.event === 'session')?.data).toEqual(
        streamEnvelope(id),
      );
      expect(events.at(-1)).toEqual({
        event: 'complete',
        data: {
          v: 1,
          total: 3,
          succeeded: 1,
          failed: operation === 'all' ? 1 : 2,
          skipped: operation === 'all' ? 1 : 0,
        },
      });
      expect(events.filter((event) => event.event === 'complete')).toHaveLength(
        1,
      );
      expect(response.text).not.toContain('private filesystem details');
      expect(
        events.find((event) => event.data['sessionId'] === secondId)?.data,
      ).toMatchObject({ status: 500, code: 'artifact_library_failed' });
    },
  );

  // 【補足】読み込みスロット（同時 4 本）が空き次第補充され、先頭セッションの読み込みが
  // 止まっていても後続セッションの結果が先に SSE で届くこと（先頭ブロッキングしない）を検証する。
  // 先頭以外の 5 件が届いた時点で、先頭はまだ未送信・complete も未送信・同時実行数の最大は 4。
  // 先頭を解放すると 6 件すべて成功で complete が届く。
  it('replenishes read slots and emits later sessions before a blocked first session', async () => {
    const { app } = setup();
    const ids = Array.from(
      { length: 6 },
      (_, index) => `${id.slice(0, -1)}${index}`,
    );
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    let active = 0;
    let peak = 0;
    vi.spyOn(WorkspaceArtifactCache.prototype, 'read').mockImplementation(
      async (sessionId) => {
        active++;
        peak = Math.max(peak, active);
        if (sessionId === id) await blocked;
        else await new Promise<void>((resolve) => setImmediate(resolve));
        active--;
        return streamEnvelope(sessionId);
      },
    );
    const server = await listen(app);
    let reading: Promise<void> | undefined;
    let received = '';
    try {
      const response = await fetch(serverUrl(server), {
        method: 'POST',
        headers: {
          Accept: 'text/event-stream',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ sessionIds: ids }),
      });
      const reader = response.body!.getReader();
      reading = (async () => {
        const decoder = new TextDecoder();
        while (true) {
          const next = await reader.read();
          if (next.done) return;
          received += decoder.decode(next.value, { stream: true });
        }
      })();
      await vi.waitFor(() =>
        expect(received).toContain(`"sessionId":"${ids[5]}"`),
      );
      expect(received).not.toContain(`"sessionId":"${id}"`);
      expect(received).not.toContain('event: complete');
      expect(peak).toBe(4);
      release();
      await reading;
      expect(parseLibraryEvents(received).at(-1)?.data).toEqual({
        v: 1,
        total: 6,
        succeeded: 6,
        failed: 0,
        skipped: 0,
      });
    } finally {
      release();
      await reading;
      await closeServer(server);
    }
  });

  // 【補足】JSON 応答（SSE でない）では、読み込みの完了順が逆転しても（先頭が後に完了）
  // リクエストで指定した順序でセッションが並ぶこと。
  it('retains JSON selection order when reads finish out of order', async () => {
    const { app } = setup();
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.spyOn(WorkspaceArtifactCache.prototype, 'read').mockImplementation(
      async (sessionId) => {
        if (sessionId === id) await blocked;
        else release();
        return streamEnvelope(sessionId);
      },
    );
    const response = await request(app)
      .post(`${collectionRoute}/query`)
      .send({ sessionIds: [id, secondId] });
    expect(response.body.sessions).toEqual([
      streamEnvelope(id),
      streamEnvelope(secondId),
    ]);
    expect(response.headers['content-type']).toContain('application/json');
  });

  // 【補足】SSE への書き込み（send）が詰まっていても、読み込みで取得した共有バリアは既に
  // 解放されていること。これにより、遅いクライアントがいてもアーカイブ処理（排他バリア
  // runExclusiveMany）が待たされない。send の 'session' イベントを保留させたまま、排他バリアが
  // 取得できることを確認する。
  it('releases archive barriers before waiting for result writes', async () => {
    const { app, coordinator } = setup();
    vi.spyOn(WorkspaceArtifactCache.prototype, 'read').mockResolvedValue(
      streamEnvelope(id),
    );
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const original = ArtifactLibraryStream.prototype.send;
    const send = vi
      .spyOn(ArtifactLibraryStream.prototype, 'send')
      .mockImplementation(async function (
        this: ArtifactLibraryStream,
        event,
        data,
      ) {
        if (event === 'session') await blocked;
        return original.call(this, event, data);
      });
    const response = request(app)
      .post(`${collectionRoute}/query`)
      .set('Accept', 'text/event-stream')
      .send({ sessionIds: [id] })
      .then((value) => value);
    try {
      await vi.waitFor(() =>
        expect(send).toHaveBeenCalledWith('session', expect.any(Object)),
      );
      let acquired = false;
      const exclusive = coordinator.runExclusiveMany([id], async () => {
        acquired = true;
      });
      await vi.waitFor(() => expect(acquired).toBe(true));
      await exclusive;
    } finally {
      release();
      await response;
    }
  });

  // 【補足】クライアント切断時の挙動を検証する。
  // 1) 6 件中 4 件の読み込みが開始された状態でストリームをキャンセル・中断する
  // 2) ストリームが closed になっても、実行中の 4 件はまだ共有バリアを保持しているので
  //    排他バリアの取得は 'being archived' で失敗する（読み込み途中でアーカイブさせない）
  // 3) 読み込みを解放するとバリアが外れ、排他取得が成功する
  // 4) 残り 2 件は新たに読み込まれない（読み込み呼び出しは 4 回のまま）
  it('stops dispatching on disconnect while keeping in-flight reads under their barriers', async () => {
    const { app, coordinator } = setup();
    const ids = Array.from(
      { length: 6 },
      (_, index) => `${id.slice(0, -1)}${index}`,
    );
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    const read = vi
      .spyOn(WorkspaceArtifactCache.prototype, 'read')
      .mockImplementation(async (sessionId) => {
        await blocked;
        return streamEnvelope(sessionId);
      });
    let isClosed = () => false;
    const send = ArtifactLibraryStream.prototype.send;
    vi.spyOn(ArtifactLibraryStream.prototype, 'send').mockImplementation(
      function (this: ArtifactLibraryStream, event, data) {
        isClosed = () => this.closed;
        return send.call(this, event, data);
      },
    );
    const server = await listen(app);
    const abort = new AbortController();
    try {
      const response = await fetch(serverUrl(server), {
        method: 'POST',
        signal: abort.signal,
        headers: {
          Accept: 'text/event-stream',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ sessionIds: ids }),
      });
      await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(4));
      await response.body!.cancel();
      abort.abort();
      await vi.waitFor(() => expect(isClosed()).toBe(true));
      await expect(
        coordinator.runExclusiveMany(ids.slice(0, 4), async () => undefined),
      ).rejects.toThrow('being archived');
      release();
      await vi.waitFor(async () => {
        await coordinator.runExclusiveMany(
          ids.slice(0, 4),
          async () => undefined,
        );
      });
      expect(read).toHaveBeenCalledTimes(4);
    } finally {
      release();
      abort.abort();
      await closeServer(server);
    }
  });

  // 【補足】読み込み中にワークスペースの世代ガードが閉じられた（ランタイム停止）場合、
  // SSE は start の後に error イベント（503 workspace_runtime_unavailable）で終わること。
  it('terminates with an SSE error when the runtime closes during a read', async () => {
    const owner = {
      ...runtime(),
      generationGuard: createWorkspaceGenerationGuard(),
    };
    const { app } = setup([owner]);
    vi.spyOn(WorkspaceArtifactCache.prototype, 'read').mockImplementation(
      async () => {
        owner.generationGuard!.close();
        return streamEnvelope(id);
      },
    );
    const response = await request(app)
      .post(`${collectionRoute}/query`)
      .set('Accept', 'text/event-stream')
      .send({ sessionIds: [id] });
    const events = parseLibraryEvents(response.text);
    expect(events.map((event) => event.event)).toEqual(['start', 'error']);
    expect(events[1]!.data).toMatchObject({
      status: 503,
      code: 'workspace_runtime_unavailable',
    });
  });

  // 【補足】入力検証エラー（400）や永続化無効（409）は SSE を開始する前に判定されるため、
  // Accept: text/event-stream でも通常の JSON 応答で返ること。
  it('keeps validation and persistence failures as HTTP JSON before streaming', async () => {
    const { app } = setup();
    const invalid = await request(app)
      .post(`${collectionRoute}/query`)
      .set('Accept', 'text/event-stream')
      .send({ sessionIds: [] });
    expect(invalid.status).toBe(400);
    expect(invalid.headers['content-type']).toContain('application/json');
    const disabled = await request(setup([runtime()], false).app)
      .get(collectionRoute)
      .set('Accept', 'text/event-stream');
    expect(disabled.status).toBe(409);
    expect(disabled.headers['content-type']).toContain('application/json');
  });
});

// 【補足】SSE 接続数の受付制御（admission）。デーモン全体で SSE 接続数を共有の上限で管理し、
// 長時間つながる SSE がリソースを使い切らないようにする（issue #17554）。
describe('artifact library SSE admission (issue #17554)', () => {
  // 【補足】SSE 上限 1 のデーモンで、別サーフェス（restEvents）の SSE が枠を使っているとき、
  // 成果物ライブラリの SSE 要求は 503 + Retry-After: 5 と sse_connection_limit_exceeded で拒否される。
  // 一方、短命な JSON 要求は上限の影響を受けず 200 で返ること。
  it('refuses the SSE variant at the shared cap while JSON keeps serving', async () => {
    const { app } = setup(
      [runtime()],
      true,
      true,
      resolveSseAdmissionCaps({ maxConnections: 10, maxSseConnections: 1 }),
    );
    // Fill the only admission slot with a counted stream on any surface.
    // 唯一の受付枠を、任意のサーフェス上のカウント対象ストリームで埋める。
    // 【補足】countSseStream は解放関数を返すので、finally で release() して枠を戻す。
    const release = countSseStream('restEvents', {
      socket: {},
    } as never);
    try {
      const response = await request(app)
        .post(`${collectionRoute}/query`)
        .set('Accept', 'text/event-stream')
        .send({ sessionIds: [id] });
      expect(response.status).toBe(503);
      expect(response.headers['retry-after']).toBe('5');
      expect(response.body).toEqual({
        error:
          'Daemon SSE connection limit reached (1/1). ' +
          'Retry after the Retry-After interval.',
        code: 'sse_connection_limit_exceeded',
        limit: 1,
        active: 1,
        scope: 'daemon',
      });
      // The JSON variant is a short request: the cap must not touch it.
      // JSON 版は短時間のリクエストなので、上限の影響を受けてはならない。
      const json = await request(app)
        .post(`${collectionRoute}/query`)
        .send({ sessionIds: [id] });
      expect(json.status).toBe(200);
      expect(json.headers['content-type']).toContain('application/json');
    } finally {
      release();
    }
  });

  // 【補足】開いている成果物ライブラリの SSE が共有の占有数（occupancy）に artifactLibrary として
  // 1 つ数えられ、ストリームを最後まで読み切って閉じると元の数に戻ること（枠のリーク防止）。
  it('counts the open SSE stream in the shared occupancy', async () => {
    const { app } = setup([runtime()], true, true, resolveSseAdmissionCaps({}));
    let release!: () => void;
    const blocked = new Promise<void>((resolve) => {
      release = resolve;
    });
    vi.spyOn(WorkspaceArtifactCache.prototype, 'read').mockImplementation(
      async () => {
        await blocked;
        return streamEnvelope(id);
      },
    );
    const server = await listen(app);
    const before = getSseOccupancy();
    try {
      const response = await fetch(serverUrl(server), {
        method: 'POST',
        headers: {
          Accept: 'text/event-stream',
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({ sessionIds: [id] }),
      });
      expect(response.status).toBe(200);
      const reader = response.body!.getReader();
      const first = await reader.read();
      expect(new TextDecoder().decode(first.value)).toContain('event: start');
      expect(getSseOccupancy().bySurface.artifactLibrary).toBe(
        before.bySurface.artifactLibrary + 1,
      );
      release();
      while (!(await reader.read()).done) {
        // Drain the completed stream so its close hook releases the slot.
        // 完了したストリームを読み切り、close フックが枠を解放するようにする。
      }
      await vi.waitFor(
        () => {
          expect(getSseOccupancy().bySurface.artifactLibrary).toBe(
            before.bySurface.artifactLibrary,
          );
        },
        { timeout: 5_000 },
      );
    } finally {
      release();
      await closeServer(server);
    }
  });
});
