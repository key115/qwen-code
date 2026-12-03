/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: skill-activation.ts の「条件付きスキル（conditional skill）」の有効化処理のテスト。
// SKILL.md の frontmatter に `paths:`（glob パターンの配列）を書いたスキルは最初は隠れており、
// モデルがツール呼び出しでそのパターンに一致するファイルに触れたときに初めて有効化される。
// 検証対象:
// 1. splitConditionalSkills(): paths の有無で「常時有効」と「条件付き」に振り分ける
// 2. SkillActivationRegistry.matchAndConsume(): 触れたファイルパスに一致するスキルを 1 回だけ有効化する
// 3. resolveProjectRelativePath(): 絶対パスをプロジェクトルート相対・スラッシュ区切りに正規化する
// 4. coreToolScheduler の extractToolFilePaths() と組み合わせた結合動作、シンボリックリンク経由のパス
// レジストリは turn-skill-snapshot.ts で生成され、coreToolScheduler がツール呼び出しのパスを渡す。
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  SkillActivationRegistry,
  resolveProjectRelativePath,
  splitConditionalSkills,
} from './skill-activation.js';
import type { SkillConfig } from './types.js';

// 【補足】テスト用の SkillConfig を作るファクトリー。Partial<SkillConfig> は全プロパティを省略可能にした型で、
// 指定しなかった必須項目には既定値を入れる。末尾の `...overrides` で指定値を最終的に優先させる。
function makeSkill(overrides: Partial<SkillConfig>): SkillConfig {
  return {
    name: overrides.name ?? 'test-skill',
    description: overrides.description ?? 'desc',
    body: overrides.body ?? '',
    level: overrides.level ?? 'project',
    filePath: overrides.filePath ?? '/proj/.qwen/skills/test/SKILL.md',
    ...overrides,
  };
}

/** Registry over one `makeSkill` per entry, rooted at `/project` by default. （`makeSkill` でエントリごとにスキルを作ったレジストリ。ルートは既定で `/project`。） */
function registry(skills: Array<Partial<SkillConfig>>, root = '/project') {
  return new SkillActivationRegistry(skills.map(makeSkill), root);
}

// 【補足】paths が無い・空配列なら常時有効（unconditional）、1 つ以上あれば条件付き（conditional）に分類されることを確認する。
describe('splitConditionalSkills', () => {
  it('treats skills without paths as unconditional', async () => {
    const skills = [makeSkill({ name: 'a' })];
    const { unconditional, conditional } = splitConditionalSkills(skills);
    expect(unconditional).toHaveLength(1);
    expect(conditional).toHaveLength(0);
  });

  it('treats empty paths array as unconditional', async () => {
    const skills = [makeSkill({ name: 'a', paths: [] })];
    const { unconditional, conditional } = splitConditionalSkills(skills);
    expect(unconditional).toHaveLength(1);
    expect(conditional).toHaveLength(0);
  });

  it('classifies skills with non-empty paths as conditional', async () => {
    const skills = [
      makeSkill({ name: 'a' }),
      makeSkill({ name: 'b', paths: ['src/**/*.tsx'] }),
    ];
    const { unconditional, conditional } = splitConditionalSkills(skills);
    expect(unconditional.map((s) => s.name)).toEqual(['a']);
    expect(conditional.map((s) => s.name)).toEqual(['b']);
  });
});

