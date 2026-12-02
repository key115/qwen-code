/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: デーモンの `POST /session/:id/worktree-handoff` ルート
// （routes/session.ts の worktreeHandoffHandler。設計 D6）を、本物の git リポジトリと
// worktree を使って検証する大規模な統合寄りテスト。
// 「ハンドオフ（hand off）」は同じセッションを作業内容ごと
//  - to: 'worktree' … ローカルのチェックアウト → 管理対象 worktree（detached HEAD）へ移す
//  - to: 'local'    … worktree → ローカルのチェックアウトへ戻す（コミットがあればブランチへ昇格
//                     して checkout し、未コミットの変更はスナップショット（stash 相当）で持ち込む）
// 操作で、SDK の packages/sdk-typescript/src/daemon/DaemonClient.ts などから呼ばれる。
// 偽ブリッジ（makeFixture 内）はセッションの cd（changeSessionCwd）、worktree メタデータの
// 設定/解除、reset-pending の柵（プロンプト受付を止めるフェンス）を模擬し、呼び出し履歴を記録する。
// 主な検証観点:
//  1. 正常系: 変更・コミット・未追跡ファイルが正しく移ること、サイドカー/ブリッジが更新されること。
//  2. 安全ガード: ローカルが dirty、他クライアントが占有中、HEAD が動いた、ベースが読めない、
//     ignored ファイルを上書きしそう、等では型付きの 409 で拒否し、ローカルの作業を壊さないこと。
//  3. 失敗・タイムアウト時のロールバック: cd がタイムアウトしても実際の着地状態を見て
//     チェックアウトを消さない/戻すこと、柵を自分が立てた分だけ解除すること。
// テスト名の (R9-1) 等はレビュー指摘の番号【推測】で、session.ts 側のコメントと対応する。
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import express from 'express';
import request from 'supertest';
import { afterAll, describe, expect, it, vi } from 'vitest';
import {
  GitWorktreeService,
  SessionService,
  WorktreeDirtyCarryConflictError,
  createWorktreeSessionMarkerExclusive,
  readWorktreeSessionStrict,
  writeWorktreeSession,
  type ChatRecord,
} from '@qwen-code/qwen-code-core';
import {
  BridgeTimeoutError,
  SessionNotFoundError,
  SessionResetPendingError,
  type AcpSessionBridge,
} from '../acp-session-bridge.js';
import { sendBridgeError } from '../server/error-response.js';
import {
  createWorkspaceRegistry,
  type WorkspaceRuntime,
} from '../workspace-registry.js';
import { registerSessionRoutes } from './session.js';

// Canonicalize: macOS's default TMPDIR is a /var -> /private/var symlink,
// and the routes realpath their targets while plain fixture paths would
// not match.
//
// 日本語
// 正規化（canonicalize）する: macOS の既定 TMPDIR は /var -> /private/var のシンボリックリンクで、
// ルート側は対象パスを realpath するため、素のフィクスチャパスのままでは一致しない。
const tmpRoot = realpathSync(
  mkdtempSync(path.join(tmpdir(), 'session-worktree-handoff-')),
);
afterAll(() => {
  rmSync(tmpRoot, { recursive: true, force: true });
});

// 【補足】git をシェルを介さず同期実行し、標準出力（前後の空白除去）を返すヘルパー。
function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

// Whether the host filesystem folds final sigma (ς, U+03C2) to sigma (σ,
// U+03C3) as one path — true on macOS's default case-insensitive volumes, false
// on Linux. Gates the Sigma-alias route regression to where the alias is real.
//
// 日本語
// ホストのファイルシステムが語末シグマ（ς, U+03C2）とシグマ（σ, U+03C3）を同じパスとして
// 扱う（畳み込む）かどうか — macOS 既定の大文字小文字を区別しないボリュームでは true、
// Linux では false。シグマ別名のルート回帰テストを、別名が実在する環境だけで実行するための判定。
// 【補足】即時実行関数（IIFE）で一時ファイルを作り、2 つの名前で stat して同じ inode か比べる。
const fsFoldsFinalSigma = (() => {
  let dir: string | undefined;
  try {
    dir = mkdtempSync(path.join(tmpdir(), 'qwen-sigma-probe-'));
    writeFileSync(path.join(dir, '\u03c2.env'), '');
    const a = statSync(path.join(dir, '\u03c2.env'));
    const b = statSync(path.join(dir, '\u03c3.env'));
    return a.dev === b.dev && a.ino === b.ino;
  } catch {
    return false;
  } finally {
    if (dir !== undefined) {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // Best effort.
        // ベストエフォート（後片付けの失敗は無視する）。
      }
    }
  }
})();

// 【補足】テストごとに独立したフィクスチャを作る。
//  - opts.subdir: リポジトリのサブディレクトリをワークスペース（デーモンのバインド先）にする。
//  - opts.symlinkWorkspace: シンボリックリンク経由のパスをワークスペースにする
//    （偽ブリッジは本物と同じく cd 先を realpath して報告する）。
// 偽ブリッジの主な模擬内容:
//  - getSessionSummary: summaries マップでプロンプト実行中かを返す（呼び出し順を gateOrder に記録）。
//  - changeSessionCwd: cd を記録し、柵が立っていて allowWhileResetPending でなければ拒否。
//    setCd* のフラグで「待機」「拒否」「着地後に拒否」「タイムアウト後に着地」等の異常系を再現する。
//  - setSessionWorktree / clearSessionWorktree / setSessionBaseCommit: 呼び出しを記録。
//  - setSessionResetPending / clearSessionResetPending: 柵の集合 resetPending を操作。
//  - listWorkspaceSessions: 占有判定用のワークスペース内ライブセッション一覧を返す。
// 戻り値は観測用の記録配列と、前提状態を作るためのヘルパー群。
function makeFixture(
  opts: { subdir?: string; symlinkWorkspace?: boolean } = {},
) {
  const repoRoot = mkdtempSync(path.join(tmpRoot, 'ws-'));
  git(repoRoot, 'init', '-q', '-b', 'main');
  git(repoRoot, 'config', 'user.email', 't@e.com');
  git(repoRoot, 'config', 'user.name', 't');
  git(repoRoot, 'config', 'commit.gpgsign', 'false');
  writeFileSync(path.join(repoRoot, 'README.md'), 'base\n');
  if (opts.subdir) {
    mkdirSync(path.join(repoRoot, opts.subdir), { recursive: true });
    writeFileSync(path.join(repoRoot, opts.subdir, 'README.md'), 'sub\n');
  }
  // Deliberately no committed `.qwen/` ignore rule: a pristine repo must
  // stay clean through worktree provisioning (the mechanism ignores its
  // own worktrees directory via info/exclude), so the handoff local-clean
  // gate is exercised on the real first-use shape.
  //
  // 日本語
  // 意図的に `.qwen/` の ignore ルールをコミットしない: 素のリポジトリは worktree の準備を経ても
  // クリーンなままでなければならない（この仕組みは info/exclude で自分の worktrees ディレクトリを
  // 無視する）ので、ハンドオフの「ローカルがクリーンか」ゲートを実際の初回利用の形で検証できる。
  git(repoRoot, 'add', '.');
  git(repoRoot, 'commit', '-qm', 'init', '--no-verify');
  let workspaceDir = opts.subdir ? path.join(repoRoot, opts.subdir) : repoRoot;
  if (opts.symlinkWorkspace) {
    // A symlinked workspace root (macOS /var → /private/var shape): the
    // service returns the raw join while the real bridge reports the
    // realpath'd cwd. The fixture's bridge models that canonicalization.
    //
    // 日本語
    // シンボリックリンクのワークスペースルート（macOS の /var → /private/var の形）: サービスは
    // 素の結合パスを返す一方、本物のブリッジは realpath 済みの cwd を報告する。
    // フィクスチャのブリッジはその正規化を模擬する。
    const link = path.join(tmpRoot, `ws-link-${randomUUID()}`);
    symlinkSync(workspaceDir, link);
    workspaceDir = link;
  }

  const runtimeBaseDir = mkdtempSync(path.join(tmpRoot, 'rt-'));
  const sessionService = new SessionService(workspaceDir, { runtimeBaseDir });
  const sessionId = randomUUID();
  const summaries = new Map<
    string,
    { hasActivePrompt: boolean; pendingPromptCount?: number }
  >([[sessionId, { hasActivePrompt: false }]]);
  const cdCalls: Array<{ sessionId: string; path: string }> = [];
  const setWorktreeCalls: unknown[][] = [];
  const clearWorktreeCalls: string[] = [];
  const baseCommitCalls: unknown[][] = [];
  const resetPendingCalls: Array<[string, string]> = [];
  const gateOrder: string[] = [];
  // Model the bridge's admission fence: the handoff routes arm it and then
  // relocate with allowWhileResetPending — without the exemption the real
  // bridge refuses every handoff, so the fixture must refuse it too.
  //
  // 日本語
  // ブリッジの受付柵（admission fence）を模擬する: ハンドオフのルートは柵を立ててから
  // allowWhileResetPending 付きで移動する — この例外指定が無いと本物のブリッジはすべての
  // ハンドオフを拒否するので、フィクスチャも同様に拒否しなければならない。
  const resetPending = new Set<string>();
  // Live sessions the bridge reports for the workspace. The handing-off
  // session is seeded as a WORKTREE session below (excluded by the occupancy
  // predicate); a test can add a client-attached non-worktree occupant.
  //
  // 日本語
  // ブリッジがこのワークスペースについて報告するライブセッション。ハンドオフする当のセッションは
  // 下で worktree セッションとして登録される（占有判定の条件からは除外される）。テストは
  // クライアント接続中の非 worktree の占有者を追加できる。
  const workspaceSessions: Array<{
    sessionId: string;
    sourceType?: string;
    worktree?: { path: string };
    clientCount: number;
  }> = [];
  // 【補足】以下は偽ブリッジの内部状態。effectiveCwd はセッションの実際の cwd、
  // cdGate は cd を任意のタイミングまで待たせる Promise、cd* フラグは異常系の切り替え。
  let effectiveCwd = workspaceDir;
  let cdGate: Promise<void> | null = null;
  let cdReject = false;
  let cdLandThenReject = false;
  let cdTimeoutThenLand = false;
  let cdTimeoutAfterLand = false;
  const bridge = {
    getSessionSummary: (id: string) => {
      gateOrder.push(`summary:${id}`);
      const summary = summaries.get(id);
      if (!summary) throw new SessionNotFoundError(id);
      return summary;
    },
    getSessionExecutionSnapshot: (_id: string) => ({
      workspaceCwd: workspaceDir,
      effectiveCwd,
      worktree: undefined,
    }),
    changeSessionCwd: async (
      id: string,
      req: { path: string; allowWhileResetPending?: boolean },
    ): Promise<{
      previousCwd: string;
      newCwd: string;
      warnings: string[];
    }> => {
      cdCalls.push({ sessionId: id, path: req.path });
      if (resetPending.has(id) && req.allowWhileResetPending !== true) {
        throw new SessionResetPendingError(id);
      }
      if (cdGate) await cdGate;
      if (cdReject) {
        return {
          previousCwd: effectiveCwd,
          newCwd: `${req.path}-rejected`,
          warnings: [],
        };
      }
      if (cdTimeoutThenLand) {
        // A caller-facing timeout that does NOT abort the underlying cd:
        // the route's await rejects now, but the queued cd lands later and
        // updates effectiveCwd AFTER the catch reads it (the real race the
        // observed-state rollback must not delete the checkout for).
        //
        // 日本語
        // 呼び出し側向けのタイムアウトだが、裏の cd は中断されない: ルートの await は今すぐ
        // reject されるが、キューに積まれた cd は後で着地し、catch が effectiveCwd を読んだ「後」に
        // 更新する（観測状態に基づくロールバックがこれを理由にチェックアウトを消してはならない、
        // 現実の競合）。
        // 【補足】setTimeout(…, 0) で次のイベントループのタスクに更新を遅らせて再現している。
        const landed = opts.symlinkWorkspace
          ? realpathSync(req.path)
          : req.path;
        setTimeout(() => {
          effectiveCwd = landed;
        }, 0);
        throw new BridgeTimeoutError('changeSessionCwd', 30_000);
      }
      if (cdTimeoutAfterLand) {
        // The queued cd already landed (effectiveCwd updated) before the
        // caller-facing timeout rejects: the catch observes the new cwd.
        //
        // 日本語
        // 呼び出し側向けのタイムアウトが reject する前に、キューの cd が既に着地している
        // （effectiveCwd 更新済み）: catch は新しい cwd を観測する。
        effectiveCwd = opts.symlinkWorkspace
          ? realpathSync(req.path)
          : req.path;
        throw new BridgeTimeoutError('changeSessionCwd', 30_000);
      }
      const previousCwd = effectiveCwd;
      // The real agent canonicalizes the requested path (fs.realpath)
      // before reporting newCwd; model that under a symlinked workspace.
      // 本物のエージェントは newCwd を報告する前に要求パスを正規化（fs.realpath）する。
      // シンボリックリンクのワークスペースではそれを模擬する。
      const landedCwd = opts.symlinkWorkspace
        ? realpathSync(req.path)
        : req.path;
      if (cdLandThenReject) {
        // A caller-facing timeout: the queued cd lands the session in the
        // target directory, but the route's await still rejects.
        //
        // 日本語
        // 呼び出し側向けのタイムアウト: キューの cd はセッションを対象ディレクトリへ着地させるが、
        // ルートの await は reject 扱いになる。
        // 【補足】ここでは newCwd に `-rejected` を付けて「要求と違う場所に着いた」と報告させる。
        effectiveCwd = landedCwd;
        return {
          previousCwd,
          newCwd: `${req.path}-rejected`,
          warnings: [],
        };
      }
      effectiveCwd = landedCwd;
      return { previousCwd, newCwd: landedCwd, warnings: [] };
    },
    setSessionWorktree: (...args: unknown[]) => {
      setWorktreeCalls.push(args);
      const id = args[0] as string;
      const wt = args[1] as { path: string } | undefined;
      const s = workspaceSessions.find((x) => x.sessionId === id);
      if (s) s.worktree = wt ? { path: wt.path } : undefined;
    },
    clearSessionWorktree: (id: string) => {
      clearWorktreeCalls.push(id);
      // A handed-off session becomes a local (non-worktree) occupant, which
      // the occupancy guard must see for a concurrent second handoff (R11-1).
      //
      // 日本語
      // ハンドオフ済みのセッションはローカル（非 worktree）の占有者になる。同時に来た 2 つ目の
      // ハンドオフに対して占有ガードはそれを見なければならない（R11-1）。
      const s = workspaceSessions.find((x) => x.sessionId === id);
      if (s) s.worktree = undefined;
    },
    setSessionBaseCommit: (...args: unknown[]) => {
      baseCommitCalls.push(args);
    },
    setSessionResetPending: (id: string) => {
      resetPendingCalls.push(['set', id]);
      gateOrder.push(`arm:${id}`);
      resetPending.add(id);
      return true;
    },
    clearSessionResetPending: (id: string) => {
      resetPendingCalls.push(['clear', id]);
      resetPending.delete(id);
    },
    markSessionCatalogChanged: () => {},
    deleteSessionAttachments: async () => {},
    listWorkspaceSessions: (_cwd: string) => workspaceSessions,
  } as unknown as AcpSessionBridge;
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
    bridge,
  } as unknown as WorkspaceRuntime;
  const app = express();
  app.use(express.json());
  const registry = createWorkspaceRegistry([runtime]);
  registerSessionRoutes(app, {
    boundWorkspace: workspaceDir,
    bridge,
    workspaceRegistry: registry,
    archiveCoordinator: {
      runSharedMany: async (_ids: string[], fn: () => Promise<unknown>) =>
        await fn(),
    } as Parameters<typeof registerSessionRoutes>[1]['archiveCoordinator'],
    mutate: () => (_req: unknown, _res: unknown, next: () => void) => next(),
    sendBridgeError,
    sessionShellCommandEnabled: true,
    languageCodes: ['en'],
  });

  const service = new GitWorktreeService(workspaceDir);
  const slug = 'task';
  const worktreeDir = path.join(workspaceDir, '.qwen', 'worktrees', slug);
  // The handing-off session itself occupies the workspace as a WORKTREE
  // session: the occupancy predicate must exempt it (it runs in its own cwd).
  //
  // 日本語
  // ハンドオフする当のセッション自身は worktree セッションとしてワークスペースを占有する:
  // 占有判定はこれを除外しなければならない（自分の cwd で動いているため）。
  workspaceSessions.push({
    sessionId,
    worktree: { path: worktreeDir },
    clientCount: 1,
  });

  return {
    workspaceDir,
    repoRoot,
    worktreeDir,
    slug,
    service,
    sessionService,
    sessionId,
    app,
    cdCalls,
    setWorktreeCalls,
    clearWorktreeCalls,
    baseCommitCalls,
    resetPendingCalls,
    gateOrder,
    summaries,
    setCdGate(gate: Promise<void> | null) {
      cdGate = gate;
    },
    setCdReject(reject: boolean) {
      cdReject = reject;
    },
    setCdLandThenReject(landThenReject: boolean) {
      cdLandThenReject = landThenReject;
    },
    setCdTimeoutThenLand(timeoutThenLand: boolean) {
      cdTimeoutThenLand = timeoutThenLand;
    },
    setCdTimeoutAfterLand(timeoutAfterLand: boolean) {
      cdTimeoutAfterLand = timeoutAfterLand;
    },
    setEffectiveCwd(cwd: string) {
      effectiveCwd = cwd;
    },
    // Add a live session the bridge reports for the workspace (e.g. a
    // client-attached non-worktree occupant that must block a handoff).
    //
    // 日本語
    // ブリッジがこのワークスペースについて報告するライブセッションを追加する（例: ハンドオフを
    // ブロックすべき、クライアント接続中の非 worktree の占有者）。
    addWorkspaceSession(session: {
      sessionId: string;
      sourceType?: string;
      worktree?: { path: string };
      clientCount: number;
    }) {
      workspaceSessions.push(session);
    },
    // Simulate a fence armed by ANOTHER operation (e.g. a refused reset):
    // added to the set without a 'set' call from this request, so the test
    // can assert a refusing handoff never clears it.
    //
    // 日本語
    // 別の操作（例: 拒否された reset）が立てた柵を模擬する: このリクエストからの 'set' 呼び出し
    // なしで集合に追加するので、拒否したハンドオフがそれを決して解除しないことをテストで確認できる。
    seedResetPending(id: string) {
      resetPending.add(id);
    },
    isResetPending(id: string) {
      return resetPending.has(id);
    },
    // 【補足】本番の作成時と同じ形を作る: main から detached の worktree を作り、マーカー
    // （.qwen-session）とブランチ名が空（''）のサイドカーを書く。
    async createDetachedWorktree(): Promise<void> {
      const result = await service.createUserWorktree(slug, 'main', {
        detached: true,
      });
      if (!result.success) throw new Error(result.error);
      await createWorktreeSessionMarkerExclusive(worktreeDir, sessionId);
      await writeWorktreeSession(
        sessionService.getWorktreeSessionPath(sessionId),
        {
          slug,
          worktreePath: worktreeDir,
          worktreeBranch: '',
          originalCwd: workspaceDir,
          workspaceCwd: workspaceDir,
          originalBranch: 'main',
          originalHeadCommit: git(workspaceDir, 'rev-parse', 'HEAD'),
        },
      );
    },
    // The "Create branch here" shape: the worktree sits on a named branch
    // the sidecar records, so the handoff skips the promotion block.
    //
    // 日本語
    // 「Create branch here」の形: worktree はサイドカーが記録する名前付きブランチ上にあるので、
    // ハンドオフはブランチ昇格（promotion）の処理を飛ばす。
    async createBranchedWorktree(branch: string): Promise<void> {
      const result = await service.createUserWorktree(slug, 'main', {
        detached: true,
      });
      if (!result.success) throw new Error(result.error);
      git(worktreeDir, 'checkout', '-q', '-b', branch);
      await createWorktreeSessionMarkerExclusive(worktreeDir, sessionId);
      await writeWorktreeSession(
        sessionService.getWorktreeSessionPath(sessionId),
        {
          slug,
          worktreePath: worktreeDir,
          worktreeBranch: branch,
          originalCwd: workspaceDir,
          workspaceCwd: workspaceDir,
          originalBranch: 'main',
          originalHeadCommit: git(workspaceDir, 'rev-parse', 'HEAD'),
        },
      );
    },
    // 【補足】ユーザー発話 1 件のトランスクリプト（JSONL）を書き、永続化済みセッションにする。
    writeTranscript(): void {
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
    readSidecar() {
      return readWorktreeSessionStrict(
        sessionService.getWorktreeSessionPath(sessionId),
      );
    },
  };
}

