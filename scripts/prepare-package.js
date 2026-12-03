/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Prepares the bundled CLI package for npm publishing
 * This script adds publishing metadata (package.json, README, LICENSE) to dist/
 * All runtime assets (cli.js, vendor/, *.sb) are already in dist/ from the bundle step
 *
 * 日本語
 * バンドル済み CLI パッケージを npm 公開用に準備する。
 * このスクリプトは公開用メタデータ（package.json、README、LICENSE）を dist/ に追加する。
 * 実行時アセット（cli.js、vendor/、*.sb）は bundle ステップの時点で既に dist/ に揃っている。
 */

// 【補足】このファイルの役割: `npm run prepare:package`（ルート package.json）の本体。
// `npm run build && npm run bundle` の後に実行し、dist/ をそのまま `npm publish` できる形にする。
// 処理の流れは preparePackage() を参照（成果物の存在確認 → ドキュメント/ロケール/拡張機能サンプルの
// コピー → 音声キャプチャのネイティブアドオン検証 → 配布用 package.json 生成 → 禁止文字列と
// サイズ上限のチェック → 構成表示）。
// 主な呼び出し元: リリースワークフロー、docker-sandbox E2E のイメージビルド、
// packages/desktop/scripts/prepare-runtime.js と packages/vscode-ide-companion/scripts/prepackage.js
// （この 2 つは `--host-runtime` 付きで呼び、npm 配布専用の OpenTUI アセットを含めない）。

import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import semver from 'semver';
import os from 'node:os';
import {
  NPM_BUN_OPTIONAL_DEPENDENCIES,
  NPM_OPENTUI_NATIVE_ASSETS,
  prepareNpmOpenTuiAssets,
  stageOpenTuiPackages,
} from './opentui-package-assets.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const defaultRootDir = path.resolve(__dirname, '..');
// 【補足】テストファイル（*.test.js、*.spec.d.ts、*.test.js.map など）を判定する正規表現。
// 音声キャプチャの dist に「テスト以外の実行用 JS」があるかを調べるときに除外するのに使う。
const TEST_FILE_RE = /\.(test|spec)\.(d\.)?[mc]?[jt]s(\.map)?$/;
// The docker-sandbox E2E leg builds its image by running this script, so an
// over-budget package turns main's E2E run red as well as blocking publishing.
//
// 日本語
// docker-sandbox の E2E はこのスクリプトを実行してイメージをビルドするため、パッケージがサイズ上限を
// 超えると公開がブロックされるだけでなく、main ブランチの E2E 実行も失敗（赤）になる。
// 【補足】展開後サイズの既定上限は 160 MiB。
const DEFAULT_MAX_NPM_PACKAGE_UNPACKED_BYTES = 160 * 1024 * 1024;
// 【補足】禁止文字列スキャンの対象にするテキストファイルの拡張子（バイナリは対象外）。
const PACKAGE_TEXT_FILE_RE =
  /\.(?:[cm]?[jt]sx?|json|md|html|css|txt|ya?ml|sh|svg|map)$/i;
// 【補足】公開パッケージに含まれてはならない文字列。npm のマルウェア/データ流出スキャナーが
// 疑わしいと判定しうるもの（外部への送信先として悪用されがちなドメイン、同梱すべきでない依存名）。
// 【推測】join で分割して組み立てているのは、このスクリプト自体がスキャンや検索に引っかからないようにするため。
const PACKAGE_SCAN_FORBIDDEN_LITERALS = [
  ['chrome', 'devtools', 'mcp'].join('-'),
  ['puppeteer', 'core'].join('-'),
  ['oastify', 'com'].join('.'),
  ['webhook', 'site'].join('.'),
  ['ngrok', 'io'].join('.'),
  ['ngrok-free', 'app'].join('.'),
];

