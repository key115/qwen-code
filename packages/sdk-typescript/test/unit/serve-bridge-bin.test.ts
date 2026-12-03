/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// SDK パッケージが配布する実行ファイル `qwen-serve-mcp`（serve-bridge の bin）が、
// 起動可能な形でビルドされることを検証する回帰テスト。具体的には先頭行にだけ
// hashbang（`#!/usr/bin/env node`）があり、2 行目に重複していないこと、
// `node --check` で構文エラーにならないことを確認する。
// ビルド設定は scripts/serve-bridge-bin-build-options.js を共有して使い、
// 実際のビルド（scripts/build.js）と同じ条件で esbuild を走らせる。
import { describe, it, expect } from 'vitest';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';
// @ts-expect-error - build script helper, not part of the typed `src` surface.
import { serveBridgeBinBuildOptions } from '../../scripts/serve-bridge-bin-build-options.js';

const rootDir = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
// Derived from the manifest rather than restated: against a stale hardcoded
// path, `existsSync` below would read relocation of the bin output as a
// clean tree and silently skip the `dist/` case forever.
//
// 日本語
// bin のパスはハードコードせず package.json（マニフェスト）から導出する。古いパスを直書きしていると、
// bin の出力先が移動したときに下の `existsSync` が「dist/ が無いきれいなツリー」と誤認し、
// dist/ のケースを永遠に黙ってスキップしてしまうため。
const pkg = JSON.parse(readFileSync(join(rootDir, 'package.json'), 'utf8')) as {
  bin: Record<string, string>;
};
const shippedBinPath = join(rootDir, pkg.bin['qwen-serve-mcp']);

/**
 * `qwen-serve-mcp` shipped unstartable in `@qwen-code/sdk@0.1.8`: an esbuild
 * `banner` stacked a second `#!/usr/bin/env node` onto line 2 of the bundle on
 * top of the one the entry point already carries. node strips only the first
 * hashbang line, so the bin died with `SyntaxError: Invalid or unexpected
 * token` through both `node <file>` and the shebang.
 *
 * `scripts/build.js` guards it at build time, but a guard is only as good as
 * its own survival: neutralize it (swallow the error, warn instead of throw,
 * drop the call) and every suite in this repo stays green while the next
 * banner regression publishes. So pin the bytes here instead — build the bin
 * with the build script's own options and assert on the output, which reds on
 * a banner regression whatever happens to `assertExecutableBin`.
 *
 * 日本語
 * `@qwen-code/sdk@0.1.8` では `qwen-serve-mcp` が起動不能な状態で出荷された。esbuild の
 * `banner` 設定が、エントリポイント自身が持つ hashbang の上に 2 つ目の `#!/usr/bin/env node`
 * を積み、それがバンドルの 2 行目に来てしまったためである。node が取り除くのは最初の
 * hashbang 行だけなので、`node <file>` でもシバン経由でも
 * `SyntaxError: Invalid or unexpected token` で落ちた。
 *
 * `scripts/build.js` はビルド時にこれをガードしているが、ガードはそれ自体が残っていて初めて
 * 意味がある。ガードを無効化（エラーを握りつぶす、throw を警告に変える、呼び出しを消す）
 * されても、このリポジトリの全テストは緑のまま次のバナー退行が公開されてしまう。そこで
 * ここでバイト列を固定する。ビルドスクリプトと同じオプションで bin をビルドし、その出力を
 * 検証することで、`assertExecutableBin` がどうなっていてもバナー退行で赤になるようにする。
 */
describe('serve-bridge bin artifact', () => {
  const readLines = (filePath: string) =>
    readFileSync(filePath, 'utf8').split('\n');

  it('emits exactly one hashbang, on line 1, and parses', async () => {
    const outDir = mkdtempSync(join(tmpdir(), 'serve-bridge-bin-'));
    // The bundle is ESM but must keep the shipped name `bin.js`
    // (`bin.qwen-serve-mcp` maps to a `.js` file), and nothing above
    // os.tmpdir() declares a module goal, so `node --check` below would lean
    // on module-syntax detection — default-enabled only from Node 22.7, while
    // the package supports >=22.0.0. Declare the goal instead.
    //
    // 日本語
    // バンドルは ESM だが、配布名 `bin.js` を保つ必要がある（`bin.qwen-serve-mcp` が `.js` を指すため）。
    // また os.tmpdir() より上にモジュール種別を宣言する package.json が無いので、下の
    // `node --check` はモジュール構文の自動判定に頼ることになる。この自動判定は Node 22.7 以降で
    // しか既定有効でない一方、パッケージは >=22.0.0 をサポートする。そこで "type": "module" を
    // 明示的に宣言しておく。
    writeFileSync(join(outDir, 'package.json'), '{"type": "module"}\n');
    const outfile = join(outDir, 'bin.js');
    try {
      await esbuild.build(serveBridgeBinBuildOptions(rootDir, outfile));

      const lines = readLines(outfile);
      expect(lines[0]).toBe('#!/usr/bin/env node');
      expect(lines[1]?.startsWith('#!')).toBe(false);
      expect(() =>
        execFileSync('node', ['--check', outfile], { stdio: 'pipe' }),
      ).not.toThrow();
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  });

  // Second line of defence, covering a banner added at the call site rather
  // than in the shared options. `npm ci` builds every workspace through the
  // root `prepare` script, so this runs in CI; it is skipped rather than
  // failed on a tree whose `dist/` was cleaned, or installed with
  // `QWEN_SKIP_PREPARE`.
  //
  // 日本語
  // 第二の防衛線。共有オプションではなく呼び出し側でバナーが追加された場合をカバーする。
  // `npm ci` はルートの `prepare` スクリプトで全ワークスペースをビルドするので CI ではこのテストが走る。
  // `dist/` が消されたツリーや `QWEN_SKIP_PREPARE` でインストールしたツリーでは、失敗ではなく
  // スキップとする（it.skipIf は条件が真ならテストをスキップする vitest の API）。
  it.skipIf(!existsSync(shippedBinPath))(
    'ships that same shape in dist/',
    () => {
      const lines = readLines(shippedBinPath);
      expect(lines[0]).toBe('#!/usr/bin/env node');
      expect(lines[1]?.startsWith('#!')).toBe(false);
      expect(() =>
        execFileSync('node', ['--check', shippedBinPath], { stdio: 'pipe' }),
      ).not.toThrow();
    },
  );
});
