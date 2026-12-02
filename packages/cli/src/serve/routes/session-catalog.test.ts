/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: packages/cli/src/serve/routes/session-catalog.ts の
// registerSessionCatalogRoutes() が登録する `POST /sessions/catalog`（複数ワークスペースの
// セッション一覧をまとめて返すバッチ API）の単体テスト。
// 実物のワークスペースレジストリ（createWorkspaceRegistry）を使い、1 ワークスペース分の一覧取得
// listWorkspaceSessionsForResponse()（server/session-list.ts）とグループ取得
// createSessionOrganizationService() をモックして、ルートの次の振る舞いを検証する:
//   - 要求順の保持、ワークスペースごとのカーソル・ストレージ文脈・テレメトリスパンの分離
//   - 未登録/内部/停止中/未信頼のワークスペースをメンバー単位のエラーで返す（全体は 200）
//   - 読み込み中のライフサイクル変化（drain/remove/replace/世代クローズ）で古いページを捨てる
//   - 不正なリクエストを読み込み前に 400 で拒否、件数・サイズ上限、同時実行数 4、切断時の中断
// 利用側: packages/sdk-typescript/src/daemon/DaemonClient.ts の listSessionsCatalog()。
import path from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';
import {
  addDaemonRequestAttribute,
  hashDaemonWorkspace,
} from '@qwen-code/qwen-code-core/telemetry/daemon-tracing.js';
import express from 'express';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SessionGroupCatalog } from '@qwen-code/qwen-code-core';
import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';
import { SessionOrganizationError } from '@qwen-code/qwen-code-core/services/session-organization-service.js';
import { runWithoutDebugLogSession } from '@qwen-code/qwen-code-core/utils/debugLogger.js';
import {
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import {
  InvalidCursorError,
  listWorkspaceSessionsForResponse,
} from '../server/session-list.js';
import { registerSessionCatalogRoutes } from './session-catalog.js';

// 【補足】vi.mock のファクトリから参照するモック関数群。vi.mock は import より先に巻き上げ
// （hoist）られるため、vi.hoisted() で同じタイミングに生成しておく。
// - groups: SessionOrganizationService.listGroups()（グループ定義一覧の取得）
// - organization: createSessionOrganizationService()（cwd ごとのサービス生成）
// - span: withDaemonSpan()（テレメトリのスパン）
// - attribute: addDaemonRequestAttribute()（リクエスト単位のテレメトリ属性）
const mocks = vi.hoisted(() => ({
  groups: vi.fn<() => Promise<SessionGroupCatalog>>(),
  organization: vi.fn(),
  span: vi.fn(),
  attribute: vi.fn(),
}));
vi.mock(
  '@qwen-code/qwen-code-core/telemetry/daemon-tracing.js',
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import('@qwen-code/qwen-code-core/telemetry/daemon-tracing.js')
    >()),
    withDaemonSpan: mocks.span,
    addDaemonRequestAttribute: mocks.attribute,
  }),
);
// 【補足】AsyncLocalStorage は非同期処理の流れに沿って値を引き継ぐ仕組み（Java の ThreadLocal に
// 近いが、スレッドではなく async 呼び出しの連鎖単位）。ここではモックした withDaemonSpan が
// 「どのメンバー（ワークスペース）のスパン内で実行中か」をワークスペースハッシュとして記録し、
// テレメトリ属性がどのスパンに書かれたかを判定するのに使う。
const memberScope = new AsyncLocalStorage<string>();
vi.mock('../server/session-list.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../server/session-list.js')>()),
  listWorkspaceSessionsForResponse: vi.fn(async () => ({ sessions: [] })),
}));
vi.mock('../session-organization-helpers.js', () => ({
  createSessionOrganizationService: mocks.organization,
}));
vi.mock(
  '@qwen-code/qwen-code-core/utils/debugLogger.js',
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import('@qwen-code/qwen-code-core/utils/debugLogger.js')
    >()),
    runWithoutDebugLogSession: vi.fn((read: () => unknown) => read()),
  }),
);

