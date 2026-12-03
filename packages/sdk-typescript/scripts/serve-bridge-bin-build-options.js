/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { join } from 'node:path';

/**
 * esbuild options for the published `qwen-serve-mcp` bin.
 *
 * Deliberately no hashbang `banner`: esbuild already carries the entry point's
 * own `#!/usr/bin/env node` into the output, so a banner emits a SECOND one on
 * line 2 — which esbuild accepts and node rejects with a `SyntaxError`, through
 * both `node <file>` and the shebang.
 *
 * Shared with `test/unit/serve-bridge-bin.test.ts`, which builds with these
 * exact options and pins the emitted bytes. That keeps the regression covered
 * by the test suite and not only by the build-time `assertExecutableBin` guard,
 * which a future edit could weaken with every suite still green.
 *
 * 日本語
 * 公開される `qwen-serve-mcp` 実行ファイル（bin）用の esbuild オプション。
 *
 * 意図的に hashbang の `banner` を付けない。esbuild はエントリーポイント自身の `#!/usr/bin/env node` を
 * 既に出力へ引き継ぐので、banner を付けると 2 行目に「2 つ目」の hashbang が出力される。esbuild はそれを
 * 受け付けてしまうが、node は `node <file>` でも shebang 経由でも `SyntaxError` で拒否する。
 *
 * `test/unit/serve-bridge-bin.test.ts` と共有しており、テストはまったく同じオプションでビルドして
 * 出力バイト列を固定検証する。これにより、この回帰はビルド時の `assertExecutableBin` ガードだけでなく
 * テストスイートでも検出される（ガードだけだと、将来の修正で弱められてもテストが全部通ったままになり得る）。
 *
 * 【補足】このファイルの役割: scripts/build.js から呼ばれ、serve-bridge の bin.ts を Node 向け ESM 1 ファイルに
 * バンドルする設定を返す。@modelcontextprotocol/sdk は external（利用者の依存として解決）にする。
 *
 * @param {string} rootDir Package root (the directory holding `src`).（パッケージのルート。`src` を含むディレクトリ）
 * @param {string} outfile Absolute path to write the bundle to.（バンドルの出力先の絶対パス）
 * @returns {import('esbuild').BuildOptions} esbuild.build() にそのまま渡せるオプション
 */
export function serveBridgeBinBuildOptions(rootDir, outfile) {
  return {
    entryPoints: [join(rootDir, 'src', 'daemon-mcp', 'serve-bridge', 'bin.ts')],
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node22',
    outfile,
    external: ['@modelcontextprotocol/sdk'],
    sourcemap: false,
  };
}
