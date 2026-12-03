#!/usr/bin/env node

// 【補足】このファイルの役割: Tauri デスクトップアプリに同梱する「ランタイム」（Node.js 本体 + バンドル済み CLI +
// Web Shell 資産）を packages/desktop/runtime/qwen-code/ に組み立てるビルドスクリプト。
// `npm run build:runtime`（package.json の build から呼ばれる）で実行され、生成物は
// src-tauri/tauri.conf.json の bundle.resources でアプリにそのまま埋め込まれる。
// 処理の流れ（トップレベルの await を含む ESM スクリプトとして上から順に実行される）:
//   1. --refresh-checksums 指定時は checksums.json だけを作り直して終了
//      （.github/workflows/desktop-release.yml が macOS のコード署名後に呼ぶ。署名でバイナリが変わるため）
//   2. 前回中断された作業ディレクトリを復旧（recoverInterruptedRuntime）し、一時ステージング領域を作成
//   3. リポジトリ本体の build / bundle / prepare:package を実行（QWEN_DESKTOP_SKIP_BUILD=1 で省略可）
//   4. dist/ を lib/ へコピーし、node-pty のネイティブアドオン、公式 Node.js バイナリ、起動スクリプトを配置
//   5. manifest.json と checksums.json（全ファイルの SHA-256）を書き出す
//   6. ステージング領域を runtime/qwen-code へ rename で差し替える（replaceRuntime）
// 生成物の検証は scripts/smoke-runtime.js と runtime-smoke-checks.js が行う。
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { fileURLToPath } from 'node:url';

const packageDir = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  '..',
);
const repoRoot = path.resolve(packageDir, '../..');
// 【補足】ランタイムの元になる Qwen Code のチェックアウト。既定はこのリポジトリのルートだが、
// QWEN_CODE_ROOT でリリースジョブが用意した別のチェックアウトを指定できる。
const sourceRoot = process.env.QWEN_CODE_ROOT
  ? path.resolve(process.env.QWEN_CODE_ROOT)
  : repoRoot;
const runtimeDir = path.join(packageDir, 'runtime');
const finalPackageRoot = path.join(runtimeDir, 'qwen-code');
// 【補足】`--refresh-checksums [root]` モード: ランタイムを作り直さず、既存ツリーの checksums.json だけを再計算する。
// writeChecksums は関数宣言なので巻き上げ（hoisting）により、定義より前のここから呼べる。
const refreshChecksums = process.argv.indexOf('--refresh-checksums');
if (refreshChecksums !== -1) {
  const root = process.argv[refreshChecksums + 1]
    ? path.resolve(process.argv[refreshChecksums + 1])
    : finalPackageRoot;
  writeChecksums(root);
  console.log(`Refreshed desktop runtime checksums at ${root}`);
  process.exit(0);
}
// 【補足】runtime/.prepare-XXXX という一時ディレクトリ（ステージング領域）の中で新しいランタイムを組み立てる。
// 最終位置と同じファイルシステム上に置くことで、最後の差し替えを rename（ほぼアトミック）で行える。
fs.mkdirSync(runtimeDir, { recursive: true });
recoverInterruptedRuntime();
const stagingRoot = fs.mkdtempSync(path.join(runtimeDir, '.prepare-'));
const packageRoot = path.join(stagingRoot, 'qwen-code');
const libDir = path.join(packageRoot, 'lib');
const nodeDir = path.join(packageRoot, 'node');
const qwenCodeVersion = JSON.parse(
  fs.readFileSync(path.join(sourceRoot, 'package.json'), 'utf8'),
).version;
const desktopVersion = JSON.parse(
  fs.readFileSync(path.join(packageDir, 'package.json'), 'utf8'),
).version;
const binDir = path.join(packageRoot, 'bin');

const target = desktopTarget();
const skipBuild = process.env.QWEN_DESKTOP_SKIP_BUILD === '1';

