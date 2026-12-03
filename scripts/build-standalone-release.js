#!/usr/bin/env node

/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `npm run package:standalone:release` から実行され、
// Node.js（または Bun）ランタイムを同梱した「スタンドアロン版」qwen-code のアーカイブを、
// 全対象プラットフォーム（macOS arm64/x64、Linux arm64/x64、Windows x64）分まとめて dist/standalone/ に作る。
// 処理の流れ:
// 1. 各ランタイムの公式チェックサム一覧（SHASUMS256.txt）をダウンロード
// 2. ネイティブモジュール（clipboard、node-pty）を全プラットフォーム分 npm install でステージング
//    （bun 版では OpenTUI のネイティブパッケージも）
// 3. 各ターゲットごとにランタイムのアーカイブをダウンロード → チェックサム検証 →
//    scripts/create-standalone-package.js を子プロセスで呼んでパッケージ化
// 4. 全アーカイブの SHA256SUMS を書き、期待どおりのファイルがそろっているか検証
// ダウンロードはリトライ付き（指数バックオフ）。テストは関数を export して個別に検証している。
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';
import { parse as parseYaml } from 'yaml';
import { stageOpenTuiPackages } from './opentui-package-assets.js';
import {
  TARGET_CLIPBOARD_PACKAGE,
  standaloneArchiveName,
  writeSha256Sums,
} from './create-standalone-package.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');

// 【補足】リリース対象のプラットフォーム一覧。qwenTarget = 生成するアーカイブの名前に使う識別子、
// nodeTarget / nodeArchiveExtension = nodejs.org の配布ファイル名の組み立てに使う値、
// bunAsset = Bun の GitHub Releases 上の配布ファイル名。

const RELEASE_TARGETS = [
  {
    qwenTarget: 'darwin-arm64',
    nodeTarget: 'darwin-arm64',
    nodeArchiveExtension: 'tar.gz',
    bunAsset: 'bun-darwin-aarch64',
  },
  {
    qwenTarget: 'darwin-x64',
    nodeTarget: 'darwin-x64',
    nodeArchiveExtension: 'tar.gz',
    bunAsset: 'bun-darwin-x64',
  },
  {
    qwenTarget: 'linux-arm64',
    nodeTarget: 'linux-arm64',
    nodeArchiveExtension: 'tar.xz',
    bunAsset: 'bun-linux-aarch64',
  },
  {
    qwenTarget: 'linux-x64',
    nodeTarget: 'linux-x64',
    nodeArchiveExtension: 'tar.xz',
    bunAsset: 'bun-linux-x64',
  },
  {
    qwenTarget: 'win-x64',
    nodeTarget: 'win-x64',
    nodeArchiveExtension: 'zip',
    bunAsset: 'bun-windows-x64',
  },
];
// Classic Node.js packaging stays the default. --runtime=bun opts into the
// temporary OpenTUI preview (the renderer needs bun:ffi; Node without FFI
// falls back to ink). --include-opentui-preview adds the bun flavor's
// archives (suffixed -opentui-preview) to the same release directory.
// 既定は従来どおりの Node.js 同梱パッケージ。--runtime=bun を指定すると一時的な OpenTUI プレビュー版になる
// （OpenTUI のレンダラーは bun:ffi を必要とし、FFI の無い Node では ink にフォールバックする）。
// --include-opentui-preview を付けると、bun 版のアーカイブ（末尾が -opentui-preview）を
// 同じリリースディレクトリに追加で作る。
const DEFAULT_RUNTIME = 'node';
const DEFAULT_BUN_VERSION = '1.4.4';
const BUN_RELEASE_BASE_URL = 'https://github.com/oven-sh/bun/releases/download';
// The runtime downloads are the publish job's least reliable leg: one
// transient download failure aborted the v0.23.4 publish while the
// unchanged re-run passed. The v0.26.2-preview.0 archive step aborted the
// same way: its job log shows three consecutive 504s from the GitHub
// Releases CDN while downloading the bun darwin-x64 runtime, and the
// unchanged re-run passed. Five attempts back off to ~75s to ride out
// longer transient bursts.
// ランタイムのダウンロードは publish ジョブで最も不安定な工程。v0.23.4 の publish は一時的な
// ダウンロード失敗 1 回で中断し、何も変えずに再実行したら通った。v0.26.2-preview.0 のアーカイブ工程も
// 同様に中断した: ジョブログには bun の darwin-x64 ランタイムのダウンロード中に GitHub Releases の CDN から
// 504 が 3 回連続で返った記録があり、やはり再実行で通った。5 回の試行で約 75 秒までバックオフし、
// より長い一時的な障害にも耐えられるようにしている。
// 【補足】待ち時間は 5 → 10 → 20 → 40 秒（合計 75 秒）。各ダウンロードは 120 秒でタイムアウト。
const MAX_DOWNLOAD_ATTEMPTS = 5;
const INITIAL_DOWNLOAD_BACKOFF_MS = 5_000;
const DOWNLOAD_TIMEOUT_MS = 120_000;