// 【補足】テスト用のレジストリと express アプリを作るヘルパー。count 個のワークスペースを登録する。
// 既定（3 個）の構成: workspace-0 はプライマリかつ信頼済み、workspace-1 は非プライマリで信頼済み、
// workspace-2 は非プライマリで未信頼（index !== 2 が trusted）。bridge は空オブジェクトで、
// 同一性（toBe）の確認にだけ使う。
function setup(count = 3) {
  const runtimes = Array.from(
    { length: count },
    (_, index) =>
      ({
        workspaceId: `workspace-${index}`,
        workspaceCwd: path.resolve('/catalog', `workspace-${index}`),
        sessionRuntimeBaseDir: path.resolve('/catalog', `runtime-${index}`),
        primary: index === 0,
        trusted: index !== 2,
        bridge: {},
      }) as WorkspaceRuntime,
  );
  const registry = createWorkspaceRegistry(runtimes);
  const app = express();
  app.use(express.json());
  registerSessionCatalogRoutes(app, registry);
  return { app, registry, runtimes };
}

// 【補足】vi.mocked() は型だけをモック型に変換するヘルパー（実行時は同じ関数）。
const list = vi.mocked(listWorkspaceSessionsForResponse);
// 【補足】各テスト前にモックの呼び出し記録を消し、既定の実装を設定し直す。
// span のモックは、渡された属性のワークスペースハッシュを memberScope に入れてから read を実行する。
// 既定では一覧は空ページ、グループ一覧も空を返す。
beforeEach(() => {
  vi.clearAllMocks();
  mocks.span.mockImplementation(
    (
      _name: string,
      attributes: Record<string, string>,
      read: () => Promise<unknown>,
    ) => memberScope.run(attributes['qwen-code.workspace.hash']!, read),
  );
  mocks.attribute.mockReset();
  list.mockResolvedValue({ sessions: [] });
  mocks.groups.mockResolvedValue({ groups: [], colorOptions: [] });
  mocks.organization.mockReturnValue({ listGroups: mocks.groups });
});

