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
import { discoverSkillDirsForPaths } from './discoverSkillDirs.js';

// 【補足】このファイルの役割: discoverSkillDirs.ts の discoverSkillDirsForPaths() の単体テスト。
// この関数は、ツール（Read/Edit/Write など）が触ったファイルの場所から作業ルート（cwd）に向かって
// 親ディレクトリをさかのぼり（walk-up）、途中の階層にある `${CONFIG_DIR}/skills/`（通常 .qwen/skills/）
// を見つけて返す。モノレポ（monorepo）のサブパッケージごとに置かれたスキルを、
// そのパッケージのファイルを触ったタイミングで自動的に読み込む（動的スキル）ための仕組み。
// 呼び出し元は dynamicSkillDiscovery.ts の discoverDynamicSkills 系の処理。
// テストは一時ディレクトリに実際のフォルダ構造を作って検証する。

// 【補足】.gitignore 判定（isPathGitignored）はモック化し、既定では「無視されない（false）」を返す。
// 実際の git リポジトリが無い一時ディレクトリでも動くようにするため。
// gitignore されたケースは 'should skip gitignored skill directories' で個別に true に差し替える。
vi.mock('../utils/gitignore.js', () => ({
  isPathGitignored: vi.fn().mockResolvedValue(false),
}));

