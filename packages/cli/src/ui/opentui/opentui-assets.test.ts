/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Verifies the OpenTUI asset relocation gate that restores tree-sitter
 * syntax highlighting in bundled builds: the package name / asset-key
 * derivation and the all-or-nothing `OTUI_ASSET_ROOT` activation.
 *
 * 日本語
 * バンドル版ビルドで tree-sitter によるシンタックスハイライトを復活させる
 * 「OpenTUI アセット再配置ゲート」を検証する。対象は、パッケージ名／アセットキーの
 * 導出ロジックと、`OTUI_ASSET_ROOT` を「全部揃っていれば設定、1 つでも欠ければ設定しない」
 * （all-or-nothing）という有効化ルール。
 */

// 【補足】このファイルの役割: packages/cli/src/ui/opentui/opentui-assets.ts のユニットテスト。
// opentui-assets.ts は start-opentui-ui.tsx から副作用 import され、esbuild バンドルの隣に
// コピーされたアセット（scripts/copy_bundle_assets.js が配置）へ OTUI_ASSET_ROOT を向ける。
// テストは次の 3 グループに分かれる:
//   1. openTuiNativeAssetPackageName: OS/CPU から @opentui/core のネイティブパッケージ名を決める
//   2. requiredOpenTuiAssetKeys: そのプラットフォームで必須のアセットファイル一覧を作る
//   3. configureOpenTuiAssetRoot: 実ファイルを一時ディレクトリに作り、環境変数を設定する/しないを確認
// 環境変数は本物の process.env ではなく空オブジェクトを渡して検証しているため、
// テスト同士やテストランナー本体の環境を汚さない。

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  OPENTUI_ASSETS_DIRNAME,
  configureOpenTuiAssetRoot,
  openTuiNativeAssetPackageName,
  requiredOpenTuiAssetKeys,
} from './opentui-assets.js';

// 【補足】ネイティブライブラリ（libopentui.dylib など）を含むプラットフォーム別パッケージの
// 名前導出を検証する。名前が @opentui/core 本家の命名とずれると、コピー済みアセットの
// パス（アセットキー）が一致せず、ゲートが常に「不完全」と判定してしまう。
describe('openTuiNativeAssetPackageName', () => {
  it('mirrors @opentui/core platform package naming', () => {
    expect(openTuiNativeAssetPackageName('darwin', 'arm64', {})).toBe(
      '@opentui/core-darwin-arm64',
    );
    expect(openTuiNativeAssetPackageName('darwin', 'x64', {})).toBe(
      '@opentui/core-darwin-x64',
    );
    expect(openTuiNativeAssetPackageName('linux', 'x64', {})).toBe(
      '@opentui/core-linux-x64',
    );
    expect(openTuiNativeAssetPackageName('win32', 'x64', {})).toBe(
      '@opentui/core-win32-x64',
    );
  });

  // 【補足】Alpine Linux などの musl libc 環境向けの別パッケージ（-musl 接尾辞）が、
  // Linux かつ OPENTUI_LIBC=musl のときだけ選ばれることを確認する。macOS で同じ
  // 環境変数が設定されていても無視されるべき、という境界条件も含む。
  it('selects the musl variant only on Linux with OPENTUI_LIBC=musl', () => {
    expect(
      openTuiNativeAssetPackageName('linux', 'arm64', { OPENTUI_LIBC: 'musl' }),
    ).toBe('@opentui/core-linux-arm64-musl');
    expect(
      openTuiNativeAssetPackageName('linux', 'x64', { OPENTUI_LIBC: 'glibc' }),
    ).toBe('@opentui/core-linux-x64');
    expect(
      openTuiNativeAssetPackageName('darwin', 'arm64', {
        OPENTUI_LIBC: 'musl',
      }),
    ).toBe('@opentui/core-darwin-arm64');
  });

  // 【補足】未対応の OS/CPU 組み合わせでは undefined を返し、呼び出し側が
  // 「再配置しない（従来のパッケージ相対の挙動に任せる）」と判断できることを確認する。
  it('returns undefined outside the supported platform/arch matrix', () => {
    expect(openTuiNativeAssetPackageName('freebsd', 'x64', {})).toBeUndefined();
    expect(openTuiNativeAssetPackageName('darwin', 'ia32', {})).toBeUndefined();
  });
});

// 【補足】「このプラットフォームで揃っていなければならないファイル」の一覧を検証する。
// この一覧がゲートの完全性チェックの基準になるため、主要な種類（ネイティブライブラリ、
// パーサーワーカー、tree-sitter 本体の wasm、各言語の文法 wasm）が含まれることを確かめる。
describe('requiredOpenTuiAssetKeys', () => {
  it('covers the native library, parser worker, grammars and wasm runtime', () => {
    const keys = requiredOpenTuiAssetKeys('darwin', 'arm64', {});
    expect(keys).toBeDefined();
    expect(keys).toContain('@opentui/core-darwin-arm64/libopentui.dylib');
    expect(keys).toContain('@opentui/core/parser.worker.js');
    expect(keys).toContain('web-tree-sitter/tree-sitter.wasm');
    expect(keys).toContain(
      '@opentui/core/assets/markdown/tree-sitter-markdown.wasm',
    );
    expect(keys).toContain(
      '@opentui/core/assets/typescript/tree-sitter-typescript.wasm',
    );
  });

  // 【補足】ネイティブライブラリの拡張子・ファイル名は OS ごとに異なる
  // （macOS: .dylib、Linux: .so、Windows: 接頭辞 lib なしの .dll）。その差を確認する。
  it('uses the platform library file name', () => {
    expect(requiredOpenTuiAssetKeys('linux', 'x64', {})).toContain(
      '@opentui/core-linux-x64/libopentui.so',
    );
    expect(requiredOpenTuiAssetKeys('win32', 'x64', {})).toContain(
      '@opentui/core-win32-x64/opentui.dll',
    );
  });

  it('returns undefined on unsupported platforms', () => {
    expect(requiredOpenTuiAssetKeys('aix', 'ppc64', {})).toBeUndefined();
  });
});