// Temporary OpenTUI preview: the bundled OpenTUI backend resolves its native
// render library at runtime via `import('@opentui/core-<platform>-<arch>')`,
// so each standalone archive must ship the matching platform package(s).
// Stage every platform variant (like the clipboard addons) because release
// packaging cross-builds all targets from a single host. Linux is glibc-only
// on purpose: RELEASE_TARGETS bundles glibc-linked Bun binaries that cannot
// start on musl hosts, so the -musl render packages would be dead weight
// claiming support the archive cannot deliver.
// 一時的な OpenTUI プレビュー: バンドルされた OpenTUI バックエンドは、ネイティブの描画ライブラリを
// 実行時に `import('@opentui/core-<platform>-<arch>')` で解決するので、各スタンドアロンアーカイブには
// 対応するプラットフォーム用パッケージを同梱しなければならない。リリースのパッケージングは 1 台のホストから
// 全ターゲットをクロスビルドするため、（clipboard のアドオンと同様に）全プラットフォーム分をステージングする。
// Linux は意図的に glibc 版のみ: RELEASE_TARGETS が同梱するのは glibc にリンクされた Bun バイナリで、
// musl のホストでは起動できない。-musl 版の描画パッケージを入れても無駄な容量になるうえ、
// アーカイブが実際には提供できないサポートをうたうことになる。
const OPENTUI_PLATFORM_PACKAGES = [
  '@opentui/core-darwin-arm64',
  '@opentui/core-darwin-x64',
  '@opentui/core-linux-arm64',
  '@opentui/core-linux-x64',
  '@opentui/core-win32-arm64',
  '@opentui/core-win32-x64',
];

