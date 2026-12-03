/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { CONFIG_DIR } from '../utils/paths.js';
import { discoverAndRegisterDynamicSkills } from './dynamicSkillDiscovery.js';
import { SkillManager } from './skillManager.js';
import type { Config } from '../config/config.js';
import { discoverJitContext } from '../tools/jit-context.js';

// 【補足】このファイルの役割: 動的スキル発見（dynamicSkillDiscovery.ts）を実ファイルシステムで
// 動かす結合テスト（integration test）。dynamicSkillDiscovery.test.ts はモックで呼び出し関係だけを
// 見るが、こちらは一時ディレクトリに本物の SKILL.md を置き、本物の SkillManager に登録されて
// 「ユーザー/モデルから見えるようになるか」までを確認する。
// 後半は tools/jit-context.ts の discoverJitContext() 経由で、git worktree（同じリポジトリの
// 別チェックアウト）で作業している場合に、元のプロジェクト（originalCwd）のスキルが読まれることを検証する。

describe('discoverAndRegisterDynamicSkills (real filesystem)', () => {
  let workspaceRoot: string;

  beforeEach(async () => {
    workspaceRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'jit-skill-'));
  });

  afterEach(async () => {
    await fs.rm(workspaceRoot, { recursive: true, force: true });
  });

  // 【補足】packages/frontend/.qwen/skills/jit-demo/SKILL.md を作り、最初は一覧に何も無いこと、
  // packages/frontend/src/file.ts を触ったことにして発見処理を呼ぶと、'jit-demo' が
  // 表示可能なスキル（getDisplayableSkills）に加わることを検証する。
  it('exposes a subdirectory skill once a file in that package is touched', async () => {
    const packageDir = path.join(workspaceRoot, 'packages', 'frontend');
    const skillRoot = path.join(packageDir, CONFIG_DIR, 'skills', 'jit-demo');
    await fs.mkdir(skillRoot, { recursive: true });
    await fs.writeFile(
      path.join(skillRoot, 'SKILL.md'),
      '---\ndescription: demo skill discovered just in time\n---\ndemo body\n',
    );

    const skillManager = new SkillManager();
    skillManager.setDisableBuiltinSkills(true);
    expect(skillManager.getDisplayableSkills()).toEqual([]);

    const changed = await discoverAndRegisterDynamicSkills({
      accessedPaths: [path.join(packageDir, 'src', 'file.ts')],
      cwd: workspaceRoot,
      skillManager,
    });

    expect(changed).toBe(true);
    // SkillCommandLoader builds the slash-command catalog from this list, so
    // membership here is what makes `/jit-demo` reachable after JIT discovery.
    //
    // 日本語
    // SkillCommandLoader はこの一覧からスラッシュコマンド（slash command）の一覧を組み立てる。
    // つまりここに含まれることが、JIT 発見後に `/jit-demo` を実行できるようになる条件。
    expect(
      skillManager.getDisplayableSkills().map((skill) => skill.name),
    ).toContain('jit-demo');
  });

  // 【補足】元プロジェクト（original）にだけスキル 'shared' を置き、worktree 'a' と 'b' の 2 セッションを
  // 同時に（Promise.all）読み込み、さらに 'a' を作り直した（rebuilt）セッションでも、
  // すべてで元プロジェクトのスキルが読み込まれることを検証する。
  // 発見の確認済みキャッシュは SkillManager ごと（WeakMap）に持つため、
  // セッション間で「確認済み」が共有されて片方だけ読み込まれない、という事故を防いでいることを担保する。
  it('loads shared project skills for concurrent worktrees and a rebuilt session', async () => {
    const originalCwd = path.join(workspaceRoot, 'original');
    const skillDir = path.join(originalCwd, 'pkg', CONFIG_DIR, 'skills', 'shared');
    await fs.mkdir(skillDir, { recursive: true });
    await fs.writeFile(
      path.join(skillDir, 'SKILL.md'),
      '---\ndescription: shared project skill\n---\noriginal body\n',
    );

    const loadSession = async (checkout: string) => {
      const worktreeCwd = path.join(workspaceRoot, checkout);
      const skillManager = new SkillManager();
      skillManager.setDisableBuiltinSkills(true);
      // 【補足】discoverJitContext が使うメソッドだけを持つ Config の偽オブジェクト。
      // `as unknown as Config` は型チェックを回避する二段キャスト（Java の強制キャストに近いが、実行時検査は無い）。
      // getWorktreeSettings が originalCwd を返すことで、worktree 内のパスを元プロジェクトのパスに読み替えさせる。
      const config = {
        getMemoryContextManager: () => undefined,
        getTargetDir: () => worktreeCwd,
        getWorktreeSettings: () => ({
          originalCwd,
          path: worktreeCwd,
          worktreeCwd,
        }),
        isTrustedFolder: () => true,
        isAgentSourceAllowed: () => true,
        shouldLoadSkillsFromAgentsDirectory: () => false,
        getSkillManager: () => skillManager,
        notifySkillsChanged: vi.fn(),
      } as unknown as Config;
      await discoverJitContext(config, path.join(worktreeCwd, 'pkg', 'file.ts'));
      return skillManager
        .getModelVisibleSkills()
        .map(({ name, body }) => ({ name, body }));
    };

    const concurrent = await Promise.all([loadSession('a'), loadSession('b')]);
    const rebuilt = await loadSession('a');
    for (const skills of [...concurrent, rebuilt]) {
      expect(skills).toEqual([{ name: 'shared', body: 'original body' }]);
    }
  });

  // 【補足】it.each はパラメータ化テスト（JUnit の @ParameterizedTest 相当）。%s に値が埋め込まれる。
  // プロジェクトがリポジトリ直下（''）の場合とサブディレクトリ（'apps/desktop'）の場合の両方で、
  // 元プロジェクトと worktree の双方に同名スキル 'jit-demo' があっても、モデルに見えるのは
  // 元プロジェクト側（body='original skill'、location も元プロジェクトのパス）であることを検証する。
  // frontmatter の paths（条件付き有効化のパターン）も元プロジェクト基準で照合される。
  // 最後に、作業ディレクトリ（getTargetDir）自体は worktree のままであることも確認する。
  it.each(['', 'apps/desktop'])(
    'loads JIT skills from the original project while executing in worktree subdirectory "%s"',
    async (projectSubdirectory) => {
      const originalCwd = path.join(
        workspaceRoot,
        'original',
        projectSubdirectory,
      );
      const worktreePath = path.join(workspaceRoot, 'checkout');
      const worktreeCwd = path.join(worktreePath, projectSubdirectory);
      for (const [cwd, body] of [
        [originalCwd, 'original skill'],
        [worktreeCwd, 'worktree skill'],
      ]) {
        const skillDir = path.join(
          cwd,
          'packages',
          'frontend',
          CONFIG_DIR,
          'skills',
          'jit-demo',
        );
        await fs.mkdir(skillDir, { recursive: true });
        await fs.writeFile(
          path.join(skillDir, 'SKILL.md'),
          `---\ndescription: scoped skill\npaths:\n  - "packages/frontend/**"\n---\n${body}\n`,
        );
      }
      const skillManager = new SkillManager();
      skillManager.setDisableBuiltinSkills(true);
      const config = {
        getMemoryContextManager: () => undefined,
        getTargetDir: () => worktreeCwd,
        getWorktreeSettings: () => ({
          originalCwd,
          path: worktreePath,
          worktreeCwd,
        }),
        isTrustedFolder: () => true,
        isAgentSourceAllowed: () => true,
        shouldLoadSkillsFromAgentsDirectory: () => false,
        getSkillManager: () => skillManager,
        notifySkillsChanged: vi.fn(),
      } as unknown as Config;

      await discoverJitContext(
        config,
        path.join(worktreeCwd, 'packages', 'frontend', 'file.ts'),
      );

      // 验证模型实际可见的内容与条件激活，避免仅断言发现器收到的路径。
      // （訳）発見処理に渡されたパスだけを確かめるのではなく、モデルに実際に見える内容と条件付き有効化を検証する。
      expect(skillManager.getModelVisibleSkills()).toEqual([
        expect.objectContaining({
          name: 'jit-demo',
          body: 'original skill',
          location: path.join(
            originalCwd,
            'packages',
            'frontend',
            CONFIG_DIR,
            'skills',
            'jit-demo',
            'SKILL.md',
          ),
        }),
      ]);
      expect(config.getTargetDir()).toBe(worktreeCwd);
    },
  );
});
