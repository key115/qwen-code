/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: packages/core/src/agents/worktree-pin.ts の
// resolveExternalWorktreeDir()（呼び出し元が所有する既存の Git worktree にサブエージェントの
// 作業ディレクトリを固定する前の検証処理）の単体テスト。
// 本体は packages/core/src/tools/agent/agent.ts（AgentTool の working_dir 引数）と
// packages/core/src/agents/runtime/workflow-orchestrator.ts（ワークフローの agent({workingDir})）から呼ばれる。
// 検証の主眼は「Git の worktree 登録簿だけを許可条件にする」「ブランチ名は表示用ラベルで許可条件にしない」
// 「パスは 1 回だけ正規化（realpath）して検証と結果に同じ値を使う」の 3 点。
// GitWorktreeService はモックで差し替え、git コマンドを実際には実行しない（最後の 2 テストのみ実ファイルシステムを使う）。

import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

// 【補足】vi.hoisted() は vi.mock() のファクトリより先に評価される値を作る仕組み。
// vi.mock() はファイル先頭へ巻き上げ（hoist）られるため、通常の const はファクトリ内から参照できない。
// make() はテストごとに新しいスタブ一式（既定は「git あり・リポジトリあり・登録済み worktree・ブランチ pr-7」の正常系）を作り、
// current に入れたものを GitWorktreeService のコンストラクタが返す。
const stubs = vi.hoisted(() => ({
  make: () => ({
    checkGitAvailable: vi.fn(async () => ({
      available: true,
      error: undefined as string | undefined,
    })),
    isGitRepository: vi.fn(async () => true),
    getRepoTopLevel: vi.fn(async () => '/repo'),
    getMainWorktreePath: vi.fn(async (): Promise<string | null> => '/repo'),
    isRegisteredLinkedWorktree: vi.fn(async () => true),
    getRegisteredWorktreeBranch: vi.fn(async () => ({ branch: 'pr-7' })),
  }),
  current: null as ReturnType<() => Record<string, unknown>> | null,
}));

// 【補足】モジュールの他のエクスポートは本物を残し（importOriginal + スプレッド）、
// GitWorktreeService クラスだけを「new すると stubs.current を返す」モックに差し替える。
// Java でいえば、コンストラクタ呼び出しをファクトリ経由のテストダブルに置き換えるイメージ。
vi.mock('../services/gitWorktreeService.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../services/gitWorktreeService.js')>();
  return {
    ...actual,
    GitWorktreeService: vi
      .fn()
      .mockImplementation(() => stubs.current as unknown),
  };
});

import { resolveExternalWorktreeDir } from './worktree-pin.js';
import type { Config } from '../config/config.js';

// 【補足】resolveExternalWorktreeDir が使うのは getTargetDir() だけなので、
// Config 全体を作らずに最小限のオブジェクトを `as unknown as Config` で型だけ合わせて渡す。
const config = { getTargetDir: () => '/repo' } as unknown as Config;

