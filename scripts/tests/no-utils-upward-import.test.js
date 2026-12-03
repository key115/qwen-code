/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { Linter } from 'eslint';
import rule from '../../eslint-rules/no-utils-upward-import.js';

// 【補足】このファイルの役割: 自作 ESLint ルール no-utils-upward-import
// （eslint-rules/no-utils-upward-import.js）のロジック単体テスト。
// packages/cli/src/utils/ は他のすべてのディレクトリから import される「葉（leaf）」の層なので、
// そこから config/・ui/・i18n/ など上位のドメインディレクトリへ戻る import を禁止する（#9146）。
// 逆向きの依存があると循環 import や、utils を使うだけで UI まで読み込まれる問題が起きる。
// ルールは import パスを実際に解決し、utils ディレクトリの外に出るかどうかで判定する。
// 実設定（eslint.config.js）での配線は no-utils-upward-import-config.test.js が確認する。

// 【補足】ルールを 1 つ登録した Linter でコードを検査する補助関数。filename は仮想パスでよく、
// 「utils の本番ファイルか」「相対パスの解決基準」の判定に使われる。

function runRule(code, filename) {
  const linter = new Linter({ configType: 'eslintrc' });
  linter.defineRule('architecture/no-utils-upward-import', rule);
  return linter.verify(
    code,
    {
      parserOptions: { ecmaVersion: 'latest', sourceType: 'module' },
      rules: { 'architecture/no-utils-upward-import': 'error' },
    },
    { filename },
  );
}

