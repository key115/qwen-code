/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: 設定 `worktree.root`（worktree の作成先ディレクトリ。既定以外のカスタム値）を
// 指定したときに、デーモン（qwen serve）側の worktree ライフサイクル全体が正しく動くかを、本物の git リポジトリを
// 使って確かめる結合テスト（.integ.test.ts）。対象となる処理:
// - 保持数上限による退避（retention sweep: worktree-retention.ts の sweepWorktreeRetentionOnce）
// - スナップショットからの復元（session-worktree-restore.ts の restoreWorktreeFromSessionSnapshot）
// - 孤児（orphan）クリーンアップ（worktree-orphan-cleanup.ts）
// - ブランチ worktree 準備ジャーナルの回復（branch-worktree-preparation.ts）
// - ルートの git cwd 解決時の包含チェック（workspace-route-runtime.ts の resolveSessionManagedGitCwd）
// 共通の方針は「worktree.root が不正（`../escape` のようにリポジトリ外を指す／シンボリックリンクで外へ逃げる）
// なら何も削除・作成せずに失敗する（fail closed）」こと。テスト名の R1-8 / R2 deferred #10 などは
// レビュー指摘番号への参照と思われる【推測】。
// リポジトリやセッションの準備は test-utils/worktree-session-retention-fixtures.ts のヘルパーを使う。
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Request } from 'express';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  GitWorktreeService,
  writeWorktreeSessionMarker,
} from '@qwen-code/qwen-code-core/services/gitWorktreeService.js';
import { writeWorktreeSession } from '@qwen-code/qwen-code-core/services/worktreeSessionService.js';
import {
  makeRetainedSession,
  makeRetentionRepo,
  type RetentionTestRuntime,
} from '../../test-utils/worktree-session-retention-fixtures.js';
import { createWorkspaceRegistry } from '../workspace-registry.js';
import { runWithWorkspaceRuntimeStorage } from '../workspace-runtime-storage.js';
import { resolveSessionManagedGitCwd } from '../workspace-route-runtime.js';
import {
  createBranchWorktreeJournal,
  getBranchWorktreeJournalPath,
  isBranchWorktreeCreationSupported,
  recoverBranchWorktreePreparations,
  updateBranchWorktreeJournal,
} from '../branch-worktree-preparation.js';
import { SessionArchiveCoordinator } from './session-archive.js';
import { sweepWorktreeRetentionOnce } from './worktree-retention.js';
import { restoreWorktreeFromSessionSnapshot } from './session-worktree-restore.js';
import {
  executeWorktreeCleanup,
  preclassifyWorktreeCleanup,
  verifyWorktreeCleanupOwnership,
  worktreeAllowedRoots,
} from './worktree-orphan-cleanup.js';

// 【補足】ワークスペースの `.qwen/settings.json` に `{ worktree: {...} }` を書き込み、worktree 設定
// （root や maxRetained）を変更するヘルパー。デーモン側の各処理は実行時にこの設定を読み直す。
function configureWorkspaceWorktreeSettings(
  target: RetentionTestRuntime,
  worktree: Record<string, unknown>,
): void {
  const dir = path.join(target.repo, '.qwen');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'settings.json'),
    JSON.stringify({ worktree }),
  );
}