// 【補足】エントリーポイント。flavors（'node' / 'bun'）× RELEASE_TARGETS の全組み合わせをパッケージ化する。
// ダウンロード用の一時ディレクトリ（CI では RUNNER_TEMP 配下）は finally で必ず削除する。
async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    printUsage();
    return;
  }

  const runtime = args.runtime || DEFAULT_RUNTIME;
  if (runtime !== 'node' && runtime !== 'bun') {
    fail('--runtime must be either "node" or "bun"');
  }
  // The bun flavor is additive: with --include-opentui-preview the release
  // directory carries both the classic Node.js archives and the bun/OpenTUI
  // preview archives; every downstream check derives its expected set from
  // this list.
  // bun 版は追加扱い: --include-opentui-preview を付けると、リリースディレクトリには従来の Node.js 版と
  // bun/OpenTUI プレビュー版の両方のアーカイブが入る。後続のすべての検査は、期待するファイル一覧を
  // このリストから導出する。
  const flavors =
    args.includeOpentuiPreview && runtime !== 'bun'
      ? ['node', 'bun']
      : [runtime];

  const nodeVersion = args.nodeVersion || process.versions.node;
  const bunVersion = args.bunVersion || DEFAULT_BUN_VERSION;
  const outDir = path.resolve(
    args.outDir || path.join(rootDir, 'dist', 'standalone'),
  );
  const runtimeParent = path.resolve(
    args.runtimeDir || process.env.RUNNER_TEMP || os.tmpdir(),
  );
  fs.mkdirSync(runtimeParent, { recursive: true });
  const runtimeDir = fs.mkdtempSync(
    path.join(runtimeParent, `qwen-${runtime}-runtime-`),
  );
  const nodeDistUrl = `https://nodejs.org/dist/v${nodeVersion}`;
  const bunDistUrl = `${BUN_RELEASE_BASE_URL}/bun-v${bunVersion}`;

  try {
    fs.mkdirSync(outDir, { recursive: true });
    // Each flavor verifies its runtime archive against its own publisher's
    // checksum list (Node.js SHASUMS256.txt vs Bun's), so fetch one per flavor.
    // 各 flavor は、それぞれの配布元のチェックサム一覧（Node.js の SHASUMS256.txt と Bun のもの）で
    // ランタイムのアーカイブを検証するので、flavor ごとに 1 つずつ取得する。
    const checksums = {};
    for (const flavor of flavors) {
      checksums[flavor] = await downloadRuntimeChecksums({
        runtime: flavor,
        distUrl: flavor === 'bun' ? bunDistUrl : nodeDistUrl,
        checksumsPath: path.join(runtimeDir, `${flavor}-SHASUMS256.txt`),
        expectedArchives: RELEASE_TARGETS.map((target) =>
          runtimeArchiveName({ ...target, runtime: flavor, nodeVersion }),
        ),
      });
    }
    const nativeModulesDir = stageNativeModules(runtimeDir);
    // Only the bun runtime consumes the staged OpenTUI packages; the classic
    // Node packaging must not install them (nor fail on a missing lockfile
    // entry) at all.
    // ステージングした OpenTUI パッケージを使うのは bun ランタイムだけ。従来の Node 版のパッケージングでは
    // それらをインストールしてはならない（ロックファイルにエントリーが無いことで失敗してもいけない）。
    const opentuiModulesDir = flavors.includes('bun')
      ? stageOpenTuiPackages(rootDir, runtimeDir, OPENTUI_PLATFORM_PACKAGES)
      : undefined;

    for (const flavor of flavors) {
      for (const target of RELEASE_TARGETS) {
        await packageTarget({
          ...target,
          runtime: flavor,
          bunDistUrl,
          nodeDistUrl,
          nodeVersion,
          outDir,
          releaseVersion: args.version,
          runtimeDir,
          checksums: checksums[flavor],
          nativeModulesDir,
          opentuiModulesDir,
        });
      }
    }

    await writeSha256Sums(outDir);
    assertStandaloneOutput(outDir, flavors);
  } finally {
    fs.rmSync(runtimeDir, { recursive: true, force: true });
  }
}

function isMainModule() {
  return process.argv[1] && path.resolve(process.argv[1]) === __filename;
}

// 【補足】ダウンロードするランタイムアーカイブのファイル名を返す。
// 例: node → `node-v22.12.0-linux-x64.tar.xz`、bun → `bun-linux-x64.zip`
function runtimeArchiveName({
  runtime,
  nodeVersion,
  nodeTarget,
  nodeArchiveExtension,
  bunAsset,
}) {
  return runtime === 'bun'
    ? `${bunAsset}.zip`
    : `node-v${nodeVersion}-${nodeTarget}.${nodeArchiveExtension}`;
}

function runtimeLabel(runtime) {
  return runtime === 'bun' ? 'Bun' : 'Node.js';
}

// 【補足】1 ターゲット分のパッケージ化。ランタイムをダウンロード・検証したうえで、
// create-standalone-package.js を別プロセス（同じ node 実行ファイル）で起動して実際のアーカイブを作らせる。
// --skip-checksums を渡すのは、SHA256SUMS は全ターゲット完了後に main() がまとめて書くため。
async function packageTarget({
  qwenTarget,
  nodeTarget,
  nodeArchiveExtension,
  bunAsset,
  runtime,
  bunDistUrl,
  nodeDistUrl,
  nodeVersion,
  outDir,
  releaseVersion,
  runtimeDir,
  checksums,
  nativeModulesDir,
  opentuiModulesDir,
}) {
  const archiveName = runtimeArchiveName({
    runtime,
    nodeVersion,
    nodeTarget,
    nodeArchiveExtension,
    bunAsset,
  });
  const archiveUrlBase = runtime === 'bun' ? bunDistUrl : nodeDistUrl;
  const archivePath = path.join(runtimeDir, archiveName);

  await downloadRuntimeArchive({
    archiveUrl: `${archiveUrlBase}/${archiveName}`,
    archivePath,
    archiveName,
    checksums,
    label: runtimeLabel(runtime),
  });

  const args = [
    'scripts/create-standalone-package.js',
    '--target',
    qwenTarget,
    '--node-archive',
    archivePath,
    '--native-modules-dir',
    nativeModulesDir,
    '--out-dir',
    outDir,
    '--skip-checksums',
  ];
  if (runtime === 'bun') {
    args.push('--runtime', 'bun');
    args.push('--opentui-modules-dir', opentuiModulesDir);
  }
  if (releaseVersion) {
    args.push('--version', releaseVersion);
  }

  execFileSync(process.execPath, args, {
    cwd: rootDir,
    stdio: 'inherit',
  });
}

