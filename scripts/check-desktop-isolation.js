/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `npm run check:desktop-isolation`（および mobile-shell の CI）で実行され、
// デスクトップ／モバイル向けのネイティブパッケージ（Electron 製デスクトップアプリ、Android シェルなど）が
// ルートのワークスペースから隔離されているかを検査する。検査項目:
// 1. ネイティブパッケージがルートの npm ワークスペース集合に含まれていない
// 2. ルートの pnpm-lock.yaml にネイティブパッケージの importer が無い
// 3. Electron や Sentry などデスクトップ専用の依存がルートの node_modules に入っていない
// 4. Android の Gradle wrapper（gradle-wrapper.jar）の SHA-256 が記録値と一致する（改ざん防止）
// 【推測】重い Electron 依存などが CLI 本体のインストールやビルドに混入するのを防ぐ目的。
import { execSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parse as parseYaml } from 'yaml';

const __dirname = dirname(fileURLToPath(import.meta.url));
const root = join(__dirname, '..');
const nativePrefixes = [
  'packages/desktop',
  // The pre-rename location: nothing should be created under it again, and it
  // must never enter a workspace set either.
  // 名前変更前の旧配置: ここに再び何かが作られてはならず、ワークスペース集合にも決して入ってはならない。
  'packages/desktop-shell',
  'packages/live-host',
  'packages/mobile-shell',
];
const forbiddenRootPackages = [
  'electron',
  'electron-builder',
  '@sentry/cli',
  '@sentry/electron',
  '@sentry/vite-plugin',
];

let hasError = false;

console.log('Checking native workspace isolation...');

function isNativeLocation(location) {
  return nativePrefixes.some(
    (prefix) => location === prefix || location.startsWith(`${prefix}/`),
  );
}

function reportError(message, values = []) {
  hasError = true;
  console.error(`\nError: ${message}`);
  for (const value of values) {
    console.error(`- ${value}`);
  }
}

function rootPackageJsonPath(packageName) {
  return join(root, 'node_modules', ...packageName.split('/'), 'package.json');
}

// 【補足】`npm query .workspace --json` で現在のワークスペース一覧（各 location はルートからの相対パス）を得る。
let workspaces;
try {
  workspaces = JSON.parse(
    execSync('npm query .workspace --json', {
      cwd: root,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }),
  );
} catch (error) {
  console.error('Failed to query npm workspaces:', error.message);
  process.exit(1);
}

const nativeWorkspaces = workspaces
  .map((workspace) => workspace.location)
  .filter(isNativeLocation);

if (nativeWorkspaces.length > 0) {
  reportError(
    'Native packages should not be part of the root npm workspace set.',
    nativeWorkspaces,
  );
}

const lockfile = parseYaml(readFileSync(join(root, 'pnpm-lock.yaml'), 'utf8'));
const nativeLockfileEntries = Object.keys(lockfile.importers ?? {}).filter(
  isNativeLocation,
);

if (nativeLockfileEntries.length > 0) {
  reportError(
    'Root pnpm-lock.yaml should not contain native package importers.',
    nativeLockfileEntries,
  );
}

const installedForbiddenPackages = forbiddenRootPackages.filter((packageName) =>
  existsSync(rootPackageJsonPath(packageName)),
);

if (installedForbiddenPackages.length > 0) {
  reportError(
    'Desktop-only dependencies should not be installed in root node_modules.',
    installedForbiddenPackages,
  );
}

// 【補足】gradle-wrapper.jar はリポジトリに含まれるバイナリで、ビルド時に実行される。
// 差し替えられると任意コードが走る危険があるため、横に置いた .sha256 ファイルの値と照合する。
const wrapperJar = join(
  root,
  'packages',
  'mobile-shell',
  'gradle',
  'wrapper',
  'gradle-wrapper.jar',
);
const wrapperChecksum = `${wrapperJar}.sha256`;
if (!existsSync(wrapperJar) || !existsSync(wrapperChecksum)) {
  reportError('Android Gradle wrapper integrity files are missing.');
} else {
  const expected = readFileSync(wrapperChecksum, 'utf8').trim().toLowerCase();
  const actual = createHash('sha256')
    .update(readFileSync(wrapperJar))
    .digest('hex');
  if (!/^[a-f0-9]{64}$/u.test(expected) || actual !== expected) {
    reportError('Android Gradle wrapper checksum does not match.', [
      `expected ${expected}`,
      `actual ${actual}`,
    ]);
  }
}

if (hasError) {
  process.exit(1);
}

console.log('Native workspace isolation check passed.');
