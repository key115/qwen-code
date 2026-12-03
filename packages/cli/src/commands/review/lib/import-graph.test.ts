/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// The widening heuristic's contract is directional: a false positive costs one
// extra review, a false negative keeps the pre-widening floor. These tests pin
// the resolution rules (ESM-TS `.js` → `.ts`, index forms, workspace names)
// and the fail-quiet misses, because a resolver that silently resolved OUTSIDE
// the membership set would widen the scope with files nobody planned.
// レビュー範囲の拡張では、誤って対象に含めてもレビューが 1 回増えるだけで、見逃した場合も拡張前の確認範囲は保たれる。
// 候補集合の外まで暗黙に解決すると計画外のファイルを追加してしまうため、ESM の .js から TS の .ts への対応、index 形式、ワークスペース名の解決と、解決できない場合に何も追加しない動作を確かめる。

// 【補足】このファイルの役割: import-graph.ts のユニットテスト。import-graph.ts は増分レビューの範囲拡張
// （incremental-scope.ts の widenScope()）が使う「軽量なインポート依存グラフ」で、次の 4 関数を提供する。
//   - scanImportSpecifiers: ソース文字列から import/export/require/動的 import の指定子（specifier）を正規表現で抽出
//   - resolveSpecifier: 指定子を、候補集合（membership）内の実ファイルパスに解決（.js→.ts 等の変換、index 形式、ワークスペース名）
//   - dependentsOfChanged: 候補ファイルのうち、変更されたファイルをインポートしているものと、その依存先を列挙
//   - discoverWorkspacePackages: 各ファイルに最も近い package.json を探し、パッケージ名とディレクトリの対応を作る
// TypeScript の ESM ではソースが `.ts` でもインポートは出力後の `.js` 拡張子で書く慣習があるため、逆変換が必要になる。

import { describe, it, expect } from 'vitest';
import {
  scanImportSpecifiers,
  resolveSpecifier,
  dependentsOfChanged,
  discoverWorkspacePackages,
} from './import-graph.js';

// 【補足】指定子の抽出規則: 4 つの書き方を拾い重複を除くこと、テンプレートリテラルや改行を含むものは無視すること、
// `import type`（型だけのインポート）も依存として数えることを検証する。
describe('scanImportSpecifiers', () => {
  it('finds all four import shapes, deduplicated, order preserved', () => {
    const src = `
      import { a } from './a.js';
      import defaultB from "../b.js";
      export { c } from './c.js';
      export * from './d.js';
      import './side-effect.js';
      const e = await import('./e.js');
      const f = require('./f.cjs');
      import { a2 } from './a.js';
    `;
    expect(scanImportSpecifiers(src)).toEqual([
      './a.js',
      '../b.js',
      './c.js',
      './d.js',
      './side-effect.js',
      './e.js',
      './f.cjs',
    ]);
  });

  it('ignores template-literal and multi-line specifiers', () => {
    expect(scanImportSpecifiers('await import(`./x${v}.js`)')).toEqual([]);
    expect(scanImportSpecifiers("from '\n./broken.js'")).toEqual([]);
  });

  it('accepts type-only imports — a signature change is an interaction too', () => {
    expect(
      scanImportSpecifiers("import type { T } from './types.js';"),
    ).toEqual(['./types.js']);
  });
});

