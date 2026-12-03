/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * VS Code extension packaging orchestration.
 *
 * We bundle the CLI into the extension so users don't need a global install.
 * To match the published CLI layout, we need to:
 * - build root bundle (dist/cli.js + vendor/ + sandbox profiles)
 * - run root prepare:package (dist/package.json + locales + README/LICENSE)
 * - install production deps into root dist/ (dist/node_modules) so runtime deps
 *   like optional node-pty are present inside the VSIX payload.
 *
 * Then we generate notices and build the extension.
 *
 * 日本語
 * VS Code 拡張機能のパッケージング手順をまとめて実行する（オーケストレーション）。
 *
 * ユーザーがグローバルインストールしなくて済むよう、CLI を拡張機能に同梱する。
 * 公開版 CLI と同じ配置にするため、次のことが必要になる:
 * - ルートのバンドルをビルドする（dist/cli.js + vendor/ + サンドボックスプロファイル）
 * - ルートの prepare:package を実行する（dist/package.json + ロケール + README/LICENSE）
 * - ルート dist/ に本番用依存をインストールする（dist/node_modules）。これにより、
 *   オプション依存の node-pty のような実行時依存が VSIX の中身に含まれる。
 *
 * そのうえでライセンス表記（notices）を生成し、拡張機能をビルドする。
 */

// 【補足】このファイルの役割: package.json の "prepackage" スクリプト。`npm run package`
// （vsce package）の直前に npm が自動実行する（pre〜 という名前のスクリプトは npm の慣例で
// 本体の前に走る）。処理の流れは main() を参照。
// 環境変数:
//   VSCODE_TARGET   … プラットフォーム別 VSIX のターゲット（例: 'darwin-arm64'）。
//                     指定時は他プラットフォーム用の ripgrep / OpenTUI バイナリを削除して VSIX を小さくする。
//   UNIVERSAL_BUILD … 'true' なら全プラットフォーム対応 VSIX。バイナリは削除せず、node-pty も入れない。

import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const extensionRoot = path.resolve(__dirname, '..');
const repoRoot = path.resolve(extensionRoot, '..', '..');
const bundledCliDir = path.join(extensionRoot, 'dist', 'qwen-cli');

// 【補足】Windows では npm の実体が npm.cmd なので、spawn 時のコマンド名を切り替える。
function npmBin() {
  return process.platform === 'win32' ? 'npm.cmd' : 'npm';
}

// 【補足】コマンドを同期実行し（出力はそのまま端末へ流す）、失敗したら例外を投げてスクリプト全体を止める。
// Windows では .cmd を実行するため shell: true が必要。
function run(cmd, args, opts = {}) {
  const res = spawnSync(cmd, args, {
    stdio: 'inherit',
    shell: process.platform === 'win32',
    ...opts,
  });
  if (res.error) {
    throw res.error;
  }
  if (typeof res.status === 'number' && res.status !== 0) {
    throw new Error(
      `Command failed (${res.status}): ${cmd} ${args.map((a) => JSON.stringify(a)).join(' ')}`,
    );
  }
}

// 【補足】'linux-x64' のような vsce のターゲット文字列を { platform, arch } に分解する。形式が違えば null。
function parseVsceTarget(target) {
  if (!target) return null;
  const parts = target.split('-');
  if (parts.length !== 2) return null;
  const [platform, arch] = parts;
  return { platform, arch };
}

// 【補足】残すべき ripgrep ディレクトリ名（例: 'arm64-darwin'）を求める。
// VSCODE_TARGET が無ければ今動いているマシンの platform/arch を使う。未対応の組み合わせなら null。
// ripgrep は CLI の検索ツール（grep 相当）が使うネイティブバイナリで、プラットフォームごとに別物。
function getExpectedRipgrepDirName() {
  const target = parseVsceTarget(process.env.VSCODE_TARGET);
  const platform = target?.platform ?? process.platform;
  const arch = target?.arch ?? process.arch;

  const normalizedPlatform =
    platform === 'darwin' || platform === 'linux' || platform === 'win32'
      ? platform
      : null;
  const normalizedArch = arch === 'x64' || arch === 'arm64' ? arch : null;

  if (!normalizedPlatform || !normalizedArch) return null;
  return `${normalizedArch}-${normalizedPlatform}`;
}