// The release installs from pnpm-lock.yaml, so that is where every target's
// native package version comes from. Only the build host's own platform
// package is installed, so the installed tree cannot answer for the others.
// リリースは pnpm-lock.yaml からインストールするので、各ターゲットのネイティブパッケージのバージョンは
// そこから取る。インストールされるのはビルドホスト自身のプラットフォーム用パッケージだけなので、
// インストール済みのツリーでは他プラットフォームのバージョンが分からない。
// 【補足】`??=` は「左辺が null/undefined のときだけ代入」。ロックファイルのパース結果を 1 回だけ計算して
// キャッシュする（遅延初期化）。キーは `パッケージ名@バージョン` の形式。
let pnpmLockedKeys;
function readPnpmLockedKeys() {
  pnpmLockedKeys ??= Object.keys(
    parseYaml(fs.readFileSync(path.join(rootDir, 'pnpm-lock.yaml'), 'utf8'))
      ?.packages ?? {},
  );
  return pnpmLockedKeys;
}

function readPnpmLockedVersion(packageName) {
  const versions = readPnpmLockedKeys()
    .filter((key) => key.startsWith(`${packageName}@`))
    .map((key) => key.slice(packageName.length + 1));
  // Two locked versions would leave the staged one ambiguous; fail instead.
  // ロックされたバージョンが 2 つあると、どれをステージングすべきか曖昧になるので失敗扱い（undefined）にする。
  return versions.length === 1 ? versions[0] : undefined;
}

// 【補足】クリップボード用ネイティブパッケージ（本体 + 各プラットフォーム版）の `名前@バージョン` 一覧を返す。
// ロックファイルのバージョンと packages/cli/package.json の optionalDependencies の宣言
// （完全一致か `^` 付き）が一致しない場合は失敗させ、意図しないバージョンの同梱を防ぐ。
function readClipboardPackageSpecs() {
  const cliPackage = JSON.parse(
    fs.readFileSync(
      path.join(rootDir, 'packages', 'cli', 'package.json'),
      'utf8',
    ),
  );
  const packageNames = [
    '@teddyzhu/clipboard',
    ...new Set(TARGET_CLIPBOARD_PACKAGE.values()),
  ];

  return packageNames.map((packageName) => {
    const version = readPnpmLockedVersion(packageName);
    const declaredVersion = cliPackage.optionalDependencies?.[packageName];
    if (!version || ![version, `^${version}`].includes(declaredVersion)) {
      fail(`Clipboard package version is not locked for ${packageName}`);
    }
    return `${packageName}@${version}`;
  });
}

// node-pty pins live in the root package.json optionalDependencies (mirrored
// in packages/core). The wrapper plus every pinned platform package must be
// staged because release packaging cross-builds all targets from a single
// host — the host's own node_modules only ever carries one platform's
// prebuild, and getPty() resolves the platform package from node_modules at
// runtime (#11872). Deriving the list from the root manifest keeps it in sync
// when a platform pin is added (e.g. linux-arm64). The staged version is the
// root pin itself, not "the only locked one": packages/harness/core locks its
// own node-pty wrapper, so the lock can carry more than one version.
// node-pty の固定バージョンはルートの package.json の optionalDependencies にある（packages/core にも同じ内容）。
// リリースのパッケージングは 1 台のホストから全ターゲットをクロスビルドするため、ラッパー本体と、
// 固定された全プラットフォーム用パッケージをステージングしなければならない。ホスト自身の node_modules には
// 1 プラットフォーム分のビルド済みバイナリしか無く、getPty() は実行時に node_modules から
// プラットフォーム用パッケージを解決するため（#11872）。一覧をルートのマニフェストから導出することで、
// プラットフォームの固定が追加されたとき（例: linux-arm64）も自動で追従する。
// ステージングするバージョンは「ロックにある唯一のもの」ではなくルートの固定値そのもの:
// packages/harness/core が自前の node-pty ラッパーをロックしているので、ロックには複数バージョンがありうる。
function readNodePtyPackageSpecs() {
  const rootPackage = JSON.parse(
    fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'),
  );
  const pins = Object.entries(rootPackage.optionalDependencies ?? {}).filter(
    ([packageName]) => packageName.startsWith('@lydell/node-pty'),
  );

  return pins.map(([packageName, version]) => {
    const spec = `${packageName}@${version}`;
    if (!readPnpmLockedKeys().includes(spec)) {
      fail(`node-pty package version is not locked for ${packageName}`);
    }
    return spec;
  });
}

