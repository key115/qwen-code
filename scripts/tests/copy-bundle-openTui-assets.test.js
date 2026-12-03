/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Verifies copy_bundle_assets.js relocates the OpenTUI renderer runtime
 * assets (parser worker, tree-sitter grammars, web-tree-sitter wasm and the
 * native render library) into dist/opentui-assets under exactly the keys the
 * runtime gate (packages/cli/src/ui/opentui/opentui-assets.ts) checks before
 * pointing OTUI_ASSET_ROOT at them.
 *
 * 日本語
 * copy_bundle_assets.js が OpenTUI レンダラー（ターミナル UI 描画ライブラリ）の実行時アセット
 * （パーサー用ワーカー、tree-sitter の文法ファイル、web-tree-sitter の wasm、ネイティブ描画ライブラリ）を
 * dist/opentui-assets 配下へ移すことを検証する。配置先のキー（相対パス）は、実行時ゲート
 * （packages/cli/src/ui/opentui/opentui-assets.ts）が OTUI_ASSET_ROOT をそこへ向ける前に
 * 存在確認するキーと完全に一致していなければならない。
 *
 * 【補足】このファイルの役割: scripts/copy_bundle_assets.js の copyOpenTuiAssets() のテスト。
 * `npm run bundle` で単一ファイル dist/cli.js を作る際、node_modules 内のアセットは同梱されないため、
 * 実行時に必要なファイルを別途 dist へコピーする。キーがずれると実行時にアセットが見つからず
 * OpenTUI が使えなくなる。tree-sitter はソースコードの構文解析ライブラリ（シンタックスハイライト用）。
 */

import { describe, expect, it } from 'vitest';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { copyOpenTuiAssets } from '../copy_bundle_assets.js';

// 【補足】一時ディレクトリに偽の node_modules を作るヘルパー（本物のパッケージは不要）。
// @opentui/core（ワーカー・言語別アセット）、macOS arm64 用ネイティブライブラリ（.dylib）、
// web-tree-sitter（wasm）を最小構成で用意する。
function seedOpentuiPackages(root) {
  const coreDir = join(root, 'node_modules', '@opentui', 'core');
  mkdirSync(coreDir, { recursive: true });
  writeFileSync(
    join(coreDir, 'package.json'),
    JSON.stringify({ name: '@opentui/core', main: 'index.node.js' }),
  );
  writeFileSync(join(coreDir, 'index.node.js'), 'module.exports = {};');
  writeFileSync(join(coreDir, 'parser.worker.js'), '// worker');
  for (const [lang, files] of [
    ['javascript', ['highlights.scm', 'tree-sitter-javascript.wasm']],
    [
      'markdown',
      ['highlights.scm', 'injections.scm', 'tree-sitter-markdown.wasm'],
    ],
  ]) {
    const langDir = join(coreDir, 'assets', lang);
    mkdirSync(langDir, { recursive: true });
    for (const file of files) {
      writeFileSync(join(langDir, file), `${lang}/${file}`);
    }
  }

  const platformDir = join(
    root,
    'node_modules',
    '@opentui',
    'core-darwin-arm64',
  );
  mkdirSync(platformDir, { recursive: true });
  writeFileSync(
    join(platformDir, 'package.json'),
    JSON.stringify({ name: '@opentui/core-darwin-arm64' }),
  );
  writeFileSync(join(platformDir, 'libopentui.dylib'), 'native');

  const treeSitterDir = join(root, 'node_modules', 'web-tree-sitter');
  mkdirSync(treeSitterDir, { recursive: true });
  writeFileSync(
    join(treeSitterDir, 'package.json'),
    JSON.stringify({ name: 'web-tree-sitter', main: 'tree-sitter.js' }),
  );
  writeFileSync(join(treeSitterDir, 'tree-sitter.js'), '');
  writeFileSync(join(treeSitterDir, 'tree-sitter.wasm'), 'wasm');
}

// 【補足】Linux 用の 2 種類（glibc 版と musl 版）のネイティブライブラリ（.so）を用意するヘルパー。
function seedLinuxPlatformPackages(root) {
  for (const name of ['core-linux-x64', 'core-linux-x64-musl']) {
    const platformDir = join(root, 'node_modules', '@opentui', name);
    mkdirSync(platformDir, { recursive: true });
    writeFileSync(
      join(platformDir, 'package.json'),
      JSON.stringify({ name: `@opentui/${name}` }),
    );
    writeFileSync(join(platformDir, 'libopentui.so'), 'native');
  }
}