// Desktop target -> the @lydell/node-pty prebuild package carrying that
// platform's native addon. desktopTarget() already speaks the wrapper's own
// `${process.platform}-${process.arch}` dialect, so do not borrow
// scripts/create-standalone-package.js's TARGET_PREBUILD_DIR here: it keys
// Windows as 'win-x64' and would resolve '@lydell/node-pty-undefined' for this
// script's 'win32-x64'.
//
// 日本語
// デスクトップのターゲット → そのプラットフォーム用ネイティブアドオンを含む @lydell/node-pty の
// プリビルドパッケージ、の対応表。desktopTarget() は既にラッパー（@lydell/node-pty）自身と同じ
// `${process.platform}-${process.arch}` 形式で値を返すので、ここで scripts/create-standalone-package.js の
// TARGET_PREBUILD_DIR を流用してはいけない。あちらは Windows を 'win-x64' としているため、
// このスクリプトの 'win32-x64' では '@lydell/node-pty-undefined' に解決されてしまう。
const NODE_PTY_PREBUILD_PACKAGE = new Map([
  ['darwin-arm64', '@lydell/node-pty-darwin-arm64'],
  ['darwin-x64', '@lydell/node-pty-darwin-x64'],
  ['linux-arm64', '@lydell/node-pty-linux-arm64'],
  ['linux-x64', '@lydell/node-pty-linux-x64'],
  ['win32-x64', '@lydell/node-pty-win32-x64'],
]);

// 【補足】npm_execpath は `npm run` 経由で実行されたときに npm が設定する、npm 本体（npm-cli.js）のパス。
// `node <npm_execpath> ...` の形で npm を呼ぶことで、シェルや PATH 上の npm に依存せずに済む。
const npm = process.env.npm_execpath;
if (!npm) throw new Error('npm_execpath is unavailable. Run through npm.');

// 【補足】ソースルートで CLI のビルド（--cli-only）→ esbuild バンドル → 配布用パッケージ準備（--host-runtime）を順に実行する。
// execFileSync は同期実行で、子プロセスが非 0 で終了すると例外を投げてスクリプト全体が止まる。
if (!skipBuild) {
  execFileSync(process.execPath, [npm, 'run', 'build', '--', '--cli-only'], {
    cwd: sourceRoot,
    stdio: 'inherit',
  });
  execFileSync(process.execPath, [npm, 'run', 'bundle'], {
    cwd: sourceRoot,
    stdio: 'inherit',
  });
  execFileSync(
    process.execPath,
    [npm, 'run', 'prepare:package', '--', '--host-runtime'],
    {
      cwd: sourceRoot,
      stdio: 'inherit',
    },
  );
}

// 【補足】ランタイムに必須のビルド成果物が dist/ に揃っているかを事前確認する
// （CLI 本体・エントリーポイント・Web Shell・generated-ui の各資産）。欠けていれば即失敗。
const distDir = path.join(sourceRoot, 'dist');
for (const required of [
  'cli.js',
  'cli-entry.js',
  'web-shell/index.html',
  'web-shell/assets',
  'generated-ui/main.js',
  'generated-ui/app.html',
  'generated-ui/skills/generated-ui/SKILL.md',
  'generated-ui/THIRD_PARTY_NOTICES.txt',
]) {
  const candidate = path.join(distDir, required);
  if (!fs.existsSync(candidate)) {
    throw new Error(`Missing bundled runtime asset: ${candidate}`);
  }
}

