/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

// 【補足】このファイルの役割: packages/chrome-extension/package.json の build スクリプトが
// Windows でも動く書き方になっているかを検証するテスト。
// ESM では CommonJS の __dirname が使えないため、import.meta.url から自前で求めている。
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '../..');

describe('chrome extension package scripts', () => {
  // 【補足】`FOO=bar node build.js` のような「先頭（または && の後）で環境変数を代入する」
  // POSIX シェル構文は、Windows の npm（cmd.exe で実行される）では動かない。
  // 正規表現で `NAME=` 形式の代入が build スクリプトに含まれていないことを確認する。
  it('keeps the build script portable for Windows npm lifecycle runs', () => {
    const packageJson = JSON.parse(
      readFileSync(
        path.join(root, 'packages/chrome-extension/package.json'),
        'utf8',
      ),
    );

    expect(packageJson.scripts.build).not.toMatch(
      /(?:^|\s&&\s)[A-Za-z_][A-Za-z0-9_]*=/,
    );
  });
});