describe('discoverSkillDirsForPaths', () => {
  let testRootDir: string;

  beforeEach(async () => {
    testRootDir = await fs.mkdtemp(
      path.join(os.tmpdir(), 'discover-skill-dirs-test-'),
    );
  });

  afterEach(async () => {
    await fs.rm(testRootDir, { recursive: true, force: true });
    vi.restoreAllMocks();
  });

  it(`should discover ${CONFIG_DIR}/skills/ in intermediate directories`, async () => {
    // Create: testRoot/packages/frontend/${CONFIG_DIR}/skills/
    // testRoot/packages/frontend/${CONFIG_DIR}/skills/ を作成する
    const skillsDir = path.join(
      testRootDir,
      'packages',
      'frontend',
      CONFIG_DIR,
      'skills',
    );
    await fs.mkdir(skillsDir, { recursive: true });

    // Simulate accessing: testRoot/packages/frontend/src/App.tsx
    // testRoot/packages/frontend/src/App.tsx へのアクセスを模擬する
    // 【補足】src → frontend とさかのぼる途中で frontend/.qwen/skills が見つかるはず。
    const filePath = path.join(
      testRootDir,
      'packages',
      'frontend',
      'src',
      'App.tsx',
    );

    const result = await discoverSkillDirsForPaths([filePath], testRootDir);

    expect(result).toContain(skillsDir);
  });

  // 【補足】旧来（legacy）の `.agents/skills/` は既定では探索対象外であることを検証する。
  // loadFromAgentsDirectory オプションを有効にしたときだけ探索する（次のテスト）。
  it('should not discover .agents/skills/ in intermediate directories', async () => {
    const agentSkillsDir = path.join(
      testRootDir,
      'packages',
      'backend',
      '.agents',
      'skills',
    );
    await fs.mkdir(agentSkillsDir, { recursive: true });

    const filePath = path.join(
      testRootDir,
      'packages',
      'backend',
      'src',
      'index.ts',
    );

    const result = await discoverSkillDirsForPaths([filePath], testRootDir);

    expect(result).not.toContain(agentSkillsDir);
  });

  // 【補足】loadFromAgentsDirectory: true のときは `.agents/skills/` も候補に含まれることを検証する。
  it('discovers .agents/skills in intermediate directories when enabled', async () => {
    const agentSkillsDir = path.join(
      testRootDir,
      'packages',
      'backend',
      '.agents',
      'skills',
    );
    await fs.mkdir(agentSkillsDir, { recursive: true });
    const filePath = path.join(
      testRootDir,
      'packages',
      'backend',
      'src',
      'index.ts',
    );

    const result = await discoverSkillDirsForPaths(
      [filePath],
      testRootDir,
      { loadFromAgentsDirectory: true },
    );

    expect(result).toContain(agentSkillsDir);
  });

  // 【補足】`.qwen` が `.agents` へのシンボリックリンク（symlink）になっていて、
  // `.qwen/skills` と `.agents/skills` が実体として同じディレクトリを指す場合、
  // realpath で実体パスを比較して 1 件にまとめる（同じスキルを二重に読み込まない）ことを検証する。
  it('deduplicates configured and legacy directories that resolve to the same path', async () => {
    const packageDir = path.join(testRootDir, 'packages', 'backend');
    const agentSkillsDir = path.join(packageDir, '.agents', 'skills');
    await fs.mkdir(agentSkillsDir, { recursive: true });
    await fs.symlink(
      path.join(packageDir, '.agents'),
      path.join(packageDir, CONFIG_DIR),
      'dir',
    );

    const result = await discoverSkillDirsForPaths(
      [path.join(packageDir, 'src', 'index.ts')],
      testRootDir,
      { loadFromAgentsDirectory: true },
    );

    expect(result).toHaveLength(1);
  });

  it('should NOT discover skills in cwd itself (only intermediate dirs)', async () => {
    // Skills in the root `${CONFIG_DIR}/skills/` are already loaded as project skills
    // ルート直下の `${CONFIG_DIR}/skills/` のスキルは、すでにプロジェクトスキルとして読み込み済み
    // 【補足】そのため cwd 自身は探索の上限（その手前まで）であり、結果に含めない。
    const rootSkillsDir = path.join(testRootDir, CONFIG_DIR, 'skills');
    await fs.mkdir(rootSkillsDir, { recursive: true });

    // File is directly in cwd — no intermediate directories to walk
    // ファイルが cwd 直下にある — さかのぼる中間ディレクトリが無い
    const filePath = path.join(testRootDir, 'file.ts');

    const result = await discoverSkillDirsForPaths([filePath], testRootDir);

    expect(result).not.toContain(rootSkillsDir);
  });

  it('should return deepest directories first', async () => {
    // Create two skill directories at different depths
    // 深さの異なる 2 つのスキルディレクトリを作る
    // 【補足】深い（ファイルに近い）ディレクトリのスキルほど具体的なので先に返す仕様。
    // 呼び出し側はこの順序でスキルを登録し、優先度判定に使う。
    const deepSkillsDir = path.join(
      testRootDir,
      'packages',
      'frontend',
      'src',
      CONFIG_DIR,
      'skills',
    );
    const shallowSkillsDir = path.join(
      testRootDir,
      'packages',
      'frontend',
      CONFIG_DIR,
      'skills',
    );
    await fs.mkdir(deepSkillsDir, { recursive: true });
    await fs.mkdir(shallowSkillsDir, { recursive: true });

    const filePath = path.join(
      testRootDir,
      'packages',
      'frontend',
      'src',
      'components',
      'Button.tsx',
    );

    const result = await discoverSkillDirsForPaths([filePath], testRootDir);

    expect(result.length).toBeGreaterThanOrEqual(2);
    // Deepest should come first
    // 最も深いものが先頭に来るべき
    const deepIdx = result.indexOf(deepSkillsDir);
    const shallowIdx = result.indexOf(shallowSkillsDir);
    expect(deepIdx).toBeLessThan(shallowIdx);
  });

  // 【補足】checkedDirs（確認済みディレクトリの集合）を呼び出し側が持ち回すことで、
  // 2 回目以降は同じディレクトリを再チェックしない（stat の重複実行を避ける）ことを検証する。
  // セッション中に何度もファイルを触るため、毎回ファイルシステムを走査するのは無駄になる。
  it('should not re-discover already checked directories', async () => {
    const skillsDir = path.join(
      testRootDir,
      'packages',
      'lib',
      CONFIG_DIR,
      'skills',
    );
    await fs.mkdir(skillsDir, { recursive: true });

    const filePath = path.join(
      testRootDir,
      'packages',
      'lib',
      'src',
      'index.ts',
    );

    const options = { checkedDirs: new Set<string>() };
    // First call discovers it
    // 1 回目の呼び出しで発見される
    const result1 = await discoverSkillDirsForPaths([filePath], testRootDir, options);
    expect(result1).toContain(skillsDir);

    // Second call should return empty (already checked)
    // 2 回目は空を返すべき（確認済みのため）
    const result2 = await discoverSkillDirsForPaths([filePath], testRootDir, options);
    expect(result2).toHaveLength(0);
  });

  it('should handle non-existent intermediate directories gracefully', async () => {
    // No skill directories exist anywhere
    // どこにもスキルディレクトリが存在しない
    // 【補足】存在しないパスへの stat は例外になるが、それを握りつぶして空配列を返すことを検証する。
    const filePath = path.join(
      testRootDir,
      'packages',
      'app',
      'src',
      'main.ts',
    );

    const result = await discoverSkillDirsForPaths([filePath], testRootDir);
    expect(result).toHaveLength(0);
  });

  // 【補足】gitignore 対象（例: node_modules 配下）のスキルディレクトリは読み込まないことを検証する。
  // 依存パッケージに同梱された .qwen/skills を勝手にスキルとして取り込むのを防ぐため。
  // 冒頭の vi.mock で作ったモックを vi.mocked() で取り出し、このテストだけ true を返すよう差し替える。
  it('should skip gitignored skill directories', async () => {
    const { isPathGitignored } = await import('../utils/gitignore.js');
    const mockIsPathGitignored = vi.mocked(isPathGitignored);
    mockIsPathGitignored.mockResolvedValue(true);

    const skillsDir = path.join(
      testRootDir,
      'node_modules',
      'some-pkg',
      CONFIG_DIR,
      'skills',
    );
    await fs.mkdir(skillsDir, { recursive: true });

    const filePath = path.join(
      testRootDir,
      'node_modules',
      'some-pkg',
      'src',
      'index.ts',
    );

    const result = await discoverSkillDirsForPaths([filePath], testRootDir);
    expect(result).not.toContain(skillsDir);
  });

  // 【補足】複数ファイルを一度に渡した場合、それぞれの祖先にあるスキルディレクトリをすべて返すことを検証する。
  it('should handle multiple file paths', async () => {
    const frontendSkillsDir = path.join(
      testRootDir,
      'packages',
      'frontend',
      CONFIG_DIR,
      'skills',
    );
    const backendSkillsDir = path.join(
      testRootDir,
      'packages',
      'backend',
      CONFIG_DIR,
      'skills',
    );
    await fs.mkdir(frontendSkillsDir, { recursive: true });
    await fs.mkdir(backendSkillsDir, { recursive: true });

    const filePaths = [
      path.join(testRootDir, 'packages', 'frontend', 'src', 'App.tsx'),
      path.join(testRootDir, 'packages', 'backend', 'src', 'server.ts'),
    ];

    const result = await discoverSkillDirsForPaths(filePaths, testRootDir);

    expect(result).toContain(frontendSkillsDir);
    expect(result).toContain(backendSkillsDir);
  });
});