// 【補足】ステージング領域でのランタイム組み立て本体。成功・失敗にかかわらず finally でステージング領域を削除する
// （成功時は replaceRuntime() で中身が最終位置へ移動済み）。
// 組み立て後の構成: qwen-code/{lib/（dist のコピー）, node/（Node.js 本体）, bin/（qwen 起動スクリプト）,
// LICENSE, NOTICE, manifest.json, checksums.json}
try {
  fs.mkdirSync(libDir, { recursive: true });
  fs.writeFileSync(path.join(packageRoot, '.gitkeep'), '');
  fs.mkdirSync(binDir, { recursive: true });
  copyDirectory(distDir, libDir);
  // --skip-build can reuse an npm-prepared dist with all POSIX architectures.
  // Desktop dependency scans must only encounter the selected target's library.
  //
  // 日本語
  // --skip-build（QWEN_DESKTOP_SKIP_BUILD=1）では、全 POSIX アーキテクチャ分を含む npm 用に準備済みの dist を
  // 再利用することがある。デスクトップの依存関係スキャンでは、選択したターゲット用のライブラリだけが見えるようにする。
  // 【補足】そのため @opentui/core-<他ターゲット> のディレクトリを削除する。
  const opentuiScope = path.join(libDir, 'opentui-assets', '@opentui');
  const nativePackage = `core-${target}`;
  if (fs.existsSync(opentuiScope)) {
    for (const entry of fs.readdirSync(opentuiScope)) {
      if (entry.startsWith('core-') && entry !== nativePackage) {
        fs.rmSync(path.join(opentuiScope, entry), {
          recursive: true,
          force: true,
        });
      }
    }
  }
  stageNodePty(target);
  await installNodeRuntime(nodeDir, target);
  writeLaunchers(target);
  copyRequiredFile(
    path.join(sourceRoot, 'LICENSE'),
    path.join(packageRoot, 'LICENSE'),
  );
  copyRequiredFile(
    path.join(packageDir, 'NOTICE'),
    path.join(packageRoot, 'NOTICE'),
  );
  // 【補足】Node.js の配布アーカイブに含まれる LICENSE が同梱されていることを確認する（再配布のライセンス要件）。
  // manifest.json はランタイムのバージョン・コミット・ターゲット・ビルド日時を記録し、
  // runtime-smoke-checks.js の verifyRuntimeIntegrity() が必須項目の存在を検証する。
  const nodeLicense = path.join(nodeDir, 'LICENSE');
  if (!fs.existsSync(nodeLicense)) {
    throw new Error(`Bundled Node.js license is missing: ${nodeLicense}`);
  }
  fs.writeFileSync(
    path.join(packageRoot, 'manifest.json'),
    `${JSON.stringify(
      {
        name: '@qwen-code/qwen-code',
        desktopVersion,
        qwenCodeVersion,
        qwenCodeCommit: process.env.QWEN_CODE_COMMIT || gitCommit(sourceRoot),
        target,
        node: `v${process.versions.node}`,
        builtAt: new Date().toISOString(),
      },
      null,
      2,
    )}\n`,
  );
  writeChecksums();
  replaceRuntime();
} finally {
  fs.rmSync(stagingRoot, { recursive: true, force: true });
}
console.log(
  `Prepared desktop runtime at ${path.relative(repoRoot, finalPackageRoot)}`,
);