// 【補足】同梱 CLI の vendor/ripgrep から、対象プラットフォーム以外のバイナリを削除する。
// ユニバーサルビルドやターゲット未指定時は何もしない（どの環境でも動けるよう全部残す）。
function pruneBundledRipgrep() {
  const isUniversalBuild = process.env.UNIVERSAL_BUILD === 'true';
  if (isUniversalBuild) {
    console.log('[prepackage] Universal build: keeping all ripgrep binaries');
    return;
  }

  if (!process.env.VSCODE_TARGET) {
    console.log(
      '[prepackage] VSCODE_TARGET not set: keeping all ripgrep binaries',
    );
    return;
  }

  const expectedDirName = getExpectedRipgrepDirName();
  if (!expectedDirName) {
    console.warn(
      '[prepackage] Could not resolve expected ripgrep target; keeping all binaries',
    );
    return;
  }

  const ripgrepDir = path.join(bundledCliDir, 'vendor', 'ripgrep');
  if (!fs.existsSync(ripgrepDir)) {
    console.log('[prepackage] No bundled ripgrep directory found; skipping');
    return;
  }

  const entries = fs.readdirSync(ripgrepDir, { withFileTypes: true });
  const removed = [];

  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const name = entry.name;
    if (!/^(x64|arm64)-(darwin|linux|win32)$/.test(name)) continue;
    if (name === expectedDirName) continue;

    const fullPath = path.join(ripgrepDir, name);
    fs.rmSync(fullPath, { recursive: true, force: true });
    removed.push(name);
  }

  if (removed.length === 0) {
    console.log(
      `[prepackage] Ripgrep already pruned for ${expectedDirName} (no changes)`,
    );
    return;
  }

  console.log(
    `[prepackage] Pruned ripgrep binaries; kept ${expectedDirName}, removed: ${removed.join(', ')}`,
  );
}

// 【補足】ripgrep と同じ考え方で、OpenTUI（端末 UI ライブラリ）のネイティブ部品
// opentui-assets/@opentui/core-<platform>-<arch> のうち、対象以外を削除する。
function pruneBundledOpenTui() {
  if (process.env.UNIVERSAL_BUILD === 'true' || !process.env.VSCODE_TARGET) {
    return;
  }
  const expected = getExpectedRipgrepDirName();
  if (!expected) return;
  const [arch, platform] = expected.split('-');
  const scope = path.join(bundledCliDir, 'opentui-assets', '@opentui');
  if (!fs.existsSync(scope)) return;
  for (const entry of fs.readdirSync(scope, { withFileTypes: true })) {
    if (
      entry.isDirectory() &&
      entry.name.startsWith('core-') &&
      entry.name !== `core-${platform}-${arch}`
    ) {
      fs.rmSync(path.join(scope, entry.name), {
        recursive: true,
        force: true,
      });
    }
  }
}

// 【補足】Windows 限定の回避策。dist/qwen-cli/node_modules に自パッケージ自身への参照
// （ジャンクション）ができていたら削除する。理由は関数内の英語コメントを参照。
function removeSelfReferenceFromNodeModules() {
  if (process.platform !== 'win32') return;

  const packageJsonPath = path.join(bundledCliDir, 'package.json');
  if (!fs.existsSync(packageJsonPath)) return;

  let packageName;
  try {
    const parsed = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));
    packageName = parsed?.name;
  } catch {
    return;
  }

  if (typeof packageName !== 'string' || packageName.length === 0) return;

  // Some npm installations on Windows can create a junction in node_modules
  // pointing back to the package itself. vsce/yazl can't zip that reliably.
  // Windows の一部の npm では、node_modules 内にパッケージ自身を指すジャンクション
  // （ディレクトリへのリンク）が作られることがある。vsce/yazl はそれを確実に zip 化できない。
  // 【補足】'@scope/name' 形式のパッケージ名なら node_modules/@scope/name を、そうでなければ
  // node_modules/name を削除対象とする。
  let selfPath;
  if (packageName.startsWith('@')) {
    const [scope, name] = packageName.split('/');
    if (!scope || !name) return;
    selfPath = path.join(bundledCliDir, 'node_modules', scope, name);
  } else {
    selfPath = path.join(bundledCliDir, 'node_modules', packageName);
  }

  if (!fs.existsSync(selfPath)) return;

  fs.rmSync(selfPath, { recursive: true, force: true });
  console.log(
    `[prepackage] Windows: removed self-reference from node_modules: ${packageName}`,
  );

  // Cleanup empty scope directory (cosmetic).
  // 空になったスコープディレクトリを片付ける（見た目上の整理のみ）。
  try {
    const parentDir = path.dirname(selfPath);
    if (
      fs.existsSync(parentDir) &&
      fs.statSync(parentDir).isDirectory() &&
      fs.readdirSync(parentDir).length === 0
    ) {
      fs.rmdirSync(parentDir);
    }
  } catch {
    // Best-effort cleanup only.
    // 失敗しても構わない、できる範囲での後始末。
  }
}

