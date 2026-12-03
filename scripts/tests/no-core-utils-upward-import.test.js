import { describe, expect, it } from 'vitest';
import { Linter } from 'eslint';
import tsParser from '@typescript-eslint/parser';
import rule, {
  resolveExportTarget,
} from '../../eslint-rules/no-core-utils-upward-import.js';

// 【補足】このファイルの役割: 自作 ESLint ルール no-core-utils-upward-import
// （eslint-rules/no-core-utils-upward-import.js）の単体テスト。
// packages/core/src/utils/ を「葉（leaf）」の層に保つため、utils の本番コードから utils 外
// （tools/, config/, core/ など）への実行時（値）import を禁止する。型だけの import はコンパイル時に
// 消えるので許可。例外として debugLogger.ts の Storage / getTraceContext 依存だけは、大きな
// リファクタが必要なため許可リストで見送られている（deferred inversion）。
// また '@qwen-code/qwen-code-core/...' という自パッケージ名での参照（self-reference）も、
// packages/core/package.json の exports マップを使って実パスに解決してから判定する。
// cli 側の同種ルールは no-utils-upward-import.test.js を参照。

// 【補足】flat config 形式の Linter でルールを 1 つだけ有効にして検査する補助関数。
// `import type` 等の TypeScript 構文を解析するため @typescript-eslint/parser を使う
// （他の同種テストは素の JS パーサーだが、こちらは型 import の扱いを検証するので TS パーサーが必要）。
// cwd: '/' にしているのは、files の glob を仮想パスにマッチさせるため【推測】。

function runRule(code, filename) {
  const linter = new Linter({ configType: 'flat', cwd: '/' });
  return linter.verify(
    code,
    [
      {
        files: ['**/*.{ts,js}'],
        languageOptions: {
          parser: tsParser,
          parserOptions: { ecmaVersion: 'latest', sourceType: 'module' },
        },
        plugins: {
          architecture: {
            rules: { 'no-core-utils-upward-import': rule },
          },
        },
        rules: { 'architecture/no-core-utils-upward-import': 'error' },
      },
    ],
    { filename },
  );
}

