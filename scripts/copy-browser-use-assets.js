/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

// Assemble an isolated Browser SDK fixture for dependency and kernel tests.
// Production loads the published package through the preloaded cua runtime.
// （依存関係テストとカーネルテスト用に、隔離された Browser SDK のフィクスチャを組み立てる。
// 本番では公開済みパッケージを、事前読み込みされた cua ランタイム経由で読み込む。）
// 【補足】このファイルの役割: packages/browser-use のビルド済みランタイム（dist/ 配下）と
// playwright-core を skillDir/runtime/ にコピーするテスト用ヘルパー。
// 主な利用元: packages/browser-use/src/runtime-kernel.test.ts、scripts/tests/browser-use-assets.test.js。
// 処理の流れ:
//  1. 必要な dist ファイルが揃っているか確認（無ければビルド手順を案内して例外）
//  2. 実際に解決される playwright-core のバージョンが package.json の固定版と一致するか確認
//  3. runtime/ を作り直し、dist ファイル・NOTICE・playwright-core 一式をコピー
export function copyBrowserUseAssets(root, skillDir) {
  const browserUseDir = path.join(root, 'packages', 'browser-use');
  const runtimeFiles = [
    'index.js',
    'native-host.js',
    'scripts/native-host-setup.js',
  ];
  for (const file of runtimeFiles) {
    const source = path.join(browserUseDir, 'dist', file);
    if (!fs.existsSync(source)) {
      throw new Error(
        `Browser-use runtime not found: ${source}. ` +
          'Run "npm run build --workspace=@qwen-code/browser-use" first.',
      );
    }
  }

  const manifestPath = path.join(browserUseDir, 'package.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  // 【補足】createRequire は ESM から CommonJS の require.resolve を使うための関数。
  // browser-use パッケージ基準で解決することで、実際にそのパッケージが使う playwright-core を特定する。
  const require = createRequire(manifestPath);
  const playwrightManifestPath = require.resolve(
    'playwright-core/package.json',
  );
  const playwrightManifest = JSON.parse(
    fs.readFileSync(playwrightManifestPath, 'utf8'),
  );
  const pinnedVersion = manifest.dependencies['playwright-core'];
  if (playwrightManifest.version !== pinnedVersion) {
    throw new Error(
      `Browser-use requires playwright-core ${pinnedVersion}, ` +
        `but resolved ${playwrightManifest.version}. Run "npm install" first.`,
    );
  }

  const runtimeDir = path.join(skillDir, 'runtime');
  fs.rmSync(runtimeDir, { recursive: true, force: true });
  for (const file of runtimeFiles) {
    const target = path.join(runtimeDir, file);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.copyFileSync(path.join(browserUseDir, 'dist', file), target);
  }
  fs.copyFileSync(
    path.join(browserUseDir, 'NOTICE'),
    path.join(runtimeDir, 'NOTICE'),
  );
  fs.cpSync(
    path.dirname(playwrightManifestPath),
    path.join(runtimeDir, 'node_modules', 'playwright-core'),
    { recursive: true },
  );
}
