/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  existsSync,
  mkdtempSync,
  mkdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import express from 'express';
import request from 'supertest';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  APPROVAL_MODES,
  SESSION_TRANSCRIPT_MAX_LIMIT,
  SessionService,
  createWorktreeSessionMarkerExclusive,
  writeWorktreeSession,
  readWorktreeSessionStrict,
  type ChatRecord,
  type WorktreeSession,
} from '@qwen-code/qwen-code-core';
import {
  SessionNotFoundError,
  type AcpSessionBridge,
} from '../acp-session-bridge.js';
import { sendBridgeError } from '../server/error-response.js';
import { SessionArchiveCoordinator } from '../server/session-archive.js';
import {
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import {
  configureRetention,
  makeRetainedSession,
  makeRetentionRepo,
} from '../../test-utils/worktree-session-retention-fixtures.js';
import { sweepWorktreeRetentionOnce } from '../server/worktree-retention.js';
import { runWithWorkspaceRuntimeStorage } from '../workspace-runtime-storage.js';

// 【補足】このファイルの役割: デーモン（`qwen serve`）の HTTP ルート `POST /session/:id/worktree-restore`
// を、Express アプリ + supertest で実際にリクエストを投げて検証する統合寄りの単体テスト。
// - 対象ハンドラ: ./session.ts の registerSessionRoutes() 内 worktreeRestoreHandler。
//   保持（retention）処理で削除・退避済みのワークツリー（git worktree のチェックアウト）を、セッションに
//   保存されたスナップショットから復元し、続けて通常の load でセッションを開き直す。
// - 復元本体は ../server/session-worktree-restore.ts の restoreWorktreeFromSessionSnapshot()、
//   ワークツリー単位の排他は ../server/worktree-ownership-op.ts の acquireWorktreeOwnershipOp()。
//   どちらも vi.mock で「本物を呼ぶスパイ」に差し替え、呼ばれたか／呼ばれた順序を観測できるようにしている。
// - 保持処理（retention sweep）は ../server/worktree-retention.ts の sweepWorktreeRetentionOnce()。
// - 検証観点: 入力検証・非対応セッション種別・処理中/退役済み/過負荷時の拒否が「ディスクを変更する前」に
//   行われること、および復元とリテンション掃除の競合（レース）でチェックアウトが消されないこと。

// 【補足】vi.hoisted() は vi.mock() のファクトリ（ファイル先頭へ巻き上げられて import より先に実行される）
// から参照できる値を作るための仕組み。ここでは本物の acquireWorktreeOwnershipOp を `real` に保持し、
// `acquire` を「既定では本物に委譲するスパイ（vi.fn）」として使う。テストごとに実装を差し替えて、
// 特定パスのロック取得タイミングをフックできるようにするのが目的。
// `typeof import('...').X` は「その module の X の型」を取り出す TypeScript の型クエリ構文。
const ownershipMocks = vi.hoisted(() => ({
  real: undefined as
    | typeof import('../server/worktree-ownership-op.js').acquireWorktreeOwnershipOp
    | undefined,
  acquire: vi.fn(),
}));

// 【補足】部分モック: importOriginal() で本物のモジュールを読み込み、acquireWorktreeOwnershipOp だけを
// スパイに差し替え、他のエクスポートは本物のまま（`...actual`）返す。
vi.mock('../server/worktree-ownership-op.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../server/worktree-ownership-op.js')>();
  ownershipMocks.real = actual.acquireWorktreeOwnershipOp;
  ownershipMocks.acquire.mockImplementation(actual.acquireWorktreeOwnershipOp);
  return {
    ...actual,
    acquireWorktreeOwnershipOp: ownershipMocks.acquire,
  };
});

// 【補足】restoreWorktreeFromSessionSnapshot（スナップショットからワークツリーを再構築する本体）も
// 同様に「本物に委譲するスパイ」にする。呼ばれていないこと（＝ディスク変更前に拒否されたこと）の確認や、
// 復元途中で処理を一時停止させるレース検証に使う。
const restoreMocks = vi.hoisted(() => ({
  real: undefined as
    | typeof import('../server/session-worktree-restore.js').restoreWorktreeFromSessionSnapshot
    | undefined,
  restore: vi.fn(),
}));

vi.mock('../server/session-worktree-restore.js', async (importOriginal) => {
  const actual =
    await importOriginal<
      typeof import('../server/session-worktree-restore.js')
    >();
  restoreMocks.real = actual.restoreWorktreeFromSessionSnapshot;
  restoreMocks.restore.mockImplementation(
    actual.restoreWorktreeFromSessionSnapshot,
  );
  return {
    ...actual,
    restoreWorktreeFromSessionSnapshot: restoreMocks.restore,
  };
});