// 【補足】パッケージ準備のメイン関数。引数は分割代入＋既定値付きのオプションオブジェクト
// （Java でいう Builder や名前付き引数の代わり。テストでは rootDir や上限値を差し替えられる）。
//   - requireNativeAudioCapture: true なら音声キャプチャアドオンが揃っていない場合に失敗させる
//     （QWEN_REQUIRE_AUDIO_CAPTURE_PREBUILD=1 で有効。正式リリース時に使う）
//   - maxPackageUnpackedBytes: 展開後サイズの上限
//   - opentuiModulesDir: npm 配布用に OpenTUI のネイティブパッケージを一時展開したディレクトリ
//   - npmDistribution: false（--host-runtime）ならデスクトップ/VS Code 拡張に同梱する用途で、
//     npm 配布専用の OpenTUI/Bun 関連アセットを含めない
// 各ステップは失敗時に例外または process.exit(1) で処理を中断する。
export function preparePackage({
  rootDir = defaultRootDir,
  requireNativeAudioCapture = process.env
    .QWEN_REQUIRE_AUDIO_CAPTURE_PREBUILD === '1',
  maxPackageUnpackedBytes = DEFAULT_MAX_NPM_PACKAGE_UNPACKED_BYTES,
  opentuiModulesDir,
  npmDistribution = true,
} = {}) {
  const distDir = path.join(rootDir, 'dist');

  verifyBundleArtifacts(rootDir, distDir);
  if (npmDistribution) prepareNpmOpenTuiAssets(distDir, opentuiModulesDir);
  copyDocumentationFiles(rootDir, distDir);
  copyLocales(rootDir, distDir);
  copyExtensionExamples(rootDir, distDir);
  verifyNativeAudioCapturePackage(rootDir, distDir, {
    required: requireNativeAudioCapture,
  });
  writeDistPackageJson(rootDir, distDir, npmDistribution);
  assertNoSensitivePackageScanLiterals(distDir);
  assertPreparedPackageSize(distDir, maxPackageUnpackedBytes);
  printPackageStructure(distDir);
}

// 【補足】CLI として直接実行されたときの入口。
// 通常（npm 配布）は OpenTUI のネイティブパッケージを一時ディレクトリにステージングしてから
// preparePackage() を呼び、finally で一時ディレクトリを必ず削除する。
if (isDirectRun()) {
  if (process.argv.includes('--host-runtime')) {
    preparePackage({ npmDistribution: false });
  } else {
    const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-npm-opentui-'));
    try {
      const opentuiModulesDir = stageOpenTuiPackages(
        defaultRootDir,
        staging,
        Object.keys(NPM_OPENTUI_NATIVE_ASSETS),
      );
      preparePackage({ opentuiModulesDir });
    } finally {
      fs.rmSync(staging, { recursive: true, force: true });
    }
  }
}

function isDirectRun() {
  return process.argv[1]
    ? fileURLToPath(import.meta.url) === path.resolve(process.argv[1])
    : false;
}

// 【補足】bundle ステップで生成されるはずの成果物（CLI 本体、ワーカー、サンドボックス用リレー、
// mem0 / generated-ui、Web Shell など）が dist/ に揃っているかを確認し、欠けていれば終了する。
// 欠けたまま公開すると、利用者の環境で特定機能だけが壊れたパッケージになるのを防ぐ。
function verifyBundleArtifacts(rootDir, distDir) {
  const requiredPaths = [
    path.join(distDir, 'cli.js'),
    path.join(distDir, 'execution-worker.js'),
    path.join(distDir, 'mem0', 'main.js'),
    path.join(distDir, 'mem0', 'write-confirmation.js'),
    path.join(distDir, 'generated-ui', 'main.js'),
    path.join(distDir, 'generated-ui', 'app.html'),
    path.join(distDir, 'generated-ui', 'skills', 'generated-ui', 'SKILL.md'),
    path.join(distDir, 'generated-ui', 'THIRD_PARTY_NOTICES.txt'),
    path.join(distDir, 'sandboxBwrapRelay.js'),
    path.join(distDir, 'sandboxLandlockRelay.js'),
    path.join(distDir, 'sandboxFileWorker.js'),
    path.join(distDir, 'vendor'),
    path.join(distDir, 'bundled', 'qc-helper', 'docs'),
    // The Web Shell ships with the published package ("Web Shell out of the
    // box"). Gate on it here so a build that skipped the web-shell workspace
    // (e.g. `npm ci --ignore-scripts` bypassing the root `prepare`) fails
    // loudly during packaging instead of silently publishing an API-only CLI
    // whose `GET /` 404s. copy_bundle_assets.js stays warn-and-skip for
    // --cli-only dev bundles; this is the release gate.
    //
    // 日本語
    // Web Shell は公開パッケージに同梱される（「Web Shell がすぐ使える」）。ここで存在を必須にすることで、
    // web-shell ワークスペースのビルドを飛ばしたビルド（例: `npm ci --ignore-scripts` でルートの
    // `prepare` を迂回した場合）は、`GET /` が 404 になる API だけの CLI を黙って公開するのではなく、
    // パッケージング時に明確に失敗する。copy_bundle_assets.js は --cli-only の開発用バンドルのために
    // 警告してスキップする動作のままで、こちらがリリース時の関門（ゲート）である。
    path.join(distDir, 'web-shell', 'index.html'),
    path.join(distDir, 'web-shell', 'assets'),
    path.join(distDir, 'web-shell', 'manifest.webmanifest'),
    path.join(distDir, 'web-shell', 'sw.js'),
    path.join(distDir, 'export-transcript-document.js'),
    path.join(distDir, 'export-transcript-document.css'),
  ];

  if (!fs.existsSync(distDir)) {
    console.error('Error: dist/ directory not found');
    console.error('Please run "npm run bundle" first');
    process.exit(1);
  }

  for (const requiredPath of requiredPaths) {
    if (!fs.existsSync(requiredPath)) {
      console.error(
        `Error: Required package artifact not found: ${requiredPath}`,
      );
      console.error('Please run "npm run bundle" first');
      process.exit(1);
    }
  }
}