// 【補足】clipboard と node-pty の全プラットフォーム用パッケージを、一時ディレクトリに npm install でまとめて入れる。
// - npm_execpath は `npm run` 経由で実行したときに npm が設定する環境変数（npm 本体のパス）
// - --force: 現在のホストと OS/CPU が合わないパッケージもインストールさせる
// - --ignore-scripts: install スクリプトを実行しない（ビルド済みバイナリを使うだけなので不要、かつ安全のため）
// 戻り値の node_modules を create-standalone-package.js に --native-modules-dir として渡す。
function stageNativeModules(runtimeDir) {
  const installDir = path.join(runtimeDir, 'clipboard-modules');
  fs.mkdirSync(installDir, { recursive: true });
  console.log('Staging standalone native packages (clipboard, node-pty)');
  const npmExecPath = process.env.npm_execpath;
  if (!npmExecPath) {
    fail('npm_execpath is unavailable; run package:standalone:release via npm');
  }
  execFileSync(
    process.execPath,
    [
      npmExecPath,
      'install',
      '--prefix',
      installDir,
      '--package-lock=false',
      '--no-save',
      '--ignore-scripts',
      '--force',
      '--no-audit',
      '--no-fund',
      ...readClipboardPackageSpecs(),
      ...readNodePtyPackageSpecs(),
    ],
    {
      cwd: rootDir,
      stdio: 'inherit',
    },
  );
  return path.join(installDir, 'node_modules');
}

// 【補足】URL からファイルをストリーミングでダウンロードする。pipeline() は Web Stream を Node の Stream に変換して
// ファイルへ書き込み、途中のエラーも Promise の reject として伝える。fetchImpl はテストでの差し替え口。
async function downloadFile(url, destination, { fetchImpl = fetch } = {}) {
  console.log(`Downloading ${url}`);
  const response = await fetchImpl(url, {
    signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
  });
  if (!response.ok) {
    fail(
      `Failed to download ${url}: ${response.status} ${response.statusText}`,
    );
  }
  if (!response.body) {
    fail(`Failed to download ${url}: response body was empty`);
  }
  await pipeline(
    Readable.fromWeb(response.body),
    fs.createWriteStream(destination),
  );
}

// verify runs after each attempt: an integrity failure means the bytes on
// disk are bad, so the retry re-downloads instead of reusing them.
// verify は各試行の後に実行する。整合性チェックの失敗はディスク上のバイト列が壊れていることを意味するので、
// リトライではそれを再利用せず、ダウンロードからやり直す。
// 【補足】指数バックオフ（exponential backoff）でのリトライ: 試行 n 回目の失敗後に 5 秒 × 2^(n-1) 待つ。
// 最後の試行でも失敗したら例外をそのまま投げる。sleepImpl はテストで待ち時間をなくすための差し替え口。
async function downloadWithRetry(
  url,
  destination,
  {
    verify,
    fetchImpl = fetch,
    sleepImpl = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  } = {},
) {
  for (let attempt = 1; attempt <= MAX_DOWNLOAD_ATTEMPTS; attempt += 1) {
    try {
      await downloadFile(url, destination, { fetchImpl });
      await verify?.();
      return;
    } catch (error) {
      if (attempt >= MAX_DOWNLOAD_ATTEMPTS) {
        throw error;
      }
      const delayMs = INITIAL_DOWNLOAD_BACKOFF_MS * 2 ** (attempt - 1);
      const message = error instanceof Error ? error.message : String(error);
      // A real undici network failure reads only "fetch failed"; the
      // discriminating detail (ECONNRESET, ENOTFOUND, ...) is on the cause.
      // undici（Node の fetch 実装）の実際のネットワーク失敗は "fetch failed" としか書かれず、
      // 原因を区別できる詳細（ECONNRESET、ENOTFOUND など）は error.cause 側にある。
      const cause =
        error instanceof Error && error.cause instanceof Error
          ? error.cause.message
          : undefined;
      console.warn(
        `Download attempt ${attempt}/${MAX_DOWNLOAD_ATTEMPTS} failed for ${url}: ${message}${
          cause ? ` (cause: ${cause})` : ''
        }, retrying in ${delayMs / 1000}s...`,
      );
      await sleepImpl(delayMs);
    }
  }
}