describe('POST /session/:id/worktree-handoff', () => {
  // 【補足】ローカル → worktree の正常系: ローカルの未コミット変更（README.md）が新しい
  // detached worktree（branch ''）へ持ち込まれ、cd が 1 回だけ worktree へ行われ、
  // ブリッジに baseCommit（40 桁 SHA）付きの worktree メタが設定され、サイドカーが有効になる。
  it('moves a local session into a detached worktree with its dirty state', async () => {
    const fixture = makeFixture();
    fixture.writeTranscript();
    writeFileSync(path.join(fixture.workspaceDir, 'README.md'), 'dirty\n');

    const res = await request(fixture.app)
      .post(`/session/${fixture.sessionId}/worktree-handoff`)
      .send({ to: 'worktree' });

    expect(res.status).toBe(200);
    expect(res.body.worktree.branch).toBe('');
    expect(res.body.currentCwd).toBe(res.body.worktree.path);
    // The live worktree meta carries the start commit + base branch so the
    // commit fallback keeps a boundary in the handoff-to-restart window (R5-1).
    //
    // 日本語
    // ライブの worktree メタは開始コミットとベースブランチを保持するので、ハンドオフから再起動までの
    // 間もコミットのフォールバックが境界を保てる（R5-1）。
    expect(res.body.worktree.baseCommit).toMatch(/^[0-9a-f]{40}$/);
    expect(res.body.worktree.baseBranch).toBeTruthy();
    expect(fixture.cdCalls).toHaveLength(1);
    expect(fixture.cdCalls[0].path).toBe(res.body.worktree.path);
    expect(fixture.setWorktreeCalls).toHaveLength(1);
    expect(
      (fixture.setWorktreeCalls[0][1] as { baseCommit?: string }).baseCommit,
    ).toBe(res.body.worktree.baseCommit);
    expect(
      await import('node:fs/promises').then((fs) =>
        fs.readFile(path.join(res.body.worktree.path, 'README.md'), 'utf8'),
      ),
    ).toBe('dirty\n');
    const sidecar = await fixture.readSidecar();
    expect(sidecar.state).toBe('valid');
  });

  // 【補足】既に worktree を持つセッションを to: 'worktree' で動かすと 409
  // `worktree_handoff_unsupported`。柵を立てる前に拒否するので、他の操作が立てた柵を
  // 解除しないことも確認する。
  it('refuses to move a session that already has a worktree', async () => {
    const fixture = makeFixture();
    fixture.writeTranscript();
    await fixture.createDetachedWorktree();
    // A concurrent transfer may hold this session's fence; the "already has
    // a managed worktree" 409 exits before arming, so it must not release a
    // fence this request never armed (R8-1).
    //
    // 日本語
    // 同時に走る別の移譲がこのセッションの柵を保持しているかもしれない。「既に管理対象 worktree が
    // ある」409 は柵を立てる前に抜けるので、このリクエストが立てていない柵を解除してはならない（R8-1）。
    fixture.seedResetPending(fixture.sessionId);

    const res = await request(fixture.app)
      .post(`/session/${fixture.sessionId}/worktree-handoff`)
      .send({ to: 'worktree' });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('worktree_handoff_unsupported');
    expect(fixture.resetPendingCalls).not.toContainEqual([
      'clear',
      fixture.sessionId,
    ]);
    expect(fixture.isResetPending(fixture.sessionId)).toBe(true);
  });

  // 【補足】worktree → ローカルの正常系: worktree 内のコミット（work.txt）と未コミット変更
  // （README.md）が、指定名のブランチ（feat/handed-off）としてローカルへ checkout される。
  // ブリッジの worktree メタは解除され、ベースコミットが通常の開始コミットとして昇格設定され、
  // サイドカーは削除される。
  it('hands a worktree session back to local, carrying commits and dirty state', async () => {
    const fixture = makeFixture();
    fixture.writeTranscript();
    await fixture.createDetachedWorktree();
    // A commit and a tracked dirty change inside the worktree.
    // worktree 内でのコミット 1 つと、追跡対象ファイルの未コミット変更。
    writeFileSync(path.join(fixture.worktreeDir, 'work.txt'), 'work\n');
    git(fixture.worktreeDir, 'add', 'work.txt');
    git(fixture.worktreeDir, 'commit', '-qm', 'session work', '--no-verify');
    writeFileSync(path.join(fixture.worktreeDir, 'README.md'), 'dirty\n');

    const res = await request(fixture.app)
      .post(`/session/${fixture.sessionId}/worktree-handoff`)
      .send({ to: 'local', name: 'feat/handed-off' });

    expect(res.status).toBe(200);
    expect(res.body.worktree).toBeNull();
    expect(res.body.currentCwd).toBe(fixture.workspaceDir);
    expect(git(fixture.workspaceDir, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe(
      'feat/handed-off',
    );
    expect(existsSync(path.join(fixture.workspaceDir, 'work.txt'))).toBe(true);
    expect(
      await import('node:fs/promises').then((fs) =>
        fs.readFile(path.join(fixture.workspaceDir, 'README.md'), 'utf8'),
      ),
    ).toBe('dirty\n');
    expect(fixture.clearWorktreeCalls).toEqual([fixture.sessionId]);
    // The worktree base is promoted into the plain start commit so the commit
    // fallback keeps a boundary after the worktree meta is removed (R5-1).
    //
    // 日本語
    // worktree のベースは通常の開始コミットへ昇格されるので、worktree メタが消えた後も
    // コミットのフォールバックが境界を保てる（R5-1）。
    expect(fixture.baseCommitCalls).toHaveLength(1);
    expect(fixture.baseCommitCalls[0][0]).toBe(fixture.sessionId);
    expect(fixture.baseCommitCalls[0][1]).toMatch(/^[0-9a-f]{40}$/);
    const sidecar = await fixture.readSidecar();
    expect(sidecar.state).toBe('missing');
  });

  // 【補足】ローカルのチェックアウトに未コミット変更がある場合は、上書きを避けるため
  // 409 `local_checkout_dirty`。
  it('refuses handoff to a dirty local checkout', async () => {
    const fixture = makeFixture();
    fixture.writeTranscript();
    await fixture.createDetachedWorktree();
    writeFileSync(
      path.join(fixture.workspaceDir, 'README.md'),
      'local-dirty\n',
    );

    const res = await request(fixture.app)
      .post(`/session/${fixture.sessionId}/worktree-handoff`)
      .send({ to: 'local' });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('local_checkout_dirty');
  });

  // 【補足】worktree を持たないセッションの to: 'local' は 409 `worktree_handoff_unsupported`。
  it('refuses handoff to local for a session without a worktree', async () => {
    const fixture = makeFixture();
    fixture.writeTranscript();

    const res = await request(fixture.app)
      .post(`/session/${fixture.sessionId}/worktree-handoff`)
      .send({ to: 'local' });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('worktree_handoff_unsupported');
  });

  // 【補足】to が 'local' / 'worktree' 以外なら 400 `invalid_handoff_target`。
  it('rejects an invalid target with 400', async () => {
    const fixture = makeFixture();

    const res = await request(fixture.app)
      .post(`/session/${fixture.sessionId}/worktree-handoff`)
      .send({ to: 'elsewhere' });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('invalid_handoff_target');
  });

  // 【補足】name 省略時の自動ブランチ名 `worktree-<slug>` が既に存在する場合は、
  // 既存ブランチを壊さないよう 409 `branch_already_exists`。
  it('refuses an occupied auto branch name with the typed 409', async () => {
    const fixture = makeFixture();
    fixture.writeTranscript();
    await fixture.createDetachedWorktree();
    // A commit makes the worktree eligible for auto branch promotion.
    // コミットがあると worktree は自動ブランチ昇格の対象になる。
    writeFileSync(path.join(fixture.worktreeDir, 'work.txt'), 'work\n');
    git(fixture.worktreeDir, 'add', 'work.txt');
    git(fixture.worktreeDir, 'commit', '-qm', 'agent work', '--no-verify');
    // Occupy the auto name worktree-<slug>.
    // 自動名 worktree-<slug> を先に使っておく。
    git(fixture.workspaceDir, 'branch', `worktree-${fixture.slug}`);

    const res = await request(fixture.app)
      .post(`/session/${fixture.sessionId}/worktree-handoff`)
      .send({ to: 'local' });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('branch_already_exists');
  });

  // 【補足】supersededBy 付き（置き換え済み）のサイドカーは 409 `worktree_reset_invalid_state`。
  // 既に立っている柵（reset が保持中）を解除しないことも確認する。
  it('refuses handoff to local for a superseded sidecar', async () => {
    const fixture = makeFixture();
    fixture.writeTranscript();
    await fixture.createDetachedWorktree();
    await writeWorktreeSession(
      fixture.sessionService.getWorktreeSessionPath(fixture.sessionId),
      {
        slug: fixture.slug,
        worktreePath: fixture.worktreeDir,
        worktreeBranch: '',
        originalCwd: fixture.workspaceDir,
        workspaceCwd: fixture.workspaceDir,
        originalBranch: 'main',
        originalHeadCommit: git(fixture.workspaceDir, 'rev-parse', 'HEAD'),
        supersededBy: randomUUID(),
      },
    );
    // A refused reset deliberately leaves this fence armed to stop the
    // superseded session writing into the replacement's checkout. This
    // handoff refuses BEFORE arming its own fence, so it must not release
    // the one the reset is holding (R8-1).
    //
    // 日本語
    // 拒否された reset は、置き換え済みのセッションが置き換え先のチェックアウトに書き込むのを
    // 防ぐため、意図的にこの柵を立てたままにする。このハンドオフは自分の柵を立てる「前」に
    // 拒否するので、reset が保持している柵を解除してはならない（R8-1）。
    fixture.seedResetPending(fixture.sessionId);

    const res = await request(fixture.app)
      .post(`/session/${fixture.sessionId}/worktree-handoff`)
      .send({ to: 'local' });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('worktree_reset_invalid_state');
    expect(fixture.resetPendingCalls).not.toContainEqual([
      'clear',
      fixture.sessionId,
    ]);
    expect(fixture.isResetPending(fixture.sessionId)).toBe(true);
  });

  // 【補足】.qwen/ の ignore 設定が無い素のリポジトリでも、worktree の準備自体はローカルを
  // dirty 扱いにせず、name 省略時は自動ブランチ `worktree-<slug>` でコミットを持ち帰れること。
  it('hands a pristine-repo session back to local with an auto branch', async () => {
    const fixture = makeFixture();
    fixture.writeTranscript();
    await fixture.createDetachedWorktree();
    writeFileSync(path.join(fixture.worktreeDir, 'work.txt'), 'work\n');
    git(fixture.worktreeDir, 'add', 'work.txt');
    git(fixture.worktreeDir, 'commit', '-qm', 'agent work', '--no-verify');

    const res = await request(fixture.app)
      .post(`/session/${fixture.sessionId}/worktree-handoff`)
      .send({ to: 'local' });

    // The local checkout never had a user edit: provisioning must not
    // count as dirty, and the auto branch must carry the commit back.
    //
    // 日本語
    // ローカルのチェックアウトはユーザーに一度も編集されていない: worktree の準備を dirty と
    // 数えてはならず、自動ブランチがコミットを持ち帰らなければならない。
    expect(res.status).toBe(200);
    expect(git(fixture.workspaceDir, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe(
      `worktree-${fixture.slug}`,
    );
    expect(existsSync(path.join(fixture.workspaceDir, 'work.txt'))).toBe(true);
  });

  // 【補足】同じローカルのチェックアウトを、クライアント接続中の別の非 worktree セッションが
  // 使っている場合は、その HEAD を勝手に動かさないよう 409 `handoff_workspace_occupied`
  // （existingSessionId で占有者を示す）。HEAD・ブランチは不変で、cd も行われない。
  it('refuses handoff to local when another client-attached session occupies the workspace (R9-1)', async () => {
    const fixture = makeFixture();
    fixture.writeTranscript();
    await fixture.createDetachedWorktree();
    // A commit makes the worktree eligible for promotion — a HEAD move of
    // the shared local checkout.
    // コミットがあると worktree は昇格の対象になる — 共有ローカルチェックアウトの HEAD が動く。
    writeFileSync(path.join(fixture.worktreeDir, 'work.txt'), 'work\n');
    git(fixture.worktreeDir, 'add', 'work.txt');
    git(fixture.worktreeDir, 'commit', '-qm', 'agent work', '--no-verify');
    const localHeadBefore = git(fixture.workspaceDir, 'rev-parse', 'HEAD');
    // A second live client-attached session without a worktree occupies the
    // same local checkout (the branch route refuses this shape too).
    //
    // 日本語
    // worktree を持たない 2 つ目のライブでクライアント接続中のセッションが、同じローカル
    // チェックアウトを占有している（branch ルートもこの形を拒否する）。
    fixture.addWorkspaceSession({ sessionId: 'occupant', clientCount: 1 });

    const res = await request(fixture.app)
      .post(`/session/${fixture.sessionId}/worktree-handoff`)
      .send({ to: 'local', name: 'feat/handed-off' });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('handoff_workspace_occupied');
    expect(res.body.existingSessionId).toBe('occupant');
    // The shared checkout's HEAD must not move.
    // 共有チェックアウトの HEAD は動いてはならない。
    expect(git(fixture.workspaceDir, 'rev-parse', 'HEAD')).toBe(
      localHeadBefore,
    );
    expect(git(fixture.workspaceDir, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe(
      'main',
    );
    expect(fixture.cdCalls).toHaveLength(0);
  });

  // 【補足】占有判定の除外条件の確認: クライアント未接続（clientCount 0）のセッションと、
  // 別の worktree にいるセッションは占有者とみなされず、ハンドオフは成功する。
  it('allows handoff when the other workspace sessions are detached or in a worktree (R9-1)', async () => {
    const fixture = makeFixture();
    fixture.writeTranscript();
    await fixture.createDetachedWorktree();
    writeFileSync(path.join(fixture.worktreeDir, 'work.txt'), 'work\n');
    git(fixture.worktreeDir, 'add', 'work.txt');
    git(fixture.worktreeDir, 'commit', '-qm', 'agent work', '--no-verify');
    // A detached session (no attached client) and a worktree session both
    // run outside the shared checkout's HEAD move and must not block.
    //
    // 日本語
    // detached なセッション（接続クライアントなし）と worktree セッションは、どちらも共有
    // チェックアウトの HEAD 移動の影響外で動くので、ブロックしてはならない。
    fixture.addWorkspaceSession({ sessionId: 'detached', clientCount: 0 });
    fixture.addWorkspaceSession({
      sessionId: 'other-worktree',
      worktree: {
        path: path.join(fixture.workspaceDir, '.qwen', 'worktrees', 'other'),
      },
      clientCount: 1,
    });

    const res = await request(fixture.app)
      .post(`/session/${fixture.sessionId}/worktree-handoff`)
      .send({ to: 'local', name: 'feat/ok' });

    expect(res.status).toBe(200);
    expect(git(fixture.workspaceDir, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe(
      'feat/ok',
    );
  });

  // 【補足】worktree の HEAD がベースより古いコミット（祖先）にある場合、それは「ベースより
  // 先に進んだ作業」ではないのでブランチ昇格をせず、ローカルの HEAD を巻き戻さないこと
  // （スナップショットだけを持ち込み、200 で main のまま）。
  it('does not rewind the local checkout when the worktree HEAD is behind its base (R9-4)', async () => {
    const fixture = makeFixture();
    fixture.writeTranscript();
    // Advance main to a second commit so HEAD~1 exists; the worktree is
    // created at that tip (its recorded base), then the agent checks out the
    // OLDER commit without committing — a detached HEAD behind the base.
    //
    // 日本語
    // main を 2 つ目のコミットへ進めて HEAD~1 を存在させる。worktree はその先端（記録される
    // ベース）で作られ、その後エージェントがコミットせずに「古い」コミットを checkout する —
    // ベースより後ろにある detached HEAD。
    writeFileSync(path.join(fixture.workspaceDir, 'second.txt'), 'second\n');
    git(fixture.workspaceDir, 'add', 'second.txt');
    git(fixture.workspaceDir, 'commit', '-qm', 'second', '--no-verify');
    const base = git(fixture.workspaceDir, 'rev-parse', 'HEAD');
    const older = git(fixture.workspaceDir, 'rev-parse', 'HEAD~1');
    await fixture.createDetachedWorktree();
    git(fixture.worktreeDir, 'checkout', '-q', '--detach', older);

    const res = await request(fixture.app)
      .post(`/session/${fixture.sessionId}/worktree-handoff`)
      .send({ to: 'local' });

    // Snapshot-only: the behind-base HEAD is an ancestor, not work moved past
    // the base, so no branch is promoted and the user's checkout stays put.
    //
    // 日本語
    // スナップショットのみ: ベースより後ろの HEAD は祖先であって、ベースより先へ進めた作業では
    // ないので、ブランチは昇格されず、ユーザーのチェックアウトはそのまま。
    expect(res.status).toBe(200);
    expect(res.body.worktree).toBeNull();
    expect(git(fixture.workspaceDir, 'rev-parse', 'HEAD')).toBe(base);
    expect(git(fixture.workspaceDir, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe(
      'main',
    );
    expect(git(fixture.workspaceDir, 'branch', '--list', 'worktree-*')).toBe(
      '',
    );
  });

  // 【補足】「Create branch here」でブランチを記録済みの worktree でも、その先端がベースより
  // 後ろなら 409 `worktree_head_behind_base` で拒否し、ローカルの HEAD を巻き戻さないこと。
  it('refuses a recorded branch whose tip is behind the base (R10-1)', async () => {
    const fixture = makeFixture();
    fixture.writeTranscript();
    writeFileSync(path.join(fixture.workspaceDir, 'second.txt'), 'second\n');
    git(fixture.workspaceDir, 'add', 'second.txt');
    git(fixture.workspaceDir, 'commit', '-qm', 'second', '--no-verify');
    const base = git(fixture.workspaceDir, 'rev-parse', 'HEAD');
    await fixture.createDetachedWorktree();
    // Reset behind the base, then record a branch ("Create branch here"). The
    // behind-base guard must apply to the recorded-branch shape too, not just
    // the detached promotion.
    //
    // 日本語
    // ベースより後ろへ reset してからブランチを記録する（「Create branch here」）。ベースより
    // 後ろかの検査は、detached の昇格だけでなく、記録済みブランチの形にも適用されなければならない。
    git(fixture.worktreeDir, 'reset', '--hard', 'HEAD~1');
    const branchRes = await request(fixture.app)
      .post(`/session/${fixture.sessionId}/worktree-branch`)
      .send({ name: 'feat/behind' });
    expect(branchRes.status).toBe(200);

    const res = await request(fixture.app)
      .post(`/session/${fixture.sessionId}/worktree-handoff`)
      .send({ to: 'local' });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('worktree_head_behind_base');
    expect(git(fixture.workspaceDir, 'rev-parse', 'HEAD')).toBe(base);
    expect(git(fixture.workspaceDir, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe(
      'main',
    );
  });

  // 【補足】サイドカーの worktreeBase が、形式は正しいがリポジトリに存在しない SHA の場合、
  // 祖先関係を判定できないので昇格せず 409 `worktree_handoff_base_unavailable`（fail closed）。
  it('refuses when the recorded base object is unreadable (R11-14)', async () => {
    const fixture = makeFixture();
    fixture.writeTranscript();
    await fixture.createDetachedWorktree();
    const head = git(fixture.worktreeDir, 'rev-parse', 'HEAD');
    // A syntactically valid but absent base SHA (a pruned sibling's tip): the
    // ancestry probe cannot answer and must fail closed, not promote.
    //
    // 日本語
    // 構文上は正しいが存在しないベース SHA（削除された兄弟 worktree の先端）: 祖先関係の
    // 確認は答えを出せないので、昇格せず安全側に失敗しなければならない。
    await writeWorktreeSession(
      fixture.sessionService.getWorktreeSessionPath(fixture.sessionId),
      {
        slug: fixture.slug,
        worktreePath: fixture.worktreeDir,
        worktreeBranch: '',
        originalCwd: fixture.workspaceDir,
        workspaceCwd: fixture.workspaceDir,
        originalBranch: 'main',
        originalHeadCommit: head,
        worktreeBase: '0123456789abcdef0123456789abcdef01234567',
      },
    );

    const res = await request(fixture.app)
      .post(`/session/${fixture.sessionId}/worktree-handoff`)
      .send({ to: 'local' });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('worktree_handoff_base_unavailable');
    expect(git(fixture.workspaceDir, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe(
      'main',
    );
  });

  // 【補足】worktree のコミットとローカルのコミットが同じベースから分岐している場合、
  // worktree 側のブランチを checkout するとローカルのコミットが失われる（巻き戻る）ため、
  // 409 `local_head_moved` で拒否し、ローカルの HEAD と local.txt を保持すること。
  it('refuses a divergent-base handoff whose checkout would rewind local work (R11-6)', async () => {
    const fixture = makeFixture();
    fixture.writeTranscript();
    await fixture.createDetachedWorktree();
    const base = git(fixture.workspaceDir, 'rev-parse', 'HEAD');
    // Agent commits in the worktree (a child of the base, not of the local
    // commit below); the user then commits locally, diverging from it.
    //
    // 日本語
    // エージェントが worktree でコミットする（下のローカルコミットではなくベースの子）。その後
    // ユーザーがローカルでコミットし、そこから分岐する。
    writeFileSync(path.join(fixture.worktreeDir, 'agent.txt'), 'agent\n');
    git(fixture.worktreeDir, 'add', 'agent.txt');
    git(fixture.worktreeDir, 'commit', '-qm', 'agent', '--no-verify');
    writeFileSync(path.join(fixture.workspaceDir, 'local.txt'), 'local\n');
    git(fixture.workspaceDir, 'add', 'local.txt');
    git(fixture.workspaceDir, 'commit', '-qm', 'local', '--no-verify');
    const localHead = git(fixture.workspaceDir, 'rev-parse', 'HEAD');
    // The branch-route shape records originalHeadCommit=localHead (so the
    // moved-ahead gate sees localHead===gateBase) and worktreeBase=base.
    //
    // 日本語
    // branch ルートの形は originalHeadCommit=localHead（なので「先へ進んだか」のゲートは
    // localHead===gateBase と見る）と worktreeBase=base を記録する。
    // 【補足】つまり単純な「ローカル HEAD が動いたか」の比較はすり抜けるので、分岐の検査で止める必要がある。
    await writeWorktreeSession(
      fixture.sessionService.getWorktreeSessionPath(fixture.sessionId),
      {
        slug: fixture.slug,
        worktreePath: fixture.worktreeDir,
        worktreeBranch: '',
        originalCwd: fixture.workspaceDir,
        workspaceCwd: fixture.workspaceDir,
        originalBranch: 'main',
        originalHeadCommit: localHead,
        worktreeBase: base,
      },
    );

    const res = await request(fixture.app)
      .post(`/session/${fixture.sessionId}/worktree-handoff`)
      .send({ to: 'local' });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('local_head_moved');
    expect(git(fixture.workspaceDir, 'rev-parse', 'HEAD')).toBe(localHead);
    expect(existsSync(path.join(fixture.workspaceDir, 'local.txt'))).toBe(true);
  });

  // 【補足】追跡対象のファイル docs を削除して同名ディレクトリに置き換え、その中に未追跡の
  // plan.md を置いた変更（ファイル → ディレクトリ）が、ローカルへ正しく持ち込まれること。
  it('carries a tracked file deleted into a directory on handoff to local (R11-10)', async () => {
    const fixture = makeFixture();
    fixture.writeTranscript();
    writeFileSync(path.join(fixture.workspaceDir, 'docs'), 'tracked-doc\n');
    git(fixture.workspaceDir, 'add', 'docs');
    git(fixture.workspaceDir, 'commit', '-qm', 'docs', '--no-verify');
    await fixture.createDetachedWorktree();
    // Agent: rm docs && mkdir docs && write docs/plan.md (left untracked).
    // エージェント: rm docs && mkdir docs && docs/plan.md を書く（未追跡のまま）。
    rmSync(path.join(fixture.worktreeDir, 'docs'));
    mkdirSync(path.join(fixture.worktreeDir, 'docs'));
    writeFileSync(path.join(fixture.worktreeDir, 'docs', 'plan.md'), 'plan\n');

    const res = await request(fixture.app)
      .post(`/session/${fixture.sessionId}/worktree-handoff`)
      .send({ to: 'local' });

    expect(res.status).toBe(200);
    expect(
      statSync(path.join(fixture.workspaceDir, 'docs')).isDirectory(),
    ).toBe(true);
    expect(
      readFileSync(path.join(fixture.workspaceDir, 'docs', 'plan.md'), 'utf8'),
    ).toBe('plan\n');
  });

  // 【補足】ローカルに .gitignore 対象の secret.env（ユーザー固有の内容）があり、worktree 側が
  // 同名ファイルを強制追加してコミットしている場合、ブランチ checkout がローカルの ignored
  // ファイルを上書きしないよう 409 `handoff_checkout_failed` で拒否し、内容を保持すること。
  it('refuses a handoff whose checkout would overwrite a local ignored file', async () => {
    const fixture = makeFixture();
    fixture.writeTranscript();
    writeFileSync(
      path.join(fixture.workspaceDir, '.gitignore'),
      'secret.env\n',
    );
    git(fixture.workspaceDir, 'add', '.gitignore');
    git(fixture.workspaceDir, 'commit', '-qm', 'ignore', '--no-verify');
    await fixture.createDetachedWorktree();
    // The worktree force-adds and commits secret.env, so the promoted branch
    // tracks it; the local checkout has its own ignored copy.
    //
    // 日本語
    // worktree は secret.env を強制追加してコミットするので、昇格されたブランチはそれを追跡する。
    // ローカルのチェックアウトには独自の ignored なコピーがある。
    writeFileSync(
      path.join(fixture.worktreeDir, 'secret.env'),
      'AGENT_TEMPLATE\n',
    );
    git(fixture.worktreeDir, 'add', '-f', 'secret.env');
    git(fixture.worktreeDir, 'commit', '-qm', 'agent secret', '--no-verify');
    writeFileSync(
      path.join(fixture.workspaceDir, 'secret.env'),
      'LOCAL_UNIQUE_SECRET\n',
    );

    const res = await request(fixture.app)
      .post(`/session/${fixture.sessionId}/worktree-handoff`)
      .send({ to: 'local' });

    // The clean gate cannot see the ignored file; the checkout must refuse to
    // overwrite it rather than destroy unrecoverable local content.
    //
    // 日本語
    // クリーンゲートは ignored ファイルを見られない。復元不能なローカルの内容を破壊するのではなく、
    // checkout がその上書きを拒否しなければならない。
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('handoff_checkout_failed');
    expect(
      readFileSync(path.join(fixture.workspaceDir, 'secret.env'), 'utf8'),
    ).toBe('LOCAL_UNIQUE_SECRET\n');
  });

  // 【補足】worktree 側で README.md をディレクトリに置き換え、ローカル側では README.md を
  // 新しい内容でコミットしている場合、持ち込みがローカルのコミット内容を壊すので
  // 409 `handoff_snapshot_conflict` で拒否すること。
  it('refuses a file-to-directory carry that would clobber a local commit', async () => {
    const fixture = makeFixture();
    fixture.writeTranscript();
    await fixture.createDetachedWorktree();
    // Worktree (still at the base): delete README.md into a directory.
    // worktree（まだベースのまま）: README.md を削除してディレクトリにする。
    rmSync(path.join(fixture.worktreeDir, 'README.md'));
    mkdirSync(path.join(fixture.worktreeDir, 'README.md'));
    writeFileSync(
      path.join(fixture.worktreeDir, 'README.md', 'agent.txt'),
      'agent\n',
    );
    // The user commits new README.md content locally (ahead of the base).
    // ユーザーはローカルで README.md の新しい内容をコミットする（ベースより先へ進む）。
    writeFileSync(
      path.join(fixture.workspaceDir, 'README.md'),
      'LOCAL_NEW_CONTENT\n',
    );
    git(fixture.workspaceDir, 'add', 'README.md');
    git(fixture.workspaceDir, 'commit', '-qm', 'local readme', '--no-verify');

    const res = await request(fixture.app)
      .post(`/session/${fixture.sessionId}/worktree-handoff`)
      .send({ to: 'local' });

    // The stash omits the file->directory deletion, so the supplemental
    // removal must apply the same conflict rule as the snapshot apply.
    //
    // 日本語
    // stash にはファイル → ディレクトリの削除が含まれないので、補助的な削除処理も
    // スナップショット適用と同じ競合ルールを適用しなければならない。
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('handoff_snapshot_conflict');
    expect(
      readFileSync(path.join(fixture.workspaceDir, 'README.md'), 'utf8'),
    ).toBe('LOCAL_NEW_CONTENT\n');
  });

  // 【補足】worktree が secret.env を強制ステージしただけ（未コミット）で HEAD がベースのまま
  // の場合、ブランチ checkout は走らないのでスナップショット適用側で ignored ファイルの
  // 上書きを検出し、409 `handoff_snapshot_conflict` で拒否すること。
  it('refuses a snapshot apply that would overwrite a local ignored file at base (R12-2)', async () => {
    const fixture = makeFixture();
    fixture.writeTranscript();
    writeFileSync(
      path.join(fixture.workspaceDir, '.gitignore'),
      'secret.env\n',
    );
    git(fixture.workspaceDir, 'add', '.gitignore');
    git(fixture.workspaceDir, 'commit', '-qm', 'ignore', '--no-verify');
    await fixture.createDetachedWorktree();
    // The worktree force-adds secret.env but does NOT commit it: HEAD stays
    // at the base (branch '', head === base), so no branch checkout runs and
    // --no-overwrite-ignore never fires. The staged file rides the stash
    // snapshot, whose apply would silently replace the local ignored copy.
    //
    // 日本語
    // worktree は secret.env を強制追加するがコミット「しない」: HEAD はベースのまま
    // （branch ''、head === base）なのでブランチの checkout は走らず、--no-overwrite-ignore も
    // 効かない。ステージされたファイルは stash のスナップショットに乗り、その適用はローカルの
    // ignored なコピーを黙って置き換えてしまう。
    writeFileSync(
      path.join(fixture.worktreeDir, 'secret.env'),
      'AGENT_TEMPLATE\n',
    );
    git(fixture.worktreeDir, 'add', '-f', 'secret.env');
    writeFileSync(
      path.join(fixture.workspaceDir, 'secret.env'),
      'LOCAL_UNIQUE_SECRET\n',
    );

    const res = await request(fixture.app)
      .post(`/session/${fixture.sessionId}/worktree-handoff`)
      .send({ to: 'local' });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('handoff_snapshot_conflict');
    expect(
      readFileSync(path.join(fixture.workspaceDir, 'secret.env'), 'utf8'),
    ).toBe('LOCAL_UNIQUE_SECRET\n');
  });

  // 【補足】ワークスペースがリポジトリのサブディレクトリ（app/）の場合でも、
  // リポジトリ相対パス（app/secret.env）で ignored ファイルとの衝突を検出できること。
  it('refuses a snapshot apply that would overwrite an ignored file in a subdirectory workspace (R15-1)', async () => {
    const fixture = makeFixture({ subdir: 'app' });
    fixture.writeTranscript();
    writeFileSync(path.join(fixture.repoRoot, '.gitignore'), 'secret.env\n');
    git(fixture.repoRoot, 'add', '.gitignore');
    git(fixture.repoRoot, 'commit', '-qm', 'ignore', '--no-verify');
    await fixture.createDetachedWorktree();
    // The snapshot's path is repository-relative (app/secret.env) while the
    // local checkout is the app/ subdirectory: enumerating ignored files from
    // the subdir would miss it and let the apply overwrite the local copy.
    //
    // 日本語
    // スナップショットのパスはリポジトリ相対（app/secret.env）だが、ローカルのチェックアウトは
    // app/ サブディレクトリ: サブディレクトリから ignored ファイルを列挙すると見落とし、
    // 適用がローカルのコピーを上書きしてしまう。
    writeFileSync(
      path.join(fixture.worktreeDir, 'app', 'secret.env'),
      'AGENT_TEMPLATE\n',
    );
    git(fixture.worktreeDir, 'add', '-f', 'app/secret.env');
    writeFileSync(
      path.join(fixture.workspaceDir, 'secret.env'),
      'LOCAL_UNIQUE_SECRET\n',
    );

    const res = await request(fixture.app)
      .post(`/session/${fixture.sessionId}/worktree-handoff`)
      .send({ to: 'local' });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('handoff_snapshot_conflict');
    expect(
      readFileSync(path.join(fixture.workspaceDir, 'secret.env'), 'utf8'),
    ).toBe('LOCAL_UNIQUE_SECRET\n');
  });

  // 【補足】worktree 側の通常ファイル `secret` が、ローカルの ignored なディレクトリ
  // `secret/`（中に unique.txt）を置き換えてしまうケースを検出して 409 で拒否すること。
  // パスの完全一致だけでなく「親子関係」の衝突も見る必要がある。
  it('refuses a snapshot file that would replace an ignored directory (R15-2)', async () => {
    const fixture = makeFixture();
    fixture.writeTranscript();
    writeFileSync(path.join(fixture.workspaceDir, '.gitignore'), 'secret\n');
    git(fixture.workspaceDir, 'add', '.gitignore');
    git(fixture.workspaceDir, 'commit', '-qm', 'ignore', '--no-verify');
    await fixture.createDetachedWorktree();
    // The worktree carries a regular file `secret`; the local checkout holds
    // ignored content at secret/unique.txt. Applying would replace the
    // directory and destroy unique.txt (exact-path equality alone misses it).
    //
    // 日本語
    // worktree は通常ファイル `secret` を持ち込み、ローカルのチェックアウトは secret/unique.txt に
    // ignored な内容を持つ。適用するとディレクトリが置き換えられ unique.txt が破壊される
    // （パスの完全一致比較だけでは見落とす）。
    writeFileSync(path.join(fixture.worktreeDir, 'secret'), 'AGENT_FILE\n');
    git(fixture.worktreeDir, 'add', '-f', 'secret');
    mkdirSync(path.join(fixture.workspaceDir, 'secret'));
    writeFileSync(
      path.join(fixture.workspaceDir, 'secret', 'unique.txt'),
      'LOCAL_UNIQUE\n',
    );

    const res = await request(fixture.app)
      .post(`/session/${fixture.sessionId}/worktree-handoff`)
      .send({ to: 'local' });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('handoff_snapshot_conflict');
    expect(
      readFileSync(
        path.join(fixture.workspaceDir, 'secret', 'unique.txt'),
        'utf8',
      ),
    ).toBe('LOCAL_UNIQUE\n');
  });

  // 【補足】大文字小文字を区別しないファイルシステムでは SECRET.env と secret.env が同じ
  // ファイルになるため、大文字小文字違いの別名による ignored ファイル上書きも検出すること。
  it('refuses a case-aliased snapshot overwrite on a case-insensitive target (R15-3)', async () => {
    const fixture = makeFixture();
    fixture.writeTranscript();
    writeFileSync(
      path.join(fixture.workspaceDir, '.gitignore'),
      'secret.env\n',
    );
    git(fixture.workspaceDir, 'add', '.gitignore');
    git(fixture.workspaceDir, 'commit', '-qm', 'ignore', '--no-verify');
    await fixture.createDetachedWorktree();
    writeFileSync(
      path.join(fixture.worktreeDir, 'SECRET.env'),
      'AGENT_TEMPLATE\n',
    );
    git(fixture.worktreeDir, 'add', '-f', 'SECRET.env');
    // Force core.ignorecase to exercise the case-folding path on a
    // case-sensitive host: SECRET.env and secret.env name one file on a
    // case-insensitive filesystem.
    //
    // 日本語
    // core.ignorecase を強制して、大文字小文字を区別するホストでも大文字小文字の畳み込み経路を
    // 実行させる: 区別しないファイルシステムでは SECRET.env と secret.env は 1 つのファイルを指す。
    git(fixture.repoRoot, 'config', 'core.ignorecase', 'true');
    writeFileSync(
      path.join(fixture.workspaceDir, 'secret.env'),
      'LOCAL_UNIQUE_SECRET\n',
    );

    const res = await request(fixture.app)
      .post(`/session/${fixture.sessionId}/worktree-handoff`)
      .send({ to: 'local' });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('handoff_snapshot_conflict');
    expect(
      readFileSync(path.join(fixture.workspaceDir, 'secret.env'), 'utf8'),
    ).toBe('LOCAL_UNIQUE_SECRET\n');
  });

  // 【補足】R15-2 の逆パターン: worktree 側のディレクトリ `secret/` が、ローカルの ignored な
  // 通常ファイル `secret` を置き換えるケースも 409 で拒否し、ファイルのまま保持すること。
  it('refuses a snapshot directory that would replace an ignored local file (R16-1)', async () => {
    const fixture = makeFixture();
    fixture.writeTranscript();
    writeFileSync(path.join(fixture.workspaceDir, '.gitignore'), 'secret\n');
    git(fixture.workspaceDir, 'add', '.gitignore');
    git(fixture.workspaceDir, 'commit', '-qm', 'ignore', '--no-verify');
    await fixture.createDetachedWorktree();
    // The worktree carries secret/agent.txt; the local holds an ignored regular
    // FILE secret. Applying would replace the file with a directory.
    //
    // 日本語
    // worktree は secret/agent.txt を持ち込み、ローカルは ignored な通常「ファイル」secret を持つ。
    // 適用するとファイルがディレクトリに置き換えられてしまう。
    mkdirSync(path.join(fixture.worktreeDir, 'secret'));
    writeFileSync(
      path.join(fixture.worktreeDir, 'secret', 'agent.txt'),
      'agent\n',
    );
    git(fixture.worktreeDir, 'add', '-f', 'secret/agent.txt');
    writeFileSync(path.join(fixture.workspaceDir, 'secret'), 'LOCAL_UNIQUE\n');

    const res = await request(fixture.app)
      .post(`/session/${fixture.sessionId}/worktree-handoff`)
      .send({ to: 'local' });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('handoff_snapshot_conflict');
    expect(
      readFileSync(path.join(fixture.workspaceDir, 'secret'), 'utf8'),
    ).toBe('LOCAL_UNIQUE\n');
    expect(statSync(path.join(fixture.workspaceDir, 'secret')).isFile()).toBe(
      true,
    );
  });

  // 【補足】Unicode 正規化の違い（NFC の 'café' と NFD の 'cafe' + 結合アクセント）で
  // 同じ名前として扱われ得るパスも、ignored ファイルの上書きとして検出すること
  // （macOS の FS は正規化を同一視するため）。
  it('refuses a Unicode-equivalent snapshot path (R16-2)', async () => {
    const fixture = makeFixture();
    fixture.writeTranscript();
    const nfc = 'caf\u00e9.env';
    const nfd = 'cafe\u0301.env';
    writeFileSync(path.join(fixture.workspaceDir, '.gitignore'), nfc + '\n');
    git(fixture.workspaceDir, 'add', '.gitignore');
    git(fixture.workspaceDir, 'commit', '-qm', 'ignore', '--no-verify');
    await fixture.createDetachedWorktree();
    writeFileSync(path.join(fixture.worktreeDir, nfd), 'AGENT_TEMPLATE\n');
    git(fixture.worktreeDir, 'add', '-f', nfd);
    writeFileSync(path.join(fixture.workspaceDir, nfc), 'LOCAL_UNIQUE\n');

    const res = await request(fixture.app)
      .post(`/session/${fixture.sessionId}/worktree-handoff`)
      .send({ to: 'local' });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('handoff_snapshot_conflict');
    expect(readFileSync(path.join(fixture.workspaceDir, nfc), 'utf8')).toBe(
      'LOCAL_UNIQUE\n',
    );
  });

  // 【補足】it.skipIf(条件) は条件が true のときテストをスキップする vitest の API。
  // 語末シグマ ς と σ を同一視する FS（macOS 等）でのみ、その別名による上書きを検出することを確認する。
  it.skipIf(!fsFoldsFinalSigma)(
    'refuses a final-sigma case alias on a case-insensitive filesystem (R17-1)',
    async () => {
      const fixture = makeFixture();
      fixture.writeTranscript();
      const finalSigma = '\u03c2.env';
      const sigma = '\u03c3.env';
      writeFileSync(path.join(fixture.workspaceDir, '.gitignore'), '*.env\n');
      git(fixture.workspaceDir, 'add', '.gitignore');
      git(fixture.workspaceDir, 'commit', '-qm', 'ignore', '--no-verify');
      await fixture.createDetachedWorktree();
      writeFileSync(path.join(fixture.worktreeDir, sigma), 'AGENT_TEMPLATE\n');
      git(fixture.worktreeDir, 'add', '-f', sigma);
      writeFileSync(
        path.join(fixture.workspaceDir, finalSigma),
        'LOCAL_UNIQUE\n',
      );

      const res = await request(fixture.app)
        .post(`/session/${fixture.sessionId}/worktree-handoff`)
        .send({ to: 'local' });

      expect(res.status).toBe(409);
      expect(res.body.code).toBe('handoff_snapshot_conflict');
      expect(
        readFileSync(path.join(fixture.workspaceDir, finalSigma), 'utf8'),
      ).toBe('LOCAL_UNIQUE\n');
    },
  );

  // 【補足】シグマ別名の FS で、worktree 側のファイル σ.secret がローカルの ignored な
  // ディレクトリ ς.secret/ と同一視されて置き換えるケースも拒否すること（macOS 限定）。
  it.skipIf(!fsFoldsFinalSigma)(
    'refuses a snapshot file aliasing an ignored directory (R18-1 macOS)',
    async () => {
      const fixture = makeFixture();
      fixture.writeTranscript();
      const finalSigmaDir = '\u03c2.secret';
      const sigmaFile = '\u03c3.secret';
      writeFileSync(
        path.join(fixture.workspaceDir, '.gitignore'),
        '*.secret\n',
      );
      git(fixture.workspaceDir, 'add', '.gitignore');
      git(fixture.workspaceDir, 'commit', '-qm', 'ignore', '--no-verify');
      await fixture.createDetachedWorktree();
      writeFileSync(path.join(fixture.worktreeDir, sigmaFile), 'AGENT_FILE\n');
      git(fixture.worktreeDir, 'add', '-f', sigmaFile);
      mkdirSync(path.join(fixture.workspaceDir, finalSigmaDir));
      writeFileSync(
        path.join(fixture.workspaceDir, finalSigmaDir, 'unique.txt'),
        'LOCAL_UNIQUE\n',
      );

      const res = await request(fixture.app)
        .post(`/session/${fixture.sessionId}/worktree-handoff`)
        .send({ to: 'local' });

      expect(res.status).toBe(409);
      expect(res.body.code).toBe('handoff_snapshot_conflict');
      expect(
        readFileSync(
          path.join(fixture.workspaceDir, finalSigmaDir, 'unique.txt'),
          'utf8',
        ),
      ).toBe('LOCAL_UNIQUE\n');
    },
  );

  it('fails closed when the local checkout is not the bound workspace (R9-1)', async () => {
    // Daemon bound to a subdirectory; a branch-route-shaped sidecar records
    // originalCwd as the repo top. listWorkspaceSessions cannot answer for the
    // repo top, so the occupancy guard must fail closed rather than proceed.
    //
    // 日本語
    // デーモンはサブディレクトリにバインドされ、branch ルート形式のサイドカーは originalCwd を
    // リポジトリのトップとして記録する。listWorkspaceSessions はリポジトリのトップについて
    // 答えられないので、占有ガードは先へ進まず安全側に失敗しなければならない。
    const fixture = makeFixture({ subdir: 'sub' });
    fixture.writeTranscript();
    await fixture.createDetachedWorktree();
    await writeWorktreeSession(
      fixture.sessionService.getWorktreeSessionPath(fixture.sessionId),
      {
        slug: fixture.slug,
        worktreePath: fixture.worktreeDir,
        worktreeBranch: '',
        originalCwd: fixture.repoRoot,
        workspaceCwd: fixture.workspaceDir,
        originalBranch: 'main',
        originalHeadCommit: git(fixture.repoRoot, 'rev-parse', 'HEAD'),
      },
    );

    const res = await request(fixture.app)
      .post(`/session/${fixture.sessionId}/worktree-handoff`)
      .send({ to: 'local' });

    // No occupant is even needed: the guard cannot enumerate the repo-top
    // checkout's occupants from a subdirectory-bound daemon, so it must fail
    // closed rather than proceed on an empty (unanswerable) session list.
    //
    // 日本語
    // 占有者すら必要ない: サブディレクトリにバインドされたデーモンからはリポジトリトップの
    // チェックアウトの占有者を列挙できないので、空の（答えられない）セッション一覧のまま
    // 進まずに安全側に失敗しなければならない。
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('handoff_workspace_occupied');
    expect(git(fixture.repoRoot, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe(
      'main',
    );
  });

  // 【補足】別々の worktree にいる 2 セッションが同時に（Promise.all で並行に）同じローカル
  // チェックアウトへハンドオフしても、ローカルチェックアウト単位のロックで直列化され、
  // 一方だけが成功（200）し、他方は勝者が占有者になったことを見て 409
  // `handoff_workspace_occupied` になること。cd も 1 回だけ。
  it('serializes two concurrent handoffs into one checkout (R11-1)', async () => {
    const fixture = makeFixture();
    fixture.writeTranscript();
    await fixture.createDetachedWorktree();
    writeFileSync(path.join(fixture.worktreeDir, 'a.txt'), 'a\n');
    git(fixture.worktreeDir, 'add', 'a.txt');
    git(fixture.worktreeDir, 'commit', '-qm', 'a', '--no-verify');

    // A second session in its OWN worktree of the same workspace (a different
    // realTarget lock key), also handing off to local.
    //
    // 日本語
    // 同じワークスペースの「自分専用」の worktree にいる 2 つ目のセッション（ロックキー realTarget
    // が異なる）も、ローカルへハンドオフする。
    const session2 = randomUUID();
    const slug2 = 'task2';
    const r2 = await fixture.service.createUserWorktree(slug2, 'main', {
      detached: true,
    });
    expect(r2.success).toBe(true);
    const wt2 = r2.worktree!.path;
    writeFileSync(path.join(wt2, 'b.txt'), 'b\n');
    git(wt2, 'add', 'b.txt');
    git(wt2, 'commit', '-qm', 'b', '--no-verify');
    await createWorktreeSessionMarkerExclusive(wt2, session2);
    await writeWorktreeSession(
      fixture.sessionService.getWorktreeSessionPath(session2),
      {
        slug: slug2,
        worktreePath: wt2,
        worktreeBranch: '',
        originalCwd: fixture.workspaceDir,
        workspaceCwd: fixture.workspaceDir,
        originalBranch: 'main',
        originalHeadCommit: git(fixture.workspaceDir, 'rev-parse', 'HEAD'),
      },
    );
    fixture.summaries.set(session2, { hasActivePrompt: false });
    fixture.addWorkspaceSession({
      sessionId: session2,
      worktree: { path: wt2 },
      clientCount: 1,
    });

    const [resA, resB] = await Promise.all([
      request(fixture.app)
        .post(`/session/${fixture.sessionId}/worktree-handoff`)
        .send({ to: 'local', name: 'feat/a' }),
      request(fixture.app)
        .post(`/session/${session2}/worktree-handoff`)
        .send({ to: 'local', name: 'feat/b' }),
    ]);

    // The local-checkout lock serializes them: exactly one lands, the other
    // sees the winner now occupying the checkout and refuses.
    //
    // 日本語
    // ローカルチェックアウトのロックが両者を直列化する: ちょうど 1 つだけが着地し、もう一方は
    // 勝者がチェックアウトを占有していることを見て拒否する。
    expect([resA.status, resB.status].sort()).toEqual([200, 409]);
    const refused = resA.status === 409 ? resA : resB;
    expect(refused.body.code).toBe('handoff_workspace_occupied');
    // Only the winner's branch was checked out; no interleaved double-move.
    // 勝者のブランチだけが checkout された。交互に実行された二重移動は起きていない。
    expect(fixture.cdCalls).toHaveLength(1);
  });

  // 【補足】プロンプト実行中は、ターンがコピー後にファイルを書いて編集が失われ得るため、
  // git を変更する前に 409 `cd_while_prompt_active` で拒否し、cd も行わないこと。
  it('refuses handoff to local while a prompt is active', async () => {
    const fixture = makeFixture();
    fixture.writeTranscript();
    await fixture.createDetachedWorktree();
    fixture.summaries.set(fixture.sessionId, { hasActivePrompt: true });

    const res = await request(fixture.app)
      .post(`/session/${fixture.sessionId}/worktree-handoff`)
      .send({ to: 'local' });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('cd_while_prompt_active');
    expect(fixture.cdCalls).toHaveLength(0);
  });

  // 【補足】受付済みだがまだ実行開始前（pendingPromptCount > 0）のプロンプトがある場合も、
  // hasActivePrompt だけでは静止状態に見えるが、同様に 409 で拒否すること。
  it('refuses handoff while a prompt is admitted but not yet active', async () => {
    const fixture = makeFixture();
    fixture.writeTranscript();
    await fixture.createDetachedWorktree();
    // The attachment-resolution window: admitted (pendingPromptCount > 0)
    // but promptActive still false — hasActivePrompt alone reads quiescent.
    //
    // 日本語
    // 添付ファイル解決中の時間帯: 受付済み（pendingPromptCount > 0）だが promptActive はまだ
    // false — hasActivePrompt だけを見ると静止状態に見えてしまう。
    fixture.summaries.set(fixture.sessionId, {
      hasActivePrompt: false,
      pendingPromptCount: 1,
    });

    const res = await request(fixture.app)
      .post(`/session/${fixture.sessionId}/worktree-handoff`)
      .send({ to: 'local' });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('cd_while_prompt_active');
    expect(fixture.cdCalls).toHaveLength(0);
  });

  // 【補足】逆方向（to: 'worktree'）でもプロンプト実行中は同じく 409 で拒否すること。
  it('refuses handoff to worktree while a prompt is active', async () => {
    const fixture = makeFixture();
    fixture.writeTranscript();
    fixture.summaries.set(fixture.sessionId, { hasActivePrompt: true });

    const res = await request(fixture.app)
      .post(`/session/${fixture.sessionId}/worktree-handoff`)
      .send({ to: 'worktree' });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('cd_while_prompt_active');
    expect(fixture.cdCalls).toHaveLength(0);
  });

  // 【補足】vi.spyOn(...).mockResolvedValueOnce で worktree 作成を「マージ/リベース進行中」の
  // 失敗結果に差し替え、ルートがそれを 409 `worktree_merge_in_progress` に対応付けることを確認する。
  // finally の mockRestore() で、他テストへスパイが漏れないよう元の実装に戻す。
  it('maps an in-progress merge to 409 on handoff to worktree (R13-2)', async () => {
    const fixture = makeFixture();
    fixture.writeTranscript();
    const spy = vi
      .spyOn(GitWorktreeService.prototype, 'createUserWorktree')
      .mockResolvedValueOnce({
        success: false,
        code: 'worktree_merge_in_progress',
        error:
          'The workspace has an in-progress merge or rebase (unmerged files).',
      });
    try {
      const res = await request(fixture.app)
        .post(`/session/${fixture.sessionId}/worktree-handoff`)
        .send({ to: 'worktree' });

      expect(res.status).toBe(409);
      expect(res.body.code).toBe('worktree_merge_in_progress');
    } finally {
      spy.mockRestore();
    }
  });

  // 【補足】未コミット変更のスナップショット取得（createStashSnapshot）が例外になった場合、
  // 変更を失ったまま進まず 409 `handoff_carry_failed` で拒否すること。
  it('refuses handoff to local when the snapshot capture fails silently (R13-1)', async () => {
    const fixture = makeFixture();
    fixture.writeTranscript();
    await fixture.createDetachedWorktree();
    const spy = vi
      .spyOn(GitWorktreeService.prototype, 'createStashSnapshot')
      .mockRejectedValueOnce(new Error('git exited with code 1'));
    try {
      const res = await request(fixture.app)
        .post(`/session/${fixture.sessionId}/worktree-handoff`)
        .send({ to: 'local' });

      expect(res.status).toBe(409);
      expect(res.body.code).toBe('handoff_carry_failed');
    } finally {
      spy.mockRestore();
    }
  });

  // 【補足】スナップショット適用が競合し、かつ適用側自身の復元にも失敗した（restoreFailed）場合、
  // ロールバックがチェックアウトを強制復元したことを detail に正直に書くこと
  // （「きれいに復元できた」と偽らない）。6903276958 はレビューコメント ID【推測】。
  it('surfaces restoreFailed in the conflict refusal detail (6903276958)', async () => {
    const fixture = makeFixture();
    fixture.writeTranscript();
    await fixture.createDetachedWorktree();
    // Dirty the worktree so a non-empty snapshot is captured and the apply
    // path (not the clean-tree skip) runs.
    //
    // 日本語
    // worktree を dirty にして、空でないスナップショットが取られ、（クリーンなツリーの
    // スキップではなく）適用の経路が走るようにする。
    writeFileSync(path.join(fixture.worktreeDir, 'README.md'), 'dirty\n');
    // A conflict whose own restore failed: rollback force-restores the
    // checkout, so the refusal must not claim a clean restore the service
    // could not make.
    //
    // 日本語
    // 自身の復元に失敗した競合: ロールバックがチェックアウトを強制復元するので、拒否応答は
    // サービスが実際にはできなかった「きれいな復元」を主張してはならない。
    const spy = vi
      .spyOn(GitWorktreeService.prototype, 'applyStashSnapshot')
      .mockRejectedValueOnce(
        new WorktreeDirtyCarryConflictError('conflict', {
          conflict: true,
          restoreFailed: true,
        }),
      );
    try {
      const res = await request(fixture.app)
        .post(`/session/${fixture.sessionId}/worktree-handoff`)
        .send({ to: 'local' });

      expect(res.status).toBe(409);
      expect(res.body.code).toBe('handoff_snapshot_conflict');
      expect(res.body.detail).toContain('force-restored by rollback');
    } finally {
      spy.mockRestore();
    }
  });

  // 【補足】二重障害: 適用の復元失敗に加え、ロールバックの強制 checkout も失敗した場合、
  // detail は「復元できなかった」と伝え、「強制復元した」とは書かないこと。
  it('does not claim a restore when rollback force-checkout also fails (round-9 S18)', async () => {
    const fixture = makeFixture();
    fixture.writeTranscript();
    await fixture.createDetachedWorktree();
    writeFileSync(path.join(fixture.worktreeDir, 'README.md'), 'dirty\n');
    // Compound fault: the apply's own restore failed (restoreFailed) AND the
    // same held lock fails rollback's force-checkout. The checkout still holds
    // conflict markers, so the refusal must not claim a restore that never
    // happened.
    //
    // 日本語
    // 複合障害: 適用自身の復元が失敗し（restoreFailed）、さらに同じ保持中のロックのせいで
    // ロールバックの強制 checkout も失敗する。チェックアウトには競合マーカーが残ったままなので、
    // 拒否応答は起きていない復元を主張してはならない。
    const applySpy = vi
      .spyOn(GitWorktreeService.prototype, 'applyStashSnapshot')
      .mockRejectedValueOnce(
        new WorktreeDirtyCarryConflictError('conflict', {
          conflict: true,
          restoreFailed: true,
        }),
      );
    const checkoutSpy = vi
      .spyOn(GitWorktreeService.prototype, 'forceCheckoutBranch')
      .mockRejectedValueOnce(new Error('index lock held'));
    try {
      const res = await request(fixture.app)
        .post(`/session/${fixture.sessionId}/worktree-handoff`)
        .send({ to: 'local' });

      expect(res.status).toBe(409);
      expect(res.body.code).toBe('handoff_snapshot_conflict');
      expect(res.body.detail).toContain('could not be restored');
      expect(res.body.detail).not.toContain('force-restored by rollback');
    } finally {
      applySpy.mockRestore();
      checkoutSpy.mockRestore();
    }
  });

  // 【補足】サイドカーの originalHeadCommit が空（ベース不明）の場合、作業の境界が決められない
  // ので 409 `worktree_handoff_base_unavailable` で拒否すること。
  it('refuses handoff to local when the recorded base is missing', async () => {
    const fixture = makeFixture();
    fixture.writeTranscript();
    await fixture.createDetachedWorktree();
    await writeWorktreeSession(
      fixture.sessionService.getWorktreeSessionPath(fixture.sessionId),
      {
        slug: fixture.slug,
        worktreePath: fixture.worktreeDir,
        worktreeBranch: '',
        originalCwd: fixture.workspaceDir,
        workspaceCwd: fixture.workspaceDir,
        originalBranch: 'main',
        originalHeadCommit: '',
      },
    );

    const res = await request(fixture.app)
      .post(`/session/${fixture.sessionId}/worktree-handoff`)
      .send({ to: 'local' });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('worktree_handoff_base_unavailable');
  });

  // 【補足】サブディレクトリ（sub/）にバインドされたワークスペースでの往復:
  //  1. to: 'worktree' でサイドカーの originalHeadCommit がリポジトリの HEAD になる。
  //  2. worktree 内で sub/new.txt をコミットし、to: 'local' で feat/sub ブランチとして戻すと、
  //     リポジトリ相対パスが正しく解決され workspaceDir/new.txt に現れる。
  it('carries work back from a subdirectory workspace', async () => {
    const fixture = makeFixture({ subdir: 'sub' });
    fixture.writeTranscript();

    const toWorktree = await request(fixture.app)
      .post(`/session/${fixture.sessionId}/worktree-handoff`)
      .send({ to: 'worktree' });
    expect(toWorktree.status).toBe(200);
    const wtPath = toWorktree.body.worktree.path as string;
    const sidecar = await fixture.readSidecar();
    expect(sidecar.state).toBe('valid');
    if (sidecar.state === 'valid') {
      expect(sidecar.session.originalHeadCommit).toBe(
        git(fixture.repoRoot, 'rev-parse', 'HEAD'),
      );
    }

    writeFileSync(path.join(wtPath, 'sub', 'new.txt'), 'work\n');
    git(wtPath, 'add', 'sub/new.txt');
    git(wtPath, 'commit', '-qm', 'agent work', '--no-verify');

    const res = await request(fixture.app)
      .post(`/session/${fixture.sessionId}/worktree-handoff`)
      .send({ to: 'local', name: 'feat/sub' });

    expect(res.status).toBe(200);
    expect(git(fixture.workspaceDir, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe(
      'feat/sub',
    );
    // workspaceDir is already <repo>/sub; the tracked path sub/new.txt
    // lands at <repo>/sub/new.txt = workspaceDir/new.txt.
    //
    // 日本語
    // workspaceDir は既に <repo>/sub。追跡パス sub/new.txt は <repo>/sub/new.txt =
    // workspaceDir/new.txt に着地する。
    expect(existsSync(path.join(fixture.workspaceDir, 'new.txt'))).toBe(true);
  });

  // 【補足】worktree の未追跡ファイル（untracked.txt）もスナップショットでローカルへ持ち込まれること。
  it('carries untracked worktree files back to the local checkout', async () => {
    const fixture = makeFixture();
    fixture.writeTranscript();
    await fixture.createDetachedWorktree();
    writeFileSync(path.join(fixture.worktreeDir, 'work.txt'), 'work\n');
    git(fixture.worktreeDir, 'add', 'work.txt');
    git(fixture.worktreeDir, 'commit', '-qm', 'agent work', '--no-verify');
    writeFileSync(path.join(fixture.worktreeDir, 'untracked.txt'), 'new\n');

    const res = await request(fixture.app)
      .post(`/session/${fixture.sessionId}/worktree-handoff`)
      .send({ to: 'local' });

    expect(res.status).toBe(200);
    expect(existsSync(path.join(fixture.workspaceDir, 'untracked.txt'))).toBe(
      true,
    );
  });

  // 【補足】worktree にコミットが無く HEAD がベースのままなら、ブランチを昇格（作成・checkout）
  // せず、ローカルは main のまま・worktree-* ブランチも作られないこと。
  it('does not promote a branch when the worktree sits at its base', async () => {
    const fixture = makeFixture();
    fixture.writeTranscript();
    await fixture.createDetachedWorktree();

    const res = await request(fixture.app)
      .post(`/session/${fixture.sessionId}/worktree-handoff`)
      .send({ to: 'local' });

    expect(res.status).toBe(200);
    expect(git(fixture.workspaceDir, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe(
      'main',
    );
    expect(git(fixture.workspaceDir, 'branch', '--list', 'worktree-*')).toBe(
      '',
    );
  });

  // 【補足】ローカルがベースより先にコミットを進めている状態で、worktree 側にもコミットがあり
  // ブランチ checkout が必要になる場合、ユーザーのローカルコミットが作業ツリーから消えるので
  // 409 `local_head_moved` で拒否すること。サイドカーは残り、後で再試行できる。
  it('refuses a moved-ahead local checkout when a branch would be checked out (R5-1)', async () => {
    const fixture = makeFixture();
    fixture.writeTranscript();
    await fixture.createDetachedWorktree();
    writeFileSync(path.join(fixture.worktreeDir, 'work.txt'), 'work\n');
    git(fixture.worktreeDir, 'add', 'work.txt');
    git(fixture.worktreeDir, 'commit', '-qm', 'agent work', '--no-verify');
    // A clean local checkout that committed ahead of the base. The
    // worktree has commits, so the handoff would promote a branch and
    // check it out locally — which deletes the user's own ahead-of-base
    // commit from the working tree. The descendant acceptance covers the
    // snapshot-only path, not this combination (R5-1).
    //
    // 日本語
    // ベースより先にコミットした、クリーンなローカルチェックアウト。worktree にはコミットがあるので、
    // ハンドオフはブランチを昇格してローカルで checkout する — それはユーザー自身のベースより先の
    // コミットを作業ツリーから消してしまう。子孫（descendant）の許容はスナップショットのみの経路を
    // 対象にしたもので、この組み合わせは対象外（R5-1）。
    writeFileSync(path.join(fixture.workspaceDir, 'local.txt'), 'local\n');
    git(fixture.workspaceDir, 'add', 'local.txt');
    git(fixture.workspaceDir, 'commit', '-qm', 'local work', '--no-verify');

    const res = await request(fixture.app)
      .post(`/session/${fixture.sessionId}/worktree-handoff`)
      .send({ to: 'local' });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('local_head_moved');
    // The user's commit survives on disk and on main; no branch switch.
    // ユーザーのコミットはディスク上にも main 上にも残る。ブランチの切り替えも起きない。
    expect(existsSync(path.join(fixture.workspaceDir, 'local.txt'))).toBe(true);
    expect(git(fixture.workspaceDir, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe(
      'main',
    );
    expect(git(fixture.workspaceDir, 'branch', '--list', 'worktree-*')).toBe(
      '',
    );
    // The sidecar still names the worktree, so a retry after merging the
    // local work matches the checkout.
    //
    // 日本語
    // サイドカーは worktree を指したままなので、ローカルの作業をマージした後の再試行は
    // チェックアウトと一致する。
    const sidecar = await fixture.readSidecar();
    expect(sidecar.state).toBe('valid');
  });

  // 【補足】名前付きブランチ上の worktree（新しいコミット無し）でも、ローカルで checkout が
  // 必要になるため、ローカルが先に進んでいれば同様に 409 `local_head_moved` で拒否すること。
  it('refuses a moved-ahead local checkout for a named worktree branch (R5-1)', async () => {
    const fixture = makeFixture();
    fixture.writeTranscript();
    // "Create branch here": the worktree sits on a named branch the
    // handoff would check out locally even without any new commits.
    //
    // 日本語
    // 「Create branch here」: worktree は名前付きブランチ上にあり、新しいコミットが無くても
    // ハンドオフはそれをローカルで checkout することになる。
    await fixture.createBranchedWorktree('feat/in-place');
    writeFileSync(path.join(fixture.workspaceDir, 'local.txt'), 'local\n');
    git(fixture.workspaceDir, 'add', 'local.txt');
    git(fixture.workspaceDir, 'commit', '-qm', 'local work', '--no-verify');

    const res = await request(fixture.app)
      .post(`/session/${fixture.sessionId}/worktree-handoff`)
      .send({ to: 'local' });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('local_head_moved');
    expect(existsSync(path.join(fixture.workspaceDir, 'local.txt'))).toBe(true);
    expect(git(fixture.workspaceDir, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe(
      'main',
    );
  });

  // 【補足】name に空文字を明示した場合は 400 `branch_invalid_name`（省略とは区別される）。
  it('rejects an empty branch name with 400', async () => {
    const fixture = makeFixture();
    fixture.writeTranscript();

    const res = await request(fixture.app)
      .post(`/session/${fixture.sessionId}/worktree-handoff`)
      .send({ to: 'local', name: '' });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('branch_invalid_name');
  });

  // 【補足】ローカルへの git 操作（ブランチ作成・checkout・スナップショット適用）の後で
  // セッションの cd（移動）が拒否された場合、ロールバックでローカルを main・クリーン・
  // worktree-* ブランチ無しの元の状態に戻し、サイドカーも元のまま（branch ''）であること。
  it('rolls the local checkout back when relocation is rejected', async () => {
    const fixture = makeFixture();
    fixture.writeTranscript();
    await fixture.createDetachedWorktree();
    writeFileSync(path.join(fixture.worktreeDir, 'work.txt'), 'work\n');
    git(fixture.worktreeDir, 'add', 'work.txt');
    git(fixture.worktreeDir, 'commit', '-qm', 'agent work', '--no-verify');
    writeFileSync(path.join(fixture.worktreeDir, 'untracked.txt'), 'new\n');
    fixture.setCdReject(true);

    const res = await request(fixture.app)
      .post(`/session/${fixture.sessionId}/worktree-handoff`)
      .send({ to: 'local' });

    expect(res.status).toBe(500);
    expect(git(fixture.workspaceDir, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe(
      'main',
    );
    expect(git(fixture.workspaceDir, 'status', '--porcelain')).toBe('');
    expect(git(fixture.workspaceDir, 'branch', '--list', 'worktree-*')).toBe(
      '',
    );
    const sidecar = await fixture.readSidecar();
    expect(sidecar.state).toBe('valid');
    if (sidecar.state === 'valid') {
      expect(sidecar.session.worktreeBranch).toBe('');
    }
  });

  // 【補足】コミットが無く（ブランチ昇格なし）未コミット変更だけを持ち込むケースでも、
  // cd が拒否されたら適用済みの stash を巻き戻してローカルをクリーンに戻すこと。
  it('rolls back the applied stash when relocation is rejected at base', async () => {
    const fixture = makeFixture();
    fixture.writeTranscript();
    await fixture.createDetachedWorktree();
    // Tracked dirty change without a commit: no branch is promoted, but
    // the stash still applies to local before the relocation fails.
    //
    // 日本語
    // コミットの無い追跡ファイルの変更: ブランチは昇格されないが、移動が失敗する前に stash は
    // ローカルに適用される。
    writeFileSync(path.join(fixture.worktreeDir, 'README.md'), 'dirty\n');
    fixture.setCdReject(true);

    const res = await request(fixture.app)
      .post(`/session/${fixture.sessionId}/worktree-handoff`)
      .send({ to: 'local' });

    expect(res.status).toBe(500);
    expect(git(fixture.workspaceDir, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe(
      'main',
    );
    expect(git(fixture.workspaceDir, 'status', '--porcelain')).toBe('');
  });

  // 【補足】ローカル側の post-checkout フックが失敗する（checkout 自体は済むがフックが
  // エラー）場合、409 `handoff_checkout_failed` を返し、元のブランチへ戻して自動作成した
  // ブランチを削除すること。
  it('rolls back when the local checkout hook refuses the checkout', async () => {
    const fixture = makeFixture();
    fixture.writeTranscript();
    await fixture.createDetachedWorktree();
    writeFileSync(path.join(fixture.worktreeDir, 'work.txt'), 'work\n');
    git(fixture.worktreeDir, 'add', 'work.txt');
    git(fixture.worktreeDir, 'commit', '-qm', 'agent work', '--no-verify');
    // A failing post-checkout hook in the local checkout: the checkout
    // itself lands, then the hook errors — the rollback must still
    // restore the original branch and drop the auto-created one.
    // Outside the repo: an untracked hooks dir inside would trip the
    // local-clean gate before the checkout step is reached.
    //
    // 日本語
    // ローカルチェックアウトに失敗する post-checkout フックを置く: checkout 自体は着地し、
    // その後フックがエラーになる — それでもロールバックは元のブランチを復元し、自動作成した
    // ブランチを消さなければならない。
    // フック置き場はリポジトリの外: 中に置くと未追跡の hooks ディレクトリが、checkout の段階に
    // 着く前にローカルのクリーンゲートに引っかかってしまう。
    const hooksDir = path.join(path.dirname(fixture.repoRoot), 'fault-hooks');
    mkdirSync(hooksDir, { recursive: true });
    const hook = path.join(hooksDir, 'post-checkout');
    writeFileSync(hook, '#!/bin/sh\nexit 1\n');
    chmodSync(hook, 0o755);
    // --worktree scopes the fault to the main checkout: a plain config
    // write lands in the shared config, which the managed worktree also
    // reads (configureHooksPath writes there), and the creation step
    // would fail before the local checkout is ever touched.
    //
    // 日本語
    // --worktree で障害をメインのチェックアウトだけに限定する: 普通の config 書き込みは共有設定に
    // 入り、管理対象 worktree もそれを読む（configureHooksPath がそこへ書く）ので、ローカルの
    // チェックアウトに触れる前に作成段階が失敗してしまう。
    git(fixture.workspaceDir, 'config', 'extensions.worktreeConfig', 'true');
    git(
      fixture.workspaceDir,
      'config',
      '--worktree',
      'core.hooksPath',
      hooksDir,
    );

    const res = await request(fixture.app)
      .post(`/session/${fixture.sessionId}/worktree-handoff`)
      .send({ to: 'local' });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('handoff_checkout_failed');
    expect(git(fixture.workspaceDir, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe(
      'main',
    );
    expect(git(fixture.workspaceDir, 'branch', '--list', 'worktree-*')).toBe(
      '',
    );
    const sidecar = await fixture.readSidecar();
    expect(sidecar.state).toBe('valid');
    if (sidecar.state === 'valid') {
      expect(sidecar.session.worktreeBranch).toBe('');
    }
  });

  // 【補足】同じセッションへの重なったハンドオフが所有権ロックで直列化されることの確認:
  //  1. cdGate（未解決の Promise）で 1 つ目のリクエストを cd の途中で止める。
  //  2. 2 つ目のリクエストを送り、300ms 待っても cd が増えない（ロック待ち）ことを確認。
  //  3. release() で 1 つ目を進めると 200、2 つ目はハンドオフ後の状態（worktree 無し）を見て 409。
  it('serializes overlapping handoffs on the ownership lock', async () => {
    const fixture = makeFixture();
    fixture.writeTranscript();
    await fixture.createDetachedWorktree();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    fixture.setCdGate(gate);

    // .then() starts the supertest request (it is lazy until then).
    // .then() で supertest のリクエストを開始する（それまでは遅延評価で送信されない）。
    const first = request(fixture.app)
      .post(`/session/${fixture.sessionId}/worktree-handoff`)
      .send({ to: 'local' })
      .then((r) => r);
    // Let the first request reach the gated relocation (poll: the git
    // probes ahead of it can exceed a fixed sleep on a loaded machine).
    //
    // 日本語
    // 1 つ目のリクエストがゲートされた移動処理に到達するのを待つ（ポーリング: その前の git の
    // 確認処理は、負荷の高いマシンでは固定の sleep 時間を超えることがある）。
    const deadline = Date.now() + 10000;
    while (fixture.cdCalls.length === 0 && Date.now() < deadline) {
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    expect(fixture.cdCalls).toHaveLength(1);
    const second = request(fixture.app)
      .post(`/session/${fixture.sessionId}/worktree-handoff`)
      .send({ to: 'local' })
      .then((r) => r);
    await new Promise((resolve) => setTimeout(resolve, 300));
    // The second request must still be waiting on the ownership lock.
    // 2 つ目のリクエストはまだ所有権ロックを待っていなければならない。
    expect(fixture.cdCalls).toHaveLength(1);
    release();
    const firstRes = await first;
    const secondRes = await second;
    expect(firstRes.status).toBe(200);
    // The second request observes the post-handoff state, not a race.
    // 2 つ目のリクエストは競合ではなく、ハンドオフ後の状態を観測する。
    expect(secondRes.status).toBe(409);
    expect(fixture.cdCalls).toHaveLength(1);
  });

  // 【補足】エージェントが worktree 内で勝手にブランチを作って切り替え、サイドカーの記録
  // （''）と実際のブランチがずれた場合は 409 `worktree_branch_mismatch` で拒否すること。
  it('refuses handoff when the worktree branch drifted from the sidecar', async () => {
    const fixture = makeFixture();
    fixture.writeTranscript();
    await fixture.createDetachedWorktree();
    // The agent branches in place and commits; the sidecar still says ''.
    // エージェントがその場でブランチを作ってコミットする。サイドカーは '' のまま。
    git(fixture.worktreeDir, 'switch', '-c', 'feat/agent');
    writeFileSync(path.join(fixture.worktreeDir, 'work.txt'), 'work\n');
    git(fixture.worktreeDir, 'add', 'work.txt');
    git(fixture.worktreeDir, 'commit', '-qm', 'agent work', '--no-verify');

    const res = await request(fixture.app)
      .post(`/session/${fixture.sessionId}/worktree-handoff`)
      .send({ to: 'local' });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('worktree_branch_mismatch');
    expect(git(fixture.workspaceDir, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe(
      'main',
    );
  });

  // 【補足】旧バージョンのデーモンが書いた `.qwen/.gitignore` が残っていても、クリーンゲートの
  // 前に移行（削除）され、デーモン自身の残骸のせいでハンドオフが拒否されないこと。
  it('migrates legacy daemon residue before the local-clean gate', async () => {
    const fixture = makeFixture();
    fixture.writeTranscript();
    await fixture.createDetachedWorktree();
    // An upgraded checkout still holds the old daemon-written file.
    // アップグレードされたチェックアウトには、旧デーモンが書いたファイルがまだ残っている。
    writeFileSync(
      path.join(fixture.workspaceDir, '.qwen', '.gitignore'),
      '# Auto-generated by qwen-code.\nworktrees/\n',
    );

    const res = await request(fixture.app)
      .post(`/session/${fixture.sessionId}/worktree-handoff`)
      .send({ to: 'local' });

    expect(res.status).toBe(200);
    expect(
      existsSync(path.join(fixture.workspaceDir, '.qwen', '.gitignore')),
    ).toBe(false);
  });

  // 【補足】info/exclude に worktrees の除外ルールが無い（機能導入前のビルドで作られた）場合でも、
  // 旧 .gitignore を削除する際に代わりの除外を用意し、ローカルがクリーン（status が空）のまま
  // ハンドオフが成功すること。
  it('migrates legacy residue on a pre-PR checkout with no exclude rule', async () => {
    const fixture = makeFixture();
    fixture.writeTranscript();
    await fixture.createDetachedWorktree();
    // Simulate a worktree created by a pre-PR build: the worktrees exclude
    // rule does not exist, and the legacy file is the only mechanism hiding
    // the managed directory. Removing it without a replacement would leave
    // the worktree untracked and the clean gate would 409 every handoff.
    // (Keep the marker rules: a real pre-PR worktree has no marker at all,
    // and wiping them would make the untracked carry copy the fixture's
    // marker into the local checkout — an artifact, not the upgrade path.)
    //
    // 日本語
    // PR 以前のビルドで作られた worktree を模擬する: worktrees の除外ルールが存在せず、旧ファイルが
    // 管理ディレクトリを隠す唯一の仕組みになっている。代わりを用意せずにそれを消すと worktree が
    // 未追跡として現れ、クリーンゲートがすべてのハンドオフを 409 にしてしまう。
    // （マーカーのルールは残す: 本物の PR 以前の worktree にはマーカー自体が無く、それらを消すと
    // 未追跡ファイルの持ち込みがフィクスチャのマーカーをローカルにコピーしてしまう — これはテストの
    // 副産物であってアップグレード経路ではない。）
    const excludeRel = git(
      fixture.workspaceDir,
      'rev-parse',
      '--git-path',
      'info/exclude',
    );
    const excludePath = path.resolve(fixture.workspaceDir, excludeRel);
    const kept = readFileSync(excludePath, 'utf8')
      .split('\n')
      .filter((line) => line.trim() !== '/.qwen/worktrees/')
      .join('\n');
    writeFileSync(excludePath, kept);
    writeFileSync(
      path.join(fixture.workspaceDir, '.qwen', '.gitignore'),
      '# Auto-generated by qwen-code.\nworktrees/\n',
    );

    const res = await request(fixture.app)
      .post(`/session/${fixture.sessionId}/worktree-handoff`)
      .send({ to: 'local' });

    expect(res.status).toBe(200);
    expect(
      existsSync(path.join(fixture.workspaceDir, '.qwen', '.gitignore')),
    ).toBe(false);
    expect(git(fixture.workspaceDir, 'status', '--porcelain')).toBe('');
  });

  // 【補足】成功時、プロンプト受付の柵（reset-pending）がちょうど「set → clear」の順で
  // 1 回ずつ操作されること（移譲中だけプロンプトを止める）。
  it('arms the admission barrier for the transfer and clears it after', async () => {
    const fixture = makeFixture();
    fixture.writeTranscript();
    await fixture.createDetachedWorktree();
    writeFileSync(path.join(fixture.worktreeDir, 'work.txt'), 'work\n');
    git(fixture.worktreeDir, 'add', 'work.txt');
    git(fixture.worktreeDir, 'commit', '-qm', 'agent work', '--no-verify');

    const res = await request(fixture.app)
      .post(`/session/${fixture.sessionId}/worktree-handoff`)
      .send({ to: 'local' });

    expect(res.status).toBe(200);
    expect(fixture.resetPendingCalls).toEqual([
      ['set', fixture.sessionId],
      ['clear', fixture.sessionId],
    ]);
  });

  // 【補足】cd が拒否されて失敗（500）した場合も、自分が立てた柵は必ず解除されること
  // （柵が残るとセッションが以後プロンプトを受け付けなくなる）。
  it('clears the admission barrier when the transfer fails', async () => {
    const fixture = makeFixture();
    fixture.writeTranscript();
    await fixture.createDetachedWorktree();
    fixture.setCdReject(true);

    const res = await request(fixture.app)
      .post(`/session/${fixture.sessionId}/worktree-handoff`)
      .send({ to: 'local' });

    expect(res.status).toBe(500);
    expect(fixture.resetPendingCalls).toEqual([
      ['set', fixture.sessionId],
      ['clear', fixture.sessionId],
    ]);
  });

  // 【補足】セッションがサブディレクトリ（pkg/）へ cd していても、worktree はワークスペースの
  // ルートの .qwen/ 配下に作られ（pkg/.qwen は作られない）、サイドカーの originalCwd は
  // ワークスペースのルートになること。その後ローカルへ戻すことも可能。
  it('places the worktree at the workspace root for a cd-into-subdir session', async () => {
    const fixture = makeFixture();
    fixture.writeTranscript();
    const pkgDir = path.join(fixture.workspaceDir, 'pkg');
    mkdirSync(pkgDir, { recursive: true });
    writeFileSync(path.join(pkgDir, 'README.md'), 'pkg\n');
    git(fixture.workspaceDir, 'add', 'pkg');
    git(fixture.workspaceDir, 'commit', '-qm', 'pkg', '--no-verify');
    fixture.setEffectiveCwd(pkgDir);

    const toWorktree = await request(fixture.app)
      .post(`/session/${fixture.sessionId}/worktree-handoff`)
      .send({ to: 'worktree' });
    expect(toWorktree.status).toBe(200);
    const wtPath = toWorktree.body.worktree.path as string;
    expect(wtPath.startsWith(path.join(fixture.workspaceDir, '.qwen'))).toBe(
      true,
    );
    expect(existsSync(path.join(pkgDir, '.qwen'))).toBe(false);
    const sidecar = await fixture.readSidecar();
    expect(sidecar.state).toBe('valid');
    if (sidecar.state === 'valid') {
      expect(sidecar.session.originalCwd).toBe(fixture.workspaceDir);
    }

    const toLocal = await request(fixture.app)
      .post(`/session/${fixture.sessionId}/worktree-handoff`)
      .send({ to: 'local' });
    expect(toLocal.status).toBe(200);
  });

  // 【補足】既に記録済みブランチ上にある worktree の to: 'local' では、そのブランチがローカルで
  // checkout され、worktree 側は同じコミットの detached HEAD になってブランチを手放すこと
  // （git では同じブランチを 2 つのチェックアウトで同時に checkout できないため）。
  it('hands off a worktree that already sits on its recorded branch', async () => {
    const fixture = makeFixture();
    fixture.writeTranscript();
    await fixture.createBranchedWorktree('feat/agent');

    const res = await request(fixture.app)
      .post(`/session/${fixture.sessionId}/worktree-handoff`)
      .send({ to: 'local' });

    expect(res.status).toBe(200);
    expect(res.body.worktree).toBeNull();
    expect(git(fixture.workspaceDir, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe(
      'feat/agent',
    );
    // The worktree stays detached at the same commit after releasing the
    // branch to the local checkout.
    //
    // 日本語
    // ブランチをローカルのチェックアウトへ渡した後、worktree は同じコミットで detached のままになる。
    expect(git(fixture.worktreeDir, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe(
      'HEAD',
    );
    const sidecar = await fixture.readSidecar();
    expect(sidecar.state).toBe('missing');
  });

  // 【補足】名前付きブランチのハンドオフが終盤（cd）で失敗した場合、worktree をそのブランチへ
  // 再アタッチし、サイドカーとの整合を保つこと。その後の再試行は成功する。
  it('re-attaches the recorded branch when a named-branch handoff fails late', async () => {
    const fixture = makeFixture();
    fixture.writeTranscript();
    await fixture.createBranchedWorktree('feat/agent');
    fixture.setCdReject(true);

    const res = await request(fixture.app)
      .post(`/session/${fixture.sessionId}/worktree-handoff`)
      .send({ to: 'local' });

    expect(res.status).toBe(500);
    // Without the re-attach the worktree stays detached while the sidecar
    // still records feat/agent, and every retry 409s branch_mismatch.
    //
    // 日本語
    // 再アタッチしないと、サイドカーは feat/agent を記録しているのに worktree は detached の
    // ままになり、以後の再試行がすべて branch_mismatch の 409 になってしまう。
    expect(git(fixture.worktreeDir, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe(
      'feat/agent',
    );
    expect(git(fixture.workspaceDir, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe(
      'main',
    );
    const sidecar = await fixture.readSidecar();
    expect(sidecar.state).toBe('valid');
    if (sidecar.state === 'valid') {
      expect(sidecar.session.worktreeBranch).toBe('feat/agent');
    }

    fixture.setCdReject(false);
    const retry = await request(fixture.app)
      .post(`/session/${fixture.sessionId}/worktree-handoff`)
      .send({ to: 'local' });
    expect(retry.status).toBe(200);
  });

  // 【補足】to: 'worktree' で cd が拒否された場合、作りかけの worktree とサイドカーを
  // 削除して元に戻し、再試行で成功できること。
  it('rolls back a failed to=worktree relocation', async () => {
    const fixture = makeFixture();
    fixture.writeTranscript();
    fixture.setCdReject(true);

    const res = await request(fixture.app)
      .post(`/session/${fixture.sessionId}/worktree-handoff`)
      .send({ to: 'worktree' });

    expect(res.status).toBe(500);
    const wtRoot = path.join(fixture.workspaceDir, '.qwen', 'worktrees');
    expect(existsSync(wtRoot) ? readdirSync(wtRoot) : []).toHaveLength(0);
    const sidecar = await fixture.readSidecar();
    expect(sidecar.state).toBe('missing');

    fixture.setCdReject(false);
    const retry = await request(fixture.app)
      .post(`/session/${fixture.sessionId}/worktree-handoff`)
      .send({ to: 'worktree' });
    expect(retry.status).toBe(200);
  });

  // 【補足】サイドカーが壊れている（不正な JSON '{'）場合、上書きして古い worktree を
  // 孤立させるのではなく 409 `worktree_reset_invalid_state` で拒否し、worktree も作らないこと。
  it('refuses to=worktree over a corrupt sidecar instead of orphaning it', async () => {
    const fixture = makeFixture();
    fixture.writeTranscript();
    const sidecarPath = fixture.sessionService.getWorktreeSessionPath(
      fixture.sessionId,
    );
    mkdirSync(path.dirname(sidecarPath), { recursive: true });
    writeFileSync(sidecarPath, '{', 'utf8');

    const res = await request(fixture.app)
      .post(`/session/${fixture.sessionId}/worktree-handoff`)
      .send({ to: 'worktree' });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('worktree_reset_invalid_state');
    const wtRoot = path.join(fixture.workspaceDir, '.qwen', 'worktrees');
    expect(existsSync(wtRoot) ? readdirSync(wtRoot) : []).toHaveLength(0);
  });

  // 【補足】同じセッションへの to: 'worktree' の同時リクエストが所有権ロックで直列化されること。
  // createUserWorktree をスパイで包み、1 つ目の呼び出しだけ createGate で止める。2 つ目は
  // ロック待ちになり、1 つ目の完了後に「既に worktree がある」409 `worktree_handoff_unsupported`
  // となる。worktree ディレクトリはちょうど 1 つだけ作られる。
  // vi.waitFor() は条件を満たすまで繰り返し評価して待つ vitest のユーティリティ。
  it('serializes concurrent to=worktree requests under the ownership lock', async () => {
    const fixture = makeFixture();
    fixture.writeTranscript();
    // Hold the FIRST request inside createUserWorktree — before the sidecar
    // write — so the second request must contend for the ownership lock.
    // (Gating at changeSessionCwd would let the second fail on the
    // sidecar-existence guard without ever touching the lock, and the test
    // would pass with the lock removed.)
    //
    // 日本語
    // 1 つ目のリクエストを createUserWorktree の中 — サイドカー書き込みの前 — で止め、2 つ目の
    // リクエストが所有権ロックを奪い合わざるを得ないようにする。
    // （changeSessionCwd でゲートすると、2 つ目はロックに触れずにサイドカーの存在チェックで失敗し、
    // ロックを取り除いてもテストが通ってしまう。）
    let releaseCreate!: () => void;
    const createGate = new Promise<void>((resolve) => {
      releaseCreate = resolve;
    });
    const originalCreate = GitWorktreeService.prototype.createUserWorktree;
    let held = false;
    const createSpy = vi
      .spyOn(GitWorktreeService.prototype, 'createUserWorktree')
      .mockImplementation(async function (
        this: GitWorktreeService,
        ...args: Parameters<typeof originalCreate>
      ) {
        if (!held) {
          held = true;
          await createGate;
        }
        return originalCreate.apply(this, args);
      });

    const first = request(fixture.app)
      .post(`/session/${fixture.sessionId}/worktree-handoff`)
      .send({ to: 'worktree' })
      .then((r) => r);
    await vi.waitFor(() => expect(held).toBe(true));
    const second = request(fixture.app)
      .post(`/session/${fixture.sessionId}/worktree-handoff`)
      .send({ to: 'worktree' })
      .then((r) => r);
    // Give the second request time to reach the lock (with the lock
    // removed it would proceed and create a second worktree here).
    //
    // 日本語
    // 2 つ目のリクエストがロックに到達する時間を与える（ロックが無ければ、ここで先へ進んで
    // 2 つ目の worktree を作ってしまう）。
    await new Promise((resolve) => setTimeout(resolve, 100));
    releaseCreate();

    const [firstRes, secondRes] = await Promise.all([first, second]);
    createSpy.mockRestore();
    expect(firstRes.status).toBe(200);
    expect(secondRes.status).toBe(409);
    expect(secondRes.body.code).toBe('worktree_handoff_unsupported');
    const wtRoot = path.join(fixture.workspaceDir, '.qwen', 'worktrees');
    expect(readdirSync(wtRoot)).toHaveLength(1);
  });

  // 【補足】to: 'worktree' では、受付柵を立てる（arm）ことが、プロンプト実行中かの最終確認
  // （summary の読み取り）より「先」に行われる順序であることを gateOrder の記録で確認する。
  it('arms the barrier before reading the busy gate on to=worktree', async () => {
    const fixture = makeFixture();
    fixture.writeTranscript();

    const res = await request(fixture.app)
      .post(`/session/${fixture.sessionId}/worktree-handoff`)
      .send({ to: 'worktree' });

    expect(res.status).toBe(200);
    // A prompt admitted between the gate read and the arm would slip past
    // both; the arm must come first. Pin the sequence, not just the gate.
    // (An earlier existence-check read may precede the arm; the busy gate
    // is the last summary read before the relocation.)
    //
    // 日本語
    // ゲートの読み取りと柵の設置の間に受け付けられたプロンプトは、両方をすり抜けてしまう。
    // 柵を先に立てなければならない。ゲートの存在だけでなく順序を固定して確認する。
    // （それより前の存在確認の読み取りは柵より先でもよい。処理中ゲートは移動前の最後の
    // サマリー読み取りである。）
    const arm = fixture.gateOrder.indexOf(`arm:${fixture.sessionId}`);
    const gateRead = fixture.gateOrder.lastIndexOf(
      `summary:${fixture.sessionId}`,
    );
    expect(arm).toBeGreaterThanOrEqual(0);
    expect(gateRead).toBeGreaterThan(arm);
  });

  // 【補足】セッションが /cd でワークスペースルートより 1 コミット先の兄弟チェックアウトに
  // いる場合でも、サイドカーのベース（originalHeadCommit / worktreeBase）と originalCwd は
  // どちらもワークスペースルートを指して一貫すること。持ち込み元（carriedFrom）と
  // 持ち込んだエントリ（carriedEntries: パス・ハッシュ・実行属性）も記録され、帰りの
  // to: 'local' が local_head_moved にならず成功すること。
  it('keeps the recorded base and originalCwd describing one checkout (sibling cwd)', async () => {
    const fixture = makeFixture();
    fixture.writeTranscript();
    // A sibling checkout one commit ahead of the workspace root, reachable
    // through /cd. The sidecar records originalCwd = workspace root, so the
    // base must be the ROOT's HEAD — otherwise the return leg compares the
    // root's HEAD against the sibling's and 409s local_head_moved forever.
    //
    // 日本語
    // ワークスペースルートより 1 コミット先にある兄弟チェックアウトで、/cd で到達できる。
    // サイドカーは originalCwd = ワークスペースルートを記録するので、ベースはルートの HEAD で
    // なければならない — さもないと帰りの処理がルートの HEAD を兄弟の HEAD と比較し、
    // 永遠に local_head_moved の 409 になる。
    const sibling = await fixture.service.createUserWorktree(
      'sibling',
      'main',
      { detached: true },
    );
    expect(sibling.success).toBe(true);
    const siblingPath = sibling.worktree!.path;
    writeFileSync(path.join(siblingPath, 'ahead.txt'), 'ahead\n');
    git(siblingPath, 'add', 'ahead.txt');
    git(siblingPath, 'commit', '-qm', 'sibling work', '--no-verify');
    const rootHead = git(fixture.workspaceDir, 'rev-parse', 'HEAD');
    expect(git(siblingPath, 'rev-parse', 'HEAD')).not.toBe(rootHead);
    fixture.setEffectiveCwd(siblingPath);
    writeFileSync(
      path.join(siblingPath, 'session-carry.txt'),
      'sibling-carry\n',
    );

    const res = await request(fixture.app)
      .post(`/session/${fixture.sessionId}/worktree-handoff`)
      .send({ to: 'worktree' });

    expect(res.status).toBe(200);
    expect(git(res.body.worktree.path, 'rev-parse', 'HEAD')).toBe(rootHead);
    const sidecar = await fixture.readSidecar();
    expect(sidecar.state).toBe('valid');
    if (sidecar.state === 'valid') {
      expect(sidecar.session.originalHeadCommit).toBe(rootHead);
      expect(sidecar.session.originalCwd).toBe(fixture.workspaceDir);
      // to=worktree bases the worktree at the workspace HEAD, so the
      // creation base equals the gate base here.
      //
      // 日本語
      // to=worktree はワークスペースの HEAD を基点に worktree を作るので、ここでは
      // 作成時のベースとゲートのベースが等しい。
      expect(sidecar.session.worktreeBase).toBe(rootHead);
      expect(sidecar.session.carriedFrom).toBe(realpathSync(siblingPath));
      expect(sidecar.session.carriedEntries).toEqual([
        {
          path: 'session-carry.txt',
          hash: git(
            siblingPath,
            'hash-object',
            '--no-filters',
            '--',
            'session-carry.txt',
          ),
          executable: expect.any(Boolean),
        },
      ]);
    }

    // The return leg must succeed, not 409 local_head_moved.
    // 帰りの処理は local_head_moved の 409 ではなく成功しなければならない。
    const back = await request(fixture.app)
      .post(`/session/${fixture.sessionId}/worktree-handoff`)
      .send({ to: 'local' });
    expect(back.status).toBe(200);
    expect(back.body.worktree).toBeNull();
    expect(
      readFileSync(
        path.join(fixture.workspaceDir, 'session-carry.txt'),
        'utf8',
      ),
    ).toBe('sibling-carry\n');
  });

  // 【補足】昇格の途中で自動ブランチ作成後の detach（worktree をブランチから外す）が失敗した
  // 場合、worktree がまだそのブランチ上にあるので、サイドカーは '' に戻さず自動ブランチ名
  // （worktree-task）を記録したままにすること。これで再試行が branch_mismatch にならず成功する。
  it('keeps the sidecar naming the auto branch when detach fails mid-promotion', async () => {
    const fixture = makeFixture();
    fixture.writeTranscript();
    await fixture.createDetachedWorktree();
    // A commit makes the promotion create the auto branch; then detach
    // fails (a concurrent index.lock is enough). The rollback cannot
    // delete a branch the worktree still sits on — it must keep the
    // sidecar naming it, not rewrite '' and wedge every retry.
    //
    // 日本語
    // コミットがあるので昇格は自動ブランチを作る。その後 detach が失敗する（同時に存在する
    // index.lock だけで十分）。ロールバックは worktree がまだ乗っているブランチを削除できない —
    // サイドカーはそのブランチ名を保持しなければならず、'' に書き換えて以後の再試行をすべて
    // 詰まらせてはならない。
    writeFileSync(path.join(fixture.worktreeDir, 'work.txt'), 'work\n');
    git(fixture.worktreeDir, 'add', 'work.txt');
    git(fixture.worktreeDir, 'commit', '-qm', 'agent work', '--no-verify');
    const detachSpy = vi
      .spyOn(GitWorktreeService.prototype, 'detachCheckout')
      .mockRejectedValueOnce(new Error('index.lock held'));

    const res = await request(fixture.app)
      .post(`/session/${fixture.sessionId}/worktree-handoff`)
      .send({ to: 'local' });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('handoff_checkout_failed');
    detachSpy.mockRestore();
    const sidecar = await fixture.readSidecar();
    expect(sidecar.state).toBe('valid');
    if (sidecar.state === 'valid') {
      expect(sidecar.session.worktreeBranch).toBe('worktree-task');
    }
    expect(git(fixture.worktreeDir, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe(
      'worktree-task',
    );

    // The retry matches the checkout instead of 409ing branch_mismatch.
    // 再試行は branch_mismatch の 409 にならず、チェックアウトと一致する。
    const retry = await request(fixture.app)
      .post(`/session/${fixture.sessionId}/worktree-handoff`)
      .send({ to: 'local' });
    expect(retry.status).toBe(200);
  });

  // 【補足】worktree 側にコミットが無く、ローカルだけがベースの子孫としてコミットを進めた
  // 場合は、スナップショットのみで調停可能なので成功（200）すること。
  it('hands back to local after the local checkout committed ahead', async () => {
    const fixture = makeFixture();
    fixture.writeTranscript();
    await fixture.createDetachedWorktree();
    // The user commits locally while the agent works in the worktree —
    // the normal reason to use one. A descendant base is reconcilable.
    //
    // 日本語
    // エージェントが worktree で作業している間にユーザーがローカルでコミットする — worktree を
    // 使う普通の理由。子孫になっているベースは調停可能。
    writeFileSync(path.join(fixture.workspaceDir, 'local.txt'), 'local\n');
    git(fixture.workspaceDir, 'add', 'local.txt');
    git(fixture.workspaceDir, 'commit', '-qm', 'local work', '--no-verify');

    const res = await request(fixture.app)
      .post(`/session/${fixture.sessionId}/worktree-handoff`)
      .send({ to: 'local' });

    expect(res.status).toBe(200);
    expect(res.body.worktree).toBeNull();
  });

  // 【補足】ローカルが記録済みベースと無関係な履歴（orphan ブランチ）に移っている場合は、
  // 子孫ではないので 409 `local_head_moved` で拒否すること。
  it('refuses handoff when the local checkout diverged from the base', async () => {
    const fixture = makeFixture();
    fixture.writeTranscript();
    await fixture.createDetachedWorktree();
    // An unrelated root commit: not a descendant of the recorded base.
    // 無関係なルートコミット: 記録されたベースの子孫ではない。
    git(fixture.workspaceDir, 'checkout', '-q', '--orphan', 'unrelated');
    git(
      fixture.workspaceDir,
      'commit',
      '--allow-empty',
      '-qm',
      'unrelated',
      '--no-verify',
    );

    const res = await request(fixture.app)
      .post(`/session/${fixture.sessionId}/worktree-handoff`)
      .send({ to: 'local' });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('local_head_moved');
  });

  // 【補足】cd の await が reject 扱いでも、実際にはセッションが worktree に着地している
  // （観測した effectiveCwd が worktree）場合は、worktree とサイドカーを残して成功扱いにすること。
  it('keeps the checkout when a caller-facing timeout still landed the cd', async () => {
    const fixture = makeFixture();
    fixture.writeTranscript();
    fixture.setCdLandThenReject(true);

    const res = await request(fixture.app)
      .post(`/session/${fixture.sessionId}/worktree-handoff`)
      .send({ to: 'worktree' });

    // The queued cd landed the session in the worktree even though the
    // route's await rejected: the checkout and sidecar must survive.
    //
    // 日本語
    // ルートの await は reject されたが、キューの cd はセッションを worktree に着地させた:
    // チェックアウトとサイドカーは残らなければならない。
    expect(res.status).toBe(200);
    expect(existsSync(res.body.worktree.path)).toBe(true);
    const sidecar = await fixture.readSidecar();
    expect(sidecar.state).toBe('valid');
  });

  // 【補足】シンボリックリンク経由のワークスペースで、ブリッジが realpath 済みの cwd を報告する
  // 場合も、正規化して比較することで「着地済み」と判断し、チェックアウトを残すこと。
  it('keeps the checkout under a symlinked workspace when the bridge reports the canonical cwd (R6)', async () => {
    // The service returns the raw join (symlink/.qwen/worktrees/<slug>)
    // while the bridge reports the realpath'd cwd. Comparing the observed
    // cwd against the RAW worktree path would roll back the checkout the
    // session now lives in.
    //
    // 日本語
    // サービスは素の結合パス（symlink/.qwen/worktrees/<slug>）を返す一方、ブリッジは realpath
    // 済みの cwd を報告する。観測した cwd を「素の」worktree パスと比較すると、セッションが
    // 今まさにいるチェックアウトをロールバックしてしまう。
    const fixture = makeFixture({ symlinkWorkspace: true });
    fixture.writeTranscript();
    fixture.setCdLandThenReject(true);

    const res = await request(fixture.app)
      .post(`/session/${fixture.sessionId}/worktree-handoff`)
      .send({ to: 'worktree' });

    expect(res.status).toBe(200);
    expect(existsSync(res.body.worktree.path)).toBe(true);
    const sidecar = await fixture.readSidecar();
    expect(sidecar.state).toBe('valid');
  });

  // 【補足】タイムアウトで reject された時点ではまだ cd が着地しておらず（catch が古い cwd を
  // 読む）、その後に着地するケース。結果が確定しないタイムアウトではロールバックせず、
  // worktree とサイドカーを残すこと（エラー応答でも、セッションの行き先が消えないこと）。
  it('keeps the checkout when a caller-facing timeout lands the cd AFTER the catch reads the cwd (R7)', async () => {
    // withTimeout only ends the caller's wait; the queued cd keeps running
    // and updates effectiveCwd later. The catch reads a STALE cwd (still the
    // local checkout), so an observed-state rollback would delete the
    // worktree the session is about to inhabit. An undetermined timeout must
    // keep the checkout + sidecar, not roll back.
    //
    // 日本語
    // withTimeout は呼び出し側の待機を終わらせるだけで、キューの cd は動き続け、後で
    // effectiveCwd を更新する。catch は「古い」cwd（まだローカルのチェックアウト）を読むので、
    // 観測状態に基づくロールバックは、セッションがこれから住む worktree を削除してしまう。
    // 結果が確定しないタイムアウトでは、ロールバックせずにチェックアウトとサイドカーを残さなければならない。
    const fixture = makeFixture();
    fixture.writeTranscript();
    fixture.setCdTimeoutThenLand(true);

    const res = await request(fixture.app)
      .post(`/session/${fixture.sessionId}/worktree-handoff`)
      .send({ to: 'worktree' });

    // The timeout surfaces as an error, but the checkout and sidecar
    // survive for the late-landing cd (no rollback on an undetermined cd).
    //
    // 日本語
    // タイムアウトはエラーとして表に出るが、遅れて着地する cd のためにチェックアウトと
    // サイドカーは残る（結果未確定の cd ではロールバックしない）。
    expect(res.status).toBeGreaterThanOrEqual(400);
    const sidecar = await fixture.readSidecar();
    expect(sidecar.state).toBe('valid');
    if (sidecar.state === 'valid') {
      expect(existsSync(sidecar.session.worktreePath)).toBe(true);
    }
    // Let the queued cd land; the session's home must still exist.
    // キューの cd を着地させる。セッションの居場所はまだ存在していなければならない。
    await new Promise((resolve) => setTimeout(resolve, 5));
    if (sidecar.state === 'valid') {
      expect(existsSync(sidecar.session.worktreePath)).toBe(true);
    }
  });

  // 【補足】branch ルートが作る形（名前付きブランチの worktree が別コミットにあり、ベースは
  // リポジトリトップの HEAD）のサイドカーでも、ローカルが動いていなければゲートを通過して
  // 成功すること（修正前は worktree のコミットとルートの HEAD を比較して誤って拒否していた）。
  it('hands back a branch-route sidecar whose base names the repo top', async () => {
    const fixture = makeFixture();
    fixture.writeTranscript();
    // The branch route creates a NAMED worktree at the source checkout's
    // commit but records originalCwd = repo top with the repo top's HEAD
    // as the base. The worktree sits at a different commit than the root.
    //
    // 日本語
    // branch ルートは、元のチェックアウトのコミットに「名前付き」worktree を作るが、
    // originalCwd = リポジトリトップ、ベース = リポジトリトップの HEAD として記録する。
    // worktree はルートとは異なるコミットにある。
    const result = await fixture.service.createUserWorktree(
      fixture.slug,
      'main',
    );
    expect(result.success).toBe(true);
    git(fixture.worktreeDir, 'checkout', '-q', 'worktree-task');
    writeFileSync(path.join(fixture.worktreeDir, 'agent.txt'), 'work\n');
    git(fixture.worktreeDir, 'add', 'agent.txt');
    git(fixture.worktreeDir, 'commit', '-qm', 'agent work', '--no-verify');
    await createWorktreeSessionMarkerExclusive(
      fixture.worktreeDir,
      fixture.sessionId,
    );
    const rootHead = git(fixture.workspaceDir, 'rev-parse', 'HEAD');
    await writeWorktreeSession(
      fixture.sessionService.getWorktreeSessionPath(fixture.sessionId),
      {
        slug: fixture.slug,
        worktreePath: fixture.worktreeDir,
        worktreeBranch: 'worktree-task',
        originalCwd: fixture.workspaceDir,
        workspaceCwd: fixture.workspaceDir,
        originalBranch: 'main',
        originalHeadCommit: rootHead,
      },
    );

    const res = await request(fixture.app)
      .post(`/session/${fixture.sessionId}/worktree-handoff`)
      .send({ to: 'local' });

    // The local never moved; the base describes the repo top, so the gate
    // must pass (pre-fix it compared the root HEAD to the worktree commit).
    //
    // 日本語
    // ローカルは一度も動いていない。ベースはリポジトリトップを表すので、ゲートは通過しなければ
    // ならない（修正前はルートの HEAD を worktree のコミットと比較していた）。
    expect(res.status).toBe(200);
    expect(res.body.worktree).toBeNull();
  });

  // 【補足】600 個の未追跡ファイル（合計 32KiB 超）という大きな変更でも、ジャーナルのサイズ
  // 上限に縛られず worktree へすべて持ち込まれること（黙って捨てられないこと）。
  it('carries a large dirty overlay into the worktree (no journal bound)', async () => {
    const fixture = makeFixture();
    fixture.writeTranscript();
    const filler = 'x'.repeat(60);
    for (let i = 0; i < 600; i++) {
      writeFileSync(
        path.join(
          fixture.workspaceDir,
          `bulk-${String(i).padStart(4, '0')}-${filler}.txt`,
        ),
        'bulk\n',
      );
    }

    const res = await request(fixture.app)
      .post(`/session/${fixture.sessionId}/worktree-handoff`)
      .send({ to: 'worktree' });

    expect(res.status).toBe(200);
    // The handoff writes no journal: the >32KiB overlay must be carried,
    // not silently dropped.
    //
    // 日本語
    // ハンドオフはジャーナルを書かない: 32KiB を超える変更も黙って捨てずに持ち込まなければならない。
    expect(
      existsSync(path.join(res.body.worktree.path, `bulk-0000-${filler}.txt`)),
    ).toBe(true);
  });

  // 【補足】to: 'worktree' で持ち込んだ変更（ステージ済み README.md と未追跡 note.txt）が、
  // サイドカーの carriedFrom / carriedEntries（パス・hash（null または文字列）・executable）
  // として永続化されること。
  it('persists carriedEntries in the sidecar after a carry handoff (R2-2)', async () => {
    const fixture = makeFixture();
    fixture.writeTranscript();
    writeFileSync(
      path.join(fixture.workspaceDir, 'README.md'),
      'dirty-tracked\n',
    );
    git(fixture.workspaceDir, 'add', 'README.md');
    writeFileSync(path.join(fixture.workspaceDir, 'note.txt'), 'untracked\n');

    const res = await request(fixture.app)
      .post(`/session/${fixture.sessionId}/worktree-handoff`)
      .send({ to: 'worktree' });

    expect(res.status).toBe(200);
    // The R9-6 exemption depends on this persistence: removing the writer
    // would leave the sidecar without the overlay and strand the checkout.
    //
    // 日本語
    // R9-6 の免除はこの永続化に依存している: 書き込み処理を取り除くと、サイドカーに持ち込み
    // 内容が残らず、チェックアウトが取り残されてしまう。
    const sidecar = await fixture.readSidecar();
    expect(sidecar.state).toBe('valid');
    if (sidecar.state === 'valid') {
      expect(sidecar.session.carriedFrom).toBe(fixture.workspaceDir);
      const entries = sidecar.session.carriedEntries ?? [];
      const paths = entries.map((e) => e.path);
      expect(paths).toContain('README.md');
      expect(paths).toContain('note.txt');
      for (const e of entries) {
        expect(typeof e.executable).toBe('boolean');
        expect(e.hash === null || typeof e.hash === 'string').toBe(true);
      }
    }
  });

  // 【補足】worktree の未コミット変更とローカルの子孫コミットが同じ行を変更していて
  // 3-way 適用が競合する場合、競合マーカー入りの状態へ移動せず 409 `handoff_snapshot_conflict`
  // で拒否し、ローカルをコミット済みのクリーンな状態（main）に戻すこと。
  it('refuses a conflicting snapshot with handoff_snapshot_conflict and restores the local checkout', async () => {
    const fixture = makeFixture();
    fixture.writeTranscript();
    await fixture.createDetachedWorktree();
    // The worktree's dirty change and the local descendant commit touch
    // the same lines: the 3-way snapshot apply conflicts. The handoff
    // must refuse (not relocate into conflict markers) and leave the
    // local checkout at its committed state.
    //
    // 日本語
    // worktree の未コミット変更とローカルの子孫コミットが同じ行に触れる: 3-way のスナップショット
    // 適用は競合する。ハンドオフは（競合マーカーの中へ移動せずに）拒否し、ローカルの
    // チェックアウトをコミット済みの状態のままにしなければならない。
    writeFileSync(
      path.join(fixture.worktreeDir, 'README.md'),
      'worktree-dirty\n',
    );
    writeFileSync(
      path.join(fixture.workspaceDir, 'README.md'),
      'local-committed\n',
    );
    git(fixture.workspaceDir, 'add', 'README.md');
    git(fixture.workspaceDir, 'commit', '-qm', 'local work', '--no-verify');

    const res = await request(fixture.app)
      .post(`/session/${fixture.sessionId}/worktree-handoff`)
      .send({ to: 'local' });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('handoff_snapshot_conflict');
    expect(
      readFileSync(path.join(fixture.workspaceDir, 'README.md'), 'utf8'),
    ).toBe('local-committed\n');
    expect(git(fixture.workspaceDir, 'status', '--porcelain')).toBe('');
    expect(git(fixture.workspaceDir, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe(
      'main',
    );
    const sidecar = await fixture.readSidecar();
    expect(sidecar.state).toBe('valid');
  });

  // 【補足】ロールバック時に「持ち込みが作ったファイル」だけを消し、ローカルに元からあった
  // ファイル（ignored な secret.env）は上書きも削除もしないこと。fresh.txt（持ち込みで新規作成）
  // は消され、secret.env は元の内容 'REAL-LOCAL' のまま残る。
  it('rollback preserves a pre-existing destination file the carry did not create (R6-1)', async () => {
    const fixture = makeFixture();
    fixture.writeTranscript();
    await fixture.createDetachedWorktree();
    // The local checkout commits an ignore rule AFTER the worktree was
    // created (a descendant commit), then holds secret.env untracked and
    // ignored — invisible to the clean gate. The worktree's base tree has
    // no .gitignore, so the file is untracked-and-LISTED there. The carry
    // must skip the pre-existing destination: the rollback removes the
    // paths the carry reports, and its force-checkout restore cannot bring
    // back an ignored file (it is not in any tree). fresh.txt does not
    // exist locally and must still be rolled back after creation.
    //
    // 日本語
    // ローカルのチェックアウトは worktree 作成「後」に ignore ルールをコミットし（子孫コミット）、
    // その後 secret.env を未追跡かつ ignored として持つ — クリーンゲートからは見えない。
    // worktree のベースツリーには .gitignore が無いので、そちらではこのファイルは未追跡かつ
    // 「一覧に出る」。持ち込みは既存の行き先ファイルをスキップしなければならない: ロールバックは
    // 持ち込みが報告したパスを削除し、その強制 checkout による復元は ignored ファイルを戻せない
    // （どのツリーにも含まれないため）。fresh.txt はローカルに存在しないので、作成後に
    // ロールバックで消されなければならない。
    writeFileSync(
      path.join(fixture.workspaceDir, '.gitignore'),
      'secret.env\n',
    );
    git(fixture.workspaceDir, 'add', '.gitignore');
    git(fixture.workspaceDir, 'commit', '-qm', 'ignore rule', '--no-verify');
    writeFileSync(
      path.join(fixture.workspaceDir, 'secret.env'),
      'REAL-LOCAL\n',
    );
    writeFileSync(
      path.join(fixture.worktreeDir, 'secret.env'),
      'FROM-WORKTREE\n',
    );
    writeFileSync(path.join(fixture.worktreeDir, 'fresh.txt'), 'new\n');
    fixture.setCdReject(true);

    const res = await request(fixture.app)
      .post(`/session/${fixture.sessionId}/worktree-handoff`)
      .send({ to: 'local' });

    expect(res.status).toBe(500);
    // The pre-existing file survives with its original content; an
    // overwrite-then-rmSync carry would have deleted it silently.
    //
    // 日本語
    // 既存ファイルは元の内容のまま残る。上書きしてから rmSync する持ち込み方式なら、
    // 黙って削除されていたはず。
    expect(existsSync(path.join(fixture.workspaceDir, 'secret.env'))).toBe(
      true,
    );
    expect(
      readFileSync(path.join(fixture.workspaceDir, 'secret.env'), 'utf8'),
    ).toBe('REAL-LOCAL\n');
    // The file the carry DID create is rolled back.
    // 持ち込みが「実際に作った」ファイルはロールバックされる。
    expect(existsSync(path.join(fixture.workspaceDir, 'fresh.txt'))).toBe(
      false,
    );
    expect(git(fixture.workspaceDir, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe(
      'main',
    );
  });

  // 【補足】worktree が兄弟チェックアウトの HEAD（ルートより先）を基点に作られていても、
  // worktree 自身のコミットが無ければブランチ昇格の判定は worktreeBase と比べて「作業なし」と
  // なり、ローカルのブランチ（main）とファイルはそのまま（ahead.txt は持ち込まれない）であること。
  it('keeps the local branch when a divergent-base worktree has no commits (R5-4)', async () => {
    const fixture = makeFixture();
    fixture.writeTranscript();
    // The branch-route shape: the worktree was created at a sibling
    // checkout's HEAD (one commit ahead of the repo top) and recorded
    // originalHeadCommit = repo top HEAD, worktreeBase = sibling HEAD.
    // With no commits of its own it must NOT promote a branch: the
    // promotion test reads worktreeBase, not originalHeadCommit.
    //
    // 日本語
    // branch ルートの形: worktree は兄弟チェックアウトの HEAD（リポジトリトップより 1 コミット先）で
    // 作られ、originalHeadCommit = リポジトリトップの HEAD、worktreeBase = 兄弟の HEAD を記録する。
    // 自分自身のコミットが無い以上、ブランチを昇格してはならない: 昇格の判定は originalHeadCommit
    // ではなく worktreeBase を読む。
    const sibling = await fixture.service.createUserWorktree(
      'sibling',
      'main',
      { detached: true },
    );
    expect(sibling.success).toBe(true);
    const siblingPath = sibling.worktree!.path;
    writeFileSync(path.join(siblingPath, 'ahead.txt'), 'ahead\n');
    git(siblingPath, 'add', 'ahead.txt');
    git(siblingPath, 'commit', '-qm', 'sibling work', '--no-verify');
    const siblingHead = git(siblingPath, 'rev-parse', 'HEAD');
    const rootHead = git(fixture.workspaceDir, 'rev-parse', 'HEAD');
    expect(siblingHead).not.toBe(rootHead);
    const created = await fixture.service.createUserWorktree(
      fixture.slug,
      siblingHead,
      { detached: true },
    );
    expect(created.success).toBe(true);
    await createWorktreeSessionMarkerExclusive(
      fixture.worktreeDir,
      fixture.sessionId,
    );
    await writeWorktreeSession(
      fixture.sessionService.getWorktreeSessionPath(fixture.sessionId),
      {
        slug: fixture.slug,
        worktreePath: fixture.worktreeDir,
        worktreeBranch: '',
        originalCwd: fixture.workspaceDir,
        workspaceCwd: fixture.workspaceDir,
        originalBranch: 'main',
        originalHeadCommit: rootHead,
        worktreeBase: siblingHead,
      },
    );

    const res = await request(fixture.app)
      .post(`/session/${fixture.sessionId}/worktree-handoff`)
      .send({ to: 'local' });

    expect(res.status).toBe(200);
    expect(res.body.worktree).toBeNull();
    // No promotion, no branch switch: the local checkout keeps its files.
    // 昇格なし、ブランチ切り替えなし: ローカルのチェックアウトは自分のファイルを保つ。
    expect(git(fixture.workspaceDir, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe(
      'main',
    );
    expect(git(fixture.workspaceDir, 'branch', '--list', 'worktree-*')).toBe(
      '',
    );
    expect(existsSync(path.join(fixture.workspaceDir, 'ahead.txt'))).toBe(
      false,
    );
  });

  // 【補足】to: 'local' で、タイムアウトの reject より前に cd がローカルへ着地していた場合は、
  // 持ち込んだ作業をロールバックせずに移譲を完了（200・サイドカー削除）すること。
  it('to=local finishes the transfer when a timeout lands the cd in local (R7-7)', async () => {
    const fixture = makeFixture();
    fixture.writeTranscript();
    await fixture.createDetachedWorktree();
    writeFileSync(path.join(fixture.worktreeDir, 'work.txt'), 'work\n');
    git(fixture.worktreeDir, 'add', 'work.txt');
    git(fixture.worktreeDir, 'commit', '-qm', 'agent work', '--no-verify');
    fixture.setEffectiveCwd(fixture.worktreeDir);
    // The queued cd lands (effectiveCwd = local) before the timeout rejects.
    // タイムアウトが reject する前に、キューの cd が着地する（effectiveCwd = ローカル）。
    fixture.setCdTimeoutAfterLand(true);

    const res = await request(fixture.app)
      .post(`/session/${fixture.sessionId}/worktree-handoff`)
      .send({ to: 'local' });

    // The transfer completes instead of rolling back the carried work.
    // 持ち込んだ作業をロールバックするのではなく、移譲を完了する。
    expect(res.status).toBe(200);
    expect(res.body.worktree).toBeNull();
    expect(git(fixture.workspaceDir, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe(
      'worktree-task',
    );
    expect(existsSync(path.join(fixture.workspaceDir, 'work.txt'))).toBe(true);
    const sidecar = await fixture.readSidecar();
    expect(sidecar.state).toBe('missing');
  });

  // 【補足】to: 'local' で cd の結果が確定しない（catch 後に着地する）タイムアウトの場合は、
  // エラー応答を返しつつも破壊的なロールバックはせず、昇格したブランチ・持ち込んだ作業・
  // サイドカーを残すこと。
  it('to=local keeps the checkout and sidecar when a timeout leaves the cd undetermined (R7-7)', async () => {
    const fixture = makeFixture();
    fixture.writeTranscript();
    await fixture.createDetachedWorktree();
    writeFileSync(path.join(fixture.worktreeDir, 'work.txt'), 'work\n');
    git(fixture.worktreeDir, 'add', 'work.txt');
    git(fixture.worktreeDir, 'commit', '-qm', 'agent work', '--no-verify');
    // Session still in the worktree; the cd lands only AFTER the catch reads.
    // セッションはまだ worktree にいる。cd は catch が読んだ「後」にようやく着地する。
    fixture.setEffectiveCwd(fixture.worktreeDir);
    fixture.setCdTimeoutThenLand(true);

    const res = await request(fixture.app)
      .post(`/session/${fixture.sessionId}/worktree-handoff`)
      .send({ to: 'local' });

    expect(res.status).toBeGreaterThanOrEqual(400);
    // No destructive rollback: the promoted branch and carried work survive,
    // and the sidecar still names the worktree.
    //
    // 日本語
    // 破壊的なロールバックはしない: 昇格したブランチと持ち込んだ作業は残り、
    // サイドカーは引き続き worktree を指す。
    expect(git(fixture.workspaceDir, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe(
      'worktree-task',
    );
    expect(existsSync(path.join(fixture.workspaceDir, 'work.txt'))).toBe(true);
    const sidecar = await fixture.readSidecar();
    expect(sidecar.state).toBe('valid');
  });

  // 【補足】ブランチ checkout が必要な名前付きブランチの worktree で、旧形式サイドカーの
  // originalHeadCommit が空（ローカル HEAD のゲートを素通りしてしまう）の場合は、
  // HEAD を検証できないまま動かさず 409 `worktree_handoff_base_unavailable` で拒否すること。
  it('refuses a branch handoff when the recorded base is empty (legacy sidecar) (R7-9)', async () => {
    const fixture = makeFixture();
    fixture.writeTranscript();
    // A named-branch worktree (a branch would be checked out) whose legacy
    // sidecar carries an empty originalHeadCommit, skipping the local-HEAD
    // gate. The branch checkout must fail closed, not move the local checkout
    // without verifying its HEAD.
    //
    // 日本語
    // 名前付きブランチの worktree（ブランチが checkout されることになる）で、その旧形式の
    // サイドカーは空の originalHeadCommit を持つため、ローカル HEAD のゲートが飛ばされる。
    // ブランチの checkout は、HEAD を検証せずにローカルのチェックアウトを動かすのではなく、
    // 安全側に失敗しなければならない。
    const result = await fixture.service.createUserWorktree(
      fixture.slug,
      'main',
    );
    expect(result.success).toBe(true);
    await createWorktreeSessionMarkerExclusive(
      fixture.worktreeDir,
      fixture.sessionId,
    );
    await writeWorktreeSession(
      fixture.sessionService.getWorktreeSessionPath(fixture.sessionId),
      {
        slug: fixture.slug,
        worktreePath: fixture.worktreeDir,
        worktreeBranch: 'worktree-task',
        originalCwd: fixture.workspaceDir,
        workspaceCwd: fixture.workspaceDir,
        originalBranch: 'main',
        originalHeadCommit: '',
      },
    );
    // The user commits locally ahead of the (unrecorded) base.
    // ユーザーが（記録されていない）ベースより先へローカルでコミットする。
    writeFileSync(path.join(fixture.workspaceDir, 'local.txt'), 'local\n');
    git(fixture.workspaceDir, 'add', 'local.txt');
    git(fixture.workspaceDir, 'commit', '-qm', 'local work', '--no-verify');

    const res = await request(fixture.app)
      .post(`/session/${fixture.sessionId}/worktree-handoff`)
      .send({ to: 'local' });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('worktree_handoff_base_unavailable');
    expect(git(fixture.workspaceDir, 'rev-parse', '--abbrev-ref', 'HEAD')).toBe(
      'main',
    );
    expect(existsSync(path.join(fixture.workspaceDir, 'local.txt'))).toBe(true);
  });

  // 【補足】スナップショット適用の失敗が内容の競合ではなく環境要因（index に書けない等、
  // conflict: false）の場合は、`handoff_snapshot_conflict` ではなく `handoff_carry_failed`
  // として区別して返すこと（クライアントが「競合を解決せよ」と誤案内しないため）。
  it('types an environment carry failure as handoff_carry_failed, not a conflict (R9)', async () => {
    const fixture = makeFixture();
    fixture.writeTranscript();
    await fixture.createDetachedWorktree();
    writeFileSync(path.join(fixture.worktreeDir, 'README.md'), 'dirty\n');
    // An environment failure (unwritable index) is not content to resolve;
    // it must not be presented as handoff_snapshot_conflict.
    //
    // 日本語
    // 環境の障害（書き込めない index）は解決すべき内容ではない。
    // handoff_snapshot_conflict として提示してはならない。
    const spy = vi
      .spyOn(GitWorktreeService.prototype, 'applyStashSnapshot')
      .mockRejectedValueOnce(
        new WorktreeDirtyCarryConflictError('could not write index', {
          conflict: false,
        }),
      );

    const res = await request(fixture.app)
      .post(`/session/${fixture.sessionId}/worktree-handoff`)
      .send({ to: 'local' });

    expect(res.status).toBe(409);
    expect(res.body.code).toBe('handoff_carry_failed');
    spy.mockRestore();
  });
});
