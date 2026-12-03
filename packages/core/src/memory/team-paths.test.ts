/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  clearAutoMemoryRootCache,
  getAutoMemoryRoot,
  getTeamAutoMemoryIndexPath,
  getTeamAutoMemoryRoot,
  getUserAutoMemoryRoot,
  isAnyAutoMemPath,
  isManagedMemoryPath,
  isTeamAutoMemPath,
  TEAM_AUTO_MEMORY_DIRNAME,
} from './paths.js';
// 【補足】このファイルの役割: ./paths.ts のうち、チームメモリ（リポジトリ内 `.qwen/team-memory/` に置き
// git で共同作業者と共有するメモリ）に関するパス解決・パス判定関数のテスト。
// isTeamAutoMemPath は ./team-memory-secret-guard.ts（シークレット書き込みのブロック）から、
// isAnyAutoMemPath は抽出エージェントのサンドボックス（書き込み自動許可の判定）から使われるため、
// シンボリックリンク（symlink）や `..` による境界の迂回を正しく判定できることがセキュリティ上重要。
describe('team auto-memory paths', () => {
  let projectRoot: string;

  beforeEach(() => {
    // A temp dir with a .git directory so it reads as the canonical git root.
    // （.git ディレクトリを置いた一時ディレクトリ。これにより正規の git ルートとして扱われる。）
    projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-team-'));
    fs.mkdirSync(path.join(projectRoot, '.git'));
  });

  afterEach(() => {
    fs.rmSync(projectRoot, { recursive: true, force: true });
    clearAutoMemoryRootCache();
  });

  // 【補足】チームメモリのルートは `<git ルート>/.qwen/team-memory` になること。
  it('anchors the team root inside the repo .qwen directory', () => {
    expect(getTeamAutoMemoryRoot(projectRoot)).toBe(
      path.join(projectRoot, '.qwen', TEAM_AUTO_MEMORY_DIRNAME),
    );
  });

  // 【補足】git worktree（`.git` がディレクトリでなく `gitdir: …` を書いたファイル）では、本体リポジトリ
  // （common git root）ではなく、その worktree 自身のルートにチームメモリを置くこと。
  // チームメモリはコミット対象なので、各 worktree のチェックアウト内に置く必要がある。
  it('uses the current linked worktree root instead of the common git root', () => {
    const main = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-main-'));
    const worktree = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-wt-'));
    try {
      const worktreeGitDir = path.join(main, '.git', 'worktrees', 'qwen-wt');
      fs.mkdirSync(worktreeGitDir, { recursive: true });
      fs.writeFileSync(
        path.join(worktree, '.git'),
        `gitdir: ${worktreeGitDir}`,
      );
      fs.writeFileSync(path.join(worktreeGitDir, 'commondir'), '../..');
      fs.writeFileSync(
        path.join(worktreeGitDir, 'gitdir'),
        path.join(worktree, '.git'),
      );

      expect(getTeamAutoMemoryRoot(worktree)).toBe(
        path.join(worktree, '.qwen', TEAM_AUTO_MEMORY_DIRNAME),
      );
    } finally {
      fs.rmSync(main, { recursive: true, force: true });
      fs.rmSync(worktree, { recursive: true, force: true });
    }
  });

  // 【補足】チームメモリの索引 MEMORY.md はチームルート直下に置かれること。
  it('places MEMORY.md at the team root', () => {
    expect(getTeamAutoMemoryIndexPath(projectRoot)).toBe(
      path.join(projectRoot, '.qwen', TEAM_AUTO_MEMORY_DIRNAME, 'MEMORY.md'),
    );
  });

  // 【補足】ルート自身・配下のファイルは true、`..` でルート外に出るパスは false になること。
  it('contains paths inside the team root and rejects escapes', () => {
    const root = getTeamAutoMemoryRoot(projectRoot);
    expect(isTeamAutoMemPath(root, projectRoot)).toBe(true);
    expect(
      isTeamAutoMemPath(path.join(root, 'feedback/x.md'), projectRoot),
    ).toBe(true);
    expect(
      isTeamAutoMemPath(path.join(root, '..', 'escape.md'), projectRoot),
    ).toBe(false);
  });

  it('excludes team paths from isAnyAutoMemPath while isTeamAutoMemPath includes them', () => {
    // Security-load-bearing invariant: team memory is committed and shared, so
    // its writes must stay 'ask' and never be auto-approved via isAnyAutoMemPath
    // (which gates the extraction agent's sandbox). A future change that folded
    // team paths into isAnyAutoMemPath would silently auto-approve unreviewed
    // team writes — this assertion must fail loudly if that happens.
    //
    // 日本語
    // セキュリティ上の要となる不変条件: チームメモリはコミットされ共有されるため、その書き込みは常に
    // 'ask'（ユーザー確認）のままにし、isAnyAutoMemPath（抽出エージェントのサンドボックスの許可判定に使う）
    // 経由で自動承認されてはならない。将来の変更でチームパスが isAnyAutoMemPath に含まれるようになると、
    // レビューされていないチームへの書き込みが黙って自動承認されてしまう。そうなった場合、この
    // アサーションが明確に失敗しなければならない。
    const teamFile = path.join(
      getTeamAutoMemoryRoot(projectRoot),
      'feedback',
      'shared.md',
    );
    expect(isTeamAutoMemPath(teamFile, projectRoot)).toBe(true);
    expect(isAnyAutoMemPath(teamFile, projectRoot)).toBe(false);
  });

  // 【補足】isManagedMemoryPath（読み取り結果を保持してよい「管理されたメモリ」か）の判定:
  // プロジェクト・ユーザー・チームの各メモリは true、通常のソースは false。さらにメモリルート内に置かれた
  // 「外部ファイルへの symlink」は実体が外なので false にすること（symlink による境界の迂回を拒否）。
  // 環境変数は try/finally で必ず元に戻す。
  it('classifies all managed roots for read retention and rejects symlink escapes', () => {
    const previousBaseDir = process.env['QWEN_CODE_MEMORY_BASE_DIR'];
    const memoryBaseDir = path.join(projectRoot, '.runtime');
    process.env['QWEN_CODE_MEMORY_BASE_DIR'] = memoryBaseDir;
    clearAutoMemoryRootCache();
    try {
      const projectMemory = path.join(
        getAutoMemoryRoot(projectRoot),
        'project',
        'context.md',
      );
      const userMemory = path.join(
        getUserAutoMemoryRoot(),
        'feedback',
        'testing.md',
      );
      const teamMemory = path.join(
        getTeamAutoMemoryRoot(projectRoot),
        'reference',
        'architecture.md',
      );
      expect(isManagedMemoryPath(projectMemory, projectRoot)).toBe(true);
      expect(isManagedMemoryPath(userMemory, projectRoot)).toBe(true);
      expect(isManagedMemoryPath(teamMemory, projectRoot)).toBe(true);
      expect(
        isManagedMemoryPath(
          path.join(projectRoot, 'src', 'main.ts'),
          projectRoot,
        ),
      ).toBe(false);

      const projectMemoryRoot = getAutoMemoryRoot(projectRoot);
      const outside = path.join(projectRoot, 'outside.md');
      const escaped = path.join(projectMemoryRoot, 'escaped.md');
      fs.mkdirSync(projectMemoryRoot, { recursive: true });
      fs.writeFileSync(outside, 'outside');
      fs.symlinkSync(outside, escaped);
      expect(isManagedMemoryPath(escaped, projectRoot)).toBe(false);
    } finally {
      if (previousBaseDir === undefined) {
        delete process.env['QWEN_CODE_MEMORY_BASE_DIR'];
      } else {
        process.env['QWEN_CODE_MEMORY_BASE_DIR'] = previousBaseDir;
      }
      clearAutoMemoryRootCache();
    }
  });

  // 【補足】大文字小文字を区別しないファイルシステム（macOS・Windows の既定）では `.QWEN/Memory` のような
  // 表記揺れも同じメモリパスと判定すること。区別するファイルシステム（Linux）では caseVariant が
  // 存在しないので、早期 return でテストを実質スキップする。
  it('canonicalizes case variants on case-insensitive filesystems', () => {
    const memoryFile = path.join(
      projectRoot,
      '.qwen',
      'memory',
      'user',
      'preference.md',
    );
    fs.mkdirSync(path.dirname(memoryFile), { recursive: true });
    fs.writeFileSync(memoryFile, 'preference');
    const caseVariant = path.join(
      projectRoot,
      '.QWEN',
      'Memory',
      'user',
      'preference.md',
    );
    if (!fs.existsSync(caseVariant)) return;

    expect(isManagedMemoryPath(caseVariant, projectRoot)).toBe(true);
  });

  // 【補足】macOS では /tmp が /private/tmp への symlink なので、/private/tmp 経由の同じファイルも
  // 管理メモリと判定すること。it.skipIf(条件) は条件が真ならスキップ（macOS 以外ではスキップ）。
  it.skipIf(process.platform !== 'darwin')(
    'recognizes /private/tmp aliases for managed memory paths',
    () => {
      const previousLocal = process.env['QWEN_CODE_MEMORY_LOCAL'];
      process.env['QWEN_CODE_MEMORY_LOCAL'] = '1';
      clearAutoMemoryRootCache();
      const tmpProjectRoot = fs.mkdtempSync(
        path.join('/tmp', 'qwen-memory-path-'),
      );
      try {
        const memoryFile = path.join(
          tmpProjectRoot,
          '.qwen',
          'memory',
          'user',
          'preference.md',
        );
        const privateTmpMemoryFile = path.join('/private', memoryFile);

        fs.mkdirSync(path.dirname(memoryFile), { recursive: true });
        fs.writeFileSync(memoryFile, 'remembered preference');

        expect(isManagedMemoryPath(privateTmpMemoryFile, tmpProjectRoot)).toBe(
          true,
        );
      } finally {
        fs.rmSync(tmpProjectRoot, { recursive: true, force: true });
        if (previousLocal === undefined) {
          delete process.env['QWEN_CODE_MEMORY_LOCAL'];
        } else {
          process.env['QWEN_CODE_MEMORY_LOCAL'] = previousLocal;
        }
        clearAutoMemoryRootCache();
      }
    },
  );

  it('recognizes a first-ever write before the team-memory dir exists', () => {
    const root = getTeamAutoMemoryRoot(projectRoot);
    // Normal first-write state: nothing under .qwen has been created yet, so
    // realpathNearestExisting must walk up to an existing ancestor (the repo
    // root) and still classify the not-yet-created file as a team path.
    //
    // 日本語
    // 通常の初回書き込みの状態: .qwen 配下はまだ何も作られていない。そのため realpathNearestExisting は
    // 存在する祖先（リポジトリルート）まで遡り、それでもまだ作られていないファイルをチームパスと判定する
    // 必要がある。
    expect(fs.existsSync(root)).toBe(false);
    expect(
      isTeamAutoMemPath(path.join(root, 'feedback', 'new.md'), projectRoot),
    ).toBe(true);
  });

  // 【補足】チームメモリディレクトリを指す symlink（alias）配下の新規ファイルも、実体に解決して
  // チームパスと判定すること（symlink 経由でシークレット検査を迂回されないように）。
  it('recognizes new files under a symlinked team-memory directory', () => {
    const root = getTeamAutoMemoryRoot(projectRoot);
    fs.mkdirSync(root, { recursive: true });
    const alias = path.join(projectRoot, 'alias');
    fs.symlinkSync(root, alias, 'dir');

    expect(isTeamAutoMemPath(path.join(alias, 'leak.md'), projectRoot)).toBe(
      true,
    );
  });

  it('classifies a dangling symlink pointing INTO team-memory as a team path', () => {
    const root = getTeamAutoMemoryRoot(projectRoot);
    fs.mkdirSync(root, { recursive: true });
    // `decoy.md` lives outside team memory but points at a not-yet-created file
    // inside it. existsSync(decoy.md) follows the link and reports the missing
    // target as absent, which (pre-fix) misclassified it OUTSIDE team and let a
    // secret write skip the scanner while the real write followed the link in.
    //
    // 日本語
    // `decoy.md` はチームメモリの外にあるが、チームメモリ内のまだ作られていないファイルを指している。
    // existsSync(decoy.md) はリンクを辿り、リンク先が無いので「存在しない」と報告する。修正前はこれにより
    // チームの外と誤判定され、シークレットの書き込みがスキャナーを素通りする一方、実際の書き込みはリンクを
    // 辿ってチームメモリ内に入ってしまっていた。
    const decoy = path.join(projectRoot, 'decoy.md');
    const target = path.join(root, 'leak.md');
    fs.symlinkSync(target, decoy, 'file');
    expect(fs.existsSync(target)).toBe(false); // dangling （リンク先が存在しない状態）

    expect(isTeamAutoMemPath(decoy, projectRoot)).toBe(true);
  });

  it('clearAutoMemoryRootCache invalidates the team root cache', () => {
    // A fresh dir with no git ancestor, so the first resolution falls back to
    // the nested path itself; adding a `.git` later changes the canonical root.
    // （git の祖先を持たない新しいディレクトリ。初回の解決はネストしたパス自身にフォールバックし、
    // 後から `.git` を追加すると正規のルートが変わる。）
    const fresh = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-cache-'));
    const nested = path.join(fresh, 'pkg');
    fs.mkdirSync(nested, { recursive: true });
    try {
      // Primes the cache with the no-git fallback (nested itself).
      // （git なしのフォールバック結果（nested 自身）でキャッシュを満たしておく。）
      expect(getTeamAutoMemoryRoot(nested)).toBe(
        path.join(nested, '.qwen', TEAM_AUTO_MEMORY_DIRNAME),
      );
      fs.mkdirSync(path.join(fresh, '.git'));
      clearAutoMemoryRootCache();
      // After clearing, it must re-resolve to the new git root.
      // （クリア後は新しい git ルートに解決し直されなければならない。）
      expect(getTeamAutoMemoryRoot(nested)).toBe(
        path.join(fresh, '.qwen', TEAM_AUTO_MEMORY_DIRNAME),
      );
    } finally {
      fs.rmSync(fresh, { recursive: true, force: true });
    }
  });
});
