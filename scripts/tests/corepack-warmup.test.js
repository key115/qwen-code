/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ensurePinnedPnpm } from './corepack-warmup.js';

// 【補足】このファイルの役割: scripts/tests/corepack-warmup.js の ensurePinnedPnpm() を検証する。
// spawn（corepack 実行）を vi.fn() のモックに差し替え、成功/失敗の組み合わせで
// 「壊れたキャッシュを消して 1 回だけ再試行する」ロジックが正しく動くかを確認する。
// COREPACK_HOME を一時ディレクトリに向け、本物のキャッシュを消さないようにしている。

// 【補足】package.json の packageManager（例: "pnpm@10.0.0+sha..."）から版番号部分を取り出す。
const pinnedVersion = JSON.parse(
  readFileSync('package.json', 'utf8'),
).packageManager.match(/^pnpm@([^+]+)/)[1];

describe('corepack warmup', () => {
  let corepackHome;
  let installDir;

  beforeEach(() => {
    corepackHome = mkdtempSync(join(tmpdir(), 'corepack-warmup-'));
    installDir = join(corepackHome, 'v1', 'pnpm', pinnedVersion);
  });

  afterEach(() => {
    rmSync(corepackHome, { recursive: true, force: true });
  });

  // 【補足】初回成功なら再試行もキャッシュ削除もしない（spawn は 1 回だけ）。
  it('does nothing when the pinned pnpm already runs', () => {
    const spawn = vi.fn(() => ({ status: 0, stdout: pinnedVersion }));

    ensurePinnedPnpm(spawn, { COREPACK_HOME: corepackHome });

    expect(spawn).toHaveBeenCalledTimes(1);
  });

  // 【補足】1 回目失敗 → キャッシュ削除 → 2 回目成功、の流れ。2 回目の spawn が呼ばれた
  // 時点でフォルダが既に消えていること（= 削除が再試行より先）を記録して検証している。
  it('purges a broken cached install before retrying', () => {
    mkdirSync(installDir, { recursive: true });
    let installDirSeenOnRetry;
    const spawn = vi
      .fn()
      .mockImplementationOnce(() => ({ status: 1, stderr: 'broken' }))
      .mockImplementationOnce(() => {
        installDirSeenOnRetry = existsSync(installDir);
        return { status: 0, stdout: pinnedVersion };
      });

    ensurePinnedPnpm(spawn, { COREPACK_HOME: corepackHome });

    expect(spawn).toHaveBeenCalledTimes(2);
    expect(installDirSeenOnRetry).toBe(false);
  });

  // 【補足】再試行も失敗したら corepack の stderr を含む例外を投げる（原因が CI ログで分かるように）。
  it('throws the corepack output when the retry still fails', () => {
    mkdirSync(installDir, { recursive: true });
    const spawn = vi.fn(() => ({ status: 1, stderr: 'still broken' }));

    expect(() =>
      ensurePinnedPnpm(spawn, { COREPACK_HOME: corepackHome }),
    ).toThrow('still broken');
    expect(spawn).toHaveBeenCalledTimes(2);
    expect(existsSync(installDir)).toBe(false);
  });

  // 【補足】消すべきキャッシュが無い失敗（例: オフライン）は再試行しても無駄なので即座に例外。
  it('does not retry when there is no cached install to purge', () => {
    const spawn = vi.fn(() => ({ status: 1, stderr: 'offline' }));

    expect(() =>
      ensurePinnedPnpm(spawn, { COREPACK_HOME: corepackHome }),
    ).toThrow('offline');
    expect(spawn).toHaveBeenCalledTimes(1);
  });

  // 【補足】モックを使わず本物の corepack で実際に動くことを確認する統合的なテスト。
  it('resolves the pinned pnpm through the real corepack', () => {
    expect(() => ensurePinnedPnpm()).not.toThrow();
  });

  // 【補足】設定ファイルの登録漏れを防ぐ: vitest.config.ts の globalSetup に
  // このウォームアップが登録されていなければ、ワーカー間の競合が再発する。
  it('warms the pinned pnpm before vitest forks any worker', () => {
    const config = readFileSync(
      join('scripts', 'tests', 'vitest.config.ts'),
      'utf8',
    );

    expect(config).toContain(
      `globalSetup: ['scripts/tests/corepack-warmup.js']`,
    );
  });
});
