/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { EnterWorktreeTool } from './enter-worktree.js';
import { ExitWorktreeTool } from './exit-worktree.js';
import type { Config } from '../config/config.js';
import {
  AGENT_WORKTREE_SLUG_PATTERN,
  GitWorktreeService,
  WORKTREE_BRANCH_PREFIX,
  WORKTREE_SESSION_FILE,
  generateAgentWorktreeSlug,
  readWorktreeSessionMarker,
  worktreeBranchForSlug,
  writeWorktreeSessionMarker,
} from '../services/gitWorktreeService.js';

// 【補足】このファイルの役割: enter_worktree ツール（enter-worktree.ts）と、それが使う
// GitWorktreeService（services/gitWorktreeService.ts）の単体テスト。git worktree（同じリポジトリの
// 別ブランチを別ディレクトリにチェックアウトする機能）を .qwen/worktrees/<slug> に作って作業場所を
// 切り替えるツールなので、次を検証する:
//  - slug（worktree 名）の検証: パストラバーサル（../）や `agent-` 予約プレフィックスを拒否
//  - 自動生成 slug / エージェント用 slug の形式とブランチ名の対応
//  - worktree 内からの入れ子作成の拒否、git 管理外ディレクトリでの失敗
//  - セッションマーカーファイル（どのセッションが作った worktree か）の読み書き
//  - exit_worktree ツールのメタデータ・権限・カスタム worktree.root 設定
// 一部のテストは実際に一時ディレクトリで git コマンドを実行する。

// 【補足】テスト用の最小限の Config モック。必要なメソッドだけを持つオブジェクトを
// `as unknown as Config` で無理やり Config 型として扱う（TypeScript の型は構造的なので、
// 実行時に呼ばれないメソッドは無くても動く。Java のように全メソッドの実装は不要）。

function makeMockConfig(targetDir = '/tmp/mock-repo'): Config {
  return {
    getTargetDir: vi.fn(() => targetDir),
    getWorktreeSymlinkDirectories: () => [],
  } as unknown as Config;
}

const validate = (slug: string) =>
  GitWorktreeService.validateUserWorktreeSlug(slug);

/** Runs `fn` in a fresh temp dir and removes the dir afterwards. （新しい一時ディレクトリで fn を実行し、終了後にディレクトリを削除する） */
async function withTmpDir(prefix: string, fn: (dir: string) => Promise<void>) {
  const tmp = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  try {
    await fn(tmp);
  } finally {
    await fs.rm(tmp, { recursive: true, force: true });
  }
}

