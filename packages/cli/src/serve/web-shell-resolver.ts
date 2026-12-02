/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { existsSync } from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

// 【補足】このファイルの役割: ビルド済み Web Shell（ブラウザ用 UI）の静的ファイル置き場を探す。
// - 主な呼び出し元: serve/run-qwen-serve.ts、serve/open-with-auth.ts、
//   serve/managed-web-serve.ts、serve/managed-local-serve.ts（serve/web-shell-static.ts からも再エクスポート）。
// - 見つからなければ undefined を返し、qwen serve は API のみのモードで動き続ける。

// 【補足】esbuild バンドル時、分割されたコードは dist/chunks/ 配下に置かれる。
// そのため自モジュールが chunks/ 内にあれば 1 階層上をバンドルのルートとみなす。
const BUNDLE_CHUNK_DIR = 'chunks';

// 【補足】import.meta.url（ESM で自モジュールの URL を得る仕組み。Java の
// getClass().getResource() に近い）からバンドルのルートディレクトリを求める。
function resolveBundleDirFastPath(importMetaUrl: string): string {
  const moduleDir = path.dirname(fileURLToPath(importMetaUrl));
  return path.basename(moduleDir) === BUNDLE_CHUNK_DIR
    ? path.dirname(moduleDir)
    : moduleDir;
}

/**
 * Locate the built Web Shell assets directory (the one containing
 * `index.html` + `assets/`). Returns `undefined` when the assets are not
 * present so serve can degrade to API-only instead of crashing.
 *
 * 日本語
 * ビルド済み Web Shell アセットのディレクトリ（`index.html` と `assets/` を含むもの）を探す。
 * アセットが無い場合は `undefined` を返し、serve がクラッシュせず API のみの動作に
 * 縮退できるようにする。
 *
 * 【補足】探索順:
 * 1. バンドル配布時の `<bundle>/web-shell`（npm 配布版の想定）。
 * 2. 自ディレクトリから最大 10 階層さかのぼり `packages/web-shell/dist` を探す
 *    （モノレポで開発中に `npm run dev` などで動かした場合の想定）。
 *    ルート（parent === dir）に達したら打ち切る。
 */
export function resolveWebShellDir(): string | undefined {
  const selfDir = path.dirname(fileURLToPath(import.meta.url));
  const hasShell = (dir: string): boolean =>
    existsSync(path.join(dir, 'index.html')) &&
    existsSync(path.join(dir, 'assets'));

  const bundled = path.join(
    resolveBundleDirFastPath(import.meta.url),
    'web-shell',
  );
  if (hasShell(bundled)) return bundled;

  let dir = selfDir;
  for (let i = 0; i < 10; i++) {
    const candidate = path.join(dir, 'packages', 'web-shell', 'dist');
    if (hasShell(candidate)) return candidate;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return undefined;
}
