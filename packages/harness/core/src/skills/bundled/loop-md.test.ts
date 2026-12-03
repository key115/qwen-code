/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: loop-md.ts（プロジェクトの設定ディレクトリにある loop.md を読む処理）のテスト。
// loop.md は /loop スキルが引数なしで起動されたときに実行するタスク一覧を書いておくファイル【推測】。
// プロジェクト設定ディレクトリ名を環境変数（ここでは EXAMPLE_CONFIG_DIR_NAME=abc）で変えたとき、
// 既定の .qwen ではなく abc/loop.md を読む・存在判定することを確認する。
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

describe('loop-md project config directory', () => {
  let root: string;

  // 【補足】テストごとに一時ディレクトリをプロジェクトルートとして作り、ブランドのプレフィックスを EXAMPLE_、
  // 設定ディレクトリ名を abc にする。設定名はモジュール読み込み時に決まるので resetModules で読み直させる。
  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'loop-md-'));
    vi.stubEnv('BRAND_ENV_PREFIX', 'EXAMPLE_');
    vi.stubEnv('EXAMPLE_CONFIG_DIR_NAME', 'abc');
    vi.resetModules();
  });

  afterEach(async () => {
    vi.unstubAllEnvs();
    vi.resetModules();
    await fs.rm(root, { recursive: true, force: true });
  });

  // 【補足】abc/loop.md の内容が読まれ、古い .qwen/loop.md は無視されること。
  it('reads loop.md from the configured project config directory', async () => {
    await fs.mkdir(path.join(root, 'abc'), { recursive: true });
    await fs.writeFile(path.join(root, 'abc', 'loop.md'), '- task one\n');
    // A stale .qwen/loop.md must not shadow the configured directory.
    // 古い .qwen/loop.md が、設定されたディレクトリの loop.md を覆い隠して（shadow して）はならない。
    await fs.mkdir(path.join(root, '.qwen'), { recursive: true });
    await fs.writeFile(path.join(root, '.qwen', 'loop.md'), '- stale\n');

    const { readLoopMd } = await import('./loop-md.js');

    expect((await readLoopMd(root))?.content).toBe('- task one\n');
  });

  // 【補足】.qwen/loop.md だけでは「存在しない」（false）と判定され、abc/loop.md を作ると true になること。
  it('reports existence from the configured project config directory', async () => {
    await fs.mkdir(path.join(root, '.qwen'), { recursive: true });
    await fs.writeFile(path.join(root, '.qwen', 'loop.md'), '- stale\n');

    const { hasLoopMd } = await import('./loop-md.js');

    expect(await hasLoopMd(root)).toBe(false);

    await fs.mkdir(path.join(root, 'abc'), { recursive: true });
    await fs.writeFile(path.join(root, 'abc', 'loop.md'), '- task\n');

    expect(await hasLoopMd(root)).toBe(true);
  });
});