describe('no-core-utils-upward-import', () => {
  // 【補足】resolveExportTarget() は package.json の exports マップでサブパスを解決する関数。
  // 2 つのワイルドカードパターンが同じ固定接頭辞 './tools/' を持つとき、Node.js 本体と同じく
  // 「より具体的な（* の後ろの固定部分が長い）パターン」を優先することを確認する。
  // ここがずれると、実際に Node が読むファイルと違う場所で判定してしまう。
  it('uses Node pattern ordering when literal prefixes tie', () => {
    expect(
      resolveExportTarget('./tools/x.js', {
        './tools/*': './dist/src/utils/*',
        './tools/*.js': './dist/src/tools/*.js',
      }),
    ).toBe('./dist/src/tools/x.js');
  });

  // 【補足】基本ケース: utils から tools/・config/・core/ への値 import は違反。
  it('rejects value imports that leave utils/', () => {
    expect(
      runRule(
        "import { ToolErrorType } from '../tools/tool-error.js';",
        'packages/core/src/utils/fileUtils.ts',
      ),
    ).toHaveLength(1);
    expect(
      runRule(
        "import { DEFAULT_QWEN_MODEL } from '../config/models.js';",
        'packages/core/src/utils/sideQuery.ts',
      ),
    ).toHaveLength(1);
    expect(
      runRule(
        "import { X } from '../core/foo.js';",
        'packages/core/src/utils/bar.ts',
      ),
    ).toHaveLength(1);
  });

  // 【補足】再エクスポートや動的 import() も実行時に対象モジュールを読み込むので違反。
  it('rejects value re-exports and dynamic imports that leave utils/', () => {
    expect(
      runRule(
        "export { X } from '../tools/foo.js';",
        'packages/core/src/utils/bar.ts',
      ),
    ).toHaveLength(1);
    expect(
      runRule(
        "export * from '../tools/foo.js';",
        'packages/core/src/utils/bar.ts',
      ),
    ).toHaveLength(1);
    expect(
      runRule("import('../tools/foo.js');", 'packages/core/src/utils/bar.ts'),
    ).toHaveLength(1);
    expect(
      runRule('import(`../tools/foo.js`);', 'packages/core/src/utils/bar.ts'),
    ).toHaveLength(1);
  });

  // 【補足】相対パスでなくパッケージ名経由（src/ や dist/ を直接指す深い参照、exports の名前付きキー）
  // で utils 外を参照する抜け道も塞がれていること。
  it('rejects deep package self-references that leave utils/', () => {
    expect(
      runRule(
        "import { Storage } from '@qwen-code/qwen-code-core/src/config/storage.js';",
        'packages/core/src/utils/foo.ts',
      ),
    ).toHaveLength(1);
    expect(
      runRule(
        "import { Storage } from '@qwen-code/qwen-code-core/dist/src/config/storage.js';",
        'packages/core/src/utils/foo.ts',
      ),
    ).toHaveLength(1);
    expect(
      runRule(
        "import { wireGoal } from '@qwen-code/qwen-code-core/goalWire';",
        'packages/core/src/utils/foo.ts',
      ),
    ).toHaveLength(1);
  });

  // 【補足】`import type` / `export type` / `export type *` は出力 JS から消えるので許可。
  it('allows type-only imports', () => {
    expect(
      runRule(
        "import type { AnyDeclarativeTool } from '../tools/tools.js';",
        'packages/core/src/utils/is-tool.ts',
      ),
    ).toHaveLength(0);
    expect(
      runRule(
        "export type { X } from '../tools/foo.js';",
        'packages/core/src/utils/bar.ts',
      ),
    ).toHaveLength(0);
    expect(
      runRule(
        "export type * from '../tools/foo.js';",
        'packages/core/src/utils/bar.ts',
      ),
    ).toHaveLength(0);
  });

  // 【補足】utils 内の兄弟モジュール、node: 組み込み、パッケージのルート（このルールの対象外。
  // ルート自体の禁止は no-core-root-barrel-import が担う）、utils 内に解決されるサブパスは許可。
  it('allows sibling, intra-utils, and external imports', () => {
    expect(
      runRule(
        "import { X } from './bar.js';",
        'packages/core/src/utils/foo.ts',
      ),
    ).toHaveLength(0);
    expect(
      runRule(
        "import { X } from '../utils/bar.js';",
        'packages/core/src/utils/foo.ts',
      ),
    ).toHaveLength(0);
    expect(
      runRule("import fs from 'node:fs';", 'packages/core/src/utils/foo.ts'),
    ).toHaveLength(0);
    expect(
      runRule(
        "import { X } from '@qwen-code/qwen-code-core';",
        'packages/core/src/utils/foo.ts',
      ),
    ).toHaveLength(0);
    expect(
      runRule(
        "import { TranscriptRecordType } from '@qwen-code/qwen-code-core/transcriptRecords';",
        'packages/core/src/utils/foo.ts',
      ),
    ).toHaveLength(0);
    expect(
      runRule(
        "import { ToolError } from '@qwen-code/qwen-code-core/dist/src/utils/errors.js';",
        'packages/core/src/utils/foo.ts',
      ),
    ).toHaveLength(0);
  });

  // 【補足】debugLogger.ts からの Storage / getTraceContext 参照は、相対パス・パッケージ経由の
  // どの書き方でも許可リストにより通ること。
  it('allowlists the deferred debugLogger inversions', () => {
    expect(
      runRule(
        "import { Storage } from '../config/storage.js';",
        'packages/core/src/utils/debugLogger.ts',
      ),
    ).toHaveLength(0);
    expect(
      runRule(
        "import { getTraceContext, type TraceContext } from '../telemetry/trace-context.js';",
        'packages/core/src/utils/debugLogger.ts',
      ),
    ).toHaveLength(0);
    expect(
      runRule(
        "import { Storage } from '@qwen-code/qwen-code-core/src/config/storage.js';",
        'packages/core/src/utils/debugLogger.ts',
      ),
    ).toHaveLength(0);
    expect(
      runRule(
        "import { Storage } from '@qwen-code/qwen-code-core/dist/src/config/storage.js';",
        'packages/core/src/utils/debugLogger.ts',
      ),
    ).toHaveLength(0);
  });

  // 【補足】同じ import でも debugLogger.ts 以外のファイルなら違反。例外が広がらないことの確認。
  it('limits deferred inversions to debugLogger', () => {
    expect(
      runRule(
        "import { Storage } from '../config/storage.js';",
        'packages/core/src/utils/other.ts',
      ),
    ).toHaveLength(1);
  });

  // 【補足】パスに 'packages/core/src/' が 2 回現れる入れ子チェックアウトでも、最後の出現位置を
  // ソースルートとして扱うこと（最初の位置だと debugLogger の許可判定や utils 外判定が狂う）。
  it('anchors the core source root on the last marker', () => {
    const nestedRoot =
      '/tmp/packages/core/src/checkout/repo/packages/core/src/utils/';
    expect(
      runRule(
        "import { Storage } from '../config/storage.js';",
        `${nestedRoot}debugLogger.ts`,
      ),
    ).toHaveLength(0);
    expect(
      runRule("import { X } from '../tools/foo.js';", `${nestedRoot}bar.ts`),
    ).toHaveLength(1);
  });

  // 【補足】テストファイルと、utils 以外のディレクトリ（tools/ など）は対象外。
  it('ignores test files and non-utils consumers', () => {
    expect(
      runRule(
        "import { X } from '../tools/foo.js';",
        'packages/core/src/utils/foo.test.ts',
      ),
    ).toHaveLength(0);
    expect(
      runRule(
        "import { X } from '../tools/foo.js';",
        'packages/core/src/utils/foo.spec.ts',
      ),
    ).toHaveLength(0);
    expect(
      runRule(
        "import { X } from '../tools/foo.js';",
        'packages/core/src/tools/bar.ts',
      ),
    ).toHaveLength(0);
  });
  it('resolves self-reference subpaths through the exports wildcard', () => {
    // `packages/core/package.json` carries a `./*` catch-all, so a deep
    // specifier resolves at runtime without matching any named export key.
    // Without pattern matching in the rule these read as unresolvable and go
    // unreported, which would let the utils layer regain upward runtime
    // dependencies with lint, typecheck and CI all green.
    // `packages/core/package.json` には `./*` の受け皿（catch-all）があるので、深い指定子は
    // 名前付きの export キーに一致しなくても実行時には解決される。ルールにパターンマッチングが
    // なければこれらは「解決不能」と見なされて報告されず、lint・型チェック・CI がすべて緑のまま
    // utils 層が上向きの実行時依存を取り戻せてしまう。
    expect(
      runRule(
        "import { Storage } from '@qwen-code/qwen-code-core/config/storage.js';",
        'packages/core/src/utils/foo.ts',
      ),
    ).toHaveLength(1);
    expect(
      runRule(
        "import { X } from '@qwen-code/qwen-code-core/tools/tools.js';",
        'packages/core/src/utils/foo.ts',
      ),
    ).toHaveLength(1);
  });

  it('keeps exact export keys ahead of the wildcard', () => {
    // The fixture must be a specifier whose two resolutions disagree, or this
    // test cannot see the regression it names: the rule verdicts by directory
    // layer and never checks file existence. `transcriptRecords` maps exactly
    // to utils/transcript-records.js (inside utils/ — allowed), while the
    // `./*` wildcard would resolve it to a `transcriptRecords` path outside
    // utils/ (a violation). Dropping the exact-key branch of
    // resolveExportTarget flips the expectation from 0 to 1; a fixture like
    // `goalWire` — whose exact and wildcard resolutions both land outside
    // utils/ — reports 1 either way and would stay green on the mutant.
    // フィクスチャは「2 通りの解決結果が食い違う」指定子でなければならない。そうでないと、
    // このテストが名指ししている退行を検知できない: ルールはディレクトリ層で判定し、ファイルの
    // 存在は確認しないからだ。`transcriptRecords` は完全一致キーで utils/transcript-records.js
    // （utils/ 内 — 許可）に対応する一方、`./*` ワイルドカードでは utils/ 外の `transcriptRecords`
    // パスに解決される（違反）。resolveExportTarget の完全一致キー分岐を削ると期待値が 0 から 1 に
    // 変わる。`goalWire` のように完全一致でもワイルドカードでも utils/ 外に落ちるフィクスチャは
    // どちらでも 1 を報告するので、変異体（mutant = わざと壊した実装）でも緑のままになってしまう。
    expect(
      runRule(
        "import { X } from '@qwen-code/qwen-code-core/transcriptRecords';",
        'packages/core/src/utils/foo.ts',
      ),
    ).toHaveLength(0);
  });

  // 【補足】ワイルドカード経由でも、解決先が utils 内なら許可されること（誤検出しない側の確認）。
  it('allows a sibling utils module reached through the wildcard', () => {
    expect(
      runRule(
        "import { X } from '@qwen-code/qwen-code-core/utils/paths.js';",
        'packages/core/src/utils/foo.ts',
      ),
    ).toHaveLength(0);
  });
});