// The archive leg's download-and-verify wiring, lifted out of packageTarget so
// tests pin it behaviourally (a rejected download must be re-fetched) instead
// of matching its source spelling.
// アーカイブ工程の「ダウンロードして検証する」配線。packageTarget から切り出したのは、テストがソースの書き方に
// 一致させるのではなく振る舞い（検証に失敗したダウンロードは再取得されること）で固定できるようにするため。
async function downloadRuntimeArchive({
  archiveUrl,
  archivePath,
  archiveName,
  checksums,
  label,
  fetchImpl,
  sleepImpl,
}) {
  await downloadWithRetry(archiveUrl, archivePath, {
    verify: () => verifyNodeArchive(archivePath, archiveName, checksums, label),
    fetchImpl,
    sleepImpl,
  });
}

// The checksum list is the one download the archive legs cannot re-fetch, so
// verify it inside the retry: a corrupt or truncated list is downloaded again
// instead of poisoning every archive check that shares the parsed map.
// チェックサム一覧は、アーカイブ側の工程からは再取得できない唯一のダウンロードなので、リトライの中で検証する。
// 壊れた・途中で切れた一覧はダウンロードし直し、パース結果の Map を共有する全アーカイブの検査を
// 汚染しないようにする。
// 【補足】ここでの検証は「期待する全アーカイブ名が一覧に載っているか」。
async function downloadRuntimeChecksums({
  runtime,
  distUrl,
  checksumsPath,
  expectedArchives,
  fetchImpl,
  sleepImpl,
}) {
  let checksums;
  await downloadWithRetry(`${distUrl}/SHASUMS256.txt`, checksumsPath, {
    verify: () => {
      checksums = parseChecksums(fs.readFileSync(checksumsPath, 'utf8'));
      const missing = expectedArchives.filter(
        (archiveName) => !checksums.has(archiveName),
      );
      if (missing.length > 0) {
        fail(
          `${runtimeLabel(runtime)} SHASUMS256.txt does not list ${missing.join(', ')}`,
        );
      }
    },
    fetchImpl,
    sleepImpl,
  });
  return checksums;
}

// 【補足】`<ハッシュ> <ファイル名>` 形式のテキストを「ファイル名 → ハッシュ」の Map にする。
// ファイル名先頭の `*` はバイナリモードを示す sha256sum の記法なので取り除く。
function parseChecksums(content) {
  const checksums = new Map();
  for (const line of content.split(/\r?\n/)) {
    const [hash, fileName] = line.trim().split(/\s+/, 2);
    if (hash && fileName) {
      checksums.set(fileName.replace(/^\*/, ''), hash);
    }
  }
  return checksums;
}

// 【補足】ダウンロードしたランタイムのアーカイブを SHA-256 で検証する。関数名は Node だが Bun でも使う（label で表示を切り替え）。
// 不一致なら fail() で例外を投げ、downloadWithRetry が再ダウンロードする。
async function verifyNodeArchive(archivePath, archiveName, checksums, label) {
  const displayLabel = label || 'Node.js';
  const expected = checksums.get(archiveName);
  if (!expected) {
    fail(`${displayLabel} SHASUMS256.txt does not list ${archiveName}`);
  }

  const actual = await sha256File(archivePath);
  if (actual !== expected) {
    fail(`Checksum verification failed for ${archiveName}`);
  }

  console.log(`Verified ${displayLabel} runtime checksum for ${archiveName}`);
}

async function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  await pipeline(fs.createReadStream(filePath), hash);
  return hash.digest('hex');
}

