/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  getAutoMemoryConsolidationLockPath,
  getAutoMemoryExtractCursorPath,
  getAutoMemoryIndexPath,
  getAutoMemoryMetadataPath,
  getAutoMemoryRoot,
  getAutoMemoryTopicPath,
  clearAutoMemoryRootCache,
} from './paths.js';
import {
  createDefaultAutoMemoryIndex,
  createDefaultAutoMemoryMetadata,
  ensureAutoMemoryScaffold,
  readAutoMemoryIndex,
  readAutoMemoryIndexWithStats,
} from './store.js';
import { Storage } from '../config/storage.js';
import { sanitizeCwd } from '../utils/paths.js';

// 【補足】このファイルの役割: 自動メモリ（auto-memory。会話から抽出した知識をプロジェクトごとに保存する
// 仕組み）の保存先パス解決（./paths.ts の getAutoMemoryRoot など）と、初期ファイル一式（scaffold）を作る
// ./store.ts の ensureAutoMemoryScaffold / readAutoMemoryIndex などのテスト。
// 保存先は 2 モードある: QWEN_CODE_MEMORY_LOCAL=1 ならリポジトリ内 `<project>/.qwen/memory`（テスト既定。
// packages/core/test-setup.ts が設定）、それ以外は「管理領域」`<base>/projects/<サニタイズ済みパス>/memory`。
// base の優先順位（QWEN_CODE_MEMORY_BASE_DIR > QWEN_RUNTIME_DIR > 設定の runtime 出力ディレクトリ）や、
// ネストしたワークスペース・git worktree での区別を検証する。

// 【補足】テストで書き換える環境変数の一覧と、テスト開始前の元の値の退避。
// `as const` でタプル型 readonly [string, string | undefined] として扱う。
const ENV_KEYS = [
  'QWEN_CODE_MEMORY_LOCAL',
  'QWEN_CODE_MEMORY_BASE_DIR',
  'QWEN_CODE_MEMORY_PROJECT_SCOPE',
  'QWEN_RUNTIME_DIR',
];
const originalEnv = ENV_KEYS.map((key) => [key, process.env[key]] as const);

// 【補足】パス解決のキャッシュ・ランタイムベースディレクトリ・環境変数を元に戻し、テスト間の状態漏れを防ぐ。
function resetMemoryState() {
  clearAutoMemoryRootCache();
  Storage.setRuntimeBaseDir(null);
  for (const [key, value] of originalEnv) {
    if (value === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = value;
    }
  }
}

/** `<base>/projects/<sanitized dir>/memory`, the managed memory root. （管理領域のメモリルート `<base>/projects/<サニタイズ済みディレクトリ>/memory` を組み立てる。） */
const managedRoot = (base: string, dir: string) =>
  path.join(base, 'projects', sanitizeCwd(dir), 'memory');

