/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { getTeamMemoryShareabilityWarning } from './team-memory-git-status.js';
import { clearAutoMemoryRootCache, getTeamAutoMemoryRoot } from './paths.js';

// 【補足】このファイルの役割: ./team-memory-git-status.ts の getTeamMemoryShareabilityWarning()
// （チームメモリが実際に git で共有されるかを診断し、されない場合に警告文を返す関数）のテスト。
// 本物の git コマンドで一時リポジトリを作り、.gitignore の書き方ごとに警告の有無を検証する。
// 本体は packages/core/src/config/config.ts の refreshHierarchicalMemory() から呼ばれる。

// 【補足】git コマンドを同期実行する小さなヘルパー（出力は捨てる）。
function git(cwd: string, ...args: string[]): void {
  execFileSync('git', args, { cwd, stdio: 'ignore' });
}

// 【補足】一時ディレクトリに git リポジトリを初期化し、コミット用のユーザー設定も済ませて返す。
function initRepo(label: string): string {
  const dir = fs.mkdtempSync(
    path.join(os.tmpdir(), `qwen-gitstatus-${label}-`),
  );
  git(dir, 'init', '--initial-branch=main');
  git(dir, 'config', 'user.email', `${label}@example.com`);
  git(dir, 'config', 'user.name', label);
  return dir;
}

describe('getTeamMemoryShareabilityWarning', () => {
  const cleanup: string[] = [];

  // 【補足】paths.ts はメモリルート（git ルート探索結果）をキャッシュするので、テスト間で
  // 別の一時リポジトリの結果が混ざらないよう前後でクリアする。
  beforeEach(() => clearAutoMemoryRootCache());

  afterEach(() => {
    clearAutoMemoryRootCache();
    for (const dir of cleanup.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  // 【補足】.gitignore の無い普通のリポジトリでは共有可能なので警告なし（null）。
  it('returns null when the team dir is git-tracked', () => {
    const repo = initRepo('tracked');
    cleanup.push(repo);
    expect(getTeamMemoryShareabilityWarning(repo)).toBeNull();
  });

  // 【補足】git リポジトリ外では共有できないため、理由とチームメモリの場所を含む警告を返す。
  it('warns when there is no git repository', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-gitstatus-nogit-'));
    cleanup.push(dir);
    const warning = getTeamMemoryShareabilityWarning(dir);
    expect(warning).toContain('not inside a git repository');
    expect(warning).toContain(getTeamAutoMemoryRoot(dir));
  });

  it('warns when a directory-form .gitignore swallows the team dir', () => {
    const repo = initRepo('ignored');
    cleanup.push(repo);
    // The common pitfall: ignoring `.qwen/` (directory form) makes git skip the
    // folder entirely, so memories are silently never tracked.
    // （よくある落とし穴: `.qwen/` をディレクトリ形式で無視すると git はフォルダごと走査しないため、
    // メモリが黙って一切追跡されなくなる。）
    fs.writeFileSync(path.join(repo, '.gitignore'), '.qwen/\n');
    const warning = getTeamMemoryShareabilityWarning(repo);
    expect(warning).toContain('git-ignored');
  });

  it('returns null when .qwen/* re-includes the team dir', () => {
    const repo = initRepo('reinclude');
    cleanup.push(repo);
    // The file-glob form CAN be escaped by a re-include below it.
    // （ファイルのグロブ形式 `.qwen/*` なら、その下に書いた再包含 `!…` で除外を解除できる。）
    fs.writeFileSync(
      path.join(repo, '.gitignore'),
      '.qwen/*\n!.qwen/team-memory/\n!.qwen/team-memory/**\n',
    );
    expect(getTeamMemoryShareabilityWarning(repo)).toBeNull();
  });

  it('warns when topic files are ignored even though the index is re-included', () => {
    const repo = initRepo('topicignored');
    cleanup.push(repo);
    // Index re-included, but the actual memory files stay ignored — the shared
    // index would point at files no collaborator can see. Judging by the index
    // alone (pre-fix) would wrongly report this as shareable.
    // （索引 MEMORY.md は再包含されているが、実際のメモリファイルは無視されたまま。共有される索引が
    // 共同作業者には見えないファイルを指すことになる。修正前のように索引だけで判定すると、誤って
    // 共有可能と報告してしまう。）
    fs.writeFileSync(
      path.join(repo, '.gitignore'),
      '.qwen/team-memory/*.md\n!.qwen/team-memory/MEMORY.md\n',
    );
    const warning = getTeamMemoryShareabilityWarning(repo);
    expect(warning).toContain('git-ignored');
  });
});