// 【補足】matchAndConsume(path) は「そのパスで新たに有効化されたスキル名」の配列を返す（consume=一度有効化したら
// 以後は返さない）。totalCount は登録された条件付きスキル数、activatedCount は有効化済みの数。
describe('SkillActivationRegistry', () => {
  const tsxHelper = () =>
    registry([{ name: 'tsx-helper', paths: ['src/**/*.tsx'] }]);

  it('returns empty when no conditional skills are registered', async () => {
    const reg = registry([]);
    expect(await reg.matchAndConsume('/project/src/App.tsx')).toEqual([]);
    expect(reg.totalCount).toBe(0);
  });

  it('activates a conditional skill when a matching path is touched', async () => {
    const reg = tsxHelper();
    const newly = await reg.matchAndConsume('/project/src/App.tsx');
    expect(newly).toEqual(['tsx-helper']);
    expect(reg.isActivated('tsx-helper')).toBe(true);
    expect(reg.activatedCount).toBe(1);
  });

  // 【補足】同じスキルが 2 回目に一致しても再度は返さないこと（毎回システムリマインダーを出さないため）を確認する。
  it('does not re-activate an already-active skill on subsequent matches', async () => {
    const reg = tsxHelper();
    expect(await reg.matchAndConsume('/project/src/A.tsx')).toEqual([
      'tsx-helper',
    ]);
    // Second touch of the same pattern returns nothing new. （同じパターンに 2 回目に触れても、新たに有効化されるものは無い。）
    expect(await reg.matchAndConsume('/project/src/B.tsx')).toEqual([]);
    expect(reg.activatedCount).toBe(1);
  });

  it('returns empty for paths that do not match any skill', async () => {
    const reg = tsxHelper();
    expect(await reg.matchAndConsume('/project/lib/utils.py')).toEqual([]);
  });

  // 【補足】1 ファイルが複数スキルの glob に一致する場合、すべて同時に有効化されることを確認する。
  it('activates multiple skills whose globs overlap on a single file', async () => {
    const reg = registry([
      { name: 'tsx-helper', paths: ['src/**/*.tsx'] },
      { name: 'app-helper', paths: ['src/App.tsx'] },
    ]);
    const newly = await reg.matchAndConsume('/project/src/App.tsx');
    expect(newly.sort()).toEqual(['app-helper', 'tsx-helper']);
  });

  // 【補足】相対パスはプロジェクトルート基準で解決されることを確認する。
  it('accepts relative file paths by resolving against the project root', async () => {
    const reg = tsxHelper();
    expect(await reg.matchAndConsume('src/App.tsx')).toEqual(['tsx-helper']);
  });

  // 【補足】プロジェクトルート外のパスでは、glob 的に一致しうるパターンでも有効化しないことを確認する。
  it('ignores paths outside the project root', async () => {
    const reg = tsxHelper();
    expect(await reg.matchAndConsume('/other/project/src/App.tsx')).toEqual([]);
    expect(reg.activatedCount).toBe(0);
  });

  // 【補足】1 スキルに複数パターンがある場合はいずれかに一致すれば有効化（OR 条件）、ただし有効化は 1 回だけ。
  it('supports multiple glob patterns per skill (OR semantics)', async () => {
    const reg = registry([
      { name: 'multi', paths: ['src/**/*.tsx', 'test/**/*.ts'] },
    ]);
    // Both patterns should activate the same skill, but only once total. （どちらのパターンでも同じスキルが有効化されるが、合計で 1 回だけ。）
    expect(await reg.matchAndConsume('/project/test/foo.ts')).toEqual([
      'multi',
    ]);
    expect(await reg.matchAndConsume('/project/src/Bar.tsx')).toEqual([]);
  });

  it('activates broad globs on dotfiles too (dot: true semantics)', async () => {
    // Regression: picomatch `dot: false` silently excluded `.eslintrc.js`,
    // `.env`, `.github/*.yml` from broad globs. Activation means "the model
    // touched a matching file"; gitignore-style hidden-file exclusion is wrong.
    // 日本語
    // 回帰テスト: picomatch の `dot: false` だと、`.eslintrc.js`、`.env`、`.github/*.yml` のような
    // ドットファイルが広い glob から黙って除外されていた。有効化の意味は「モデルが一致するファイルに
    // 触れた」ことなので、gitignore 風に隠しファイルを除外するのは誤り。
    const reg = registry([{ name: 'lint-helper', paths: ['**/*.js'] }]);
    expect(await reg.matchAndConsume('/project/.eslintrc.js')).toEqual([
      'lint-helper',
    ]);
  });

  it('survives an invalid picomatch pattern (drops it, keeps the rest)', async () => {
    // Regression: picomatch throws on pathological patterns (oversized
    // strings, broken extglob nesting), which used to escape the constructor
    // and abort skill loading. Now the bad pattern is dropped with a debug log
    // and the rest still compile. ~70 KB exceeds picomatch's 65,536-char limit.
    // 日本語
    // 回帰テスト: picomatch は異常なパターン（長すぎる文字列、壊れた extglob の入れ子）で例外を投げ、
    // それがコンストラクターの外へ漏れてスキル読み込み全体を中断させていた。現在は不正なパターンを
    // デバッグログ付きで捨て、残りはコンパイルされる。約 70 KB は picomatch の 65,536 文字の上限を超える。
    const bigPattern = 'a'.repeat(70_000);
    const reg = registry([
      { name: 'mixed', paths: [bigPattern, 'src/**/*.ts'] },
    ]);
    expect(reg.totalCount).toBe(1);
    // The good pattern still works. （正常なパターンは引き続き機能する。）
    expect(await reg.matchAndConsume('/project/src/App.ts')).toEqual(['mixed']);
  });

  it('rejects an absolute relative path (Windows cross-drive case)', async () => {
    // Regression: on Windows `path.relative('C:\\project', 'D:\\other')` is
    // absolute (`D:\\other`); after backslash normalization broad globs like
    // `**/*.ts` false-matched, so absolute relative paths must be rejected
    // before normalization. On POSIX this scenario hits the `..` guard
    // instead; either way paths outside the project root must return [].
    // 日本語
    // 回帰テスト: Windows では `path.relative('C:\\project', 'D:\\other')` が絶対パス（`D:\\other`）になる。
    // バックスラッシュを正規化した後だと `**/*.ts` のような広い glob に誤一致していたので、
    // 相対パスが絶対パスになったものは正規化の前に拒否しなければならない。POSIX ではこの状況は
    // 代わりに `..` のガードに引っかかる。いずれにせよ、プロジェクトルート外のパスは [] を返す必要がある。
    const reg = registry([{ name: 'broad', paths: ['**/*.ts'] }]);
    expect(await reg.matchAndConsume('/totally/other/place/file.ts')).toEqual(
      [],
    );
    expect(reg.activatedCount).toBe(0);
  });
});