describe('no-utils-upward-import', () => {
  // 【補足】it.each による表形式テスト。各行 [import 元, import パス] がいずれも utils の外
  // （config/, ui/, i18n/, nonInteractive/）に出るので違反 1 件になることを確認する。
  // 'src/config/...' は cli の baseUrl（packages/cli/ 基準）での書き方。
  it.each([
    ['packages/cli/src/utils/deepMerge.ts', '../config/settings.js'],
    [
      'packages/cli/src/utils/housekeeping/cleanup.ts',
      '../../config/settings.js',
    ],
    ['packages/cli/src/utils/foo.ts', '../ui/commands/types.js'],
    ['packages/cli/src/utils/foo.ts', '../i18n/index.js'],
    ['packages/cli/src/utils/foo.ts', 'src/config/settings.js'],
    [
      'packages/cli/src/utils/foo.ts',
      '../nonInteractive/nonInteractiveHelpers.js',
    ],
    // nested checkout: the marker appears twice, so the utils root must be
    // anchored on the LAST one — an indexOf anchor would resolve the import
    // inside the outer utils root and report nothing
    // 入れ子のチェックアウト: 目印のパスが 2 回現れるので、utils のルートは「最後の」出現位置を
    // 基準にしなければならない。indexOf で最初の位置を基準にすると、import が外側の utils ルートの
    // 中に収まっていると解決されてしまい、何も報告されなくなる
    [
      '/tmp/packages/cli/src/utils/nested/packages/cli/src/utils/foo.ts',
      '../config/settings.js',
    ],
  ])('rejects upward imports from %s', (filename, importedPath) => {
    expect(
      runRule(`import value from '${importedPath}';`, filename),
    ).toHaveLength(1);
  });

  // 【補足】import 文以外（再エクスポート、`export *`、動的 import()、テンプレートリテラル、
  // baseUrl 形式の動的 import）でも上向き参照が検出されること。
  it('rejects export and dynamic upward sources', () => {
    const file = 'packages/cli/src/utils/foo.ts';
    expect(
      runRule("export { value } from '../config/settings.js';", file),
    ).toHaveLength(1);
    // a zero-specifier re-export is a runtime edge (`export {} from` survives
    // emission), not a vacuous `[].every(...)` type-only exemption
    // 指定子ゼロの再エクスポートは実行時の依存になる（`export {} from` は出力後も残る）。
    // 空配列に対する `[].every(...)` が true になって「全部型だから除外」と誤判定してはいけない
    expect(
      runRule("export {} from '../config/settings.js';", file),
    ).toHaveLength(1);
    expect(
      runRule("export * from '../config/settings.js';", file),
    ).toHaveLength(1);
    expect(runRule("import('../config/settings.js');", file)).toHaveLength(1);
    expect(runRule('import(`../config/settings.js`);', file)).toHaveLength(1);
    expect(runRule("import('src/config/settings.js');", file)).toHaveLength(1);
  });

  // 【補足】「fail closed」= 判断できないときは安全側（違反扱い）に倒すこと。
  // 実行時に組み立てるパスで、先頭が相対パスや 'src/' と分かっている場合は報告する。
  it('fails closed on computed dynamic sources with a local known prefix', () => {
    const file = 'packages/cli/src/utils/foo.ts';
    // A multi-segment template: interpolation can contribute a `../` step,
    // and a leading `../` cannot be undone, so the import cannot be proven
    // to stay inside utils/ — reported even though part is interpolated.
    // 複数セグメントのテンプレート: 埋め込み部分が `../` を含み得て、先頭の `../` は取り消せないので、
    // import が utils/ 内に留まると証明できない — 一部が埋め込み式でも報告する。
    expect(runRule('import(`../i18n/${locale}.js`);', file)).toHaveLength(1);
    // A `+` concatenation with a relative leftmost literal, same reasoning.
    // 左端が相対パスのリテラルである `+` 連結も、同じ理由で報告する。
    expect(runRule("import('../config/' + name + '.js');", file)).toHaveLength(
      1,
    );
    // A relative `./` prefix is also unprovable (interpolation could still
    // climb), so it is reported too.
    // 相対の `./` 始まりも証明できない（埋め込みでまだ上位に上がれる）ので、これも報告する。
    expect(runRule('import(`./sub/${name}.js`);', file)).toHaveLength(1);
    expect(runRule('import(`src/config/${name}.js`);', file)).toHaveLength(1);
  });

  // 【補足】逆に、先頭が変数やパッケージ名らしきもの（ローカルパスと分からない）なら報告しない。
  // 静的 import でもパッケージ指定子は対象外なので、それと同じ境界線に揃えている。
  it('drops computed dynamic sources with no statically known local prefix', () => {
    const file = 'packages/cli/src/utils/foo.ts';
    // A bare identifier or a package-like prefix is the same boundary the
    // static check applies to non-relative specifiers — not reported.
    // 単なる識別子やパッケージ風の先頭は、静的チェックが非相対指定子に適用するのと同じ境界 — 報告しない。
    expect(runRule('import(moduleName);', file)).toHaveLength(0);
    expect(runRule('import(`${pkg}/entry.js`);', file)).toHaveLength(0);
  });

  // 【補足】解決後のパスが utils 配下に留まるもの（兄弟ファイル、サブディレクトリから親の utils、
  // 一度 utils を名指しで経由するもの、baseUrl 形式の src/utils/...）は許可されること。
  it('allows imports that stay within utils', () => {
    expect(
      runRule('import(`./sibling.js`);', 'packages/cli/src/utils/foo.ts'),
    ).toHaveLength(0);
    expect(
      runRule(
        "import value from './sibling.js';",
        'packages/cli/src/utils/foo.ts',
      ),
    ).toHaveLength(0);
    expect(
      runRule(
        "import value from '../cleanup.js';",
        'packages/cli/src/utils/housekeeping/cleanup.ts',
      ),
    ).toHaveLength(0);
    expect(
      runRule(
        "import value from '../../utils/sibling.js';",
        'packages/cli/src/utils/housekeeping/cleanup.ts',
      ),
    ).toHaveLength(0);
    expect(
      runRule(
        "import value from 'src/utils/sibling.js';",
        'packages/cli/src/utils/foo.ts',
      ),
    ).toHaveLength(0);
    // same doubly-nested shape as the reject case: a sibling import stays
    // inside the LAST marker's utils root
    // 却下ケースと同じ二重入れ子の形: 兄弟ファイルの import は「最後の」目印の utils ルート内に留まる
    expect(
      runRule(
        "import value from './sibling.js';",
        '/tmp/packages/cli/src/utils/nested/packages/cli/src/utils/foo.ts',
      ),
    ).toHaveLength(0);
    expect(
      runRule(
        "import value from 'src/utils/sibling.js';",
        '/tmp/packages/cli/src/utils/nested/packages/cli/src/utils/foo.ts',
      ),
    ).toHaveLength(0);
  });

  // 【補足】node:fs のような組み込みモジュールや npm パッケージはディレクトリ構造と無関係なので対象外。
  it('allows package and builtin imports', () => {
    const file = 'packages/cli/src/utils/foo.ts';
    expect(runRule("import fs from 'node:fs';", file)).toHaveLength(0);
    expect(
      runRule("import value from '@qwen-code/qwen-code-core';", file),
    ).toHaveLength(0);
  });

  // 【補足】テスト・フィクスチャと、utils 以外のディレクトリ（utils を下向きに使うのは正しい向き）は対象外。
  it('ignores tests, fixtures, __tests__, and non-utils consumers', () => {
    expect(
      runRule(
        "import value from '../config/settings.js';",
        'packages/cli/src/utils/foo.test.ts',
      ),
    ).toHaveLength(0);
    expect(
      runRule(
        "import value from '../config/settings.js';",
        'packages/cli/src/utils/foo.spec.ts',
      ),
    ).toHaveLength(0);
    expect(
      runRule(
        "import value from '../config/settings.js';",
        'packages/cli/src/utils/__tests__/helper.ts',
      ),
    ).toHaveLength(0);
    expect(
      runRule(
        "import value from '../config/settings.js';",
        'packages/cli/src/utils/fixtures/helper.ts',
      ),
    ).toHaveLength(0);
    // non-utils consumers may import utils freely
    // utils 以外の利用側は utils を自由に import できる
    expect(
      runRule(
        "import value from '../utils/sibling.js';",
        'packages/cli/src/config/foo.ts',
      ),
    ).toHaveLength(0);
  });
});
