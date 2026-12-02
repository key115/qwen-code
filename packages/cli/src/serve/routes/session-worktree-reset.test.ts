/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import express, { type Response } from 'express';
import request from 'supertest';
import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from 'vitest';
import {
  GitWorktreeService,
  SessionService,
  WORKTREE_SESSION_FILE,
  createWorktreeSessionMarkerExclusive,
  readWorktreeSessionMarkerStrict,
  readWorktreeSessionStrict,
  writeWorktreeSession,
  WorktreeMarkerCommittedError,
  type ChatRecord,
  type WorktreeSession,
} from '@qwen-code/qwen-code-core';
import {
  SessionNotFoundError,
  type AcpSessionBridge,
} from '../acp-session-bridge.js';
import { sendBridgeError } from '../server/error-response.js';
import {
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';

// 【補足】このファイルの役割: デーモンの HTTP ルート `POST /session/:id/worktree-reset` を検証するテスト。
// このルート（./session.ts の registerSessionRoutes() 内 worktreeResetHandler）は、git worktree の
// チェックアウトを所有するセッションの「所有権」を、新しく起動する置き換え（replacement）セッションへ
// 移譲する（会話履歴をリセットしつつ同じチェックアウトで作業を続けるための機能）。移譲の主な手順:
// 1. ルートワークスペースで新セッションを起動（spawnOrAttach）し、チェックアウトへ cwd を移す
// 2. 旧/新のサイドカー（セッションに付随するワークツリー情報ファイル）を相互リンク
//    （旧に supersededBy=新、新に supersedes=旧）
// 3. チェックアウト内のマーカーファイル（所有者セッション ID）を新セッションへ切り替える（＝コミット点）
// 4. persisted-v1（永続化済み）状態を証明して応答する
// 途中でクラッシュした場合に備え、再実行時は「マーカー切り替え前なら巻き戻して作り直す（rollback）／
// 切り替え後なら仕上げる（resume）」という冪等な回復手順を持つ。詳細は
// docs/design/channel-named-sessions-part4b.md。
// - ブリッジ（AcpSessionBridge）は makeBridge() の偽物、サイドカー・マーカーの読み書きは本物を使い、
//   一部の core 関数をスパイで包んで任意の手順で停止・失敗させ、クラッシュの瞬間を再現する。

// 【補足】deleteDaemonSessionIfOrphan は、中断した移譲で作りかけだった置き換えセッションを
// （どのクライアントも接続していなければ）削除する関数。巻き戻し（rollback）経路で呼ばれたかの確認と、
// 「削除できなかった（false）」ケースの再現のためにモックする。
const archiveMocks = vi.hoisted(() => ({
  deleteDaemonSessionIfOrphan: vi.fn(),
}));

vi.mock('../server/session-archive.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../server/session-archive.js')>()),
  deleteDaemonSessionIfOrphan: archiveMocks.deleteDaemonSessionIfOrphan,
}));

// The transfer's crash windows sit between durable writes, so the cases that
// pin them observe the core primitives directly. Each spy delegates to the
// real implementation and is re-installed in `beforeEach`; individual cases
// override one call to park or fail the transfer at a chosen step.
//
// 日本語
// 移譲処理がクラッシュしうる時間窓は永続的な書き込みと書き込みの間にあるため、それを固定的に検証する
// ケースでは core のプリミティブ（基本関数）を直接観測する。各スパイは本物の実装に委譲し、`beforeEach`
// で毎回付け直される。個々のケースでは 1 回分の呼び出しだけを上書きし、選んだ手順で移譲を一時停止（park）
// させたり失敗させたりする。
// 【補足】`Pick<T, 'a' | 'b'>` は型 T から指定したプロパティだけを取り出すユーティリティ型。
type CoreTransferFns = Pick<
  typeof import('@qwen-code/qwen-code-core'),
  | 'writeWorktreeSession'
  | 'readWorktreeSessionStrict'
  | 'transferWorktreeSessionMarkerOwner'
>;
const coreMocks = vi.hoisted(() => ({
  real: {} as CoreTransferFns,
  writeWorktreeSession: vi.fn(),
  readWorktreeSessionStrict: vi.fn(),
  transferWorktreeSessionMarkerOwner: vi.fn(),
}));

// The shared restore core reads the sidecar through the module that defines
// it, not the barrel, so the deep path needs the same spy — otherwise the
// restore bypasses it and the call-count assertions below undercount. The
// real implementations are captured here rather than from the barrel:
// `importOriginal` does not bypass mocks transitively, so the barrel's
// "actual" sidecar reader is this very spy, and installing it as its own
// implementation would recurse.
//
// 日本語
// 共通の復元処理（restore core）は、バレル（index で再エクスポートしているまとめモジュール）ではなく、
// サイドカー読み取り関数を定義しているモジュールから直接読み込んでいる。そのため深いパス側にも同じスパイが
// 必要で、さもないと復元処理がスパイを迂回し、下の呼び出し回数の検証が実際より少なく数えてしまう。
// 本物の実装はバレルからではなくここで取得する: `importOriginal` はモックを推移的には迂回しないので、
// バレルの「本物」のサイドカー読み取り関数はまさにこのスパイであり、それを自分自身の実装として
// 設定すると無限再帰になってしまうため。
vi.mock(
  '@qwen-code/qwen-code-core/services/worktreeSessionService.js',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('@qwen-code/qwen-code-core/services/worktreeSessionService.js')
      >();
    coreMocks.real.writeWorktreeSession = actual.writeWorktreeSession;
    coreMocks.real.readWorktreeSessionStrict = actual.readWorktreeSessionStrict;
    return {
      ...actual,
      writeWorktreeSession: coreMocks.writeWorktreeSession,
      readWorktreeSessionStrict: coreMocks.readWorktreeSessionStrict,
    };
  },
);

// 【補足】パッケージのルート（バレル）側もモックし、ルートから import する呼び出し元（./session.ts など）にも
// 同じスパイを見せる。transferWorktreeSessionMarkerOwner（マーカーの所有者を切り替える＝移譲のコミット点）の
// 本物はここで取得している。
vi.mock('@qwen-code/qwen-code-core', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>();
  coreMocks.real.transferWorktreeSessionMarkerOwner =
    actual.transferWorktreeSessionMarkerOwner;
  return {
    ...actual,
    writeWorktreeSession: coreMocks.writeWorktreeSession,
    readWorktreeSessionStrict: coreMocks.readWorktreeSessionStrict,
    transferWorktreeSessionMarkerOwner:
      coreMocks.transferWorktreeSessionMarkerOwner,
  };
});

import { registerSessionRoutes } from './session.js';

const tmpRoot = mkdtempSync(path.join(tmpdir(), 'session-worktree-reset-'));
afterAll(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
});

// 【補足】`Awaited<ReturnType<...>>` は「メソッドの戻り値の Promise を解いた型」を取り出す型演算。
// readCreationMetadata は既定でチャネル由来（telegram）のセッションと返すようスタブ化する
// （ワークツリーリセットはチャネルの名前付きセッション向け機能のため【推測】）。
type CreationMetadata = Awaited<
  ReturnType<SessionService['readCreationMetadata']>
>;
const CHANNEL_METADATA: CreationMetadata = {
  sourceType: 'channel',
  sourceId: 'telegram',
};

// 【補足】各テスト前に、呼び出し履歴をクリアし、すべてのスパイを「本物に委譲」に戻す。
// 孤立セッション削除は既定で成功（true）とする。
beforeEach(() => {
  vi.clearAllMocks();
  archiveMocks.deleteDaemonSessionIfOrphan.mockResolvedValue(true);
  coreMocks.writeWorktreeSession.mockImplementation(
    coreMocks.real.writeWorktreeSession,
  );
  coreMocks.readWorktreeSessionStrict.mockImplementation(
    coreMocks.real.readWorktreeSessionStrict,
  );
  coreMocks.transferWorktreeSessionMarkerOwner.mockImplementation(
    coreMocks.real.transferWorktreeSessionMarkerOwner,
  );
  vi.spyOn(SessionService.prototype, 'readCreationMetadata').mockResolvedValue(
    CHANNEL_METADATA,
  );
});

afterEach(() => {
  vi.restoreAllMocks();
});

// 【補足】ブリッジの getSessionSummary() が返すライブセッション情報の簡易版。hasActivePrompt や
// pendingInteractionCount で「処理中」を、baseCommit / branch / worktree でセッション開始時の git 情報を表す。
interface SessionSummaryStub {
  hasActivePrompt: boolean;
  pendingInteractionCount?: number;
  baseCommit?: string;
  branch?: { name: string; baseBranch: string; baseCommit?: string };
  worktree?: {
    slug: string;
    path: string;
    branch: string;
    baseCommit?: string;
  };
}

interface FakeBridge {
  bridge: AcpSessionBridge;
  spawnedIds: string[];
  getSessionSummary: ReturnType<typeof vi.fn>;
  spawnOrAttach: ReturnType<typeof vi.fn>;
  changeSessionCwd: ReturnType<typeof vi.fn>;
  setSessionWorktree: ReturnType<typeof vi.fn>;
  clearSessionWorktree: ReturnType<typeof vi.fn>;
  severSessionClients: ReturnType<typeof vi.fn>;
  setSessionResetPending: ReturnType<typeof vi.fn>;
  clearSessionResetPending: ReturnType<typeof vi.fn>;
  loadSession: ReturnType<typeof vi.fn>;
  killSession: ReturnType<typeof vi.fn>;
  detachClient: ReturnType<typeof vi.fn>;
  setSummary(sessionId: string, summary: SessionSummaryStub): void;
}

// 【補足】偽のブリッジ（デーモンと ACP 子プロセス群の仲介役）を作る。
// - resetSupport: false にすると、ワークツリーリセットに必要なメソッド群（clearSessionWorktree /
//   severSessionClients / setSessionResetPending / clearSessionResetPending）を持たない古いブリッジを再現する。
// - deferralSupport: true にすると、復元時に保留した AskUserQuestion プロンプトの発火・破棄メソッドを持たせる。
// - spawnOrAttach は毎回新しい UUID を発行し、spawnedIds に記録する（どの ID が新規起動されたか確認用）。
// - setSummary() で登録したセッションだけが「ライブ」とみなされ、未登録なら SessionNotFoundError を投げる。
function makeBridge(
  options: { resetSupport?: boolean; deferralSupport?: boolean } = {},
): FakeBridge {
  const summaries = new Map<string, SessionSummaryStub>();
  const spawnedIds: string[] = [];
  const getSessionSummary = vi.fn((sessionId: string) => {
    const summary = summaries.get(sessionId);
    if (!summary) throw new SessionNotFoundError(sessionId);
    return summary;
  });
  const spawnOrAttach = vi.fn(async () => {
    const sessionId = randomUUID();
    spawnedIds.push(sessionId);
    return { sessionId, attached: false };
  });
  const changeSessionCwd = vi.fn(
    async (sessionId: string, req: { path: string }) => ({
      sessionId,
      previousCwd: '',
      newCwd: realpathSync(req.path),
      warnings: [],
    }),
  );
  const setSessionWorktree = vi.fn();
  const clearSessionWorktree = vi.fn();
  // The bridge reports whether the superseded entry is gone after its drain
  // loop; a child holding background work refuses the idle close and it
  // survives. Tests override this per case with mockResolvedValueOnce(false).
  //
  // 日本語
  // ブリッジは、置き換えられた（superseded）エントリがドレインループ後に消えたかどうかを報告する。
  // バックグラウンド作業を抱えた子プロセスはアイドル時のクローズを拒否し、生き残る。テストはケースごとに
  // mockResolvedValueOnce(false) でこれを上書きする。
  // 【補足】setSessionResetPending は旧セッションへの書き込みを禁止する「リセット保留」フェンスを張る関数。
  const severSessionClients = vi.fn(async () => true);
  const setSessionResetPending = vi.fn(() => true);
  const clearSessionResetPending = vi.fn();
  const loadSession = vi.fn(
    async (req: { sessionId: string; workspaceCwd: string }) => ({
      sessionId: req.sessionId,
      workspaceCwd: req.workspaceCwd,
      currentCwd: req.workspaceCwd,
      attached: false,
      clientId: undefined,
      hasActivePrompt: false,
    }),
  );
  const killSession = vi.fn(async () => true);
  const detachClient = vi.fn(async () => {});
  const bridge = {
    getSessionSummary,
    spawnOrAttach,
    changeSessionCwd,
    setSessionWorktree,
    loadSession,
    resumeSession: loadSession,
    killSession,
    detachClient,
    markSessionCatalogChanged: vi.fn(),
    deleteSessionAttachments: vi.fn(async () => {}),
    ...(options.resetSupport === false
      ? {}
      : {
          clearSessionWorktree,
          severSessionClients,
          setSessionResetPending,
          clearSessionResetPending,
        }),
    ...(options.deferralSupport
      ? {
          fireDeferredRestoreAskUserQuestionPrompt: vi.fn(() => true),
          discardDeferredRestoreAskUserQuestionPrompt: vi.fn(),
        }
      : {}),
  } as unknown as AcpSessionBridge;
  return {
    bridge,
    spawnedIds,
    getSessionSummary,
    spawnOrAttach,
    changeSessionCwd,
    setSessionWorktree,
    clearSessionWorktree,
    severSessionClients,
    setSessionResetPending,
    clearSessionResetPending,
    loadSession,
    killSession,
    detachClient,
    setSummary: (sessionId, summary) => {
      summaries.set(sessionId, summary);
    },
  };
}