// 【補足】ユーザー（またはモデル）が指定した worktree 名の検証。slug はそのままディレクトリ名・ブランチ名に
// 使われるため、不正な値を通すと意図しない場所にファイルを作ったり git の引数として解釈されたりする。
// 検証関数は問題なければ null、問題があればエラーメッセージ文字列を返す。
describe('GitWorktreeService.validateUserWorktreeSlug', () => {
  it('accepts simple slugs', () => {
    expect(validate('my-feature')).toBeNull();
    expect(validate('foo123')).toBeNull();
    expect(validate('foo.bar_baz-1')).toBeNull();
  });

  it('rejects empty', () => {
    expect(validate('')).toMatch(/non-empty/i);
  });

  it('rejects path-traversal patterns', () => {
    expect(validate('../etc/passwd')).not.toBeNull();
    expect(validate('a/b')).not.toBeNull();
    expect(validate('foo..bar')).toMatch(/must not.*\.\./i);
    expect(validate('.hidden')).toMatch(/must not start/i);
    expect(validate('-leadingdash')).toMatch(/must not start/i);
  });

  it('rejects disallowed characters', () => {
    expect(validate('a b')).not.toBeNull();
    expect(validate('a@b')).not.toBeNull();
  });

  it('rejects strings longer than 64 chars', () => {
    expect(validate('a'.repeat(65))).toMatch(/64/);
    expect(validate('a'.repeat(64))).toBeNull();
  });

  it('reserves the `agent-` prefix for ephemeral agent worktrees', () => {
    // User `agent-` slugs that do not match AGENT_WORKTREE_SLUG_PATTERN
    // (`agent-<7hex>`) are rejected so they cannot sit alongside the
    // ephemeral shape and confuse the sweep.
    //
    // 日本語
    // AGENT_WORKTREE_SLUG_PATTERN（`agent-<16進7桁>`）に一致しない `agent-` 始まりの slug は拒否する。
    // エージェント用の一時 worktree と紛らわしい名前が並ぶと、一時 worktree の掃除（sweep）処理が混乱するため。
    expect(validate('agent-feature')).toMatch(/reserved/i);
    expect(validate('agent-1234567g')).toMatch(/reserved/i); // 8 chars, non-hex （8 文字で 16 進でない）
    expect(validate('agent-12345678')).toMatch(/reserved/i); // 8 hex (too long) （16 進 8 桁で長すぎる）
    // Exact `agent-<7hex>` is what `generateAgentWorktreeSlug` produces; it
    // must validate so AgentTool isolation creates slugs via the same path.
    //
    // 日本語
    // ちょうど `agent-<16進7桁>` は generateAgentWorktreeSlug() が生成する形式。AgentTool の隔離実行
    // （サブエージェントを専用 worktree で動かす機能）も同じ検証経路で slug を作るので、これは通す必要がある。
    expect(validate('agent-aabbccd')).toBeNull();
    expect(validate('agent-1234567')).toBeNull();
    // The standalone word "agent" or a different prefix is fine.
    // 単独の "agent" や、別のプレフィックスなら問題ない。
    expect(validate('agent')).toBeNull();
    expect(validate('agentic')).toBeNull();
    expect(validate('my-agent')).toBeNull();
  });

  it('round-trip: every generated agent slug passes user validation', () => {
    // Regression guard: round 5 added the prefix reservation with
    // `startsWith` instead of `!matches pattern`, which silently broke EVERY
    // agent isolation invocation. Generated slugs MUST pass the validator.
    //
    // 日本語
    // 回帰防止: 以前（レビュー第 5 ラウンド）プレフィックス予約を「パターン不一致なら拒否」ではなく
    // `startsWith('agent-')` で実装してしまい、エージェント隔離の呼び出しがすべて黙って壊れた。
    // 生成された slug は必ず検証を通らなければならない（乱数なので 50 回試す）。
    for (let i = 0; i < 50; i++) {
      expect(validate(generateAgentWorktreeSlug())).toBeNull();
    }
  });
});

describe('generateAgentWorktreeSlug', () => {
  it('produces slugs that match AGENT_WORKTREE_SLUG_PATTERN', () => {
    for (let i = 0; i < 50; i++) {
      expect(generateAgentWorktreeSlug()).toMatch(AGENT_WORKTREE_SLUG_PATTERN);
    }
  });
});

describe('worktreeBranchForSlug', () => {
  it('prefixes the slug with WORKTREE_BRANCH_PREFIX', () => {
    expect(worktreeBranchForSlug('feat-x')).toBe(
      `${WORKTREE_BRANCH_PREFIX}feat-x`,
    );
    expect(worktreeBranchForSlug('agent-aabbccd')).toBe(
      `${WORKTREE_BRANCH_PREFIX}agent-aabbccd`,
    );
  });
});