describe('auto-memory storage scaffold', () => {
  let tempDir: string;
  let projectRoot: string;

  // 【補足】realpath を取るのは macOS の /tmp → /private/tmp のような symlink で期待パスがずれないようにするため。
  beforeEach(async () => {
    resetMemoryState();

    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'auto-memory-'));
    tempDir = await fs.realpath(tempDir);
    projectRoot = path.join(tempDir, 'project');
    await fs.mkdir(projectRoot, { recursive: true });
  });

  afterEach(async () => {
    resetMemoryState();
    await fs.rm(tempDir, {
      recursive: true,
      force: true,
      maxRetries: 3,
      retryDelay: 10,
    });
  });

  /** Drops the local-memory override and points managed memory at `name`. （ローカルメモリ指定を外し、管理メモリの保存先を `name` ディレクトリに向ける。） */
  const useRuntimeDir = (name = 'runtime-output') => {
    delete process.env['QWEN_CODE_MEMORY_LOCAL'];
    const runtimeDir = path.join(tempDir, name);
    Storage.setRuntimeBaseDir(runtimeDir);
    return runtimeDir;
  };
  /**
   * Creates a git checkout at `<tempDir>/repo` with nested
   * `workspaces/<name>` dirs; returns `[repo, ...workspaces]`.
   *
   * 日本語
   * `<tempDir>/repo` に git チェックアウトを作り、その中に `workspaces/<name>` ディレクトリを
   * ネストして作る。`[repo, ...workspaces]` を返す。
   */
  const makeCheckout = async (...names: string[]) => {
    const repo = path.join(tempDir, 'repo');
    const workspaces = names.map((name) => path.join(repo, 'workspaces', name));
    await fs.mkdir(repo);
    execFileSync('git', ['init', '--quiet', repo], { stdio: 'pipe' });
    for (const workspace of workspaces) {
      await fs.mkdir(workspace, { recursive: true });
    }
    return [repo, ...workspaces];
  };
  const readIndex = () =>
    fs.readFile(getAutoMemoryIndexPath(projectRoot), 'utf-8');
  const writeIndex = (content: string) =>
    fs.writeFile(getAutoMemoryIndexPath(projectRoot), content, 'utf-8');

  // 【補足】ローカルモード（test-setup.ts で QWEN_CODE_MEMORY_LOCAL=1）での各種パスの配置を固定する。
  // 索引 MEMORY.md・メタデータ meta.json・抽出カーソル・統合処理のロック・トピックファイルの位置。
  it('builds stable auto-memory paths under project .qwen directory', () => {
    expect(getAutoMemoryRoot(projectRoot)).toBe(
      path.join(projectRoot, '.qwen', 'memory'),
    );
    expect(getAutoMemoryIndexPath(projectRoot)).toBe(
      path.join(projectRoot, '.qwen', 'memory', 'MEMORY.md'),
    );
    expect(getAutoMemoryMetadataPath(projectRoot)).toBe(
      path.join(projectRoot, '.qwen', 'meta.json'),
    );
    expect(getAutoMemoryExtractCursorPath(projectRoot)).toBe(
      path.join(projectRoot, '.qwen', 'extract-cursor.json'),
    );
    expect(getAutoMemoryConsolidationLockPath(projectRoot)).toBe(
      path.join(projectRoot, '.qwen', 'consolidation.lock'),
    );
    expect(getAutoMemoryTopicPath(projectRoot, 'feedback')).toBe(
      path.join(projectRoot, '.qwen', 'memory', 'feedback.md'),
    );
  });

  // 【補足】ローカル指定を外すと、ランタイム出力ディレクトリ配下の管理領域が使われること。
  it('uses the runtime output directory for managed auto-memory', () => {
    const runtimeDir = useRuntimeDir();
    clearAutoMemoryRootCache();

    expect(getAutoMemoryRoot(projectRoot)).toBe(
      managedRoot(runtimeDir, path.resolve(projectRoot)),
    );
  });

  // 【補足】旧設定 QWEN_CODE_MEMORY_PROJECT_SCOPE がどの値でも、git ルートではなく各ワークスペースの
  // 正確なパスをキーにして別々のメモリを持つこと（ネストしたワークスペース同士でメモリが混ざらない）。
  // vi.stubEnv は環境変数を一時的に差し替える vitest の API。
  it.each([undefined, 'workspace', 'git-root'])(
    'keys nested workspaces by their exact path with legacy scope %s',
    async (legacyScope) => {
      vi.stubEnv('QWEN_CODE_MEMORY_PROJECT_SCOPE', legacyScope);
      const runtimeDir = useRuntimeDir();
      const [repo, workspaceA, workspaceB] = await makeCheckout(
        'agent',
        'nambz',
      );

      expect(getAutoMemoryRoot(repo)).toBe(managedRoot(runtimeDir, repo));
      expect(getAutoMemoryRoot(workspaceA)).toBe(
        managedRoot(runtimeDir, workspaceA),
      );
      expect(getAutoMemoryRoot(workspaceB)).toBe(
        managedRoot(runtimeDir, workspaceB),
      );
    },
  );

  // 【補足】owner（メモリの所有者となる cwd と保存先ベース）を明示すると、worktree のパスではなく owner 側の
  // 管理領域が使われること。ただし QWEN_CODE_MEMORY_LOCAL=1 ならローカル（worktree/.qwen/memory）が優先される。
  it('applies the explicit owner and its runtime base to managed memory', () => {
    useRuntimeDir();
    const owner = {
      cwd: path.join(tempDir, 'owner'),
      memoryBaseDir: path.join(tempDir, 'owner-runtime'),
    };
    const worktree = path.join(tempDir, 'worktree');
    expect(getAutoMemoryRoot(worktree, owner)).toBe(
      managedRoot(owner.memoryBaseDir, owner.cwd),
    );
    vi.stubEnv('QWEN_CODE_MEMORY_LOCAL', '1');
    expect(getAutoMemoryRoot(worktree, owner)).toBe(
      path.join(worktree, '.qwen', 'memory'),
    );
  });

  // 【補足】`.git` ファイル（gitdir: …）で本体リポジトリを名乗るだけの、git で検証されていない
  // linked worktree は、本体のメモリを共有せず独自のメモリルートを持つこと。偽装で他リポジトリの
  // メモリを読まれるのを防ぐためのセキュリティ上の確認。
  it('keeps unverified linked worktrees separate from the purported main checkout', async () => {
    const runtimeDir = useRuntimeDir();
    clearAutoMemoryRootCache();

    const main = path.join(tempDir, 'main-repo');
    const worktree = path.join(tempDir, 'wt');
    const worktreeGitDir = path.join(main, '.git', 'worktrees', 'wt');
    await fs.mkdir(worktreeGitDir, { recursive: true });
    await fs.mkdir(worktree, { recursive: true });
    await fs.writeFile(
      path.join(worktree, '.git'),
      `gitdir: ${worktreeGitDir}`,
    );
    await fs.writeFile(path.join(worktreeGitDir, 'commondir'), '../..');
    await fs.writeFile(
      path.join(worktreeGitDir, 'gitdir'),
      path.join(worktree, '.git'),
    );

    expect(getAutoMemoryRoot(worktree)).toBe(managedRoot(runtimeDir, worktree));
    expect(getAutoMemoryRoot(worktree)).not.toBe(getAutoMemoryRoot(main));
  });

  // 【補足】環境変数 QWEN_RUNTIME_DIR が設定のランタイムディレクトリより優先されること。
  it('uses QWEN_RUNTIME_DIR for managed auto-memory', () => {
    useRuntimeDir('settings-runtime-output');
    const envRuntimeDir = path.join(tempDir, 'env-runtime-output');
    process.env['QWEN_RUNTIME_DIR'] = envRuntimeDir;
    clearAutoMemoryRootCache();

    expect(getAutoMemoryRoot(projectRoot)).toBe(
      managedRoot(envRuntimeDir, path.resolve(projectRoot)),
    );
  });

  // 【補足】Storage.runWithRuntimeBaseDir で一時的に異なるランタイムディレクトリを使う場合、
  // キャッシュされたルートを使い回さず、それぞれ正しいルートを返すこと（キャッシュキーの検証）。
  it('does not reuse cached roots across runtime output dirs', () => {
    delete process.env['QWEN_CODE_MEMORY_LOCAL'];
    const runtimeA = path.join(tempDir, 'runtime-a');
    const runtimeB = path.join(tempDir, 'runtime-b');

    const rootA = Storage.runWithRuntimeBaseDir(runtimeA, undefined, () =>
      getAutoMemoryRoot(projectRoot),
    );
    const rootB = Storage.runWithRuntimeBaseDir(runtimeB, undefined, () =>
      getAutoMemoryRoot(projectRoot),
    );

    expect(rootA).toBe(managedRoot(runtimeA, path.resolve(projectRoot)));
    expect(rootB).toBe(managedRoot(runtimeB, path.resolve(projectRoot)));
  });

  // 【補足】QWEN_CODE_MEMORY_BASE_DIR がランタイム出力ディレクトリより優先されること。
  it('keeps QWEN_CODE_MEMORY_BASE_DIR ahead of the runtime output directory', () => {
    useRuntimeDir();
    const memoryBaseDir = path.join(tempDir, 'memory-base');
    process.env['QWEN_CODE_MEMORY_BASE_DIR'] = memoryBaseDir;
    clearAutoMemoryRootCache();

    expect(getAutoMemoryRoot(projectRoot)).toBe(
      managedRoot(memoryBaseDir, path.resolve(projectRoot)),
    );
  });

  // 【補足】相対パスで指定された QWEN_CODE_MEMORY_BASE_DIR を絶対パスに解決してから使うこと。
  it('resolves QWEN_CODE_MEMORY_BASE_DIR before using it', () => {
    delete process.env['QWEN_CODE_MEMORY_LOCAL'];
    const memoryBaseDir = path.join(tempDir, 'relative-memory-base');
    process.env['QWEN_CODE_MEMORY_BASE_DIR'] = path.relative(
      process.cwd(),
      memoryBaseDir,
    );
    clearAutoMemoryRootCache();

    expect(getAutoMemoryRoot(projectRoot)).toBe(
      managedRoot(memoryBaseDir, path.resolve(projectRoot)),
    );
  });

  // 【補足】ensureAutoMemoryScaffold が索引・メタデータ・抽出カーソル・ルートディレクトリを作ること。
  // トピックファイル（user.md など）は内容が無い段階では作らないことも確認する。
  it('creates a complete managed auto-memory scaffold', async () => {
    const now = new Date('2026-04-01T08:00:00.000Z');
    await ensureAutoMemoryScaffold(projectRoot, now);

    expect(await readIndex()).toBe(createDefaultAutoMemoryIndex());

    const metadata = JSON.parse(
      await fs.readFile(getAutoMemoryMetadataPath(projectRoot), 'utf-8'),
    );
    expect(metadata).toEqual(createDefaultAutoMemoryMetadata(now));

    const cursor = JSON.parse(
      await fs.readFile(getAutoMemoryExtractCursorPath(projectRoot), 'utf-8'),
    );
    expect(cursor).toEqual({
      updatedAt: '2026-04-01T08:00:00.000Z',
    });

    await expect(
      fs.stat(getAutoMemoryRoot(projectRoot)),
    ).resolves.toBeDefined();
    await expect(
      fs.access(getAutoMemoryTopicPath(projectRoot, 'user')),
    ).rejects.toThrow();
  });

  // 【補足】冪等性（idempotent: 何度呼んでも結果が同じ）の確認。2 回目の呼び出しで既存の索引を上書きしない。
  it('is idempotent and preserves existing index content', async () => {
    await ensureAutoMemoryScaffold(
      projectRoot,
      new Date('2026-04-01T08:00:00.000Z'),
    );
    const customIndex = '# Existing Index\n\n- keep me\n';
    await writeIndex(customIndex);

    await ensureAutoMemoryScaffold(
      projectRoot,
      new Date('2026-04-02T08:00:00.000Z'),
    );

    await expect(readIndex()).resolves.toBe(customIndex);
  });

  // 【補足】以下 4 件は索引の読み込み API の確認: 未作成なら null、作成直後は空文字、
  // WithStats 版は内容とファイル情報（サイズ・更新時刻）を返す。
  it('returns null when the auto-memory index does not exist yet', async () => {
    await expect(readAutoMemoryIndex(projectRoot)).resolves.toBeNull();
  });

  it('reads the managed auto-memory index after scaffold creation', async () => {
    await ensureAutoMemoryScaffold(projectRoot);
    await expect(readAutoMemoryIndex(projectRoot)).resolves.toBe('');
  });

  it('returns content and stats for an existing auto-memory index', async () => {
    await ensureAutoMemoryScaffold(projectRoot);
    const indexContent = '# Existing Index\n\n- keep me\n';
    await writeIndex(indexContent);

    const result = await readAutoMemoryIndexWithStats(projectRoot);

    expect(result?.content).toBe(indexContent);
    expect(result?.stats.size).toBe(Buffer.byteLength(indexContent));
    expect(result?.stats.mtimeMs).toBeGreaterThan(0);
  });

  it('returns null when reading auto-memory index with stats before creation', async () => {
    await expect(readAutoMemoryIndexWithStats(projectRoot)).resolves.toBeNull();
  });
});