describe('resolveProjectRelativePath', () => {
  // Pure helper, exercised directly with `path.win32` so the Windows-specific
  // cross-drive branch is testable on POSIX CI runners.
  // 日本語: 純粋なヘルパー関数なので `path.win32` を渡して直接テストし、Windows 固有の
  // ドライブ違いの分岐を POSIX の CI ランナーでも検証できるようにする。
  // 【補足】it.each は表形式のパラメータ化テスト（JUnit の @ParameterizedTest に相当）。
  // 各行は [タイトル, ファイル, ルート, path 実装, 期待値] で、'%s' にタイトルが入る。
  it.each([
    [
      'returns the forward-slash-normalized relative path for in-project files (POSIX)',
      '/project/src/App.tsx',
      '/project',
      path.posix,
      'src/App.tsx',
    ],
    [
      'returns null for paths outside the project root (POSIX, `..` prefix)',
      '/elsewhere/foo.ts',
      '/project',
      path.posix,
      null,
    ],
    // Direct exercise of the `path.isAbsolute(rawRelativePath)` branch:
    // `path.win32.relative('C:\\project', 'D:\\other\\file.ts')` is absolute;
    // without the guard the helper would return `D:/other/file.ts`, which
    // false-matches a broad glob such as `**/*.ts`.
    // 日本語
    // `path.isAbsolute(rawRelativePath)` の分岐を直接テストする:
    // `path.win32.relative('C:\\project', 'D:\\other\\file.ts')` は絶対パスになる。
    // ガードが無いとヘルパーは `D:/other/file.ts` を返し、`**/*.ts` のような広い glob に誤一致する。
    [
      'returns null for Windows cross-drive paths (different drive letter)',
      'D:\\other\\file.ts',
      'C:\\project',
      path.win32,
      null,
    ],
    [
      'normalizes backslashes for in-project Windows paths',
      'C:\\project\\src\\App.tsx',
      'C:\\project',
      path.win32,
      'src/App.tsx',
    ],
  ])('%s', (_title, file, root, pathImpl, expected) => {
    expect(resolveProjectRelativePath(file, root, pathImpl)).toBe(expected);
  });
});