// 【補足】公式 Node.js バイナリ（nodejs.org の配布アーカイブ）をダウンロードし、destination（qwen-code/node）へ展開する。
// 手順:
//   1. このスクリプトを実行している Node のバージョンが .nvmrc のメジャーバージョンと一致するか確認する
//      （同梱する Node は「今動いている Node と同じバージョン」にする方針）。
//   2. SHASUMS256.txt を毎回ダウンロードする（キャッシュ側の古いチェックサムファイルは削除し、信用しない）。
//   3. キャッシュ（QWEN_DESKTOP_NODE_CACHE_DIR、既定は OS の一時ディレクトリ）にアーカイブがあり、
//      チェックサムが一致すればそれを使う。なければダウンロードして検証し、キャッシュへ保存する。
//   4. tar で展開し、展開されたディレクトリを destination へコピーする。
// キャッシュ保存は「一時ファイルへコピー → rename」で行い、並行ビルドが壊れたファイルを読まないようにしている。
async function installNodeRuntime(destination, desktopTarget) {
  const nvmrc = fs.readFileSync(path.join(repoRoot, '.nvmrc'), 'utf8').trim();
  const nodeVersion = process.versions.node;
  if (!nodeVersion.startsWith(`${nvmrc}.`)) {
    throw new Error(
      `Node ${nodeVersion} does not match .nvmrc major version ${nvmrc}. ` +
        'Run the correct Node or update .nvmrc.',
    );
  }
  const archiveName = nodeArchiveName(nodeVersion, desktopTarget);
  const downloadRoot = `https://nodejs.org/dist/v${nodeVersion}`;
  const cacheRoot = process.env.QWEN_DESKTOP_NODE_CACHE_DIR
    ? path.resolve(process.env.QWEN_DESKTOP_NODE_CACHE_DIR)
    : path.join(os.tmpdir(), 'qwen-desktop-node-cache');
  const cacheDir = path.join(cacheRoot, `v${nodeVersion}`);
  const cachedArchivePath = path.join(cacheDir, archiveName);
  fs.rmSync(path.join(cacheDir, 'SHASUMS256.txt'), { force: true });
  const temporaryRoot = fs.mkdtempSync(
    path.join(os.tmpdir(), 'qwen-desktop-node-'),
  );
  try {
    const checksumsPath = path.join(temporaryRoot, 'SHASUMS256.txt');
    const archivePath = path.join(temporaryRoot, archiveName);
    await download(`${downloadRoot}/SHASUMS256.txt`, checksumsPath);
    const checksums = fs.readFileSync(checksumsPath, 'utf8');
    if (
      copyValidCachedArchive(
        cachedArchivePath,
        archivePath,
        archiveName,
        checksums,
      )
    ) {
      console.log(`Using cached Node.js runtime ${archiveName}`);
    } else {
      await download(`${downloadRoot}/${archiveName}`, archivePath);
      verifyChecksum(archivePath, archiveName, checksums);
      fs.mkdirSync(cacheDir, { recursive: true });
      const temporaryCachePath = `${cachedArchivePath}.${process.pid}.tmp`;
      try {
        fs.copyFileSync(archivePath, temporaryCachePath);
        fs.renameSync(temporaryCachePath, cachedArchivePath);
      } finally {
        fs.rmSync(temporaryCachePath, { force: true });
      }
    }
    extractNodeArchive(archivePath, temporaryRoot);
    const extractedRoot = path.join(
      temporaryRoot,
      archiveName.replace(/\.(tar\.gz|tar\.xz|zip)$/, ''),
    );
    if (!fs.existsSync(extractedRoot)) {
      throw new Error(`Extracted Node runtime is missing: ${extractedRoot}`);
    }
    copyDirectory(extractedRoot, destination);
  } finally {
    fs.rmSync(temporaryRoot, { recursive: true, force: true });
  }
}

// 【補足】キャッシュ済みアーカイブを作業ディレクトリへコピーし、チェックサムを検証する。
// 一致すれば true。不一致や読み取り失敗なら壊れたキャッシュとして削除し false を返す（呼び出し側で再ダウンロード）。
function copyValidCachedArchive(
  cachedArchivePath,
  archivePath,
  archiveName,
  checksums,
) {
  if (!fs.existsSync(cachedArchivePath)) return false;
  try {
    fs.copyFileSync(cachedArchivePath, archivePath);
    verifyChecksum(archivePath, archiveName, checksums);
    return true;
  } catch {
    fs.rmSync(cachedArchivePath, { force: true });
    fs.rmSync(archivePath, { force: true });
    return false;
  }
}