describe('POST /sessions/catalog', () => {
  // 【補足】正常系の総合テスト。workspaces: 'all' で 3 ワークスペースを読み、次を確認する:
  // - 一覧取得に各ワークスペース自身の bridge・runtimeBaseDir（ストレージ文脈）・共有オプションが渡る
  // - mergeLive は信頼済みのときだけ true（未信頼の workspace-2 は false）
  // - グループ取得も各ワークスペースのストレージ文脈内で行われる（Storage の基底ディレクトリで確認）
  // - 応答は要求順で、各メンバーにカーソル・truncated・groups が付く
  // - 未信頼メンバーの読み込みだけが runWithoutDebugLogSession で包まれる（1 回だけ呼ばれる）
  it('returns three ordered, independently owned pages and groups in their runtime storage contexts', async () => {
    const h = setup();
    const catalogs = h.runtimes.map((runtime) => ({
      groups: [
        {
          id: 'shared-group-id',
          name: runtime.workspaceId,
          color: 'blue' as const,
          order: 0,
          createdAt: '2026-01-01T00:00:00Z',
          updatedAt: '2026-01-01T00:00:00Z',
        },
      ],
      colorOptions: ['blue' as const],
    }));
    list.mockImplementation(async (bridge, cwd, options, readOptions) => {
      const runtime = h.runtimes.find((item) => item.workspaceCwd === cwd)!;
      expect(bridge).toBe(runtime.bridge);
      expect(readOptions?.mergeLive).toBe(runtime.trusted);
      expect(new Storage(cwd).getRuntimeBaseDir()).toBe(
        readOptions?.runtimeBaseDir,
      );
      expect(options).toMatchObject({ size: 1, sourceType: 'default' });
      expect(readOptions).toMatchObject({ paginateMerged: true });
      return { sessions: [], nextCursor: `next:${cwd}`, truncated: true };
    });
    mocks.organization.mockImplementation((cwd: string) => ({
      listGroups: async () => {
        const runtime = h.runtimes.find((item) => item.workspaceCwd === cwd)!;
        expect(new Storage(cwd).getRuntimeBaseDir()).toBe(
          runtime.sessionRuntimeBaseDir,
        );
        return catalogs[h.runtimes.indexOf(runtime)];
      },
    }));
    const res = await request(h.app)
      .post('/sessions/catalog')
      .send({
        workspaces: 'all',
        options: { size: 1, sourceType: 'default' },
        includeGroups: true,
      });
    expect(res.status).toBe(200);
    expect(res.body.workspaces).toEqual(
      h.runtimes.map((runtime, index) => ({
        workspace: runtime.workspaceCwd,
        workspaceId: runtime.workspaceId,
        cwd: runtime.workspaceCwd,
        sessions: [],
        nextCursor: `next:${runtime.workspaceCwd}`,
        truncated: true,
        groups: catalogs[index],
      })),
    );
    expect(list).toHaveBeenCalledTimes(3);
    expect(mocks.organization.mock.calls.map(([cwd]) => cwd)).toEqual(
      h.runtimes.map((runtime) => runtime.workspaceCwd),
    );
    expect(list.mock.calls[2]?.[3]?.mergeLive).toBe(false);
    expect(runWithoutDebugLogSession).toHaveBeenCalledOnce();
  });

  // 【補足】テレメトリの分離を検証する。各メンバーの読み込みは別々のスパン（3 個）内で実行され、
  // 一覧取得中に書かれた属性はそれぞれのスパン（memberScope）に入ること。一方、バッチ全体の
  // メンバー数（3）と truncated（1 件でも打ち切りがあれば true）はスパン外（リクエスト単位）に書かれる。
  it('isolates each member scan span and reports batch count and truncation', async () => {
    const h = setup();
    const writes: Array<{ scope?: string; key: string; value: unknown }> = [];
    mocks.attribute.mockImplementation((key: string, value: unknown) => {
      writes.push({ scope: memberScope.getStore(), key, value });
    });
    list.mockImplementation(async (_bridge, cwd) => {
      await new Promise((resolve) => setTimeout(resolve, 1));
      expect(memberScope.getStore()).toBe(hashDaemonWorkspace(cwd));
      addDaemonRequestAttribute(
        'qwen-code.daemon.session_list.persisted_sessions',
        1,
      );
      return { sessions: [], truncated: cwd === h.runtimes[1]!.workspaceCwd };
    });
    const res = await request(h.app)
      .post('/sessions/catalog')
      .send({ workspaces: 'all' });
    expect(res.status).toBe(200);
    expect(mocks.span).toHaveBeenCalledTimes(3);
    expect(writes.filter((write) => write.scope === undefined)).toEqual([
      {
        scope: undefined,
        key: 'qwen-code.daemon.session_catalog.members',
        value: 3,
      },
      {
        scope: undefined,
        key: 'qwen-code.daemon.session_catalog.truncated',
        value: true,
      },
    ]);
    expect(
      new Set(
        writes
          .filter((write) => write.scope !== undefined)
          .map((write) => write.scope),
      ).size,
    ).toBe(3);
  });

  // 【補足】organized ビューでは一覧ページ自体に groups が含まれるため、それを再利用し、
  // 組織化サービスを生成して再度ストアを読むことがないことを確認する（無駄な I/O の回避）。
  it('reuses the organized page group catalog without another store read', async () => {
    const h = setup(1);
    const groups: SessionGroupCatalog = { groups: [], colorOptions: ['blue'] };
    list.mockResolvedValueOnce({ sessions: [], groups });
    const res = await request(h.app)
      .post('/sessions/catalog')
      .send({
        workspaces: 'all',
        options: { view: 'organized' },
        includeGroups: true,
      });
    expect(res.body.workspaces[0].groups).toEqual(groups);
    expect(list.mock.calls[0]?.[3]?.includeGroups).toBe(true);
    expect(mocks.organization).not.toHaveBeenCalled();
  });

  // 【補足】配列で指定したワークスペースだけを読み、それぞれのカーソルと共通フィルタを
  // 合成して一覧取得に渡すこと、応答の workspace にはリクエストのセレクタ文字列
  // （ID 指定・パス指定のどちらでも）がそのまま返ることを確認する。includeGroups 無しならグループは読まない。
  it('reads only selected workspaces and preserves each cursor and shared filters', async () => {
    const h = setup();
    const options = {
      view: 'organized',
      archiveState: 'archived',
      group: 'local-group',
      sourceType: 'channel',
      sourceId: 'bot',
      size: 2,
    };
    const res = await request(h.app)
      .post('/sessions/catalog')
      .send({
        workspaces: [
          { workspace: 'workspace-1', cursor: 'page-b' },
          { workspace: h.runtimes[2]!.workspaceCwd, cursor: 'page-c' },
        ],
        options,
      });
    expect(res.status).toBe(200);
    expect(list.mock.calls.map((call) => [call[1], call[2]])).toEqual([
      [h.runtimes[1]!.workspaceCwd, { ...options, cursor: 'page-b' }],
      [h.runtimes[2]!.workspaceCwd, { ...options, cursor: 'page-c' }],
    ]);
    expect(
      res.body.workspaces.map(
        (member: { workspace: string }) => member.workspace,
      ),
    ).toEqual(['workspace-1', h.runtimes[2]!.workspaceCwd]);
    expect(mocks.groups).not.toHaveBeenCalled();
  });

  // 【補足】保存済みセッション行が古い別名パス（/old-alias）を持っていても、応答では
  // 所有ワークスペースの正規 cwd で workspaceCwd が上書きされることを確認する。
  it('qualifies stored session rows with their canonical owning workspace', async () => {
    const h = setup();
    list.mockResolvedValueOnce({
      sessions: [
        {
          sessionId: 'stored-session',
          workspaceCwd: '/old-alias',
          createdAt: '2026-01-01T00:00:00Z',
          clientCount: 0,
          hasActivePrompt: false,
        },
      ],
    });
    const res = await request(h.app)
      .post('/sessions/catalog')
      .send({
        workspaces: [{ workspace: 'workspace-1' }],
      });
    const member = res.body.workspaces[0];
    expect(member.workspace).toBe('workspace-1');
    expect(member.cwd).toBe(h.runtimes[1]!.workspaceCwd);
    expect(member.sessions[0].workspaceCwd).toBe(member.cwd);
  });

  // 【補足】内部用ワークスペース（provenance: 'live-conversation'）は 'all' の列挙から除外され、
  // 明示指定しても未知のセレクタと同じく 404 workspace_not_found になること。
  // さらに、未知のセレクタをプライマリワークスペースで代替（フォールバック）せず、一覧取得を一切呼ばないこと。
  it('excludes internal workspaces and reports unknown selectors without primary fallback', async () => {
    const h = setup();
    h.registry.add({
      ...h.runtimes[1]!,
      workspaceId: 'internal',
      workspaceCwd: '/internal',
      provenance: 'live-conversation',
    });
    const all = await request(h.app)
      .post('/sessions/catalog')
      .send({ workspaces: 'all' });
    expect(all.body.workspaces).toHaveLength(3);
    list.mockClear();
    const res = await request(h.app)
      .post('/sessions/catalog')
      .send({
        workspaces: [{ workspace: 'internal' }, { workspace: '/missing' }],
      });
    expect(res.status).toBe(200);
    expect(
      res.body.workspaces.map((member: { error: unknown }) => member.error),
    ).toEqual([
      {
        status: 404,
        code: 'workspace_not_found',
        message: 'Workspace is not registered with this daemon.',
      },
      {
        status: 404,
        code: 'workspace_not_found',
        message: 'Workspace is not registered with this daemon.',
      },
    ]);
    expect(list).not.toHaveBeenCalled();
  });

  // 【補足】it.each は同じテストを引数を変えて繰り返す（JUnit の @ParameterizedTest に相当）。
  // workspace-1 のエントリ状態が draining/transitioning/blocked のとき、そのメンバーだけが
  // 503 workspace_runtime_unavailable になり、他の健全なメンバーのページは返ること（部分失敗の分離）。
  it.each(['draining', 'transitioning', 'blocked'] as const)(
    'reports %s entries while retaining healthy pages',
    async (state) => {
      const h = setup();
      h.registry.getEntryByWorkspaceId('workspace-1')!.state = state;
      const res = await request(h.app)
        .post('/sessions/catalog')
        .send({ workspaces: 'all' });
      expect(res.body.workspaces[1]).toMatchObject({
        cwd: h.runtimes[1]!.workspaceCwd,
        error: { status: 503, code: 'workspace_runtime_unavailable' },
      });
      expect(res.body.workspaces[0].sessions).toEqual([]);
      expect(res.body.workspaces[2].sessions).toEqual([]);
      expect(list).toHaveBeenCalledTimes(2);
    },
  );

  // 【補足】ページ間（1 ページ目と 2 ページ目のリクエストの間）でワークスペースが
  // drain → 登録解除された場合、次のリクエストは 404 になり、別のワークスペースで
  // 代わりに読むようなことはしない（フェイルクローズ）ことを確認する。
  it('fails closed when a workspace is removed between pages', async () => {
    const h = setup();
    const body = { workspaces: [{ workspace: 'workspace-1' }] };
    expect(
      (await request(h.app).post('/sessions/catalog').send(body)).body
        .workspaces[0].sessions,
    ).toEqual([]);
    h.registry.beginDrain(h.runtimes[1]!);
    h.registry.commitDrain(h.runtimes[1]!);
    h.registry.completeDrain(h.runtimes[1]!);
    const res = await request(h.app).post('/sessions/catalog').send(body);
    expect(res.body.workspaces[0].error.code).toBe('workspace_not_found');
    expect(list).toHaveBeenCalledOnce();
  });

  // 【補足】一覧読み込み中（sessions）とグループ読み込み中（groups）の各フェーズで
  // ワークスペースのライフサイクルが変わった場合の扱いを検証する。
  describe.each(['sessions', 'groups'] as const)(
    'lifecycle changes during %s reads',
    (phase) => {
      // 【補足】ポリシーのリビジョン（設定の改訂番号）が進んだだけなら、世代 ID・ランタイム・
      // ガードは同じまま（current オブジェクトだけ差し替わる）なので、読んだページは有効として返すこと。
      // 世代の同一性を「オブジェクトの同一性」ではなく generationId で判定していることの確認。
      it('retains the page when only the policy revision advances', async () => {
        const h = setup();
        const entry = h.registry.getEntryByWorkspaceId('workspace-1')!;
        const generation = entry.current!;
        const advanceRevision = () => {
          h.registry.advancePolicyRevision(entry, 'updated-policy');
        };
        list.mockImplementation(async () => {
          if (phase === 'sessions') advanceRevision();
          return { sessions: [], nextCursor: 'next-page' };
        });
        const groups = { groups: [], colorOptions: ['blue' as const] };
        mocks.groups.mockImplementation(async () => {
          if (phase === 'groups') advanceRevision();
          return groups;
        });

        const res = await request(h.app)
          .post('/sessions/catalog')
          .send({
            workspaces: [{ workspace: 'workspace-1' }],
            includeGroups: true,
          });

        expect(entry.current).not.toBe(generation);
        expect(entry.current?.generationId).toBe(generation.generationId);
        expect(entry.current?.runtime).toBe(generation.runtime);
        expect(entry.current?.guard).toBe(generation.guard);
        expect(generation.guard.closed).toBe(false);
        expect(res.status).toBe(200);
        expect(res.body.workspaces).toEqual([
          {
            workspace: 'workspace-1',
            workspaceId: entry.workspaceId,
            cwd: entry.workspaceCwd,
            sessions: [],
            nextCursor: 'next-page',
            groups,
          },
        ]);
        expect(mocks.groups).toHaveBeenCalledOnce();
      });

      // 【補足】読み込み中に drain 開始 / 登録解除 / ランタイム置き換えが起きたら、
      // 読んだページは捨てて 503 workspace_runtime_unavailable にすること。
      // observed は「変化の時点でガードはまだ閉じていない」「置き換えで世代 ID が変わった」ことを記録し、
      // ガードが閉じたことではなく isCurrent() の再確認によって検出されていることを示す。
      // グループ取得は一覧フェーズで変化した場合は呼ばれない（早期に打ち切られる）。
      it.each(['drain', 'remove', 'replace'] as const)(
        'discards the page on %s',
        async (change) => {
          const h = setup();
          const runtime = h.runtimes[1]!;
          const entry = h.registry.getEntryByWorkspaceId(runtime.workspaceId)!;
          const generation = entry.current!;
          const observed: {
            generationIdChanged?: boolean;
            guardClosed?: boolean;
          } = {};
          const changeLifecycle = () => {
            if (change === 'replace') {
              h.registry.beginReplacement(entry, 'replacement-policy');
              h.registry.activateReplacement(
                entry,
                { ...runtime, trusted: false },
                'replacement-policy',
              );
              observed.generationIdChanged =
                entry.current?.generationId !== generation.generationId;
            } else {
              h.registry.beginDrain(runtime);
              observed.guardClosed = generation.guard.closed;
              if (change === 'remove') h.registry.completeDrain(runtime);
            }
          };
          list.mockImplementation(async () => {
            if (phase === 'sessions') changeLifecycle();
            return { sessions: [] };
          });
          mocks.groups.mockImplementation(async () => {
            if (phase === 'groups') changeLifecycle();
            return { groups: [], colorOptions: [] };
          });

          const res = await request(h.app)
            .post('/sessions/catalog')
            .send({
              workspaces: [{ workspace: runtime.workspaceId }],
              includeGroups: true,
            });

          if (change === 'replace') {
            expect(observed.generationIdChanged).toBe(true);
          } else {
            expect(observed.guardClosed).toBe(false);
          }
          expect(res.status).toBe(200);
          expect(res.body.workspaces[0].error).toMatchObject({
            status: 503,
            code: 'workspace_runtime_unavailable',
          });
          expect(res.body.workspaces[0]).not.toHaveProperty('sessions');
          expect(mocks.groups).toHaveBeenCalledTimes(
            phase === 'groups' ? 1 : 0,
          );
        },
      );
    },
  );

  // 【補足】読み込み中に世代のガードが閉じられた（close()）場合もページを捨て、
  // 503 を返してグループ取得に進まないことを確認する。
  it('discards a page when its generation closes during the read', async () => {
    const h = setup();
    list.mockImplementation(async () => {
      h.registry.getEntryByWorkspaceId('workspace-1')!.current!.guard.close();
      return { sessions: [] };
    });
    const res = await request(h.app)
      .post('/sessions/catalog')
      .send({
        workspaces: [{ workspace: 'workspace-1' }],
        includeGroups: true,
      });
    expect(res.body.workspaces[0].error.code).toBe(
      'workspace_runtime_unavailable',
    );
    expect(res.body.workspaces[0]).not.toHaveProperty('sessions');
    expect(mocks.groups).not.toHaveBeenCalled();
  });

  // 【補足】プライマリが未信頼のランタイムに置き換えられた場合はそのメンバーを 403 untrusted_workspace に
  // する一方、非プライマリの未信頼ワークスペース（workspace-2）はディスク上の一覧を読み取り専用で返せること。
  // 一覧取得はプライマリを除いた 2 回だけ呼ばれる。
  it('rejects untrusted primary while allowing persisted secondary inspection', async () => {
    const h = setup();
    const entry = h.registry.primaryEntry;
    h.registry.beginReplacement(entry, 'untrusted');
    h.registry.activateReplacement(
      entry,
      { ...h.runtimes[0]!, trusted: false },
      'untrusted',
    );
    const res = await request(h.app)
      .post('/sessions/catalog')
      .send({ workspaces: 'all' });
    expect(res.body.workspaces[0].error).toMatchObject({
      code: 'untrusted_workspace',
      status: 403,
    });
    expect(res.body.workspaces[2].sessions).toEqual([]);
    expect(list).toHaveBeenCalledTimes(2);
  });

  // 【補足】メンバー単位の例外の分類を検証する（カーソル不正 → 400、グループ未存在 → 404、
  // 想定外の例外 → 500 session_catalog_failed）。他メンバーは正常に返り、想定外の例外の
  // 内部メッセージ（ストレージパス等）が応答に漏れないことも確認する。
  it.each([
    [new InvalidCursorError('bad'), 'invalid_cursor', 400],
    [
      new SessionOrganizationError('Missing group', 'group_not_found'),
      'group_not_found',
      404,
    ],
    [new Error('private storage path'), 'session_catalog_failed', 500],
  ])('isolates member failure %s', async (error, code, status) => {
    const h = setup();
    list.mockRejectedValueOnce(error);
    const res = await request(h.app)
      .post('/sessions/catalog')
      .send({ workspaces: 'all' });
    expect(res.status).toBe(200);
    expect(res.body.workspaces[0].error).toMatchObject({ code, status });
    expect(res.body.workspaces[0]).not.toHaveProperty('sessions');
    expect(res.body.workspaces[1].sessions).toEqual([]);
    expect(JSON.stringify(res.body)).not.toContain('private storage path');
  });

  // 【補足】不正なリクエストボディの網羅。zod スキーマ違反（必須欠落・空配列・未知キー・
  // 上限超過の件数/文字列長/size・型違い）と、組み合わせ違反（organized 以外での group 指定、
  // organized と parentSessionId の併用、sourceType 無しの sourceId、不正な sourceType）を、
  // ストレージを一切読む前に 400 で拒否することを確認する。`%j` はテスト名に引数を JSON で埋め込む指定。
  it.each([
    {},
    { workspaces: [] },
    { workspaces: 'all', unexpected: true },
    { workspaces: [{ workspace: 'workspace-0', unexpected: true }] },
    { workspaces: 'all', options: { cursor: 'wrong-level' } },
    {
      workspaces: Array.from({ length: 21 }, () => ({
        workspace: 'workspace-0',
      })),
    },
    { workspaces: [{ workspace: 'x'.repeat(4097) }] },
    {
      workspaces: 'all',
      options: { view: 'organized', group: 'x'.repeat(257) },
    },
    { workspaces: 'all', options: { parentSessionId: 'x'.repeat(257) } },
    { workspaces: ['workspace-0'] },
    { workspaces: 'all', options: { size: 101 } },
    { workspaces: 'all', options: { size: 0 } },
    { workspaces: 'all', options: { size: 1.5 } },
    { workspaces: 'all', options: { group: 'pinned' } },
    {
      workspaces: 'all',
      options: { view: 'organized', parentSessionId: 'parent' },
    },
    { workspaces: 'all', options: { sourceId: 'orphan' } },
    { workspaces: 'all', options: { sourceType: 'invalid type' } },
    { workspaces: 'all', options: { archiveState: 'all' } },
    { workspaces: 'all', includeGroups: 'true' },
    { workspaces: [{ workspace: 'workspace-0', cursor: 'x'.repeat(16385) }] },
  ])(
    'rejects malformed envelopes before any storage reads: %j',
    async (body) => {
      const h = setup();
      expect(
        (await request(h.app).post('/sessions/catalog').send(body)).status,
      ).toBe(400);
      expect(list).not.toHaveBeenCalled();
      expect(mocks.groups).not.toHaveBeenCalled();
    },
  );

  // 【補足】'all' で列挙した結果が上限（20）を超える場合、黙って先頭 20 件に切り詰めず、
  // 400 too_many_workspaces で拒否することを確認する。
  it('rejects all selections over the workspace bound without silently truncating', async () => {
    const h = setup(21);
    const res = await request(h.app)
      .post('/sessions/catalog')
      .send({ workspaces: 'all' });
    expect(res.status).toBe(400);
    expect(res.body.code).toBe('too_many_workspaces');
    expect(list).not.toHaveBeenCalled();
  });

  // 【補足】1 メンバーの JSON が 512 KiB を超えたら、そのメンバーだけを 413
  // catalog_response_too_large として明示し、他の健全なメンバーは返すことを確認する。
  it('reports oversized pages explicitly without dropping healthy members', async () => {
    const h = setup();
    list.mockResolvedValueOnce({
      sessions: [],
      nextCursor: 'x'.repeat(512 * 1024),
    });
    const res = await request(h.app)
      .post('/sessions/catalog')
      .send({ workspaces: 'all' });
    expect(res.body.workspaces[0].error).toMatchObject({
      status: 413,
      code: 'catalog_response_too_large',
    });
    expect(res.body.workspaces[0]).not.toHaveProperty('sessions');
    expect(res.body.workspaces[1].sessions).toEqual([]);
  });

  // 【補足】9 ワークスペースを読む際、同時実行中の読み込み数（active）の最大値がちょうど 4
  // （READ_CONCURRENCY）であること、完了順に関係なく応答が要求順に並ぶことを確認する。
  it('limits simultaneous reads to four and keeps request ordering', async () => {
    const h = setup(9);
    let active = 0;
    let maximum = 0;
    list.mockImplementation(async (_bridge, cwd) => {
      maximum = Math.max(maximum, ++active);
      await new Promise((resolve) => setTimeout(resolve, 5));
      active--;
      return { sessions: [], nextCursor: cwd };
    });
    const res = await request(h.app)
      .post('/sessions/catalog')
      .send({ workspaces: 'all' });
    expect(maximum).toBe(4);
    expect(
      res.body.workspaces.map(
        (member: { nextCursor: string }) => member.nextCursor,
      ),
    ).toEqual(h.runtimes.map((runtime) => runtime.workspaceCwd));
  });

  // 【補足】クライアント切断時の中断を検証する。実ポートで listen し、一覧取得モックは
  // 中断シグナル（AbortSignal）の abort を待つまで終わらないようにする。
  // 手順: 1) 4 件の読み込みが始まるのを待つ 2) リクエストを abort（切断）
  //       3) 4 件すべてが abort で終わることを待つ 4) 待機中の残り 4 件は読まれず、
  //          グループ取得も行われないことを確認する。finally でサーバーを必ず閉じる。
  it('aborts active reads and leaves queued workspaces unread on disconnect', async () => {
    const h = setup(8);
    const server = h.app.listen(0);
    let finished = 0;
    list.mockImplementation(async (_bridge, _cwd, _options, readOptions) => {
      await new Promise<void>((resolve) => {
        readOptions!.signal!.addEventListener('abort', () => resolve(), {
          once: true,
        });
      });
      finished++;
      return { sessions: [] };
    });
    const pending = request(server)
      .post('/sessions/catalog')
      .send({ workspaces: 'all', includeGroups: true });
    pending.end(() => {});
    try {
      await vi.waitFor(() => expect(list).toHaveBeenCalledTimes(4));
      pending.abort();
      await vi.waitFor(() => expect(finished).toBe(4));
      expect(list).toHaveBeenCalledTimes(4);
      expect(list.mock.calls.every((call) => call[3]?.signal?.aborted)).toBe(
        true,
      );
      expect(mocks.groups).not.toHaveBeenCalled();
    } finally {
      pending.abort();
      await new Promise<void>((resolve, reject) =>
        server.close((error) => (error ? reject(error) : resolve())),
      );
    }
  });
});
