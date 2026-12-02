/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * OpenTUI runtime asset relocation for bundled builds.
 *
 * @opentui/core resolves its tree-sitter assets (parser worker, grammar
 * wasm/scm files, `web-tree-sitter/tree-sitter.wasm`, the native render
 * library) through `OTUI_ASSET_ROOT` when that variable is set, and falls
 * back to package-relative paths (`new URL('./assets/…', import.meta.url)`)
 * otherwise. The package-relative fallback works when @opentui/core lives in
 * `node_modules`, but in the esbuild single-file bundle `import.meta.url`
 * points into `dist/`, so every asset lookup misses and code-block syntax
 * highlighting silently degrades to single-color output.
 *
 * The bundle step (`scripts/copy_bundle_assets.js`) therefore ships the
 * assets next to the bundle under `<bundleDir>/opentui-assets/<asset key>`,
 * and THIS module points `OTUI_ASSET_ROOT` at that directory — but only when
 * the directory is complete for the current platform. Setting the variable
 * with any key missing would make @opentui/core throw on every lookup
 * (including the native library), so an incomplete tree falls back to the
 * package-relative behavior instead.
 *
 * This module must initialize before `@opentui/core` is imported anywhere:
 * the native-library path is resolved during @opentui/core's own module
 * evaluation. `start-opentui-ui.tsx` imports it ahead of its own
 * `@opentui/core` import for exactly that reason; keep this file free of
 * `@opentui/*` imports.
 *
 * 日本語
 * バンドル版ビルドのための OpenTUI 実行時アセットの再配置。
 *
 * @opentui/core は tree-sitter 関連アセット（パーサーワーカー、文法の wasm/scm ファイル、
 * `web-tree-sitter/tree-sitter.wasm`、ネイティブ描画ライブラリ）を、環境変数
 * `OTUI_ASSET_ROOT` が設定されていればそこから解決し、未設定ならパッケージ相対パス
 * （`new URL('./assets/…', import.meta.url)`）へフォールバックする。このフォールバックは
 * @opentui/core が `node_modules` にある場合は機能するが、esbuild で 1 ファイルに
 * まとめたバンドルでは `import.meta.url` が `dist/` 内を指すため、すべてのアセット探索が
 * 失敗し、コードブロックのシンタックスハイライトが黙って単色表示に劣化してしまう。
 *
 * そこでバンドル工程（`scripts/copy_bundle_assets.js`）がアセットをバンドルの隣の
 * `<bundleDir>/opentui-assets/<アセットキー>` に配置し、*この* モジュールが
 * `OTUI_ASSET_ROOT` をそのディレクトリへ向ける。ただし現在のプラットフォーム向けに
 * ディレクトリが完全に揃っている場合に限る。キーが 1 つでも欠けた状態で変数を設定すると、
 * @opentui/core が（ネイティブライブラリを含む）すべての探索で例外を投げるため、
 * 不完全なツリーの場合はパッケージ相対の挙動へフォールバックさせる。
 *
 * このモジュールは `@opentui/core` がどこかで import されるより前に初期化されなければならない。
 * ネイティブライブラリのパスは @opentui/core 自身のモジュール評価中に解決されるからである。
 * `start-opentui-ui.tsx` がまさにその理由で自分の `@opentui/core` import より前にこれを
 * import している。このファイルには `@opentui/*` の import を入れないこと。
 *
 * 【補足】このファイルの役割: import されただけで（副作用 import）環境変数
 * OTUI_ASSET_ROOT を設定するモジュール。呼び出し元は
 * packages/cli/src/ui/opentui/start-opentui-ui.tsx の `import './opentui-assets.js';`。
 * ESM では import 文の評価順がソース上の順序どおりになるため、この順序に依存している
 * （Java のクラスロード順とは異なり、モジュール単位で上から順に評価される）。
 */

import { statSync } from 'node:fs';
import { join } from 'node:path';
import { resolveBundleDir } from '@qwen-code/qwen-code-core/utils/bundlePaths.js';

/** Directory name the bundle step writes the relocated assets into. （バンドル工程が再配置したアセットを書き込むディレクトリ名） */
export const OPENTUI_ASSETS_DIRNAME = 'opentui-assets';

/** Native library file name per platform (mirrors @opentui/core). （プラットフォームごとのネイティブライブラリのファイル名。@opentui/core と同じ対応表） */
// 【補足】Readonly<Record<string, string>> は「キーも値も文字列で、変更不可」の辞書型。
// Java の Collections.unmodifiableMap(Map<String,String>) に近いが、型レベルの制約のみ。
export const OPENTUI_NATIVE_LIBRARY_FILE: Readonly<Record<string, string>> = {
  darwin: 'libopentui.dylib',
  linux: 'libopentui.so',
  win32: 'opentui.dll',
};

/**
 * The `@opentui/core-<platform>-<arch>` package name the current runtime
 * loads its native library from, including the `-musl` variant selected via
 * `OPENTUI_LIBC=musl` on Linux. Undefined on unsupported platform/arch
 * combinations (same support matrix as @opentui/core's asset descriptor).
 *
 * 日本語
 * 現在のランタイムがネイティブライブラリを読み込む `@opentui/core-<platform>-<arch>`
 * パッケージ名を返す。Linux で `OPENTUI_LIBC=musl` により選ばれる `-musl` 版も含む。
 * 未対応の platform/arch の組み合わせでは undefined を返す
 * （サポート範囲は @opentui/core のアセット記述子と同じ）。
 *
 * 【補足】例: Linux x64（glibc）なら "@opentui/core-linux-x64"、
 * macOS Apple Silicon なら "@opentui/core-darwin-arm64"。引数のデフォルト値は
 * process の実値で、テストでは任意の値を注入できる。
 */