// 【補足】vi.mock の後でテスト対象を import している（vi.mock は巻き上げられるので順序上の必須ではないが、
// モック適用後のモジュールを読むことを読み手に明示する意図と思われる【推測】）。
import { registerSessionRoutes } from './session.js';

let root: string;

// 【補足】各テストごとに一時ディレクトリを作り、スパイの呼び出し履歴をクリアして実装を「本物へ委譲」に戻す。
// 前のテストで差し替えた実装（mockImplementation）が漏れないようにするため。
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), 'worktree-restore-route-'));
  ownershipMocks.acquire.mockClear();
  ownershipMocks.acquire.mockImplementation(ownershipMocks.real!);
  restoreMocks.restore.mockClear();
  restoreMocks.restore.mockImplementation(restoreMocks.real!);
});

afterEach(() => {
  vi.restoreAllMocks();
  rmSync(root, { recursive: true, force: true });
});

// 【補足】テスト用の Express アプリと偽のブリッジ（AcpSessionBridge）・ワークスペースランタイムを組み立てる。
// options:
// - primary: false なら「主（primary）ではない追加ワークスペース」として登録し、別途 primary ランタイムも作る
//   （非 primary ではリクエストボディで `cwd` を明示してワークスペースを選ぶ必要がある）。
// - internal: true なら内部会話（live-conversation）ランタイムとして扱う（ワークツリー復元は非対応）。
// - ssh: true なら SSH リモートワークスペースとして扱う（ローカル復元は 501 で拒否される）。
// - getLoadAdmissionSnapshot: 過負荷判定（ロードアドミッション）のスナップショットを差し込む。
// 戻り値には、ブリッジのスパイ群と、セッション状態を作るヘルパー（busy/idleLive/record/seed/markOwner）を含む。
function makeFixture(
  options: {
    primary?: boolean;
    internal?: boolean;
    ssh?: boolean;
    getLoadAdmissionSnapshot?: () => {
      enabled: boolean;
      overloaded: boolean;
      reason: 'cpu_load' | 'event_loop_lag' | 'observation_gap' | null;
      loadRatio: number;
      eventLoopLagP99Ms: number;
      sampledAtMs: number;
    };
  } = {},
) {
  const workspaceDir = realpathSync(mkdirTemp());
  const runtimeBaseDir = path.join(root, randomUUID());
  const service = new SessionService(workspaceDir, { runtimeBaseDir });
  let summary:
    | { hasActivePrompt: boolean; pendingInteractionCount: number }
    | undefined;
  // 【補足】summary が未設定なら「ブリッジ上にライブのセッションが無い（オフライン）」を表す
  // SessionNotFoundError を投げる。busy()/idleLive() で summary を設定するとライブ扱いになる。
  const getSessionSummary = vi.fn(() => {
    if (!summary) throw new SessionNotFoundError('offline');
    return summary;
  });
  const loadSession = vi.fn(
    async (req: { sessionId: string; workspaceCwd: string }) => ({
      sessionId: req.sessionId,
      workspaceCwd: req.workspaceCwd,
      currentCwd: req.workspaceCwd,
      attached: false,
      state: { phase: 'loaded-after-restore' },
      compactedReplay: [],
      liveJournal: [],
    }),
  );
  const changeSessionCwd = vi.fn(
    async (sessionId: string, req: { path: string }) => ({
      sessionId,
      previousCwd: '',
      newCwd: realpathSync(req.path),
      warnings: [],
    }),
  );
  const setSessionWorktree = vi.fn();
  // 【補足】`as unknown as AcpSessionBridge` は、必要なメソッドだけを持つオブジェクトを型チェックを
  // 迂回して本物の型として扱うための二段キャスト（Java のダウンキャストと違い実行時チェックは無い）。
  const bridge = {
    getSessionSummary,
    loadSession,
    changeSessionCwd,
    setSessionWorktree,
    killSession: vi.fn(async () => true),
    detachClient: vi.fn(async () => {}),
  } as unknown as AcpSessionBridge;
  const runtime = {
    workspaceId: randomUUID(),
    workspaceCwd: workspaceDir,
    sessionRuntimeBaseDir: runtimeBaseDir,
    primary: options.primary !== false,
    trusted: true,
    env: {
      mode: 'parent-process',
      overlayKeys: [],
      effectiveEnv: process.env,
    },
    bridge,
    routeFileSystemFactory: options.ssh ? { sshWorkspace: {} } : {},
    ...(options.internal ? { provenance: 'live-conversation' } : {}),
  } as unknown as WorkspaceRuntime;
  // 【補足】非 primary のテストでは、レジストリに primary ランタイムが必ず 1 つ必要なため、
  // 別ディレクトリを指す primary ランタイムを先頭に追加する。
  const runtimes = [runtime];
  if (!runtime.primary) {
    const primaryWorkspaceCwd = path.join(root, 'primary-workspace');
    mkdirSync(primaryWorkspaceCwd, { recursive: true });
    runtimes.unshift({
      ...runtime,
      workspaceId: randomUUID(),
      workspaceCwd: primaryWorkspaceCwd,
      sessionRuntimeBaseDir: `${runtimeBaseDir}-primary-auxiliary`,
      primary: true,
    } as WorkspaceRuntime);
  }
  const app = express();
  app.use(express.json());
  registerSessionRoutes(app, {
    boundWorkspace: workspaceDir,
    bridge,
    workspaceRegistry: createWorkspaceRegistry(runtimes),
    archiveCoordinator: new SessionArchiveCoordinator(),
    mutate: () => (_req, _res, next) => next(),
    sendBridgeError,
    sessionShellCommandEnabled: true,
    languageCodes: ['en'],
    ...(options.getLoadAdmissionSnapshot
      ? { getLoadAdmissionSnapshot: options.getLoadAdmissionSnapshot }
      : {}),
  });
  const worktreeDir = path.join(workspaceDir, '.qwen', 'worktrees', 'task');

  return {
    app,
    runtime,
    service,
    getSessionSummary,
    loadSession,
    changeSessionCwd,
    setSessionWorktree,
    worktreeDir,
    busy(): void {
      summary = { hasActivePrompt: true, pendingInteractionCount: 1 };
    },
    idleLive(): void {
      summary = { hasActivePrompt: false, pendingInteractionCount: 0 };
    },
    // 【補足】record(): セッションのトランスクリプト（JSONL 形式の会話記録）を 1 行書き、ワークツリーの
    // サイドカー情報（WorktreeSession）を返す（サイドカーファイル自体はまだ書かない）。
    // removed=true なら `worktreeRemoved.archiveKey` を持たせ、「ワークツリーは削除済みでスナップショット
    // アーカイブだけが残っている」状態を表す。
    record(sessionId: string, removed = true): WorktreeSession {
      const sidecar: WorktreeSession = {
        slug: 'task',
        worktreePath: worktreeDir,
        worktreeBranch: '',
        originalCwd: workspaceDir,
        workspaceCwd: workspaceDir,
        originalBranch: 'main',
        originalHeadCommit: 'a'.repeat(40),
        ...(removed
          ? {
              worktreeRemoved: {
                archiveKey: `${sessionId}.1.1.worktree-snapshot.tar.gz`,
              },
            }
          : {}),
      };
      const record: ChatRecord = {
        uuid: 'u1',
        parentUuid: null,
        sessionId,
        timestamp: new Date(Date.UTC(2026, 0, 1)).toISOString(),
        type: 'user',
        provenance: 'real_user',
        cwd: workspaceDir,
        version: '1.0.0',
        message: { role: 'user', parts: [{ text: 'hello' }] },
      };
      const transcriptPath = service.getSessionTranscriptPath(sessionId);
      mkdirSync(path.dirname(transcriptPath), { recursive: true });
      writeFileSync(transcriptPath, `${JSON.stringify(record)}\n`);
      return sidecar;
    },
    // 【補足】seed(): record() に加えてサイドカーファイルも書き込み、セッションとワークツリーの
    // 紐付けをディスク上に作る。
    async seed(sessionId: string, removed = true): Promise<WorktreeSession> {
      const sidecar = this.record(sessionId, removed);
      await writeWorktreeSession(
        service.getWorktreeSessionPath(sessionId),
        sidecar,
      );
      return sidecar;
    },
    // 【補足】markOwner(): ワークツリーディレクトリを作り、その所有者セッションを示すマーカーファイルを
    // 排他的に作成する（復元処理が「このセッションが所有者である」証拠として参照する）。
    async markOwner(sessionId: string): Promise<void> {
      mkdirSync(worktreeDir, { recursive: true });
      await createWorktreeSessionMarkerExclusive(worktreeDir, sessionId);
    },
  };
}