describe('copyOpenTuiAssets', () => {
  // 【補足】正常系: 必要なアセットが期待どおりのキーで返され、実際に dest 配下に存在すること。
  it('copies the runtime assets under the exact OTUI_ASSET_ROOT keys', () => {
    const root = mkdtempSync(join(tmpdir(), 'opentui-bundle-assets-'));
    try {
      writeFileSync(join(root, 'package.json'), JSON.stringify({}));
      seedOpentuiPackages(root);

      const copied = copyOpenTuiAssets({ root });

      const dest = join(root, 'dist', 'opentui-assets');
      expect(copied).toContain('@opentui/core/parser.worker.js');
      expect(copied).toContain(
        '@opentui/core/assets/javascript/tree-sitter-javascript.wasm',
      );
      expect(copied).toContain('@opentui/core/assets/markdown/injections.scm');
      expect(copied).toContain('web-tree-sitter/tree-sitter.wasm');
      expect(copied).toContain('@opentui/core-darwin-arm64/libopentui.dylib');
      for (const key of copied) {
        expect(existsSync(join(dest, key)), key).toBe(true);
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // 【補足】@opentui/core が無い環境でもバンドル全体は失敗させず、空配列を返して何も作らないこと。
  it('warns and skips (never fails the bundle) without @opentui/core', () => {
    const root = mkdtempSync(join(tmpdir(), 'opentui-bundle-assets-'));
    try {
      writeFileSync(join(root, 'package.json'), JSON.stringify({}));
      const copied = copyOpenTuiAssets({ root });
      expect(copied).toEqual([]);
      expect(existsSync(join(root, 'dist', 'opentui-assets'))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('drops a stale tree from an earlier bundle', () => {
    const root = mkdtempSync(join(tmpdir(), 'opentui-bundle-assets-'));
    try {
      writeFileSync(join(root, 'package.json'), JSON.stringify({}));
      seedOpentuiPackages(root);
      // Simulate a leftover from an earlier bundle whose source set still
      // included a platform this install no longer carries: the runtime
      // gate checks key existence only, so it must not survive a re-copy.
      // 以前のバンドルの残骸を模擬する。その時のコピー元にはこのインストールにはもう無い
      // プラットフォームが含まれていた。実行時ゲートはキーの存在しか見ないので、
      // 再コピー後に残っていてはならない（残ると存在しないはずのライブラリを使おうとする）。
      const staleKey = '@opentui/core-linux-x64-musl/libopentui.so';
      const stalePath = join(
        root,
        'dist',
        'opentui-assets',
        ...staleKey.split('/'),
      );
      mkdirSync(dirname(stalePath), { recursive: true });
      writeFileSync(stalePath, 'stale');

      const copied = copyOpenTuiAssets({ root });

      expect(copied).not.toContain(staleKey);
      expect(existsSync(stalePath)).toBe(false);
      expect(
        existsSync(
          join(
            root,
            'dist',
            'opentui-assets',
            '@opentui',
            'core-darwin-arm64',
            'libopentui.dylib',
          ),
        ),
      ).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  // npm installs both Linux flavors on a glibc host — only `libc` separates
  // them — and the musl library then aborts AppImage packaging, because
  // linuxdeploy runs `ldd` over every ELF in the tree and no glibc system
  // resolves its `libc.so`.
  // glibc のホストでは npm が Linux 向けの 2 種類（区別は `libc` 指定だけ）を両方インストールする。
  // すると musl 版ライブラリが AppImage のパッケージングを中断させる。linuxdeploy はツリー内の
  // すべての ELF に `ldd` を実行するが、glibc のシステムでは musl 版の `libc.so` を解決できないため。
  // 【補足】そこで引数 musl に応じて、ホストの libc に合う方だけをコピーすることを検証する。
  it.each([
    { musl: false, kept: 'core-linux-x64', dropped: 'core-linux-x64-musl' },
    { musl: true, kept: 'core-linux-x64-musl', dropped: 'core-linux-x64' },
  ])(
    'copies only the Linux library for this host libc (musl: $musl)',
    ({ musl, kept, dropped }) => {
      const root = mkdtempSync(join(tmpdir(), 'opentui-bundle-assets-'));
      try {
        writeFileSync(join(root, 'package.json'), JSON.stringify({}));
        seedOpentuiPackages(root);
        seedLinuxPlatformPackages(root);

        const copied = copyOpenTuiAssets({ root, musl });

        expect(copied).toContain(`@opentui/${kept}/libopentui.so`);
        expect(copied).not.toContain(`@opentui/${dropped}/libopentui.so`);
        const dest = join(root, 'dist', 'opentui-assets', '@opentui');
        expect(existsSync(join(dest, kept, 'libopentui.so'))).toBe(true);
        expect(existsSync(join(dest, dropped))).toBe(false);
      } finally {
        rmSync(root, { recursive: true, force: true });
      }
    },
  );
});