// 【補足】README.md と LICENSE を dist/ にコピーする（npm のパッケージページに表示されるため）。
// 見つからない場合は警告のみで続行する。
function copyDocumentationFiles(rootDir, distDir) {
  console.log('Copying documentation files...');
  const filesToCopy = ['README.md', 'LICENSE'];
  for (const file of filesToCopy) {
    const sourcePath = path.join(rootDir, file);
    const destPath = path.join(distDir, file);
    if (fs.existsSync(sourcePath)) {
      fs.copyFileSync(sourcePath, destPath);
      console.log(`Copied ${file}`);
    } else {
      console.warn(`Warning: ${file} not found at ${sourcePath}`);
    }
  }
}

// 【補足】UI の翻訳ファイル（packages/cli/src/i18n/locales）を dist/locales にコピーする。
// 実行時に packages/cli/src/i18n/index.ts がここから読み込む。
function copyLocales(rootDir, distDir) {
  console.log('Copying locales folder...');
  const localesSourceDir = path.join(
    rootDir,
    'packages',
    'cli',
    'src',
    'i18n',
    'locales',
  );
  const localesDestDir = path.join(distDir, 'locales');

  if (fs.existsSync(localesSourceDir)) {
    copyRecursiveSync(localesSourceDir, localesDestDir);
    console.log('Copied locales folder');
  } else {
    console.warn(`Warning: locales folder not found at ${localesSourceDir}`);
  }
}

// 【補足】`qwen extensions new` コマンド（packages/cli/src/commands/extensions/new.ts）が
// テンプレートとして使う拡張機能サンプルを dist/examples にコピーする。
function copyExtensionExamples(rootDir, distDir) {
  console.log('Copying extension examples folder...');
  const extensionExamplesDir = path.join(
    rootDir,
    'packages',
    'cli',
    'src',
    'commands',
    'extensions',
    'examples',
  );
  const extensionExamplesDestDir = path.join(distDir, 'examples');

  if (fs.existsSync(extensionExamplesDir)) {
    copyRecursiveSync(extensionExamplesDir, extensionExamplesDestDir);
    console.log('Copied extension examples folder');
  } else {
    console.warn(
      `Warning: extension examples folder not found at ${extensionExamplesDir}`,
    );
  }
}

