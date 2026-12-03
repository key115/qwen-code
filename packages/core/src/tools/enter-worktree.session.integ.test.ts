/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Integration tests for `EnterWorktreeTool.execute()` — specifically the
 * WorktreeSession sidecar persistence introduced in Phase C.
 *
 * 日本語
 * `EnterWorktreeTool.execute()` の結合テスト（integration test）。特に Phase C で導入された
 * WorktreeSession サイドカー（sidecar）ファイルの永続化を検証する。
 */

// 【補足】このファイルの役割:
// - モックではなく本物の git リポジトリを一時ディレクトリに作り、enter_worktree ツールを実行する。
// - 実行後、セッションの JSONL 履歴の隣に `<sessionId>.worktree.json`（サイドカー）が
//   正しい内容で書かれるかを readWorktreeSession() で読み戻して確認する。
// - このサイドカーは `--resume` 時に worktree の文脈を復元するために使われる
//   （packages/core/src/services/worktreeSessionService.ts 参照）。書き込みが壊れていると、
//   再開したセッションが元の worktree に戻れなくなる。
// - ファイル名の `.integ.test.ts` は実プロセス（git）を呼ぶ遅いテストであることを示す。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { EnterWorktreeTool } from './enter-worktree.js';
import { readWorktreeSession } from '../services/worktreeSessionService.js';
import { SessionService } from '../services/sessionService.js';
import type { Config } from '../config/config.js';

