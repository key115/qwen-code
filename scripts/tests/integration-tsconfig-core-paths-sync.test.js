/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

// 【補足】このファイルの役割: integration-tests/tsconfig.json の `compilerOptions.paths` と、
// packages/core/package.json の `exports` マップ（パッケージが外部に公開するサブパス一覧）の
// 整合性を検証するメタテスト（設定ファイル同士の食い違いを検出するテスト）。
// core に新しい名前付きサブパス（例: `./omni` → `./dist/src/omni/index.js`）を追加したのに
// tsconfig 側へ paths を足し忘れると、型チェックが dist（ビルド成果物）を参照してしまう。
// それを CI で早期に止めるのが目的。姉妹テストは scripts/tests/text-capture-core-loader-sync.test.js
// （skill-review-harness のローダー側の対応表を同じ方法で検証している）。
// 【補足】ESM ではグローバル変数 `__dirname` が無いため、`import.meta.url`（このモジュールの URL）を
// fileURLToPath でファイルパスに変換してからディレクトリを求めている。root はリポジトリのルート。

const root = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const tsconfigPath = join(root, 'integration-tests', 'tsconfig.json');
const coreDir = join(root, 'packages', 'core');

// integration-tests/tsconfig.json resolves workspace packages from source so
// `tsc -p integration-tests/tsconfig.json` never typechecks against dist
// declarations. Its `@qwen-code/qwen-code-core/*` wildcard substitutes
// ../packages/core/src/<subpath>, which covers every specifier whose source
// file mirrors its name; a named exports key whose target stem differs from
// the key needs an explicit `paths` entry, or resolution silently falls back
// to packages/core/dist (a hard TS2307 on an unbuilt tree). Gate the named
// keys of core's exports map against that paths block the same way
// text-capture-core-loader-sync.test.js gates the harness loader's map.
//
// 日本語
// integration-tests/tsconfig.json はワークスペースのパッケージをソースから解決する設定になっており、
// `tsc -p integration-tests/tsconfig.json` が dist の型宣言（.d.ts）に対して型チェックすることはない。
// `@qwen-code/qwen-code-core/*` のワイルドカードは ../packages/core/src/<サブパス> に置き換わるので、
// ソースファイル名がサブパス名と一致する指定子はすべてこれでカバーされる。しかし exports の名前付きキーで、
// 指す先のファイル名（stem: 拡張子を除いた部分）がキー名と異なるものは明示的な `paths` エントリが必要で、
// 無いと解決が黙って packages/core/dist にフォールバックする（未ビルドのツリーでは TS2307
// 「モジュールが見つからない」エラーになる）。text-capture-core-loader-sync.test.js がハーネスの
// ローダーの対応表を検証するのと同じ方法で、core の exports マップの名前付きキーをこの paths ブロックと突き合わせる。
describe('integration-tests core paths sync', () => {
  // The tsconfig carries `//` comments; drop whole-line comments before
  // parsing (its strings never contain a line comment).
  // tsconfig には `//` コメントが含まれる（素の JSON.parse は失敗する）ので、パース前に
  // 行全体がコメントの行を取り除く（文字列値の中に行コメントが現れることはない）。
  const tsconfig = JSON.parse(
    readFileSync(tsconfigPath, 'utf8').replace(/^\s*\/\/.*$/gm, ''),
  );
  const paths = tsconfig.compilerOptions.paths;
  const exportsMap = JSON.parse(
    readFileSync(join(coreDir, 'package.json'), 'utf8'),
  ).exports;
  // 【補足】検証対象にする「名前付きキー」の抽出。'./' で始まり、ワイルドカード（'*'）を含まず、
  // './package.json' 自体ではないキーだけを残す。ワイルドカードキーは tsconfig 側のワイルドカードで扱う。
  const namedKeys = Object.keys(exportsMap).filter(
    (key) =>
      key.startsWith('./') && !key.includes('*') && key !== './package.json',
  );

  // 【補足】検証手順:
  //   1. 名前付きキーが 1 件以上あること（抽出ロジックが壊れて 0 件になり、テストが空振りで通るのを防ぐ）。
  //   2. 各キーの import 先（例: './dist/src/foo/index.js'）から stem（'foo/index'）を求める。
  //   3. stem がキー名と同じならワイルドカードで解決できるので対象外。
  //   4. 異なる場合は、paths に対応するエントリがあり、値が 1 要素の配列で、
  //      src 側の .ts/.tsx を指し、そのファイルが実在することを確認する。
  it('has a paths entry for every named exports key whose file it does not mirror', () => {
    expect(namedKeys.length).toBeGreaterThan(0);
    for (const key of namedKeys) {
      const name = key.slice('./'.length);
      const entry = exportsMap[key];
      // 【補足】exports の値は文字列のこともあれば、条件付きエクスポート
      // `{ import: ..., types: ... }` のオブジェクトのこともあるため、両方に対応する。
      const importTarget = typeof entry === 'string' ? entry : entry?.import;
      const stem = importTarget
        .replace(/^\.\/dist\/src\//, '')
        .replace(/\.js$/, '');
      // The wildcard covers specifiers that mirror their source file.
      // ソースファイル名と一致する指定子はワイルドカードでカバーされるので検査不要。
      if (stem === name) continue;
      const candidates = [
        `../packages/core/src/${stem}.ts`,
        `../packages/core/src/${stem}.tsx`,
      ];
      const mapped = paths[`@qwen-code/qwen-code-core/${name}`];
      expect(
        mapped,
        `integration-tests/tsconfig.json paths is missing ` +
          `@qwen-code/qwen-code-core/${name} (exports ${key} -> ${importTarget}); ` +
          `the specifier falls through the wildcard to dist or fails outright`,
      ).toBeDefined();
      // Every paths value must stay an array (a string value makes tsc
      // abort before it checks a single file).
      // paths の値は必ず配列でなければならない（文字列にすると tsc がファイルを 1 つも検査せずに異常終了する）。
      expect(Array.isArray(mapped)).toBe(true);
      expect(mapped).toHaveLength(1);
      expect(
        candidates,
        `paths entry for ${name} must point at the exports target's ` +
          `source file (${importTarget})`,
      ).toContain(mapped[0]);
      expect(
        existsSync(join(root, 'integration-tests', mapped[0])),
        `paths entry for ${name} points at a file that does not exist`,
      ).toBe(true);
    }
  });
});