// 【補足】音声入力用のネイティブアドオン @qwen-code/audio-capture が公開可能な状態か検証する。
// 手順:
//   1. dist/node_modules/@qwen-code/audio-capture に古いコピーがあれば削除する
//   2. アドオンの dist/・prebuilds/・package.json が存在するか
//   3. dist/ にテスト以外の実行用 JS が、prebuilds/ に .node（ネイティブバイナリ）があるか
//   4. package.json が正しい JSON で、その dependencies がすべて解決できるか
// required が true なら不備を例外にして公開を止め、false なら警告して検証を打ち切る
// （ローカル開発ではプリビルドが無いことが普通なので）。
// アドオン本体は配布用 package.json の optionalDependencies として別パッケージで入る（writeDistPackageJson 参照）。
function verifyNativeAudioCapturePackage(rootDir, distDir, { required } = {}) {
  console.log('Verifying native audio capture package...');

  const addonSrc = path.join(rootDir, 'packages', 'audio-capture');
  const addonDest = path.join(
    distDir,
    'node_modules',
    '@qwen-code',
    'audio-capture',
  );
  const requiredPaths = [
    path.join(addonSrc, 'dist'),
    path.join(addonSrc, 'prebuilds'),
    path.join(addonSrc, 'package.json'),
  ];

  fs.rmSync(addonDest, { recursive: true, force: true });

  for (const requiredPath of requiredPaths) {
    if (!fs.existsSync(requiredPath)) {
      const message = `audio capture package artifact not found at ${requiredPath}`;
      if (required) {
        throw new Error(
          `Required ${message}. ` +
            'Cannot publish package without native voice capture.',
        );
      }
      console.warn(`Warning: ${message}`);
      return;
    }
  }
  for (const [artifactPath, description, predicate] of [
    [
      path.join(addonSrc, 'dist'),
      'runtime JS',
      (filePath) => /\.[cm]?js$/.test(filePath) && !TEST_FILE_RE.test(filePath),
    ],
    [
      path.join(addonSrc, 'prebuilds'),
      'native prebuild',
      (filePath) => filePath.endsWith('.node'),
    ],
  ]) {
    if (!hasFileMatching(artifactPath, predicate)) {
      const message = `audio capture package artifact has no ${description}: ${artifactPath}`;
      if (required) {
        throw new Error(
          `Required ${message}. ` +
            'Cannot publish package without native voice capture.',
        );
      }
      console.warn(`Warning: ${message}`);
      return;
    }
  }

  let addonPkg;
  try {
    addonPkg = JSON.parse(
      fs.readFileSync(path.join(addonSrc, 'package.json'), 'utf8'),
    );
  } catch {
    const message = `audio capture package.json is not valid JSON at ${path.join(
      addonSrc,
      'package.json',
    )}`;
    if (required) {
      throw new Error(
        `Required ${message}. ` +
          'Cannot publish package without native voice capture.',
      );
    }
    console.warn(`Warning: ${message}`);
    return;
  }
  // 【補足】createRequire でアドオンの位置を基準にした require を作り、そこから依存パッケージの
  // package.json を解決できるかで「依存がインストール済みか」を確認する（ESM から CommonJS の
  // モジュール解決を使うための定番の方法）。
  const addonRequire = createRequire(path.join(addonSrc, 'package.json'));
  for (const dependencyName of Object.keys(addonPkg.dependencies ?? {})) {
    try {
      addonRequire.resolve(`${dependencyName}/package.json`);
    } catch {
      const message = `audio capture dependency not resolvable: ${dependencyName}`;
      if (required) {
        throw new Error(
          `Required ${message}. ` +
            'Cannot publish package without native voice capture.',
        );
      }
      console.warn(`Warning: ${message}`);
      return;
    }
  }

  console.log('Verified native audio capture package');
}

// 【補足】dir 配下を再帰的に探し、predicate（判定関数）を満たすファイルが 1 つでもあれば true。
function hasFileMatching(dir, predicate) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const entryPath = path.join(dir, entry.name);
    const stat = fs.statSync(entryPath);
    if (stat.isDirectory()) {
      if (hasFileMatching(entryPath, predicate)) return true;
    } else if (stat.isFile() && predicate(entryPath)) {
      return true;
    }
  }
  return false;
}