describe('EnterWorktreeTool.execute', () => {
  // Real temp dirs so we exercise the actual git invocations.
  // 実際の一時ディレクトリを使い、本物の git 呼び出しを通して検証する。
  const enterFrom = (targetDir: string, name: string) =>
    new EnterWorktreeTool({
      getTargetDir: () => targetDir,
      getSessionId: () => 'mock',
    } as unknown as Config)
      .build({ name })
      .execute(new AbortController().signal);

  it('refuses nested invocation from inside a worktree', async () => {
    await withTmpDir('qwen-nested-', async (cwd) => {
      // A path that contains the nested-marker substring.
      // 入れ子判定用の部分文字列（.qwen/worktrees/）を含むパス。ここから enter_worktree を呼ぶと拒否されるはず。
      const nested = path.join(cwd, '.qwen', 'worktrees', 'inner');
      await fs.mkdir(nested, { recursive: true });
      const result = await enterFrom(nested, 'nope');
      expect(result.error?.message).toMatch(/already inside.*worktree/i);
    });
  });

  it('fails cleanly when cwd is not a git repository', async () => {
    await withTmpDir('qwen-no-git-', async (cwd) => {
      const result = await enterFrom(cwd, 'doesnt-matter');
      expect(result.error?.message).toMatch(/not a git repository/i);
    });
  });

  // 【補足】ツール実行時の中断シグナル（AbortSignal）が createUserWorktree() の第 3 引数 options.signal
  // にそのまま渡されることを確認する。渡らないと、ユーザーが Ctrl+C しても git 処理が止まらない。
  // createUserWorktree は spyOn で差し替え、実際の worktree は作らない（finally で元に戻す）。
  it('forwards the invocation signal to worktree creation', async () => {
    await withTmpDir('qwen-worktree-signal-', async (cwd) => {
      execFileSync('git', ['init', '-q', '-b', 'main'], { cwd });
      const create = vi
        .spyOn(GitWorktreeService.prototype, 'createUserWorktree')
        .mockResolvedValue({ success: false, error: 'test stopped creation' });
      const signal = new AbortController().signal;
      const tool = new EnterWorktreeTool(makeMockConfig(cwd));
      try {
        await tool.build({ name: 'signal-probe' }).execute(signal);
        expect(create).toHaveBeenCalledOnce();
        expect(create.mock.calls[0]?.[2]?.signal).toBe(signal);
      } finally {
        create.mockRestore();
      }
    });
  });
});

// 【補足】worktree ディレクトリ内に置くセッションマーカーファイル（WORKTREE_SESSION_FILE）の読み書き。
// どのセッションがこの worktree を作ったかを記録し、exit_worktree 側で所有者確認に使う。
describe('session marker round-trip', () => {
  it('write then read returns the same session id', async () => {
    await withTmpDir('qwen-wt-session-', async (tmp) => {
      await writeWorktreeSessionMarker(tmp, 'session-abc-123');
      expect(await readWorktreeSessionMarker(tmp)).toBe('session-abc-123');
      const onDisk = await fs.readFile(
        path.join(tmp, WORKTREE_SESSION_FILE),
        'utf8',
      );
      expect(onDisk.trim()).toBe('session-abc-123');
    });
  });

  it('returns null when the marker file is missing', async () => {
    await withTmpDir('qwen-wt-session-', async (tmp) => {
      expect(await readWorktreeSessionMarker(tmp)).toBeNull();
    });
  });

  it('returns null when the marker file is empty / whitespace', async () => {
    await withTmpDir('qwen-wt-session-', async (tmp) => {
      const file = path.join(tmp, WORKTREE_SESSION_FILE);
      await fs.writeFile(file, '   \n  \n', 'utf8');
      expect(await readWorktreeSessionMarker(tmp)).toBeNull();
    });
  });
});

describe('GitWorktreeService.generateAutoSlug', () => {
  it('produces a slug matching the {adj}-{noun}-{6hex} pattern', () => {
    for (let i = 0; i < 50; i++) {
      const slug = GitWorktreeService.generateAutoSlug();
      expect(slug).toMatch(/^[a-z]+-[a-z]+-[0-9a-f]{6}$/);
      expect(validate(slug)).toBeNull();
    }
  });

  it('uses a strong RNG so 100 consecutive slugs are unique', () => {
    // Math.random gave ~7% odds of a collision across 100 slugs (1/65k per
    // suffix); the randomBytes 6-hex suffix is essentially collision-free.
    //
    // 日本語
    // Math.random を使っていた頃は、100 個の slug で約 7% の確率で衝突していた（接尾辞あたり 1/65k）。
    // crypto の randomBytes による 16 進 6 桁の接尾辞なら、実質的に衝突しない。
    const seen = new Set<string>();
    for (let i = 0; i < 100; i++) {
      seen.add(GitWorktreeService.generateAutoSlug());
    }
    expect(seen.size).toBe(100);
  });
});