// 【補足】テスト用の環境一式を作る: 一時ワークスペースとその中の `.qwen/worktrees/task` チェックアウト、
// SessionService、偽ブリッジ、primary ランタイム 1 つのレジストリ、ルート登録済みの Express アプリ。
// archiveCoordinator は排他制御なしで即実行するだけの簡易版。戻り値にはサイドカー・トランスクリプト・
// マーカーを読み書きするヘルパーを含む。
function makeFixture(
  options: {
    resetSupport?: boolean;
    deferralSupport?: boolean;
    onResponse?: (res: Response) => void;
  } = {},
) {
  const workspaceDir = path.join(tmpRoot, randomUUID());
  const slug = 'task';
  const worktreeDir = path.join(workspaceDir, '.qwen', 'worktrees', slug);
  mkdirSync(worktreeDir, { recursive: true });
  const runtimeBaseDir = path.join(tmpRoot, randomUUID());
  const sessionService = new SessionService(workspaceDir, { runtimeBaseDir });
  const fake = makeBridge(options);
  const runtime = {
    workspaceId: randomUUID(),
    workspaceCwd: workspaceDir,
    sessionRuntimeBaseDir: runtimeBaseDir,
    primary: true,
    trusted: true,
    env: {
      mode: 'parent-process',
      overlayKeys: [],
      effectiveEnv: process.env,
    },
    bridge: fake.bridge,
  } as unknown as WorkspaceRuntime;
  const app = express();
  app.use(express.json());
  // Registered before the routes so a case can hold the live response and
  // destroy its socket mid-transfer, the way an aborted caller does.
  //
  // 日本語
  // ルートより前に登録しておくことで、ケースがライブの応答オブジェクトを保持し、中断した呼び出し元と
  // 同じように移譲の途中でソケットを破棄できるようにする。
  if (options.onResponse) {
    const onResponse = options.onResponse;
    app.use((_req, res, next) => {
      onResponse(res);
      next();
    });
  }
  const registry = createWorkspaceRegistry([runtime]);
  registerSessionRoutes(app, {
    boundWorkspace: workspaceDir,
    bridge: fake.bridge,
    workspaceRegistry: registry,
    archiveCoordinator: {
      runSharedMany: async (_sessionIds, fn) => await fn(),
    } as Parameters<typeof registerSessionRoutes>[1]['archiveCoordinator'],
    mutate: () => (_req, _res, next) => next(),
    sendBridgeError,
    sessionShellCommandEnabled: true,
    languageCodes: ['en'],
  });
  const worktreeBranch = `worktree-${slug}`;
  const realTarget = realpathSync(worktreeDir);
  const candidateRoots = [
    path.join(realpathSync(workspaceDir), '.qwen', 'worktrees'),
  ];
  return {
    workspaceDir,
    slug,
    worktreeDir,
    worktreeBranch,
    realTarget,
    candidateRoots,
    sessionService,
    fake,
    app,
    async writeSidecar(
      sessionId: string,
      overrides: Partial<WorktreeSession> = {},
    ): Promise<void> {
      await writeWorktreeSession(
        sessionService.getWorktreeSessionPath(sessionId),
        {
          slug,
          worktreePath: worktreeDir,
          worktreeBranch,
          originalCwd: workspaceDir,
          workspaceCwd: workspaceDir,
          originalBranch: 'main',
          originalHeadCommit: 'abc123',
          ...overrides,
        },
      );
    },
    // The reset route resolves the session record through the transcript
    // store (resolveSessionIdForRestore): one head record whose cwd belongs
    // to the fixture workspace is enough to make the id resolvable.
    //
    // 日本語
    // リセットのルートは、トランスクリプトの保存領域を通じてセッション記録を解決する
    // （resolveSessionIdForRestore）。cwd がフィクスチャのワークスペースに属する先頭レコードが 1 件あれば、
    // その ID は解決可能になる。
    writeTranscript(sessionId: string): void {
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
      const transcriptPath = sessionService.getSessionTranscriptPath(sessionId);
      mkdirSync(path.dirname(transcriptPath), { recursive: true });
      writeFileSync(transcriptPath, `${JSON.stringify(record)}\n`, 'utf8');
    },
    readSidecar(sessionId: string) {
      return readWorktreeSessionStrict(
        sessionService.getWorktreeSessionPath(sessionId),
      );
    },
    readMarker() {
      return readWorktreeSessionMarkerStrict(worktreeDir);
    },
    createMarker(sessionId: string) {
      return createWorktreeSessionMarkerExclusive(worktreeDir, sessionId);
    },
    // The marker is git-excluded, so a task-local `git clean -xdf` removes it
    // from a checkout whose transfer already committed.
    //
    // 日本語
    // マーカーは git の除外対象なので、タスク内で `git clean -xdf` を実行すると、移譲が既にコミットされた
    // チェックアウトからも消えてしまう（removeMarker() はその状況を再現する）。
    removeMarker(): void {
      rmSync(path.join(worktreeDir, WORKTREE_SESSION_FILE), { force: true });
    },
  };
}

type Fixture = ReturnType<typeof makeFixture>;

// 【補足】サイドカーを読み、壊れて（invalid）いないことを確認したうえで、有効なら内容を、無ければ undefined を返す。
async function expectSidecar(
  fixture: Fixture,
  sessionId: string,
): Promise<WorktreeSession | undefined> {
  const read = await fixture.readSidecar(sessionId);
  expect(read.state).not.toBe('invalid');
  return read.state === 'valid' ? read.session : undefined;
}

// 【補足】チェックアウト内のマーカーが有効で、その所有者が指定セッションであることを確認する。
async function expectMarkerOwner(
  fixture: Fixture,
  sessionId: string,
): Promise<void> {
  const marker = await fixture.readMarker();
  expect(marker.state).toBe('valid');
  if (marker.state === 'valid') {
    expect(marker.sessionId).toBe(sessionId);
  }
}