// 【補足】公開用の dist/package.json を生成する。
// - bin の qwen は cli-entry.js（scripts/cli-entry.js をコピーし実行権限を付与したラッパー）を指す
// - 依存はすべてバンドル済みなので dependencies は空。ネイティブモジュール（sharp、node-pty、
//   clipboard、audio-capture など）だけを optionalDependencies に並べ、インストール先の OS/CPU に
//   合うものが入るようにする（optional なので入らなくてもインストール自体は失敗しない）
// - files は npm publish で tarball に含めるファイル/ディレクトリの許可リスト
function writeDistPackageJson(rootDir, distDir, npmDistribution) {
  console.log('Creating package.json for distribution...');

  const cliEntryPath = path.join(distDir, 'cli-entry.js');
  fs.copyFileSync(path.join(__dirname, 'cli-entry.js'), cliEntryPath);
  fs.chmodSync(cliEntryPath, 0o755);
  console.log('Created dist cli-entry.js wrapper');

  const rootPackageJson = JSON.parse(
    fs.readFileSync(path.join(rootDir, 'package.json'), 'utf-8'),
  );
  const coreManifest = JSON.parse(
    fs.readFileSync(
      path.join(rootDir, 'packages', 'core', 'package.json'),
      'utf-8',
    ),
  );
  // Resolve sharp the way core does at runtime — the nearest
  // node_modules/sharp above packages/core — so the published manifest pins
  // the version this release was built against, whichever package manager
  // installed the tree.
  //
  // 日本語
  // sharp を、core が実行時に行うのと同じ方法（packages/core から上方向にたどって最も近い
  // node_modules/sharp）で解決する。こうすることで、どのパッケージマネージャーが依存ツリーを
  // インストールした場合でも、公開マニフェストはこのリリースのビルドに使ったバージョンに固定される。
  // 【補足】ループは packages/core から親ディレクトリへ 1 段ずつ上がり、リポジトリのルート
  // またはファイルシステムのルートに達したら止まる。見つかったバージョンが core の宣言範囲
  // （semver の範囲指定）を満たさなければ例外にする。
  let sharpVersion;
  for (
    let dir = path.join(rootDir, 'packages', 'core');
    ;
    dir = path.dirname(dir)
  ) {
    const manifest = path.join(dir, 'node_modules', 'sharp', 'package.json');
    if (fs.existsSync(manifest)) {
      sharpVersion = JSON.parse(fs.readFileSync(manifest, 'utf-8')).version;
      break;
    }
    if (dir === rootDir || path.dirname(dir) === dir) break;
  }
  const declared = coreManifest.dependencies?.sharp;
  if (!sharpVersion || !declared || !semver.satisfies(sharpVersion, declared)) {
    throw new Error(
      `sharp is not installed at a version packages/core accepts ` +
        `(installed ${sharpVersion ?? 'none'}, ` +
        `packages/core declares ${declared ?? 'none'})`,
    );
  }
  // The six `@lydell/node-pty*` platform pins ship in the tarball's
  // optionalDependencies and decide which bundled ConPTY `conpty.dll` /
  // `OpenConsole.exe` real Windows users get. Derive them from
  // packages/core/package.json — the single source conpty-host.ts verifies its
  // release path against (and its pin tripwire asserts) — instead of a third
  // hardcoded table, so a bump of the native backend in one manifest cannot
  // silently ship an unverified pin here. Mirrors the sharp / audio-capture
  // derivations above.
  //
  // 日本語
  // 6 つの `@lydell/node-pty*` プラットフォーム別パッケージの固定バージョンは、tarball の
  // optionalDependencies に入り、実際の Windows ユーザーが受け取る同梱 ConPTY の `conpty.dll` /
  // `OpenConsole.exe` を決める。3 つ目のハードコード表を持つ代わりに、packages/core/package.json
  // （conpty-host.ts がリリース時のパスを検証する唯一の情報源であり、そのピン留めの仕掛け線
  // （tripwire）テストも検証している）から導出する。これにより、片方のマニフェストでネイティブ
  // バックエンドを更新したときに、検証されていない固定バージョンがここから黙って公開されることを防ぐ。
  // 上の sharp / audio-capture の導出と同じ考え方である。
  // 【注意: 実装との差異】「上の」とあるが、audio-capture のバージョン導出（rootPackageJson.version）は
  // このコードより下の optionalDependencies の中にある。
  const nodePtyPins = Object.fromEntries(
    Object.entries(coreManifest.optionalDependencies ?? {}).filter(([name]) =>
      name.startsWith('@lydell/node-pty'),
    ),
  );

  const distPackageJson = {
    name: rootPackageJson.name,
    version: rootPackageJson.version,
    description:
      rootPackageJson.description || 'Qwen Code - AI-powered coding assistant',
    repository: rootPackageJson.repository,
    type: 'module',
    main: 'cli.js',
    bin: {
      qwen: 'cli-entry.js',
    },
    files: [
      'cli-entry.js',
      'cli.js',
      'execution-worker.js',
      // Worker thread entry loaded by FzfWorkerHandle at runtime via
      // `resolveBundleDir(import.meta.url)` + `path.join(dir, 'fzfWorker.js')`.
      // Must ship in the tarball or the @-picker silently falls back to the
      // in-thread AsyncFzf path on big workspaces in npm-installed CLIs.
      //
      // 日本語
      // FzfWorkerHandle が実行時に `resolveBundleDir(import.meta.url)` + `path.join(dir, 'fzfWorker.js')`
      // で読み込むワーカースレッドのエントリ。tarball に含めないと、npm でインストールした CLI では
      // 大きなワークスペースで @ ピッカー（ファイル選択）が黙ってメインスレッド内の AsyncFzf 処理に
      // フォールバックしてしまう。
      'fzfWorker.js',
      'glob-search-worker.js',
      'codeModeHost.js',
      'mod-worker.js',
      'sandboxBwrapRelay.js',
      'sandboxLandlockRelay.js',
      'sandboxFileWorker.js',
      'mem0',
      'generated-ui',
      'chunks',
      'vendor',
      '*.sb',
      'README.md',
      'LICENSE',
      'locales',
      'examples',
      'bundled',
      'web-shell',
      'export-transcript-document.js',
      'export-transcript-document.css',
      ...(npmDistribution
        ? [
            'opentui-assets/@opentui/core',
            'opentui-assets/web-tree-sitter',
            ...Object.keys(NPM_OPENTUI_NATIVE_ASSETS).map(
              (name) => `opentui-assets/${name}`,
            ),
          ]
        : []),
    ],
    config: rootPackageJson.config,
    dependencies: {},
    optionalDependencies: {
      ...(npmDistribution ? NPM_BUN_OPTIONAL_DEPENDENCIES : {}),
      '@qwen-code/audio-capture': rootPackageJson.version,
      ...nodePtyPins,
      '@teddyzhu/clipboard': '0.0.5',
      '@teddyzhu/clipboard-darwin-arm64': '0.0.5',
      '@teddyzhu/clipboard-darwin-x64': '0.0.5',
      '@teddyzhu/clipboard-linux-x64-gnu': '0.0.5',
      '@teddyzhu/clipboard-linux-arm64-gnu': '0.0.5',
      '@teddyzhu/clipboard-win32-x64-msvc': '0.0.5',
      '@teddyzhu/clipboard-win32-arm64-msvc': '0.0.5',
      // sharp is a native module externalized in esbuild. Declaring sharp alone
      // is sufficient: its own optionalDependencies pull in the matching @img
      // platform binary for every OS/arch npm installs onto, so the platform
      // packages are not pinned here (pinning them drifts on a sharp bump).
      // The version is exact-pinned like all other native optional deps in this
      // manifest — a project-wide convention that keeps the published tarball
      // reproducible. Sharp's recurring CVE stream means users must wait for a
      // CLI release to pick up libvips fixes; nightly releases keep the
      // turnaround short.
      //
      // 日本語
      // sharp は esbuild でバンドル対象外（external）にしているネイティブモジュール。宣言するのは sharp
      // だけで十分である。sharp 自身の optionalDependencies が、npm がインストールする OS/アーキテクチャ
      // ごとに対応する @img プラットフォームバイナリを取り込むため、ここではプラットフォーム別パッケージを
      // 固定しない（固定すると sharp の更新時にずれが生じる）。
      // バージョンはこのマニフェストの他のネイティブ optional 依存と同様に完全一致で固定する。これは
      // 公開 tarball の再現性を保つためのプロジェクト全体の方針である。sharp には CVE が繰り返し出るため、
      // 利用者が libvips の修正を受け取るには CLI のリリースを待つ必要があるが、nightly リリースによって
      // その待ち時間を短く保っている。
      sharp: sharpVersion,
    },
    engines: rootPackageJson.engines,
  };

  fs.writeFileSync(
    path.join(distDir, 'package.json'),
    JSON.stringify(distPackageJson, null, 2) + '\n',
  );
}