// 【補足】実際にファイルシステム上へアセットツリーを作り、環境変数を設定するかどうかを検証する。
// 各テストごとに mkdtempSync で一意な一時ディレクトリを作り（beforeEach）、
// 終了後に再帰削除する（afterEach）ので、テスト間でファイルが干渉しない。
// configureOpenTuiAssetRoot(bundleDir, env, platform, arch) の戻り値は「採用された
// アセットルート」で、設定しなかった場合は undefined。
describe('configureOpenTuiAssetRoot', () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), 'opentui-assets-'));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  // 【補足】中身はダミー文字列 'asset' でよい。ゲートが見るのは「ファイルが存在するか」だけで、
  // 内容は検証しないため。arch は 'arm64' 固定で、テストもすべて arm64 で呼んでいる。
  /** Writes every required asset file under `<bundleDir>/opentui-assets`. （必須アセットファイルをすべて `<bundleDir>/opentui-assets` 配下に書き出す） */
  function seedCompleteTree(bundleDir: string, platform: string): void {
    const keys = requiredOpenTuiAssetKeys(platform, 'arm64', {}) ?? [];
    for (const key of keys) {
      const filePath = join(bundleDir, OPENTUI_ASSETS_DIRNAME, key);
      mkdirSync(dirname(filePath), { recursive: true });
      writeFileSync(filePath, 'asset');
    }
  }

  // 【補足】正常系: 全ファイルが揃っていれば env に OTUI_ASSET_ROOT が書き込まれ、
  // 同じパスが戻り値として返る。
  it('sets OTUI_ASSET_ROOT when the relocated tree is complete', () => {
    seedCompleteTree(tempDir, 'darwin');
    const env: NodeJS.ProcessEnv = {};
    const root = configureOpenTuiAssetRoot(tempDir, env, 'darwin', 'arm64');
    expect(root).toBe(join(tempDir, OPENTUI_ASSETS_DIRNAME));
    expect(env['OTUI_ASSET_ROOT']).toBe(join(tempDir, OPENTUI_ASSETS_DIRNAME));
  });

  it('leaves the environment alone when any asset is missing', () => {
    seedCompleteTree(tempDir, 'darwin');
    // Remove one grammar file: the gate must refuse rather than point
    // OTUI_ASSET_ROOT at an incomplete tree (@opentui/core throws on any
    // missing key under a configured root).
    // 文法ファイルを 1 つ削除する。ゲートは不完全なツリーに OTUI_ASSET_ROOT を向けるのではなく、
    // 設定を拒否しなければならない（ルートが設定されていると、@opentui/core はキーが 1 つでも
    // 欠けていれば例外を投げるため）。
    rmSync(
      join(
        tempDir,
        OPENTUI_ASSETS_DIRNAME,
        '@opentui/core/assets/markdown/tree-sitter-markdown.wasm',
      ),
    );
    const env: NodeJS.ProcessEnv = {};
    const root = configureOpenTuiAssetRoot(tempDir, env, 'darwin', 'arm64');
    expect(root).toBeUndefined();
    expect(env['OTUI_ASSET_ROOT']).toBeUndefined();
  });

  // 【補足】node_modules から直接実行する開発時など、opentui-assets ディレクトリ自体が
  // 無いケース。この場合も何もせず、パッケージ相対の解決に任せる。
  it('leaves the environment alone when the asset dir does not exist', () => {
    const env: NodeJS.ProcessEnv = {};
    expect(
      configureOpenTuiAssetRoot(tempDir, env, 'darwin', 'arm64'),
    ).toBeUndefined();
    expect(env['OTUI_ASSET_ROOT']).toBeUndefined();
  });

  // 【補足】ユーザーが自分で OTUI_ASSET_ROOT を設定していればそれを優先し、上書きしない。
  // 戻り値も既存の値になる。
  it('keeps a pre-existing OTUI_ASSET_ROOT untouched', () => {
    seedCompleteTree(tempDir, 'darwin');
    const env: NodeJS.ProcessEnv = { OTUI_ASSET_ROOT: '/custom/root' };
    const root = configureOpenTuiAssetRoot(tempDir, env, 'darwin', 'arm64');
    expect(root).toBe('/custom/root');
    expect(env['OTUI_ASSET_ROOT']).toBe('/custom/root');
  });

  // 【補足】ファイルが揃っていても、未対応プラットフォームでは必須キー一覧が作れないため
  // 設定しない（完全性を判断する基準が無いので安全側に倒す）。
  it('skips unsupported platforms even with a complete tree', () => {
    seedCompleteTree(tempDir, 'darwin');
    const env: NodeJS.ProcessEnv = {};
    expect(
      configureOpenTuiAssetRoot(tempDir, env, 'sunos', 'sparc'),
    ).toBeUndefined();
    expect(env['OTUI_ASSET_ROOT']).toBeUndefined();
  });
});