describe('GitWorktreeService.getUserWorktreesDir / getUserWorktreePath', () => {
  it('uses .qwen/worktrees under the project root', () => {
    // Use the cwd (which exists) so simple-git's existence check passes.
    // Expected paths use path.join so the separator matches the platform.
    //
    // 日本語
    // simple-git（git 操作ライブラリ）のディレクトリ存在チェックを通すため、実在する cwd を使う。
    // 期待パスは path.join で作り、OS ごとの区切り文字（/ や \）に合わせる。
    const root = process.cwd();
    const service = new GitWorktreeService(root);
    expect(service.getUserWorktreesDir()).toBe(
      path.join(root, '.qwen', 'worktrees'),
    );
    expect(service.getUserWorktreePath('feat-x')).toBe(
      path.join(root, '.qwen', 'worktrees', 'feat-x'),
    );
  });
});

describe('EnterWorktreeTool metadata', () => {
  const tool = () => new EnterWorktreeTool(makeMockConfig());

  it('exposes the correct tool name and display name', () => {
    expect(tool().name).toBe('enter_worktree');
    expect(tool().displayName).toBe('EnterWorktree');
  });

  it('rejects an explicitly invalid name during validation', () => {
    expect(tool().validateToolParams({ name: '../../etc' })).not.toBeNull();
  });

  it('accepts an undefined name', () => {
    expect(tool().validateToolParams({})).toBeNull();
  });

  it('accepts an empty-string name (treated as auto-generate)', () => {
    // Some models pass `{ name: '' }` for the optional `name`; `execute`
    // falls back to an auto-generated slug, so validation must not reject.
    //
    // 日本語
    // 省略可能な name に `{ name: '' }` を渡すモデルがある。execute は自動生成 slug にフォールバックするので、
    // 検証段階で拒否してはいけない。
    expect(tool().validateToolParams({ name: '' })).toBeNull();
  });
});

// 【補足】exit_worktree の既定の権限判定。worktree を削除する remove は破壊的操作なのでユーザー確認（ask）、
// 残して抜けるだけの keep は確認なしで許可（allow）。
describe('ExitWorktreeTool default permission', () => {
  it.each([
    ["returns 'ask' when action is 'remove'", 'remove', 'ask'],
    ["returns 'allow' when action is 'keep'", 'keep', 'allow'],
  ] as const)('%s', async (_title, action, permission) => {
    const inv = new ExitWorktreeTool(makeMockConfig()).build({
      name: 'foo',
      action,
    });
    expect(await inv.getDefaultPermission()).toBe(permission);
  });
});

describe('ExitWorktreeTool metadata and validation', () => {
  const tool = () => new ExitWorktreeTool(makeMockConfig());

  it('exposes the correct tool name', () => {
    expect(tool().name).toBe('exit_worktree');
    expect(tool().displayName).toBe('ExitWorktree');
  });

  it('requires action to be keep or remove', () => {
    const exit = tool();
    expect(
      exit.validateToolParams({
        name: 'foo',
        action: 'destroy' as 'keep' | 'remove',
      }),
    ).not.toBeNull();
    expect(exit.validateToolParams({ name: 'foo', action: 'keep' })).toBeNull();
    expect(
      exit.validateToolParams({ name: 'foo', action: 'remove' }),
    ).toBeNull();
  });

  it('rejects invalid name slugs', () => {
    expect(
      tool().validateToolParams({ name: 'a/b', action: 'remove' }),
    ).not.toBeNull();
  });
});