describe('POST /session/:id/worktree-reset', () => {
  // 【補足】正常系: 新しい置き換えセッションが起動され、応答に新 ID・チェックアウトの実パス・worktree 情報・
  // persisted-v1 が返ること、ブリッジ操作（起動 → cwd 移動 → worktree 設定、旧セッションの worktree 解除・
  // クライアント切断・リセット保留フェンスの設定と解除）が行われること、サイドカーが相互リンクされ
  // マーカーが新セッションに移ること、孤立セッション削除が呼ばれないことを検証する。
  it('transfers worktree ownership to a fresh replacement session', async () => {
    const fixture = makeFixture();
    const oldId = randomUUID();
    fixture.writeTranscript(oldId);
    await fixture.writeSidecar(oldId);
    await fixture.createMarker(oldId);

    const res = await request(fixture.app)
      .post(`/session/${oldId}/worktree-reset`)
      .send({});

    expect(res.status).toBe(200);
    const newId = res.body.sessionId;
    expect(typeof newId).toBe('string');
    expect(newId).not.toBe(oldId);
    expect(res.body.currentCwd).toBe(fixture.realTarget);
    expect(res.body.worktree).toEqual({
      slug: fixture.slug,
      path: fixture.realTarget,
      branch: fixture.worktreeBranch,
      baseCommit: 'abc123',
      baseBranch: 'main',
    });
    expect(res.body.worktreeState).toBe('persisted-v1');

    // Worktree metadata at spawn keeps the replacement off a paired Managed
    // engine, as it does for a fresh worktree creation.
    //
    // 日本語
    // 起動時にワークツリーのメタデータを渡すことで、新規ワークツリー作成時と同様に、置き換えセッションが
    // ペアになった Managed エンジンに載らないようにする。
    expect(fixture.fake.spawnOrAttach).toHaveBeenCalledWith(
      expect.objectContaining({
        workspaceCwd: fixture.workspaceDir,
        sessionScope: 'thread',
        worktree: {
          slug: fixture.slug,
          path: fixture.realTarget,
          branch: fixture.worktreeBranch,
          baseCommit: 'abc123',
          baseBranch: 'main',
        },
      }),
    );
    expect(fixture.fake.changeSessionCwd).toHaveBeenCalledWith(
      newId,
      expect.objectContaining({ path: fixture.realTarget }),
    );
    expect(fixture.fake.setSessionWorktree).toHaveBeenCalledWith(newId, {
      slug: fixture.slug,
      path: fixture.realTarget,
      branch: fixture.worktreeBranch,
      baseCommit: 'abc123',
      baseBranch: 'main',
    });
    expect(fixture.fake.clearSessionWorktree).toHaveBeenCalledWith(oldId);
    expect(fixture.fake.severSessionClients).toHaveBeenCalledWith(oldId);
    expect(fixture.fake.setSessionResetPending).toHaveBeenCalledWith(oldId);
    expect(fixture.fake.clearSessionResetPending).toHaveBeenCalledWith(oldId);

    const oldSidecar = await expectSidecar(fixture, oldId);
    expect(oldSidecar?.supersededBy).toBe(newId);
    const newSidecar = await expectSidecar(fixture, newId);
    expect(newSidecar?.supersedes).toBe(oldId);
    expect(newSidecar?.supersededBy).toBeUndefined();
    await expectMarkerOwner(fixture, newId);
    expect(archiveMocks.deleteDaemonSessionIfOrphan).not.toHaveBeenCalled();
  });

  // 【補足】旧セッションの開始コミット（baseCommit）が置き換えセッションのトップレベル開始点として
  // 引き継がれ、worktree.baseCommit には別途ワークツリー作成時のコミットが入ることを検証する（R9-13 はレビュー指摘の番号と思われる【推測】）。
  it('carries the superseded session start onto the replacement (R9-13)', async () => {
    // The superseded plain session recorded start S; the worktree was created
    // at a later tip T (sidecar worktreeBase 'abc123'). The replacement must
    // carry S as its top-level start so its pre-handoff S..T commits stay in
    // the overview; T stays on worktree.baseCommit for the rewind classification.
    //
    // 日本語
    // 置き換えられる通常セッションは開始点 S を記録していた。ワークツリーはその後の先端 T で作られた
    // （サイドカーのワークツリー基点は 'abc123'）。置き換えセッションは S をトップレベルの開始点として
    // 引き継ぎ、引き継ぎ前の S..T のコミットが概要表示に残るようにしなければならない。T は巻き戻し
    // （rewind）の分類用に worktree.baseCommit に残す。
    const fixture = makeFixture();
    const oldId = randomUUID();
    fixture.writeTranscript(oldId);
    await fixture.writeSidecar(oldId);
    await fixture.createMarker(oldId);
    fixture.fake.setSummary(oldId, {
      hasActivePrompt: false,
      pendingInteractionCount: 0,
      baseCommit: 's'.repeat(40),
    });

    const res = await request(fixture.app)
      .post(`/session/${oldId}/worktree-reset`)
      .send({});

    expect(res.status).toBe(200);
    expect(fixture.fake.spawnOrAttach).toHaveBeenCalledWith(
      expect.objectContaining({
        baseCommit: 's'.repeat(40),
        worktree: expect.objectContaining({ baseCommit: 'abc123' }),
      }),
    );
  });

  // 【補足】サイドカーのワークツリーパスに「存在しないディレクトリ/..」が含まれていても、正しく正規化して
  // 移譲できることを検証する。
  it('transfers a checkout recorded with a `..` over a missing directory', async () => {
    // JS `fs.realpathSync` folds the `..` before walking; `.native` and
    // `fs.promises.realpath` would fail on the missing `nowhere` (POSIX), so
    // the reset would refuse (409) a checkout the restore attests and the
    // cleanup keys by its realpath.
    //
    // 日本語
    // JS の `fs.realpathSync` は辿る前に `..` を畳み込む。一方 `.native` 版や `fs.promises.realpath` は
    // （POSIX では）存在しない `nowhere` で失敗するため、復元処理が正当と認め、後始末処理がその realpath を
    // キーにしているチェックアウトを、リセットだけが（409 で）拒否してしまうことになる。
    const fixture = makeFixture();
    const oldId = randomUUID();
    fixture.writeTranscript(oldId);
    await fixture.writeSidecar(oldId, {
      worktreePath: [
        fixture.workspaceDir,
        'nowhere',
        '..',
        '.qwen',
        'worktrees',
        fixture.slug,
      ].join(path.sep),
    });
    await fixture.createMarker(oldId);

    const res = await request(fixture.app)
      .post(`/session/${oldId}/worktree-reset`)
      .send({});

    expect(res.status).toBe(200);
    expect(res.body.worktree.path).toBe(fixture.realTarget);
    await expectMarkerOwner(fixture, res.body.sessionId);
  });

  // 【補足】ワークツリーのサイドカーを持たないセッションは 409 worktree_reset_unsupported で拒否し、起動しないことを検証する。
  it('rejects with 409 when the session has no worktree sidecar', async () => {
    const fixture = makeFixture();
    const sessionId = randomUUID();
    fixture.writeTranscript(sessionId);

    const res = await request(fixture.app)
      .post(`/session/${sessionId}/worktree-reset`)
      .send({});

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('worktree_reset_unsupported');
    expect(res.body.sessionId).toBe(sessionId);
    expect(fixture.fake.spawnOrAttach).not.toHaveBeenCalled();
  });

  // 【補足】workspaceCwd を持たない旧形式のサイドカーは、所属ワークスペースを検証できないため非対応（409）とすることを検証する。
  it('rejects with 409 for a legacy sidecar without workspaceCwd', async () => {
    const fixture = makeFixture();
    const sessionId = randomUUID();
    fixture.writeTranscript(sessionId);
    await fixture.writeSidecar(sessionId, { workspaceCwd: undefined });
    await fixture.createMarker(sessionId);

    const res = await request(fixture.app)
      .post(`/session/${sessionId}/worktree-reset`)
      .send({});

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('worktree_reset_unsupported');
    expect(fixture.fake.spawnOrAttach).not.toHaveBeenCalled();
  });

  // 【補足】旧セッションが処理中（アクティブなプロンプトあり）なら 409 worktree_reset_active で拒否し、
  // サイドカー・マーカーを変更せず、張ったリセット保留フェンスも解除することを検証する。
  it('rejects with 409 while the old session has an active prompt', async () => {
    const fixture = makeFixture();
    const oldId = randomUUID();
    fixture.writeTranscript(oldId);
    await fixture.writeSidecar(oldId);
    await fixture.createMarker(oldId);
    fixture.fake.setSummary(oldId, {
      hasActivePrompt: true,
      pendingInteractionCount: 0,
    });

    const res = await request(fixture.app)
      .post(`/session/${oldId}/worktree-reset`)
      .send({});

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('worktree_reset_active');
    expect(res.body.sessionId).toBe(oldId);
    expect(fixture.fake.spawnOrAttach).not.toHaveBeenCalled();
    const oldSidecar = await expectSidecar(fixture, oldId);
    expect(oldSidecar?.supersededBy).toBeUndefined();
    await expectMarkerOwner(fixture, oldId);
    expect(fixture.fake.clearSessionResetPending).toHaveBeenCalledWith(oldId);
  });

  // 【補足】ロック取得後に拒否された場合でも所有権ロックが解放され、同じチェックアウトに対する後続の
  // load やリセットの再試行が成功することを検証する（ロックが漏れると以後の操作がすべて固まる）。
  it('releases the ownership lock after a refused transfer so the checkout stays usable', async () => {
    const fixture = makeFixture();
    const oldId = randomUUID();
    fixture.writeTranscript(oldId);
    await fixture.writeSidecar(oldId);
    await fixture.createMarker(oldId);
    // A refusal from inside the lock: the busy check runs after the transfer
    // acquired it, so this is the path where a leaked key would wedge every
    // later operation on the same checkout.
    //
    // 日本語
    // ロック内部からの拒否: 処理中チェックは移譲がロックを取得した後に実行されるので、これはキー（ロック）が
    // 漏れた場合に同じチェックアウトへの以後のすべての操作が固まってしまう経路である。
    fixture.fake.setSummary(oldId, {
      hasActivePrompt: true,
      pendingInteractionCount: 0,
    });

    const refused = await request(fixture.app)
      .post(`/session/${oldId}/worktree-reset`)
      .send({});

    expect(refused.status).toBe(409);
    expect(refused.body.code).toBe('worktree_reset_active');
    expect(fixture.fake.spawnOrAttach).not.toHaveBeenCalled();

    fixture.fake.setSummary(oldId, {
      hasActivePrompt: false,
      pendingInteractionCount: 0,
    });
    // Both take the same worktree-keyed lock. Awaited directly on purpose: a
    // refusal that leaked the key would hang here until the test times out.
    //
    // 日本語
    // どちらも同じワークツリー単位のロックを取る。意図的に直接 await している: キーを漏らした拒否があれば、
    // テストがタイムアウトするまでここで止まる。
    const load = await request(fixture.app)
      .post(`/session/${oldId}/load`)
      .send({});

    expect(load.status).toBe(200);
    expect(load.body.worktreeState).toBe('persisted-v1');

    const retry = await request(fixture.app)
      .post(`/session/${oldId}/worktree-reset`)
      .send({});

    expect(retry.status).toBe(200);
    expect(retry.body.sessionId).not.toBe(oldId);
    await expectMarkerOwner(fixture, retry.body.sessionId);
  });

  // 【補足】トランスクリプト（会話記録）が無いセッション ID は、サイドカーとマーカーがあっても 404 になることを検証する。
  it('rejects with 404 when the session record is missing', async () => {
    const fixture = makeFixture();
    const sessionId = randomUUID();
    // A valid worktree sidecar and marker must not rescue the request:
    // without a persisted transcript the resolver reports the id missing.
    //
    // 日本語
    // 有効なワークツリーのサイドカーとマーカーがあってもリクエストは救済されない: 永続化された
    // トランスクリプトが無ければ、解決処理はその ID を「存在しない」と報告する。
    await fixture.writeSidecar(sessionId);
    await fixture.createMarker(sessionId);

    const res = await request(fixture.app)
      .post(`/session/${sessionId}/worktree-reset`)
      .send({});

    expect(res.status).toBe(404);
    expect(res.body.code).toBe('session_not_found');
    expect(res.body.sessionId).toBe(sessionId);
    expect(fixture.fake.spawnOrAttach).not.toHaveBeenCalled();
  });

  // 【補足】ブリッジがリセット用メソッドを持たない場合は、実装の組み合わせ不備として 500 を返すことを検証する。
  it('fails with 500 when the bridge lacks worktree reset support', async () => {
    const fixture = makeFixture({ resetSupport: false });
    const sessionId = randomUUID();
    fixture.writeTranscript(sessionId);

    const res = await request(fixture.app)
      .post(`/session/${sessionId}/worktree-reset`)
      .send({});

    expect(res.status).toBe(500);
    expect(res.body.error).toBe('Bridge does not support worktree reset');
  });

  // 【補足】回復処理（コミット前の中断）: サイドカーは相互リンク済みだがマーカーはまだ旧セッションのまま
  // ＝コミット前にクラッシュした状態。この場合、作りかけの置き換えセッション（crashedId）を削除し、
  // そのサイドカーを消して巻き戻したうえで、新たに移譲をやり直すことを検証する。
  it('rolls back an interrupted pre-commit transfer and runs a fresh one', async () => {
    const fixture = makeFixture();
    const oldId = randomUUID();
    const crashedId = randomUUID();
    fixture.writeTranscript(oldId);
    fixture.writeTranscript(crashedId);
    await fixture.writeSidecar(oldId, { supersededBy: crashedId });
    await fixture.writeSidecar(crashedId, { supersedes: oldId });
    await fixture.createMarker(oldId);

    const res = await request(fixture.app)
      .post(`/session/${oldId}/worktree-reset`)
      .send({});

    expect(res.status).toBe(200);
    const newId = res.body.sessionId;
    expect(newId).not.toBe(crashedId);
    expect(newId).toBe(fixture.fake.spawnedIds[0]);
    expect(res.body.worktreeState).toBe('persisted-v1');

    expect(archiveMocks.deleteDaemonSessionIfOrphan).toHaveBeenCalledTimes(1);
    expect(archiveMocks.deleteDaemonSessionIfOrphan).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: crashedId }),
    );
    expect(await fixture.readSidecar(crashedId)).toEqual({
      state: 'missing',
    });

    const oldSidecar = await expectSidecar(fixture, oldId);
    expect(oldSidecar?.supersededBy).toBe(newId);
    const newSidecar = await expectSidecar(fixture, newId);
    expect(newSidecar?.supersedes).toBe(oldId);
    await expectMarkerOwner(fixture, newId);
  });

  // 【補足】回復処理（コミット後の中断）: マーカーが既に置き換えセッションを指している＝コミット済みの状態。
  // この場合は新しく起動せず、既存の置き換えセッションで残りの手順（旧セッションの worktree 解除・
  // クライアント切断）を仕上げ、同じ結果を返す（冪等）ことを検証する。
  it('resumes a committed transfer idempotently without respawning', async () => {
    const fixture = makeFixture();
    const oldId = randomUUID();
    const replacementId = randomUUID();
    fixture.writeTranscript(oldId);
    fixture.writeTranscript(replacementId);
    await fixture.writeSidecar(oldId, { supersededBy: replacementId });
    await fixture.writeSidecar(replacementId, { supersedes: oldId });
    await fixture.createMarker(replacementId);

    const res = await request(fixture.app)
      .post(`/session/${oldId}/worktree-reset`)
      .send({});

    expect(res.status).toBe(200);
    expect(res.body.sessionId).toBe(replacementId);
    expect(res.body.currentCwd).toBe(fixture.realTarget);
    expect(res.body.worktree).toEqual({
      slug: fixture.slug,
      path: fixture.realTarget,
      branch: fixture.worktreeBranch,
      baseCommit: 'abc123',
      baseBranch: 'main',
    });
    expect(res.body.worktreeState).toBe('persisted-v1');
    expect(res.body.attached).toBe(false);

    expect(fixture.fake.spawnOrAttach).not.toHaveBeenCalled();
    expect(fixture.fake.clearSessionWorktree).toHaveBeenCalledWith(oldId);
    expect(fixture.fake.severSessionClients).toHaveBeenCalledWith(oldId);
    expect(archiveMocks.deleteDaemonSessionIfOrphan).not.toHaveBeenCalled();

    const oldSidecar = await expectSidecar(fixture, oldId);
    expect(oldSidecar?.supersededBy).toBe(replacementId);
    await expectMarkerOwner(fixture, replacementId);
  });

  // 【補足】置き換えセッションがまだトランスクリプトを書いていない段階での中断でも、マーカーを基準に
  // 巻き戻しが行われることを検証する。
  it('rolls back an interrupted pre-commit transfer whose replacement has no transcript record', async () => {
    const fixture = makeFixture();
    const oldId = randomUUID();
    const crashedId = randomUUID();
    fixture.writeTranscript(oldId);
    // The crash left the sidecar pair linked before the replacement ever
    // persisted a record: the marker, not the record, decides the rollback.
    //
    // 日本語
    // クラッシュは、置き換えセッションがレコードを 1 件も永続化する前に、サイドカーの組をリンクした状態で
    // 残した。巻き戻すかどうかを決めるのはレコードではなくマーカーである。
    await fixture.writeSidecar(oldId, { supersededBy: crashedId });
    await fixture.writeSidecar(crashedId, { supersedes: oldId });
    await fixture.createMarker(oldId);

    const res = await request(fixture.app)
      .post(`/session/${oldId}/worktree-reset`)
      .send({});

    expect(res.status).toBe(200);
    const newId = res.body.sessionId;
    expect(newId).not.toBe(crashedId);
    expect(res.body.worktreeState).toBe('persisted-v1');

    expect(archiveMocks.deleteDaemonSessionIfOrphan).toHaveBeenCalledTimes(1);
    expect(archiveMocks.deleteDaemonSessionIfOrphan).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: crashedId }),
    );
    expect(await fixture.readSidecar(crashedId)).toEqual({ state: 'missing' });
    await expectMarkerOwner(fixture, newId);
  });

  // 【補足】作りかけの置き換えセッションにクライアントが接続していて削除できない（false）場合、
  // 巻き戻しを行わず 409 worktree_reset_invalid_state で拒否し、何も壊さないことを検証する（フェイルクローズ）。
  it('refuses a pre-commit rollback whose interrupted replacement survives', async () => {
    const fixture = makeFixture();
    const oldId = randomUUID();
    const crashedId = randomUUID();
    fixture.writeTranscript(oldId);
    await fixture.writeSidecar(oldId, { supersededBy: crashedId });
    await fixture.writeSidecar(crashedId, { supersedes: oldId });
    await fixture.createMarker(oldId);
    // `false` is a documented outcome, not an error: a client attached to the
    // interrupted replacement, so `requireZeroAttaches` bailed and it is still
    // live inside the checkout.
    //
    // 日本語
    // `false` はエラーではなく文書化された結果である: 中断された置き換えセッションにクライアントが接続して
    // いたため `requireZeroAttaches` が中止し、そのセッションはチェックアウト内でまだ生きている。
    archiveMocks.deleteDaemonSessionIfOrphan.mockResolvedValueOnce(false);

    const res = await request(fixture.app)
      .post(`/session/${oldId}/worktree-reset`)
      .send({});

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('worktree_reset_invalid_state');
    // Fail closed before the destructive writes: the survivor keeps both links
    // that name it, so nothing is dismantled and no second writer is spawned
    // into the same checkout beside it.
    //
    // 日本語
    // 破壊的な書き込みの前にフェイルクローズする: 生き残ったセッションは自分を指す両方のリンクを保持し続けるので、
    // 何も解体されず、同じチェックアウト内にそれと並ぶ 2 つ目の書き込み主体が起動されることもない。
    expect(fixture.fake.spawnOrAttach).not.toHaveBeenCalled();
    const oldSidecar = await expectSidecar(fixture, oldId);
    expect(oldSidecar?.supersededBy).toBe(crashedId);
    const crashedSidecar = await expectSidecar(fixture, crashedId);
    expect(crashedSidecar?.supersedes).toBe(oldId);
    await expectMarkerOwner(fixture, oldId);
    expect(fixture.fake.clearSessionWorktree).not.toHaveBeenCalled();
    expect(fixture.fake.severSessionClients).not.toHaveBeenCalled();
    // Nothing committed, so releasing the barrier is still this request's.
    // 何もコミットされていないので、バリア（リセット保留フェンス）の解除は依然としてこのリクエストの役目である。
    expect(fixture.fake.clearSessionResetPending).toHaveBeenCalledWith(oldId);
  });

  // 【補足】巻き戻しの途中（2 回目の書き込み）でディスク容量不足（ENOSPC）が起きた場合、旧→置き換えの
  // 後方リンクだけが残る「片側だけの組」になることを確認し、再試行時にそれを修復が必要な不整合として拒否し、
  // 2 つ目の置き換えセッションを起動しないことを検証する。
  it('leaves the backward link alone when the pre-commit rollback fails halfway', async () => {
    const fixture = makeFixture();
    const oldId = randomUUID();
    const crashedId = randomUUID();
    fixture.writeTranscript(oldId);
    await fixture.writeSidecar(oldId, { supersededBy: crashedId });
    await fixture.writeSidecar(crashedId, { supersedes: oldId });
    await fixture.createMarker(oldId);
    // The rollback's second write is the one that drops the backward link, so
    // an ENOSPC or a crash between the two leaves the residue this pins.
    //
    // 日本語
    // 巻き戻しの 2 回目の書き込みが後方リンクを外すものなので、その 2 つの間での ENOSPC やクラッシュは、
    // このテストが固定的に検証する残骸を残す。
    coreMocks.writeWorktreeSession.mockImplementationOnce(async () => {
      throw Object.assign(new Error('no space left on device'), {
        code: 'ENOSPC',
      });
    });

    const res = await request(fixture.app)
      .post(`/session/${oldId}/worktree-reset`)
      .send({});

    expect(res.status).toBe(500);
    // The forward link went first, so the residue is the backward link alone:
    // the replacement's sidecar is gone while `S_old` still names it.
    //
    // 日本語
    // 前方リンクが先に処理されたので、残骸は後方リンクだけになる: 置き換えセッションのサイドカーは消えたが、
    // `S_old`（旧セッションのサイドカー）はまだそれを指している。
    expect(await fixture.readSidecar(crashedId)).toEqual({ state: 'missing' });
    const oldSidecar = await expectSidecar(fixture, oldId);
    expect(oldSidecar?.supersededBy).toBe(crashedId);
    await expectMarkerOwner(fixture, oldId);

    // A retry refuses that disagreeing pair for repair instead of taking the
    // fresh path and spawning a second replacement beside the first.
    //
    // 日本語
    // 再試行は、新規移譲の経路に進んで 1 つ目の横に 2 つ目の置き換えセッションを起動するのではなく、
    // この食い違った組を修復対象として拒否する。
    const retry = await request(fixture.app)
      .post(`/session/${oldId}/worktree-reset`)
      .send({});

    expect(retry.status).toBe(409);
    expect(retry.body.code).toBe('worktree_reset_invalid_state');
    expect(fixture.fake.spawnOrAttach).not.toHaveBeenCalled();
  });

  // 【補足】置き換えセッションのトランスクリプトがまだ無くても、マーカーがコミット済みを示していれば
  // 起動し直さずに移譲を仕上げる（冪等な resume）ことを検証する。
  it('resumes a committed transfer idempotently when the replacement has no transcript record', async () => {
    const fixture = makeFixture();
    const oldId = randomUUID();
    const replacementId = randomUUID();
    fixture.writeTranscript(oldId);
    await fixture.writeSidecar(oldId, { supersededBy: replacementId });
    await fixture.writeSidecar(replacementId, { supersedes: oldId });
    await fixture.createMarker(replacementId);

    const res = await request(fixture.app)
      .post(`/session/${oldId}/worktree-reset`)
      .send({});

    expect(res.status).toBe(200);
    expect(res.body.sessionId).toBe(replacementId);
    expect(res.body.worktreeState).toBe('persisted-v1');
    expect(fixture.fake.spawnOrAttach).not.toHaveBeenCalled();
    expect(fixture.fake.clearSessionWorktree).toHaveBeenCalledWith(oldId);
    expect(fixture.fake.severSessionClients).toHaveBeenCalledWith(oldId);
    expect(archiveMocks.deleteDaemonSessionIfOrphan).not.toHaveBeenCalled();
    await expectMarkerOwner(fixture, replacementId);
  });

  // 【補足】コミット済みの移譲の後で `git clean -xdf` によりマーカーが消された場合、見た目は「コミット前の
  // クラッシュ」と同じになる。だが置き換えセッションがまだライブなので、巻き戻し（置き換えの削除）をせず
  // 409 で拒否し、何も壊さず、2 つ目の書き込み主体も起動しないことを検証する。
  it('refuses a marker-cleaned committed transfer while the replacement is live', async () => {
    const fixture = makeFixture();
    const oldId = randomUUID();
    fixture.writeTranscript(oldId);
    await fixture.writeSidecar(oldId);
    await fixture.createMarker(oldId);

    const committed = await request(fixture.app)
      .post(`/session/${oldId}/worktree-reset`)
      .send({});
    expect(committed.status).toBe(200);
    const replacementId = committed.body.sessionId;
    fixture.writeTranscript(replacementId);
    // The committed transfer cleared and severed the old session itself;
    // only the retry's bridge calls are under test from here on.
    //
    // 日本語
    // コミット済みの移譲は、旧セッションの worktree 解除と切断を自分で済ませている。ここから先は、
    // 再試行によるブリッジ呼び出しだけを検証対象にする（そのため呼び出し履歴をクリアする）。
    vi.clearAllMocks();
    // A `git clean -xdf` in the checkout removes the excluded marker, and the
    // committed replacement is still live on this daemon: the marker-missing
    // shape now reads exactly like the pre-commit crash shape.
    //
    // 日本語
    // チェックアウト内での `git clean -xdf` が除外対象のマーカーを消し、コミット済みの置き換えセッションは
    // このデーモン上でまだ生きている: マーカーが無い状態は、コミット前クラッシュの状態とまったく同じに見える。
    fixture.removeMarker();
    expect((await fixture.readMarker()).state).toBe('missing');
    fixture.fake.setSummary(replacementId, {
      hasActivePrompt: false,
      pendingInteractionCount: 0,
    });

    const retry = await request(fixture.app)
      .post(`/session/${oldId}/worktree-reset`)
      .send({});

    expect(retry.status).toBe(409);
    expect(retry.body.code).toBe('worktree_reset_invalid_state');
    // Nothing destructive ran and no second writer was spawned.
    // 破壊的な処理は何も実行されず、2 つ目の書き込み主体も起動されていない。
    expect(archiveMocks.deleteDaemonSessionIfOrphan).not.toHaveBeenCalled();
    expect(fixture.fake.clearSessionWorktree).not.toHaveBeenCalled();
    expect(fixture.fake.severSessionClients).not.toHaveBeenCalled();
    expect(fixture.fake.spawnOrAttach).not.toHaveBeenCalled();
    const replacementSidecar = await expectSidecar(fixture, replacementId);
    expect(replacementSidecar?.supersedes).toBe(oldId);
    const oldSidecar = await expectSidecar(fixture, oldId);
    expect(oldSidecar?.supersededBy).toBe(replacementId);
    expect(
      existsSync(
        fixture.sessionService.getSessionTranscriptPath(replacementId),
      ),
    ).toBe(true);
    expect((await fixture.readMarker()).state).toBe('missing');
    expect(fixture.fake.clearSessionResetPending).toHaveBeenCalledWith(oldId);
  });

  // 【補足】旧セッション側の後方リンク（supersededBy）だけがあり、置き換え側のサイドカーが無い食い違った組は、
  // 修復対象として 409 で拒否し、状態をそのまま残すことを検証する。
  it('refuses a pre-commit resume whose replacement sidecar is missing', async () => {
    const fixture = makeFixture();
    const oldId = randomUUID();
    const replacementId = randomUUID();
    fixture.writeTranscript(oldId);
    await fixture.writeSidecar(oldId, { supersededBy: replacementId });
    // The crash left the backward link but never persisted the forward one,
    // so the pair disagrees and the rollback the marker would authorize has
    // nothing to agree with. The transfer writes the backward link first
    // precisely so this is the shape such a crash leaves — a visible refusal
    // rather than a forward link no retry ever looks for.
    //
    // 日本語
    // クラッシュは後方リンクを残したが、前方リンクは永続化されなかった。そのため組が食い違い、マーカーが
    // 許可するはずの巻き戻しには突き合わせる相手が無い。移譲が後方リンクを先に書くのは、まさにこのような
    // クラッシュがこの形を残すようにするためである — 再試行が決して探さない前方リンクではなく、目に見える拒否になる。
    await fixture.createMarker(oldId);

    const res = await request(fixture.app)
      .post(`/session/${oldId}/worktree-reset`)
      .send({});

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('worktree_reset_invalid_state');
    expect(res.body.sessionId).toBe(oldId);
    // Fail-closed: the interrupted state survives untouched for repair.
    // フェイルクローズ: 中断された状態は修復のため手付かずのまま残る。
    expect(fixture.fake.spawnOrAttach).not.toHaveBeenCalled();
    expect(archiveMocks.deleteDaemonSessionIfOrphan).not.toHaveBeenCalled();
    expect(fixture.fake.clearSessionWorktree).not.toHaveBeenCalled();
    expect(fixture.fake.severSessionClients).not.toHaveBeenCalled();
    const oldSidecar = await expectSidecar(fixture, oldId);
    expect(oldSidecar?.supersededBy).toBe(replacementId);
    expect(await fixture.readSidecar(replacementId)).toEqual({
      state: 'missing',
    });
    await expectMarkerOwner(fixture, oldId);
    expect(fixture.fake.clearSessionResetPending).toHaveBeenCalledWith(oldId);
  });

  // 【補足】移譲時のサイドカー書き込み順序が「旧セッション（後方リンク supersededBy）→ 新セッション
  // （前方リンク supersedes）」であることを、スパイの呼び出し履歴から検証する。
  it('writes the backward supersede link before the forward one', async () => {
    const fixture = makeFixture();
    const oldId = randomUUID();
    fixture.writeTranscript(oldId);
    await fixture.writeSidecar(oldId);
    await fixture.createMarker(oldId);
    const writesBefore = coreMocks.writeWorktreeSession.mock.calls.length;

    const res = await request(fixture.app)
      .post(`/session/${oldId}/worktree-reset`)
      .send({});

    expect(res.status).toBe(200);
    const newId = res.body.sessionId;
    const oldSidecarPath = fixture.sessionService.getWorktreeSessionPath(oldId);
    const newSidecarPath = fixture.sessionService.getWorktreeSessionPath(newId);
    const transferWrites =
      coreMocks.writeWorktreeSession.mock.calls.slice(writesBefore);
    // The backward link is the only door into the resume classification, so
    // it has to be durable first: a crash between the two writes then leaves
    // the shape the case above refuses for repair, instead of a dangling
    // forward link that no retry ever sees (it would spawn a second
    // replacement and strand the first under an untyped 500 forever).
    //
    // 日本語
    // 後方リンクは resume 判定への唯一の入口なので、先に永続化されなければならない: そうすれば 2 つの書き込みの
    // 間でクラッシュしても、上のケースが修復のために拒否する形が残る。逆だと、どの再試行も気づかない宙に浮いた
    // 前方リンクが残る（2 つ目の置き換えセッションを起動し、1 つ目を型なしの 500 のもとに永遠に取り残してしまう）。
    expect(transferWrites.map((call) => call[0])).toEqual([
      oldSidecarPath,
      newSidecarPath,
    ]);
    expect(transferWrites[0]?.[1]).toMatchObject({ supersededBy: newId });
    expect(transferWrites[1]?.[1]).toMatchObject({ supersedes: oldId });
  });

  // 【補足】マーカーはコミット済みだが、置き換えセッションのサイドカーが別の無関係なセッションを
  // supersedes として指している（旧セッションを自分の前身と認めていない）場合、409 で拒否し、旧セッションを
  // 切断せず、リセット保留フェンスも解除しない（コミット後の拒否なので）ことを検証する。
  it('refuses a committed resume whose replacement links to another session', async () => {
    const fixture = makeFixture();
    const oldId = randomUUID();
    const replacementId = randomUUID();
    const unrelatedId = randomUUID();
    fixture.writeTranscript(oldId);
    await fixture.writeSidecar(oldId, { supersededBy: replacementId });
    await fixture.writeSidecar(replacementId, { supersedes: unrelatedId });
    await fixture.createMarker(replacementId);

    const res = await request(fixture.app)
      .post(`/session/${oldId}/worktree-reset`)
      .send({});

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('worktree_reset_invalid_state');
    expect(res.body.sessionId).toBe(oldId);
    // The marker committed ownership, so the idempotent finish must not
    // sever the old session against a replacement that disowns it.
    //
    // 日本語
    // マーカーは所有権をコミットしたが、冪等な仕上げ処理は、旧セッションを前身と認めない置き換えセッションを
    // 根拠に旧セッションを切断してはならない。
    expect(fixture.fake.spawnOrAttach).not.toHaveBeenCalled();
    expect(fixture.fake.clearSessionWorktree).not.toHaveBeenCalled();
    expect(fixture.fake.severSessionClients).not.toHaveBeenCalled();
    expect(archiveMocks.deleteDaemonSessionIfOrphan).not.toHaveBeenCalled();
    const oldSidecar = await expectSidecar(fixture, oldId);
    expect(oldSidecar?.supersededBy).toBe(replacementId);
    const replacementSidecar = await expectSidecar(fixture, replacementId);
    expect(replacementSidecar?.supersedes).toBe(unrelatedId);
    await expectMarkerOwner(fixture, replacementId);
    // The marker committed ownership, so this refusal is post-commit: the
    // superseded entry stays fenced for operator repair instead of being
    // re-admitted as a writer into a checkout the marker has handed over.
    //
    // 日本語
    // マーカーは所有権をコミットしたので、この拒否はコミット後のものである: 置き換えられたエントリは、
    // マーカーが既に引き渡したチェックアウトへの書き込み主体として再び受け入れられるのではなく、
    // 運用者による修復のためにフェンスされたまま残る。
    expect(fixture.fake.clearSessionResetPending).not.toHaveBeenCalled();
  });

  // 【補足】コミット済みの移譲を仕上げようとしたとき置き換えセッションが処理中なら、409 worktree_reset_active
  // （sessionId は置き換え側）で拒否し、フェンスは残したままにすること、処理が落ち着いた後の再試行で仕上げが
  // 完了しフェンスが解除される（取り残されない）ことを検証する。
  it('keeps the barrier armed when a committed resume finds the replacement busy', async () => {
    const fixture = makeFixture();
    const oldId = randomUUID();
    const replacementId = randomUUID();
    fixture.writeTranscript(oldId);
    await fixture.writeSidecar(oldId, { supersededBy: replacementId });
    await fixture.writeSidecar(replacementId, { supersedes: oldId });
    await fixture.createMarker(replacementId);
    // The replacement is a session in use — reached through the superseded
    // redirect and prompted by another client — so the idempotent finish
    // refuses instead of severing underneath it.
    //
    // 日本語
    // 置き換えセッションは使用中のセッションである（置き換え済みセッションからのリダイレクト経由で到達され、
    // 別のクライアントがプロンプトを送っている）。そのため冪等な仕上げ処理は、その下で切断を行うのではなく拒否する。
    fixture.fake.setSummary(replacementId, {
      hasActivePrompt: true,
      pendingInteractionCount: 0,
    });

    const res = await request(fixture.app)
      .post(`/session/${oldId}/worktree-reset`)
      .send({});

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('worktree_reset_active');
    expect(res.body.sessionId).toBe(replacementId);
    expect(fixture.fake.spawnOrAttach).not.toHaveBeenCalled();
    expect(fixture.fake.severSessionClients).not.toHaveBeenCalled();
    // This refusal is post-commit too — the marker named the replacement
    // before the request started — so the superseded entry stays fenced
    // rather than being re-admitted into a checkout it no longer owns.
    //
    // 日本語
    // この拒否もコミット後のものである（リクエスト開始前からマーカーは置き換えセッションを指していた）。
    // そのため置き換えられたエントリは、もう所有していないチェックアウトに再び受け入れられるのではなく、
    // フェンスされたまま残る。
    expect(fixture.fake.clearSessionResetPending).not.toHaveBeenCalled();

    // The protocol's answer to `worktree_reset_active` is "retry once it
    // settles", so the fence must not be stranded: the settled retry finishes
    // the severance and drops it.
    //
    // 日本語
    // `worktree_reset_active` に対するプロトコル上の答えは「落ち着いたら再試行」なので、フェンスが取り残されては
    // ならない: 落ち着いた後の再試行が切断を完了させ、フェンスを外す。
    fixture.fake.setSummary(replacementId, {
      hasActivePrompt: false,
      pendingInteractionCount: 0,
    });
    const retry = await request(fixture.app)
      .post(`/session/${oldId}/worktree-reset`)
      .send({});

    expect(retry.status).toBe(200);
    expect(retry.body.sessionId).toBe(replacementId);
    expect(fixture.fake.spawnOrAttach).not.toHaveBeenCalled();
    expect(fixture.fake.clearSessionResetPending).toHaveBeenCalledWith(oldId);
  });

  // 【補足】マーカーが第三者のセッションを指しているため切り替え（flip）に失敗した場合、起動済みの
  // 置き換えセッションを削除し、そのサイドカーを消し、旧セッションのリンクも元に戻す（補償処理）こと、
  // 旧セッションは切断せずフェンスも解除することを検証する（コミット前の失敗なので完全に巻き戻せる）。
  it('rolls back sidecars and the orphan replacement when the marker flip fails', async () => {
    const fixture = makeFixture();
    const oldId = randomUUID();
    const thirdPartyId = randomUUID();
    fixture.writeTranscript(oldId);
    await fixture.writeSidecar(oldId);
    await fixture.createMarker(thirdPartyId);

    const res = await request(fixture.app)
      .post(`/session/${oldId}/worktree-reset`)
      .send({});

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('worktree_reset_invalid_state');

    expect(fixture.fake.spawnOrAttach).toHaveBeenCalledTimes(1);
    const spawnedId = fixture.fake.spawnedIds[0]!;
    expect(archiveMocks.deleteDaemonSessionIfOrphan).toHaveBeenCalledTimes(1);
    expect(archiveMocks.deleteDaemonSessionIfOrphan).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: spawnedId }),
    );
    expect(await fixture.readSidecar(spawnedId)).toEqual({
      state: 'missing',
    });

    const oldSidecar = await expectSidecar(fixture, oldId);
    expect(oldSidecar?.supersededBy).toBeUndefined();
    await expectMarkerOwner(fixture, thirdPartyId);
    expect(fixture.fake.clearSessionWorktree).not.toHaveBeenCalled();
    expect(fixture.fake.severSessionClients).not.toHaveBeenCalled();
    expect(fixture.fake.clearSessionResetPending).toHaveBeenCalledWith(oldId);
  });

  // 【補足】切り替え失敗後の補償処理で、起動した置き換えセッションを削除できなかった（クライアントが接続済み）
  // 場合、リンクを消さずに残し、再試行時にそれを検出して 409 で拒否する（2 つ目を起動しない）ことを検証する。
  it('keeps the linked pair when the fresh rollback cannot reap its spawn', async () => {
    const fixture = makeFixture();
    const oldId = randomUUID();
    const thirdPartyId = randomUUID();
    fixture.writeTranscript(oldId);
    await fixture.writeSidecar(oldId);
    await fixture.createMarker(thirdPartyId);
    // The flip fails and the spawned replacement cannot be removed: a client
    // attached to it in the meantime, so it is still live in the checkout.
    //
    // 日本語
    // 切り替えは失敗し、起動された置き換えセッションは削除できない: その間にクライアントが接続したため、
    // チェックアウト内でまだ生きている。
    archiveMocks.deleteDaemonSessionIfOrphan.mockResolvedValueOnce(false);

    const res = await request(fixture.app)
      .post(`/session/${oldId}/worktree-reset`)
      .send({});

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('worktree_reset_invalid_state');
    const spawnedId = fixture.fake.spawnedIds[0]!;
    expect(archiveMocks.deleteDaemonSessionIfOrphan).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: spawnedId }),
    );
    // The compensation stops before unwriting the links, so the survivor stays
    // named on disk and a retry classifies it there instead of spawning a
    // second writer into the same checkout.
    //
    // 日本語
    // 補償処理はリンクを書き戻す前に止まる。そのため生き残ったセッションはディスク上で名前が残り、再試行は
    // 同じチェックアウトに 2 つ目の書き込み主体を起動するのではなく、そこでそれを判定する。
    const oldSidecar = await expectSidecar(fixture, oldId);
    expect(oldSidecar?.supersededBy).toBe(spawnedId);
    const spawnedSidecar = await expectSidecar(fixture, spawnedId);
    expect(spawnedSidecar?.supersedes).toBe(oldId);
    await expectMarkerOwner(fixture, thirdPartyId);
    expect(fixture.fake.severSessionClients).not.toHaveBeenCalled();

    const retry = await request(fixture.app)
      .post(`/session/${oldId}/worktree-reset`)
      .send({});

    expect(retry.status).toBe(409);
    expect(retry.body.code).toBe('worktree_reset_invalid_state');
    expect(fixture.fake.spawnOrAttach).toHaveBeenCalledTimes(1);
  });

  // 【補足】移譲の途中（起動直後、マーカー切り替え前）で呼び出し元が切断した場合、誰にも ID が届かない
  // 置き換えセッションをチェックアウト内に残さず削除（reap）し、旧セッションのサイドカーも元に戻すことを検証する。
  // 手順: spawnOrAttach をゲートで停止 → 応答のソケットを destroy() → ゲート解放 → 削除と巻き戻しの完了を待つ。
  // 本物の writeWorktreeSession をラップし、旧サイドカーを supersededBy なしで書き戻した時点を「巻き戻し完了」とみなす。
  it('reaps the spawned replacement when the caller disconnects before the flip', async () => {
    let liveResponse: Response | undefined;
    const fixture = makeFixture({
      onResponse: (res) => {
        liveResponse = res;
      },
    });
    const oldId = randomUUID();
    const spawnedId = randomUUID();
    fixture.writeTranscript(oldId);
    await fixture.writeSidecar(oldId);
    await fixture.createMarker(oldId);
    const oldSidecarPath = fixture.sessionService.getWorktreeSessionPath(oldId);

    // Park the transfer at the spawn so the socket can go away while the
    // handover is still running, before the marker flip commits it.
    //
    // 日本語
    // 起動の時点で移譲を一時停止させ、マーカーの切り替えでコミットされる前、引き渡しがまだ進行中の間に
    // ソケットが消えられるようにする。
    let releaseSpawn!: () => void;
    const spawnGate = new Promise<void>((resolve) => {
      releaseSpawn = resolve;
    });
    let resetAtSpawn!: () => void;
    const resetSpawned = new Promise<void>((resolve) => {
      resetAtSpawn = resolve;
    });
    fixture.fake.spawnOrAttach.mockImplementationOnce(async () => {
      resetAtSpawn();
      await spawnGate;
      return { sessionId: spawnedId, attached: false };
    });
    // The dead socket settles the caller's promise at once while the route
    // runs on, so the rollback signals its own progress: the reap is its first
    // act, and its last is restoring the old sidecar — whose payload has no
    // `supersededBy`, unlike the transfer's own write to that same path.
    //
    // 日本語
    // 切れたソケットは呼び出し元の Promise を即座に確定させるが、ルートの処理は走り続ける。そのため巻き戻しは
    // 自分の進捗を自分で通知する: 削除（reap）が最初の処理で、最後の処理は旧サイドカーの復元である — その内容は、
    // 同じパスへの移譲自身の書き込みと違って `supersededBy` を持たない。
    let reaped!: () => void;
    const reapCalled = new Promise<void>((resolve) => {
      reaped = resolve;
    });
    archiveMocks.deleteDaemonSessionIfOrphan.mockImplementationOnce(
      async () => {
        reaped();
        return true;
      },
    );
    let rollbackDone!: () => void;
    const rollbackFinished = new Promise<void>((resolve) => {
      rollbackDone = resolve;
    });
    const realWrite = coreMocks.real.writeWorktreeSession;
    coreMocks.writeWorktreeSession.mockImplementation(
      async (...args: Parameters<typeof realWrite>) => {
        const written = await realWrite(...args);
        if (args[0] === oldSidecarPath && args[1].supersededBy === undefined) {
          rollbackDone();
        }
        return written;
      },
    );

    const inFlight = request(fixture.app)
      .post(`/session/${oldId}/worktree-reset`)
      .send({})
      .then(
        (response) => response.status,
        () => undefined,
      );
    await resetSpawned;
    // The caller's budget expired: `fetchWithTimeout` aborts and the socket
    // goes away mid-transfer.
    //
    // 日本語
    // 呼び出し元の持ち時間が尽きた: `fetchWithTimeout` が中止し、移譲の途中でソケットが消える。
    liveResponse?.destroy();
    expect(liveResponse?.destroyed).toBe(true);
    releaseSpawn();
    // Without the disconnect guard neither signal ever arrives and this hangs
    // until the test times out.
    // 切断ガードが無ければ、どちらの通知も届かず、テストがタイムアウトするまでここで止まる。
    await reapCalled;
    await rollbackFinished;
    await inFlight;

    // The handover never committed and the replacement this request minted is
    // reaped instead of being left live in the checkout, holding a
    // registration whose id no caller ever received.
    //
    // 日本語
    // 引き渡しは一度もコミットされず、このリクエストが作った置き換えセッションは、どの呼び出し元も ID を
    // 受け取っていない登録を抱えたままチェックアウト内で生き残るのではなく、削除される。
    expect(archiveMocks.deleteDaemonSessionIfOrphan).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: spawnedId }),
    );
    await expectMarkerOwner(fixture, oldId);
    expect(await fixture.readSidecar(spawnedId)).toEqual({ state: 'missing' });
    const oldSidecar = await expectSidecar(fixture, oldId);
    expect(oldSidecar?.supersededBy).toBeUndefined();
    expect(fixture.fake.severSessionClients).not.toHaveBeenCalled();
    expect(fixture.fake.clearSessionWorktree).not.toHaveBeenCalled();
  });

  // 【補足】マーカー切り替え（コミット）後の手順（旧セッションのクライアント切断）が失敗した場合、
  // 巻き戻し（補償）は行わず 500 を返し、リンクとマーカーは置き換え側のまま、フェンスも残すことを検証する。
  // 再試行はコミット済み移譲の resume として切断を完了させ、フェンスを解除する（新たな起動はしない）。
  it('never compensates backwards when a step after the marker flip fails', async () => {
    const fixture = makeFixture();
    const oldId = randomUUID();
    fixture.writeTranscript(oldId);
    await fixture.writeSidecar(oldId);
    await fixture.createMarker(oldId);
    // Severing the superseded session's attaches is the last awaited step of
    // the transfer and runs after the flip already committed ownership.
    //
    // 日本語
    // 置き換えられたセッションの接続を切断することは、移譲で最後に await される手順であり、切り替えが
    // 所有権をコミットした後に実行される。
    fixture.fake.severSessionClients.mockRejectedValueOnce(
      new Error('client teardown failed'),
    );

    const res = await request(fixture.app)
      .post(`/session/${oldId}/worktree-reset`)
      .send({});

    expect(res.status).toBe(500);
    expect(res.body.error).toBe('client teardown failed');
    expect(fixture.fake.spawnOrAttach).toHaveBeenCalledTimes(1);
    const newId = fixture.fake.spawnedIds[0]!;
    // The failure is genuinely post-flip: the replacement was attested first.
    // この失敗は確かに切り替え後のものである: 置き換えセッションが先に証明（worktree 設定）されている。
    expect(fixture.fake.setSessionWorktree).toHaveBeenCalledWith(newId, {
      slug: fixture.slug,
      path: fixture.realTarget,
      branch: fixture.worktreeBranch,
      baseCommit: 'abc123',
      baseBranch: 'main',
    });
    // The checkout belongs to the replacement now, so the sidecar links stay
    // and the replacement is neither orphan-reaped nor replaced again.
    //
    // 日本語
    // チェックアウトは今や置き換えセッションのものなので、サイドカーのリンクは残り、置き換えセッションは
    // 孤立扱いで削除されることも、再び置き換えられることもない。
    await expectMarkerOwner(fixture, newId);
    const oldSidecarAfter = await expectSidecar(fixture, oldId);
    expect(oldSidecarAfter?.supersededBy).toBe(newId);
    const newSidecar = await expectSidecar(fixture, newId);
    expect(newSidecar?.supersedes).toBe(oldId);
    expect(archiveMocks.deleteDaemonSessionIfOrphan).not.toHaveBeenCalled();
    // The failure is post-commit, so releasing the barrier is not this
    // request's to do: the superseded entry stays fenced instead of being
    // re-admitted as a writer into the checkout the marker just handed over.
    //
    // 日本語
    // 失敗はコミット後なので、バリアの解除はこのリクエストの役目ではない: 置き換えられたエントリは、
    // マーカーが引き渡したばかりのチェックアウトへの書き込み主体として再び受け入れられるのではなく、
    // フェンスされたまま残る。
    expect(fixture.fake.clearSessionResetPending).not.toHaveBeenCalled();

    // The fence is not stranded: the retry resumes the committed transfer,
    // the severance completes, and the barrier is dropped there.
    //
    // 日本語
    // フェンスは取り残されない: 再試行がコミット済みの移譲を再開し、切断が完了し、そこでバリアが外される。
    const retry = await request(fixture.app)
      .post(`/session/${oldId}/worktree-reset`)
      .send({});

    expect(retry.status).toBe(200);
    expect(retry.body.sessionId).toBe(newId);
    expect(fixture.fake.spawnOrAttach).toHaveBeenCalledTimes(1);
    expect(fixture.fake.severSessionClients).toHaveBeenCalledTimes(2);
    expect(fixture.fake.clearSessionResetPending).toHaveBeenCalledWith(oldId);
  });

  // 【補足】マーカー切り替え関数自体が「マーカーは永続化済みだが後処理（ファイルハンドルの close）で失敗」
  // （WorktreeMarkerCommittedError）した場合も、コミット済みとして扱い巻き戻さないことを検証する。
  // 応答は invalid-state の 409 ではなく 500（再試行を促す）で、再試行は resume として完了する。
  it('never rolls back a marker flip whose post-commit tail failed', async () => {
    const fixture = makeFixture();
    const oldId = randomUUID();
    fixture.writeTranscript(oldId);
    await fixture.writeSidecar(oldId);
    await fixture.createMarker(oldId);
    const realTransfer = coreMocks.real.transferWorktreeSessionMarkerOwner;
    // Commit the flip for real, then fail the way the primitive's own
    // post-commit tail does: the marker handle's close runs after the marker
    // is durable and propagates with the marker intact.
    //
    // 日本語
    // 切り替えを本当にコミットし、その後でプリミティブ自身のコミット後の後処理と同じ形で失敗させる:
    // マーカーのハンドルの close はマーカーが永続化された後に実行され、マーカーを保ったまま例外が伝播する。
    coreMocks.transferWorktreeSessionMarkerOwner.mockImplementationOnce(
      async (...args: Parameters<typeof realTransfer>) => {
        await realTransfer(...args);
        throw new WorktreeMarkerCommittedError(args[2], {
          cause: Object.assign(new Error('i/o error, close'), {
            code: 'EIO',
          }),
        });
      },
    );

    const res = await request(fixture.app)
      .post(`/session/${oldId}/worktree-reset`)
      .send({});

    const newId = fixture.fake.spawnedIds[0]!;
    expect(archiveMocks.deleteDaemonSessionIfOrphan).not.toHaveBeenCalled();
    // Not the invalid-state 409, whose contract is that this request made no
    // destructive change: the marker already names the replacement.
    //
    // 日本語
    // invalid-state の 409 ではない。その契約は「このリクエストは破壊的な変更を何もしていない」ことだが、
    // マーカーは既に置き換えセッションを指している。
    expect(res.status).toBe(500);
    expect(res.body.code).toBeUndefined();
    expect(res.body.error).not.toMatch(/ownership state is invalid/);
    // The pre-flip rollback did not run: both sidecars and the replacement's
    // record survive, and the marker stays on the committed owner.
    //
    // 日本語
    // 切り替え前の巻き戻しは実行されなかった: 両方のサイドカーと置き換えセッションの記録は残り、
    // マーカーはコミットされた所有者のままである。
    const oldSidecar = await expectSidecar(fixture, oldId);
    expect(oldSidecar?.supersededBy).toBe(newId);
    const newSidecar = await expectSidecar(fixture, newId);
    expect(newSidecar?.supersedes).toBe(oldId);
    await expectMarkerOwner(fixture, newId);
    // The primitive's tail failed with ownership already moved, so the barrier
    // stays armed on the superseded entry rather than being released back into
    // a checkout the marker has handed to the replacement.
    //
    // 日本語
    // プリミティブの後処理は所有権が既に移った状態で失敗したので、バリアは、マーカーが置き換えセッションに
    // 引き渡したチェックアウトへ解放し戻されるのではなく、置き換えられたエントリ上に張られたまま残る。
    expect(fixture.fake.clearSessionResetPending).not.toHaveBeenCalled();

    // The response tells the caller to retry; the retry resumes the committed
    // transfer instead of spawning a second replacement.
    //
    // 日本語
    // 応答は呼び出し元に再試行を促す。再試行は 2 つ目の置き換えセッションを起動するのではなく、
    // コミット済みの移譲を再開する。
    const retry = await request(fixture.app)
      .post(`/session/${oldId}/worktree-reset`)
      .send({});

    expect(retry.status).toBe(200);
    expect(retry.body.sessionId).toBe(newId);
    expect(fixture.fake.spawnOrAttach).toHaveBeenCalledTimes(1);
    // The resumed severance completes, and that is what drops the fence.
    // 再開された切断が完了し、それによってフェンスが外される。
    expect(fixture.fake.clearSessionResetPending).toHaveBeenCalledWith(oldId);
  });

  // 【補足】旧セッションの子プロセスがバックグラウンド作業を抱えていて切断後も生き残った場合（severSessionClients
  // が false）、移譲自体は成功（200）としつつ supersededSessionLive: true で報告し、フェンスは残したまま、
  // killSession による強制終了にもエスカレートしないことを検証する。子が作業を手放した後の再試行で
  // 切断が完了し、フェンスが解除される。
  it('keeps the barrier armed and reports a superseded session that survives sever', async () => {
    const fixture = makeFixture();
    const oldId = randomUUID();
    fixture.writeTranscript(oldId);
    await fixture.writeSidecar(oldId);
    await fixture.createMarker(oldId);
    // The child holds background work, so the last detach's idle close is
    // refused and the superseded entry survives inside the checkout whose
    // ownership just moved.
    //
    // 日本語
    // 子プロセスはバックグラウンド作業を抱えているので、最後の detach によるアイドル時のクローズは拒否され、
    // 置き換えられたエントリは、所有権が移ったばかりのチェックアウト内で生き残る。
    fixture.fake.severSessionClients.mockResolvedValueOnce(false);

    const res = await request(fixture.app)
      .post(`/session/${oldId}/worktree-reset`)
      .send({});

    expect(res.status).toBe(200);
    const newId = res.body.sessionId;
    await expectMarkerOwner(fixture, newId);
    // The survivor stays fenced: the barrier is armed and never cleared.
    // 生き残ったセッションはフェンスされたまま: バリアは張られ、解除されない。
    expect(fixture.fake.setSessionResetPending).toHaveBeenCalledWith(oldId);
    expect(fixture.fake.clearSessionResetPending).not.toHaveBeenCalled();
    // Never escalate: killSession turns a close error into a channel kill,
    // and the replacement was spawned onto that same workspace-bound bridge.
    //
    // 日本語
    // 決してエスカレートしない: killSession はクローズのエラーをチャネル全体の kill に変えてしまい、
    // 置き換えセッションはまさにそのワークスペース専用のブリッジ上に起動されている（巻き添えで落ちてしまう）。
    expect(fixture.fake.killSession).not.toHaveBeenCalled();
    // And the 200 reports the hold instead of certifying a severance that did
    // not happen.
    //
    // 日本語
    // そして 200 応答は、起きていない切断を証明するのではなく、保持されている（生き残っている）ことを報告する。
    expect(res.body.supersededSessionLive).toBe(true);

    // A retry while the child still holds takes the committed resume path and
    // must report the same hold rather than clear the barrier.
    //
    // 日本語
    // 子がまだ保持している間の再試行は、コミット済みの resume 経路を通り、バリアを解除するのではなく
    // 同じ保持状態を報告しなければならない。
    fixture.fake.severSessionClients.mockResolvedValueOnce(false);
    const retry = await request(fixture.app)
      .post(`/session/${oldId}/worktree-reset`)
      .send({});

    expect(retry.status).toBe(200);
    expect(retry.body.sessionId).toBe(newId);
    expect(retry.body.supersededSessionLive).toBe(true);
    expect(fixture.fake.spawnOrAttach).toHaveBeenCalledTimes(1);
    expect(fixture.fake.clearSessionResetPending).not.toHaveBeenCalled();

    // Once the child releases its holds the resumed severance completes and
    // the barrier is finally dropped.
    //
    // 日本語
    // 子が保持を手放すと、再開された切断が完了し、ようやくバリアが外される。
    const settled = await request(fixture.app)
      .post(`/session/${oldId}/worktree-reset`)
      .send({});

    expect(settled.status).toBe(200);
    expect(settled.body.sessionId).toBe(newId);
    expect(settled.body.supersededSessionLive).toBeUndefined();
    expect(fixture.fake.spawnOrAttach).toHaveBeenCalledTimes(1);
    expect(fixture.fake.clearSessionResetPending).toHaveBeenCalledWith(oldId);
  });
});