// 【補足】dist/ 配下のテキストファイルを全走査し、PACKAGE_SCAN_FORBIDDEN_LITERALS のいずれかを
// （大文字小文字を無視して）含んでいたら、ファイルの相対パス付きで例外を投げて公開を止める。
function assertNoSensitivePackageScanLiterals(distDir) {
  for (const filePath of listTextPackageFiles(distDir)) {
    const contents = fs.readFileSync(filePath, 'utf8');
    const lowerContents = contents.toLowerCase();
    for (const literal of PACKAGE_SCAN_FORBIDDEN_LITERALS) {
      if (!lowerContents.includes(literal.toLowerCase())) continue;
      const relativePath = path.relative(distDir, filePath);
      throw new Error(
        `Prepared package contains forbidden string "${literal}" in ${relativePath}`,
      );
    }
  }
}

function listTextPackageFiles(dir) {
  const files = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const entryPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...listTextPackageFiles(entryPath));
    } else if (entry.isFile() && PACKAGE_TEXT_FILE_RE.test(entry.name)) {
      files.push(entryPath);
    }
  }
  return files;
}

// 【補足】実際に tarball に入るファイル（package.json の files に列挙されたもの）の合計サイズを
// 計算し、上限を超えたら例外にする。dist/ 全体ではなく公開対象だけを数える点に注意。
function assertPreparedPackageSize(distDir, maxUnpackedBytes) {
  const packageFiles = collectPreparedPackageFiles(distDir);
  let unpackedBytes = 0;
  for (const filePath of packageFiles) {
    unpackedBytes += fs.statSync(filePath).size;
  }
  if (unpackedBytes <= maxUnpackedBytes) return;
  throw new Error(
    `Prepared package unpacked size ${unpackedBytes} bytes exceeds ${maxUnpackedBytes} bytes`,
  );
}

