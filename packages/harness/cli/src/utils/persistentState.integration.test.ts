/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { runLogger, Storage } from '@qwen-code/core';
import { lockSync } from 'proper-lockfile';
import { PersistentState } from './persistentState.js';

// 【補足】このファイルの役割: persistentState.ts の PersistentState（グローバル設定ディレクトリの
// state.json に CLI の小さな永続状態を保存するクラス）が、複数の CLI プロセスから同時に
// 更新されても壊れないことを、実ファイルとファイルロック（proper-lockfile）で検証する結合テスト。
// startupWarningCounts は「起動時警告を何回表示したか」のカウンタで、回数上限の判定に使われる。
// update() はロックを取得 → ディスクから最新値を読む → コールバックで新しい値を計算 → 書き込み、を
// 1 つのロック区間で行う（Java の synchronized をプロセス間で行うイメージ）。

describe('PersistentState cross-process updates', () => {
  let tempDir: string;
  let statePath: string;

  beforeEach(() => {
    // 【補足】Storage.getGlobalConfigDir を一時ディレクトリに差し替え、開発者本人の
    // ~/.qwen 等を汚さないようにする。runLogger.warn はロック失敗時の警告ログを黙らせるため。
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'qwen-state-test-'));
    statePath = path.join(tempDir, 'state.json');
    vi.spyOn(Storage, 'getGlobalConfigDir').mockReturnValue(tempDir);
    vi.spyOn(runLogger, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('fails closed while another process owns the state lock', () => {
    // 【補足】「fail closed」= ロックが取れないときは更新を諦める（安全側に倒す）こと。
    //   1. lockSync で別プロセスがロックを持っている状態を作る
    //   2. その間の update() は undefined を返し、ファイルは {} のまま（勝手に書き込まない）
    //   3. ロック解放後の update() は成功し、値が書き込まれる
    // ロックを無視して書くと、他プロセスの書き込みを上書きしてカウンタが失われる恐れがある。
    fs.writeFileSync(statePath, '{}');
    const release = lockSync(statePath, { realpath: false });

    try {
      const reserved = new PersistentState().update(
        'startupWarningCounts',
        () => ({ value: { alpha: 1 }, result: true }),
      );
      expect(reserved).toBeUndefined();
      expect(JSON.parse(fs.readFileSync(statePath, 'utf-8'))).toEqual({});
    } finally {
      release();
    }

    const reserved = new PersistentState().update(
      'startupWarningCounts',
      () => ({ value: { alpha: 1 }, result: true }),
    );
    expect(reserved).toBe(true);
    expect(JSON.parse(fs.readFileSync(statePath, 'utf-8'))).toEqual({
      startupWarningCounts: { alpha: 1 },
    });
  });

  it('uses fresh disk counts when an independent instance has a stale cache', () => {
    // 【補足】インスタンスごとのメモリキャッシュが古くても、update() はディスクの最新値を使うことを確認。
    //   1. staleInstance が alpha=9 を読み込んでキャッシュする
    //   2. 別インスタンス（別プロセス相当）が alpha を 10 に更新する
    //   3. staleInstance の update() には最新の 10 が渡されるので、上限（>=10）判定で更新を見送る
    //   4. 結果として staleInstance のキャッシュも 10 に追随している
    // キャッシュの 9 を使ってしまうと、上限を超えて警告を表示してしまう。
    fs.writeFileSync(
      statePath,
      JSON.stringify({ startupWarningCounts: { alpha: 9 } }),
    );
    const staleInstance = new PersistentState();
    expect(staleInstance.get('startupWarningCounts')).toEqual({ alpha: 9 });

    const otherInstance = new PersistentState();
    expect(
      otherInstance.update('startupWarningCounts', (counts) => ({
        value: { ...counts, alpha: (counts?.['alpha'] ?? 0) + 1 },
        result: true,
      })),
    ).toBe(true);

    const reserved = staleInstance.update(
      'startupWarningCounts',
      (counts) => {
        if ((counts?.['alpha'] ?? 0) >= 10) return undefined;
        return {
          value: { ...counts, alpha: (counts?.['alpha'] ?? 0) + 1 },
          result: true,
        };
      },
    );
    expect(reserved).toBeUndefined();
    expect(staleInstance.get('startupWarningCounts')).toEqual({ alpha: 10 });
  });
});
