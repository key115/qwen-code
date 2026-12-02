/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: デーモン（`qwen serve`）のセッション系ルート
// （routes/session.ts の registerSessionRoutes()）が、リクエスト処理中に
// どのワークスペースをテレメトリ（OpenTelemetry スパン）に帰属させるかを検証するテスト。
// 帰属は server/telemetry.ts の setDaemonTelemetryWorkspace(res, cwd) で行われる。
// 検証の観点:
//  - セッション作成（POST /session）・復元（POST /session/.../load）では、
//    後続のバリデーションで 400/409 になっても「選ばれたランタイム」が先に記録されること。
//  - トランスクリプト取得（GET /session/:id/transcript）では、ライブ所有者または
//    ストレージ上で一意に決まった所有者だけが記録されること。
//  - 所有者が曖昧・ワークスペース不一致のときは何も記録しないこと（誤った帰属を防ぐ）。
// 実際のテレメトリ送信やセッション保存ファイルには触れず、モックで呼び出し引数だけを確認する。
import path from 'node:path';
import express, { type Response } from 'express';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  SessionNotFoundError,
  type AcpSessionBridge,
} from '../acp-session-bridge.js';
import {
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import type { WorkspaceFileSystemFactory } from '../fs/index.js';

// 【補足】vi.hoisted() はモック用オブジェクトを vi.mock() より前（モジュール読み込み時）に
// 生成するための仕組み。vi.mock() のファクトリはファイル先頭へ巻き上げ（hoist）られるため、
// 通常の const ではまだ初期化されていない変数を参照してしまう。
// telemetryMocks: setDaemonTelemetryWorkspace の呼び出し（どの cwd が帰属されたか）を記録する。
// archiveMocks: assertSessionLoadable の戻り値で「ストレージ上にセッションがあるか /
// アクティブか（'active'）」を各テストから制御する。
const telemetryMocks = vi.hoisted(() => ({
  setDaemonTelemetryWorkspace: vi.fn(),
}));
const archiveMocks = vi.hoisted(() => ({
  assertSessionLoadable: vi.fn(),
}));

// 【補足】telemetry.js はモジュールごと差し替える。session-archive.js は importOriginal() で
// 本物の実装を残しつつ assertSessionLoadable だけを差し替える（部分モック）。
vi.mock('../server/telemetry.js', () => telemetryMocks);
vi.mock('../server/session-archive.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../server/session-archive.js')>()),
  assertSessionLoadable: archiveMocks.assertSessionLoadable,
}));

import { SessionTranscriptReader } from '@qwen-code/qwen-code-core/services/session-transcript-reader.js';
import { registerSessionRoutes } from './session.js';

// 【補足】指定した sessionIds だけを「ライブ（実行中）セッション」として持つ偽のブリッジ
// （AcpSessionBridge）を作る。getSessionSummary は未知の ID に SessionNotFoundError を投げ、
// ルート側の「このランタイムがライブ所有者か」の判定に使われる。
// `as unknown as AcpSessionBridge` は必要なメソッドだけを持つオブジェクトを型に合わせる
// 二段キャスト（残りのメンバーが欠けていても型エラーにしないためのテスト用の妥協）。
function bridgeWithSessions(sessionIds: string[] = []): AcpSessionBridge {
  return {
    getSessionSummary: vi.fn((sessionId: string) => {
      if (!sessionIds.includes(sessionId)) {
        throw new SessionNotFoundError(sessionId);
      }
      return { sessionId };
    }),
    getSessionTranscriptPage: vi.fn(async () => ({ records: [] })),
  } as unknown as AcpSessionBridge;
}

// 【補足】テスト用のワークスペースランタイム（WorkspaceRuntime）を組み立てる。
// sessionRuntimeBaseDir は `<cwd>/.runtime` 固定で、assertSessionLoadable の
// 第 3 引数の検証に使う。trusted は省略時 true（信頼済みワークスペース）。
function runtime(opts: {
  workspaceId: string;
  workspaceCwd: string;
  primary: boolean;
  bridge: AcpSessionBridge;
  trusted?: boolean;
}): WorkspaceRuntime {
  return {
    ...opts,
    sessionRuntimeBaseDir: path.join(opts.workspaceCwd, '.runtime'),
    trusted: opts.trusted !== false,
    routeFileSystemFactory: {
      forRequest: vi.fn(),
      assertCanWrite: vi.fn(),
    } as WorkspaceFileSystemFactory,
  } as WorkspaceRuntime;
}