function mkdirTemp(): string {
  return mkdtempSync(path.join(root, 'workspace-'));
}

// 【補足】外部から resolve() できる Promise を作るヘルパー（いわゆる Deferred）。非同期処理の途中で
// 一時停止させたり、「ある地点に到達した」ことを待ったりしてレースを決定的に再現するために使う。
// `let resolve!:` の `!` は「Promise コンストラクタ内で同期的に代入される」ことをコンパイラに伝える構文。
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

// 【補足】不正なリクエストボディと、期待される 400 応答の組の一覧。it.each で各ケースを
// worktree-restore と load の両ルートに対して検証する（両ルートで同じ入力検証が共有されていることの確認）。
// 末尾の `as const` はリテラル型のまま（readonly タプル）として推論させる TypeScript 構文。
const invalidRestoreRequests = [
  {
    name: 'historyPageSize',
    body: { historyPageSize: 0 },
    response: {
      error: `\`historyPageSize\` must be between 1 and ${SESSION_TRANSCRIPT_MAX_LIMIT}`,
      code: 'invalid_transcript_limit',
      maxLimit: SESSION_TRANSCRIPT_MAX_LIMIT,
    },
  },
  {
    name: 'approvalMode',
    body: { approvalMode: 'invalid' },
    response: {
      error: '`approvalMode` must be a known approval mode when provided',
      code: 'invalid_approval_mode',
      allowed: APPROVAL_MODES,
    },
  },
  {
    name: 'liveReplayMode',
    body: { liveReplayMode: 'invalid' },
    response: {
      error: '`liveReplayMode` must be `full` or `summary`',
      code: 'invalid_live_replay_mode',
    },
  },
  {
    name: 'compactedReplayMode',
    body: { compactedReplayMode: 'invalid' },
    response: {
      error: '`compactedReplayMode` must be `full` or `summary`',
      code: 'invalid_compacted_replay_mode',
    },
  },
  {
    name: 'reserved source',
    body: { sourceType: 'agent' },
    response: {
      error:
        'The requested session source is reserved for daemon-owned agent sessions.',
      code: 'reserved_session_source',
    },
  },
] as const;