// 【補足】ここからは通常の load（セッション復元）ルートが、ワークツリーのサイドカー・マーカーの状態を
// どう分類して扱うかを検証する。load も同じワークツリー単位の所有権ロックを取り、マーカーで所有権を確認した
// うえで persisted-v1 を証明する（./session.ts の restoreSessionHandler と ../server/session-restore.ts）。
describe('POST /session/:id/load worktree classifications', () => {
  // 【補足】置き換え済み（supersededBy あり、マーカーは置き換え側）のセッションを load しようとすると、
  // 409 worktree_session_superseded と置き換え先 ID（replacementSessionId）を返し、load しないことを検証する。
  it('redirects a superseded session restore to the replacement', async () => {
    const fixture = makeFixture();
    const oldId = randomUUID();
    const replacementId = randomUUID();
    await fixture.writeSidecar(oldId, { supersededBy: replacementId });
    await fixture.createMarker(replacementId);

    const res = await request(fixture.app)
      .post(`/session/${oldId}/load`)
      .send({});

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('worktree_session_superseded');
    expect(res.body.sessionId).toBe(oldId);
    expect(res.body.replacementSessionId).toBe(replacementId);
    expect(fixture.fake.loadSession).not.toHaveBeenCalled();
  });

  // 【補足】置き換え済みへのリダイレクト判定を、ロック取得「前」の読み取りではなくロック取得「後」の再読み取りで
  // 行うことを検証する。リセットをマーカー切り替え直前で止め（リンクはディスク上にある）、その間に load を開始させ、
  // その後切り替えを失敗させて巻き戻す。load はロック解放後に再読み取りするので、もう存在しない置き換え先へ
  // リダイレクトせず、元のセッションを正常に復元（200, persisted-v1）する。
  it('decides the superseded redirect under the ownership lock, not before it', async () => {
    const fixture = makeFixture();
    const oldId = randomUUID();
    fixture.writeTranscript(oldId);
    await fixture.writeSidecar(oldId);
    await fixture.createMarker(oldId);
    const oldSidecarPath = fixture.sessionService.getWorktreeSessionPath(oldId);

    // Park the transfer at the marker flip: both sidecar links are durably on
    // disk and the reset holds the worktree-keyed ownership lock.
    //
    // 日本語
    // 移譲をマーカー切り替えの時点で一時停止させる: サイドカーの両リンクはディスクに永続化されており、
    // リセットはワークツリー単位の所有権ロックを保持している。
    let reachedFlip!: () => void;
    const atFlip = new Promise<void>((resolve) => {
      reachedFlip = resolve;
    });
    let releaseFlip!: () => void;
    const flipGate = new Promise<void>((resolve) => {
      releaseFlip = resolve;
    });
    coreMocks.transferWorktreeSessionMarkerOwner.mockImplementationOnce(
      async () => {
        reachedFlip();
        await flipGate;
        // Fail the flip, so the pre-commit rollback clears the very link the
        // contending load is about to observe.
        //
        // 日本語
        // 切り替えを失敗させ、競合する load がこれから観測しようとしているまさにそのリンクを、
        // コミット前の巻き戻しが消すようにする。
        throw new Error('Worktree marker owner does not match the expectation');
      },
    );
    // Signal once the load has read the old sidecar, so the rollback cannot
    // race ahead of the observation this case is about.
    //
    // 日本語
    // load が旧サイドカーを読んだら通知する。こうすることで、このケースの主題である観測より先に
    // 巻き戻しが走ってしまう競合を防ぐ。
    let loadIssued = false;
    let preReadDone!: () => void;
    const loadPreRead = new Promise<void>((resolve) => {
      preReadDone = resolve;
    });
    const realRead = coreMocks.real.readWorktreeSessionStrict;
    coreMocks.readWorktreeSessionStrict.mockImplementation(
      async (...args: Parameters<typeof realRead>) => {
        const read = await realRead(...args);
        if (loadIssued && args[0] === oldSidecarPath) preReadDone();
        return read;
      },
    );

    // Supertest dispatches on the first `then`, so both requests are chained.
    // Supertest は最初の `then` が呼ばれた時点でリクエストを送信するので、両方のリクエストに then を繋いでいる。
    const resetInFlight = request(fixture.app)
      .post(`/session/${oldId}/worktree-reset`)
      .send({})
      .then((response) => response);
    await atFlip;
    // The transient shape a pre-lock decision would act on: the backward link
    // names a replacement this daemon is about to delete.
    //
    // 日本語
    // ロック前の判定であれば基づいてしまう一時的な状態: 後方リンクが、このデーモンがこれから削除しようと
    // している置き換えセッションを指している。
    const midTransfer = await fixture.readSidecar(oldId);
    expect(midTransfer.state).toBe('valid');
    if (midTransfer.state === 'valid') {
      expect(midTransfer.session.supersededBy).toBe(fixture.fake.spawnedIds[0]);
    }

    loadIssued = true;
    const loadInFlight = request(fixture.app)
      .post(`/session/${oldId}/load`)
      .send({})
      .then((response) => response);
    await loadPreRead;

    releaseFlip();
    const [resetResponse, loadResponse] = await Promise.all([
      resetInFlight,
      loadInFlight,
    ]);

    expect(resetResponse.status).toBe(409);
    expect(resetResponse.body.code).toBe('worktree_reset_invalid_state');
    // The rollback cleared the link while the load waited for the lock, so the
    // locked re-read restores the session that still owns the checkout
    // instead of redirecting to a replacement that no longer exists.
    //
    // 日本語
    // load がロックを待つ間に巻き戻しがリンクを消したので、ロック下での再読み取りは、もう存在しない
    // 置き換えセッションへリダイレクトするのではなく、チェックアウトを今も所有しているセッションを復元する。
    expect(loadResponse.status).toBe(200);
    expect(loadResponse.body.code).toBeUndefined();
    expect(loadResponse.body.replacementSessionId).toBeUndefined();
    expect(loadResponse.body.worktreeState).toBe('persisted-v1');
    const oldSidecar = await expectSidecar(fixture, oldId);
    expect(oldSidecar?.supersededBy).toBeUndefined();
    await expectMarkerOwner(fixture, oldId);
  });

  // 【補足】サイドカーはあるのにチェックアウトに所有権マーカーが無い場合、409 worktree_marker_missing で拒否し、
  // 一旦読み込んだセッションは（接続クライアントがいなければ）終了させることを検証する（Part4A は設計文書 docs/design/channel-named-sessions-part4a.md の段階名）。
  it('rejects a Part4A restore when the ownership marker is missing', async () => {
    const fixture = makeFixture();
    const sessionId = randomUUID();
    await fixture.writeSidecar(sessionId);

    const res = await request(fixture.app)
      .post(`/session/${sessionId}/load`)
      .send({});

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('worktree_marker_missing');
    expect(res.body.sessionId).toBe(sessionId);
    expect(fixture.fake.loadSession).toHaveBeenCalledTimes(1);
    expect(fixture.fake.killSession).toHaveBeenCalledWith(sessionId, {
      requireZeroAttaches: true,
    });
  });

  // 【補足】置き換えセッションを load したが、マーカーがまだ旧セッションを指している（移譲がコミット前に
  // 中断）場合、409 worktree_reset_interrupted で拒否することを検証する。
  it('rejects a replacement restore whose marker still names the old session', async () => {
    const fixture = makeFixture();
    const oldId = randomUUID();
    const replacementId = randomUUID();
    await fixture.writeSidecar(replacementId, { supersedes: oldId });
    await fixture.writeSidecar(oldId, { supersededBy: replacementId });
    await fixture.createMarker(oldId);

    const res = await request(fixture.app)
      .post(`/session/${replacementId}/load`)
      .send({});

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('worktree_reset_interrupted');
    expect(res.body.sessionId).toBe(replacementId);
    // The interrupted handoff's other side is the SUPERSEDED session, so it
    // must not ride the wire under the key that tells a caller which id to
    // load instead: the restore target already is the replacement.
    //
    // 日本語
    // 中断された引き渡しの相手側は「置き換えられた側」のセッションなので、それを「代わりにどの ID を load すべきか」
    // を呼び出し元に伝えるキー（replacementSessionId）で応答に載せてはならない: 復元対象は既に置き換え側である。
    expect(res.body.replacementSessionId).toBeUndefined();
    expect(fixture.fake.killSession).toHaveBeenCalledWith(replacementId, {
      requireZeroAttaches: true,
    });
  });

  // 【補足】リセットが進行中（所有権ロック保持中）のとき、ソース情報なし（チャネル以外）の load は
  // ロック待ちで止まり、リセット完了後に置き換え済みとして 409 worktree_session_superseded でリダイレクトされる
  // （移譲途中で旧セッションの所有権を証明してしまわない）ことを検証する。
  it('serializes a source-less restore behind an in-flight reset', async () => {
    const fixture = makeFixture();
    const oldId = randomUUID();
    const replacementId = randomUUID();
    fixture.writeTranscript(oldId);
    await fixture.writeSidecar(oldId);
    await fixture.createMarker(oldId);

    // Hold the transfer mid-flight: the reset owns the worktree-keyed lock
    // for its whole duration, including while the replacement spawns.
    //
    // 日本語
    // 移譲を途中で止めておく: リセットは置き換えセッションの起動中も含め、全期間ワークツリー単位のロックを保持する。
    let releaseSpawn!: () => void;
    const spawnGate = new Promise<void>((resolve) => {
      releaseSpawn = resolve;
    });
    let resetHoldsLock!: () => void;
    const resetAtSpawn = new Promise<void>((resolve) => {
      resetHoldsLock = resolve;
    });
    fixture.fake.spawnOrAttach.mockImplementationOnce(async () => {
      // Reached only after the ownership lock was acquired.
      // 所有権ロックを取得した後でのみ、ここに到達する。
      resetHoldsLock();
      await spawnGate;
      return { sessionId: replacementId, attached: false };
    });
    // The contending restore is source-less: no source in the request and no
    // persisted source on the session, so it is not a Channel restore.
    //
    // 日本語
    // 競合する復元はソース情報なし: リクエストにもセッションの永続化情報にもソースが無いので、
    // チャネルの復元ではない。
    let metadataRead!: () => void;
    const metadataGate = new Promise<void>((resolve) => {
      metadataRead = resolve;
    });
    vi.spyOn(
      SessionService.prototype,
      'readCreationMetadata',
    ).mockImplementation(async () => {
      metadataRead();
      return {};
    });

    // Supertest dispatches on the first `then`, so both requests are chained
    // here: the reset must already be in flight before the restore starts.
    //
    // 日本語
    // Supertest は最初の `then` で送信するので、ここで両方のリクエストに then を繋ぐ: 復元を始める前に
    // リセットが既に進行中でなければならない。
    const resetInFlight = request(fixture.app)
      .post(`/session/${oldId}/worktree-reset`)
      .send({})
      .then((response) => response);
    await resetAtSpawn;

    let restoreSettled = false;
    const restoreInFlight = request(fixture.app)
      .post(`/session/${oldId}/load`)
      .send({})
      .then((response) => {
        restoreSettled = true;
        return response;
      });
    // The restore reaches the ownership gate right after its metadata read;
    // from there it waits instead of attesting ownership mid-transfer. Poll
    // so an ungated restore is caught however slowly the box runs.
    //
    // 日本語
    // 復元はメタデータを読んだ直後に所有権ゲートに達し、そこからは移譲途中で所有権を証明するのではなく待機する。
    // ポーリングして、マシンがどれほど遅くても、ゲートで止まらない復元を検出できるようにしている。
    await metadataGate;
    const deadline = Date.now() + 500;
    while (!restoreSettled && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    expect(restoreSettled).toBe(false);
    expect(fixture.fake.loadSession).not.toHaveBeenCalled();

    releaseSpawn();
    const [resetResponse, restoreResponse] = await Promise.all([
      resetInFlight,
      restoreInFlight,
    ]);

    expect(resetResponse.status).toBe(200);
    expect(resetResponse.body.sessionId).toBe(replacementId);
    // Released state: the restore observes the completed transfer and
    // redirects to the replacement instead of attesting the superseded
    // session it asked for.
    //
    // 日本語
    // 解放後の状態: 復元は完了した移譲を観測し、要求された（置き換えられた）セッションを証明するのではなく、
    // 置き換え先へリダイレクトする。
    expect(restoreResponse.status).toBe(409);
    expect(restoreResponse.body.code).toBe('worktree_session_superseded');
    expect(restoreResponse.body.sessionId).toBe(oldId);
    expect(restoreResponse.body.replacementSessionId).toBe(replacementId);
    expect(fixture.fake.setSessionWorktree).toHaveBeenCalledTimes(1);
    expect(fixture.fake.setSessionWorktree).toHaveBeenCalledWith(
      replacementId,
      expect.objectContaining({ path: fixture.realTarget }),
    );
    expect(fixture.fake.changeSessionCwd).not.toHaveBeenCalledWith(
      oldId,
      expect.anything(),
    );
  });

  // 【補足】workspaceCwd を持たない旧形式（legacy）サイドカーの load は、ワークツリー単位のロックを取らない
  // 旧経路で処理されるため、別セッションのリセットがロックを保持していても待たされずに（ここでは 500 で）
  // 即座に終わることを検証する。
  it('keeps legacy marker rejection lock-free while a reset holds the worktree', async () => {
    const fixture = makeFixture();
    const ownerId = randomUUID();
    const legacyId = randomUUID();
    fixture.writeTranscript(ownerId);
    fixture.writeTranscript(legacyId);
    await fixture.writeSidecar(ownerId);
    // A legacy sidecar records no workspace: its restore validates on the
    // legacy path and must never contend on the worktree-keyed lock.
    //
    // 日本語
    // 旧形式のサイドカーはワークスペースを記録していない: その復元は旧経路で検証され、ワークツリー単位の
    // ロックで競合してはならない。
    await fixture.writeSidecar(legacyId, { workspaceCwd: undefined });
    await fixture.createMarker(ownerId);

    let releaseSpawn!: () => void;
    const spawnGate = new Promise<void>((resolve) => {
      releaseSpawn = resolve;
    });
    let resetHoldsLock!: () => void;
    const resetAtSpawn = new Promise<void>((resolve) => {
      resetHoldsLock = resolve;
    });
    fixture.fake.spawnOrAttach.mockImplementationOnce(async () => {
      resetHoldsLock();
      await spawnGate;
      return { sessionId: randomUUID(), attached: false };
    });
    vi.spyOn(
      SessionService.prototype,
      'readCreationMetadata',
    ).mockResolvedValue({});

    const resetInFlight = request(fixture.app)
      .post(`/session/${ownerId}/worktree-reset`)
      .send({})
      .then((response) => response);
    await resetAtSpawn;

    // Awaited directly on purpose: a legacy restore that wrongly took the
    // lock would hang here until the reset was released, failing the test.
    //
    // 日本語
    // 意図的に直接 await している: 誤ってロックを取る旧形式の復元は、リセットが解放されるまでここで止まり、
    // テストが失敗する。
    const legacyResponse = await request(fixture.app)
      .post(`/session/${legacyId}/load`)
      .send({});

    expect(legacyResponse.status).toBe(500);
    expect(fixture.fake.setSessionWorktree).not.toHaveBeenCalledWith(
      legacyId,
      expect.anything(),
    );

    releaseSpawn();
    expect((await resetInFlight).status).toBe(200);
  });

  // 【補足】正常系: マーカーが所有権を証明していれば、load は cwd をチェックアウトへ移し、worktree 情報を
  // 設定し、persisted-v1 を返すことを検証する。
  it('attests persisted-v1 when the marker proves ownership', async () => {
    const fixture = makeFixture();
    const sessionId = randomUUID();
    await fixture.writeSidecar(sessionId);
    await fixture.createMarker(sessionId);

    const res = await request(fixture.app)
      .post(`/session/${sessionId}/load`)
      .send({});

    expect(res.status).toBe(200);
    expect(res.body.worktree).toEqual({
      slug: fixture.slug,
      path: fixture.realTarget,
      branch: fixture.worktreeBranch,
      baseCommit: 'abc123',
      baseBranch: 'main',
    });
    expect(res.body.worktreeState).toBe('persisted-v1');
    expect(res.body.currentCwd).toBe(fixture.realTarget);
    expect(fixture.fake.changeSessionCwd).toHaveBeenCalledWith(
      sessionId,
      expect.objectContaining({ path: fixture.realTarget }),
    );
    expect(fixture.fake.setSessionWorktree).toHaveBeenCalledWith(sessionId, {
      slug: fixture.slug,
      path: fixture.realTarget,
      branch: fixture.worktreeBranch,
      baseCommit: 'abc123',
      baseBranch: 'main',
    });
    expect(fixture.fake.killSession).not.toHaveBeenCalled();
  });

  // The restore keys the ownership lock by its read before the bridge
  // restore and checks that later reads name the checkout it locked; the
  // cases below make the reads disagree, or the checkout's path change
  // between them.
  //
  // 日本語
  // 復元処理は、ブリッジによる復元の前の読み取りを基に所有権ロックのキーを決め、その後の読み取りが
  // ロックしたチェックアウトを指していることを確認する。以下のケースでは、読み取り同士を食い違わせたり、
  // 読み取りの間でチェックアウトのパスを変えたりする。
  // 【補足】LOCK_NOT_HELD は、その確認に失敗したときのエラーメッセージ（500 応答になる）。
  type SidecarRead = Awaited<ReturnType<typeof readWorktreeSessionStrict>>;
  const LOCK_NOT_HELD =
    'Worktree ownership lock does not cover the restored checkout';

  // 【補足】指定サイドカーの「最初の 1 回の読み取り」だけを差し替え、2 回目以降は本物の結果を返すようにする。
  // ロック取得前の読み取り結果とロック取得後の読み取り結果を食い違わせるために使う。
  function overrideFirstSidecarRead(
    sidecarPath: string,
    first: (read: SidecarRead) => SidecarRead,
  ): void {
    const realRead = coreMocks.real.readWorktreeSessionStrict;
    let overridden = false;
    coreMocks.readWorktreeSessionStrict.mockImplementation(
      async (...args: Parameters<typeof realRead>) => {
        const read = await realRead(...args);
        if (overridden || args[0] !== sidecarPath) return read;
        overridden = true;
        return first(read);
      },
    );
  }

  // 【補足】読み取り結果が有効なら worktreePath だけを差し替えたコピーを返す（スプレッド構文 `...` による浅いコピー）。
  function withWorktreePath(read: SidecarRead, worktreePath: string) {
    return read.state === 'valid'
      ? { ...read, session: { ...read.session, worktreePath } }
      : read;
  }

  // A second spelling of the fixture workspace, through a symlink, so a
  // recorded path under it is not canonical.
  //
  // 日本語
  // フィクスチャのワークスペースをシンボリックリンク経由で表した別の綴り。その下に記録されたパスは正規形ではない。
  // 【補足】Windows ではディレクトリのシンボリックリンクに管理者権限が要るため、junction を使う。
  function linkedWorkspace(fixture: Fixture): string {
    const link = path.join(tmpRoot, randomUUID());
    symlinkSync(
      fixture.workspaceDir,
      link,
      process.platform === 'win32' ? 'junction' : 'dir',
    );
    return link;
  }

  // 【補足】ロック取得前の読み取りでサイドカーが missing / invalid / legacy（workspaceCwd なし）に見えた場合、
  // ロックは取られていない。その後の読み取りで有効なサイドカーが見えても、ロックで保護されていない
  // チェックアウトの所有権は証明せず 500（LOCK_NOT_HELD）で拒否し、読み込んだセッションを終了させることを検証する。
  it.each([
    { earlier: 'missing', first: (): SidecarRead => ({ state: 'missing' }) },
    {
      earlier: 'invalid',
      first: (): SidecarRead => ({
        state: 'invalid',
        reason: 'sidecar identity changed during read',
      }),
    },
    {
      earlier: 'legacy',
      first: (read: SidecarRead): SidecarRead =>
        read.state === 'valid'
          ? { ...read, session: { ...read.session, workspaceCwd: undefined } }
          : read,
    },
  ])(
    'refuses to attest a sidecar its earlier read found $earlier, which took no lock',
    async ({ first }) => {
      const fixture = makeFixture();
      const sessionId = randomUUID();
      await fixture.writeSidecar(sessionId);
      await fixture.createMarker(sessionId);
      overrideFirstSidecarRead(
        fixture.sessionService.getWorktreeSessionPath(sessionId),
        first,
      );

      const res = await request(fixture.app)
        .post(`/session/${sessionId}/load`)
        .send({});

      expect(res.status).toBe(500);
      expect(res.body.error).toBe(LOCK_NOT_HELD);
      expect(res.body.code).toBeUndefined();
      expect(fixture.fake.loadSession).toHaveBeenCalledTimes(1);
      expect(fixture.fake.changeSessionCwd).not.toHaveBeenCalled();
      expect(fixture.fake.setSessionWorktree).not.toHaveBeenCalled();
      expect(fixture.fake.killSession).toHaveBeenCalledWith(sessionId, {
        requireZeroAttaches: true,
      });
    },
  );

  // 【補足】上と同じ拒否でも、load 前から既にライブだった（attached: true で clientId が返る）セッションは
  // 終了（kill）させず、このリクエストのクライアントを切り離す（detach）だけにすることを検証する。
  // サイドカーも削除しない。
  it('detaches an already-live session instead of closing it', async () => {
    const fixture = makeFixture();
    const sessionId = randomUUID();
    await fixture.writeSidecar(sessionId);
    await fixture.createMarker(sessionId);
    const sidecarPath =
      fixture.sessionService.getWorktreeSessionPath(sessionId);
    const clientId = randomUUID();
    fixture.fake.loadSession.mockImplementationOnce(
      async (req: { sessionId: string; workspaceCwd: string }) => ({
        sessionId: req.sessionId,
        workspaceCwd: req.workspaceCwd,
        currentCwd: req.workspaceCwd,
        attached: true,
        clientId,
        hasActivePrompt: false,
      }),
    );
    overrideFirstSidecarRead(sidecarPath, () => ({ state: 'missing' }));

    const res = await request(fixture.app)
      .post(`/session/${sessionId}/load`)
      .send({});

    expect(res.status).toBe(500);
    expect(res.body.error).toBe(LOCK_NOT_HELD);
    expect(res.body.code).toBeUndefined();
    expect(fixture.fake.detachClient).toHaveBeenCalledWith(sessionId, clientId);
    expect(fixture.fake.killSession).not.toHaveBeenCalled();
    expect(fixture.fake.setSessionWorktree).not.toHaveBeenCalled();
    // The refusal leaves the persisted sidecar in place.
    // 拒否しても、永続化されたサイドカーはそのまま残る。
    expect(existsSync(sidecarPath)).toBe(true);
  });

  // 【補足】ロック取得前の読み取りでは別のチェックアウト（other）を指していた（＝そちらをロックした）のに、
  // その後の読み取りでは本来のチェックアウトを指している場合、ロックしていないチェックアウトの所有権は
  // 証明せず 500 で拒否することを検証する。
  it('refuses to attest a checkout other than the one it locked', async () => {
    const fixture = makeFixture();
    const sessionId = randomUUID();
    await fixture.writeSidecar(sessionId);
    await fixture.createMarker(sessionId);
    const otherCheckout = path.join(
      fixture.workspaceDir,
      '.qwen',
      'worktrees',
      'other',
    );
    mkdirSync(otherCheckout, { recursive: true });
    // Source-less, so no Channel re-read under the lock: the first check is
    // the one after the bridge restore.
    //
    // 日本語
    // ソース情報なしなので、ロック下でのチャネル用の再読み取りは無い: 最初の確認はブリッジによる復元の後のものになる。
    vi.spyOn(
      SessionService.prototype,
      'readCreationMetadata',
    ).mockResolvedValue({});
    overrideFirstSidecarRead(
      fixture.sessionService.getWorktreeSessionPath(sessionId),
      (read) => withWorktreePath(read, otherCheckout),
    );

    const res = await request(fixture.app)
      .post(`/session/${sessionId}/load`)
      .send({});

    expect(res.status).toBe(500);
    expect(res.body.error).toBe(LOCK_NOT_HELD);
    expect(res.body.code).toBeUndefined();
    expect(fixture.fake.changeSessionCwd).not.toHaveBeenCalled();
    expect(fixture.fake.setSessionWorktree).not.toHaveBeenCalled();
    expect(fixture.fake.killSession).toHaveBeenCalledWith(sessionId, {
      requireZeroAttaches: true,
    });
  });

  // 【補足】チャネルの復元で、置き換え済みリダイレクトの判定に使う読み取りが、ロックしていないチェックアウトに
  // 基づくものだった場合、リダイレクトせず（replacementSessionId を返さず）、load も行わずに 500 で拒否することを検証する。
  it('refuses a Channel redirect read from a checkout it did not lock', async () => {
    const fixture = makeFixture();
    const sessionId = randomUUID();
    await fixture.writeSidecar(sessionId, { supersededBy: randomUUID() });
    const otherCheckout = path.join(
      fixture.workspaceDir,
      '.qwen',
      'worktrees',
      'other',
    );
    mkdirSync(otherCheckout, { recursive: true });
    overrideFirstSidecarRead(
      fixture.sessionService.getWorktreeSessionPath(sessionId),
      (read) => withWorktreePath(read, otherCheckout),
    );

    const res = await request(fixture.app)
      .post(`/session/${sessionId}/load`)
      .send({});

    expect(res.status).toBe(500);
    expect(res.body.error).toBe(LOCK_NOT_HELD);
    expect(res.body.code).toBeUndefined();
    expect(res.body.replacementSessionId).toBeUndefined();
    expect(fixture.fake.loadSession).not.toHaveBeenCalled();
  });

  // 【補足】ロックのキーを決める時点ではチェックアウトが存在せず（realpath で正規化できず生のパスがキーになる）、
  // 検証時点では復活していた場合、キー（シンボリックリンク経由の生パス）と実パスが一致しないため、
  // 所有権を証明せず 500 で拒否することを検証する。getRepoTopLevel のスパイを、キー決定後にディレクトリと
  // マーカーを作り直すタイミングとして利用している。
  it('refuses a checkout that appeared after the lock was keyed by its raw path', async () => {
    const fixture = makeFixture();
    const sessionId = randomUUID();
    const recordedPath = path.join(
      linkedWorkspace(fixture),
      '.qwen',
      'worktrees',
      fixture.slug,
    );
    await fixture.writeSidecar(sessionId, { worktreePath: recordedPath });
    // Missing while the lock key is derived (so the key is the raw,
    // non-canonical path), and back by the time the checkout is validated.
    //
    // 日本語
    // ロックのキーを導出する間は存在せず（そのためキーは生の、正規化されていないパスになる）、
    // チェックアウトを検証する時点までには戻っている。
    rmSync(fixture.worktreeDir, { recursive: true, force: true });
    vi.spyOn(
      GitWorktreeService.prototype,
      'getRepoTopLevel',
    ).mockImplementation(async () => {
      if (!existsSync(fixture.worktreeDir)) {
        mkdirSync(fixture.worktreeDir, { recursive: true });
        await fixture.createMarker(sessionId);
      }
      return null;
    });

    const res = await request(fixture.app)
      .post(`/session/${sessionId}/load`)
      .send({});

    expect(res.status).toBe(500);
    expect(res.body.error).toBe(LOCK_NOT_HELD);
    expect(res.body.code).toBeUndefined();
    expect(fixture.fake.setSessionWorktree).not.toHaveBeenCalled();
    expect(fixture.fake.killSession).toHaveBeenCalledWith(sessionId, {
      requireZeroAttaches: true,
    });
  });

  // 【補足】ロック前の読み取りではワークスペースを記録した厳格（strict）なサイドカーに見えた（別チェックアウトを
  // ロックした）が、ロック下の読み取りでは旧形式（legacy）だった場合、ロック不要の旧経路で処理して 200 を返す
  // （persisted-v1 は証明しない）ことを検証する。サイドカーの読み取り回数が 3 回であることも確認する。
  it('keeps a sidecar that is legacy under the lock on the lock-free legacy path', async () => {
    const fixture = makeFixture();
    const sessionId = randomUUID();
    await fixture.writeSidecar(sessionId, { workspaceCwd: undefined });
    const sidecarPath =
      fixture.sessionService.getWorktreeSessionPath(sessionId);
    const otherCheckout = path.join(
      fixture.workspaceDir,
      '.qwen',
      'worktrees',
      'other',
    );
    mkdirSync(otherCheckout, { recursive: true });
    // The earlier read sees a sidecar that records its workspace (so the
    // restore locks the other checkout); every later read is legacy, which
    // needs no lock.
    //
    // 日本語
    // 先の読み取りでは、ワークスペースを記録したサイドカーが見える（そのため復元は別のチェックアウトをロックする）。
    // それ以降の読み取りはすべて旧形式で、ロックを必要としない。
    overrideFirstSidecarRead(sidecarPath, (read) =>
      read.state === 'valid'
        ? {
            ...read,
            session: {
              ...read.session,
              workspaceCwd: fixture.workspaceDir,
              worktreePath: otherCheckout,
            },
          }
        : read,
    );

    const res = await request(fixture.app)
      .post(`/session/${sessionId}/load`)
      .send({});

    expect(res.status).toBe(200);
    // Three reads of this sidecar: before the bridge restore, the Channel
    // re-read (which only a restore holding the lock makes), and after it.
    //
    // 日本語
    // このサイドカーの読み取りは 3 回: ブリッジによる復元の前、チャネル用の再読み取り（ロックを保持する
    // 復元だけが行う）、そしてその後。
    expect(
      coreMocks.readWorktreeSessionStrict.mock.calls.filter(
        ([readPath]) => readPath === sidecarPath,
      ),
    ).toHaveLength(3);
    expect(res.body.worktree.path).toBe(fixture.realTarget);
    expect(res.body.worktreeState).toBeUndefined();
    expect(fixture.fake.killSession).not.toHaveBeenCalled();
  });

  // 【補足】ロック下の読み取りが旧形式の場合、自動作業の保留（cwd 復元まで自動実行を遅らせる
  // deferAutomaticWorkUntilCwdRestore）を有効にしないことを検証する（旧来のロック不要の挙動を保つ）。
  it('does not arm the automatic-work hold when the locked read is legacy', async () => {
    const fixture = makeFixture({ deferralSupport: true });
    const sessionId = randomUUID();
    await fixture.writeSidecar(sessionId, { workspaceCwd: undefined });
    const sidecarPath =
      fixture.sessionService.getWorktreeSessionPath(sessionId);
    const otherCheckout = path.join(
      fixture.workspaceDir,
      '.qwen',
      'worktrees',
      'other',
    );
    mkdirSync(otherCheckout, { recursive: true });
    overrideFirstSidecarRead(sidecarPath, (read) =>
      read.state === 'valid'
        ? {
            ...read,
            session: {
              ...read.session,
              workspaceCwd: fixture.workspaceDir,
              worktreePath: otherCheckout,
            },
          }
        : read,
    );

    const res = await request(fixture.app)
      .post(`/session/${sessionId}/load`)
      .send({});

    expect(res.status).toBe(200);
    expect(res.body.worktreeState).toBeUndefined();
    // The hold is armed only when the read under the ownership lock is
    // strict; a legacy record there keeps the older lock-free behavior even
    // on a bridge that could defer automatic work.
    //
    // 日本語
    // 保留が有効になるのは、所有権ロック下での読み取りが厳格（strict）な場合だけである。そこで旧形式の記録が
    // 見えた場合は、自動作業を遅延できるブリッジであっても、旧来のロック不要の挙動を保つ。
    expect(fixture.fake.loadSession).toHaveBeenCalledWith(
      expect.not.objectContaining({ deferAutomaticWorkUntilCwdRestore: true }),
    );
    expect(fixture.fake.killSession).not.toHaveBeenCalled();
  });

  // 【補足】チャネル以外の厳格なサイドカーの復元では、マーカーが欠けていても、子プロセス側のワークツリー復元が
  // マーカーを修復できるので、永続的な 409 にせず 200（persisted-v1）で復元できることを検証する。
  // 偽の loadSession は、suppressWorktreeContextRestore が指定されていなければマーカーを作る（子の修復動作を模倣）。
  it('heals a missing marker on a non-Channel strict restore instead of a permanent 409', async () => {
    const fixture = makeFixture({ deferralSupport: true });
    const sessionId = randomUUID();
    // Source-less restore: no persisted Channel source, so the child's
    // worktree restore is not suppressed.
    //
    // 日本語
    // ソース情報なしの復元: 永続化されたチャネルのソースが無いので、子プロセスのワークツリー復元は抑制されない。
    vi.spyOn(
      SessionService.prototype,
      'readCreationMetadata',
    ).mockResolvedValue({});
    // Strict sidecar (records its workspace) but the checkout lost its
    // `.qwen-session` marker — the pre-guard worktree / `git clean -xdf` /
    // failed-publish case the child's worktree restore documents and repairs.
    //
    // 日本語
    // 厳格なサイドカー（ワークスペースを記録している）だが、チェックアウトが `.qwen-session` マーカーを失っている —
    // ガード導入前のワークツリー / `git clean -xdf` / 公開（publish）失敗のケースで、子プロセスのワークツリー復元が
    // 文書化し修復しているもの。
    await fixture.writeSidecar(sessionId, {});
    // The child heals the missing marker iff the daemon does not suppress its
    // worktree restore; suppression is Channel-only, so a non-Channel restore
    // must keep the heal (and the resumed notice it also produces).
    //
    // 日本語
    // 子プロセスは、デーモンがワークツリー復元を抑制しない場合に限り、欠けたマーカーを修復する。抑制は
    // チャネル専用なので、チャネル以外の復元は修復（とそれが併せて出す「再開しました」の通知）を保たなければならない。
    fixture.fake.loadSession.mockImplementation(
      async (req: {
        sessionId: string;
        workspaceCwd: string;
        suppressWorktreeContextRestore?: boolean;
      }) => {
        if (!req.suppressWorktreeContextRestore) {
          await fixture.createMarker(sessionId);
        }
        return {
          sessionId: req.sessionId,
          workspaceCwd: req.workspaceCwd,
          currentCwd: req.workspaceCwd,
          attached: false,
          clientId: undefined,
          hasActivePrompt: false,
        };
      },
    );

    const res = await request(fixture.app)
      .post(`/session/${sessionId}/load`)
      .send({});

    expect(res.status).toBe(200);
    expect(res.body.worktreeState).toBe('persisted-v1');
    expect(res.body.worktree.path).toBe(fixture.realTarget);
    expect(fixture.fake.killSession).not.toHaveBeenCalled();
    expect(fixture.fake.loadSession).toHaveBeenCalledWith(
      expect.not.objectContaining({ suppressWorktreeContextRestore: true }),
    );
    expect((await fixture.readMarker()).state).toBe('valid');
  });

  // 【補足】シンボリックリンク経由のパスで記録されたチェックアウトも、実パスに正規化して所有権を証明できることを検証する。
  it('attests a checkout recorded through a symlinked path', async () => {
    const fixture = makeFixture();
    const sessionId = randomUUID();
    await fixture.writeSidecar(sessionId, {
      worktreePath: path.join(
        linkedWorkspace(fixture),
        '.qwen',
        'worktrees',
        fixture.slug,
      ),
    });
    await fixture.createMarker(sessionId);

    const res = await request(fixture.app)
      .post(`/session/${sessionId}/load`)
      .send({});

    expect(res.status).toBe(200);
    expect(res.body.worktreeState).toBe('persisted-v1');
    expect(res.body.worktree.path).toBe(fixture.realTarget);
    expect(fixture.fake.killSession).not.toHaveBeenCalled();
  });

  // 【補足】「存在しないディレクトリ/..」を含むパスで記録されたチェックアウトも、load で証明できることを検証する
  // （リセット側の同名テストと対になる）。
  it('attests a checkout recorded with a `..` over a missing directory', async () => {
    // The restore compares the lock key with the `realTarget` it resolves
    // itself; both must fold the `..` the way JS `fs.realpathSync` does.
    //
    // 日本語
    // 復元処理は、ロックのキーと自分で解決した `realTarget` を比較する。両者とも、JS の `fs.realpathSync` と
    // 同じように `..` を畳み込まなければならない。
    const fixture = makeFixture();
    const sessionId = randomUUID();
    await fixture.writeSidecar(sessionId, {
      worktreePath: [
        fixture.workspaceDir,
        'nowhere',
        '..',
        '.qwen',
        'worktrees',
        fixture.slug,
      ].join(path.sep),
    });
    await fixture.createMarker(sessionId);

    const res = await request(fixture.app)
      .post(`/session/${sessionId}/load`)
      .send({});

    expect(res.status).toBe(200);
    expect(res.body.worktreeState).toBe('persisted-v1');
    expect(res.body.worktree.path).toBe(fixture.realTarget);
    expect(fixture.fake.killSession).not.toHaveBeenCalled();
  });

  // 【補足】リセットがマーカー切り替え直前で止まっている（後で失敗して巻き戻す）間に、ロック前の読み取りで
  // サイドカーが書き換え途中（invalid）に見えた load は、ロックを取らずに進む。その場合でも、まだ巻き戻され
  // うる置き換え先へリダイレクトせず 500 で拒否することを検証する。最終的にリセットは 409 で巻き戻される。
  it('does not redirect to a replacement an in-flight reset may still roll back', async () => {
    const fixture = makeFixture();
    const oldId = randomUUID();
    fixture.writeTranscript(oldId);
    await fixture.writeSidecar(oldId);
    await fixture.createMarker(oldId);
    const oldSidecarPath = fixture.sessionService.getWorktreeSessionPath(oldId);

    // Park the transfer at the marker flip, holding the ownership lock, with
    // the supersede link on disk; the flip then fails and rolls it back.
    //
    // 日本語
    // 所有権ロックを保持し、置き換えリンクがディスク上にある状態で、移譲をマーカー切り替えの時点で一時停止させる。
    // その後、切り替えは失敗し、リンクを巻き戻す。
    let reachedFlip!: () => void;
    const atFlip = new Promise<void>((resolve) => {
      reachedFlip = resolve;
    });
    let releaseFlip!: () => void;
    const flipGate = new Promise<void>((resolve) => {
      releaseFlip = resolve;
    });
    coreMocks.transferWorktreeSessionMarkerOwner.mockImplementationOnce(
      async () => {
        reachedFlip();
        await flipGate;
        throw new Error('Worktree marker owner does not match the expectation');
      },
    );

    const resetInFlight = request(fixture.app)
      .post(`/session/${oldId}/worktree-reset`)
      .send({})
      .then((response) => response);
    try {
      await atFlip;

      // The load's read before the bridge restore catches the sidecar mid
      // rewrite, so the load takes no lock and runs while the reset is parked.
      //
      // 日本語
      // ブリッジによる復元の前の load の読み取りが、書き換え途中のサイドカーを捉える。そのため load はロックを
      // 取らず、リセットが一時停止している間に実行される。
      overrideFirstSidecarRead(oldSidecarPath, () => ({
        state: 'invalid',
        reason: 'sidecar identity changed during read',
      }));
      const loadResponse = await request(fixture.app)
        .post(`/session/${oldId}/load`)
        .send({});

      expect(loadResponse.status).toBe(500);
      expect(loadResponse.body.error).toBe(LOCK_NOT_HELD);
      expect(loadResponse.body.code).toBeUndefined();
      expect(loadResponse.body.replacementSessionId).toBeUndefined();
      expect(fixture.fake.killSession).toHaveBeenCalledWith(oldId, {
        requireZeroAttaches: true,
      });
    } finally {
      releaseFlip();
    }
    const resetResponse = await resetInFlight;
    expect(resetResponse.status).toBe(409);
    expect(resetResponse.body.code).toBe('worktree_reset_invalid_state');
    const oldSidecar = await expectSidecar(fixture, oldId);
    expect(oldSidecar?.supersededBy).toBeUndefined();
  });

  // 【補足】ワークツリーが保持処理で削除済み（worktreeRemoved でスナップショットのみ保持）のセッションはリセットできず、
  // 409 worktree_restore_unavailable で拒否し（先に worktree-restore を使う必要がある）、サイドカーを変更しないことを検証する。
  it('refuses worktree-reset with 409 when the sidecar has a retained worktreeRemoved binding', async () => {
    const fixture = makeFixture();
    const oldId = randomUUID();
    const archiveKey = `${oldId}.1.1.worktree-snapshot.tar.gz`;
    fixture.writeTranscript(oldId);
    await fixture.writeSidecar(oldId, {
      worktreeRemoved: { archiveKey },
    });
    await fixture.createMarker(oldId);

    const response = await request(fixture.app)
      .post(`/session/${oldId}/worktree-reset`)
      .send({});

    expect(response.status).toBe(409);
    expect(response.body.code).toBe('worktree_restore_unavailable');
    expect(fixture.fake.spawnOrAttach).not.toHaveBeenCalled();
    const oldSidecar = await expectSidecar(fixture, oldId);
    expect(oldSidecar?.supersededBy).toBeUndefined();
    expect(oldSidecar?.worktreeRemoved).toEqual({ archiveKey });
  });

  // 【補足】回復（resume / rollback）時に置き換え側のサイドカーが worktreeRemoved を持つ場合、マーカーが無い場合・
  // 置き換え側を指す場合のどちらでも 409 で拒否し、フェンスを解除せず、置き換え側のサイドカーとトランスクリプトを
  // 削除しない（保持スナップショットのデータを失わない）ことを検証する。
  it('refuses worktree-reset resume with 409 and preserves replacement data when the replacement has worktreeRemoved', async () => {
    for (const markerState of ['missing', 'replacement'] as const) {
      const fixture = makeFixture();
      const oldId = randomUUID();
      const replacementId = randomUUID();
      const archiveKey = `${replacementId}.1.1.worktree-snapshot.tar.gz`;
      fixture.writeTranscript(oldId);
      fixture.writeTranscript(replacementId);
      await fixture.writeSidecar(oldId, { supersededBy: replacementId });
      await fixture.writeSidecar(replacementId, {
        supersedes: oldId,
        worktreeRemoved: { archiveKey },
      });
      if (markerState === 'replacement') {
        await fixture.createMarker(replacementId);
      }

      const response = await request(fixture.app)
        .post(`/session/${oldId}/worktree-reset`)
        .send({});

      expect(response.status).toBe(409);
      expect(response.body.code).toBe('worktree_restore_unavailable');
      expect(fixture.fake.spawnOrAttach).not.toHaveBeenCalled();
      // Never disarm the superseded session's resetPending fence on refusal.
      // 拒否時に、置き換えられたセッションの resetPending フェンスを決して解除しない。
      expect(fixture.fake.clearSessionResetPending).not.toHaveBeenCalled();
      const replacementSidecar = await expectSidecar(fixture, replacementId);
      expect(replacementSidecar?.worktreeRemoved).toEqual({ archiveKey });
      const replacementTranscriptPath = path.join(
        path.dirname(
          fixture.sessionService.getWorktreeSessionPath(replacementId),
        ),
        `${replacementId}.jsonl`,
      );
      expect(existsSync(replacementTranscriptPath)).toBe(true);
    }
  });

  // 【補足】置き換え側のサイドカーがアーカイブ領域にあり、かつ worktreeRemoved を持つ場合も、同様に 409 で拒否し
  // フェンスを解除しないことを検証する（アーカイブ済みのサイドカーも探索対象であることの確認）。
  it('refuses worktree-reset resume with 409 and preserves resetPending when an archived replacement has worktreeRemoved', async () => {
    const fixture = makeFixture();
    const oldId = randomUUID();
    const replacementId = randomUUID();
    const archiveKey = `${replacementId}.1.1.worktree-snapshot.tar.gz`;
    fixture.writeTranscript(oldId);
    await fixture.writeSidecar(oldId, { supersededBy: replacementId });
    const archivedReplacementSidecar =
      fixture.sessionService.getWorktreeSessionPathForArchiveState(
        replacementId,
        'archived',
      );
    await writeWorktreeSession(archivedReplacementSidecar, {
      slug: fixture.slug,
      worktreePath: fixture.worktreeDir,
      worktreeBranch: 'qwen/test-branch',
      originalCwd: fixture.workspaceDir,
      workspaceCwd: fixture.workspaceDir,
      originalBranch: 'main',
      originalHeadCommit: 'abc123',
      supersedes: oldId,
      worktreeRemoved: { archiveKey },
    });

    const response = await request(fixture.app)
      .post(`/session/${oldId}/worktree-reset`)
      .send({});

    expect(response.status).toBe(409);
    expect(response.body.code).toBe('worktree_restore_unavailable');
    expect(fixture.fake.spawnOrAttach).not.toHaveBeenCalled();
    expect(fixture.fake.clearSessionResetPending).not.toHaveBeenCalled();
  });
});
