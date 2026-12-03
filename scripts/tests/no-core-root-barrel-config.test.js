import { existsSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { ESLint } from 'eslint';
import { legacyCoreBarrelImports } from '../../eslint.legacy-core-barrel-imports.mjs';

// 【補足】このファイルの役割: 「core のルートバレル（root barrel = パッケージの index.js で
// 全シンボルを再エクスポートしているまとめファイル）からの import を禁止する」2 種類の lint 設定が、
// リポジトリ直下の eslint.config.js に正しく配線されているかを実設定で確かめる結合テスト。
//   1. packages/core 内部: 自作ルール architecture/no-core-root-barrel-import
//      （eslint-rules/no-core-root-barrel-import.js）。core 自身が自分のバレルを import すると
//      循環 import の原因になるため禁止。
//   2. packages/cli: 標準ルール @typescript-eslint/no-restricted-imports で
//      '@qwen-code/qwen-code-core' ルートからの「値の」import を禁止。ルートを import すると
//      core 全体が評価され、cli のテストが遅くなる（issue #10908）ため。
// 既存の違反ファイルは eslint.legacy-core-barrel-imports.mjs の許可リストで除外されている。
// ルール単体のロジックは no-core-root-barrel-import.test.js が検証する。

describe('core root barrel flat-config integration', () => {
  // 【補足】core 側: 静的 import・`import type`・型位置の import('...')・動的 import() の
  // どの書き方でも検出され、tools/ 配下も対象であり、テストファイルだけは除外されることを確認する。
  // filePath は仮想パス（実在不要）で、設定の files/ignores とルール内のパス判定に使われる。
  it('reports production self-imports (static, type-only, inline-type, and dynamic), ignores tests', async () => {
    const eslint = new ESLint({
      cwd: process.cwd(),
      overrideConfigFile: 'eslint.config.js',
    });
    const [
      prodStatic,
      prodTypeOnly,
      prodInlineType,
      prodDynamic,
      prodToolsStatic,
      testStatic,
    ] = await Promise.all([
      eslint.lintText("import value from '../index.js';", {
        filePath: 'packages/core/src/core/fixture-boundary.ts',
      }),
      eslint.lintText("import type { Value } from '../index.js';", {
        filePath: 'packages/core/src/core/fixture-boundary.ts',
      }),
      eslint.lintText("type Value = import('../index.js').Value;", {
        filePath: 'packages/core/src/core/fixture-boundary.ts',
      }),
      eslint.lintText("import('../index.js');", {
        filePath: 'packages/core/src/core/fixture-boundary.ts',
      }),
      eslint.lintText("import value from '../index.js';", {
        filePath: 'packages/core/src/tools/foo.ts',
      }),
      eslint.lintText("import value from '../index.js';", {
        filePath: 'packages/core/src/core/fixture-boundary.test.ts',
      }),
    ]);

    const hasViolation = (results) =>
      results.some((r) =>
        r.messages.some(
          (m) => m.ruleId === 'architecture/no-core-root-barrel-import',
        ),
      );

    // production files: all import kinds are caught
    // 本番ファイル: すべての種類の import が検出される
    expect(hasViolation(prodStatic)).toBe(true);
    expect(hasViolation(prodTypeOnly)).toBe(true);
    expect(hasViolation(prodInlineType)).toBe(true);
    expect(hasViolation(prodDynamic)).toBe(true);
    expect(hasViolation(prodToolsStatic)).toBe(true);
    // test files stay exempt via the rule's own test/fixture exemption
    // テストファイルは、ルール自身が持つテスト/フィクスチャ除外の仕組みによって対象外のまま
    expect(hasViolation(testStatic)).toBe(false);
  });

  // 【補足】cli 側: ルートからの値 import・再エクスポート・'/index.js' サブパス経由は違反。
  // 一方、型だけの import（コンパイル時に消えるので実行時コストがない）、定義元モジュールの
  // 直接 import、テストファイル、レガシー許可リスト掲載ファイルは違反にならないことを確認する。
  it('reports cli production value imports from the core root, except type-only, tests, and legacy entries', async () => {
    const eslint = new ESLint({
      cwd: process.cwd(),
      overrideConfigFile: 'eslint.config.js',
    });
    const cliFile = 'packages/cli/src/ui/fixture-boundary.ts';
    const [
      valueImport,
      reExport,
      indexSubpath,
      typeOnly,
      inlineTypeOnly,
      ownerModule,
      testFile,
      legacyFile,
    ] = await Promise.all([
      eslint.lintText("import { Storage } from '@qwen-code/qwen-code-core';", {
        filePath: cliFile,
      }),
      eslint.lintText("export { Storage } from '@qwen-code/qwen-code-core';", {
        filePath: cliFile,
      }),
      eslint.lintText(
        "import { Storage } from '@qwen-code/qwen-code-core/index.js';",
        { filePath: cliFile },
      ),
      eslint.lintText(
        "import type { Config } from '@qwen-code/qwen-code-core';",
        { filePath: cliFile },
      ),
      eslint.lintText(
        "import { type Config } from '@qwen-code/qwen-code-core';",
        { filePath: cliFile },
      ),
      eslint.lintText(
        "import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';",
        { filePath: cliFile },
      ),
      eslint.lintText("import { Storage } from '@qwen-code/qwen-code-core';", {
        filePath: 'packages/cli/src/ui/fixture-boundary.test.ts',
      }),
      eslint.lintText("import { Storage } from '@qwen-code/qwen-code-core';", {
        filePath: legacyCoreBarrelImports[0],
      }),
    ]);

    const hasViolation = (results) =>
      results.some((r) =>
        r.messages.some(
          (m) => m.ruleId === '@typescript-eslint/no-restricted-imports',
        ),
      );

    expect(hasViolation(valueImport)).toBe(true);
    expect(hasViolation(reExport)).toBe(true);
    expect(hasViolation(indexSubpath)).toBe(true);
    expect(hasViolation(typeOnly)).toBe(false);
    expect(hasViolation(inlineTypeOnly)).toBe(false);
    expect(hasViolation(ownerModule)).toBe(false);
    expect(hasViolation(testFile)).toBe(false);
    expect(hasViolation(legacyFile)).toBe(false);
  });

  // 【補足】許可リストに、もう存在しないファイルが残っていないかを確認する。リネーム・削除後に
  // 古いパスが残ると、同名の新ファイルが意図せず除外される恐れがあるため、リストの陳腐化を防ぐ。
  it('lists only cli files that still exist', () => {
    const missing = legacyCoreBarrelImports.filter((file) => !existsSync(file));
    expect(missing).toEqual([]);
  });
});
