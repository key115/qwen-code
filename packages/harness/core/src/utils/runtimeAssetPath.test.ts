/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';

// 【補足】このファイルの役割: runtimeAssetPath.ts の findCliRepoRoot() のテスト。
// findCliRepoRoot() は指定ディレクトリから親へさかのぼり、package.json の name が
// 現在のブランドの npm パッケージ名（環境変数 BRAND_NPM_PACKAGE で切り替わる）と一致し、
// workspaces を持つディレクトリ＝ CLI のソースリポジトリのルートを探す。
// 開発実行時に実行時アセット（runtime asset）の場所を決めるため、runtimeAssetPath.ts 内から呼ばれる。

// 【補足】テストごとに作る一時ディレクトリ。afterEach で削除する。
let root: string | undefined;

afterEach(() => {
  if (root) rmSync(root, { recursive: true, force: true });
  root = undefined;
  vi.unstubAllEnvs();
  vi.resetModules();
});

// 【補足】ブランド名は config/brand.ts でモジュール読み込み時に環境変数から決まるため、
// vi.resetModules() でキャッシュを消し、stubEnv の後に動的 import（await import）して読み直す。
// パスに空白や中国語を含んでも見つかること、無関係な name の package.json では null になることを確認する。
it.each([
  '@qoder-ai/qodercli',
  '@qodercn-ai/qoderclicn',
  '@qwen-code/qwen-code',
])('finds the source repository for %s under paths with spaces and Chinese', async (npmPackage) => {
  vi.resetModules();
  vi.stubEnv('BRAND_NPM_PACKAGE', npmPackage);
  const { findCliRepoRoot } = await import('./runtimeAssetPath.js');
  root = mkdtempSync(path.join(tmpdir(), '品牌 resource root '));
  const nested = path.join(root, 'packages', 'core', 'src');
  mkdirSync(nested, { recursive: true });
  const packageJson = path.join(root, 'package.json');
  writeFileSync(
    packageJson,
    JSON.stringify({ name: npmPackage, workspaces: ['packages/*'] }),
  );

  expect(findCliRepoRoot([nested])).toBe(root);

  writeFileSync(
    packageJson,
    JSON.stringify({ name: '@unrelated/cli', workspaces: ['packages/*'] }),
  );
  expect(findCliRepoRoot([nested])).toBeNull();
});