// 【補足】最終成果物の検査。SHA256SUMS に載っているアーカイブ名の集合が、
// 「全ターゲット × 全ランタイム」から期待される集合と過不足なく一致するかを確認する。
function assertStandaloneOutput(outDir, runtimes = ['node']) {
  const checksumPath = path.join(outDir, 'SHA256SUMS');
  if (!fs.existsSync(checksumPath)) {
    fail(`Standalone SHA256SUMS was not created at ${checksumPath}`);
  }

  const expectedArchiveNames = RELEASE_TARGETS.flatMap(({ qwenTarget }) =>
    runtimes.map((runtime) => standaloneArchiveName(qwenTarget, runtime)),
  ).sort();
  const archiveNames = fs
    .readFileSync(checksumPath, 'utf8')
    .split(/\r?\n/)
    .filter((line) => /^[0-9a-f]{64}\s+/.test(line))
    .map((line) => line.trim().split(/\s+/, 2)[1]?.replace(/^\*/, ''))
    .filter(Boolean)
    .sort();
  const missing = expectedArchiveNames.filter(
    (archiveName) => !archiveNames.includes(archiveName),
  );
  const extra = archiveNames.filter(
    (archiveName) => !expectedArchiveNames.includes(archiveName),
  );

  if (
    archiveNames.length !== expectedArchiveNames.length ||
    missing.length > 0 ||
    extra.length > 0
  ) {
    fail(
      [
        `Expected standalone checksums for ${expectedArchiveNames.join(', ')}`,
        `found ${archiveNames.join(', ') || 'none'}.`,
        missing.length > 0 ? `Missing: ${missing.join(', ')}.` : '',
        extra.length > 0 ? `Extra: ${extra.join(', ')}.` : '',
      ]
        .filter(Boolean)
        .join(' '),
    );
  }

  console.log(`Verified ${archiveNames.length} standalone release checksums.`);
}

// 【補足】コマンドライン引数の手書きパーサー。値を取るオプションは次の要素を読んで index を 1 つ進める。
function parseArgs(argv) {
  const args = {
    help: false,
    includeOpentuiPreview: false,
    nodeVersion: undefined,
    bunVersion: undefined,
    runtime: undefined,
    outDir: undefined,
    runtimeDir: undefined,
    version: undefined,
  };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    switch (arg) {
      case '--help':
      case '-h':
        args.help = true;
        break;
      case '--include-opentui-preview':
        args.includeOpentuiPreview = true;
        break;
      case '--node-version':
        args.nodeVersion = readOptionValue(argv, index, arg);
        index += 1;
        break;
      case '--bun-version':
        args.bunVersion = readOptionValue(argv, index, arg);
        index += 1;
        break;
      case '--runtime':
        args.runtime = readOptionValue(argv, index, arg);
        index += 1;
        break;
      case '--out-dir':
        args.outDir = readOptionValue(argv, index, arg);
        index += 1;
        break;
      case '--runtime-dir':
        args.runtimeDir = readOptionValue(argv, index, arg);
        index += 1;
        break;
      case '--version':
        args.version = readOptionValue(argv, index, arg);
        index += 1;
        break;
      default:
        fail(`Unknown option: ${arg}`);
    }
  }

  return args;
}

function readOptionValue(argv, index, optionName) {
  const value = argv[index + 1];
  if (!value || value.startsWith('-')) {
    fail(`${optionName} requires a value`);
  }
  return value;
}

function printUsage() {
  console.log(`
Usage:
  npm run package:standalone:release -- [OPTIONS]

Options:
  --version VERSION      Release version written to standalone manifests.
  --out-dir PATH         Output directory. Defaults to dist/standalone.
  --runtime-dir PATH     Temporary Node.js runtime download directory.
  --node-version VERSION Node.js version to download. Defaults to current Node.
  --runtime RUNTIME      Runtime to bundle: "node" (classic packaging) or
                         "bun" (temporary OpenTUI preview).
  --include-opentui-preview
                         Also build the bun/OpenTUI preview archives
                         (qwen-code-*-opentui-preview.*) into the same output
                         directory, alongside the classic archives.
  --bun-version VERSION  Bun version to download. Defaults to ${DEFAULT_BUN_VERSION}.
`);
}

// 【補足】エラーは例外として投げ、最下部の isMainModule() ブロックで捕まえて終了コード 1 にする。
// process.exit() しないので、テストからは例外として検証でき、main() の finally（一時ディレクトリ削除）も確実に動く。
function fail(message) {
  throw new Error(`ERROR: ${message}`);
}

export {
  assertStandaloneOutput,
  downloadRuntimeArchive,
  downloadRuntimeChecksums,
  downloadWithRetry,
  parseChecksums,
  readClipboardPackageSpecs,
  readNodePtyPackageSpecs,
  RELEASE_TARGETS,
  runtimeArchiveName,
};

if (isMainModule()) {
  try {
    await main();
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  }
}
