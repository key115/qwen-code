// Copyright 2026 Qwen Team
// SPDX-License-Identifier: Apache-2.0

// 【補足】このファイルの役割: ./review-worktree-lease.ts（/review スキルが PR ごとに作る一時 git ワークツリーの
// 「リース（lease、貸出記録＝ロック）」管理）の単体テスト。テストは本物の git リポジトリを一時ディレクトリに作って行う。
// 主な検証対象:
//   1. cleanupReviewWorktreeLeases: プロンプト終了時の後始末（finalizer）が、自セッション・自プロンプトのリースだけを
//      回収し、他人のワークツリーやレビュー用一時ディレクトリ外のパスには手を出さないこと
//   2. リース本体の保存場所の移動: 旧来はレビュー対象コードから書き込める .qwen/tmp（マウントされるディレクトリ）に
//      置いていたが、改ざんを防ぐため ~/.qwen 配下へ移した。旧パスに置かれたファイルは権限を持たない（偽造対策）
//   3. 移行期間（1 リリース分）の互換: 旧ビルドが読めるよう旧パスにミラー（写し）を書くが、その失敗は致命的にしない
//   4. マージベース SHA の記録・復元、他セッションが保持中かの判定など
// テスト名やコメント中の "R30-7" "R32-3" "#9205" などは、過去のレビュー指摘番号・issue 番号への参照。

import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import type { PathOrFileDescriptor, WriteFileOptions } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, sep } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  cleanupReviewWorktreeLeases,
  recordReviewWorktreeLeaseMergeBase,
  restoreReviewWorktreeLeaseMergeBase,
  clearReviewWorktreeLease,
  clearReviewWorktreeLeaseIfOwned,
  createReviewWorktreeLease,
  isReviewLeaseFile,
  readReviewWorktreeLease,
  readReviewWorktreeLeaseAt,
  reviewLeaseHeldByAnotherSession,
  reviewLeasePath,
  type ReviewWorktreeLease,
} from './review-worktree-lease.js';
import { arePermissionBitsEnforced } from '../test-utils/permission-bits.js';

// Set from exactly one test: plants a foreign lease at the legacy path at
// the moment the new-path lease write happens — the "appears between the
// lease write and the mirror write" interleaving the mirror's EEXIST arm
// exists for, which no in-process fixture can otherwise produce because the
// acquisition sequence is synchronous.
//
// 日本語
// ただ 1 つのテストからだけ設定する: 新パスへのリース書き込みが行われる瞬間に、旧パスへ他人のリースを仕込む。
// これは「リース書き込みとミラー書き込みの間に（他人のリースが）現れる」という割り込みで、ミラー処理の
// EEXIST 分岐はまさにこのために存在する。取得処理は同期的なので、プロセス内のフィクスチャでは他の方法では再現できない。
// 【補足】fsMockState は、下の vi.mock('node:fs') が参照するテスト用のスイッチ群。null なら本物の fs と同じ動作をする。
const fsMockState = vi.hoisted(() => ({
  plantBeforeNewPathWrite: null as {
    newLeasePath: string;
    plantDir: string;
    plantPath: string;
    plantContents: string;
    plantMtime: Date;
  } | null,
  readdirFailureDir: null as string | null,
  // Set from exactly one test: the mirror's rename and tmp cleanup BOTH
  // fail — the shape the "never fatal" contract exists for.
  // 日本語
  // ただ 1 つのテストからだけ設定する: ミラーのリネームと一時ファイルの後始末が「両方」失敗する状況。
  // 「決して致命的にしない」という契約はまさにこの形のために存在する。
  failMirrorRenameFrom: null as string | null,
  failRmOn: null as string | null,
}));

// The execFileSync wrapper: counts the finalizer's destructive git calls (one
// pass per lease is the R28-5 invariant) and fails a bounded number of
// `worktree` verbs so a partway-failed finalize can be staged. Everything
// else delegates — the fixtures are real repositories.
//
// 日本語
// execFileSync のラッパー: 後始末（finalizer）が行う破壊的な git 呼び出しの回数を数え（リース 1 件につき 1 回の処理、
// というのが R28-5 の不変条件）、`worktree` 系のコマンドを決まった回数だけ失敗させて、途中で失敗する
// 後始末を再現できるようにする。それ以外はすべて本物に委ねる。フィクスチャは本物のリポジトリである。
const execStub = vi.hoisted(() => ({
  worktreeRemoveCalls: [] as string[][],
  failWorktreeVerbs: 0,
}));

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    execFileSync: ((
      file: string,
      args: string[],
      options?: Parameters<typeof actual.execFileSync>[2],
    ) => {
      if (file === 'git' && Array.isArray(args) && args.includes('worktree')) {
        if (args.includes('remove')) execStub.worktreeRemoveCalls.push(args);
        if (execStub.failWorktreeVerbs > 0) {
          execStub.failWorktreeVerbs--;
          throw Object.assign(new Error('stubbed git failure'), {
            status: 1,
          });
        }
      }
      return actual.execFileSync(file, args, options as never);
    }) as typeof actual.execFileSync,
  };
});

// The mirror's warnings ride the safe stderr writer; spied here so a
// displacement or a skipped mirror is asserted LOUD, not merely non-fatal.
//
// 日本語
// ミラーの警告は安全な stderr 書き込み関数を通る。ここでスパイしておくことで、置き換え（displacement）や
// ミラーの省略が「致命的でない」だけでなく「声高に（警告付きで）」行われたことを検証できる。
const stdioSpy = vi.hoisted(() => ({ writeStderrLineSafe: vi.fn() }));

vi.mock('../utils/stdioHelpers.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../utils/stdioHelpers.js')>()),
  writeStderrLineSafe: stdioSpy.writeStderrLineSafe,
}));

// 【補足】node:fs の部分モック。fsMockState のスイッチが立っているときだけ特定の失敗や割り込みを起こし、
// それ以外は本物の関数をそのまま呼ぶ:
//   - writeFileSync: 新パスのリース書き込み直前に、旧パスへ他人のリースを仕込む（割り込みの再現）
//   - readdirSync: 指定ディレクトリの一覧取得を EACCES で失敗させる
//   - renameSync / rmSync: ミラーのリネームや削除を EPERM / EBUSY で失敗させる
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    writeFileSync: (
      path: PathOrFileDescriptor,
      data: string | NodeJS.ArrayBufferView,
      options?: WriteFileOptions,
    ) => {
      const plant = fsMockState.plantBeforeNewPathWrite;
      if (plant && String(path) === plant.newLeasePath) {
        fsMockState.plantBeforeNewPathWrite = null;
        actual.mkdirSync(plant.plantDir, { recursive: true });
        actual.writeFileSync(plant.plantPath, plant.plantContents);
        actual.utimesSync(plant.plantPath, plant.plantMtime, plant.plantMtime);
      }
      return actual.writeFileSync(path, data, options);
    },
    readdirSync: ((path: string) => {
      if (fsMockState.readdirFailureDir === path) {
        throw Object.assign(new Error('EACCES: permission denied'), {
          code: 'EACCES',
        });
      }
      return actual.readdirSync(path);
    }) as typeof actual.readdirSync,
    renameSync: ((oldPath: string, newPath: string) => {
      if (
        fsMockState.failMirrorRenameFrom !== null &&
        String(oldPath).startsWith(fsMockState.failMirrorRenameFrom)
      ) {
        throw Object.assign(new Error('EPERM: operation not permitted'), {
          code: 'EPERM',
        });
      }
      return actual.renameSync(oldPath, newPath);
    }) as typeof actual.renameSync,
    rmSync: ((
      path: Parameters<typeof actual.rmSync>[0],
      options?: Parameters<typeof actual.rmSync>[1],
    ) => {
      if (
        fsMockState.failRmOn !== null &&
        String(path).startsWith(fsMockState.failRmOn)
      ) {
        throw Object.assign(new Error('EBUSY: resource busy'), {
          code: 'EBUSY',
        });
      }
      return actual.rmSync(path, options);
    }) as typeof actual.rmSync,
  };
});

// 【補足】テストで作った一時ディレクトリを記録し、afterEach でまとめて削除する。
const roots: string[] = [];

// 【補足】QWEN_HOME を一時ディレクトリに向け、リース本体（~/.qwen 配下に置かれる）が実際のホームを汚さないようにする。
// vi.stubEnv で設定した環境変数は afterEach の vi.unstubAllEnvs() で元に戻る。
beforeEach(() => {
  const home = mkdtempSync(join(tmpdir(), 'review-lease-home-'));
  roots.push(home);
  vi.stubEnv('QWEN_HOME', home);
});

// 【補足】空コミットを 1 つ持つ本物の git リポジトリを一時ディレクトリに作るヘルパー。
function createRepository(): string {
  const root = mkdtempSync(join(tmpdir(), 'review-lease-'));
  roots.push(root);
  execFileSync('git', ['init', '-q', root]);
  execFileSync('git', ['-C', root, 'config', 'user.email', 'test@example.com']);
  execFileSync('git', ['-C', root, 'config', 'user.name', 'Test']);
  execFileSync('git', ['-C', root, 'commit', '--allow-empty', '-qm', 'init']);
  return root;
}