// 【補足】パッケージングの全体手順:
//   1. ルートで npm run bundle（CLI を dist/cli.js に esbuild でバンドル）
//   2. ルートで prepare:package --host-runtime（dist/package.json 等の配布用メタデータ生成）
//   3. packages/web-shell をビルド（Webview で使う WebShell 部品）
//   4. generate:notices（サードパーティライセンス表記 NOTICES.txt の生成）
//   5. build:prod（esbuild.js --production で拡張機能本体と Webview をビルド）
//   6. copy-bundled-cli.js（ルート dist/ を dist/qwen-cli/ にコピー）
//   7. dist/qwen-cli で本番依存を npm install（ワークスペース機能は無効化）
//   8. Windows の自己参照除去、不要な ripgrep / OpenTUI バイナリの削除
function main() {
  const npm = npmBin();

  // The CLI bundle is produced by esbuild directly from TypeScript source
  // (entryPoint: packages/cli/index.ts), so a full tsc build is not needed.
  // Calling `npm run build` here would trigger tsc --build a second time
  // (after the initial `prepare` in npm ci) and fail with TS5055 when the
  // version bump made source files diverge from the stale tsbuildinfo.
  //
  // 日本語
  // CLI のバンドルは esbuild が TypeScript ソースから直接作る
  // （entryPoint: packages/cli/index.ts）ので、tsc による完全ビルドは不要。
  // ここで `npm run build` を呼ぶと tsc --build が（npm ci 時の `prepare` に続いて）2 回目に走り、
  // バージョン更新でソースが古い tsbuildinfo と食い違っている場合に TS5055 エラーで失敗する。
  console.log('[prepackage] Bundling root CLI...');
  run(npm, ['--prefix', repoRoot, 'run', 'bundle'], { cwd: repoRoot });

  console.log('[prepackage] Preparing root dist/ package metadata...');
  run(
    npm,
    ['--prefix', repoRoot, 'run', 'prepare:package', '--', '--host-runtime'],
    { cwd: repoRoot },
  );

  console.log('[prepackage] Preparing web-shell dist/ package metadata...');
  run(
    npm,
    ['--prefix', path.join(repoRoot, 'packages', 'web-shell'), 'run', 'build'],
    { cwd: repoRoot },
  );

  console.log('[prepackage] Generating notices...');
  run(npm, ['run', 'generate:notices'], { cwd: extensionRoot });

  console.log('[prepackage] Building extension (production)...');
  run(npm, ['run', 'build:prod'], { cwd: extensionRoot });

  console.log('[prepackage] Copying bundled CLI dist/ into extension...');
  run(
    'node',
    [`${path.join(extensionRoot, 'scripts', 'copy-bundled-cli.js')}`],
    {
      cwd: extensionRoot,
    },
  );

  const isUniversalBuild = process.env.UNIVERSAL_BUILD === 'true';

  console.log(
    '[prepackage] Installing production deps into extension dist/qwen-cli...',
  );

  const installArgs = [
    '--prefix',
    bundledCliDir,
    'install',
    '--omit=dev',
    '--no-audit',
    '--no-fund',
  ];

  // For universal build, exclude optional dependencies (node-pty native binaries)
  // This ensures the universal VSIX works on all platforms using child_process fallback
  // ユニバーサルビルドではオプション依存（node-pty のネイティブバイナリ）を除外する。
  // これにより、ユニバーサル VSIX は child_process によるフォールバックで全プラットフォームで動作する。
  if (isUniversalBuild) {
    installArgs.push('--omit=optional');
    console.log(
      '[prepackage] Universal build: excluding optional dependencies (node-pty)',
    );
  }

  // 【補足】dist/qwen-cli はモノレポ内にあるため、そのままだと npm がルートのワークスペース設定を
  // 拾ってしまう。npm_config_* 環境変数でワークスペース関連の機能を無効化し、
  // 単独パッケージとして依存をインストールさせている。
  run(npm, installArgs, {
    cwd: bundledCliDir,
    env: {
      ...process.env,
      npm_config_workspaces: 'false',
      npm_config_include_workspace_root: 'false',
      npm_config_link_workspace_packages: 'false',
    },
  });

  removeSelfReferenceFromNodeModules();
  pruneBundledRipgrep();
  pruneBundledOpenTui();
}

main();