// 【補足】指定子→実ファイルの解決規則を検証する。files は「解決先として認める候補集合」、pkgs はワークスペースの
// パッケージ名とディレクトリの対応。候補集合の外や、リポジトリのルートより上に出るパスは null（追加しない）になる。
describe('resolveSpecifier', () => {
  const files = new Set([
    'packages/cli/src/a.ts',
    'packages/cli/src/b.tsx',
    'packages/cli/src/dir/index.ts',
    'packages/core/src/index.ts',
    'packages/core/src/util/x.ts',
  ]);
  const pkgs = [
    { name: '@qwen/core', dir: 'packages/core' },
    { name: '@qwen/cli', dir: 'packages/cli' },
  ];

  // 【補足】出力後の拡張子（.js / .jsx）で書かれた指定子が、ソースの .ts / .tsx に戻せることを確認する。
  it('maps the emitted-extension specifier back to its source', () => {
    expect(resolveSpecifier('packages/cli/src/z.ts', './a.js', files)).toBe(
      'packages/cli/src/a.ts',
    );
    expect(resolveSpecifier('packages/cli/src/z.ts', './b.jsx', files)).toBe(
      'packages/cli/src/b.tsx',
    );
  });

  it('prefers the LITERAL file over its extension remap when both exist', () => {
    // A mixed JS/TS directory where both siblings changed. Every other test
    // here uses a single-element membership, so nothing distinguished
    // precedence — and the remap ran first, resolving `./util.js` to
    // `util.ts`: a file the caller does not import. That does not cost one
    // extra widened file, it DISPLACES the true edge, so the seam brief names
    // a pairing that does not exist while caller × util.js is named nowhere
    // and retires unreviewed.
    // JS と TS が混在し、同名で拡張子の違う両ファイルが変更されたディレクトリ。
    // ほかのテストの候補集合はすべて 1 要素なので、解決順の差が出なかった。
    // 拡張子変換を先にすると ./util.js が利用側の読み込まない util.ts に解決される。
    // 単に対象が 1 件増えるのでは済まず、本来の依存関係が置き換わる。
    // レビュー指示には実在しない組み合わせが載り、実際の利用側と util.js の関係がどこにも出ず、未確認で終了してしまう。
    const mixed = new Set([
      'packages/cli/src/util.js',
      'packages/cli/src/util.ts',
    ]);
    expect(resolveSpecifier('packages/cli/src/z.ts', './util.js', mixed)).toBe(
      'packages/cli/src/util.js',
    );
    // …and the remap still resolves when the literal is NOT in the
    // membership, which is the ordinary TS-project case it exists for.
    // 文字どおりのパスが候補集合にない場合にも、拡張子変換で引き続き解決できる。
    // この動作が必要なのは通常の TS プロジェクトである。
    expect(
      resolveSpecifier(
        'packages/cli/src/z.ts',
        './util.js',
        new Set(['packages/cli/src/util.ts']),
      ),
    ).toBe('packages/cli/src/util.ts');
  });

  it('accepts a package subpath whose directory merely BEGINS with dots', () => {
    // The twin of `repoJoin`'s segment-exact check, which the relative branch
    // already had. `..config/mod.js` normalises to itself and is a legal
    // directory name; read as an escape, the edge is dropped and the seam
    // check is silently disabled for that path.
    // 相対パスの処理ですでに使っている repoJoin の判定と同じく、パス要素単位で照合する。
    // ..config/mod.js は正規化しても同じで、正当なディレクトリ名を含む。
    // 親への移動と誤判定すると依存関係が消え、そのパスの連携を気付かずに確認し損ねる。
    const dotted = new Set(['packages/core/..config/mod.ts']);
    expect(
      resolveSpecifier(
        'packages/cli/src/z.ts',
        '@qwen/core/..config/mod.js',
        dotted,
        pkgs,
      ),
    ).toBe('packages/core/..config/mod.ts');
    // A genuine escape is still refused.
    // 実際に範囲の外に出るパスは引き続き拒否する。
    expect(
      resolveSpecifier(
        'packages/cli/src/z.ts',
        '@qwen/core/../outside.js',
        new Set(['packages/outside.ts', 'outside.ts']),
        pkgs,
      ),
    ).toBeNull();
  });

  // 【補足】拡張子なしの指定子は拡張子を補って探し、ディレクトリ指定なら dir/index.ts を探すことを確認する。
  it('walks extensions and index forms for extensionless specifiers', () => {
    expect(resolveSpecifier('packages/cli/src/z.ts', './a', files)).toBe(
      'packages/cli/src/a.ts',
    );
    expect(resolveSpecifier('packages/cli/src/z.ts', './dir', files)).toBe(
      'packages/cli/src/dir/index.ts',
    );
  });

  // 【補足】'@qwen/core' のようなパッケージ名は、そのパッケージのエントリ（src/index.ts）やサブパスに解決されることを確認する。
  it('resolves workspace-package specifiers, entry and subpath alike', () => {
    expect(
      resolveSpecifier('packages/cli/src/z.ts', '@qwen/core', files, pkgs),
    ).toBe('packages/core/src/index.ts');
    expect(
      resolveSpecifier(
        'packages/cli/src/z.ts',
        '@qwen/core/src/util/x.js',
        files,
        pkgs,
      ),
    ).toBe('packages/core/src/util/x.ts');
    // A dist deep-import names build output; the src fallback finds the source.
    // dist 以下への直接インポートはビルド出力を指す。
    // src を調べることで元のソースが見つかる。
    expect(
      resolveSpecifier(
        'packages/cli/src/z.ts',
        '@qwen/core/util/x.js',
        files,
        pkgs,
      ),
    ).toBe('packages/core/src/util/x.ts');
  });

  it('maps an emitted .js specifier to a .tsx source — the UI layer convention', () => {
    const uiFiles = new Set(['packages/cli/src/ui/App.tsx']);
    expect(
      resolveSpecifier(
        'packages/cli/src/ui/AppContainer.tsx',
        './App.js',
        uiFiles,
      ),
    ).toBe('packages/cli/src/ui/App.tsx');
  });

  it('resolves .cjs to .cts — every EXT_MAP row has a resolution pin', () => {
    expect(resolveSpecifier('a.ts', './f.cjs', new Set(['f.cts']))).toBe(
      'f.cts',
    );
  });

  it('dist deep-imports resolve under BOTH emit layouts', () => {
    const pkgs = [{ name: '@qwen/core', dir: 'packages/core' }];
    // dist/src/… layout (this repo): strip dist, keep the rest.
    // このリポジトリの dist/src/… 配置では、dist だけを外し、残りを維持する。
    expect(
      resolveSpecifier(
        'a.ts',
        '@qwen/core/dist/src/utils/x.js',
        new Set(['packages/core/src/utils/x.ts']),
        pkgs,
      ),
    ).toBe('packages/core/src/utils/x.ts');
    // flat dist/… layout: strip dist, add src.
    // dist/… の直下に出力する配置では、dist を外して src を補う。
    expect(
      resolveSpecifier(
        'a.ts',
        '@qwen/core/dist/utils/x.js',
        new Set(['packages/core/src/utils/x.ts']),
        pkgs,
      ),
    ).toBe('packages/core/src/utils/x.ts');
  });

  it('resolves .mjs to .mts and root-package (dir: "") specifiers', () => {
    const rootFiles = new Set(['src/index.ts', 'src/util/x.ts', 'mod.mts']);
    const rootPkg = [{ name: 'root', dir: '' }];
    expect(resolveSpecifier('a.ts', './mod.mjs', rootFiles)).toBe('mod.mts');
    expect(resolveSpecifier('a.ts', 'root', rootFiles, rootPkg)).toBe(
      'src/index.ts',
    );
    expect(
      resolveSpecifier('a.ts', 'root/src/util/x.js', rootFiles, rootPkg),
    ).toBe('src/util/x.ts');
  });

  it('strips the dist/ segment on emitted-tree deep imports', () => {
    const distFiles = new Set(['packages/core/src/utils/foo.ts']);
    const distPkgs = [{ name: '@qwen/core', dir: 'packages/core' }];
    expect(
      resolveSpecifier(
        'a.ts',
        '@qwen/core/dist/utils/foo.js',
        distFiles,
        distPkgs,
      ),
    ).toBe('packages/core/src/utils/foo.ts');
  });

  it('maps an emitted .js to a .jsx source, and normalises package subpaths', () => {
    expect(resolveSpecifier('a.ts', './W.js', new Set(['W.jsx']))).toBe(
      'W.jsx',
    );
    const pkgs = [{ name: '@q/core', dir: 'packages/core' }];
    expect(
      resolveSpecifier(
        'a.ts',
        '@q/core/src/util/../x.js',
        new Set(['packages/core/src/x.ts']),
        pkgs,
      ),
    ).toBe('packages/core/src/x.ts');
    // …and a subpath escaping the package resolves to nothing.
    // パッケージ外に出るサブパスには解決先がない。
    expect(
      resolveSpecifier(
        'a.ts',
        '@q/core/../outside.js',
        new Set(['outside.ts']),
        pkgs,
      ),
    ).toBeNull();
  });

  it('a directory that merely BEGINS with dots is not a root escape', () => {
    const dotFiles = new Set(['..config/mod.ts']);
    expect(resolveSpecifier('a.ts', './..config/mod.js', dotFiles)).toBe(
      '..config/mod.ts',
    );
    // Separating case for the guard itself: membership CONTAINS the escaping
    // path, so only repoJoin's refusal produces the null.
    // 判定自体を切り分けるため、範囲の外に出るパスも候補集合に入れている。
    // したがって null は repoJoin がそのパスを拒否した場合にだけ返る。
    expect(
      resolveSpecifier('a.ts', '../../x', new Set(['../../x.ts'])),
    ).toBeNull();
  });

  it('resolves a specifier that already names its source extension', () => {
    // The literal-form candidate: `./a.ts` from a repo that imports source
    // extensions directly (deno-style, or a `.json`/`.css` asset import).
    // 拡張子を書き換えずに調べる候補。
    // Deno 形式でソースの拡張子を直接指定するリポジトリの ./a.ts や、.json、.css アセットのインポートが該当する。
    expect(
      resolveSpecifier('a.ts', './data.json', new Set(['data.json'])),
    ).toBe('data.json');
    expect(resolveSpecifier('a.ts', './b.ts', new Set(['b.ts']))).toBe('b.ts');
  });

  // 【補足】解決できない 3 パターン（候補集合にない、ルートより上、未知のパッケージ）はすべて null になることを確認する。
  it('returns null outside membership, above the root, and for unknown packages', () => {
    expect(
      resolveSpecifier('packages/cli/src/z.ts', './missing', files),
    ).toBeNull();
    expect(resolveSpecifier('a.ts', '../../escape', files)).toBeNull();
    expect(resolveSpecifier('a.ts', 'left-pad', files, pkgs)).toBeNull();
  });
});

