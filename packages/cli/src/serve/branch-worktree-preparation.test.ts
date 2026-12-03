/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: branch-worktree-preparation.ts（セッション分岐用 git worktree の
// 準備ジャーナルとクラッシュ復旧）の単体テスト。
// - 各テストは一時ディレクトリに本物の git リポジトリを作り（beforeEach）、実際の
//   GitWorktreeService で worktree を作成・削除して、ファイルシステム上の結果を検証する。
// - ジャーナルはフェーズ（planned → worktree-created → marker-created → sidecar-ready →
//   mutation-dispatched / cleanup-intent → worktree-removed → branch-deleted）で進捗を記録する
//   ファイルで、デーモンが途中で落ちても起動時の recoverBranchWorktreePreparations
//   （packages/cli/src/serve/run-qwen-serve.ts から呼ばれる）が後片付けできるかが主な検証対象。
// - 「消してよいものだけ消し、所有者が不明なものは警告して残す」安全側の挙動を重点的に確認している。
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createWorktreeSessionMarker,
  GitWorktreeService,
  type SessionService,
} from '@qwen-code/qwen-code-core';
import {
  clearBranchWorktreeJournalDurable,
  createBranchWorktreeJournal,
  getBranchWorktreeJournalPath,
  recoverBranchWorktreePreparations,
  isBranchWorktreeCreationSupported,
  resolveBranchWorktreeBaseCheckout,
  updateBranchWorktreeJournal,
} from './branch-worktree-preparation.js';

// 【補足】分岐先セッション ID と、実在しないはずの PID（int32 の最大値）。
// stalePid をジャーナルに書くと「作成したプロセスはもう死んでいる＝放置された準備」とみなされる。
const targetSessionId = '11111111-1111-4111-8111-111111111111';
const stalePid = 2_147_483_647;
let root: string;
let chatsDir: string;
let sidecarPath: string;
let journalPath: string;
let baseCommit: string;

// 【補足】各テストの前に、空コミット 1 つだけを持つ git リポジトリを一時ディレクトリに作る。
// journalPath はサイドカー（<sessionId>.worktree.json）と同じ chats ディレクトリ内に置かれる。
beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-branch-journal-'));
  chatsDir = path.join(root, 'chats');
  sidecarPath = path.join(chatsDir, `${targetSessionId}.worktree.json`);
  journalPath = getBranchWorktreeJournalPath(sidecarPath, targetSessionId);
  execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: root });
  execFileSync('git', ['config', 'user.name', 'Qwen Test'], { cwd: root });
  execFileSync('git', ['config', 'user.email', 'qwen@example.invalid'], {
    cwd: root,
  });
  execFileSync('git', ['commit', '--allow-empty', '-qm', 'initial'], {
    cwd: root,
  });
  baseCommit = execFileSync('git', ['rev-parse', 'HEAD'], {
    cwd: root,
    encoding: 'utf8',
  }).trim();
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

// 【補足】SessionService のテスト用スタブ。sessionExistsInAnyState の戻り値で
// 「分岐先セッションの記録（transcript）が既に存在するか」を切り替える。
// `as unknown as SessionService` は必要なメソッドだけ持つオブジェクトを型変換で押し通す
// TypeScript のイディオム（Java の無検査キャストに近い）。
function fakeSessionService(sessionExists: boolean): SessionService {
  return {
    getWorktreeSessionPath: (sessionId: string) =>
      path.join(chatsDir, `${sessionId}.worktree.json`),
    sessionExistsInAnyState: vi.fn().mockResolvedValue(sessionExists),
  } as unknown as SessionService;
}

// 【補足】ジャーナルの pid を死んだプロセス、作成時刻を大昔に書き換え、
// 「前回のデーモンがクラッシュして放置されたジャーナル」を再現するヘルパー。
async function markJournalStale(
  journal: Awaited<ReturnType<typeof createBranchWorktreeJournal>>,
) {
  await fs.writeFile(
    journalPath,
    `${JSON.stringify({
      ...journal,
      pid: stalePid,
      createdAt: '2000-01-01T00:00:00.000Z',
    })}\n`,
    'utf8',
  );
}