describe('daemon worktree lifecycle with custom worktree.root', () => {
  let root: string;
  let coordinator: SessionArchiveCoordinator;

  // 【補足】一時ディレクトリは realpath で正規化しておく（macOS の /var → /private/var 対策）。
  // SessionArchiveCoordinator はセッション単位の排他実行を提供し、退避・復元が同じセッションで競合しないようにする。
  beforeEach(() => {
    root = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-custom-root-daemon-')),
    );
    coordinator = new SessionArchiveCoordinator();
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  // 【補足】正常系: カスタム root（.worktrees）配下に作った 2 つの worktree のうち、maxRetained=1 を超えた
  // 古い方（evicted）がスナップショット化されて削除され、その後スナップショットから復元すると
  // 未コミットの変更（dirty な tracked.txt）も含めて元の場所に再構築されること。
  it('sweeps retention snapshots and restores a retained checkout under custom worktree.root', async () => {
    const base = makeRetentionRepo(root, 'primary');
    const customRoot = '.worktrees';
    configureWorkspaceWorktreeSettings(base, {
      root: customRoot,
      maxRetained: 1,
    });
    const target: RetentionTestRuntime = {
      ...base,
      git: new GitWorktreeService(base.repo, { worktreeRoot: customRoot }),
    };

    const evicted = await makeRetainedSession(target, {
      slug: 'older-custom',
      dirty: true,
      activity: '2026-01-01T00:00:00.000Z',
    });
    const kept = await makeRetainedSession(target, {
      slug: 'newer-custom',
      activity: '2026-01-02T00:00:00.000Z',
    });

    expect(evicted.worktreePath).toBe(
      path.join(base.repo, '.worktrees', 'older-custom'),
    );
    expect(kept.worktreePath).toBe(
      path.join(base.repo, '.worktrees', 'newer-custom'),
    );

    // 【補足】runWithWorkspaceRuntimeStorage は、ワークスペースランタイムのストレージ設定を
    // 非同期コンテキスト（AsyncLocalStorage）に載せて関数を実行する（workspace-runtime-storage.ts）。
    // 退避・復元処理はこのコンテキストからセッション保存先を解決する。
    const registry = createWorkspaceRegistry([target.runtime]);
    const report = await runWithWorkspaceRuntimeStorage(target.runtime, () =>
      sweepWorktreeRetentionOnce(target.runtime, registry, coordinator),
    );
    expect(report.issues).toEqual([]);
    expect(report.removed).toEqual([evicted.id]);
    expect(fs.existsSync(evicted.worktreePath)).toBe(false);
    expect(fs.existsSync(kept.worktreePath)).toBe(true);

    const restored = await runWithWorkspaceRuntimeStorage(target.runtime, () =>
      restoreWorktreeFromSessionSnapshot({
        runtime: target.runtime,
        sessionId: evicted.id,
        archiveCoordinator: coordinator,
      }),
    );
    expect(restored.reconstructed).toBe(true);
    expect(fs.existsSync(evicted.worktreePath)).toBe(true);
    expect(
      fs.readFileSync(path.join(evicted.worktreePath, 'tracked.txt'), 'utf8'),
    ).toBe('dirty-older-custom\n');
  });

  // 【補足】worktree.root を `../escape`（リポジトリ外）に変えた状態では、退避処理は例外で失敗し、
  // 孤児クリーンアップも計画（plan）を作らず、既存の worktree は 1 つも削除されないこと（fail closed）。
  it('fails closed on retention sweep and orphan cleanup when worktree.root is invalid', async () => {
    const base = makeRetentionRepo(root, 'primary');
    const target: RetentionTestRuntime = {
      ...base,
      git: new GitWorktreeService(base.repo, { worktreeRoot: '.worktrees' }),
    };
    const s1 = await makeRetainedSession(target, {
      slug: 'first-wt',
      activity: '2026-01-01T00:00:00.000Z',
    });
    const s2 = await makeRetainedSession(target, {
      slug: 'second-wt',
      activity: '2026-01-02T00:00:00.000Z',
    });

    configureWorkspaceWorktreeSettings(base, {
      root: '../escape',
      maxRetained: 1,
    });
    const registry = createWorkspaceRegistry([target.runtime]);
    await expect(
      runWithWorkspaceRuntimeStorage(target.runtime, () =>
        sweepWorktreeRetentionOnce(target.runtime, registry, coordinator),
      ),
    ).rejects.toThrow(/\.\.|worktree\.root/);

    expect(fs.existsSync(s1.worktreePath)).toBe(true);
    expect(fs.existsSync(s2.worktreePath)).toBe(true);

    // Orphan cleanup also preserves when worktreeRoot is invalid.
    // worktreeRoot が不正な場合は、孤児クリーンアップも worktree を削除せず残す。
    const plan = await preclassifyWorktreeCleanup(
      target.service,
      s1.id,
      target.repo,
      { quiet: true, worktreeRoot: '../escape' },
    );
    expect(plan).toBeUndefined();
    expect(fs.existsSync(s1.worktreePath)).toBe(true);
  });

  // 【補足】正常系: 多階層のカスタム root（tmp/wts）でも、孤児クリーンアップの 3 段階
  // （1. preclassify で計画作成 → 2. 所有権マーカーの検証 → 3. 削除の実行）が通り、worktree が消えること。
  // verifyWorktreeCleanupOwnership の第 2 引数 `() => false` は「そのセッションは稼働中ではない」判定。
  it('executes ownership-verified orphan cleanup under custom worktree.root', async () => {
    const base = makeRetentionRepo(root, 'primary');
    const customRoot = 'tmp/wts';
    configureWorkspaceWorktreeSettings(base, { root: customRoot });
    const target: RetentionTestRuntime = {
      ...base,
      git: new GitWorktreeService(base.repo, { worktreeRoot: customRoot }),
    };
    const created = await makeRetainedSession(target, {
      slug: 'orphan-custom',
      activity: '2026-01-01T00:00:00.000Z',
    });

    const plan = await preclassifyWorktreeCleanup(
      target.service,
      created.id,
      target.repo,
      { worktreeRoot: customRoot },
    );
    expect(plan).toBeDefined();
    expect(plan?.worktreeRoot).toBe(customRoot);

    const ownership = await verifyWorktreeCleanupOwnership(plan!, () => false);
    expect(ownership).toEqual({ ok: true });

    const outcome = await executeWorktreeCleanup(plan!);
    expect(outcome.removed).toBe(true);
    expect(fs.existsSync(created.worktreePath)).toBe(false);
  });

  // 【補足】ブランチ worktree を作成できるかの判定で、カスタム root の途中のディレクトリ（tmp）も含めて
  // すべての階層を確認し、どこかがシンボリックリンク（リポジトリ外への脱出経路になり得る）なら拒否すること。
  it('checks every custom root prefix in isBranchWorktreeCreationSupported and rejects symlinked prefixes', async () => {
    const base = makeRetentionRepo(root, 'primary');
    const baseCheckout = {
      repoTop: base.repo,
      checkoutCwd: base.repo,
      headCommit: base.head,
      branch: 'main',
    };

    expect(
      await isBranchWorktreeCreationSupported(baseCheckout, 'tmp/wts'),
    ).toBe(true);

    const external = path.join(root, 'external-dir');
    fs.mkdirSync(external, { recursive: true });
    fs.symlinkSync(external, path.join(base.repo, 'tmp'));

    expect(
      await isBranchWorktreeCreationSupported(baseCheckout, 'tmp/wts'),
    ).toBe(false);
  });

  // 【補足】ブランチ worktree の準備中にプロセスが落ちた場合の回復処理の検証。準備ジャーナル（journal）には
  // 作成時の worktreeRoot（.wt-a）が記録されており、その後設定が .wt-b に変わっても、ジャーナルに記録された
  // 場所を使って中途半端な worktree とジャーナルを片付けられること。
  it('recovers an interrupted branch-preparation journal even after worktree.root changes (R1-8)', async () => {
    const base = makeRetentionRepo(root, 'primary');
    const serviceRootA = new GitWorktreeService(base.repo, {
      worktreeRoot: '.wt-a',
    });
    const slug = 'interrupted-branch';
    const created = await serviceRootA.createUserWorktree(slug, base.head, {
      detached: true,
    });
    expect(created.success).toBe(true);
    const targetSessionId = crypto.randomUUID();
    await writeWorktreeSessionMarker(created.worktree!.path, targetSessionId);
    const sidecarPath = base.service.getWorktreeSessionPath(targetSessionId);
    const journalPath = getBranchWorktreeJournalPath(
      sidecarPath,
      targetSessionId,
    );
    const journal = await createBranchWorktreeJournal({
      journalPath,
      targetSessionId,
      slug,
      worktreePath: created.worktree!.path,
      worktreeRoot: '.wt-a',
      worktreeBranch: '',
      repoTop: base.repo,
      baseCommit: base.head,
      sidecarPath,
    });
    // Mark as dead process (pid 999999999) past marker creation so recovery reaps it.
    // 存在しないプロセス（pid 999999999）が「マーカー作成済み」段階まで進めた状態にして、回復処理が刈り取るようにする。
    // 【補足】createdAt も古い日時にし、進行中の準備と誤認されないようにしている。
    const deadJournal = {
      ...(await updateBranchWorktreeJournal(
        journalPath,
        journal,
        'marker-created',
      )),
      pid: 999_999_999,
      createdAt: '2020-01-01T00:00:00.000Z',
    };
    fs.writeFileSync(journalPath, `${JSON.stringify(deadJournal)}\n`);

    // Recover after worktree.root was changed to `.wt-b`.
    // worktree.root が `.wt-b` に変更された後で回復処理を実行する。
    await recoverBranchWorktreePreparations({
      workspaceCwd: base.repo,
      sessionService: base.service,
      worktreeRoot: '.wt-b',
    });

    expect(fs.existsSync(journalPath)).toBe(false);
    expect(fs.existsSync(created.worktree!.path)).toBe(false);
  });

  // 【補足】HTTP ルートで git 操作の cwd を受け付けるときの包含（containment）チェックの検証。
  // 1. 有効なカスタム root（<repo>/.worktrees）は許可ルート一覧に含まれ、そこにあるセッション所有の
  //    worktree を cwd として指定すると realpath に解決されて受理される。
  // 2. .worktrees をリポジトリ外へのシンボリックリンクに差し替えると、許可ルート一覧は空になり、
  //    cwd の解決も null（拒否）になる。
  it('enforces custom-root containment in worktreeAllowedRoots and resolveSessionManagedGitCwd (R1-16)', async () => {
    const base = makeRetentionRepo(root, 'primary');
    configureWorkspaceWorktreeSettings(base, { root: '.worktrees' });
    const wtService = new GitWorktreeService(base.repo, {
      worktreeRoot: '.worktrees',
    });
    const created = await wtService.createUserWorktree(
      'route-git-wt',
      base.head,
      {
        detached: true,
      },
    );
    expect(created.success).toBe(true);
    const sessionId = crypto.randomUUID();
    await writeWorktreeSessionMarker(created.worktree!.path, sessionId);
    await writeWorktreeSession(base.service.getWorktreeSessionPath(sessionId), {
      slug: 'route-git-wt',
      worktreePath: created.worktree!.path,
      worktreeBranch: '',
      originalCwd: base.repo,
      originalBranch: 'main',
      originalHeadCommit: base.head,
      workspaceCwd: base.repo,
    });

    // Allowed roots includes `<repo>/.worktrees` when valid.
    // 有効な場合、許可ルートには `<repo>/.worktrees` が含まれる。
    const allowed = await worktreeAllowedRoots(
      base.repo,
      base.repo,
      '.worktrees',
    );
    expect(allowed).toContain(path.join(base.repo, '.worktrees'));

    // resolveSessionManagedGitCwd admits the custom-root worktree checkout when
    // the owning session's live execution snapshot matches.
    // 所有するセッションのライブ実行スナップショットが一致する場合、resolveSessionManagedGitCwd は
    // カスタム root 配下の worktree チェックアウトを受け入れる。
    // 【補足】ブリッジの getSessionExecutionSnapshot だけを差し替えた疑似ランタイムを作り、
    // 「そのセッションが現在この worktree で動いている」状況を再現している。
    const realWtPath = fs.realpathSync(created.worktree!.path);
    const runtimeWithSnapshot = {
      ...base.runtime,
      bridge: {
        ...base.runtime.bridge,
        getSessionExecutionSnapshot: (id: string) => {
          if (id !== sessionId) throw new Error('unknown');
          return {
            sessionId,
            workspaceCwd: base.repo,
            effectiveCwd: realWtPath,
            worktree: {
              slug: 'route-git-wt',
              path: realWtPath,
              branch: '',
            },
          };
        },
      },
    } as unknown as typeof base.runtime;
    const resolved = await resolveSessionManagedGitCwd(
      {
        query: { cwd: created.worktree!.path, sessionId },
      } as unknown as Request,
      runtimeWithSnapshot,
    );
    expect(resolved).toBe(realWtPath);

    // When `.worktrees` is replaced with an escaping symlink, both refuse it.
    // `.worktrees` が外部へ逃げるシンボリックリンクに置き換えられた場合は、両方とも拒否する。
    const outside = path.join(root, 'outside-escape');
    fs.mkdirSync(outside, { recursive: true });
    await wtService.removeUserWorktree('route-git-wt', {
      forceDeleteBranch: true,
    });
    fs.rmSync(path.join(base.repo, '.worktrees'), {
      recursive: true,
      force: true,
    });
    fs.symlinkSync(outside, path.join(base.repo, '.worktrees'));

    expect(
      await worktreeAllowedRoots(base.repo, base.repo, '.worktrees'),
    ).toEqual([]);
    expect(
      await resolveSessionManagedGitCwd(
        { query: { cwd: outside, sessionId } } as unknown as Request,
        runtimeWithSnapshot,
      ),
    ).toBeNull();
  });

  // 【補足】退避済みセッションをスナップショットから復元する時点で worktree.root が不正になっていたら、
  // 復元は例外で失敗し、リポジトリ外などに worktree を作らないこと（fail closed）。
  it('fails closed on snapshot restore when worktree.root is invalid (R2 deferred #10)', async () => {
    const base = makeRetentionRepo(root, 'primary');
    const customRoot = '.worktrees';
    configureWorkspaceWorktreeSettings(base, {
      root: customRoot,
      maxRetained: 1,
    });
    const target: RetentionTestRuntime = {
      ...base,
      git: new GitWorktreeService(base.repo, { worktreeRoot: customRoot }),
    };
    const evicted = await makeRetainedSession(target, {
      slug: 'older-invalid-restore',
      dirty: true,
      activity: '2026-01-01T00:00:00.000Z',
    });
    await makeRetainedSession(target, {
      slug: 'newer-invalid-restore',
      activity: '2026-01-02T00:00:00.000Z',
    });

    const registry = createWorkspaceRegistry([target.runtime]);
    await runWithWorkspaceRuntimeStorage(target.runtime, () =>
      sweepWorktreeRetentionOnce(target.runtime, registry, coordinator),
    );
    expect(fs.existsSync(evicted.worktreePath)).toBe(false);

    // Corrupt worktree.root before attempting snapshot restore.
    // スナップショット復元を試みる前に worktree.root を壊す（不正な値にする）。
    configureWorkspaceWorktreeSettings(base, {
      root: '../escape',
      maxRetained: 1,
    });
    await expect(
      runWithWorkspaceRuntimeStorage(target.runtime, () =>
        restoreWorktreeFromSessionSnapshot({
          runtime: target.runtime,
          sessionId: evicted.id,
          archiveCoordinator: coordinator,
        }),
      ),
    ).rejects.toThrow(/worktree\.root|\.\./);
    expect(fs.existsSync(evicted.worktreePath)).toBe(false);
  });

  // 【補足】退避処理の実行途中で worktree.root が変わった場合、古い root を前提にした削除を続けず、
  // 退避を中止して何も削除しないこと（スキップ理由 'worktree.root retargeted during sweep' を報告）。
  it('stops an in-flight retention sweep when worktree.root changes mid-sweep (R2 deferred #9)', async () => {
    const base = makeRetentionRepo(root, 'primary');
    const customRoot = '.worktrees';
    configureWorkspaceWorktreeSettings(base, {
      root: customRoot,
      maxRetained: 1,
    });
    const target: RetentionTestRuntime = {
      ...base,
      git: new GitWorktreeService(base.repo, { worktreeRoot: customRoot }),
    };
    const first = await makeRetainedSession(target, {
      slug: 'mid-sweep-1',
      activity: '2026-01-01T00:00:00.000Z',
    });
    const second = await makeRetainedSession(target, {
      slug: 'mid-sweep-2',
      activity: '2026-01-02T00:00:00.000Z',
    });
    const third = await makeRetainedSession(target, {
      slug: 'mid-sweep-3',
      activity: '2026-01-03T00:00:00.000Z',
    });

    // Mutate worktree.root to `.other-wt` while the sweep is iterating candidates
    // (intercepted on the first candidate's coordinator exclusive run).
    //
    // 日本語
    // 退避処理が候補を順に処理している最中に worktree.root を `.other-wt` に書き換える
    // （最初の候補に対するコーディネーターの排他実行に割り込んで行う）。
    // 【補足】Object.create(coordinator) で本物を prototype に持つ派生オブジェクトを作り、
    // runExclusiveMany だけを上書きしてフック（スパイ）を差し込んでいる。
    let mutated = false;
    const origRun = coordinator.runExclusiveMany.bind(coordinator);
    const spyCoordinator = Object.create(
      coordinator,
    ) as SessionArchiveCoordinator;
    spyCoordinator.runExclusiveMany = async <T>(
      ids: string[],
      fn: () => Promise<T>,
    ): Promise<T> => {
      if (!mutated && ids.includes(first.id)) {
        mutated = true;
        configureWorkspaceWorktreeSettings(base, {
          root: '.other-wt',
          maxRetained: 1,
        });
      }
      return origRun(ids, fn);
    };

    const registry = createWorkspaceRegistry([target.runtime]);
    const report = await runWithWorkspaceRuntimeStorage(target.runtime, () =>
      sweepWorktreeRetentionOnce(target.runtime, registry, spyCoordinator),
    );
    expect(report.removed).toEqual([]);
    expect(report.skipped).toContain('worktree.root retargeted during sweep');
    expect(fs.existsSync(first.worktreePath)).toBe(true);
    expect(fs.existsSync(second.worktreePath)).toBe(true);
    expect(fs.existsSync(third.worktreePath)).toBe(true);
  });
});