// 【補足】テスト間で状態が漏れないよう、モックのスイッチ・呼び出し記録・環境変数・一時ディレクトリをすべて元に戻す。
afterEach(() => {
  fsMockState.plantBeforeNewPathWrite = null;
  fsMockState.readdirFailureDir = null;
  fsMockState.failMirrorRenameFrom = null;
  fsMockState.failRmOn = null;
  execStub.worktreeRemoveCalls.length = 0;
  execStub.failWorktreeVerbs = 0;
  stdioSpy.writeStderrLineSafe.mockClear();
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

/** Write a lease at the pre-move path, optionally backdating its mtime. （移動前の旧パスにリースを書く。必要なら更新時刻 mtime を過去に戻す。） */
function writeLegacyLease(lease: ReviewWorktreeLease, mtime?: Date): string {
  const path = join(
    lease.repositoryRoot,
    '.qwen',
    'tmp',
    `qwen-review-lease-${lease.target}.json`,
  );
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(lease)}\n`);
  if (mtime) utimesSync(path, mtime, mtime);
  return path;
}

// 【補足】基本的な後始末（cleanupReviewWorktreeLeases）の挙動を検証するグループ。
// 後始末は「リースの所有者（sessionId + promptId）が一致し、パスがレビュー用一時ディレクトリ内で、
// ブランチ名が PR 番号と対応している」ものだけを削除する。誤って利用者の作業ツリーを消さないための多重チェック。
describe('review worktree leases', () => {
  // 【補足】リースを先に登録し、その後に作られたワークツリーとブランチも、後始末で削除されることを確認。
  // fetch-pr はリース取得 → ワークツリー作成の順に進むため、この順序でも保護（回収）対象になる必要がある。
  it('protects a worktree created after the lease is registered', () => {
    const root = createRepository();
    const worktree = join(root, '.qwen', 'tmp', 'review-pr-1');
    createReviewWorktreeLease({
      sessionId: 'session-a',
      promptId: 'prompt-parent',
      target: 'pr-1',
      repositoryRoot: root,
      worktreePath: worktree,
      branch: 'qwen-review/pr-1',
    });

    execFileSync('git', ['-C', root, 'branch', 'qwen-review/pr-1']);
    execFileSync('git', [
      '-C',
      root,
      'worktree',
      'add',
      '-q',
      worktree,
      'qwen-review/pr-1',
    ]);
    cleanupReviewWorktreeLeases({
      sessionId: 'session-a',
      promptId: 'prompt-parent',
      repositoryRoot: root,
    });

    expect(existsSync(worktree)).toBe(false);
    expect(
      execFileSync(
        'git',
        ['-C', root, 'branch', '--list', 'qwen-review/pr-1'],
        { encoding: 'utf8' },
      ).trim(),
    ).toBe('');
    expect(existsSync(reviewLeasePath(root, 'pr-1'))).toBe(false);
  });

  // 【補足】git にワークツリーとして登録されていない（ただのディレクトリの）場合も、ディレクトリ削除にフォールバックする。
  it('falls back to removing an unregistered worktree directory', () => {
    const root = createRepository();
    const worktree = join(root, '.qwen', 'tmp', 'review-pr-1');
    mkdirSync(worktree, { recursive: true });
    writeFileSync(join(worktree, 'marker'), 'remove');
    execFileSync('git', ['-C', root, 'branch', 'qwen-review/pr-1']);
    createReviewWorktreeLease({
      sessionId: 'session-a',
      promptId: 'prompt-parent',
      target: 'pr-1',
      repositoryRoot: root,
      worktreePath: worktree,
      branch: 'qwen-review/pr-1',
    });

    cleanupReviewWorktreeLeases({
      sessionId: 'session-a',
      promptId: 'prompt-parent',
      repositoryRoot: root,
    });

    expect(existsSync(worktree)).toBe(false);
    expect(
      execFileSync(
        'git',
        ['-C', root, 'branch', '--list', 'qwen-review/pr-1'],
        { encoding: 'utf8' },
      ).trim(),
    ).toBe('');
    expect(existsSync(reviewLeasePath(root, 'pr-1'))).toBe(false);
  });

  // 【補足】.git を隠して git 操作が失敗する状況を作る。ディレクトリは消せても、git 側の後片付け（prune 等）に
  // 失敗したらリースは残し、次回の後始末で再試行できるようにすることを確認。
  it('keeps the lease when fallback pruning fails', () => {
    const root = createRepository();
    const worktree = join(root, '.qwen', 'tmp', 'review-pr-1');
    mkdirSync(worktree, { recursive: true });
    execFileSync('git', ['-C', root, 'branch', 'qwen-review/pr-1']);
    createReviewWorktreeLease({
      sessionId: 'session-a',
      promptId: 'prompt-parent',
      target: 'pr-1',
      repositoryRoot: root,
      worktreePath: worktree,
      branch: 'qwen-review/pr-1',
    });
    renameSync(join(root, '.git'), join(root, '.git-hidden'));

    cleanupReviewWorktreeLeases({
      sessionId: 'session-a',
      promptId: 'prompt-parent',
      repositoryRoot: root,
    });

    expect(existsSync(worktree)).toBe(false);
    expect(existsSync(reviewLeasePath(root, 'pr-1'))).toBe(true);
  });

  // 【補足】session-a の後始末は session-a のリース（pr-1）だけを回収し、session-b のもの（pr-2）には触れないことを確認。
  it('removes only worktrees owned by the completed session', () => {
    const root = createRepository();
    const owned = join(root, '.qwen', 'tmp', 'review-pr-1');
    const other = join(root, '.qwen', 'tmp', 'review-pr-2');
    execFileSync('git', ['-C', root, 'branch', 'qwen-review/pr-1']);
    execFileSync('git', ['-C', root, 'branch', 'qwen-review/pr-2']);
    execFileSync('git', [
      '-C',
      root,
      'worktree',
      'add',
      '-q',
      owned,
      'qwen-review/pr-1',
    ]);
    execFileSync('git', [
      '-C',
      root,
      'worktree',
      'add',
      '-q',
      other,
      'qwen-review/pr-2',
    ]);

    createReviewWorktreeLease({
      sessionId: 'session-a',
      promptId: 'prompt-parent',
      target: 'pr-1',
      repositoryRoot: root,
      worktreePath: owned,
      branch: 'qwen-review/pr-1',
    });
    createReviewWorktreeLease({
      sessionId: 'session-b',
      promptId: 'prompt-parent',
      target: 'pr-2',
      repositoryRoot: root,
      worktreePath: other,
      branch: 'qwen-review/pr-2',
    });

    cleanupReviewWorktreeLeases({
      sessionId: 'session-a',
      promptId: 'prompt-parent',
      repositoryRoot: root,
    });

    expect(existsSync(owned)).toBe(false);
    expect(existsSync(other)).toBe(true);
    expect(
      execFileSync(
        'git',
        ['-C', root, 'branch', '--list', 'qwen-review/pr-1'],
        { encoding: 'utf8' },
      ).trim(),
    ).toBe('');
    expect(readFileSync(reviewLeasePath(root, 'pr-2'), 'utf8')).toContain(
      'session-b',
    );
  });

  // 【補足】子プロンプト（サブエージェント等）の終了時の後始末が、親プロンプトのリースを消さないことを確認。
  // promptId まで一致したときだけ回収する。
  it('does not let a child prompt clean up its parent review lease', () => {
    const root = createRepository();
    const worktree = join(root, '.qwen', 'tmp', 'review-pr-1');
    execFileSync('git', ['-C', root, 'branch', 'qwen-review/pr-1']);
    execFileSync('git', [
      '-C',
      root,
      'worktree',
      'add',
      '-q',
      worktree,
      'qwen-review/pr-1',
    ]);
    createReviewWorktreeLease({
      sessionId: 'session-a',
      promptId: 'prompt-parent',
      target: 'pr-1',
      repositoryRoot: root,
      worktreePath: worktree,
      branch: 'qwen-review/pr-1',
    });

    cleanupReviewWorktreeLeases({
      sessionId: 'session-a',
      promptId: 'prompt-child',
      repositoryRoot: root,
    });

    expect(existsSync(worktree)).toBe(true);
    expect(existsSync(reviewLeasePath(root, 'pr-1'))).toBe(true);
  });

  // 【補足】リースのワークツリーパスが .qwen/tmp の外を指していても、それは削除しない（リースも残す）。
  // 改ざんされたリースで任意ディレクトリを消させないための安全策。
  it('does not remove a path outside the review temp directory', () => {
    const root = createRepository();
    const outside = join(root, 'keep-me');
    mkdirSync(outside);
    writeFileSync(join(outside, 'marker'), 'keep');
    createReviewWorktreeLease({
      sessionId: 'session-a',
      promptId: 'prompt-parent',
      target: 'pr-1',
      repositoryRoot: root,
      worktreePath: outside,
      branch: 'qwen-review/pr-1',
    });

    cleanupReviewWorktreeLeases({
      sessionId: 'session-a',
      promptId: 'prompt-parent',
      repositoryRoot: root,
    });

    expect(readFileSync(join(outside, 'marker'), 'utf8')).toBe('keep');
    expect(existsSync(reviewLeasePath(root, 'pr-1'))).toBe(true);
  });

  // 【補足】ブランチ名が PR ターゲット（qwen-review/pr-1）と一致しないリースは無視する。
  // 利用者のブランチ（keep-me）が削除されるのを防ぐ。
  it('ignores a lease whose branch does not match its PR target', () => {
    const root = createRepository();
    const worktree = join(root, '.qwen', 'tmp', 'review-pr-1');
    execFileSync('git', ['-C', root, 'branch', 'keep-me']);
    execFileSync('git', [
      '-C',
      root,
      'worktree',
      'add',
      '-q',
      worktree,
      'keep-me',
    ]);
    createReviewWorktreeLease({
      sessionId: 'session-a',
      promptId: 'prompt-parent',
      target: 'pr-1',
      repositoryRoot: root,
      worktreePath: worktree,
      branch: 'keep-me',
    });

    cleanupReviewWorktreeLeases({
      sessionId: 'session-a',
      promptId: 'prompt-parent',
      repositoryRoot: root,
    });

    expect(existsSync(worktree)).toBe(true);
    expect(existsSync(reviewLeasePath(root, 'pr-1'))).toBe(true);
  });

  // 【補足】`../../../keep` のような不正なターゲット名からはリースのパスを作らない（パストラバーサル対策）。
  // 作成も削除も何もせず、.qwen/tmp すら作られないことを確認。
  it('does not derive lease paths from invalid targets', () => {
    const root = createRepository();
    const marker = join(root, 'keep.json');
    writeFileSync(marker, 'keep');

    createReviewWorktreeLease({
      sessionId: 'session-a',
      promptId: 'prompt-parent',
      target: '../../../keep',
      repositoryRoot: root,
      worktreePath: join(root, '.qwen', 'tmp', 'review-pr-1'),
      branch: 'qwen-review/pr-1',
    });
    clearReviewWorktreeLease(root, '../../../keep');

    expect(readFileSync(marker, 'utf8')).toBe('keep');
    expect(existsSync(join(root, '.qwen', 'tmp'))).toBe(false);
  });

  // 【補足】/review の明示的な後始末（clearReviewWorktreeLease）でリースを外すと、プロンプト終了時の自動後始末は
  // そのワークツリーとブランチに手を出さなくなることを確認（武装解除）。
  it('lets explicit review cleanup disarm the finalizer', () => {
    const root = createRepository();
    const worktree = join(root, '.qwen', 'tmp', 'review-pr-1');
    execFileSync('git', ['-C', root, 'branch', 'qwen-review/pr-1']);
    execFileSync('git', [
      '-C',
      root,
      'worktree',
      'add',
      '-q',
      worktree,
      'qwen-review/pr-1',
    ]);
    createReviewWorktreeLease({
      sessionId: 'session-a',
      promptId: 'prompt-parent',
      target: 'pr-1',
      repositoryRoot: root,
      worktreePath: worktree,
      branch: 'qwen-review/pr-1',
    });

    clearReviewWorktreeLease(root, 'pr-1');
    expect(existsSync(reviewLeasePath(root, 'pr-1'))).toBe(false);
    cleanupReviewWorktreeLeases({
      sessionId: 'session-a',
      promptId: 'prompt-parent',
      repositoryRoot: root,
    });

    expect(existsSync(worktree)).toBe(true);
    expect(
      execFileSync(
        'git',
        ['-C', root, 'branch', '--list', 'qwen-review/pr-1'],
        { encoding: 'utf8' },
      ).trim(),
    ).toContain('qwen-review/pr-1');
  });
});

// 【補足】リース本体をマウントされるディレクトリ（.qwen/tmp）の外へ移したことに関する挙動を検証するグループ。
describe('the move out of the mounted directory', () => {
  // 【補足】廃止された旧ディレクトリに仕込まれたリースは無視されることを確認。
  it('ignores a planted lease in the retired workspace directory', () => {
    const root = createRepository();
    const planted = join(
      root,
      '.qwen',
      'review-leases',
      'qwen-review-lease-pr-1.json',
    );
    mkdirSync(dirname(planted), { recursive: true });
    writeFileSync(
      planted,
      JSON.stringify({
        sessionId: 'foreign',
        promptId: 'foreign',
        target: 'pr-1',
        repositoryRoot: root,
        worktreePath: join(root, '.qwen', 'tmp', 'review-pr-1'),
        branch: 'qwen-review/pr-1',
        identity: 1,
      }),
    );

    expect(readReviewWorktreeLease(root, 'pr-1')).toBeNull();
    createReviewWorktreeLease({
      sessionId: 'current',
      promptId: 'current',
      target: 'pr-1',
      repositoryRoot: root,
      worktreePath: join(root, '.qwen', 'tmp', 'review-pr-1'),
      branch: 'qwen-review/pr-1',
    });

    expect(readReviewWorktreeLease(root, 'pr-1')?.sessionId).toBe('current');
    expect(JSON.parse(readFileSync(planted, 'utf8')).sessionId).toBe('foreign');
  });

  it('replaces the superseded legacy lease with the mirror, directory or not', () => {
    const root = createRepository();
    const legacy = (t: string) =>
      join(root, '.qwen', 'tmp', `qwen-review-lease-${t}.json`);
    mkdirSync(join(root, '.qwen', 'tmp'), { recursive: true });
    writeFileSync(legacy('pr-2'), '{}');
    // The wedge shape: a DIRECTORY where the old lease file was. A
    // non-recursive remove throws EISDIR out of acquisition, and nothing
    // else removes it — the sweep skips the lease shape and `rm -f` cannot
    // remove a directory — so every review of that PR used to fail on this
    // machine.
    //
    // 日本語
    // 詰まり（wedge）の形: 古いリースファイルがあった場所に「ディレクトリ」がある。再帰なしの削除は
    // 取得処理の中から EISDIR を投げ、ほかにそれを消すものもない（スイープはリースの形をしたものを飛ばし、
    // `rm -f` はディレクトリを消せない）。そのため以前は、このマシンではその PR のレビューが毎回失敗していた。
    mkdirSync(legacy('pr-1'), { recursive: true });

    createReviewWorktreeLease({
      sessionId: 's',
      promptId: 'p',
      target: 'pr-1',
      repositoryRoot: root,
      worktreePath: join(root, '.qwen', 'tmp', 'review-pr-1'),
      branch: 'qwen-review/pr-1',
    });

    // The wedge directory is gone, replaced by this session's mirror so
    // pre-move builds can see the lock.
    //
    // 日本語
    // 詰まりの原因だったディレクトリは消え、旧ビルドからもロックが見えるよう、このセッションのミラーに置き換わっている。
    const mirror = JSON.parse(readFileSync(legacy('pr-1'), 'utf8')) as {
      sessionId?: string;
    };
    expect(mirror.sessionId).toBe('s');
    // Scoped: another target's legacy lease is not this call's to touch.
    // 日本語
    // 範囲は限定される: 別ターゲットの旧リースは、この呼び出しが触るべきものではない。
    expect(readFileSync(legacy('pr-2'), 'utf8')).toBe('{}');
    // ...and the new one is written where nothing mounts.
    // 日本語
    // ……そして新しいリースは、何もマウントしない場所に書かれる。
    expect(existsSync(reviewLeasePath(root, 'pr-1'))).toBe(true);
  });

  it('clears loudly, never fatally, when the legacy delete is wedged (R32-4)', () => {
    // The legacy name is the one entry the clear path touches inside the
    // directory reviewed code can write, and it is deleted AFTER the trusted
    // lease is already released. `force` swallows ENOENT only: a mode-500
    // directory planted at that name throws EACCES, and an open handle on
    // Windows throws the same. Thrown, it leaves `runCleanup` — pinned by
    // its own tests as never throwing — reporting failure over a release
    // that succeeded, with every retry re-throwing.
    //
    // 日本語
    // 旧来の名前は、レビュー対象コードが書き込めるディレクトリの中で、削除処理が触る唯一のエントリであり、
    // 信頼できるリースがすでに解放された「後」に削除される。`force` が握りつぶすのは ENOENT だけで、
    // その名前に仕込まれたモード 500 のディレクトリは EACCES を投げ、Windows で開いたままのハンドルも同じものを投げる。
    // 例外が投げられると、それは `runCleanup`（自身のテストで「決して例外を投げない」と固定されている）から漏れ出し、
    // 成功した解放を失敗として報告し、再試行のたびに同じ例外が再び投げられる。
    const root = createRepository();
    const worktree = join(root, '.qwen', 'tmp', 'review-pr-1');
    createReviewWorktreeLease({
      sessionId: 'session-a',
      promptId: 'prompt-a',
      target: 'pr-1',
      repositoryRoot: root,
      worktreePath: worktree,
      branch: 'qwen-review/pr-1',
    });
    const trusted = reviewLeasePath(root, 'pr-1');
    const legacy = join(root, '.qwen', 'tmp', 'qwen-review-lease-pr-1.json');
    // The mirror the acquisition just wrote is what the wedge sits on. The
    // fs seam, not `chmod`: this suite runs as root in CI images, where mode
    // bits stop nothing.
    //
    // 日本語
    // 取得処理が書いたばかりのミラーが、詰まりの置かれる場所である。`chmod` ではなく fs の差し込み口（モック）を使う:
    // このテストスイートは CI イメージで root として動き、root ではモードビットが何も防がないからだ。
    expect(existsSync(legacy)).toBe(true);
    fsMockState.failRmOn = legacy;

    expect(() => clearReviewWorktreeLease(root, 'pr-1')).not.toThrow();

    // The order the finding is about: the trusted lease was released first,
    // so a throw here would have stranded the release half-reported.
    //
    // 日本語
    // この指摘が問題にしている順序: 信頼できるリースが先に解放されたので、ここで例外が出ていたら、
    // 解放が中途半端に報告されたまま取り残されていた。
    expect(existsSync(trusted)).toBe(false);
    expect(existsSync(legacy)).toBe(true);
    const warnings = stdioSpy.writeStderrLineSafe.mock.calls.map(([m]) => m);
    expect(
      warnings.some((m) => m.includes(legacy) && m.includes('EBUSY')),
    ).toBe(true);
  });
});

// 【補足】移動前の旧ビルドが旧パスに書いたリースファイルの扱いを検証するグループ。
// 旧パスはレビュー対象コードが書けるため、そこにあるファイルには一切の権限（ゲート判定への影響力）を与えない。
describe('a pre-move lease file at the legacy path (R30-7)', () => {
  it('carries no gate authority, whatever its mtime: acquisition proceeds, replaces it, and warns', () => {
    // The honored-read window was bounded by a cutoff pinned to the move's
    // landing date, so it covered only locks written BEFORE that date — a
    // population frozen at release, while every old build acquiring after
    // it wrote a fresh-mtime lease the bound declined to honor anyway. What
    // the arm still did was hand the mount a denial of service: the legacy
    // path is the one directory reviewed code can write, `utimes`
    // backdating is a syscall away, and an honored plant naming a foreign
    // session wedged the target for every later run until a human deleted
    // it. So the file below is maximally backdated AND foreign — and it
    // still blocks nothing. It is replaced by this session's mirror (the
    // thing pre-move builds read), and the displacement is loud, because
    // the one honest way to produce that file is a crash-interrupted old
    // build whose state the next sweep now treats as stale.
    //
    // 日本語
    // 尊重する読み取りの期間は、移動が取り込まれた日付に固定されたカットオフで区切られていたので、その日付「より前」に
    // 書かれたロックしか対象にならなかった。それはリリース時点で凍結された集団で、その後に取得を行う旧ビルドは
    // どれも新しい mtime のリースを書き、上限によっていずれにせよ尊重されなかった。それでもこの分岐がしていたことは、
    // マウントにサービス拒否（DoS）の手段を与えることだった: 旧パスはレビュー対象コードが書ける唯一のディレクトリで、
    // `utimes` による日付の巻き戻しはシステムコール 1 つで済み、尊重された仕込みファイルが他人のセッションを名乗れば、
    // 人が削除するまで以降のすべての実行でそのターゲットが詰まった。そこで下のファイルは最大限に過去日付で、しかも他人のもの
    // だが、それでも何も妨げない。このセッションのミラー（旧ビルドが読むもの）に置き換えられ、その置き換えは警告付きで
    // 行われる。なぜなら、そのファイルを正当に作る唯一の方法は、クラッシュで中断された旧ビルドであり、その状態は
    // 次回のスイープで古いもの（stale）として扱われるからだ。
    const root = createRepository();
    const worktreePath = join(root, '.qwen', 'tmp', 'review-pr-1');
    const legacy = writeLegacyLease(
      {
        sessionId: 'older-build-session',
        promptId: 'older-prompt',
        target: 'pr-1',
        repositoryRoot: root,
        worktreePath,
        branch: 'qwen-review/pr-1',
      },
      // Pre-move age buys nothing: no mtime grants mount-resident content
      // gate authority.
      //
      // 日本語
      // 移動前の古さでは何も得られない: どんな mtime でも、マウント内のコンテンツにゲートの権限は与えられない。
      new Date(0),
    );

    createReviewWorktreeLease({
      sessionId: 'newer-build-session',
      promptId: 'newer-prompt',
      target: 'pr-1',
      repositoryRoot: root,
      worktreePath,
      branch: 'qwen-review/pr-1',
    });

    // Acquisition proceeded and the new-path lease is this session's.
    // 日本語
    // 取得は進み、新パスのリースはこのセッションのものになっている。
    expect(readReviewWorktreeLease(root, 'pr-1')?.sessionId).toBe(
      'newer-build-session',
    );
    // The foreign file was REPLACED by the mirror, not honored.
    // 日本語
    // 他人のファイルは尊重されず、ミラーで「置き換えられた」。
    const mirror = JSON.parse(
      readFileSync(legacy, 'utf8'),
    ) as ReviewWorktreeLease;
    expect(mirror.sessionId).toBe('newer-build-session');
    // ...loudly, naming the file and the session it displaced.
    // 日本語
    // ……しかも声高に、そのファイルと置き換えたセッションを名指しして。
    const warnings = stdioSpy.writeStderrLineSafe.mock.calls.map(([m]) => m);
    expect(
      warnings.some(
        (m) => m.includes(legacy) && m.includes('older-build-session'),
      ),
    ).toBe(true);
  });

  it('neutralises the displaced session id before it reaches a terminal (R32-3)', () => {
    // The id is parsed out of a file in the one directory reviewed code can
    // write, and the warning interpolates it. Unneutralised, a newline in it
    // forges a second stderr line — a `::error::` workflow command of its
    // own under Actions — and a raw ESC is an SGR sequence that repaints the
    // rest of the operator's terminal.
    //
    // 日本語
    // この ID は、レビュー対象コードが書ける唯一のディレクトリにあるファイルから読み取られ、警告文に埋め込まれる。
    // 無害化しなければ、ID 中の改行が 2 行目の stderr 行を偽造し（GitHub Actions 上ではそれ自体が `::error::`
    // ワークフローコマンドになる）、生の ESC 文字は SGR シーケンス（端末の色・装飾の制御）となって
    // 操作者の端末の残りを塗り替えてしまう。
    const root = createRepository();
    const worktreePath = join(root, '.qwen', 'tmp', 'review-pr-1');
    const legacy = writeLegacyLease({
      sessionId: 'older-build-session\n::error::forged\u001b[31m\u202ereversed',
      promptId: 'older-prompt',
      target: 'pr-1',
      repositoryRoot: root,
      worktreePath,
      branch: 'qwen-review/pr-1',
    });

    createReviewWorktreeLease({
      sessionId: 'newer-build-session',
      promptId: 'newer-prompt',
      target: 'pr-1',
      repositoryRoot: root,
      worktreePath,
      branch: 'qwen-review/pr-1',
    });

    const warnings = stdioSpy.writeStderrLineSafe.mock.calls.map(([m]) => m);
    const displacement = warnings.find((m: string) => m.includes(legacy));
    expect(displacement).toBeDefined();
    // Every dangerous class the id carried is gone...
    // 日本語
    // ID に含まれていた危険な文字の種類はすべて消えている……
    expect(displacement).not.toContain('\n');
    expect(displacement).not.toContain('\r');
    expect(displacement).not.toContain('\u001b');
    expect(displacement).not.toContain('\u202e');
    // ...and no forged line stands on its own.
    // 日本語
    // ……偽造された行が単独で成立することもない。
    expect(displacement!.startsWith('::error::')).toBe(false);
    // ...while the warning still names the run it displaced, which is what
    // an operator recognises it by.
    //
    // 日本語
    // ……一方で警告は、置き換えた実行を名指ししている。操作者はそれでどの実行かを認識する。
    expect(displacement).toContain('older-build-session');
  });

  // 【補足】置き換えたセッション ID は長さが制限されることを確認（名前として表示するだけで、大量のデータを流し込ませない）。
  it('bounds the displaced session id — a name, not a payload (R32-3)', () => {
    const root = createRepository();
    const worktreePath = join(root, '.qwen', 'tmp', 'review-pr-1');
    const legacy = writeLegacyLease({
      sessionId: 'x'.repeat(5_000),
      promptId: 'older-prompt',
      target: 'pr-1',
      repositoryRoot: root,
      worktreePath,
      branch: 'qwen-review/pr-1',
    });

    createReviewWorktreeLease({
      sessionId: 'newer-build-session',
      promptId: 'newer-prompt',
      target: 'pr-1',
      repositoryRoot: root,
      worktreePath,
      branch: 'qwen-review/pr-1',
    });

    const displacement = stdioSpy.writeStderrLineSafe.mock.calls
      .map(([m]) => m as string)
      .find((m: string) => m.includes(legacy));
    expect(displacement).toBeDefined();
    expect(/x{200,}/.test(displacement!)).toBe(false);
    expect(displacement).toContain('…');
  });

  it('is invisible to the gate read — the found-at answer is the new path or nothing', () => {
    // fetch-pr's refusal message names `holder.path`; letting a legacy file
    // answer here both wedges the target on mount-resident content and
    // points recovery at a file the new build never wrote.
    //
    // 日本語
    // fetch-pr の拒否メッセージは `holder.path` を名指しする。ここで旧パスのファイルに答えさせると、マウント内の
    // コンテンツによってターゲットが詰まるうえ、新ビルドが書いたことのないファイルへ復旧を誘導してしまう。
    // 【補足】つまりゲート判定用の読み取り（誰がロックを持っているか）は新パスだけを見る。
    const root = createRepository();
    writeLegacyLease(
      {
        sessionId: 'session-a',
        promptId: 'prompt-a',
        target: 'pr-1',
        repositoryRoot: root,
        worktreePath: join(root, '.qwen', 'tmp', 'review-pr-1'),
        branch: 'qwen-review/pr-1',
      },
      new Date(0),
    );
    expect(readReviewWorktreeLeaseAt(root, 'pr-1')).toBeNull();
  });
});

// 【補足】1 リリース分の移行期間（新旧ビルドが混在しうる期間）の互換動作を検証するグループ。
describe('the one-release rollout window', () => {
  // 【補足】テスト用のリース取得パラメータ（session-a / prompt-a / pr-1）と、旧パス（ミラーの置き場所）を求めるヘルパー。
  const acquire = (root: string) => ({
    sessionId: 'session-a',
    promptId: 'prompt-a',
    target: 'pr-1',
    repositoryRoot: root,
    worktreePath: join(root, '.qwen', 'tmp', 'review-pr-1'),
    branch: 'qwen-review/pr-1',
  });
  const legacyPathFor = (root: string) =>
    join(root, '.qwen', 'tmp', 'qwen-review-lease-pr-1.json');

  it('mirrors the lease at the legacy path for pre-move builds', () => {
    // A build from before the move reads ONLY `.qwen/tmp`; without the mirror
    // it passes its own gate over this live lease for the whole rollout
    // window, and its cleanStale force-removes this session's worktree and
    // deletes its branch mid-run — #9205 in the mirrored direction, and
    // unannounced, because this session's rollback clears only the new path.
    //
    // 日本語
    // 移動前のビルドは `.qwen/tmp` だけを読む。ミラーが無ければ、移行期間の間ずっとこの有効なリースを無視して
    // 自身のゲートを通過し、その cleanStale（古いものの掃除）がこのセッションのワークツリーを強制削除し、
    // 実行中にブランチまで消してしまう。これは #9205 の逆向き版であり、しかも予告なしに起こる。
    // このセッションのロールバックは新パスしか消さないからだ。
    const root = createRepository();
    createReviewWorktreeLease(acquire(root));

    const mirror = JSON.parse(
      readFileSync(legacyPathFor(root), 'utf8'),
    ) as ReviewWorktreeLease;
    expect(mirror.sessionId).toBe('session-a');
    expect(mirror.promptId).toBe('prompt-a');
    expect(mirror.worktreePath).toBe(join(root, '.qwen', 'tmp', 'review-pr-1'));
  });

  it('the mirror is never fatal — not even when the rename AND the tmp cleanup both fail', () => {
    // Mount weather is not a verdict: the legacy path lives in the mounted
    // directory, so a rename failure there (a lock, EACCES) must not roll
    // back an acquisition that already won — and the tmp cleanup behind it
    // must not throw either, or the "never fatal" contract is broken one
    // failure deeper.
    //
    // 日本語
    // マウント先の不調は判定材料ではない: 旧パスはマウントされたディレクトリにあるので、そこでのリネーム失敗
    // （ロック、EACCES）で、すでに勝ち取った取得を巻き戻してはならない。その後ろにある一時ファイルの後始末も
    // 例外を投げてはならない。さもないと「決して致命的にしない」契約が、失敗 1 段深いところで破れてしまう。
    const root = createRepository();
    const legacy = legacyPathFor(root);
    writeLegacyLease(acquire(root)); // something stands at the name （その名前の場所に何かが存在する状態にする）
    fsMockState.failMirrorRenameFrom = legacy;
    fsMockState.failRmOn = legacy;

    expect(() => createReviewWorktreeLease(acquire(root))).not.toThrow();
    // The acquisition stands on the new path.
    // 日本語
    // 取得は新パス上で成立している。
    expect(readReviewWorktreeLease(root, 'pr-1')?.sessionId).toBe('session-a');
    // And the skip was announced, not silent.
    // 日本語
    // そしてミラーの省略は黙ってではなく、告知されている。
    expect(stdioSpy.writeStderrLineSafe).toHaveBeenCalledWith(
      expect.stringContaining('could not mirror'),
    );
  });

  it('displaces a foreign lease surfacing mid-acquisition — warned, never a back-out', () => {
    // A foreign lease landing at the legacy path between the new-path write
    // and the mirror used to back the whole acquisition out: the new-path
    // lease was released and the run failed, on the say-so of content
    // written INSIDE the mount — a plant could fail every acquisition of a
    // target forever. With the legacy path carrying no authority (R30-7)
    // the acquisition stands, the plant is replaced by this session's
    // mirror, and the displacement is warned about rather than silent.
    //
    // 日本語
    // 新パスへの書き込みとミラー書き込みの間に旧パスへ他人のリースが現れると、以前は取得全体を取り消していた:
    // 新パスのリースは解放され、実行は失敗した。それもマウント「内」に書かれたコンテンツの言い分によってだ。
    // 仕込みファイル 1 つで、あるターゲットの取得を永遠に失敗させ続けられた。旧パスが権限を持たなくなった今（R30-7）は
    // 取得は成立し、仕込みはこのセッションのミラーで置き換えられ、その置き換えは黙ってではなく警告される。
    const root = createRepository();
    const legacy = legacyPathFor(root);
    fsMockState.plantBeforeNewPathWrite = {
      newLeasePath: reviewLeasePath(root, 'pr-1'),
      plantDir: dirname(legacy),
      plantPath: legacy,
      plantContents: `${JSON.stringify({
        sessionId: 'older-build-session',
        promptId: 'older-prompt',
        target: 'pr-1',
        repositoryRoot: root,
        worktreePath: join(root, '.qwen', 'tmp', 'review-pr-1'),
        branch: 'qwen-review/pr-1',
      })}\n`,
      plantMtime: new Date(0),
    };

    createReviewWorktreeLease(acquire(root));

    // The acquisition STANDS: the new-path lease was not released.
    // 日本語
    // 取得は「成立している」: 新パスのリースは解放されていない。
    expect(readReviewWorktreeLease(root, 'pr-1')?.sessionId).toBe('session-a');
    // The plant was replaced by this session's mirror, with a warning
    // naming the displaced session.
    //
    // 日本語
    // 仕込みはこのセッションのミラーで置き換えられ、置き換えられたセッションを名指しする警告が出ている。
    const mirror = JSON.parse(
      readFileSync(legacy, 'utf8'),
    ) as ReviewWorktreeLease;
    expect(mirror.sessionId).toBe('session-a');
    const warnings = stdioSpy.writeStderrLineSafe.mock.calls.map(([m]) => m);
    expect(warnings.some((m) => m.includes('older-build-session'))).toBe(true);
  });

  it('refreshes this session’s own earlier mirror quietly', () => {
    // A re-fetch re-runs acquisition over its own mirror: nothing is
    // displaced, so nothing is announced — a warning on the routine path
    // would teach the operator to ignore the one that matters.
    //
    // 日本語
    // 再取得（re-fetch）は自分のミラーの上で取得をやり直す: 何も置き換えないので何も告知しない。
    // 日常的な経路で警告を出すと、操作者は本当に重要な警告まで無視するようになってしまう。
    const root = createRepository();
    createReviewWorktreeLease(acquire(root));
    stdioSpy.writeStderrLineSafe.mockClear();

    createReviewWorktreeLease(acquire(root));

    expect(readReviewWorktreeLease(root, 'pr-1')?.sessionId).toBe('session-a');
    expect(JSON.parse(readFileSync(legacyPathFor(root), 'utf8'))).toMatchObject(
      { sessionId: 'session-a' },
    );
    expect(stdioSpy.writeStderrLineSafe).not.toHaveBeenCalled();
  });

  // 【補足】旧パスに FIFO（名前付きパイプ）を仕込まれても処理が固まらないことを確認する。Windows には FIFO が無いので除外。
  it.skipIf(process.platform === 'win32')(
    'treats a FIFO planted at the legacy lease path as no lease instead of hanging',
    { timeout: 10_000 },
    () => {
      // `readFileSync` blocks in open(2) on a FIFO with no timeout. The gate
      // read never consults the legacy path at all (R30-7) — a FIFO there
      // cannot hang it — but the acquisition mirror must still REMOVE the
      // wedge rather than merely step around it: nothing else ever would,
      // and a name the mirror cannot take is a name every later run trips
      // on. The removal is readLease's lstat guard, reached through the
      // mirror's EEXIST arm.
      //
      // 日本語
      // `readFileSync` は FIFO に対して open(2) でタイムアウトなしにブロックする。ゲート用の読み取りは旧パスを
      // 一切参照しない（R30-7）ので、そこにある FIFO がそれを固めることはない。しかし取得時のミラー処理は、その詰まりを
      // 避けて通るだけでなく「削除」しなければならない: ほかに削除するものは無く、ミラーが取れない名前は、以降の
      // すべての実行がつまずく名前になるからだ。削除は readLease の lstat ガードが行い、ミラーの EEXIST 分岐から到達する。
      const root = createRepository();
      const legacy = legacyPathFor(root);
      mkdirSync(dirname(legacy), { recursive: true });
      execFileSync('mkfifo', [legacy]);

      expect(readReviewWorktreeLease(root, 'pr-1')).toBeNull();
      // Untouched by the read: the legacy path is never consulted, so the
      // plant wields no authority AND no hang.
      //
      // 日本語
      // 読み取りでは手つかず: 旧パスは一切参照されないので、仕込みは権限も、ハング（固まらせる力）も持たない。
      expect(existsSync(legacy)).toBe(true);

      createReviewWorktreeLease(acquire(root));
      expect(readReviewWorktreeLease(root, 'pr-1')?.sessionId).toBe(
        'session-a',
      );
      // The mirror holds the name as a plain file — the FIFO is gone.
      // 日本語
      // ミラーが通常ファイルとしてその名前を占めている。FIFO は消えた。
      expect(lstatSync(legacy).isFile()).toBe(true);
      expect(lstatSync(legacy).isFIFO()).toBe(false);
    },
  );

  it('clearReviewWorktreeLeaseIfOwned clears both paths of an owned lease, and no others', () => {
    // Ownership is proven on the NEW path alone: a legacy-only file is
    // mount-resident content and proves nothing, so it is left for the
    // workflow sweep rather than deleted on a matching session id read off
    // the writable surface.
    //
    // 日本語
    // 所有権は「新パスだけ」で証明される: 旧パスにしか無いファイルはマウント内のコンテンツであり何も証明しない。
    // よって、書き込み可能な面から読み取ったセッション ID が一致したからといって削除はせず、ワークフローのスイープに任せる。
    const root = createRepository();
    const legacy = legacyPathFor(root);
    createReviewWorktreeLease(acquire(root));
    expect(existsSync(legacy)).toBe(true);

    clearReviewWorktreeLeaseIfOwned(root, 'pr-1', {
      sessionId: 'session-a',
      promptId: 'prompt-a',
    });
    expect(readReviewWorktreeLease(root, 'pr-1')).toBeNull();
    expect(existsSync(legacy)).toBe(false);

    // Legacy-only: no new-path lease, nothing proven, nothing removed.
    // 日本語
    // 旧パスのみ: 新パスのリースが無いので何も証明されず、何も削除されない。
    const orphan = writeLegacyLease(
      {
        sessionId: 'session-a',
        promptId: 'prompt-a',
        target: 'pr-1',
        repositoryRoot: root,
        worktreePath: join(root, '.qwen', 'tmp', 'review-pr-1'),
        branch: 'qwen-review/pr-1',
      },
      new Date(0),
    );
    clearReviewWorktreeLeaseIfOwned(root, 'pr-1', {
      sessionId: 'session-a',
      promptId: 'prompt-a',
    });
    expect(existsSync(orphan)).toBe(true);
  });

  it("the finalizer sweep finalizes this session's own mirror at the pre-move path", () => {
    // The acquisition mirror is content-identical to the new-path lease, so
    // the sweep's twin check passes and the legacy copy is finalized
    // together with it — in ONE destructive pass (R28-5): an earlier shape
    // scanned both directories as independent actors and ran
    // `removeLeaseWorktree` twice per lease, the second pass operating on
    // the world the first had already destroyed.
    //
    // 日本語
    // 取得時のミラーは新パスのリースと内容が同一なので、スイープの「双子チェック」に合格し、旧パスの写しも
    // 一緒に後始末される。しかも破壊的な処理は 1 回だけ（R28-5）。以前の形では 2 つのディレクトリを独立した主体として
    // 走査し、リース 1 件につき `removeLeaseWorktree` を 2 回実行していた。2 回目は、1 回目がすでに破壊した後の状態に対して動いていた。
    const root = createRepository();
    const worktree = join(root, '.qwen', 'tmp', 'review-pr-1');
    execFileSync('git', ['-C', root, 'branch', 'qwen-review/pr-1']);
    execFileSync('git', [
      '-C',
      root,
      'worktree',
      'add',
      '-q',
      worktree,
      'qwen-review/pr-1',
    ]);
    createReviewWorktreeLease({
      sessionId: 'session-a',
      promptId: 'prompt-parent',
      target: 'pr-1',
      repositoryRoot: root,
      worktreePath: worktree,
      branch: 'qwen-review/pr-1',
    });
    const mirror = legacyPathFor(root);

    cleanupReviewWorktreeLeases({
      sessionId: 'session-a',
      promptId: 'prompt-parent',
      repositoryRoot: root,
    });

    expect(existsSync(worktree)).toBe(false);
    expect(existsSync(mirror)).toBe(false);
    expect(existsSync(reviewLeasePath(root, 'pr-1'))).toBe(false);
    expect(
      execFileSync(
        'git',
        ['-C', root, 'branch', '--list', 'qwen-review/pr-1'],
        { encoding: 'utf8' },
      ).trim(),
    ).toBe('');
    // One verdict per target: a single `worktree remove` for the lease, not
    // one per scan leg.
    //
    // 日本語
    // ターゲットごとに判定は 1 つ: リースに対する `worktree remove` は 1 回だけで、走査の経路ごとに 1 回ではない。
    expect(execStub.worktreeRemoveCalls).toHaveLength(1);
  });

  it('keeps the lease AND the mirror together when the destructive pass fails partway (R28-5)', () => {
    // The wedge the two-leg sweep produced: leg one removed the tree and
    // then failed a follow-up (a prune losing an index.lock race, a killed
    // git call), leg two succeeded against the emptied world and deleted
    // the trusted lease — leaving the mirror twinless and uncollectable.
    // One pass, one verdict: a partway failure keeps both files so the next
    // sweep retries the same target whole.
    //
    // 日本語
    // 2 経路のスイープが生んだ詰まり: 1 つ目の経路がツリーを削除した後の後続処理（index.lock の競合に負けた prune や、
    // kill された git 呼び出し）で失敗し、2 つ目の経路は空になった状態に対して成功して、信頼できるリースを削除した。
    // その結果ミラーは双子を失い、回収できなくなった。1 回の処理に 1 つの判定: 途中で失敗したら両方のファイルを残し、
    // 次回のスイープで同じターゲットを丸ごと再試行する。
    const root = createRepository();
    const worktree = join(root, '.qwen', 'tmp', 'review-pr-1');
    execFileSync('git', ['-C', root, 'branch', 'qwen-review/pr-1']);
    execFileSync('git', [
      '-C',
      root,
      'worktree',
      'add',
      '-q',
      worktree,
      'qwen-review/pr-1',
    ]);
    createReviewWorktreeLease({
      sessionId: 'session-a',
      promptId: 'prompt-parent',
      target: 'pr-1',
      repositoryRoot: root,
      worktreePath: worktree,
      branch: 'qwen-review/pr-1',
    });
    const mirror = legacyPathFor(root);
    // Fail the remove AND the fallback prune: the tree is rmSync'd away but
    // the pass reports failure — the destructive-but-false shape.
    //
    // 日本語
    // remove とフォールバックの prune の両方を失敗させる: ツリーは rmSync で消えるが、処理は失敗を報告する。
    // 「破壊はしたが結果は false」という形。
    execStub.failWorktreeVerbs = 2;

    cleanupReviewWorktreeLeases({
      sessionId: 'session-a',
      promptId: 'prompt-parent',
      repositoryRoot: root,
    });

    // The tree is gone, the branch survives — and BOTH lease files are kept
    // together for the retry.
    //
    // 日本語
    // ツリーは消え、ブランチは残る。そして両方のリースファイルが再試行のために一緒に残される。
    expect(existsSync(worktree)).toBe(false);
    expect(existsSync(reviewLeasePath(root, 'pr-1'))).toBe(true);
    expect(existsSync(mirror)).toBe(true);

    // The retry finalizes the pair: neither file is left behind alone.
    // 日本語
    // 再試行でペアが後始末される: どちらか一方のファイルだけが取り残されることはない。
    cleanupReviewWorktreeLeases({
      sessionId: 'session-a',
      promptId: 'prompt-parent',
      repositoryRoot: root,
    });
    expect(existsSync(reviewLeasePath(root, 'pr-1'))).toBe(false);
    expect(existsSync(mirror)).toBe(false);
    expect(
      execFileSync(
        'git',
        ['-C', root, 'branch', '--list', 'qwen-review/pr-1'],
        { encoding: 'utf8' },
      ).trim(),
    ).toBe('');
  });

  it('never even lists the mounted directory — the mirror is found by name, through the trusted lease', () => {
    // `.qwen/tmp` is the directory reviewed code owns: a chmod 000 (or a
    // stale handle) makes its readdirSync throw. The sweep reads only the
    // trusted directory and derives the twin by NAME, so the mounted side's
    // readability cannot decide what the finalizer reaches — an unreadable
    // `.qwen/tmp` used to degrade the legacy leg into skipping the mirror.
    //
    // 日本語
    // `.qwen/tmp` はレビュー対象コードが所有するディレクトリ: chmod 000（あるいは古くなったハンドル）でその readdirSync は
    // 例外を投げる。スイープは信頼できるディレクトリだけを読み、双子は「名前」から導出するので、マウント側の
    // 読み取り可否が後始末の到達範囲を決めることはない。以前は `.qwen/tmp` が読めないと、旧パス側の経路が
    // 縮退してミラーを飛ばしていた。
    const root = createRepository();
    const worktree = join(root, '.qwen', 'tmp', 'review-pr-1');
    execFileSync('git', ['-C', root, 'branch', 'qwen-review/pr-1']);
    execFileSync('git', [
      '-C',
      root,
      'worktree',
      'add',
      '-q',
      worktree,
      'qwen-review/pr-1',
    ]);
    createReviewWorktreeLease({
      sessionId: 'session-a',
      promptId: 'prompt-parent',
      target: 'pr-1',
      repositoryRoot: root,
      worktreePath: worktree,
      branch: 'qwen-review/pr-1',
    });
    const mirror = legacyPathFor(root);
    fsMockState.readdirFailureDir = join(root, '.qwen', 'tmp');

    cleanupReviewWorktreeLeases({
      sessionId: 'session-a',
      promptId: 'prompt-parent',
      repositoryRoot: root,
    });

    // Worktree, branch, trusted lease AND mirror — all finalized; the
    // mounted directory's unreadability decided nothing.
    //
    // 日本語
    // ワークツリー、ブランチ、信頼できるリース、そしてミラー。すべて後始末された。マウントされたディレクトリが
    // 読めないことは何も決めなかった。
    expect(existsSync(mirror)).toBe(false);
    expect(existsSync(worktree)).toBe(false);
    expect(existsSync(reviewLeasePath(root, 'pr-1'))).toBe(false);
    expect(
      execFileSync(
        'git',
        ['-C', root, 'branch', '--list', 'qwen-review/pr-1'],
        { encoding: 'utf8' },
      ).trim(),
    ).toBe('');
  });

  it("never acts on a planted legacy lease that copies the mirror's credentials", () => {
    // The mirror is READABLE inside the mounted directory, so reviewed code
    // can learn this session's sessionId/promptId from it and plant a lease
    // passing every ownership check — but naming a victim worktreePath.
    // Only content-equality with the new-path lease (outside the mount)
    // proves acquisition wrote a legacy lease, so the plant must be left
    // inert: the victim and its branch survive. The plant file itself is
    // left in place — ignoring it is enough, and acquisition overwrites it
    // with the real mirror if the target is ever genuinely taken.
    //
    // 日本語
    // ミラーはマウントされたディレクトリ内で「読める」ので、レビュー対象コードはそこからこのセッションの
    // sessionId/promptId を知り、所有権チェックをすべて通るリースを仕込める。ただし worktreePath には被害者の
    // ワークツリーを指定して。旧パスのリースを書いたのが取得処理であると証明できるのは、（マウント外にある）新パスの
    // リースと内容が一致することだけなので、仕込みは無害なまま放置されなければならない: 被害者とそのブランチは残る。
    // 仕込みファイル自体はその場に残す。無視すれば十分で、本当にそのターゲットが取得されれば取得処理が本物のミラーで上書きする。
    const root = createRepository();
    // The copy source: this session's genuine lease + mirror for pr-1.
    // 日本語
    // 写しの元: pr-1 に対するこのセッションの本物のリースとミラー。
    createReviewWorktreeLease({
      sessionId: 'session-a',
      promptId: 'prompt-parent',
      target: 'pr-1',
      repositoryRoot: root,
      worktreePath: join(root, '.qwen', 'tmp', 'review-pr-1'),
      branch: 'qwen-review/pr-1',
    });
    // The victim: another review tree under the same temp dir.
    // 日本語
    // 被害者: 同じ一時ディレクトリ配下にある別のレビュー用ツリー。
    const victim = join(root, '.qwen', 'tmp', 'review-pr-2');
    execFileSync('git', ['-C', root, 'branch', 'qwen-review/pr-2']);
    execFileSync('git', [
      '-C',
      root,
      'worktree',
      'add',
      '-q',
      victim,
      'qwen-review/pr-2',
    ]);
    const plant = writeLegacyLease({
      sessionId: 'session-a',
      promptId: 'prompt-parent',
      target: 'pr-2',
      repositoryRoot: root,
      worktreePath: victim,
      branch: 'qwen-review/pr-2',
    });

    cleanupReviewWorktreeLeases({
      sessionId: 'session-a',
      promptId: 'prompt-parent',
      repositoryRoot: root,
    });

    expect(existsSync(victim)).toBe(true);
    expect(
      execFileSync(
        'git',
        ['-C', root, 'branch', '--list', 'qwen-review/pr-2'],
        { encoding: 'utf8' },
      ).trim(),
    ).toContain('qwen-review/pr-2');
    expect(existsSync(plant)).toBe(true);
  });

  it("never acts on a doctored TWIN of this session's own mirror (same target)", () => {
    // The shape the field comparisons exist for: the plant is at the SAME
    // target's legacy path, with every credential field copied from the
    // mirror — only `worktreePath` redirected at a victim tree. The twin
    // lookup then finds the genuine new-path lease, and only the per-field
    // equality declines to act: drop the worktreePath comparison and this
    // run removes the victim and deletes the genuine branch.
    //
    // 日本語
    // フィールドごとの比較が存在する理由となる形: 仕込みは「同じ」ターゲットの旧パスにあり、資格情報のフィールドは
    // すべてミラーからコピーされ、`worktreePath` だけが被害者のツリーに向け直されている。双子の検索は本物の新パスの
    // リースを見つけてしまうので、実行を思いとどまらせるのはフィールドごとの一致判定だけだ: worktreePath の比較を
    // 外すと、この実行は被害者を削除し、本物のブランチまで消してしまう。
    const root = createRepository();
    createReviewWorktreeLease({
      sessionId: 'session-a',
      promptId: 'prompt-parent',
      target: 'pr-1',
      repositoryRoot: root,
      worktreePath: join(root, '.qwen', 'tmp', 'review-pr-1'),
      branch: 'qwen-review/pr-1',
    });
    // The victim the doctored mirror points at instead.
    // 日本語
    // 改ざんされたミラーが代わりに指している被害者。
    const victim = join(root, '.qwen', 'tmp', 'review-pr-2');
    execFileSync('git', ['-C', root, 'branch', 'qwen-review/pr-2']);
    execFileSync('git', [
      '-C',
      root,
      'worktree',
      'add',
      '-q',
      victim,
      'qwen-review/pr-2',
    ]);
    const genuine = readReviewWorktreeLease(root, 'pr-1');
    const doctored = writeLegacyLease({
      ...genuine!,
      worktreePath: victim,
    });

    cleanupReviewWorktreeLeases({
      sessionId: 'session-a',
      promptId: 'prompt-parent',
      repositoryRoot: root,
    });

    // The genuine lease's own finalization is the fixture's background and
    // not the assertion: the doctored path is never acted on, so the victim
    // tree and its branch survive — with the worktreePath comparison
    // dropped (the mutation), this run removes them.
    //
    // 日本語
    // 本物のリース自体の後始末はフィクスチャの背景であって検証対象ではない: 改ざんされたパスには一切手が出されないので、
    // 被害者のツリーとそのブランチは残る。worktreePath の比較を外す（ミューテーション）と、この実行はそれらを削除する。
    expect(existsSync(victim)).toBe(true);
    expect(
      execFileSync(
        'git',
        ['-C', root, 'branch', '--list', 'qwen-review/pr-2'],
        { encoding: 'utf8' },
      ).trim(),
    ).toContain('qwen-review/pr-2');
    expect(existsSync(doctored)).toBe(true);
  });
});

// 【補足】取得時に旧パス（マウントされるディレクトリ内）へ書くミラーの安全性を検証するグループ。
// 旧パスにはレビュー対象コードがシンボリックリンクやディレクトリを仕込めるため、それらを経由した書き込みや
// 取得失敗が起きないことを確認する。
describe('the acquisition mirror at the mounted legacy path', () => {
  const acquire = (root: string) => ({
    sessionId: 'session-a',
    promptId: 'prompt-a',
    target: 'pr-1',
    repositoryRoot: root,
    worktreePath: join(root, '.qwen', 'tmp', 'review-pr-1'),
    branch: 'qwen-review/pr-1',
  });
  const legacyPathFor = (root: string) =>
    join(root, '.qwen', 'tmp', 'qwen-review-lease-pr-1.json');

  it.skipIf(process.platform === 'win32')(
    'never writes through a symlink planted at the legacy path (R27-7)',
    () => {
      // The mirror's replacement write used to be a plain
      // `writeFileSync(legacy, …)` — `O_TRUNC` through whatever stands at
      // the path, so a planted link aimed a host-side write at a file
      // outside the mount. The write now rides a unique sibling plus
      // rename, which replaces the LINK and cannot reach its target.
      //
      // 日本語
      // ミラーの置き換え書き込みは以前は単純な `writeFileSync(legacy, …)` だった。つまりそのパスに何があろうと
      // `O_TRUNC` で書き込むので、仕込まれたリンクによってホスト側の書き込みがマウント外のファイルに向けられた。
      // 現在の書き込みは一意な名前の兄弟ファイル + リネームで行うので、置き換わるのは「リンク自体」で、リンク先には届かない。
      const root = createRepository();
      const legacy = legacyPathFor(root);
      mkdirSync(dirname(legacy), { recursive: true });
      const sentinel = join(root, 'sentinel.txt');
      writeFileSync(sentinel, 'ORIGINAL');
      symlinkSync(sentinel, legacy);

      createReviewWorktreeLease(acquire(root));

      expect(readFileSync(sentinel, 'utf8')).toBe('ORIGINAL');
      // The name now holds this session's mirror as a plain file: the link
      // itself was replaced.
      //
      // 日本語
      // その名前には今、このセッションのミラーが通常ファイルとして置かれている: リンク自体が置き換えられた。
      const stat = lstatSync(legacy);
      expect(stat.isSymbolicLink()).toBe(false);
      expect(stat.isFile()).toBe(true);
      expect(JSON.parse(readFileSync(legacy, 'utf8'))).toMatchObject({
        sessionId: 'session-a',
      });
    },
  );

  // 【補足】arePermissionBitsEnforced() は、パーミッションが実際に効く環境か（root でないか等）を判定するテスト用ヘルパー。
  // 効かない環境ではこのテストの前提が成り立たないので skipIf で飛ばす。
  it.skipIf(!arePermissionBitsEnforced())(
    'skips the mirror with a warning when the planted symlink cannot be removed — never through it (R30-8)',
    () => {
      // The read-side guard's rmSync fails here (the parent is read-only),
      // and the wedge cannot be removed — but the lease JSON must still not
      // be written THROUGH the link. The acquisition itself stands: the
      // mirror is advisory, and a fatal one fails the whole review on
      // mount weather (R29-5).
      //
      // 日本語
      // ここでは読み取り側ガードの rmSync が失敗し（親ディレクトリが読み取り専用）、詰まりは取り除けない。それでも
      // リースの JSON がリンク「経由」で書かれてはならない。取得自体は成立する: ミラーは参考情報にすぎず、
      // ミラーを致命的にすると、マウント先の不調だけでレビュー全体が失敗してしまう（R29-5）。
      const root = createRepository();
      const legacy = legacyPathFor(root);
      mkdirSync(dirname(legacy), { recursive: true });
      const sentinel = join(root, 'sentinel.txt');
      writeFileSync(sentinel, 'ORIGINAL');
      symlinkSync(sentinel, legacy);
      chmodSync(dirname(legacy), 0o500);
      try {
        createReviewWorktreeLease(acquire(root));

        expect(readFileSync(sentinel, 'utf8')).toBe('ORIGINAL');
        expect(lstatSync(legacy).isSymbolicLink()).toBe(true);
        expect(existsSync(reviewLeasePath(root, 'pr-1'))).toBe(true);
        const warnings = stdioSpy.writeStderrLineSafe.mock.calls.map(
          ([m]) => m,
        );
        expect(warnings.some((m) => m.includes(legacy))).toBe(true);
      } finally {
        chmodSync(dirname(legacy), 0o755);
      }
    },
  );

  it.skipIf(!arePermissionBitsEnforced())(
    'treats an un-removable DIRECTORY at the legacy name as a skipped mirror, not a failed acquisition (R29-5)',
    () => {
      // The wedge shape: a directory where the lease file was, in a parent
      // this process may not write — readLease's self-heal rmSync throws
      // EACCES, and the mirror's old plain write then threw EISDIR out of
      // acquisition AFTER the new-path lock was won, and the rollback's own
      // clear threw too. Mount weather must not abort an acquisition the
      // trusted path already decided.
      //
      // 日本語
      // 詰まりの形: このプロセスが書き込めない親の中で、リースファイルがあった場所にディレクトリがある。readLease の
      // 自己修復の rmSync は EACCES を投げ、ミラーの以前の単純な書き込みは、新パスのロックを勝ち取った「後」に取得処理から
      // EISDIR を投げ、さらにロールバック自身の削除も例外を投げた。信頼できるパスがすでに決めた取得を、マウント先の不調で中止してはならない。
      const root = createRepository();
      const legacy = legacyPathFor(root);
      mkdirSync(legacy, { recursive: true });
      writeFileSync(join(legacy, 'x'), 'x');
      chmodSync(dirname(legacy), 0o500);
      try {
        createReviewWorktreeLease(acquire(root));

        expect(existsSync(reviewLeasePath(root, 'pr-1'))).toBe(true);
        expect(readReviewWorktreeLease(root, 'pr-1')?.sessionId).toBe(
          'session-a',
        );
        const warnings = stdioSpy.writeStderrLineSafe.mock.calls.map(
          ([m]) => m,
        );
        expect(warnings.some((m) => m.includes(legacy))).toBe(true);
      } finally {
        chmodSync(dirname(legacy), 0o755);
      }
    },
  );

  it('heals a writable DIRECTORY at the legacy name by replacing it', () => {
    // The reachable wedge: readLease's guard removes the directory, and the
    // rename lands the mirror at the now-free name — the behavior the
    // 'replaces the superseded legacy lease' case pins from the other side.
    //
    // 日本語
    // 到達可能な詰まり: readLease のガードがディレクトリを削除し、リネームで空いた名前にミラーが置かれる。
    // これは 'replaces the superseded legacy lease' のケースが反対側から固定している挙動である。
    const root = createRepository();
    const legacy = legacyPathFor(root);
    mkdirSync(legacy, { recursive: true });

    createReviewWorktreeLease(acquire(root));

    expect(lstatSync(legacy).isFile()).toBe(true);
    expect(JSON.parse(readFileSync(legacy, 'utf8'))).toMatchObject({
      sessionId: 'session-a',
    });
  });
});

// 【補足】レビューの中から別のレビューを起動した「入れ子」構成での、リースの置き場所を検証するグループ。
describe('the nested review geometry (R27-6)', () => {
  it('re-roots the trusted lease directory outside an enclosing review temp dir', () => {
    // A review launched from inside another review's worktree has its
    // repositoryRoot INSIDE the outer mount: leases placed relative to it
    // would sit in the writable surface the move out of `.qwen/tmp` exists
    // to escape. The trusted state lands beside the OUTERMOST review temp
    // dir instead — which is also the right lock scope, since every nested
    // layer shares the outermost repository's common git dir.
    //
    // 日本語
    // 別のレビューのワークツリー内から起動されたレビューは、repositoryRoot が外側のマウントの「中」にある。
    // それを基準にリースを置くと、`.qwen/tmp` からの移動が逃れようとした書き込み可能な面に置かれてしまう。
    // そこで信頼できる状態は「最も外側」のレビュー用一時ディレクトリの隣に置かれる。入れ子のどの層も
    // 最も外側のリポジトリの共通 git ディレクトリを共有するので、これはロックの範囲としても正しい。
    const outer = createRepository();
    const innerRoot = join(outer, '.qwen', 'tmp', 'review-pr-9');
    mkdirSync(innerRoot, { recursive: true });

    createReviewWorktreeLease({
      sessionId: 'session-a',
      promptId: 'prompt-a',
      target: 'pr-1',
      repositoryRoot: innerRoot,
      worktreePath: join(innerRoot, '.qwen', 'tmp', 'review-pr-1'),
      branch: 'qwen-review/pr-1',
    });

    expect(existsSync(reviewLeasePath(outer, 'pr-1'))).toBe(true);
    expect(
      existsSync(
        join(
          innerRoot,
          '.qwen',
          'review-leases',
          'qwen-review-lease-pr-1.json',
        ),
      ),
    ).toBe(false);
    // Reads resolve to the same re-rooted location...
    // 日本語
    // 読み取りも同じ付け替え後の場所を参照する……
    expect(readReviewWorktreeLease(innerRoot, 'pr-1')?.sessionId).toBe(
      'session-a',
    );
    // ...while the pre-move mirror still lands where pre-move builds read:
    // the inner root's own `.qwen/tmp` — advisory content, never authority.
    //
    // 日本語
    // ……一方、移動前の形式のミラーは、引き続き旧ビルドが読む場所に置かれる: 内側のルート自身の `.qwen/tmp`。
    // 参考情報のコンテンツであり、決して権限にはならない。
    expect(
      existsSync(
        join(innerRoot, '.qwen', 'tmp', 'qwen-review-lease-pr-1.json'),
      ),
    ).toBe(true);
  });
});

// 【補足】readReviewWorktreeLeaseAt（リースと「それが見つかったパス」を返す）の検証。
// fetch-pr が「誰がロックを持っているか」を表示するときに使うため、旧パスを答えてはならない。
describe('readReviewWorktreeLeaseAt', () => {
  const acquire = (root: string) => ({
    sessionId: 'session-a',
    promptId: 'prompt-a',
    target: 'pr-1',
    repositoryRoot: root,
    worktreePath: join(root, '.qwen', 'tmp', 'review-pr-1'),
    branch: 'qwen-review/pr-1',
  });

  // 【補足】このビルドで取得したリースなら、新パス（信頼できる場所）が答えとして返る。
  it('names the new path for a lease acquired by this build', () => {
    const root = createRepository();
    createReviewWorktreeLease(acquire(root));
    const found = readReviewWorktreeLeaseAt(root, 'pr-1');
    expect(found?.lease.sessionId).toBe('session-a');
    expect(found?.path).toBe(reviewLeasePath(root, 'pr-1'));
  });

  it('answers nothing for a legacy-only file, however it is stamped (R30-7)', () => {
    // The pre-move path is never the found-at answer: a recovery
    // instruction naming it would point the operator at mount-resident
    // content this build treats as residue, not as the lock.
    //
    // 日本語
    // 移動前のパスが「見つかった場所」として答えになることは決してない: それを名指しする復旧手順は、このビルドが
    // ロックではなく残骸として扱う、マウント内のコンテンツへ操作者を誘導してしまうからだ。
    const root = createRepository();
    writeLegacyLease(acquire(root), new Date(0));
    expect(readReviewWorktreeLeaseAt(root, 'pr-1')).toBeNull();
  });
});

// 【補足】readReviewWorktreeLease（リースの内容を読む）の基本動作の検証。
describe('readReviewWorktreeLease', () => {
  // 【補足】書いたリースの全フィールドが読み戻せることを確認。
  it('returns the lease createReviewWorktreeLease wrote', () => {
    const root = createRepository();
    createReviewWorktreeLease({
      sessionId: 'session-a',
      promptId: 'prompt-parent',
      target: 'pr-1',
      repositoryRoot: root,
      worktreePath: join(root, '.qwen', 'tmp', 'review-pr-1'),
      branch: 'qwen-review/pr-1',
    });

    const lease = readReviewWorktreeLease(root, 'pr-1');
    expect(lease?.sessionId).toBe('session-a');
    expect(lease?.promptId).toBe('prompt-parent');
    expect(lease?.worktreePath).toBe(join(root, '.qwen', 'tmp', 'review-pr-1'));
    expect(reviewLeasePath(root, 'pr-1').startsWith(root + sep)).toBe(false);
    expect(
      reviewLeasePath(root, 'pr-1').startsWith(
        join(process.env['QWEN_HOME']!, 'review-state') + sep,
      ),
    ).toBe(true);
  });

  // 【補足】リースが無い場合や、pr-<番号> 形式でない不正なターゲットでは null を返す。
  it('returns null for a missing lease and for non-PR targets', () => {
    const root = createRepository();
    expect(readReviewWorktreeLease(root, 'pr-1')).toBeNull();
    expect(readReviewWorktreeLease(root, '../../evil')).toBeNull();
    expect(readReviewWorktreeLease(root, 'local')).toBeNull();
  });
});

// 【補足】リース取得がアトミック（不可分）であることを検証するグループ。#9205 は、同じ PR を 2 セッションが同時に
// レビューして互いのワークツリーを消し合った不具合。後から来た側は先着のリースを上書きしてはならない。
describe('lease acquisition is atomic (#9205)', () => {
  const leaseParams = (
    root: string,
    over: Partial<Parameters<typeof createReviewWorktreeLease>[0]> = {},
  ) => ({
    sessionId: 'session-a',
    promptId: 'prompt-a',
    target: 'pr-1',
    repositoryRoot: root,
    worktreePath: join(root, '.qwen', 'tmp', 'review-pr-1'),
    branch: 'qwen-review/pr-1',
    ...over,
  });

  it('refuses to overwrite a lease another session acquired first', () => {
    // Two concurrent fetch-prs can both pass the gate's read; the second
    // writer must not clobber the winner's lease, or the loser's rollback
    // then deletes a lock it never owned.
    //
    // 日本語
    // 2 つの fetch-pr が同時に動くと、両方ともゲートの読み取りを通過しうる。2 番目の書き込み側は勝者のリースを
    // 上書きしてはならない。さもないと敗者のロールバックが、自分が持ってもいないロックを削除してしまう。
    const root = createRepository();
    createReviewWorktreeLease(leaseParams(root));

    expect(() =>
      createReviewWorktreeLease(
        leaseParams(root, { sessionId: 'session-b', promptId: 'prompt-b' }),
      ),
    ).toThrow(/session-a/);

    const lease = readReviewWorktreeLease(root, 'pr-1');
    expect(lease?.sessionId).toBe('session-a');
    expect(lease?.promptId).toBe('prompt-a');
  });

  it('lets the owning session refresh its own lease on a re-fetch', () => {
    // Ownership is per session, not per prompt: a drift restart rewrites
    // its own lease with the new prompt id.
    //
    // 日本語
    // 所有権はプロンプト単位ではなくセッション単位: ドリフトによる再起動は、新しいプロンプト ID で自分のリースを書き直す。
    const root = createRepository();
    createReviewWorktreeLease(leaseParams(root));
    createReviewWorktreeLease(leaseParams(root, { promptId: 'prompt-b' }));
    expect(readReviewWorktreeLease(root, 'pr-1')?.promptId).toBe('prompt-b');
  });

  it('carries the run identity in the lease CONTENT across same-session refreshes', () => {
    // The review pipeline keys the base-tree trust file's run identity on
    // this value: a resumed run re-acquires here, and a moved identity
    // rotates the trust state and discards the standing base tree.
    //
    // It lives in the content because the earlier carrier — the file's mtime,
    // restored through `utimesSync` on every refresh — could not survive its
    // own arithmetic: the restore floors sub-millisecond precision, so the
    // SECOND refresh of a run drifted past the trust store's 1 ms tolerance
    // and rotated a live run's state. Hence the loop: one refresh could not
    // see it.
    //
    // 日本語
    // レビューのパイプラインは、ベースツリー信頼ファイルの実行 ID（run identity）をこの値をキーにしている。再開された
    // 実行はここで再取得を行い、ID が変わると信頼状態がローテーションされ、既存のベースツリーは破棄される。
    //
    // 値を内容（content）に持たせているのは、以前の運び手（毎回のリフレッシュで `utimesSync` によって復元していた
    // ファイルの mtime）が自身の計算に耐えられなかったからだ: 復元でミリ秒未満の精度が切り捨てられるため、1 つの実行の
    // 「2 回目」のリフレッシュで信頼ストアの許容誤差 1 ms を超えてずれ、実行中の状態がローテーションされてしまった。
    // だからループで確認している: リフレッシュ 1 回だけでは検出できなかった。
    const root = createRepository();
    createReviewWorktreeLease(leaseParams(root));
    const first = readReviewWorktreeLease(root, 'pr-1')?.identity;
    expect(typeof first).toBe('number');
    for (let i = 0; i < 8; i++) {
      createReviewWorktreeLease(leaseParams(root, { promptId: `prompt-${i}` }));
      const now = readReviewWorktreeLease(root, 'pr-1');
      expect(now?.promptId).toBe(`prompt-${i}`);
      expect(now?.identity).toBe(first); // exactly, not within a tolerance （許容誤差内ではなく完全一致）
    }
  });

  it("mints a FRESH identity on the heal arm, never the standing file's", () => {
    // The heal arm rewrites a lease that did not parse, so the standing
    // file's owner, session and target were never verified. The mtime
    // carrier donated that file's timestamp to this run regardless, which
    // made an unrelated earlier run's base-tree trust state ADOPTED instead
    // of rotated — its pinned merge base and its recorded trees inherited by
    // a run that had nothing to do with it. A fresh mint rotates, which
    // loses a base tree rather than trusting one.
    //
    // 日本語
    // 修復（heal）分岐は、解析できなかったリースを書き直すので、既存ファイルの所有者・セッション・ターゲットは一度も
    // 検証されていない。mtime という運び手は、それでもそのファイルのタイムスタンプをこの実行に譲り渡していたため、
    // 無関係な以前の実行のベースツリー信頼状態がローテーションされずに「引き継がれ」、固定されたマージベースや記録済みの
    // ツリーが、それと何の関係もない実行に継承されてしまった。新しく発行すればローテーションされる。それはベースツリーを
    // 失うことにはなるが、信頼してしまうよりはよい。
    const root = createRepository();
    createReviewWorktreeLease(leaseParams(root));
    const path = reviewLeasePath(root, 'pr-1');
    const before = readReviewWorktreeLease(root, 'pr-1')?.identity;
    writeFileSync(path, '{ torn'); // the crash window: not parseable （クラッシュの窓: 解析できない状態）
    createReviewWorktreeLease(leaseParams(root, { promptId: 'prompt-b' }));
    const after = readReviewWorktreeLease(root, 'pr-1');
    expect(after?.promptId).toBe('prompt-b');
    expect(after?.identity).not.toBe(before);
  });

  it('records the merge base even when the base fetch FAILED (R3-5)', () => {
    // The anchor has to belong to the capture that owns the plan. Skipping
    // the record on a failed base fetch left a PREVIOUS round's value
    // standing in the lease — and the anchor then AUTHENTICATED a plan the
    // mount had rewritten back to that stale sha, so the run reused and
    // certified a base tree at a commit that was not this round's base at
    // all. Whether a stale fetch makes the sha untrustworthy is
    // `base-tree`'s to judge, from the ruling recorded beside the anchor (see
    // the R5-7 case); it is not a reason to leave the anchor pointing at
    // someone else's round.
    //
    // 日本語
    // アンカー（ホスト側に記録したマージベース SHA）は、プランを所有する取り込み（capture）に属していなければならない。
    // ベースの fetch が失敗したときに記録を飛ばすと、「前の」ラウンドの値がリースに残ったままになる。そしてアンカーは、
    // マウント側でその古い SHA に書き戻されたプランを「認証」してしまい、実行は今回のラウンドのベースでも何でもない
    // コミットのベースツリーを再利用し、お墨付きを与えた。古い fetch で SHA が信頼できなくなるかどうかは、アンカーの隣に
    // 記録された判定をもとに `base-tree` が判断すべきこと（R5-7 のケース参照）で、アンカーに他人のラウンドを
    // 指させたままにしてよい理由にはならない。
    const root = createRepository();
    createReviewWorktreeLease(leaseParams(root));
    recordReviewWorktreeLeaseMergeBase(root, 'pr-1', 'a'.repeat(40));
    const first = readReviewWorktreeLease(root, 'pr-1')?.identity;

    // Round 2 re-captures after a rebase; its base fetch fails, and it
    // resolves a different (possibly stale) sha. The lease must follow it.
    //
    // 日本語
    // ラウンド 2 はリベース後に再取り込みする。ベースの fetch は失敗し、別の（古いかもしれない）SHA に解決する。リースはそれに追従しなければならない。
    createReviewWorktreeLease(leaseParams(root, { promptId: 'prompt-b' }));
    recordReviewWorktreeLeaseMergeBase(root, 'pr-1', 'b'.repeat(40));

    const after = readReviewWorktreeLease(root, 'pr-1');
    expect(after?.mergeBaseSha).toBe('b'.repeat(40));
    // A MOVED base rotates, and the rotation survives the refresh having
    // dropped the anchor — see the R4-9 case for why it is dropped.
    //
    // 日本語
    // ベースが「動いた」のでローテーションされ、そのローテーションはリフレッシュでアンカーが落とされても失われない。
    // 落とされる理由は R4-9 のケースを参照。
    expect(after?.identity).not.toBe(first);
  });

  it('reclaims the base-tree trust state from the FINALIZER too (R3-9)', () => {
    // A session that ends through `cleanupReviewWorktreeLeases` never passes
    // through `clearReviewWorktreeLease`, so the reclaim on that path alone
    // left a ~9 MB file per plan path behind forever.
    //
    // 日本語
    // `cleanupReviewWorktreeLeases` を通って終了するセッションは `clearReviewWorktreeLease` を一度も通らないので、
    // 回収をその経路だけで行っていると、プランのパスごとに約 9 MB のファイルが永遠に残ってしまった。
    const root = createRepository();
    const worktree = join(root, '.qwen', 'tmp', 'review-pr-1');
    execFileSync('git', [
      '-C',
      root,
      'worktree',
      'add',
      '-q',
      '--detach',
      worktree,
      'HEAD',
    ]);
    createReviewWorktreeLease({
      sessionId: 'session-a',
      promptId: 'prompt-a',
      target: 'pr-1',
      repositoryRoot: root,
      worktreePath: worktree,
      branch: 'qwen-review/pr-1',
    });
    const trustDir = join(
      dirname(reviewLeasePath(root, 'pr-1')),
      'base-tree',
      'pr-1',
    );
    mkdirSync(trustDir, { recursive: true });
    writeFileSync(join(trustDir, 'deadbeefdeadbeef.json'), '{"identity":1}');

    cleanupReviewWorktreeLeases({
      sessionId: 'session-a',
      promptId: 'prompt-a',
      repositoryRoot: root,
    });

    expect(readReviewWorktreeLease(root, 'pr-1')).toBeNull(); // it finalized （後始末が完了した）
    expect(existsSync(trustDir)).toBe(false);
  });

  it("refuses to write the merge base over ANOTHER session's lease (R3-11)", () => {
    // A capture that lost the acquisition race, or one still running after an
    // operator handed the target to a new session, would otherwise write its
    // merge base — and a fresh identity — over the lease the live review is
    // keyed on, rotating that review's trust state and sweeping the base tree
    // it is mid-A/B in.
    //
    // 日本語
    // 取得競争に負けた取り込みや、操作者がターゲットを新しいセッションに引き渡した後もまだ動いている取り込みは、
    // そうしなければ、実行中のレビューがキーにしているリースの上に自分のマージベース（と新しい ID）を書き込み、
    // そのレビューの信頼状態をローテーションさせ、A/B 検証の途中にあるベースツリーを掃除してしまう。
    const root = createRepository();
    createReviewWorktreeLease(leaseParams(root)); // session-a holds it （session-a が保持している）
    const before = readReviewWorktreeLease(root, 'pr-1');

    recordReviewWorktreeLeaseMergeBase(root, 'pr-1', 'f'.repeat(40), 'other');

    const after = readReviewWorktreeLease(root, 'pr-1');
    expect(after?.mergeBaseSha).toBeUndefined();
    expect(after?.identity).toBe(before?.identity);

    // The owner's own write lands.
    // 日本語
    // 所有者自身の書き込みは反映される。
    recordReviewWorktreeLeaseMergeBase(
      root,
      'pr-1',
      'f'.repeat(40),
      before!.sessionId,
    );
    expect(readReviewWorktreeLease(root, 'pr-1')?.mergeBaseSha).toBe(
      'f'.repeat(40),
    );
  });

  it('never leaves a torn lease for the lock-free reader (R3-10)', () => {
    // `base-tree`'s `runIdentity` reads this file with no lock on every ask,
    // and every reader treats a torn lease as NO lease — which makes that ask
    // refuse and costs the review its A/B for that shard. Every writer here
    // publishes by rename, so a reader sees the old file or the new one.
    //
    // 日本語
    // `base-tree` の `runIdentity` は、問い合わせのたびにロックなしでこのファイルを読む。そしてどの読み手も、
    // 書きかけ（torn）のリースを「リース無し」として扱う。その結果その問い合わせは拒否され、レビューはそのシャードの
    // A/B 検証を失う。ここでの書き込み側はすべてリネームで公開するので、読み手には古いファイルか新しいファイルのどちらかが見える。
    const root = createRepository();
    createReviewWorktreeLease(leaseParams(root));
    const path = reviewLeasePath(root, 'pr-1');
    const seen: Array<string | undefined> = [];
    // The refresh and the merge-base write are the two in-place writers this
    // diff adds a lock-free reader to; read between every one of them.
    //
    // 日本語
    // リフレッシュとマージベースの書き込みは、この差分がロックなしの読み手を加えた 2 つのその場書き込み側である。
    // そのすべての間で読み取りを行う。
    for (let i = 0; i < 6; i++) {
      createReviewWorktreeLease(leaseParams(root, { promptId: `p-${i}` }));
      seen.push(readReviewWorktreeLease(root, 'pr-1')?.promptId);
      recordReviewWorktreeLeaseMergeBase(
        root,
        'pr-1',
        `${i}`.repeat(40),
        'session-a',
      );
      seen.push(readReviewWorktreeLease(root, 'pr-1')?.promptId);
    }
    // Never a torn read, and never a leftover tmp file for a sweep to meet.
    // 日本語
    // 書きかけを読むことは決してなく、スイープが出くわす一時ファイルが残ることもない。
    expect(seen.every((v) => typeof v === 'string')).toBe(true);
    expect(
      readdirSync(dirname(path)).filter((f) => f.endsWith('.tmp')),
    ).toEqual([]);

    // The mechanism, measured rather than inferred: publishing by RENAME
    // replaces the directory entry, so the inode moves. A truncate in place
    // keeps it — and keeps the window where a lock-free reader sees a file
    // that is neither the old content nor the new. A single-threaded test
    // cannot catch that window directly, so it pins the property that makes
    // the window impossible.
    //
    // 日本語
    // 仕組みを推測ではなく測定で確認する: リネームによる公開はディレクトリエントリを置き換えるので、inode が変わる。
    // その場での切り詰め（truncate）では inode は変わらず、ロックなしの読み手が古い内容でも新しい内容でもない
    // ファイルを見る窓も残る。単一スレッドのテストではその窓を直接捕らえられないので、窓を不可能にする性質のほうを固定している。
    const inodeBefore = lstatSync(path).ino;
    createReviewWorktreeLease(leaseParams(root, { promptId: 'after' }));
    expect(lstatSync(path).ino).not.toBe(inodeBefore);
    expect(readReviewWorktreeLease(root, 'pr-1')?.promptId).toBe('after');
  });

  it('mints a fresh identity only when the merge base MOVES, across refreshes (R4-9)', () => {
    // The refresh used to carry the previous capture's `mergeBaseSha`
    // forward, so a round whose own record write failed inherited a stale
    // host-side anchor that `base-tree` then read as this capture's fact —
    // and both invariants (`fetch-pr`'s "the anchor belongs to the capture
    // that owns the plan" and `base-tree`'s "a missing anchor refuses") held
    // only for round 1.
    //
    // 日本語
    // 以前のリフレッシュは前回の取り込みの `mergeBaseSha` を引き継いでいたので、自身の記録の書き込みに失敗した
    // ラウンドは古いホスト側アンカーを継承し、`base-tree` はそれをこの取り込みの事実として読んでいた。
    // そして 2 つの不変条件（`fetch-pr` の「アンカーはプランを所有する取り込みに属する」と、`base-tree` の
    // 「アンカーが無ければ拒否する」）は、ラウンド 1 でしか成り立っていなかった。
    const root = createRepository();
    createReviewWorktreeLease(leaseParams(root));
    recordReviewWorktreeLeaseMergeBase(
      root,
      'pr-1',
      'a'.repeat(40),
      'session-a',
    );
    const n1 = readReviewWorktreeLease(root, 'pr-1')?.identity;

    // Round 2 acquires. The anchor is DROPPED — a capture that records
    // nothing has none, which refuses — while the identity stands.
    //
    // 日本語
    // ラウンド 2 が取得する。アンカーは「落とされる」: 何も記録しない取り込みはアンカーを持たず、それは拒否につながる。一方 ID は維持される。
    createReviewWorktreeLease(leaseParams(root, { promptId: 'prompt-b' }));
    const afterRefresh = readReviewWorktreeLease(root, 'pr-1');
    expect(afterRefresh?.mergeBaseSha).toBeUndefined();
    expect(afterRefresh?.identity).toBe(n1);

    // Round 2 records the SAME base: no move, so no rotation, and the
    // standing base tree is still reused.
    //
    // 日本語
    // ラウンド 2 が「同じ」ベースを記録する: 動いていないのでローテーションせず、既存のベースツリーは引き続き再利用される。
    recordReviewWorktreeLeaseMergeBase(
      root,
      'pr-1',
      'a'.repeat(40),
      'session-a',
    );
    expect(readReviewWorktreeLease(root, 'pr-1')?.identity).toBe(n1);
    expect(readReviewWorktreeLease(root, 'pr-1')?.mergeBaseSha).toBe(
      'a'.repeat(40),
    );

    // Round 3 acquires and records a MOVED base — a genuine rebase. The
    // rotation survives the dropped anchor because the previous value is
    // remembered in a field that is not the anchor.
    //
    // 日本語
    // ラウンド 3 が取得し、「動いた」ベースを記録する。本物のリベースだ。前の値はアンカーではない別のフィールドに
    // 記憶されているので、アンカーが落とされていてもローテーションは成立する。
    createReviewWorktreeLease(leaseParams(root, { promptId: 'prompt-c' }));
    recordReviewWorktreeLeaseMergeBase(
      root,
      'pr-1',
      'b'.repeat(40),
      'session-a',
    );
    const moved = readReviewWorktreeLease(root, 'pr-1');
    expect(moved?.mergeBaseSha).toBe('b'.repeat(40));
    expect(moved?.identity).not.toBe(n1);
  });

  it('restores the anchor on a RESUMED capture from the host-side prior (R5-2)', () => {
    // `fetch-pr --resume` re-acquires the lease — whose refresh drops the
    // anchor — and returns before the resolution that records one, because a
    // continuation does not recapture. Every resumed review then had no
    // anchor, and `base-tree` refused for the rest of it.
    //
    // 日本語
    // `fetch-pr --resume` はリースを再取得する（そのリフレッシュでアンカーは落とされる）が、継続は再取り込みをしないので、
    // アンカーを記録する解決処理の前に戻ってしまう。そのため再開されたレビューはすべてアンカーを持たず、
    // `base-tree` はその後ずっと拒否していた。
    const root = createRepository();
    createReviewWorktreeLease(leaseParams(root));
    recordReviewWorktreeLeaseMergeBase(
      root,
      'pr-1',
      'a'.repeat(40),
      'session-a',
      { stale: true },
    );
    const n1 = readReviewWorktreeLease(root, 'pr-1')?.identity;
    createReviewWorktreeLease(leaseParams(root, { promptId: 'prompt-b' }));
    expect(readReviewWorktreeLease(root, 'pr-1')?.mergeBaseSha).toBeUndefined();

    // Only this session's lease.
    // 日本語
    // このセッションのリースだけが対象。
    restoreReviewWorktreeLeaseMergeBase(root, 'pr-1', 'session-other');
    restoreReviewWorktreeLeaseMergeBase(root, 'pr-1', undefined);
    expect(readReviewWorktreeLease(root, 'pr-1')?.mergeBaseSha).toBeUndefined();

    restoreReviewWorktreeLeaseMergeBase(root, 'pr-1', 'session-a');
    const restored = readReviewWorktreeLease(root, 'pr-1');
    expect(restored?.mergeBaseSha).toBe('a'.repeat(40));
    // The staleness ruling comes back WITH it, and nothing moved.
    // 日本語
    // 古さ（staleness）の判定も一緒に戻り、何も動いていない。
    expect(restored?.mergeBaseStale).toBe(true);
    expect(restored?.identity).toBe(n1);

    // Never over an anchor that already stands.
    // 日本語
    // すでに存在するアンカーを上書きすることは決してない。
    writeFileSync(
      reviewLeasePath(root, 'pr-1'),
      JSON.stringify({ ...restored, mergeBaseSha: 'c'.repeat(40) }),
    );
    restoreReviewWorktreeLeaseMergeBase(root, 'pr-1', 'session-a');
    expect(readReviewWorktreeLease(root, 'pr-1')?.mergeBaseSha).toBe(
      'c'.repeat(40),
    );

    // Never inventing one where no capture recorded any.
    // 日本語
    // どの取り込みも記録していないところにアンカーをでっち上げることも決してない。
    const fresh = createRepository();
    createReviewWorktreeLease(leaseParams(fresh));
    restoreReviewWorktreeLeaseMergeBase(fresh, 'pr-1', 'session-a');
    const untouched = readReviewWorktreeLease(fresh, 'pr-1');
    expect(untouched?.mergeBaseSha).toBeUndefined();
    expect(untouched?.mergeBaseStale).toBeUndefined();
  });

  it('carries the staleness ruling host-side WITH the merge base (R5-7)', () => {
    // The anchor covered the sha while the capture's own judgement that the
    // sha may be STALE stayed in the plan, inside the mount — so the reviewed
    // code flipped it and the anchor authenticated a stale base as fresh.
    //
    // 日本語
    // アンカーは SHA を保護していたが、「その SHA は古いかもしれない」という取り込み自身の判断はプラン、つまりマウントの中に
    // 残っていた。そのためレビュー対象コードがそれを反転させ、アンカーは古いベースを新しいものとして認証してしまった。
    const root = createRepository();
    createReviewWorktreeLease(leaseParams(root));
    recordReviewWorktreeLeaseMergeBase(
      root,
      'pr-1',
      'a'.repeat(40),
      'session-a',
      { stale: true },
    );
    const n1 = readReviewWorktreeLease(root, 'pr-1')?.identity;
    expect(readReviewWorktreeLease(root, 'pr-1')?.mergeBaseStale).toBe(true);

    // A capture at the same sha whose base fetch now succeeds clears it: a
    // changed ruling is a change, and it moves no identity.
    //
    // 日本語
    // 同じ SHA で、今度はベースの fetch が成功した取り込みはこの判定を解除する: 判定が変わるのは変更だが、ID は動かさない。
    recordReviewWorktreeLeaseMergeBase(
      root,
      'pr-1',
      'a'.repeat(40),
      'session-a',
      { stale: false },
    );
    expect(readReviewWorktreeLease(root, 'pr-1')?.mergeBaseStale).toBe(false);
    expect(readReviewWorktreeLease(root, 'pr-1')?.identity).toBe(n1);

    // A refresh drops it with the anchor, into the prior pair.
    // 日本語
    // リフレッシュはアンカーと一緒にこれを落とし、前回値のペアへ移す。
    createReviewWorktreeLease(leaseParams(root, { promptId: 'prompt-b' }));
    const refreshed = readReviewWorktreeLease(root, 'pr-1');
    expect(refreshed?.mergeBaseSha).toBeUndefined();
    expect(refreshed?.mergeBaseStale).toBeUndefined();
    expect(refreshed?.priorMergeBaseSha).toBe('a'.repeat(40));
    expect(refreshed?.priorMergeBaseStale).toBe(false);

    // And a ruling that is not a boolean is no lease at all.
    // 日本語
    // そして真偽値でない判定を持つものは、そもそもリースではない。
    writeFileSync(
      reviewLeasePath(root, 'pr-1'),
      JSON.stringify({ ...refreshed, mergeBaseStale: 'false' }),
    );
    expect(readReviewWorktreeLease(root, 'pr-1')).toBeNull();
  });

  it('restores only the prior of the capture being resumed (R5-2)', () => {
    // A capture that acquired after the anchor was recorded and never recorded
    // its own — no merge base resolved, or the write failed — left the prior
    // naming the round BEFORE it. A later `--resume` restored that, and a plan
    // rewritten back to it was authenticated.
    //
    // 日本語
    // アンカーが記録された後に取得し、自身の記録をしなかった取り込み（マージベースが解決できなかった、あるいは書き込みに
    // 失敗した）は、前回値が「その前の」ラウンドを指したまま残っていた。後の `--resume` がそれを復元し、
    // それに書き戻されたプランが認証されてしまった。
    const root = createRepository();
    const lease = () => readReviewWorktreeLease(root, 'pr-1');
    const resume = (promptId: string) => {
      createReviewWorktreeLease(leaseParams(root, { promptId }));
      restoreReviewWorktreeLeaseMergeBase(root, 'pr-1', 'session-a');
    };
    createReviewWorktreeLease(leaseParams(root));
    recordReviewWorktreeLeaseMergeBase(
      root,
      'pr-1',
      'a'.repeat(40),
      'session-a',
    );
    expect(lease()?.priorMergeBaseCurrent).toBe(true);

    // Round N acquires — the acquisition snapshots and clears the flag in its
    // one atomic write, so there is no separate write to fail — and records
    // nothing.
    //
    // 日本語
    // ラウンド N が取得する。取得は 1 回のアトミックな書き込みでフラグのスナップショットとクリアを行うので、
    // 失敗しうる別の書き込みは無い。そして何も記録しない。
    createReviewWorktreeLease(leaseParams(root, { promptId: 'prompt-b' }));
    expect(lease()?.priorMergeBaseCurrent).toBeUndefined();
    expect(lease()?.priorMergeBaseResumable).toBe(true);

    // A later resume restores nothing: its acquisition saw a prior that no
    // capture since had recorded.
    //
    // 日本語
    // 後の再開は何も復元しない: その取得が見た前回値は、それ以降どの取り込みも記録していないものだった。
    resume('prompt-c');
    expect(lease()?.priorMergeBaseResumable).toBe(false);
    expect(lease()?.mergeBaseSha).toBeUndefined();

    // A capture records again; resuming it restores — and so does resuming the
    // resumed capture, because a restore makes the prior current again.
    //
    // 日本語
    // 取り込みが再び記録する。それを再開すると復元され、再開された取り込みをさらに再開しても同様に復元される。
    // 復元によって前回値が再び現在の値になるからだ。
    recordReviewWorktreeLeaseMergeBase(
      root,
      'pr-1',
      'a'.repeat(40),
      'session-a',
    );
    resume('prompt-d');
    expect(lease()?.mergeBaseSha).toBe('a'.repeat(40));
    resume('prompt-e');
    expect(lease()?.mergeBaseSha).toBe('a'.repeat(40));

    // And a flag that is not a boolean is no lease at all, for either field.
    // 日本語
    // そして真偽値でないフラグを持つものは、どちらのフィールドについても、そもそもリースではない。
    const standing = lease();
    for (const field of ['priorMergeBaseCurrent', 'priorMergeBaseResumable']) {
      writeFileSync(
        reviewLeasePath(root, 'pr-1'),
        JSON.stringify({ ...standing, [field]: 'yes' }),
      );
      expect(readReviewWorktreeLease(root, 'pr-1')).toBeNull();
    }
  });

  it('reclaims the trust state but never a build lock a live builder holds (R6-4)', () => {
    // The reclaim is keyed by target, and a release is entitled only to its
    // own session's state: removing the whole directory deleted a live
    // builder's lock, which lives beside the trust files.
    //
    // 日本語
    // 回収はターゲット単位で行われ、解放が手を出してよいのは自セッションの状態だけだ: ディレクトリ全体を削除すると、
    // 信頼ファイルの隣にある、実行中のビルダーのロックまで消してしまっていた。
    const root = createRepository();
    createReviewWorktreeLease(leaseParams(root));
    const dir = join(
      dirname(reviewLeasePath(root, 'pr-1')),
      'base-tree',
      'pr-1',
    );
    const lock = join(dir, 'review-pr-1-base.lock');
    mkdirSync(lock, { recursive: true });
    writeFileSync(join(lock, 'holder'), 'a-live-builder');
    writeFileSync(join(dir, 'deadbeefdeadbeef.json'), '{"identity":1}');
    writeFileSync(join(dir, 'cafebabecafebabe.json'), '{"identity":2}');

    clearReviewWorktreeLease(root, 'pr-1');

    // Every trust file goes, not only the current run's...
    // 日本語
    // 現在の実行の分だけでなく、すべての信頼ファイルが消える……
    expect(existsSync(join(dir, 'deadbeefdeadbeef.json'))).toBe(false);
    expect(existsSync(join(dir, 'cafebabecafebabe.json'))).toBe(false);
    // ...and the lock stands, untouched.
    // 日本語
    // ……そしてロックは手つかずのまま残る。
    expect(readFileSync(join(lock, 'holder'), 'utf8')).toBe('a-live-builder');
  });

  it('reclaims the base-tree trust state for the target it clears, and only that one', () => {
    // The trust file is keyed by the PLAN's path — a digest no other module
    // can reconstruct — so nothing outside this ever deleted it, and a real
    // built tree's per-file inventory measures ~9 MB. One per plan path per
    // review, kept forever. The lease directory is where it lives and this
    // is the call that ends a review's hold on the target, so the reclaim
    // belongs here; the per-target directory is what makes it precise.
    //
    // 日本語
    // 信頼ファイルはプランのパス（他のどのモジュールも再構成できないダイジェスト）をキーにしているので、ここ以外で
    // それを削除するものは無かった。実際にビルドされたツリーのファイルごとの一覧は約 9 MB になる。レビューごと、
    // プランのパスごとに 1 つずつ、永遠に残っていた。リース用ディレクトリがその置き場所で、この呼び出しがレビューの
    // ターゲット保持を終わらせるものなので、回収はここに属する。ターゲットごとのディレクトリがそれを正確にしている。
    const root = createRepository();
    createReviewWorktreeLease(leaseParams(root));
    const mine = join(
      dirname(reviewLeasePath(root, 'pr-1')),
      'base-tree',
      'pr-1',
    );
    const other = join(
      dirname(reviewLeasePath(root, 'pr-2')),
      'base-tree',
      'pr-2',
    );
    for (const dir of [mine, other]) {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'deadbeefdeadbeef.json'), '{"identity":1}');
    }

    clearReviewWorktreeLease(root, 'pr-1');

    expect(existsSync(mine)).toBe(false);
    // A concurrent review of another PR in the same repository keeps its own.
    // 日本語
    // 同じリポジトリで別の PR を並行してレビューしているものは、自分の信頼状態を保持し続ける。
    expect(existsSync(join(other, 'deadbeefdeadbeef.json'))).toBe(true);
  });

  it('records the merge base host-side, and rotates the identity only when it MOVES', () => {
    // `base-tree` pins the base it certifies against, and its only source
    // used to be the plan — which lives inside the directory the sandbox
    // mounts read-write, and which the build/test phase gives the reviewed
    // code a chance to rewrite BEFORE the run's first base-tree ask. This is
    // the host-side anchor that ask compares against.
    //
    // 日本語
    // `base-tree` は、認証の基準とするベースを固定する。その唯一の情報源は以前はプランだったが、プランはサンドボックスが
    // 読み書き可能でマウントするディレクトリの中にあり、ビルド/テストのフェーズは、実行の最初の base-tree への問い合わせ
    // 「より前」に、レビュー対象コードにそれを書き換える機会を与えてしまう。これは、その問い合わせが比較対象とするホスト側のアンカーである。
    const root = createRepository();
    createReviewWorktreeLease(leaseParams(root));
    const minted = readReviewWorktreeLease(root, 'pr-1')?.identity;
    expect(readReviewWorktreeLease(root, 'pr-1')?.mergeBaseSha).toBeUndefined();

    // The first recording is this capture's own fact: nothing to disagree
    // with, so the identity stands and a standing base tree is still reused.
    //
    // 日本語
    // 最初の記録はこの取り込み自身の事実: 食い違う相手がいないので、ID は維持され、既存のベースツリーも引き続き再利用される。
    recordReviewWorktreeLeaseMergeBase(root, 'pr-1', 'a'.repeat(40));
    expect(readReviewWorktreeLease(root, 'pr-1')?.mergeBaseSha).toBe(
      'a'.repeat(40),
    );
    expect(readReviewWorktreeLease(root, 'pr-1')?.identity).toBe(minted);

    // Re-recording the SAME base changes nothing at all.
    // 日本語
    // 「同じ」ベースを記録し直しても何も変わらない。
    recordReviewWorktreeLeaseMergeBase(root, 'pr-1', 'a'.repeat(40));
    expect(readReviewWorktreeLease(root, 'pr-1')?.identity).toBe(minted);

    // A MOVED base is a genuine rebase arriving through a fresh capture: the
    // trust state must rotate rather than report a conflict between its pin
    // and the new plan and then decline for the rest of the session.
    //
    // 日本語
    // 「動いた」ベースは、新しい取り込みを通じて届いた本物のリベースである: 信頼状態は、固定値と新しいプランの
    // 食い違いを報告してセッションの残りずっと拒否し続けるのではなく、ローテーションしなければならない。
    recordReviewWorktreeLeaseMergeBase(root, 'pr-1', 'b'.repeat(40));
    const moved = readReviewWorktreeLease(root, 'pr-1');
    expect(moved?.mergeBaseSha).toBe('b'.repeat(40));
    expect(moved?.identity).not.toBe(minted);

    // Never fatal, and never inventing a lease: an absent one is left absent.
    // 日本語
    // 決して致命的にせず、リースをでっち上げることもない: 存在しないリースは存在しないままにする。
    const other = createRepository();
    expect(() =>
      recordReviewWorktreeLeaseMergeBase(other, 'pr-9', 'c'.repeat(40)),
    ).not.toThrow();
    expect(readReviewWorktreeLease(other, 'pr-9')).toBeNull();
  });

  it('heals an unreadable lease file instead of wedging on it', () => {
    // Every reader treats a torn/unparseable lease as no lease, so the
    // writer rewriting it is self-heal, not clobber.
    //
    // 日本語
    // どの読み手も書きかけ・解析不能のリースを「リース無し」として扱うので、書き込み側がそれを書き直すのは
    // 自己修復であって、他人の上書き（clobber）ではない。
    const root = createRepository();
    mkdirSync(join(root, '.qwen', 'tmp'), { recursive: true });
    mkdirSync(dirname(reviewLeasePath(root, 'pr-1')), { recursive: true });
    writeFileSync(reviewLeasePath(root, 'pr-1'), '{"truncated');
    createReviewWorktreeLease(leaseParams(root));
    expect(readReviewWorktreeLease(root, 'pr-1')?.sessionId).toBe('session-a');
  });
});

// 【補足】clearReviewWorktreeLeaseIfOwned（自分が書いたリースのときだけ削除する）の検証。
describe('clearReviewWorktreeLeaseIfOwned', () => {
  it('removes the lease only when the caller wrote it', () => {
    // The manual-recovery shape: a session that acquired while a stuck run
    // was being recovered must survive that stuck run's failure rollback.
    //
    // 日本語
    // 手動復旧の形: 詰まった実行を復旧している間に取得したセッションは、その詰まった実行の失敗時ロールバックを生き延びなければならない。
    const root = createRepository();
    createReviewWorktreeLease({
      sessionId: 'session-a',
      promptId: 'prompt-a',
      target: 'pr-1',
      repositoryRoot: root,
      worktreePath: join(root, '.qwen', 'tmp', 'review-pr-1'),
      branch: 'qwen-review/pr-1',
    });

    clearReviewWorktreeLeaseIfOwned(root, 'pr-1', {
      sessionId: 'session-b',
      promptId: 'prompt-b',
    });
    expect(readReviewWorktreeLease(root, 'pr-1')).not.toBeNull();

    clearReviewWorktreeLeaseIfOwned(root, 'pr-1', {
      sessionId: 'session-a',
      promptId: 'prompt-a',
    });
    expect(readReviewWorktreeLease(root, 'pr-1')).toBeNull();
  });
});

// 【補足】isReviewLeaseFile（ファイル名がリースの命名規則に一致するか）の検証。
describe('isReviewLeaseFile', () => {
  it('accepts exactly the filenames the lease writer can produce', () => {
    expect(isReviewLeaseFile('qwen-review-lease-pr-1.json')).toBe(true);
    expect(isReviewLeaseFile('qwen-review-lease-pr-99999.json')).toBe(true);
  });

  it('rejects near-misses the cleanup sweep must not skip', () => {
    // A file-review target named `lease` flattens to the bare prefix; its
    // side files must stay sweepable, and nothing else is a lease.
    //
    // 日本語
    // `lease` という名前のファイルレビュー対象は、平坦化すると接頭辞そのものになる。その付随ファイルはスイープ対象の
    // ままでなければならず、それ以外はリースではない。
    expect(isReviewLeaseFile('qwen-review-lease-diff.txt')).toBe(false);
    expect(isReviewLeaseFile('qwen-review-lease-.json')).toBe(false);
    expect(isReviewLeaseFile('qwen-review-lease-local.json')).toBe(false);
    expect(isReviewLeaseFile('qwen-review-lease-pr-1.json.bak')).toBe(false);
    expect(isReviewLeaseFile('xqwen-review-lease-pr-1.json')).toBe(false);
  });
});

// 【補足】後始末のスキャン（走査）が、リースの命名規則に合わないファイルを対象外にすることの検証。
describe('cleanupReviewWorktreeLeases scan', () => {
  it('skips files outside the writer target grammar even with lease content', () => {
    // The scan shares its lease shape with the writer (isReviewLeaseFile):
    // a hand-shaped file the writer could never produce is not swept, so the
    // finalizer's destructive path cannot ride a non-lease name.
    //
    // 日本語
    // スキャンはリースの形の判定を書き込み側と共有している（isReviewLeaseFile）: 書き込み側が決して作れない手作りの
    // ファイルはスイープされないので、後始末の破壊的な経路が、リースでない名前に便乗することはできない。
    const root = createRepository();
    const worktree = join(root, '.qwen', 'tmp', 'review-pr-1');
    execFileSync('git', ['-C', root, 'branch', 'qwen-review/pr-1']);
    execFileSync('git', [
      '-C',
      root,
      'worktree',
      'add',
      '-q',
      worktree,
      'qwen-review/pr-1',
    ]);
    const stray = join(
      dirname(reviewLeasePath(root, 'pr-1')),
      'qwen-review-lease-local.json',
    );
    mkdirSync(dirname(stray), { recursive: true });
    writeFileSync(
      stray,
      JSON.stringify({
        sessionId: 'session-a',
        promptId: 'prompt-parent',
        target: 'pr-1',
        repositoryRoot: root,
        worktreePath: worktree,
        branch: 'qwen-review/pr-1',
      }),
    );

    cleanupReviewWorktreeLeases({
      sessionId: 'session-a',
      promptId: 'prompt-parent',
      repositoryRoot: root,
    });

    expect(existsSync(worktree)).toBe(true);
    expect(existsSync(stray)).toBe(true);
  });
});

// 【補足】reviewLeaseHeldByAnotherSession（他のセッションがこの PR のリースを持っているか）の検証。
// fetch-pr が取得前のゲート判定に使う。現在のセッション ID は環境変数 QWEN_CODE_SESSION_ID から読むので、
// beforeEach/afterEach でその値を保存・復元している。
describe('reviewLeaseHeldByAnotherSession', () => {
  const lease: ReviewWorktreeLease = {
    sessionId: 'session-a',
    promptId: 'prompt-parent',
    target: 'pr-1',
    repositoryRoot: '/repo',
    worktreePath: '/repo/.qwen/tmp/review-pr-1',
    branch: 'qwen-review/pr-1',
  };
  let savedSessionId: string | undefined;

  beforeEach(() => {
    savedSessionId = process.env['QWEN_CODE_SESSION_ID'];
  });

  afterEach(() => {
    if (savedSessionId === undefined) {
      delete process.env['QWEN_CODE_SESSION_ID'];
    } else {
      process.env['QWEN_CODE_SESSION_ID'] = savedSessionId;
    }
  });

  it('returns false when there is no lease', () => {
    delete process.env['QWEN_CODE_SESSION_ID'];
    expect(reviewLeaseHeldByAnotherSession(null)).toBe(false);
  });

  it('lets the owning session pass regardless of prompt', () => {
    process.env['QWEN_CODE_SESSION_ID'] = 'session-a';
    expect(reviewLeaseHeldByAnotherSession(lease)).toBe(false);
    // One session reviews a PR across several prompts (rounds, drift
    // restarts); a later prompt of the holder must not be locked out.
    //
    // 日本語
    // 1 つのセッションは複数のプロンプト（ラウンドやドリフト再起動）にまたがって PR をレビューする。保持者の後のプロンプトが締め出されてはならない。
    expect(
      reviewLeaseHeldByAnotherSession({
        ...lease,
        promptId: 'prompt-later',
      }),
    ).toBe(false);
  });

  it('blocks another session', () => {
    process.env['QWEN_CODE_SESSION_ID'] = 'session-b';
    expect(reviewLeaseHeldByAnotherSession(lease)).toBe(true);
  });

  // 【補足】セッション ID を持たない（所有権を証明できない）プロセスは、安全側に倒して「他人が保持中」として扱う。
  it('blocks a process that has no session id to prove ownership', () => {
    delete process.env['QWEN_CODE_SESSION_ID'];
    expect(reviewLeaseHeldByAnotherSession(lease)).toBe(true);
  });
});