// 【補足】「変更されたファイルをインポートしている候補」を探す処理を検証する。read はファイル内容を返す注入関数で、
// null は読めなかった（削除済み等）ことを表す。戻り値は Map<候補パス, 依存している変更ファイルの配列>。
describe('dependentsOfChanged', () => {
  const sources = new Map<string, string>([
    ['src/caller.ts', "import { f } from './changed.js';"],
    ['src/bystander.ts', "import { g } from './other.js';"],
    ['src/changed.ts', "import { h } from './caller.js';"],
  ]);
  const read = (p: string) => sources.get(p) ?? null;

  it('returns only candidates that import a changed file, with the edges named', () => {
    const changed = new Set(['src/changed.ts']);
    const out = dependentsOfChanged(
      changed,
      ['src/caller.ts', 'src/bystander.ts', 'src/changed.ts'],
      read,
    );
    expect([...out.entries()]).toEqual([['src/caller.ts', ['src/changed.ts']]]);
  });

  it('skips candidates already in the changed set — they are in scope on their own account', () => {
    const changed = new Set(['src/changed.ts', 'src/caller.ts']);
    const out = dependentsOfChanged(changed, ['src/caller.ts'], read);
    expect(out.size).toBe(0);
  });

  it('consults the packages argument for cross-package edges', () => {
    const out = dependentsOfChanged(
      new Set(['packages/core/src/index.ts']),
      ['packages/cli/src/z.ts'],
      () => "import { x } from '@qwen/core';",
      [{ name: '@qwen/core', dir: 'packages/core' }],
    );
    expect([...out.entries()]).toEqual([
      ['packages/cli/src/z.ts', ['packages/core/src/index.ts']],
    ]);
  });

  it('an unreadable candidate contributes no edge and no crash', () => {
    const out = dependentsOfChanged(
      new Set(['src/changed.ts']),
      ['src/gone.ts'],
      () => null,
    );
    expect(out.size).toBe(0);
  });
});