// The bundled CLI resolves its PTY backend with `await
// import('@lydell/node-pty')` (packages/core/src/utils/getPty.ts), so Node
// walks up from lib/cli-entry.js and lib/node_modules is the first candidate.
// Without it every Web Terminal spawn collapses to "PTY not available"
// (#11872).
//
// The two packages are installed for the TARGET rather than read from the
// host's node_modules: npm skips optionalDependencies whose os/cpu do not
// match the machine doing the install, and the release matrix cross-builds —
// the x86_64-apple-darwin leg runs on an arm64 macos-15 runner, where
// `@lydell/node-pty-darwin-x64` (os darwin, cpu x64) is never installed, so a
// host read shipped the Intel Desktop build without its addon.
// scripts/build-standalone-release.js::stageNativeModules installs the same
// pinned specs into a throwaway prefix for the standalone archives.
//
// 日本語
// バンドルされた CLI は PTY バックエンドを `await import('@lydell/node-pty')`
// （packages/core/src/utils/getPty.ts）で解決するので、Node は lib/cli-entry.js から上位へ辿り、
// 最初の候補が lib/node_modules になる。これが無いと、Web Terminal の起動はすべて
// 「PTY not available」になってしまう（#11872）。
//
// この 2 つのパッケージは、ホストの node_modules から読むのではなく「ターゲット向け」にインストールする。
// npm は、インストールを行うマシンの os/cpu に合わない optionalDependencies をスキップするが、
// リリースのマトリクスはクロスビルドを行う。x86_64-apple-darwin のジョブは arm64 の macos-15 ランナーで
// 動くため、`@lydell/node-pty-darwin-x64`（os darwin, cpu x64）は決してインストールされず、
// ホストから読む方式だと Intel 版 Desktop がアドオンなしで出荷されてしまった。
// scripts/build-standalone-release.js の stageNativeModules も、スタンドアロンアーカイブ向けに
// 同じ固定バージョン指定を使い捨てのプレフィックスへインストールしている。
// 【補足】手順: (1) ルート package.json の optionalDependencies から固定バージョンを取得、
// (2) 一時ディレクトリへ --force でターゲット用プリビルドをインストール、(3) .node アドオンの存在を確認、
// (4) lib/node_modules へコピー（シンボリックリンクは実体化）。
function stageNodePty(desktopTarget) {
  const prebuildPackage = NODE_PTY_PREBUILD_PACKAGE.get(desktopTarget);
  const packageNames = ['@lydell/node-pty', prebuildPackage];
  const packageSpecResult = nodePtyPackageSpecs(packageNames);
  if (packageSpecResult.missing) {
    // Degrade when the source root leaves either name in the pair unpinned —
    // the wrapper or this target's prebuild. desktopTarget() throws for any
    // target outside the five it allows and NODE_PTY_PREBUILD_PACKAGE maps
    // exactly those five, so prebuildPackage is always a real name: reaching
    // this arm means the source root's optionalDependencies dropped a pin, not
    // that the target is unknown. The warning names the first missing package.
    // Degrading still beats failing — a
    // checkout missing one pin would otherwise trade a missing Web Terminal for
    // no app at all. The release job still refuses to publish such a runtime —
    // smoke-runtime.js's PTY round-trip hard-fails.
    //
    // 日本語
    // ソースルートがペアのどちらか — ラッパーか、このターゲット用のプリビルド — のバージョンを固定していない場合は
    // 機能を縮退させて続行する。desktopTarget() は許可した 5 つ以外のターゲットでは例外を投げ、
    // NODE_PTY_PREBUILD_PACKAGE はちょうどその 5 つを網羅しているので、prebuildPackage は常に実在する名前になる。
    // つまりこの分岐に来るのは、ソースルートの optionalDependencies から固定指定が抜け落ちた場合であって、
    // ターゲットが未知だからではない。警告には最初に見つかった欠落パッケージ名を出す。
    // それでも失敗させるより縮退の方が良い — 固定指定が 1 つ欠けたチェックアウトで失敗させると、
    // Web Terminal が使えないだけで済むところがアプリ自体を作れなくなる。なお、リリースジョブは
    // そうしたランタイムの公開を拒否する — smoke-runtime.js の PTY 往復テストが確実に失敗するからだ。
    console.warn(
      `[desktop] ${packageSpecResult.missing} is not pinned in ` +
        `${path.join(sourceRoot, 'package.json')}; bundling ${desktopTarget} ` +
        'without PTY support (web terminal will report "PTY not available").',
    );
    return;
  }
  const { specs } = packageSpecResult;
  const installDir = fs.mkdtempSync(
    path.join(os.tmpdir(), 'qwen-desktop-node-pty-'),
  );
  try {
    // cwd is the empty prefix directory so npm resolves no package.json of its
    // own, and --force is what lets npm fetch a prebuild whose os/cpu do not
    // match this machine.
    //
    // 日本語
    // cwd を空のプレフィックスディレクトリにすることで、npm が独自の package.json を解決しないようにする。
    // また --force によって、このマシンの os/cpu と合わないプリビルドも npm に取得させられる。
    // 【補足】--ignore-scripts でインストールスクリプト（ネイティブビルド等）を実行させず、
    // --package-lock=false / --no-save で一時ディレクトリに余計なファイルを残さない。
    execFileSync(
      process.execPath,
      [
        npm,
        'install',
        '--prefix',
        installDir,
        '--package-lock=false',
        '--no-save',
        '--ignore-scripts',
        '--force',
        '--no-audit',
        '--no-fund',
        ...specs,
      ],
      { cwd: installDir, stdio: 'inherit' },
    );
    const modulesSrc = path.join(installDir, 'node_modules');
    const addonDir = path.join(
      modulesSrc,
      prebuildPackage,
      'prebuilds',
      desktopTarget,
    );
    if (!fs.readdirSync(addonDir).some((entry) => entry.endsWith('.node'))) {
      throw new Error(
        `${prebuildPackage} carries no addon under prebuilds/${desktopTarget}`,
      );
    }
    const modulesDest = path.join(libDir, 'node_modules');
    for (const packageName of packageNames) {
      fs.cpSync(
        path.join(modulesSrc, packageName),
        path.join(modulesDest, packageName),
        {
          recursive: true,
          dereference: true,
          verbatimSymlinks: false,
          // The win32-x64 prebuild ships .pdb debug symbols beside its addon
          // that nothing reads at runtime; the standalone packager drops them
          // too.
          // win32-x64 のプリビルドにはアドオンの横に .pdb デバッグシンボルが同梱されているが、
          // 実行時には誰も読まない。スタンドアロンのパッケージャーも同様に除外している。
          filter: (source) => !source.endsWith('.pdb'),
        },
      );
    }
  } finally {
    fs.rmSync(installDir, { recursive: true, force: true });
  }
}