// 【補足】files の各エントリを実ファイルの集合（Set で重複排除）に展開する。
// グロブは '*.sb'（macOS サンドボックスのプロファイル）だけを特別扱いし、それ以外は
// パスとして扱ってディレクトリなら再帰的に集める。存在しないエントリは無視する。
function collectPreparedPackageFiles(distDir) {
  const distPackageJson = JSON.parse(
    fs.readFileSync(path.join(distDir, 'package.json'), 'utf8'),
  );
  const packageFiles = new Set([path.join(distDir, 'package.json')]);

  for (const entry of distPackageJson.files ?? []) {
    if (entry === '*.sb') {
      for (const fileName of fs.readdirSync(distDir)) {
        if (fileName.endsWith('.sb')) {
          packageFiles.add(path.join(distDir, fileName));
        }
      }
      continue;
    }

    const entryPath = path.join(distDir, entry);
    if (!fs.existsSync(entryPath)) continue;
    collectFiles(entryPath, packageFiles);
  }

  return packageFiles;
}

function collectFiles(entryPath, output) {
  const stat = fs.statSync(entryPath);
  if (stat.isDirectory()) {
    for (const entry of fs.readdirSync(entryPath)) {
      collectFiles(path.join(entryPath, entry), output);
    }
  } else if (stat.isFile()) {
    output.add(entryPath);
  }
}

function printPackageStructure(distDir) {
  console.log('\n✅ Package prepared for publishing at dist/');
  console.log('\nPackage structure:');
  // Use Node.js to list directory contents (cross-platform)
  // （OS コマンドではなく Node.js の API でディレクトリ内容を列挙する。どのプラットフォームでも動くように。）
  const distFiles = fs.readdirSync(distDir);
  for (const file of distFiles) {
    const filePath = path.join(distDir, file);
    const stats = fs.statSync(filePath);
    const size = stats.isDirectory() ? '<DIR>' : formatBytes(stats.size);
    console.log(`  ${size.padEnd(12)} ${file}`);
  }
}

function copyRecursiveSync(src, dest) {
  const stats = fs.statSync(src);
  if (stats.isDirectory()) {
    if (!fs.existsSync(dest)) {
      fs.mkdirSync(dest, { recursive: true });
    }
    const entries = fs.readdirSync(src);
    for (const entry of entries) {
      const srcPath = path.join(src, entry);
      const destPath = path.join(dest, entry);
      copyRecursiveSync(srcPath, destPath);
    }
  } else {
    fs.copyFileSync(src, dest);
  }
}

function formatBytes(bytes) {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}