// 【補足】設定 worktree.root（worktree を作るディレクトリをプロジェクトルートからの相対で指定）を
// 使った場合の作成・削除の統合的な検証。R1-1 等はレビュー指摘の番号【推測】。
describe('EnterWorktreeTool and ExitWorktreeTool custom worktree.root (R1-1/R1-9/R1-16)', () => {
  // 【補足】コミットに必要な作者情報を環境変数で与え、利用者のグローバル/システム git 設定
  // （フックや署名設定など）の影響を受けないよう無効化した環境。
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Test',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test',
    GIT_COMMITTER_EMAIL: 'test@example.com',
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
  };

  async function initGitRepo(repoDir: string) {
    await fs.mkdir(repoDir, { recursive: true });
    execFileSync('git', ['init', '-q', '-b', 'main'], {
      cwd: repoDir,
      env: gitEnv,
    });
    await fs.writeFile(path.join(repoDir, 'README.md'), 'init\n');
    execFileSync('git', ['add', 'README.md'], { cwd: repoDir, env: gitEnv });
    execFileSync('git', ['commit', '-q', '-m', 'init', '--no-verify'], {
      cwd: repoDir,
      env: gitEnv,
    });
  }

  function makeRootConfig(targetDir: string, worktreeRoot?: string): Config {
    return {
      getTargetDir: vi.fn(() => targetDir),
      getWorktreeSymlinkDirectories: () => [],
      getWorktreeRoot: () => worktreeRoot,
      getSessionId: () => 'session-custom-root',
      getSessionService: () => ({
        getWorktreeSessionPath: () => path.join(targetDir, '.no-sidecar.json'),
      }),
    } as unknown as Config;
  }

  it('creates and removes under custom worktree.root, allows repo under matching parent dir, and blocks cross-root nesting', async () => {
    await withTmpDir('qwen-enter-custom-', async (base) => {
      const realBase = await fs.realpath(base);
      // Repo sits under `<base>/tmp/my-repo` while worktree.root is `tmp` (R1-1).
      // リポジトリは `<base>/tmp/my-repo` にあり、worktree.root も `tmp`。祖先パスに同名の `tmp` が
      // 含まれていても「既に worktree 内」と誤判定しないことを確かめる。
      const repoDir = path.join(realBase, 'tmp', 'my-repo');
      await initGitRepo(repoDir);

      // Invalid worktree.root fails cleanly without creating anything.
      // 不正な worktree.root（`../escape` のようにリポジトリ外を指す）は、何も作らずにきれいに失敗する。
      const invalidRes = await new EnterWorktreeTool(
        makeRootConfig(repoDir, '../escape'),
      )
        .build({ name: 'bad-root' })
        .execute(new AbortController().signal);
      expect(invalidRes.error?.message).toContain('Invalid worktree.root');

      // Valid custom root `tmp` succeeds even though `repoDir` has `/tmp/` ancestor.
      // repoDir の祖先に `/tmp/` があっても、正しいカスタムルート `tmp` なら成功する。
      const entered = await new EnterWorktreeTool(
        makeRootConfig(repoDir, 'tmp'),
      )
        .build({ name: 'feat-one' })
        .execute(new AbortController().signal);
      expect(entered.error).toBeUndefined();
      const createdPath = path.join(repoDir, 'tmp', 'feat-one');
      await expect(fs.access(createdPath)).resolves.toBeUndefined();

      // Switching worktree.root to `.wt-b` still refuses nested creation from
      // inside the linked worktree created under `tmp` (R1-9).
      // worktree.root を `.wt-b` に変えても、`tmp` 配下に作った worktree の中からの入れ子作成は拒否される
      // （パス文字列ではなく git の情報で worktree 内かを判定していることの確認）。
      const nested = await new EnterWorktreeTool(
        makeRootConfig(createdPath, '.wt-b'),
      )
        .build({ name: 'nested-nope' })
        .execute(new AbortController().signal);
      expect(nested.error?.message).toContain('Already inside a git worktree');

      // ExitWorktreeTool fails cleanly on invalid worktree.root.
      // exit_worktree も不正な worktree.root ではきれいに失敗する。
      const badExit = await new ExitWorktreeTool(
        makeRootConfig(repoDir, '../escape'),
      )
        .build({ name: 'feat-one', action: 'remove' })
        .execute(new AbortController().signal);
      expect(badExit.error?.message).toContain('Invalid worktree.root');

      // ExitWorktreeTool removes the custom-root worktree cleanly.
      // exit_worktree はカスタムルート配下の worktree を正しく削除する。
      const exited = await new ExitWorktreeTool(makeRootConfig(repoDir, 'tmp'))
        .build({ name: 'feat-one', action: 'remove' })
        .execute(new AbortController().signal);
      expect(exited.error).toBeUndefined();
      await expect(fs.access(createdPath)).rejects.toThrow();
    });
  });
});