describe('POST /session/:id/worktree-restore', () => {
  // 【補足】削除済みワークツリー（保持スナップショットのみ）を持つセッションに通常の load/resume を
  // 行うと、409 worktree_restore_unavailable で拒否され、worktree-restore を先に使うよう案内されることを検証。
  // ブリッジ操作・復元・ディレクトリ作成が一切起きず、サイドカーの archiveKey も保持されたままであることも確認する
  // （通常 load でスナップショット情報を壊さないため）。
  it.each(['load', 'resume'] as const)(
    'requires snapshot restoration before ordinary %s without bridge effects',
    async (action) => {
      const fixture = makeFixture();
      const id = randomUUID();
      await fixture.seed(id);

      const response = await request(fixture.app)
        .post(`/session/${id}/${action}`)
        .send({});

      expect(response.status).toBe(409);
      expect(response.body).toEqual({
        error:
          'This session has a retained worktree. Use /session/:id/worktree-restore before ordinary load or resume.',
        code: 'worktree_restore_unavailable',
        sessionId: id,
      });
      expect(fixture.loadSession).not.toHaveBeenCalled();
      expect(fixture.changeSessionCwd).not.toHaveBeenCalled();
      expect(fixture.setSessionWorktree).not.toHaveBeenCalled();
      expect(restoreMocks.restore).not.toHaveBeenCalled();
      expect(existsSync(fixture.worktreeDir)).toBe(false);
      const preserved = await readWorktreeSessionStrict(
        fixture.service.getWorktreeSessionPath(id),
      );
      expect(preserved.state).toBe('valid');
      if (preserved.state === 'valid') {
        expect(preserved.session.worktreeRemoved?.archiveKey).toBe(
          `${id}.1.1.worktree-snapshot.tar.gz`,
        );
      }
    },
  );

  // 【補足】不正な入力は、ワークツリー復元にも通常 load にも進む前に 400 で拒否されることを検証する。
  // 復元処理を「成功するモック」にしておき、それでも呼ばれないことで検証順序（入力検証が先）を保証する。
  it.each(invalidRestoreRequests)(
    'rejects invalid $name before either worktree restoration or ordinary load',
    async ({ body, response: expectedBody }) => {
      for (const route of ['worktree-restore', 'load'] as const) {
        const fixture = makeFixture();
        const id = randomUUID();
        const binding = await fixture.seed(id, false);
        await fixture.markOwner(id);
        restoreMocks.restore.mockImplementation(async () => ({
          session: binding,
          branch: '',
          reconstructed: true,
        }));

        const response = await request(fixture.app)
          .post(`/session/${id}/${route}`)
          .send(body);

        expect(response.status).toBe(400);
        expect(response.body).toEqual(expectedBody);
        expect(restoreMocks.restore).not.toHaveBeenCalled();
        expect(fixture.loadSession).not.toHaveBeenCalled();
      }
    },
  );

  // 【補足】仮想サブエージェントのセッション ID（`subagent.<base64url>.<base64url>` 形式）と、
  // 内部会話ランタイムのセッションは、復元に進む前に 400 unsupported_action で拒否されることを検証する。
  it('rejects virtual-subagent and internal sessions before restoring', async () => {
    const fixture = makeFixture();
    const parentId = randomUUID();
    const virtualId = `subagent.${Buffer.from(parentId).toString('base64url')}.${Buffer.from('branch').toString('base64url')}`;
    const virtual = await request(fixture.app)
      .post(`/session/${encodeURIComponent(virtualId)}/worktree-restore`)
      .send({});
    expect(virtual.status).toBe(400);
    expect(virtual.body.code).toBe('unsupported_action');

    const internal = makeFixture({ internal: true });
    const id = randomUUID();
    const response = await request(internal.app)
      .post(`/session/${id}/worktree-restore`)
      .send({ cwd: internal.runtime.workspaceCwd });
    expect(response.status).toBe(400);
    expect(response.body.code).toBe('unsupported_action');
    expect(restoreMocks.restore).not.toHaveBeenCalled();
  });

  // 【補足】SSH ワークスペースではローカルでの復元を行わず、501 ssh_workspace_operation_unsupported を
  // 返すことを検証する（リモート側のクライアント経由で復元させる設計）。
  it('rejects SSH without accepting local restoration authority', async () => {
    const fixture = makeFixture({ ssh: true });
    const response = await request(fixture.app)
      .post(`/session/${randomUUID()}/worktree-restore`)
      .send({ cwd: fixture.runtime.workspaceCwd });
    expect(response.status).toBe(501);
    expect(response.body.code).toBe('ssh_workspace_operation_unsupported');
    expect(restoreMocks.restore).not.toHaveBeenCalled();
  });

  // 【補足】ライブで処理中（アクティブなプロンプトや保留中の対話がある）のセッションは 409
  // worktree_restore_active で拒否し、再構築も load も始めないことを検証する。
  it('keeps a busy session and never starts reconstruction or load', async () => {
    const fixture = makeFixture();
    const id = randomUUID();
    await fixture.seed(id);
    fixture.busy();
    const response = await request(fixture.app)
      .post(`/session/${id}/worktree-restore`)
      .send({});
    expect(response.status).toBe(409);
    expect(response.body.code).toBe('worktree_restore_active');
    expect(restoreMocks.restore).not.toHaveBeenCalled();
    expect(fixture.loadSession).not.toHaveBeenCalled();
  });

  // 【補足】スナップショットのアーカイブ実体が存在しない（seed は archiveKey だけを書く）場合、
  // 復元処理が投げる WorktreeRestoreUnavailableError が、型付きの 409 応答（code と sessionId 付き）に
  // 変換されることを検証する。非 primary ワークスペース（cwd 明示）の経路で確認している。
  it('maps an unavailable selected snapshot pair to a typed 409', async () => {
    const fixture = makeFixture({ primary: false });
    const id = randomUUID();
    await fixture.seed(id);
    const response = await request(fixture.app)
      .post(`/session/${id}/worktree-restore`)
      .send({ cwd: fixture.runtime.workspaceCwd });
    expect(response.body).toMatchObject({
      code: 'worktree_restore_unavailable',
      error: 'The snapshot pair for this session is unavailable',
      sessionId: id,
    });
    expect(response.status).toBe(409);
  });

  // 【補足】最も重要なレース検証。復元直後〜通常 load でセッションがライブ登録されるまでの間に、
  // 待ち行列に入ったリテンション掃除（sweep）が復元したばかりのチェックアウトを削除しないことを確認する。
  // 手順:
  // 1. 保持上限 1 のリポジトリに古い（dirty な）セッションと新しいセッションを作り、sweep で古い方を削除させる。
  // 2. worktree-restore を開始し、復元本体の完了直後（所有権ロック保持中・load 前）で一時停止させる。
  // 3. その状態で別の sweep を開始し、同じワークツリーパスの所有権ロック待ちに入ったことを確認する
  //    （acquire スパイで到達を検知）。sweep は完了せず、チェックアウトとサイドカーは残っていること。
  // 4. 復元を再開 → load が 1 回呼ばれてライブ登録され、待っていた sweep は何も削除しないこと。
  // 5. クライアントを切断（detach）してライブでなくなると、次の sweep で削除されること。
  // 6. 復元後の load が失敗した場合（500）は、セッションはライブにならず、チェックアウトは残るが
  //    次の sweep で回収されること。
  // 最後の引数 30_000 はこのテストのタイムアウト（ミリ秒）。
  it('holds a restored checkout until ordinary load registers against queued retention', async () => {
    const target = makeRetentionRepo(root, 'primary');
    configureRetention(target, 1);
    const state = await makeRetainedSession(target, {
      slug: 'restore-register-race',
      dirty: true,
      activity: '2026-01-01T00:00:00.000Z',
    });
    const newer = await makeRetainedSession(target, {
      slug: 'restore-register-newer-control',
      activity: '2026-01-02T00:00:00.000Z',
    });
    // 【補足】liveSessions はブリッジ上でライブなセッション ID の集合を模したもの。load で追加、
    // detach/kill で削除し、getSessionSummary はこれに基づいてライブ/オフラインを返す。
    const liveSessions = new Set<string>();
    const loadSession = vi.fn(
      async (req: { sessionId: string; workspaceCwd: string }) => {
        liveSessions.add(req.sessionId);
        return {
          sessionId: req.sessionId,
          clientId: 'restore-client',
          workspaceCwd: req.workspaceCwd,
          currentCwd: req.workspaceCwd,
          attached: true,
          hasActivePrompt: false,
          compactedReplay: [],
          liveJournal: [],
        };
      },
    );
    const bridge = {
      getSessionSummary: vi.fn((sessionId: string) => {
        if (!liveSessions.has(sessionId)) {
          throw new SessionNotFoundError(sessionId);
        }
        return { hasActivePrompt: false, pendingInteractionCount: 0 };
      }),
      loadSession,
      changeSessionCwd: vi.fn(
        async (sessionId: string, req: { path: string }) => ({
          sessionId,
          previousCwd: '',
          newCwd: realpathSync(req.path),
          warnings: [],
        }),
      ),
      setSessionWorktree: vi.fn(),
      detachClient: vi.fn(async (sessionId: string) => {
        liveSessions.delete(sessionId);
      }),
      killSession: vi.fn(async (sessionId: string) => {
        liveSessions.delete(sessionId);
        return true;
      }),
    } as unknown as AcpSessionBridge;
    Object.assign(target.runtime, {
      bridge,
      routeFileSystemFactory: {},
    });
    const coordinator = new SessionArchiveCoordinator();
    const registry = createWorkspaceRegistry([target.runtime]);
    // 【補足】sweep はリテンション掃除を 1 回実行する。runWithWorkspaceRuntimeStorage は、本番と同様に
    // 「現在のワークスペースランタイム」を非同期コンテキスト（AsyncLocalStorage）に設定して実行するためのもの。
    const sweep = () =>
      runWithWorkspaceRuntimeStorage(target.runtime, () =>
        sweepWorktreeRetentionOnce(target.runtime, registry, coordinator),
      );
    expect(await sweep()).toMatchObject({ removed: [state.id] });
    expect(existsSync(state.worktreePath)).toBe(false);
    expect(existsSync(newer.worktreePath)).toBe(true);

    const app = express();
    app.use(express.json());
    registerSessionRoutes(app, {
      boundWorkspace: target.repo,
      bridge,
      workspaceRegistry: registry,
      archiveCoordinator: coordinator,
      mutate: () => (_req, _res, next) => next(),
      sendBridgeError,
      sessionShellCommandEnabled: true,
      languageCodes: ['en'],
    });
    // 【補足】restored: 復元本体が完了したことの通知。finishRestore: これが resolve されるまで
    // 復元処理（＝ルートハンドラ）を戻さず、所有権ロックを保持したまま停止させるためのゲート。
    const restored = deferred();
    const finishRestore = deferred();
    restoreMocks.restore.mockImplementation(async (options) => {
      const result = await restoreMocks.real!(options);
      restored.resolve();
      await finishRestore.promise;
      return result;
    });
    const restoring = request(app)
      .post(`/session/${state.id}/worktree-restore`)
      .send({})
      .then((response) => response);

    let queuedRetention: ReturnType<typeof sweep> | undefined;
    try {
      await restored.promise;
      expect(existsSync(state.worktreePath)).toBe(true);
      // The restore has taken its ownership lock; ordinary load is still
      // barriered, so the next same-path acquisition is the queued sweep.
      //
      // 日本語
      // 復元処理はすでに所有権ロックを取得済みで、通常 load はまだ待機（バリア）中である。したがって、
      // 同じパスに対する次のロック取得は、待ち行列に入ったリテンション掃除（sweep）によるものになる。
      const retentionAtOwnershipGate = deferred();
      ownershipMocks.acquire.mockImplementation(async (worktreeKey) => {
        if (worktreeKey === state.worktreePath) {
          retentionAtOwnershipGate.resolve();
        }
        return ownershipMocks.real!(worktreeKey);
      });
      let queuedSettled = false;
      queuedRetention = sweep().then((report) => {
        queuedSettled = true;
        return report;
      });
      // 【補足】sweep がロック待ちに到達したことを待ち、さらに setImmediate で 1 ティック進めてから、
      // sweep がまだ完了していない（ロックで止められている）ことを確認する。
      await retentionAtOwnershipGate.promise;
      await new Promise<void>((resolve) => setImmediate(resolve));

      expect(queuedSettled).toBe(false);
      expect(bridge.loadSession).not.toHaveBeenCalled();
      expect(existsSync(state.worktreePath)).toBe(true);
      const heldBinding = await readWorktreeSessionStrict(state.sidecarPath);
      expect(heldBinding.state).toBe('valid');
      if (heldBinding.state === 'valid') {
        expect(heldBinding.session.worktreeRemoved).toBeUndefined();
      }
      // 【補足】アーカイブ調停（SessionArchiveCoordinator）の newer セッション用の排他区間が詰まっていない
      // （デッドロックしていない）ことを、空の排他処理が完了することで確認している【推測】。
      await coordinator.runExclusiveMany([newer.id], async () => undefined);

      finishRestore.resolve();
      const response = await restoring;
      expect(response.status).toBe(200);
      expect(response.body.sessionId).toBe(state.id);
      expect(bridge.loadSession).toHaveBeenCalledTimes(1);
      expect(liveSessions.has(state.id)).toBe(true);
      expect(bridge.setSessionWorktree).toHaveBeenCalledWith(
        state.id,
        expect.objectContaining({ path: state.worktreePath }),
      );

      expect((await queuedRetention).removed).toEqual([]);
      expect(existsSync(state.worktreePath)).toBe(true);
      await bridge.detachClient(state.id, 'restore-client');
      expect((await sweep()).removed).toEqual([state.id]);
      expect(existsSync(state.worktreePath)).toBe(false);
      expect(existsSync(newer.worktreePath)).toBe(true);

      // 【補足】ここからは「復元は成功したが後続の load が失敗する」ケース。所有権の受け渡しが解放され、
      // ライブ登録されないので、次の sweep で回収できることを確認する。
      loadSession.mockImplementationOnce(async () => {
        throw new Error('load failed after snapshot restoration');
      });
      const failedLoad = await request(app)
        .post(`/session/${state.id}/worktree-restore`)
        .send({});
      expect(failedLoad.status).toBe(500);
      expect(liveSessions.has(state.id)).toBe(false);
      expect(existsSync(state.worktreePath)).toBe(true);
      expect((await sweep()).removed).toEqual([state.id]);
      expect(existsSync(state.worktreePath)).toBe(false);
    } finally {
      // 【補足】途中で expect が失敗しても、停止中の復元とキュー中の sweep を必ず完了させ、
      // 未完了の Promise や一時ディレクトリ削除との競合を残さないための後始末。
      finishRestore.resolve();
      await restoring;
      await queuedRetention;
    }
  }, 30_000);

  // 【補足】primary/非 primary の両方で、復元成功後に通常 load が 1 回呼ばれその結果が返ること、
  // および復元関数へ正しい sessionId・runtime と `explicitWorkspaceCwd`（ボディで cwd を明示したか）が
  // 渡されることを検証する。非 primary ではボディに cwd を指定するので explicitWorkspaceCwd=true になる。
  it.each([true, false])(
    'passes explicit owner evidence to restore and returns load for primary=%s',
    async (primary) => {
      const fixture = makeFixture({ primary });
      const id = randomUUID();
      const binding = await fixture.seed(id, false);
      await fixture.markOwner(id);
      restoreMocks.restore.mockResolvedValueOnce({
        session: binding,
        branch: '',
        reconstructed: true,
      });

      const response = await request(fixture.app)
        .post(`/session/${id}/worktree-restore`)
        .send(primary ? {} : { cwd: fixture.runtime.workspaceCwd });

      expect(response.status).toBe(200);
      expect(response.body.state).toEqual({
        phase: 'loaded-after-restore',
      });
      expect(fixture.loadSession).toHaveBeenCalledTimes(1);
      expect(restoreMocks.restore).toHaveBeenCalledWith(
        expect.objectContaining({
          sessionId: id,
          runtime: fixture.runtime,
          explicitWorkspaceCwd: !primary,
        }),
      );
    },
  );

  // 【補足】退役（retirement）処理でフェンスされたセッション（削除・移行などで今後の操作を禁止された状態）は、
  // ディスク変更前に 409 session_retirement_fenced で拒否されることを検証する。
  // ブリッジに getSessionRetirement を後付けし、ID の大文字小文字を無視して一致判定している。
  it('refuses a retirement-fenced session with 409 session_retirement_fenced before mutating disk', async () => {
    const fixture = makeFixture({ primary: true });
    const id = randomUUID();
    await fixture.seed(id, true);
    (
      fixture.runtime.bridge as unknown as {
        getSessionRetirement?: (sessionId: string) => unknown;
      }
    ).getSessionRetirement = (candidateId: string) =>
      candidateId.toLowerCase() === id.toLowerCase()
        ? {
            sessionId: id,
            operationId: 'op-retired',
            eventEpoch: 'epoch-1',
            state: 'retired',
          }
        : undefined;

    const response = await request(fixture.app)
      .post(`/session/${id}/worktree-restore`)
      .send({});

    expect(response.status).toBe(409);
    expect(response.body.code).toBe('session_retirement_fenced');
    expect(restoreMocks.restore).not.toHaveBeenCalled();
    expect(fixture.loadSession).not.toHaveBeenCalled();
  });

  // 【補足】過負荷時、ブリッジ上でライブでない「コールド」なセッションの復元は、新しい子プロセスを
  // 起動することになるため、ディスク変更前に 503 system_overloaded（Retry-After: 15 秒）で拒否されることを検証する。
  it('refuses a cold worktree restore with 503 system_overloaded before mutating disk when overloaded', async () => {
    const fixture = makeFixture({
      primary: true,
      getLoadAdmissionSnapshot: () => ({
        enabled: true,
        overloaded: true,
        reason: 'cpu_load',
        loadRatio: 2.9,
        eventLoopLagP99Ms: 320,
        sampledAtMs: Date.now(),
      }),
    });
    const id = randomUUID();
    const binding = await fixture.seed(id, false);
    await fixture.markOwner(id);
    restoreMocks.restore.mockResolvedValueOnce({
      session: binding,
      branch: '',
      reconstructed: true,
    });

    const response = await request(fixture.app)
      .post(`/session/${id}/worktree-restore`)
      .send({});

    expect(response.status).toBe(503);
    expect(response.headers['retry-after']).toBe('15');
    expect(response.body.code).toBe('system_overloaded');
    expect(restoreMocks.restore).not.toHaveBeenCalled();
    expect(fixture.loadSession).not.toHaveBeenCalled();
  });

  // 【補足】過負荷時でも、既にライブ（ウォーム）なセッションは新しい子プロセスを必要としないため、
  // 復元と load が許可されることを検証する（idleLive() でライブかつアイドルにしている）。
  it('allows an already-live warm session through worktree-restore while overloaded', async () => {
    const fixture = makeFixture({
      primary: true,
      getLoadAdmissionSnapshot: () => ({
        enabled: true,
        overloaded: true,
        reason: 'cpu_load',
        loadRatio: 2.9,
        eventLoopLagP99Ms: 320,
        sampledAtMs: Date.now(),
      }),
    });
    const id = randomUUID();
    const binding = await fixture.seed(id, false);
    await fixture.markOwner(id);
    fixture.idleLive();
    restoreMocks.restore.mockResolvedValueOnce({
      session: binding,
      branch: '',
      reconstructed: false,
    });

    const response = await request(fixture.app)
      .post(`/session/${id}/worktree-restore`)
      .send({});

    expect(response.status).toBe(200);
    expect(restoreMocks.restore).toHaveBeenCalledTimes(1);
    expect(fixture.loadSession).toHaveBeenCalledTimes(1);
  });

  // 【補足】ロードアドミッションが有効でも過負荷でなければ、コールドな復元も通常どおり許可されることを検証する。
  it('allows a cold worktree restore when load admission is enabled and healthy', async () => {
    const fixture = makeFixture({
      primary: true,
      getLoadAdmissionSnapshot: () => ({
        enabled: true,
        overloaded: false,
        reason: null,
        loadRatio: 0.4,
        eventLoopLagP99Ms: 12,
        sampledAtMs: Date.now(),
      }),
    });
    const id = randomUUID();
    const binding = await fixture.seed(id, false);
    await fixture.markOwner(id);
    restoreMocks.restore.mockResolvedValueOnce({
      session: binding,
      branch: '',
      reconstructed: true,
    });

    const response = await request(fixture.app)
      .post(`/session/${id}/worktree-restore`)
      .send({});

    expect(response.status).toBe(200);
    expect(restoreMocks.restore).toHaveBeenCalledTimes(1);
    expect(fixture.loadSession).toHaveBeenCalledTimes(1);
  });
});
