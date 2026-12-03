/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { ESLint } from 'eslint';

// 【補足】このファイルの役割: 自作 ESLint ルール architecture/no-utils-upward-import
// （eslint-rules/no-utils-upward-import.js）が、リポジトリ直下の eslint.config.js に正しく
// 組み込まれているかを、実設定を読み込んで確かめる結合テスト。
// このルールは packages/cli/src/utils/（他のどのディレクトリからも使われる最下層）から
// config/・ui/ などの上位ディレクトリへ「戻る」import を禁止し、依存の向きを一方通行に保つ（#9146）。
// ルール単体の細かいケースは no-utils-upward-import.test.js が検証する。

describe('utils upward-import flat-config integration', () => {
  // 【補足】同じ utils 配下の仮想ファイルに対して 8 パターンの import を lint し、
  // 「実行時に依存が残る import は違反」「コンパイルで完全に消える型 import は許可」を確認する。
  it('reports value imports but allows type-only upward imports', async () => {
    const eslint = new ESLint({
      cwd: process.cwd(),
      overrideConfigFile: 'eslint.config.js',
    });
    const [
      prodStatic,
      prodTypeOnly,
      prodExportTypeOnly,
      prodInlineType,
      prodMixedSpecifiers,
      prodTypeQuery,
      prodDynamic,
      testStatic,
    ] = await Promise.all([
      eslint.lintText("import value from '../config/settings.js';", {
        filePath: 'packages/cli/src/utils/fixture-boundary.ts',
      }),
      eslint.lintText(
        "import type { Settings } from '../config/settings.js';",
        {
          filePath: 'packages/cli/src/utils/fixture-boundary.ts',
        },
      ),
      eslint.lintText(
        "export type { Settings } from '../config/settings.js';",
        {
          filePath: 'packages/cli/src/utils/fixture-boundary.ts',
        },
      ),
      eslint.lintText(
        "import { type Settings } from '../config/settings.js';",
        {
          filePath: 'packages/cli/src/utils/fixture-boundary.ts',
        },
      ),
      eslint.lintText(
        "import { type Settings, loadSettings } from '../config/settings.js';",
        {
          filePath: 'packages/cli/src/utils/fixture-boundary.ts',
        },
      ),
      eslint.lintText(
        "type Settings = import('../config/settings.js').Settings;",
        {
          filePath: 'packages/cli/src/utils/fixture-boundary.ts',
        },
      ),
      eslint.lintText("import('../config/settings.js');", {
        filePath: 'packages/cli/src/utils/fixture-boundary.ts',
      }),
      eslint.lintText("import value from '../config/settings.js';", {
        filePath: 'packages/cli/src/utils/fixture-boundary.test.ts',
      }),
    ]);

    const hasViolation = (results) =>
      results.some((r) =>
        r.messages.some(
          (m) => m.ruleId === 'architecture/no-utils-upward-import',
        ),
      );

    // value imports (static and dynamic) are caught
    // 値の import（静的・動的とも）は検出される
    expect(hasViolation(prodStatic)).toBe(true);
    expect(hasViolation(prodDynamic)).toBe(true);
    // statement-level type-only imports are erased at compile time and stay
    // allowed
    // 文単位の型専用 import（`import type` 等）はコンパイル時に消去されるので許可されたまま
    expect(hasViolation(prodTypeOnly)).toBe(false);
    expect(hasViolation(prodExportTypeOnly)).toBe(false);
    expect(hasViolation(prodTypeQuery)).toBe(false);
    // inline type specifiers are NOT erased under this repo's
    // `verbatimModuleSyntax`: tsc emits `import {} from ...`, a runtime edge
    // that evaluates the target module, so the rule reports them
    // インライン型指定子（`import { type X }`）は、このリポジトリの `verbatimModuleSyntax` 設定下では
    // 消去されない: tsc は `import {} from ...` を出力し、これは対象モジュールを実行時に評価する
    // 依存（runtime edge）になるため、ルールは報告する
    // 【補足】verbatimModuleSyntax は「import 文は書いたとおりに残す」TypeScript 設定。
    // `import type {...}` だけが丸ごと消え、`import { type X }` は空の import として残る。
    expect(hasViolation(prodInlineType)).toBe(true);
    // a mixed value+type specifier list keeps the value edge, so it is
    // reported too (guards an exemption that tested only the type specifiers)
    // 値と型が混在した指定子リストは値の依存が残るので、これも報告される
    // （型指定子だけを見て除外してしまう実装ミスを防ぐ）
    expect(hasViolation(prodMixedSpecifiers)).toBe(true);
    // test files stay exempt via the rule's own test/fixture exemption
    // テストファイルは、ルール自身のテスト/フィクスチャ除外により対象外のまま
    expect(hasViolation(testStatic)).toBe(false);
  });
});