// The exact versions declared by the checkout the release job installed
// (QWEN_CODE_ROOT). The source's frozen install already verifies these pins
// against its lockfile. Returns null when the source root's
// optionalDependencies is missing one of them; desktopTarget() has already
// rejected every target the map does not cover, so a null here is a dropped
// pin, never an unknown target.
//
// 日本語
// リリースジョブがインストールしたチェックアウト（QWEN_CODE_ROOT）が宣言している厳密なバージョン。
// ソース側の frozen install（ロックファイル固定のインストール）が、これらの固定指定をロックファイルと
// 照合済みである。ソースルートの optionalDependencies にどれかが欠けている場合は null を返す。
// desktopTarget() は対応表に無いターゲットをすべて拒否済みなので、ここでの null は固定指定の欠落であり、
// 未知のターゲットではない。
// 【注意: 実装との差異】実装は null ではなく `{ missing: パッケージ名 }` を返し、成功時は `{ specs: [...] }` を返す。
// 呼び出し元 stageNodePty() も `packageSpecResult.missing` で判定している。
// 【補足】バージョンは "1.2.3" のような厳密なセマンティックバージョン（プレリリース・ビルドメタデータ可）のみ許可し、
// "^1.2.3" などの範囲指定は例外にする（ターゲット違いのインストールでも同じ版を確実に取るため）。
function nodePtyPackageSpecs(packageNames) {
  const rootPackage = JSON.parse(
    fs.readFileSync(path.join(sourceRoot, 'package.json'), 'utf8'),
  );
  const pinned = rootPackage.optionalDependencies ?? {};
  const specs = [];
  for (const packageName of packageNames) {
    const version = pinned[packageName];
    if (!version) return { missing: packageName };
    if (
      !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(version)
    ) {
      throw new Error(
        `node-pty package version must be exact for ${packageName}`,
      );
    }
    specs.push(`${packageName}@${version}`);
  }
  return { specs };
}

// 【補足】ビルド対象のターゲットを `<platform>-<arch>` 形式（例: darwin-arm64）で返す。
// QWEN_DESKTOP_TARGET が指定されていればそれを使い、Rust のターゲットトリプル（例: aarch64-apple-darwin）も
// 別名として受け付ける。未指定なら実行中マシンの process.platform / process.arch。対応 5 種以外は例外。
function desktopTarget() {
  const target =
    process.env.QWEN_DESKTOP_TARGET || `${process.platform}-${process.arch}`;
  const aliases = {
    'aarch64-apple-darwin': 'darwin-arm64',
    'x86_64-apple-darwin': 'darwin-x64',
    'aarch64-unknown-linux-gnu': 'linux-arm64',
    'x86_64-unknown-linux-gnu': 'linux-x64',
    'x86_64-pc-windows-msvc': 'win32-x64',
  };
  const resolved = aliases[target] || target;
  if (
    ![
      'darwin-arm64',
      'darwin-x64',
      'linux-arm64',
      'linux-x64',
      'win32-x64',
    ].includes(resolved)
  ) {
    throw new Error(`Unsupported desktop target: ${target}`);
  }
  return resolved;
}