// Real git invocations + user-global hooks can take 10-20s on slow
// runners; bump per-test and per-hook timeouts. (Phase C #4174.)
// 本物の git 呼び出しとユーザー全体の git hook は、遅い CI ランナーでは 10〜20 秒かかることがあるため、
// テスト単位・フック（beforeEach 等）単位のタイムアウトを延ばしている。
describe('EnterWorktreeTool — WorktreeSession sidecar', () => {
  vi.setConfig({ testTimeout: 30000, hookTimeout: 30000 });

  let repoRoot: string;
  let sessionService: SessionService;
  let sessionId: string;

  beforeEach(async () => {
    // Resolve via realpath so macOS `/var` → `/private/var` symlink
    // matches what `git rev-parse --show-toplevel` returns.
    // macOS では `/var` が `/private/var` へのシンボリックリンクなので、realpath で解決して
    // `git rev-parse --show-toplevel` が返すパスと一致させる。
    // 【補足】以下で `git init` → ユーザー設定 → 署名無効化 → 初回コミットを行い、
    // HEAD と main ブランチを持つ最小のリポジトリを用意する（worktree 作成には最低 1 コミット必要）。
    const raw = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-enter-sess-'));
    repoRoot = await fs.realpath(raw);
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repoRoot });
    execFileSync('git', ['config', 'user.email', 't@e.com'], { cwd: repoRoot });
    execFileSync('git', ['config', 'user.name', 't'], { cwd: repoRoot });
    execFileSync('git', ['config', 'commit.gpgsign', 'false'], {
      cwd: repoRoot,
    });
    await fs.writeFile(path.join(repoRoot, 'README.md'), 'hi\n');
    execFileSync('git', ['add', '.'], { cwd: repoRoot });
    execFileSync('git', ['commit', '-q', '-m', 'init', '--no-verify'], {
      cwd: repoRoot,
    });

    // 【補足】SessionService は本物を使い、サイドカーの保存先パス（getWorktreeSessionPath）を
    // 実装どおりに求められるようにする。sessionId はテスト間で衝突しないようランダムにする。
    sessionService = new SessionService(repoRoot);
    sessionId = 'session-' + Math.random().toString(36).slice(2, 10);
  });

  afterEach(async () => {
    await fs.rm(repoRoot, { recursive: true, force: true });
  });

  // 【補足】EnterWorktreeTool が参照する Config のメソッドだけを持つ最小のスタブ。
  // `as unknown as Config` は「構造が足りないことを承知で型を強制変換する」TypeScript の書き方
  // （Java の無検査キャストに近い）。足りないメソッドが呼ばれれば実行時に失敗するので、依存の検出にもなる。
  function makeConfig(): Config {
    return {
      getTargetDir: () => repoRoot,
      getSessionId: () => sessionId,
      getSessionService: () => sessionService,
      // Phase D-2: createUserWorktree reads this for the symlink loop.
      // Return empty so the loop is a no-op in these tests.
      // Phase D-2: createUserWorktree はシンボリックリンク作成ループのためにこれを読む。
      // 空配列を返して、このテストではループを何もしないようにする。
      getWorktreeSymlinkDirectories: () => [],
    } as unknown as Config;
  }

  // 【補足】正常系: worktree 作成後、サイドカーに slug・worktree パス・ブランチ名・元の cwd・
  // 元のブランチ・元の HEAD コミットの全フィールドが入ることを確認する。
  // ツールは build(params) で呼び出しインスタンスを作り、execute(AbortSignal) で実行する 2 段階 API。
  it('writes a WorktreeSession sidecar with all fields after creating worktree', async () => {
    const tool = new EnterWorktreeTool(makeConfig());
    const result = await tool
      .build({ name: 'session-test' })
      .execute(new AbortController().signal);
    expect(result.error).toBeUndefined();

    const sessionPath = sessionService.getWorktreeSessionPath(sessionId);
    const session = await readWorktreeSession(sessionPath);
    expect(session).not.toBeNull();
    expect(session!.slug).toBe('session-test');
    expect(session!.worktreePath).toContain('session-test');
    expect(session!.worktreeBranch).toBe('worktree-session-test');
    // Compare via path.normalize so the assertion holds on Windows,
    // where Node's fs.mkdtemp returns backslash-separated paths but
    // git's rev-parse --show-toplevel (which enter_worktree captures
    // as originalCwd via getRepoTopLevel) returns forward slashes.
    // Windows でも成立するよう path.normalize で比較する。Windows では Node の fs.mkdtemp が
    // バックスラッシュ区切りのパスを返す一方、git の rev-parse --show-toplevel
    // （enter_worktree が getRepoTopLevel 経由で originalCwd として保存する値）はスラッシュ区切りを返すため。
    expect(path.normalize(session!.originalCwd)).toBe(path.normalize(repoRoot));
    expect(session!.originalBranch).toBe('main');
    // Full SHA from `git rev-parse HEAD`, not the short form.
    // `git rev-parse HEAD` の完全な 40 桁 SHA であること（短縮形ではない）。
    expect(session!.originalHeadCommit).toMatch(/^[0-9a-f]{40}$/);
  });

  // 【補足】同一セッションで 2 回 enter した場合、古いサイドカーが残らず新しい内容で上書きされることを確認する。
  // 古い内容が残ると、--resume 時に誤った worktree に戻ってしまう。
  it('overwrites a previous sidecar when entering a new worktree in the same session', async () => {
    const tool = new EnterWorktreeTool(makeConfig());
    await tool.build({ name: 'first' }).execute(new AbortController().signal);
    // Note: in practice the model would have to exit the first worktree
    // before entering a second; here we just verify the write semantics —
    // a fresh `enter_worktree` overwrites any stale sidecar.
    //
    // (The nested-worktree guard in execute() rejects this when cwd is
    //  inside .qwen/worktrees/, but our test cwd is repoRoot, not the
    //  worktree, so the guard doesn't trip.)
    //
    // 日本語
    // 注: 実際にはモデルは 2 つ目に入る前に 1 つ目の worktree から exit する必要がある。
    // ここでは書き込みの意味論（新たな `enter_worktree` が古いサイドカーを上書きすること）だけを検証する。
    //
    // （execute() のネスト worktree ガードは cwd が .qwen/worktrees/ 配下なら拒否するが、
    //  このテストの cwd は worktree ではなく repoRoot なので、ガードには引っかからない。）
    await tool.build({ name: 'second' }).execute(new AbortController().signal);

    const sessionPath = sessionService.getWorktreeSessionPath(sessionId);
    const session = await readWorktreeSession(sessionPath);
    expect(session!.slug).toBe('second');
  });
});