// 【補足】各ファイルから親ディレクトリをたどって最も近い package.json を見つけ、より深い（具体的な）ディレクトリを
// 先に並べることを検証する。不正な JSON や name のない package.json は例外にせず無視する（fail-quiet）。
describe('discoverWorkspacePackages', () => {
  const manifests = new Map<string, string>([
    ['package.json', JSON.stringify({ name: 'root' })],
    ['packages/core/package.json', JSON.stringify({ name: '@qwen/core' })],
    ['packages/cli/package.json', JSON.stringify({ name: '@qwen/cli' })],
  ]);
  const read = (p: string) => manifests.get(p) ?? null;

  it('maps each file to its nearest manifest, most specific dir first', () => {
    const pkgs = discoverWorkspacePackages(
      ['packages/core/src/a.ts', 'packages/cli/src/deep/b.ts', 'scripts/x.js'],
      read,
    );
    expect(pkgs).toEqual([
      { name: '@qwen/core', dir: 'packages/core' },
      { name: '@qwen/cli', dir: 'packages/cli' },
      { name: 'root', dir: '' },
    ]);
  });

  it('is fail-quiet on malformed or nameless manifests', () => {
    for (const manifest of [
      'not json',
      JSON.stringify({ name: '' }),
      JSON.stringify({}),
    ]) {
      const pkgs = discoverWorkspacePackages(['pkg/src/a.ts'], (p) =>
        p === 'pkg/package.json' ? manifest : null,
      );
      expect(pkgs).toEqual([]);
    }
  });
});