describe('resolveExternalWorktreeDir', () => {
  let svc: ReturnType<typeof stubs.make>;

  // 【補足】各テストの前にスタブを作り直し、前のテストで mockResolvedValue した上書きが残らないようにする。
  beforeEach(() => {
    svc = stubs.make();
    stubs.current = svc as unknown as Record<string, unknown>;
  });

  // 【補足】正常系: 相対パスが親の作業ディレクトリ基準で絶対パスに解決され、
  // branch（登録簿のブランチ名）・slug（ディレクトリ名）・repoRoot（メイン作業ツリー）が返ることを確認する。
  it('resolves a registered worktree inside the repository', async () => {
    const result = await resolveExternalWorktreeDir(
      config,
      '.qwen/tmp/review-pr-7',
    );
    expect(result).toEqual({
      path: path.resolve('/repo', '.qwen/tmp/review-pr-7'),
      branch: 'pr-7',
      slug: 'review-pr-7',
      repoRoot: '/repo',
    });
  });

  // From inside a linked worktree `--show-toplevel` answers with the
  // worktree's own root; the resolver anchors at the main working tree so
  // the registry gate and labels stay scoped to the repository. A registered
  // sibling worktree is the documented review-pipeline setup.
  //
  // 日本語
  // リンクされた worktree 内の `--show-toplevel` はその worktree 自身のルートを返しますが、
  // 解決処理ではメインの作業ツリーを基点にします。これにより登録の判定と
  // ラベルの対象がリポジトリ単位で一致します。登録済みの兄弟 worktree は
  // レビュー用パイプラインで想定し、文書化している構成です。
  it('accepts a sibling worktree when the parent runs inside a linked worktree', async () => {
    svc.getRepoTopLevel.mockResolvedValue('/repo/.qwen/tmp/review-pr-1');
    const insideWorktree = {
      getTargetDir: () => '/repo/.qwen/tmp/review-pr-1',
    } as unknown as Config;
    const result = await resolveExternalWorktreeDir(
      insideWorktree,
      '../review-pr-1-base',
    );
    expect(result).toMatchObject({
      path: path.resolve('/repo/.qwen/tmp/review-pr-1', '../review-pr-1-base'),
    });
  });

  // The gate is the repository's worktree registry, not directory
  // containment: a registered linked worktree may live anywhere on disk
  // (leader-owned teammate worktrees rely on that).
  //
  // 日本語
  // 判定の基準は、このリポジトリの Git worktree 登録簿です。
  // 正式に登録されたリンク先の worktree に対し、リポジトリディレクトリの配下にあることは要求しません。
  // リーダーが所有するチームメイト用の worktree で必要な仕様です。
  it('accepts a registered worktree outside the repository directory', async () => {
    const result = await resolveExternalWorktreeDir(config, '/elsewhere/wt');
    expect(result).toEqual({
      path: path.resolve('/elsewhere/wt'),
      branch: 'pr-7',
      slug: 'wt',
      repoRoot: '/repo',
    });
  });

  // The authoritative gate: an unregistered directory is not isolation, it is
  // a directory that happens to exist — inside OR outside the repository.
  //
  // 日本語
  // 隔離された作業場所として認めるには登録済みであることが必要です。未登録なら
  // リポジトリの内外を問わず、単にそのディレクトリが存在するだけです。
  it('refuses a directory git does not know as a linked worktree', async () => {
    svc.isRegisteredLinkedWorktree.mockResolvedValue(false);
    const result = await resolveExternalWorktreeDir(config, 'plain-subdir');
    expect(result).toEqual({
      error: expect.stringContaining('is not a registered linked worktree'),
    });
  });

  // 【補足】git コマンド自体が無い場合、ディレクトリの問題ではなく
  // checkGitAvailable() のエラー文言（git not found）をそのまま伝えることを検証する。
  it('names the missing git tooling rather than the directory', async () => {
    svc.checkGitAvailable.mockResolvedValue({
      available: false,
      error: 'git not found on PATH',
    });
    const result = await resolveExternalWorktreeDir(config, 'wt');
    expect(result).toEqual({ error: expect.stringContaining('git not found') });
  });

  // Without this preflight a non-repo parent produced the confusing "not a
  // registered worktree" message instead of naming the real cause.
  //
  // 日本語
  // 親が Git リポジトリでない場合、この事前確認がなければ本当の原因が分からず、
  // "not a registered worktree" という紛らわしいメッセージになっていました。
  it('names a non-repository parent rather than the registration check', async () => {
    svc.isGitRepository.mockResolvedValue(false);
    const result = await resolveExternalWorktreeDir(config, 'wt');
    expect(result).toEqual({
      error: expect.stringContaining('/repo is not a git repository'),
    });
  });

  // A detached-HEAD worktree is legitimate and has no branch; the branch is a
  // label, never a gate.
  //
  // 日本語
  // detached HEAD の worktree にはブランチがありませんが、有効な worktree です。
  // ブランチは表示用のラベルであり、許可判定の条件には使いません。
  it('accepts a worktree with no branch label', async () => {
    svc.getRegisteredWorktreeBranch.mockResolvedValue(
      null as unknown as { branch: string },
    );
    const result = await resolveExternalWorktreeDir(config, 'wt');
    expect(result).toMatchObject({
      path: path.resolve('/repo', 'wt'),
      branch: '',
    });
  });

  // The same resolver serves AgentTool's `working_dir` and a workflow's
  // `workingDir`; the caller says which name the reader will recognise.
  //
  // 日本語
  // AgentTool の `working_dir` とワークフローの workingDir は同じ解決処理を使います。
  // エラーを読む人になじみのある方の名前を呼び出し元が指定します。
  it('names the caller parameter in its errors', async () => {
    svc.isRegisteredLinkedWorktree.mockResolvedValue(false);
    const asTool = await resolveExternalWorktreeDir(config, 'wt');
    const asOpt = await resolveExternalWorktreeDir(config, 'wt', 'workingDir');
    expect((asTool as { error: string }).error).toMatch(/^working_dir "/);
    expect((asOpt as { error: string }).error).toMatch(/^workingDir "/);
  });

  // An ABSENT pin target under a symlinked root must reach the registration
  // gate, whose message names the absence — realpath fails for the target and
  // the single-resolution threading falls back to the lexical spelling.
  //
  // 日本語
  // シンボリックリンク経由のルート配下で、固定先が「存在しない」場合でも登録判定まで到達し、
  // その判定のメッセージ（存在しないことを示す）で報告されなければならない。
  // 対象の realpath は失敗するため、1 回だけ行う解決処理は字句上のパス表記にフォールバックする。
  // 【補足】fs.realpath() の失敗を catch して元のパスを使う実装（worktree-pin.ts）を、
  // 一時ディレクトリに実際のシンボリックリンクを作って検証している。finally で一時ディレクトリを必ず削除する。
  it('reports an absent target via the registration gate under a symlinked root', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wt-pin-'));
    try {
      const realRoot = path.join(root, 'real');
      const repoDir = path.join(realRoot, 'repo');
      await fs.mkdir(repoDir, { recursive: true });
      const linkRoot = path.join(root, 'link');
      await fs.symlink(realRoot, linkRoot);
      svc.getMainWorktreePath.mockResolvedValue(path.join(linkRoot, 'repo'));
      svc.isRegisteredLinkedWorktree.mockResolvedValue(false);
      const localConfig = {
        getTargetDir: () => path.join(linkRoot, 'repo'),
      } as unknown as Config;

      const result = await resolveExternalWorktreeDir(localConfig, 'wt-x');
      expect(result).toEqual({
        error: expect.stringContaining('is not a registered linked worktree'),
      });
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });

  // Resolve once and thread the single resolution: the gate must see — and
  // the result must bind — the exact directory object that was validated,
  // not a lexical spelling a re-pointed symlink could swap out afterwards.
  //
  // 日本語
  // 解決は 1 回だけ行い、その結果を引き回す。判定が見るディレクトリと、結果として子に結び付ける
  // ディレクトリは、検証したまさにそのディレクトリでなければならない。後からリンク先を
  // 付け替えられるシンボリックリンクの字句上のパス表記であってはならない。
  // 【補足】'link' → 'wt-in' のシンボリックリンクを作り、返る path と、モックの
  // isRegisteredLinkedWorktree / getRegisteredWorktreeBranch に渡された引数が
  // どちらも realpath 済みの正規パス（canonical）であることを確認する。
  // これは検証後にリンクを差し替える TOCTOU（チェックと使用の時間差）攻撃への対策の回帰テスト。
  it('threads the canonical resolution through the gates and the result', async () => {
    const root = await fs.mkdtemp(path.join(os.tmpdir(), 'wt-pin-'));
    try {
      const repoDir = path.join(root, 'repo');
      const wtIn = path.join(repoDir, 'wt-in');
      await fs.mkdir(wtIn, { recursive: true });
      await fs.symlink(wtIn, path.join(repoDir, 'link'));
      svc.getMainWorktreePath.mockResolvedValue(repoDir);
      const localConfig = {
        getTargetDir: () => repoDir,
      } as unknown as Config;

      const result = await resolveExternalWorktreeDir(localConfig, 'link');
      const canonical = await fs.realpath(wtIn);
      expect(result).toEqual({
        path: canonical,
        branch: 'pr-7',
        slug: path.basename(canonical),
        repoRoot: repoDir,
      });
      expect(svc.isRegisteredLinkedWorktree).toHaveBeenCalledWith(canonical);
      expect(svc.getRegisteredWorktreeBranch).toHaveBeenCalledWith(canonical);
    } finally {
      await fs.rm(root, { recursive: true, force: true });
    }
  });
});
