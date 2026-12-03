import { describe, expect, it } from 'vitest';
import { Linter } from 'eslint';
import rule from '../../eslint-rules/no-core-root-barrel-import.js';

// 【補足】このファイルの役割: 自作 ESLint ルール no-core-root-barrel-import
// （eslint-rules/no-core-root-barrel-import.js）のロジック単体テスト。
// このルールは packages/core/src 配下の本番コードが、core 自身のルートバレル
// （src/index.ts や パッケージ直下 index.js、'@qwen-code/qwen-code-core' など全シンボルを
// まとめて再エクスポートするファイル）を import することを禁止する。バレル経由で自分自身を
// import すると循環 import（circular import）や、不要なモジュール評価が起きるため、
// 「シンボルを定義しているモジュール（owner module）から直接 import せよ」と強制している。
// 実設定（eslint.config.js）での配線確認は no-core-root-barrel-config.test.js が担当。

// 【補足】ルールを 1 つ登録した Linter でコードを検査する補助関数。第 3 引数の filename は
// ルールが「core の本番ファイルか」「相対パスがどこを指すか」を判定するのに使う（実在不要）。

function runRule(code, filename) {
  const linter = new Linter({ configType: 'eslintrc' });
  linter.defineRule('architecture/no-core-root-barrel-import', rule);
  return linter.verify(
    code,
    {
      parserOptions: { ecmaVersion: 'latest', sourceType: 'module' },
      rules: { 'architecture/no-core-root-barrel-import': 'error' },
    },
    { filename },
  );
}

describe('no-core-root-barrel-import', () => {
  // 【補足】it.each は表形式のパラメータ化テスト（JUnit の @ParameterizedTest に相当）。
  // 各行 [import 元ファイル, import パス] がすべてルートバレルに解決され、違反 1 件になることを確認する。
  it.each([
    ['packages/core/src/core/client.ts', '../index.js'],
    ['packages/core/src/a/b/c/module.ts', '../../../index.js'],
    // depth-0: src-root module importing the barrel from the same directory
    // 深さ 0: src 直下のモジュールが同じディレクトリのバレルを import するケース
    ['packages/core/src/index.ts', './index.js'],
    // package-level barrel (packages/core/index.js) via an extra directory hop
    // ディレクトリを 1 つ余分に遡って、パッケージ直下のバレル（packages/core/index.js）を参照するケース
    ['packages/core/src/core/client.ts', '../../index.js'],
    // .ts spelling of the src barrel
    // src のバレルを拡張子 .ts で書いたケース
    ['packages/core/src/core/client.ts', '../index.ts'],
    // nested checkout: a parent directory also contains the marker, so the
    // rule must anchor on the LAST occurrence to derive the correct source root
    // 入れ子のチェックアウト: 親ディレクトリにも目印の 'packages/core/src/' が含まれるので、
    // 正しいソースルートを求めるにはルールが「最後の」出現位置を基準にする必要がある
    // 【補足】ルール側は lastIndexOf で目印を探している。indexOf だと /tmp/packages/core/src/ を
    // ルートと誤認し、'../index.js' がバレルだと判定できなくなる。
    [
      '/tmp/packages/core/src/checkout/repo/packages/core/src/core/client.ts',
      '../index.js',
    ],
    // exports-map subpaths that reach the same root barrel
    // package.json の exports マップ経由で、同じルートバレルに到達するサブパス
    [
      'packages/core/src/core/client.ts',
      '@qwen-code/qwen-code-core/src/index.js',
    ],
    [
      'packages/core/src/core/client.ts',
      '@qwen-code/qwen-code-core/dist/index.js',
    ],
    ['packages/core/src/core/client.ts', '@qwen-code/qwen-code-core/index.js'],
    // .ts spelling of the exports-map src subpath
    // exports マップの src サブパスを .ts で書いたケース
    [
      'packages/core/src/core/client.ts',
      '@qwen-code/qwen-code-core/src/index.ts',
    ],
    // relative import of the compiled barrel
    // ビルド済み（dist）のバレルを相対パスで import するケース
    ['packages/core/src/core/client.ts', '../../dist/index.js'],
  ])('rejects root barrel imports from %s', (filename, importedPath) => {
    expect(
      runRule(`import value from '${importedPath}';`, filename),
    ).toHaveLength(1);
  });

  // 【補足】import 文だけでなく、`export ... from`・`export * from`・動的 import() も対象であること。
  it('rejects export and dynamic root barrel sources', () => {
    expect(
      runRule(
        "export { value } from '../index.js';",
        'packages/core/src/core/client.ts',
      ),
    ).toHaveLength(1);
    expect(
      runRule(
        "export * from '../index.js';",
        'packages/core/src/core/client.ts',
      ),
    ).toHaveLength(1);
    expect(
      runRule("import('../index.js');", 'packages/core/src/core/client.ts'),
    ).toHaveLength(1);
  });

  it('rejects package-specifier barrel imports from core production', () => {
    expect(
      runRule(
        "import value from '@qwen-code/qwen-code-core';",
        'packages/core/src/core/client.ts',
      ),
    ).toHaveLength(1);
  });

  // 【補足】埋め込み式のないテンプレートリテラル（`...`）は実質的に固定文字列なので、
  // 動的 import の引数がそれでも検出されること（文字列リテラルだけ見ていると素通りする抜け穴対策）。
  it('rejects static template-literal dynamic barrel imports', () => {
    expect(
      runRule('import(`../index.js`);', 'packages/core/src/core/client.ts'),
    ).toHaveLength(1);
  });

  // 【補足】除外条件の確認: *.test.ts / *.spec.ts、fixtures/ と __tests__/ 配下、core 以外の
  // パッケージ（cli 等。cli 側の制限は別ルールで行う）、バレルでないサブパスは違反にならない。
  it('allows tests, fixtures, __tests__, and non-core consumers', () => {
    expect(
      runRule(
        "import value from '../index.js';",
        'packages/core/src/core/client.test.ts',
      ),
    ).toHaveLength(0);
    expect(
      runRule(
        "import value from '../index.js';",
        'packages/core/src/core/client.spec.ts',
      ),
    ).toHaveLength(0);
    expect(
      runRule(
        "import value from '../index.js';",
        'packages/core/src/fixtures/client.ts',
      ),
    ).toHaveLength(0);
    expect(
      runRule(
        "import value from '../index.js';",
        'packages/core/src/__tests__/helper.ts',
      ),
    ).toHaveLength(0);
    // non-core consumers can import the package specifier freely
    // core 以外の利用側は、このルールではパッケージ名での import を自由に行える
    expect(
      runRule(
        "import value from '@qwen-code/qwen-code-core';",
        'packages/cli/src/index.ts',
      ),
    ).toHaveLength(0);
    // non-barrel package subpaths stay allowed even inside core production
    // バレルではないパッケージのサブパスは、core の本番コード内でも許可されたまま
    expect(
      runRule(
        "import { memoryScopes } from '@qwen-code/qwen-code-core/memoryScopes';",
        'packages/core/src/core/client.ts',
      ),
    ).toHaveLength(0);
  });

  // 【補足】ルールが推奨する正しい書き方（定義元モジュールの直接 import）は通ること。
  it('allows direct owner imports', () => {
    expect(
      runRule(
        "import value from '../tools/tools.js';",
        'packages/core/src/core/client.ts',
      ),
    ).toHaveLength(0);
  });
});
