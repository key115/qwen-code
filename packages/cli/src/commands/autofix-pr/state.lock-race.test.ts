/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: state.ts の withWatchLock()（監視ロックの取得）が、
// 「ロック取得に失敗した直後、保持者がロックを解放した」という競合（race condition）に
// 正しく対処できるかを検証する単体テスト。
// 通常の state.test.ts とは別ファイルにしているのは、node:fs 全体を vi.mock() で差し替える必要があり、
// ほかのテストに影響させないため【推測】。
// withWatchLock() は snapshot.ts / status.ts など autofix-pr の各ヘルパーコマンドから呼ばれ、
// 同じ PR の状態ファイルを複数ヘルパーが同時に読み書きしないようにする排他制御の要。

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

// The holder releases the lock between this helper's failed take and its
// read of the lock: the read is what the race reaches, so it is the one
// call made to fail.
// このヘルパーがロックの取得に失敗してからロックを読むまでの間に、保持者がロックを解放する。
// 競合の影響を受けるのは読み取りなので、その呼び出しだけを失敗させる。
//
// 【補足】vi.hoisted() は vi.mock() のファクトリより先に評価される変数を作るための仕組み
// （vi.mock() はファイル先頭へ巻き上げ（hoist）られるため、通常の const は参照できない）。
// race.armed が true の間に lockPath を readFileSync() すると、1 回だけ
// 「ロックファイルを実際に削除してから ENOENT を投げる」＝読む直前に解放された状況を再現する。
const race = vi.hoisted(() => ({ lockPath: '', armed: false }));
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const readFileSync = ((path: unknown, ...rest: unknown[]) => {
    if (race.armed && path === race.lockPath) {
      race.armed = false;
      actual.rmSync(race.lockPath, { force: true });
      throw Object.assign(new Error(`ENOENT: ${race.lockPath}`), {
        code: 'ENOENT',
      });
    }
    return (actual.readFileSync as (...args: unknown[]) => unknown)(
      path,
      ...rest,
    );
  }) as typeof actual.readFileSync;
  return { ...actual, default: { ...actual, readFileSync }, readFileSync };
});

// 【補足】モック適用後のモジュールを使うため、static import ではなくトップレベル await の
// 動的 import（ESM のみ可能）で読み込む。state.js も差し替え済みの node:fs を使う。
const { mkdirSync, mkdtempSync, rmSync, writeFileSync } = await import(
  'node:fs'
);
const { autofixPrPaths, withWatchLock } = await import('./state.js');

describe('withWatchLock, released while it looks', () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'autofix-lock-race-'));
  });

  afterEach(() => {
    race.armed = false;
    rmSync(dir, { recursive: true, force: true });
  });

  // 【補足】検証内容: 生きているプロセス（自プロセスの PID）が保持するロックがあるため最初の取得は失敗するが、
  // その後ロックを読みに行った時点で解放されていた（ENOENT）場合、拒否（busy）せずに再試行して
  // ロックを取得し fn を実行できること。race.armed が false に戻っていることで、競合経路を実際に通ったことも確認する。
  it('takes the lock its holder released after the take failed', () => {
    const paths = autofixPrPaths(dir, 7);
    mkdirSync(dirname(paths.lockPath), { recursive: true });
    // Held by a live helper: this very process, under another token.
    // ロック保持者は実行中のヘルパー。
    // このプロセス自身が別のトークンで保持している。
    writeFileSync(
      paths.lockPath,
      JSON.stringify({ pid: process.pid, ns: null, at: Date.now(), id: 'x' }),
    );
    race.lockPath = paths.lockPath;
    race.armed = true;
    expect(withWatchLock(paths, 7, () => 'ran')).toBe('ran');
    expect(race.armed).toBe(false);
  });
});