export function openTuiNativeAssetPackageName(
  platform: string = process.platform,
  arch: string = process.arch,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  if (!Object.hasOwn(OPENTUI_NATIVE_LIBRARY_FILE, platform)) {
    return undefined;
  }
  if (arch !== 'arm64' && arch !== 'x64') {
    return undefined;
  }
  const musl =
    platform === 'linux' && env['OPENTUI_LIBC'] === 'musl' ? '-musl' : '';
  return `@opentui/core-${platform}-${arch}${musl}`;
}

/**
 * Every asset key the renderer resolves through `OTUI_ASSET_ROOT` on this
 * platform: the native library, the tree-sitter parser worker, all bundled
 * grammar assets and the web-tree-sitter runtime. All of them must exist
 * under the root or the variable must stay unset (see module docs).
 *
 * 日本語
 * このプラットフォームで描画エンジンが `OTUI_ASSET_ROOT` 経由で解決するすべてのアセットキー
 * （ネイティブライブラリ、tree-sitter パーサーワーカー、同梱されている全文法アセット、
 * web-tree-sitter ランタイム）を返す。これらがすべてルート配下に存在するか、
 * さもなくば変数を未設定のままにしなければならない（モジュール冒頭の説明を参照）。
 */
export function requiredOpenTuiAssetKeys(
  platform: string = process.platform,
  arch: string = process.arch,
  env: NodeJS.ProcessEnv = process.env,
): string[] | undefined {
  const nativePackage = openTuiNativeAssetPackageName(platform, arch, env);
  const libraryFile = OPENTUI_NATIVE_LIBRARY_FILE[platform];
  if (!nativePackage || !libraryFile) {
    return undefined;
  }
  return [
    `${nativePackage}/${libraryFile}`,
    '@opentui/core/parser.worker.js',
    '@opentui/core/assets/javascript/highlights.scm',
    '@opentui/core/assets/javascript/tree-sitter-javascript.wasm',
    '@opentui/core/assets/typescript/highlights.scm',
    '@opentui/core/assets/typescript/tree-sitter-typescript.wasm',
    '@opentui/core/assets/markdown/highlights.scm',
    '@opentui/core/assets/markdown/injections.scm',
    '@opentui/core/assets/markdown/tree-sitter-markdown.wasm',
    '@opentui/core/assets/markdown_inline/highlights.scm',
    '@opentui/core/assets/markdown_inline/tree-sitter-markdown_inline.wasm',
    '@opentui/core/assets/zig/highlights.scm',
    '@opentui/core/assets/zig/tree-sitter-zig.wasm',
    'web-tree-sitter/tree-sitter.wasm',
  ];
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/**
 * Points `OTUI_ASSET_ROOT` at `<bundleDir>/opentui-assets` when that tree is
 * complete for the current platform; otherwise leaves the environment alone.
 * Returns the root that is in effect afterwards (pre-existing values win).
 *
 * 日本語
 * `<bundleDir>/opentui-assets` のツリーが現在のプラットフォーム向けに揃っていれば
 * `OTUI_ASSET_ROOT` をそこへ向け、そうでなければ環境変数には触れない。
 * 処理後に有効になっているルートを返す（既に設定済みの値があればそちらが優先）。
 *
 * 【補足】処理手順:
 *   1. 既に OTUI_ASSET_ROOT が設定済みならそれを尊重して即 return（ユーザー指定を上書きしない）
 *   2. 必要なアセットキー一覧を得る（未対応プラットフォームなら undefined で終了）
 *   3. 全キーについてファイルの存在を statSync で同期的に確認（1 つでも欠ければ終了）
 *   4. すべて揃っていれば env に設定して root を返す
 * 同期 I/O を使うのは、モジュール評価時（トップレベル）に完了させる必要があるため。
 */
export function configureOpenTuiAssetRoot(
  bundleDir: string,
  env: NodeJS.ProcessEnv = process.env,
  platform: string = process.platform,
  arch: string = process.arch,
): string | undefined {
  const existing = env['OTUI_ASSET_ROOT'];
  if (existing) {
    return existing;
  }
  const keys = requiredOpenTuiAssetKeys(platform, arch, env);
  if (!keys) {
    return undefined;
  }
  const root = join(bundleDir, OPENTUI_ASSETS_DIRNAME);
  for (const key of keys) {
    if (!isFile(join(root, key))) {
      return undefined;
    }
  }
  env['OTUI_ASSET_ROOT'] = root;
  return root;
}

// Side effect: configure the asset root as early as possible. start-opentui-ui
// imports this module before '@opentui/core', whose module evaluation
// resolves the native library path exactly once.
// 副作用: アセットルートをできるだけ早く設定する。start-opentui-ui は '@opentui/core' より
// 前にこのモジュールを import する。'@opentui/core' のモジュール評価はネイティブライブラリの
// パスをちょうど 1 回だけ解決するためである。
// 【補足】resolveBundleDir（packages/core/src/utils/bundlePaths.ts）は import.meta.url
// （このモジュール自身の URL）からバンドルの置かれたディレクトリを求める。
configureOpenTuiAssetRoot(resolveBundleDir(import.meta.url));