// 【補足】process.kill をスパイし、stalePid への生存確認（kill(pid, 0) 相当）だけ ESRCH
// （そのプロセスは存在しない）を投げるようにして復旧処理を実行するヘルパー。
// 実プロセスに影響を与えずに「所有プロセスは死んでいる」と判定させるのが目的。
async function recoverStalePreparation(
  sessionService: SessionService,
  options: {
    isWorktreeOccupied?: (worktreePath: string) => boolean;
    warn?: (message: string, fields?: Record<string, unknown>) => void;
  } = {},
) {
  const kill = vi.spyOn(process, 'kill').mockImplementation((pid) => {
    if (pid === stalePid) {
      throw Object.assign(new Error('missing process'), { code: 'ESRCH' });
    }
    return true;
  });
  try {
    await recoverBranchWorktreePreparations({
      workspaceCwd: root,
      sessionService,
      ...options,
    });
  } finally {
    kill.mockRestore();
  }
}

// 【補足】ジャーナルの作成・更新・削除と、起動時復旧（recoverBranchWorktreePreparations）の検証。
describe('branch worktree preparation journal', () => {
  // 【補足】親ディレクトリが無くても削除がエラーにならない（何度呼んでも安全＝冪等）ことを確認。
  it('clears idempotently when the parent directory is absent', async () => {
    await expect(
      clearBranchWorktreeJournalDurable(journalPath),
    ).resolves.not.toThrow();
  });

  // 【補足】同じパスへの 2 回目の作成は EEXIST で拒否される（排他作成）こと、
  // フェーズ更新がディスクに反映され ownerToken（所有者トークン）が引き継がれることを確認。
  it('is exclusive and durably advances phases', async () => {
    const journal = await createBranchWorktreeJournal({
      journalPath,
      targetSessionId,
      slug: 'branch-a',
      worktreePath: path.join(root, '.qwen', 'worktrees', 'branch-a'),
      worktreeBranch: 'worktree-branch-a',
      repoTop: root,
      baseCommit,
      sidecarPath,
    });

    await expect(
      createBranchWorktreeJournal({
        journalPath,
        targetSessionId,
        slug: 'branch-a',
        worktreePath: journal.worktreePath,
        worktreeBranch: journal.worktreeBranch,
        repoTop: root,
        baseCommit: journal.baseCommit,
        sidecarPath,
      }),
    ).rejects.toMatchObject({ code: 'EEXIST' });

    const dispatched = await updateBranchWorktreeJournal(
      journalPath,
      journal,
      'mutation-dispatched',
    );
    expect(JSON.parse(await fs.readFile(journalPath, 'utf8')).phase).toBe(
      'mutation-dispatched',
    );
    expect(dispatched.ownerToken).toBe(journal.ownerToken);
  });

  // 【補足】ハードリンクされたジャーナルは改ざん・すり替えの恐れがあるため、
  // フェーズ更新を拒否し内容も変わらないことを確認（nlink > 1 を検出する防御）。
  it('rejects a hard-linked journal before advancing its phase', async () => {
    const journal = await createBranchWorktreeJournal({
      journalPath,
      targetSessionId,
      slug: 'branch-linked',
      worktreePath: path.join(root, '.qwen', 'worktrees', 'branch-linked'),
      worktreeBranch: 'worktree-branch-linked',
      repoTop: root,
      baseCommit,
      sidecarPath,
    });
    await fs.link(journalPath, `${journalPath}.alias`);

    await expect(
      updateBranchWorktreeJournal(journalPath, journal, 'cleanup-intent'),
    ).rejects.toThrow('must be a regular file');
    expect(JSON.parse(await fs.readFile(journalPath, 'utf8')).phase).toBe(
      'planned',
    );
  });

  // 【補足】上限（64KiB）を超えるジャーナルは全部読まずに「不正」と判断し、
  // 消さずに警告を出して保存しておくことを確認（巨大ファイルによるメモリ消費の防止）。
  it('preserves an oversized recovery journal without reading it fully', async () => {
    await fs.mkdir(chatsDir, { recursive: true });
    await fs.writeFile(journalPath, 'x'.repeat(64 * 1024 + 1), 'utf8');
    const warn = vi.fn();

    await recoverBranchWorktreePreparations({
      workspaceCwd: root,
      sessionService: fakeSessionService(false),
      warn,
    });

    await expect(fs.stat(journalPath)).resolves.toBeDefined();
    expect(warn).toHaveBeenCalledWith(
      'invalid branch worktree recovery journal preserved',
      expect.objectContaining({ journalPath }),
    );
  });

  // 【補足】ジャーナルがシンボリックリンクの場合、リンク先を辿らず（O_NOFOLLOW 相当）、
  // リンクもリンク先も消さずに警告だけ出すことを確認。Windows はシンボリックリンク作成に
  // 権限が要るためスキップ（it.skipIf）。
  it.skipIf(process.platform === 'win32')(
    'preserves a symlinked recovery journal without following it',
    async () => {
      const journal = await createBranchWorktreeJournal({
        journalPath,
        targetSessionId,
        slug: 'branch-symlink',
        worktreePath: path.join(root, '.qwen', 'worktrees', 'branch-symlink'),
        worktreeBranch: 'worktree-branch-symlink',
        repoTop: root,
        baseCommit,
        sidecarPath,
      });
      await markJournalStale(journal);
      const target = `${journalPath}.target`;
      await fs.rename(journalPath, target);
      await fs.symlink(target, journalPath);
      const warn = vi.fn();

      await recoverBranchWorktreePreparations({
        workspaceCwd: root,
        sessionService: fakeSessionService(false),
        warn,
      });

      expect((await fs.lstat(journalPath)).isSymbolicLink()).toBe(true);
      await expect(fs.stat(target)).resolves.toBeDefined();
      expect(warn).toHaveBeenCalledWith(
        'invalid branch worktree recovery journal preserved',
        expect.objectContaining({ journalPath }),
      );
    },
  );

  // 【補足】mutation-dispatched（分岐操作を送信済み）で止まったジャーナルは成否が不明なので、
  // transcript が無い間は残して警告し、セッションの存在が確認できたら削除することを確認。
  it('preserves an unknown dispatched outcome until the transcript appears', async () => {
    const journal = await createBranchWorktreeJournal({
      journalPath,
      targetSessionId,
      slug: 'branch-a',
      worktreePath: path.join(root, '.qwen', 'worktrees', 'branch-a'),
      worktreeBranch: 'worktree-branch-a',
      repoTop: root,
      baseCommit,
      sidecarPath,
    });
    await updateBranchWorktreeJournal(
      journalPath,
      journal,
      'mutation-dispatched',
    );
    const warn = vi.fn();

    await recoverBranchWorktreePreparations({
      workspaceCwd: root,
      sessionService: fakeSessionService(false),
      warn,
    });
    await expect(fs.stat(journalPath)).resolves.toBeDefined();
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('outcome remains unknown'),
      { targetSessionId },
    );

    await recoverBranchWorktreePreparations({
      workspaceCwd: root,
      sessionService: fakeSessionService(true),
    });
    await expect(fs.stat(journalPath)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  // 【補足】sidecar-ready まで進んだ放置準備の後片付けを確認する:
  // 1. 最初の復旧では isWorktreeOccupied が true（生きたセッションが使用中）なので何も消さない。
  // 2. 2 回目は使用中でないため、worktree・ブランチ・サイドカー・ジャーナルがすべて削除される。
  it('removes a stale prepared worktree whose identity is unchanged', async () => {
    const service = new GitWorktreeService(root);
    const created = await service.createUserWorktree(
      'branch-clean',
      baseCommit,
    );
    if (!created.success || !created.worktree) {
      throw new Error(created.error ?? 'worktree creation failed');
    }
    let journal = await createBranchWorktreeJournal({
      journalPath,
      targetSessionId,
      slug: 'branch-clean',
      worktreePath: created.worktree.path,
      worktreeBranch: created.worktree.branch,
      repoTop: root,
      baseCommit,
      sidecarPath,
    });
    journal = await updateBranchWorktreeJournal(
      journalPath,
      journal,
      'worktree-created',
    );
    await createWorktreeSessionMarker(created.worktree.path, targetSessionId);
    journal = await updateBranchWorktreeJournal(
      journalPath,
      journal,
      'marker-created',
    );
    await fs.writeFile(sidecarPath, '{}\n', 'utf8');
    journal = await updateBranchWorktreeJournal(
      journalPath,
      journal,
      'sidecar-ready',
    );
    await markJournalStale(journal);

    // 【補足】使用中判定をこの worktree についてだけ true にして 1 回目の復旧を実行する。
    const warn = vi.fn();
    await recoverStalePreparation(fakeSessionService(false), {
      isWorktreeOccupied: (candidate) => candidate === created.worktree!.path,
      warn,
    });
    await expect(fs.stat(created.worktree.path)).resolves.toBeDefined();
    await expect(fs.stat(journalPath)).resolves.toBeDefined();
    expect(warn).toHaveBeenCalledWith(
      'branch worktree is still occupied by a live session',
      { targetSessionId },
    );

    await recoverStalePreparation(fakeSessionService(false));

    await expect(fs.stat(created.worktree.path)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await expect(
      service.getPreparedUserWorktreeBranchTip('branch-clean'),
    ).resolves.toBeNull();
    await expect(fs.stat(sidecarPath)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await expect(fs.stat(journalPath)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  // 【補足】detached（ブランチなし）worktree はジャーナル上 worktreeBranch を '' で表す約束。
  // この場合でも「識別情報の不一致」と誤判定されずに削除できることを確認。
  it('removes a stale detached prepared worktree (empty branch convention)', async () => {
    const service = new GitWorktreeService(root);
    const created = await service.createUserWorktree(
      'branch-detached',
      baseCommit,
      { detached: true },
    );
    if (!created.success || !created.worktree) {
      throw new Error(created.error ?? 'worktree creation failed');
    }
    expect(created.worktree.branch).toBe('');
    let journal = await createBranchWorktreeJournal({
      journalPath,
      targetSessionId,
      slug: 'branch-detached',
      worktreePath: created.worktree.path,
      worktreeBranch: '',
      repoTop: root,
      baseCommit,
      sidecarPath,
    });
    journal = await updateBranchWorktreeJournal(
      journalPath,
      journal,
      'worktree-created',
    );
    await createWorktreeSessionMarker(created.worktree.path, targetSessionId);
    journal = await updateBranchWorktreeJournal(
      journalPath,
      journal,
      'marker-created',
    );
    await fs.writeFile(sidecarPath, '{}\n', 'utf8');
    journal = await updateBranchWorktreeJournal(
      journalPath,
      journal,
      'sidecar-ready',
    );
    await markJournalStale(journal);

    const warn = vi.fn();
    await recoverStalePreparation(fakeSessionService(false), { warn });

    await expect(fs.stat(created.worktree.path)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await expect(fs.stat(journalPath)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    expect(warn).not.toHaveBeenCalledWith(
      'branch worktree recovery journal identity mismatch',
      expect.anything(),
    );
  });

  it('reaps a stale preparation whose marker sits at nlink 2 in the publish window', async () => {
    // Crash residue: the daemon died between the publisher's link and
    // unlink, so `.qwen-session` sits at nlink 2 with complete, fsync'd
    // content naming the target session, and the journal never reached
    // 'marker-created'. The cleanup owner gate is a read-only comparison,
    // so the residue must still match its owner — refusing it would replay
    // the same refusal on every sweep and leak the worktree, its branch,
    // and the journal forever.
    //
    // 日本語
    // クラッシュの残骸: パブリッシャー（マーカー書き込み処理）が link と unlink の間でデーモンが
    // 死んだため、`.qwen-session` は nlink 2（一時ファイルと本体の 2 つの名前を持つ状態）で、
    // 中身は fsync 済みの完全な対象セッション名になっており、ジャーナルは 'marker-created' に
    // 到達していない。後片付けの所有者チェックは読み取り専用の比較なので、この残骸も所有者に
    // 一致すると判定されなければならない。拒否すると毎回の掃除で同じ拒否が繰り返され、
    // worktree・ブランチ・ジャーナルが永遠に残り続けてしまう。
    const service = new GitWorktreeService(root);
    const created = await service.createUserWorktree(
      'branch-residue',
      baseCommit,
    );
    if (!created.success || !created.worktree) {
      throw new Error(created.error ?? 'worktree creation failed');
    }
    let journal = await createBranchWorktreeJournal({
      journalPath,
      targetSessionId,
      slug: 'branch-residue',
      worktreePath: created.worktree.path,
      worktreeBranch: created.worktree.branch,
      repoTop: root,
      baseCommit,
      sidecarPath,
    });
    journal = await updateBranchWorktreeJournal(
      journalPath,
      journal,
      'worktree-created',
    );
    // 【補足】一時ファイルに書いてからハードリンクでマーカー名を付け、unlink 前の状態を作る。
    const markerPath = path.join(created.worktree.path, '.qwen-session');
    const stagedPath = `${markerPath}.deadbeef.tmp`;
    await fs.writeFile(stagedPath, targetSessionId, 'utf8');
    await fs.link(stagedPath, markerPath);
    await markJournalStale(journal);

    await recoverStalePreparation(fakeSessionService(false));

    await expect(fs.stat(created.worktree.path)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await expect(
      service.getPreparedUserWorktreeBranchTip('branch-residue'),
    ).resolves.toBeNull();
    await expect(fs.stat(journalPath)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  // 【補足】サイドカーがジャーナル所有者以外によって作られた（marker-created 段階なのに既に存在する）
  // 場合は、所有権が不明なので worktree・サイドカー・ジャーナルをすべて残して警告することを確認。
  it('preserves resources when a sidecar was not created by the journal owner', async () => {
    const service = new GitWorktreeService(root);
    const created = await service.createUserWorktree(
      'branch-sidecar-conflict',
      baseCommit,
    );
    if (!created.success || !created.worktree) {
      throw new Error(created.error ?? 'worktree creation failed');
    }
    let journal = await createBranchWorktreeJournal({
      journalPath,
      targetSessionId,
      slug: 'branch-sidecar-conflict',
      worktreePath: created.worktree.path,
      worktreeBranch: created.worktree.branch,
      repoTop: root,
      baseCommit,
      sidecarPath,
    });
    journal = await updateBranchWorktreeJournal(
      journalPath,
      journal,
      'worktree-created',
    );
    await createWorktreeSessionMarker(created.worktree.path, targetSessionId);
    journal = await updateBranchWorktreeJournal(
      journalPath,
      journal,
      'marker-created',
    );
    await fs.writeFile(sidecarPath, 'pre-existing sidecar\n', 'utf8');
    await markJournalStale(journal);
    const warn = vi.fn();
    // 【補足】recoverStalePreparation と同じ process.kill のモック（warn を渡すためにここで直接展開）。
    const kill = vi.spyOn(process, 'kill').mockImplementation((pid) => {
      if (pid === stalePid) {
        throw Object.assign(new Error('missing process'), { code: 'ESRCH' });
      }
      return true;
    });
    try {
      await recoverBranchWorktreePreparations({
        workspaceCwd: root,
        sessionService: fakeSessionService(false),
        warn,
      });
    } finally {
      kill.mockRestore();
    }

    await expect(fs.stat(created.worktree.path)).resolves.toBeDefined();
    await expect(fs.readFile(sidecarPath, 'utf8')).resolves.toBe(
      'pre-existing sidecar\n',
    );
    await expect(fs.stat(journalPath)).resolves.toBeDefined();
    expect(warn).toHaveBeenCalledWith(
      'branch worktree recovery sidecar ownership is unknown',
      { targetSessionId },
    );
  });

  it('recovery reaps a dirty carried overlay via the journal carriedPaths', async () => {
    // The prepared worktree carries the source's dirty overlay, so the
    // cleanliness gate only passes when recovery forwards the journal's
    // carriedPaths; dropping the argument strands the worktree forever.
    //
    // 日本語
    // 準備された worktree は分岐元の未コミット変更（dirty overlay）を持ち込んでいるので、
    // 「クリーンか」のチェックは、復旧処理がジャーナルの carriedPaths（持ち込んだパス一覧）を
    // 渡したときだけ通る。この引数を渡し忘れると worktree が永遠に取り残される。
    await fs.writeFile(path.join(root, 'dirty.txt'), 'dirty\n');
    const service = new GitWorktreeService(root);
    const created = await service.createUserWorktree(
      'branch-dirty',
      baseCommit,
      { detached: true, carryDirtyState: true },
    );
    if (!created.success || !created.worktree) {
      throw new Error(created.error ?? 'worktree creation failed');
    }
    let journal = await createBranchWorktreeJournal({
      journalPath,
      targetSessionId,
      slug: 'branch-dirty',
      worktreePath: created.worktree.path,
      worktreeBranch: '',
      repoTop: root,
      baseCommit,
      sidecarPath,
    });
    journal = await updateBranchWorktreeJournal(
      journalPath,
      { ...journal, carriedPaths: created.carriedPaths },
      'worktree-created',
    );
    await markJournalStale(journal);

    await recoverStalePreparation(fakeSessionService(false));

    await expect(fs.stat(created.worktree.path)).rejects.toMatchObject({
      code: 'ENOENT',
    });
    await expect(fs.stat(journalPath)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  // 【補足】cleanup-intent → worktree 削除 → worktree-removed 記録の直後にクラッシュした状況を
  // removePreparedUserWorktree のコールバック内で例外を投げて再現し、復旧処理が残りの
  // ブランチ削除を安全に完了させてジャーナルを消すことを確認。
  it('finishes safe branch deletion after a worktree-removed checkpoint', async () => {
    const service = new GitWorktreeService(root);
    const created = await service.createUserWorktree(
      'branch-crash',
      baseCommit,
    );
    if (!created.success || !created.worktree) {
      throw new Error(created.error ?? 'worktree creation failed');
    }
    let journal = await createBranchWorktreeJournal({
      journalPath,
      targetSessionId,
      slug: 'branch-crash',
      worktreePath: created.worktree.path,
      worktreeBranch: created.worktree.branch,
      repoTop: root,
      baseCommit,
      sidecarPath,
    });
    journal = await updateBranchWorktreeJournal(
      journalPath,
      journal,
      'worktree-created',
    );
    await createWorktreeSessionMarker(created.worktree.path, targetSessionId);
    journal = await updateBranchWorktreeJournal(
      journalPath,
      journal,
      'marker-created',
    );
    journal = await updateBranchWorktreeJournal(
      journalPath,
      journal,
      'cleanup-intent',
    );
    const removed = await service.removePreparedUserWorktree(
      'branch-crash',
      targetSessionId,
      baseCommit,
      async () => {
        journal = await updateBranchWorktreeJournal(
          journalPath,
          journal,
          'worktree-removed',
        );
        throw new Error('simulated crash');
      },
    );
    expect(removed.success).toBe(false);
    await markJournalStale(journal);

    await recoverStalePreparation(fakeSessionService(false));

    await expect(
      service.getPreparedUserWorktreeBranchTip('branch-crash'),
    ).resolves.toBeNull();
    await expect(fs.stat(journalPath)).rejects.toMatchObject({
      code: 'ENOENT',
    });
  });

  // 【補足】終端処理（ブランチ確定）中に別経路でサイドカーが現れた場合、それを消さずに残し、
  // ジャーナルは branch-deleted フェーズで止めて（削除せずに）おくことを確認。
  it('preserves a sidecar that appears during terminal recovery', async () => {
    const service = new GitWorktreeService(root);
    const created = await service.createUserWorktree(
      'branch-late-sidecar',
      baseCommit,
    );
    if (!created.success || !created.worktree) {
      throw new Error(created.error ?? 'worktree creation failed');
    }
    let journal = await createBranchWorktreeJournal({
      journalPath,
      targetSessionId,
      slug: 'branch-late-sidecar',
      worktreePath: created.worktree.path,
      worktreeBranch: created.worktree.branch,
      repoTop: root,
      baseCommit,
      sidecarPath,
    });
    journal = await updateBranchWorktreeJournal(
      journalPath,
      journal,
      'worktree-created',
    );
    journal = await updateBranchWorktreeJournal(
      journalPath,
      journal,
      'cleanup-intent',
    );
    await service.removePreparedUserWorktree(
      'branch-late-sidecar',
      null,
      baseCommit,
      async () => {
        journal = await updateBranchWorktreeJournal(
          journalPath,
          journal,
          'worktree-removed',
        );
        throw new Error('simulated crash');
      },
    );
    await markJournalStale(journal);
    // 【補足】finalizePreparedUserWorktreeBranch を一時的に差し替え、本来の処理の直前に
    // サイドカーを書き込むことで「復旧中にサイドカーが出現する」競合を再現する。
    const finalize =
      GitWorktreeService.prototype.finalizePreparedUserWorktreeBranch;
    const finalizeSpy = vi
      .spyOn(GitWorktreeService.prototype, 'finalizePreparedUserWorktreeBranch')
      .mockImplementation(async function (
        this: GitWorktreeService,
        slug,
        expectedBaseCommit,
      ) {
        await fs.writeFile(sidecarPath, 'late sidecar\n', 'utf8');
        return await finalize.call(this, slug, expectedBaseCommit);
      });
    try {
      await recoverStalePreparation(fakeSessionService(false));
    } finally {
      finalizeSpy.mockRestore();
    }

    await expect(fs.readFile(sidecarPath, 'utf8')).resolves.toBe(
      'late sidecar\n',
    );
    expect(JSON.parse(await fs.readFile(journalPath, 'utf8')).phase).toBe(
      'branch-deleted',
    );
  });
});

// 【補足】分岐元セッションのチェックアウト（repoTop / checkoutCwd / HEAD）を解決する処理の検証。
describe('resolveBranchWorktreeBaseCheckout', () => {
  // 【補足】ネストしたワークスペース配下で作られた worktree を受け入れること、
  // ただしサイドカーの workspaceCwd が別ワークスペースを指す場合は null（拒否）になることを確認。
  it('accepts a worktree created under its nested registered workspace', async () => {
    const workspaceCwd = path.join(root, 'nested');
    const otherWorkspace = path.join(root, 'other');
    await fs.mkdir(workspaceCwd);
    await fs.mkdir(otherWorkspace);
    const sessionId = '22222222-2222-4222-8222-222222222222';
    const created = await new GitWorktreeService(
      workspaceCwd,
    ).createUserWorktree('nested-task', baseCommit, { detached: true });
    if (!created.worktree) throw new Error(created.error);
    const worktree = created.worktree;
    await createWorktreeSessionMarker(worktree.path, sessionId);
    await fs.mkdir(path.dirname(sidecarPath), { recursive: true });
    const resolve = () =>
      resolveBranchWorktreeBaseCheckout({
        workspaceCwd,
        sessionId,
        sidecarPath,
        snapshot: {
          workspaceCwd,
          effectiveCwd: worktree.path,
          worktree: { slug: 'nested-task', path: worktree.path, branch: '' },
        },
      });
    const attest = (owner: string) =>
      fs.writeFile(
        sidecarPath,
        JSON.stringify({
          slug: 'nested-task',
          worktreePath: worktree.path,
          worktreeBranch: '',
          workspaceCwd: owner,
          originalCwd: workspaceCwd,
          originalBranch: 'main',
          originalHeadCommit: baseCommit,
        }),
      );
    await attest(otherWorkspace);
    await expect(resolve()).resolves.toBeNull();
    await attest(workspaceCwd);
    await expect(resolve()).resolves.toMatchObject({
      repoTop: await fs.realpath(root),
      checkoutCwd: await fs.realpath(worktree.path),
      headCommit: baseCommit,
    });
  });

  // 【補足】分岐元が管理下 worktree で detached HEAD の場合も解決でき（branch は 'HEAD'）、
  // さらに環境変数 GIT_DIR が別リポジトリ（decoy＝おとり）を指していても影響されないことを確認。
  // git は GIT_DIR / GIT_WORK_TREE を優先して読むため、実装が子プロセスの環境変数を
  // 浄化していないと誤ったリポジトリを解決してしまう。
  it('accepts a detached HEAD in the source session managed worktree', async () => {
    const sourceSessionId = '22222222-2222-4222-8222-222222222222';
    const service = new GitWorktreeService(root);
    const created = await service.createUserWorktree('source', baseCommit);
    if (!created.success || !created.worktree) {
      throw new Error(created.error ?? 'worktree creation failed');
    }
    await createWorktreeSessionMarker(created.worktree.path, sourceSessionId);
    await fs.mkdir(path.dirname(sidecarPath), { recursive: true });
    await fs.writeFile(
      sidecarPath,
      `${JSON.stringify({
        slug: 'source',
        worktreePath: created.worktree.path,
        worktreeBranch: created.worktree.branch,
        originalCwd: root,
        originalBranch: 'main',
        originalHeadCommit: baseCommit,
      })}\n`,
      'utf8',
    );
    execFileSync('git', ['checkout', '--detach', '-q'], {
      cwd: created.worktree.path,
    });

    const decoyParent = await fs.mkdtemp(
      path.join(os.tmpdir(), 'git-env-decoy-'),
    );
    const decoy = path.join(decoyParent, 'repo');
    execFileSync('git', ['clone', '-q', root, decoy]);
    execFileSync('git', ['config', 'user.name', 'Qwen Test'], { cwd: decoy });
    execFileSync('git', ['config', 'user.email', 'qwen@example.invalid'], {
      cwd: decoy,
    });
    execFileSync('git', ['commit', '--allow-empty', '-qm', 'decoy'], {
      cwd: decoy,
    });
    // 【補足】テスト後に元へ戻すため、変更前の環境変数を退避しておく。
    const previousGitDir = process.env['GIT_DIR'];
    const previousGitWorkTree = process.env['GIT_WORK_TREE'];
    process.env['GIT_DIR'] = path.join(decoy, '.git');
    delete process.env['GIT_WORK_TREE'];

    try {
      const resolved = await resolveBranchWorktreeBaseCheckout({
        workspaceCwd: root,
        sessionId: sourceSessionId,
        snapshot: {
          workspaceCwd: root,
          effectiveCwd: created.worktree.path,
          worktree: {
            slug: 'source',
            path: created.worktree.path,
            branch: created.worktree.branch,
          },
        },
        sidecarPath,
      });
      expect(resolved).toMatchObject({
        repoTop: await fs.realpath(root),
        checkoutCwd: await fs.realpath(created.worktree.path),
        headCommit: baseCommit,
        branch: 'HEAD',
      });
      await expect(isBranchWorktreeCreationSupported(resolved!)).resolves.toBe(
        true,
      );
    } finally {
      if (previousGitDir === undefined) delete process.env['GIT_DIR'];
      else process.env['GIT_DIR'] = previousGitDir;
      if (previousGitWorkTree === undefined) {
        delete process.env['GIT_WORK_TREE'];
      } else {
        process.env['GIT_WORK_TREE'] = previousGitWorkTree;
      }
      await fs.rm(decoyParent, { recursive: true, force: true });
    }
  });

  it('resolves the source checkout HEAD when it diverges from the repo top (R5-4)', async () => {
    // The branch worktree must be created at the SOURCE checkout's HEAD
    // (base.headCommit), not the repo top's: the two differ when the
    // session lives in a sibling managed worktree that committed ahead.
    //
    // 日本語
    // 分岐用 worktree は repo top（メインのチェックアウト）ではなく、分岐元チェックアウトの HEAD
    // （base.headCommit）から作らなければならない。セッションが兄弟の管理下 worktree にいて
    // そこで先にコミットを進めている場合、両者は異なる。
    const sourceSessionId = '33333333-3333-4333-8333-333333333333';
    const service = new GitWorktreeService(root);
    const created = await service.createUserWorktree('source', baseCommit, {
      detached: true,
    });
    if (!created.success || !created.worktree) {
      throw new Error(created.error ?? 'worktree creation failed');
    }
    const sourcePath = created.worktree.path;
    await fs.writeFile(path.join(sourcePath, 'ahead.txt'), 'ahead\n');
    execFileSync('git', ['add', 'ahead.txt'], { cwd: sourcePath });
    execFileSync('git', ['commit', '-qm', 'source work', '--no-verify'], {
      cwd: sourcePath,
    });
    const sourceHead = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: sourcePath,
      encoding: 'utf8',
    }).trim();
    expect(sourceHead).not.toBe(baseCommit);
    await createWorktreeSessionMarker(sourcePath, sourceSessionId);
    await fs.mkdir(path.dirname(sidecarPath), { recursive: true });
    await fs.writeFile(
      sidecarPath,
      `${JSON.stringify({
        slug: 'source',
        worktreePath: sourcePath,
        worktreeBranch: '',
        originalCwd: root,
        originalBranch: 'main',
        originalHeadCommit: baseCommit,
      })}\n`,
      'utf8',
    );

    const resolved = await resolveBranchWorktreeBaseCheckout({
      workspaceCwd: root,
      sessionId: sourceSessionId,
      snapshot: {
        workspaceCwd: root,
        effectiveCwd: sourcePath,
        worktree: { slug: 'source', path: sourcePath, branch: '' },
      },
      sidecarPath,
    });

    expect(resolved).toMatchObject({
      repoTop: await fs.realpath(root),
      checkoutCwd: await fs.realpath(sourcePath),
      headCommit: sourceHead,
    });
  });
});

// 【補足】worktree 分岐を作成してよいリポジトリ状態かの判定を検証する。
describe('isBranchWorktreeCreationSupported', () => {
  // 【補足】.qwen がリポジトリ外へのシンボリックリンクなら、worktree の作成先が外部に
  // 漏れる危険があるので false を返すことを確認。
  it.skipIf(process.platform === 'win32')(
    'rejects symlinked worktree metadata directories',
    async () => {
      const outside = path.join(root, 'outside-qwen');
      await fs.mkdir(outside);
      await fs.symlink(outside, path.join(root, '.qwen'));

      await expect(
        isBranchWorktreeCreationSupported({
          repoTop: root,
          checkoutCwd: root,
          headCommit: baseCommit,
          branch: 'main',
        }),
      ).resolves.toBe(false);
    },
  );

  // 【補足】所有者マーカー `.qwen-session` が git で追跡（コミット）されていると、
  // worktree 作成時にマーカーがチェックアウトされ所有者判定が狂うため false を返すことを確認。
  it('rejects a HEAD that tracks the ownership marker path', async () => {
    await fs.writeFile(path.join(root, '.qwen-session'), 'tracked\n');
    execFileSync('git', ['add', '.qwen-session'], { cwd: root });
    execFileSync('git', ['commit', '-qm', 'track marker'], { cwd: root });
    const headCommit = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: root,
      encoding: 'utf8',
    }).trim();

    await expect(
      isBranchWorktreeCreationSupported({
        repoTop: root,
        checkoutCwd: root,
        headCommit,
        branch: 'main',
      }),
    ).resolves.toBe(false);
  });
});