describe('extractToolFilePaths → SkillActivationRegistry integration', () => {
  // These tests `await import('../core/coreToolScheduler.js')` just to reach
  // one pure helper, but that drags in the whole scheduler module graph cold.
  // Under a contended CI runner, that can cross the 5s default timeout.
  // 日本語
  // これらのテストは純粋なヘルパー 1 つにたどり着くためだけに `await import('../core/coreToolScheduler.js')`
  // しているが、それによりスケジューラーのモジュール依存グラフ全体を冷えた状態から読み込むことになる。
  // 負荷の高い CI ランナーでは既定の 5 秒タイムアウトを超えることがある。
  // 【補足】そのため各 it の第 3 引数でタイムアウトを 30_000 ミリ秒に延ばしている。

  // Regression: feed the real candidate output for a `glob` call into the
  // registry end-to-end. The earlier per-field extraction (path and pattern as
  // separate candidates) silently failed to activate skills keyed on the
  // joined effective selector, and no test exercised that path.
  // 日本語
  // 回帰テスト: `glob` 呼び出しに対する本物の候補出力を、レジストリまで端から端まで流す。
  // 以前の項目ごとの抽出（path と pattern を別々の候補にする）では、両者を結合した実際のセレクター
  // （例: `src/**/*.ts`）をキーにしたスキルが黙って有効化されず、その経路を検証するテストも無かった。
  async function activateFromGlob(
    globArgs: { path: string; pattern: string },
    skill: Partial<SkillConfig>,
  ): Promise<Set<string>> {
    const { extractToolFilePaths } = await import(
      '../core/coreToolScheduler.js'
    );
    const candidates = extractToolFilePaths('glob', globArgs);
    const reg = registry([skill]);
    // Hand each candidate to the registry the way coreToolScheduler does;
    // collect the union.
    // 日本語: coreToolScheduler と同じやり方で各候補をレジストリに渡し、和集合を集める。
    const activated = new Set<string>();
    for (const c of candidates) {
      for (const n of await reg.matchAndConsume(c)) activated.add(n);
    }
    return activated;
  }

  // 【補足】glob({ path: "src", pattern: "**/*.ts" }) が結合された候補 `src/**/*.ts` を生み、
  // paths: ['src/**/*.ts'] のスキルを有効化することを確認する。
  it('activates a skill keyed on src/**/*.ts from glob({ path: "src", pattern: "**/*.ts" })', async () => {
    const activated = await activateFromGlob(
      { path: 'src', pattern: '**/*.ts' },
      { name: 'tsx-helper', paths: ['src/**/*.ts'] },
    );
    expect(Array.from(activated)).toEqual(['tsx-helper']);
  }, 30_000);

  // 【補足】glob の path がプロジェクト外（/tmp/external）なら、広い glob のスキルでも有効化しないことを確認する。
  it('does NOT activate from external glob.path (project-root guard wins)', async () => {
    const activated = await activateFromGlob(
      { path: '/tmp/external', pattern: '**/*.ts' },
      { name: 'broad', paths: ['**/*.ts'] },
    );
    expect(activated.size).toBe(0);
  }, 30_000);

  const tempRoot = () => fs.mkdtemp(path.join(os.tmpdir(), 'symlink-test-'));

  // 【補足】シンボリックリンク経由のパスでも、realpath で実体パスに解決して一致判定することを確認する。
  // Windows ではシンボリックリンク作成に権限が要るため it.skipIf でスキップする。
  it.skipIf(process.platform === 'win32')(
    'activates skills when file is reached via symlinked directory',
    async () => {
      const testRoot = await tempRoot();
      const projectRoot = path.join(testRoot, 'project');
      const srcDir = path.join(projectRoot, 'src');
      await fs.mkdir(srcDir, { recursive: true });
      const symlinkDir = path.join(projectRoot, 'symlink-to-src');
      await fs.symlink(srcDir, symlinkDir);
      // Create the actual file so realpath can resolve it （realpath で解決できるよう、実ファイルを作成しておく）
      await fs.writeFile(path.join(srcDir, 'App.tsx'), '// test');

      const reg = registry(
        [{ name: 'tsx-helper', paths: ['src/**/*.tsx'] }],
        projectRoot,
      );
      // Access file via symlinked path （シンボリックリンク経由のパスでファイルにアクセスする）
      const result = await reg.matchAndConsume(
        path.join(symlinkDir, 'App.tsx'),
      );
      expect(result).toEqual(['tsx-helper']);

      await fs.rm(testRoot, { recursive: true, force: true });
    },
  );

  // 【補足】プロジェクトルート自体がシンボリックリンクの場合も、ルートとファイルの両方を実体パスにそろえて
  // 比較するので一致することを確認する。
  it.skipIf(process.platform === 'win32')(
    'activates skills when project root itself is a symlink',
    async () => {
      const testRoot = await tempRoot();
      const realProject = path.join(testRoot, 'real-project');
      await fs.mkdir(realProject, { recursive: true });
      const srcDir = path.join(realProject, 'src');
      await fs.mkdir(srcDir, { recursive: true });
      const symlinkProject = path.join(testRoot, 'symlink-project');
      await fs.symlink(realProject, symlinkProject);
      // Create the actual file so realpath can resolve it （realpath で解決できるよう、実ファイルを作成しておく）
      await fs.writeFile(path.join(srcDir, 'foo.ts'), '// test');

      const reg = registry(
        [{ name: 'ts-helper', paths: ['src/**/*.ts'] }],
        symlinkProject,
      );
      const result = await reg.matchAndConsume(
        path.join(symlinkProject, 'src', 'foo.ts'),
      );
      expect(result).toEqual(['ts-helper']);

      await fs.rm(testRoot, { recursive: true, force: true });
    },
  );
});