// 【補足】Express アプリにセッションルートだけを登録する。先頭のランタイムがプライマリ
// （primary）として boundWorkspace / bridge に使われる。archiveCoordinator・mutate は
// 素通しのスタブ、sendBridgeError は常に 500 を返すので、ブリッジ由来エラーは 500 で観測できる。
function makeApp(runtimes: WorkspaceRuntime[]) {
  const app = express();
  app.use(express.json());
  const registry = createWorkspaceRegistry(runtimes);
  const primary = registry.primary;
  registerSessionRoutes(app, {
    boundWorkspace: primary.workspaceCwd,
    bridge: primary.bridge,
    workspaceRegistry: registry,
    archiveCoordinator: {
      runSharedMany: async (_sessionIds, fn) => await fn(),
    } as Parameters<typeof registerSessionRoutes>[1]['archiveCoordinator'],
    mutate: () => (_req, _res, next) => next(),
    sendBridgeError: (res: Response) => {
      res.status(500).json({ error: 'test bridge error' });
    },
    sessionShellCommandEnabled: true,
    languageCodes: ['en'],
  });
  return app;
}

describe('special session resolver telemetry publication', () => {
  const primaryCwd = path.resolve('/workspace/telemetry-primary');
  const secondaryCwd = path.resolve('/workspace/telemetry-secondary');

  beforeEach(() => {
    vi.clearAllMocks();
    archiveMocks.assertSessionLoadable.mockResolvedValue(undefined);
    // The default transcript route reads daemon-local; these tests use fake
    // workspace cwds with no persisted files and assert resolution/telemetry,
    // not page content, so stub the reader to an empty page.
    //
    // 日本語
    // デフォルトのトランスクリプトルートはデーモンローカル（ディスク上の記録）を読む。
    // これらのテストは永続化ファイルを持たない架空のワークスペース cwd を使い、
    // ページ内容ではなく所有者の解決とテレメトリを検証するので、リーダーは空ページを返すようにスタブする。
    vi.spyOn(SessionTranscriptReader.prototype, 'readPage').mockImplementation(
      async (sessionId: string) => ({
        sessionId,
        filePath: '',
        records: [],
        gaps: [],
        hasMore: false,
        startTime: '2026-05-28T12:00:00.000Z',
        lastUpdated: '2026-05-28T12:00:00.000Z',
      }),
    );
  });

  // 【補足】単一ワークスペースで作成リクエストの sessionScope が不正（400）でも、
  // バリデーションより前にプライマリの cwd がテレメトリへ帰属済みであることを確認する。
  // エラー応答のスパンもどのワークスペースのものか追跡できるようにするため。
  it('publishes the runtime root for creation before later validation', async () => {
    const primary = runtime({
      workspaceId: 'primary',
      workspaceCwd: primaryCwd,
      primary: true,
      bridge: bridgeWithSessions(),
    });

    const res = await request(makeApp([primary]))
      .post('/session')
      .send({ sessionScope: 'invalid' });

    expect(res.status).toBe(400);
    expect(telemetryMocks.setDaemonTelemetryWorkspace).toHaveBeenCalledWith(
      expect.anything(),
      primaryCwd,
    );
  });

  // 【補足】複数ワークスペースで cwd にセカンダリを指定した作成では、プライマリではなく
  // セカンダリの cwd がちょうど 1 回だけ帰属されること（二重記録や取り違えがないこと）。
  it('publishes the secondary runtime selected for creation', async () => {
    const primary = runtime({
      workspaceId: 'primary',
      workspaceCwd: primaryCwd,
      primary: true,
      bridge: bridgeWithSessions(),
    });
    const secondary = runtime({
      workspaceId: 'secondary',
      workspaceCwd: secondaryCwd,
      primary: false,
      bridge: bridgeWithSessions(),
    });

    const res = await request(makeApp([primary, secondary]))
      .post('/session')
      .send({ cwd: secondaryCwd, sessionScope: 'invalid' });

    expect(res.status).toBe(400);
    expect(telemetryMocks.setDaemonTelemetryWorkspace).toHaveBeenCalledTimes(1);
    expect(telemetryMocks.setDaemonTelemetryWorkspace).toHaveBeenCalledWith(
      expect.anything(),
      secondaryCwd,
    );
  });

  // 【補足】永続化セッションの復元（load）でも、approvalMode が不正で 400 になる前に
  // 復元先ランタイムの cwd が帰属されること。
  it('publishes the restore target before later validation', async () => {
    const primary = runtime({
      workspaceId: 'primary',
      workspaceCwd: primaryCwd,
      primary: true,
      bridge: bridgeWithSessions(),
    });

    const res = await request(makeApp([primary]))
      .post('/session/persisted/load')
      .send({ approvalMode: 'invalid' });

    expect(res.status).toBe(400);
    expect(telemetryMocks.setDaemonTelemetryWorkspace).toHaveBeenCalledWith(
      expect.anything(),
      primaryCwd,
    );
  });

  // 【補足】'shared-session' はプライマリでライブ実行中なので、セカンダリへの復元は
  // 409（ライブ所有者との競合）になる。それでも帰属は「選ばれた復元先＝セカンダリ」の
  // ままで、競合相手のプライマリに上書きされないことを確認する。
  it('retains the selected restore target on a live-owner conflict', async () => {
    const primary = runtime({
      workspaceId: 'primary',
      workspaceCwd: primaryCwd,
      primary: true,
      bridge: bridgeWithSessions(['shared-session']),
    });
    const secondary = runtime({
      workspaceId: 'secondary',
      workspaceCwd: secondaryCwd,
      primary: false,
      bridge: bridgeWithSessions(),
    });

    const res = await request(makeApp([primary, secondary]))
      .post('/session/shared-session/load')
      .send({ cwd: secondaryCwd });

    expect(res.status).toBe(409);
    expect(telemetryMocks.setDaemonTelemetryWorkspace).toHaveBeenCalledWith(
      expect.anything(),
      secondaryCwd,
    );
  });

  // 【補足】ワークスペースが 1 つだけなら、ストレージ検索の結果を待たずにそのランタイムを
  // 帰属させる。ここでは存在しないセッションのため最終的に 500（makeApp の
  // sendBridgeError スタブ経由と【推測】）になるが、帰属は済んでいることを確認する。
  it('publishes the single transcript runtime before storage lookup', async () => {
    const primary = runtime({
      workspaceId: 'primary',
      workspaceCwd: primaryCwd,
      primary: true,
      bridge: bridgeWithSessions(),
    });

    const res = await request(makeApp([primary])).get(
      '/session/missing/transcript',
    );

    expect(res.status).toBe(500);
    expect(telemetryMocks.setDaemonTelemetryWorkspace).toHaveBeenCalledWith(
      expect.anything(),
      primaryCwd,
    );
  });

  // 【補足】複数ワークスペースで、セッションがセカンダリのブリッジでライブ実行中の場合:
  //  - ストレージ確認はライブ所有者（セカンダリ）に対して 1 回だけ、
  //    allowActiveConflict: true（実行中であることを許容）で行われる。
  //  - 帰属はセカンダリの cwd に 1 回だけ行われる。
  it('publishes the live transcript owner in a multi-workspace daemon', async () => {
    archiveMocks.assertSessionLoadable.mockResolvedValue('active');
    const primary = runtime({
      workspaceId: 'primary',
      workspaceCwd: primaryCwd,
      primary: true,
      bridge: bridgeWithSessions(),
    });
    const secondary = runtime({
      workspaceId: 'secondary',
      workspaceCwd: secondaryCwd,
      primary: false,
      bridge: bridgeWithSessions(['secondary-session']),
    });

    const res = await request(makeApp([primary, secondary])).get(
      '/session/secondary-session/transcript',
    );

    expect(res.status).toBe(200);
    expect(archiveMocks.assertSessionLoadable).toHaveBeenCalledTimes(1);
    expect(archiveMocks.assertSessionLoadable).toHaveBeenCalledWith(
      secondaryCwd,
      'secondary-session',
      path.join(secondaryCwd, '.runtime'),
      expect.objectContaining({ allowActiveConflict: true }),
    );
    expect(telemetryMocks.setDaemonTelemetryWorkspace).toHaveBeenCalledTimes(1);
    expect(telemetryMocks.setDaemonTelemetryWorkspace).toHaveBeenCalledWith(
      expect.anything(),
      secondaryCwd,
    );
  });

  // 【補足】どのブリッジでもライブではないセッションの場合、全ランタイムのストレージを
  // allowActiveConflict: false で走査する（ここでは 2 回）。セカンダリだけが 'active' を
  // 返すようモックしているので、検索後に一意に決まったセカンダリが帰属される。
  it('publishes the sole active transcript runtime after storage lookup', async () => {
    archiveMocks.assertSessionLoadable.mockImplementation(
      async (
        workspaceCwd: string,
        _sessionId: string,
        runtimeBaseDir: string,
      ) =>
        runtimeBaseDir === path.join(secondaryCwd, '.runtime') &&
        workspaceCwd === secondaryCwd
          ? 'active'
          : undefined,
    );
    const primary = runtime({
      workspaceId: 'primary',
      workspaceCwd: primaryCwd,
      primary: true,
      bridge: bridgeWithSessions(),
    });
    const secondary = runtime({
      workspaceId: 'secondary',
      workspaceCwd: secondaryCwd,
      primary: false,
      bridge: bridgeWithSessions(),
    });

    const res = await request(makeApp([primary, secondary])).get(
      '/session/stored-secondary/transcript',
    );

    expect(res.status).toBe(200);
    expect(archiveMocks.assertSessionLoadable).toHaveBeenCalledTimes(2);
    expect(archiveMocks.assertSessionLoadable).toHaveBeenCalledWith(
      primaryCwd,
      'stored-secondary',
      path.join(primaryCwd, '.runtime'),
      expect.objectContaining({ allowActiveConflict: false }),
    );
    expect(archiveMocks.assertSessionLoadable).toHaveBeenCalledWith(
      secondaryCwd,
      'stored-secondary',
      path.join(secondaryCwd, '.runtime'),
      expect.objectContaining({ allowActiveConflict: false }),
    );
    expect(telemetryMocks.setDaemonTelemetryWorkspace).toHaveBeenCalledTimes(1);
    expect(telemetryMocks.setDaemonTelemetryWorkspace).toHaveBeenCalledWith(
      expect.anything(),
      secondaryCwd,
    );
  });

  // 【補足】両方のランタイムのストレージにセッションが見つかる（所有者が曖昧）場合は
  // 500 `ambiguous_session_owner` を返し、どちらのワークスペースにも帰属させない
  // （誤ったワークスペースへの帰属を避けるため）。
  it('does not publish a workspace for ambiguous transcript storage matches', async () => {
    archiveMocks.assertSessionLoadable.mockResolvedValue('active');
    const primary = runtime({
      workspaceId: 'primary',
      workspaceCwd: primaryCwd,
      primary: true,
      bridge: bridgeWithSessions(),
    });
    const secondary = runtime({
      workspaceId: 'secondary',
      workspaceCwd: secondaryCwd,
      primary: false,
      bridge: bridgeWithSessions(),
    });

    const res = await request(makeApp([primary, secondary])).get(
      '/session/shared-storage/transcript',
    );

    expect(res.status).toBe(500);
    expect(res.body.code).toBe('ambiguous_session_owner');
    expect(archiveMocks.assertSessionLoadable).toHaveBeenCalledTimes(2);
    expect(telemetryMocks.setDaemonTelemetryWorkspace).not.toHaveBeenCalled();
  });

  // 【補足】登録されていない cwd を指定した作成は workspace_mismatch（400）となり、
  // ランタイムが解決できないため帰属は一切行われない。
  it('does not publish a workspace for a creation workspace mismatch', async () => {
    const primary = runtime({
      workspaceId: 'primary',
      workspaceCwd: primaryCwd,
      primary: true,
      bridge: bridgeWithSessions(),
    });
    const secondary = runtime({
      workspaceId: 'secondary',
      workspaceCwd: secondaryCwd,
      primary: false,
      bridge: bridgeWithSessions(),
    });

    const res = await request(makeApp([primary, secondary]))
      .post('/session')
      .send({ cwd: '/workspace/not-registered' });

    expect(res.status).toBe(400);
    expect(telemetryMocks.setDaemonTelemetryWorkspace).not.toHaveBeenCalled();
  });
});