// 【補足】nodejs.org の配布アーカイブ名を組み立てる。例: node-v22.1.0-darwin-arm64.tar.gz。
// Windows は Node 公式の命名に合わせて win-x64 + zip、Linux は tar.xz、macOS は tar.gz。
function nodeArchiveName(version, desktopTarget) {
  const nodeTarget = desktopTarget === 'win32-x64' ? 'win-x64' : desktopTarget;
  const extension = desktopTarget.startsWith('darwin-')
    ? 'tar.gz'
    : desktopTarget.startsWith('linux-')
      ? 'tar.xz'
      : 'zip';
  return `node-v${version}-${nodeTarget}.${extension}`;
}

// 【補足】fetch で URL をダウンロードし、レスポンスのストリームをそのままファイルへ書き込む（メモリに全体を載せない）。
// AbortSignal.timeout(120_000) で 2 分を超えたら中断する。pipeline は stream/promises 版なので await で完了を待てる。
async function download(url, destination) {
  const response = await fetch(url, { signal: AbortSignal.timeout(120_000) });
  if (!response.ok || !response.body) {
    throw new Error(`Failed to download ${url}: HTTP ${response.status}`);
  }
  await pipeline(response.body, fs.createWriteStream(destination));
}

// 【補足】SHASUMS256.txt（各行 "<sha256>  <ファイル名>"）から該当アーカイブの期待値を探し、
// 実ファイルの SHA-256 と比較する。一覧に無い・不一致ならいずれも例外（改ざん・破損したアーカイブを使わない）。
// 【補足】`.find(([, fileName]) => ...)` は配列の分割代入で 1 要素目を読み飛ばし 2 要素目を fileName に受ける。
// `?.[0]` は見つからなかった（undefined）場合に安全に undefined を返すオプショナルチェーン。
function verifyChecksum(archivePath, archiveName, checksums) {
  const expected = checksums
    .split(/\r?\n/)
    .map((line) => line.trim().split(/\s+/))
    .find(([, fileName]) => fileName === archiveName)?.[0];
  if (!expected) {
    throw new Error(`Node checksums do not list ${archiveName}`);
  }
  const actual = crypto
    .createHash('sha256')
    .update(fs.readFileSync(archivePath))
    .digest('hex');
  if (actual !== expected) {
    throw new Error(`Node runtime checksum mismatch for ${archiveName}`);
  }
}

// 【補足】tar で展開する。tar.gz / tar.xz に加え、Windows の zip も tar で扱う
// 【推測】（Windows 10 以降に同梱の bsdtar は zip を展開できるため）。
function extractNodeArchive(archivePath, destination) {
  execFileSync('tar', ['-xf', archivePath, '-C', destination]);
}

// 【補足】bin/ に CLI の起動スクリプトを書き出す。どちらも「同梱 Node で lib/cli-entry.js を実行する」だけのラッパー。
//   - Windows: bin/qwen.cmd（%~dp0 で自身のディレクトリを得て、ROOT=bin の親とする）
//   - macOS/Linux: bin/qwen（sh スクリプト。実行権限 0o755 を付与し、exec で Node にプロセスを置き換える）
// 引数（%* / "$@"）はすべてそのまま CLI へ渡す。
function writeLaunchers(desktopTarget) {
  if (desktopTarget.startsWith('win32-')) {
    fs.writeFileSync(
      path.join(binDir, 'qwen.cmd'),
      '@echo off\r\nsetlocal\r\nset "ROOT=%~dp0.."\r\n"%ROOT%\\node\\node.exe" "%ROOT%\\lib\\cli-entry.js" %*\r\nexit /b %ERRORLEVEL%\r\n',
    );
    return;
  }
  const launcher =
    '#!/usr/bin/env sh\nset -e\nROOT="$(CDPATH= cd -- "$(dirname -- "$0")/.." && pwd)"\nexec "$ROOT/node/bin/node" "$ROOT/lib/cli-entry.js" "$@"\n';
  const launcherPath = path.join(binDir, 'qwen');
  fs.writeFileSync(launcherPath, launcher);
  fs.chmodSync(launcherPath, 0o755);
}

