/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: transcriptMetadata.ts の getTranscriptGitBranch() のユニットテスト。
// トランスクリプト（会話記録）のメタデータに記録する Git ブランチ名を、git コマンドを起動せず
// `.git/HEAD` ファイルを直接読んで求める処理を検証する。
// 実ファイルシステム上に最小限の偽 .git ディレクトリを一時作成して使う（モックではなく実 I/O）。
import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { getTranscriptGitBranch } from './transcriptMetadata.js';

// 【補足】作成した一時ディレクトリを覚えておき、afterEach でまとめて削除する（テストのゴミを残さない）。
const tempRoots: string[] = [];

// 【補足】objects/ と refs/heads/ を持つ最小の .git を作り、HEAD に引数の内容を書く。
// HEAD の中身は 'ref: refs/heads/<branch>'（ブランチ上）か 40 桁のコミットハッシュ（detached HEAD）のどちらか。

async function createRepository(head: string): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'qwen-transcript-git-'));
  tempRoots.push(root);
  await Promise.all([
    mkdir(path.join(root, '.git', 'objects'), { recursive: true }),
    mkdir(path.join(root, '.git', 'refs', 'heads'), { recursive: true }),
  ]);
  await writeFile(path.join(root, '.git', 'HEAD'), `${head}\n`);
  return root;
}

afterEach(async () => {
  await Promise.all(
    tempRoots.splice(0).map((root) => rm(root, { recursive: true, force: true })),
  );
});

describe('getTranscriptGitBranch', () => {
  // 【補足】HEAD が 'ref: refs/heads/...' ならその後ろ（スラッシュを含むブランチ名もそのまま）を返す。
  it('reads the symbolic branch directly from HEAD', async () => {
    const root = await createRepository('ref: refs/heads/feature/direct-head');

    await expect(getTranscriptGitBranch(root)).resolves.toBe(
      'feature/direct-head',
    );
  });

  // 【補足】detached HEAD（コミットハッシュ直指定）と Git 管理外のディレクトリでは、
  // ブランチ名が無いので 'HEAD' という文字列を返す（git rev-parse --abbrev-ref HEAD と同じ流儀）。
  it('returns HEAD for detached and non-repository directories', async () => {
    const detached = await createRepository('a'.repeat(40));
    const plain = await mkdtemp(path.join(tmpdir(), 'qwen-transcript-plain-'));
    tempRoots.push(plain);

    await expect(getTranscriptGitBranch(detached)).resolves.toBe('HEAD');
    await expect(getTranscriptGitBranch(plain)).resolves.toBe('HEAD');
  });
});