function copyRequiredFile(source, destination) {
  if (!fs.statSync(source, { throwIfNoEntry: false })?.isFile()) {
    throw new Error(`Required desktop runtime file is missing: ${source}`);
  }
  fs.copyFileSync(source, destination);
}

// 【補足】manifest.json の qwenCodeCommit 用。QWEN_CODE_COMMIT が未指定のときだけ git から HEAD を取得する。
function gitCommit(directory) {
  return execFileSync('git', ['rev-parse', 'HEAD'], {
    cwd: directory,
    encoding: 'utf8',
  }).trim();
}

// 【補足】ランタイム配下の全ファイルの SHA-256 を計算し、root/checksums.json（{ "相対パス": "ハッシュ" }）に書く。
// 相対パスは OS によらず "/" 区切りに正規化し、checksums.json 自身は対象外。
// 検証側は runtime-smoke-checks.js の verifyRuntimeIntegrity()（smoke-runtime.js / smoke-linux-installers.js から呼ばれる）。
function writeChecksums(root = packageRoot) {
  const checksums = {};
  for (const file of runtimeFiles(root)) {
    const relative = path.relative(root, file).split(path.sep).join('/');
    if (relative === 'checksums.json') continue;
    checksums[relative] = crypto
      .createHash('sha256')
      .update(fs.readFileSync(file))
      .digest('hex');
  }
  fs.writeFileSync(
    path.join(root, 'checksums.json'),
    `${JSON.stringify(checksums, null, 2)}\n`,
  );
}

// 【補足】ディレクトリ配下のファイルを再帰的に列挙し、ソートした絶対パスの配列を返す（出力を決定的にするためソート）。
function runtimeFiles(directory) {
  return fs
    .readdirSync(directory, { withFileTypes: true })
    .flatMap((entry) => {
      const absolute = path.join(directory, entry.name);
      return entry.isDirectory() ? runtimeFiles(absolute) : [absolute];
    })
    .sort();
}

// 【補足】ディレクトリを再帰コピーする。dereference: true でシンボリックリンクを実体としてコピーし
// （pnpm の node_modules などリンクを含むツリーでも、配布物にリンクが残らない）、macOS の .DS_Store は除外する。
function copyDirectory(source, destination) {
  fs.cpSync(source, destination, {
    recursive: true,
    dereference: true,
    filter: (entry) => path.basename(entry) !== '.DS_Store',
  });
}

// 【補足】前回の実行が途中で強制終了された場合の後始末。残っている runtime/.prepare-* を調べ、
// replaceRuntime() の途中（旧ランタイムを previous へ退避した直後）で止まっていたなら、
// 最終位置に何も無いので previous を runtime/qwen-code へ戻す。その後ステージング領域ごと削除する。
function recoverInterruptedRuntime() {
  for (const entry of fs.readdirSync(runtimeDir)) {
    if (!entry.startsWith('.prepare-')) continue;
    const staleRoot = path.join(runtimeDir, entry);
    const previousRoot = path.join(staleRoot, 'previous');
    if (!fs.existsSync(finalPackageRoot) && fs.existsSync(previousRoot)) {
      fs.renameSync(previousRoot, finalPackageRoot);
    }
    fs.rmSync(staleRoot, { recursive: true, force: true });
  }
}

// 【補足】完成したランタイムを最終位置へ差し替える。手順:
//   1. 既存の runtime/qwen-code があればステージング領域内の previous へ rename で退避
//   2. 新しいランタイム（ステージング領域内の qwen-code）を runtime/qwen-code へ rename
//   3. 2 が失敗したら previous を元の位置へ戻してから例外を投げ直す（ロールバック）
// 退避した previous は、呼び出し元の finally でステージング領域ごと削除される。
function replaceRuntime() {
  const previousRoot = path.join(stagingRoot, 'previous');
  if (fs.existsSync(finalPackageRoot)) {
    fs.renameSync(finalPackageRoot, previousRoot);
  }
  try {
    fs.renameSync(packageRoot, finalPackageRoot);
  } catch (error) {
    if (fs.existsSync(previousRoot)) {
      fs.renameSync(previousRoot, finalPackageRoot);
    }
    throw error;
  }
}
