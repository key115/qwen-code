/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect, vi, beforeEach } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { Storage, runLogger } from '@qwen-code/core';
import { lockSync } from 'proper-lockfile';
import { PersistentState } from './persistentState.js';

// 【補足】このファイルの役割: persistentState.ts の PersistentState（グローバル設定ディレクトリの
// state.json に、起動時警告の表示回数などの小さな状態を保存するクラス）の単体テスト。
// node:fs・proper-lockfile（プロセス間ファイルロック）・core をすべてモックし、
// 実ファイルを触らずに「読み込み / 保存 / エラー時の挙動 / update() のロック内更新」を検証する。
// 実ファイルとロックを使う版は persistentState.integration.test.ts にある。
// vi.mock('node:fs') のようにファクトリ無しで呼ぶと、モジュールの全関数が自動モック（何もしない vi.fn()）になる。

vi.mock('node:fs');
vi.mock('proper-lockfile', () => ({
  lockSync: vi.fn(),
}));
vi.mock('@qwen-code/core', () => ({
  Storage: {
    getGlobalConfigDir: vi.fn(),
  },
  runLogger: {
    warn: vi.fn(),
  },
}));

describe('PersistentState', () => {
  let persistentState: PersistentState;
  const mockDir = '/mock/dir';
  const mockFilePath = path.join(mockDir, 'state.json');

  beforeEach(() => {
    // 【補足】毎回モックを初期化し、設定ディレクトリを /mock/dir に固定する。lockSync は
    // 「ロック解放関数」を返す API なので、ロック成功を表すために vi.fn() を返させる。
    vi.resetAllMocks();
    vi.mocked(Storage.getGlobalConfigDir).mockReturnValue(mockDir);
    vi.mocked(lockSync).mockReturnValue(vi.fn());
    persistentState = new PersistentState();
  });

  it('should load state from file if it exists', () => {
    const mockData = { startupWarningCounts: { banner1: 1 } };
    vi.mocked(fs.existsSync).mockReturnValue(true);
    vi.mocked(fs.readFileSync).mockReturnValue(JSON.stringify(mockData));

    const value = persistentState.get('startupWarningCounts');
    expect(value).toEqual(mockData.startupWarningCounts);
    expect(fs.readFileSync).toHaveBeenCalledWith(mockFilePath, 'utf-8');
  });

  it('should return undefined if key does not exist', () => {
    vi.mocked(fs.existsSync).mockReturnValue(false);
    const value = persistentState.get('startupWarningCounts');
    expect(value).toBeUndefined();
  });

  it('should save state to file', () => {
    vi.mocked(fs.existsSync).mockReturnValue(false);
    persistentState.set('startupWarningCounts', { banner1: 1 });

    expect(fs.mkdirSync).toHaveBeenCalledWith(path.normalize(mockDir), {
      recursive: true,
    });
    expect(fs.writeFileSync).toHaveBeenCalledWith(
      mockFilePath,
      JSON.stringify({ startupWarningCounts: { banner1: 1 } }, null, 2),
    );
  });

  it('should handle load errors and start fresh', () => {
    // 【補足】state.json が壊れている・読めない場合も例外で CLI を止めず、空の状態から始めて警告ログだけ出す。
    vi.mocked(fs.existsSync).mockReturnValue(true);
    vi.mocked(fs.readFileSync).mockImplementation(() => {
      throw new Error('Read error');
    });

    const value = persistentState.get('startupWarningCounts');
    expect(value).toBeUndefined();
    expect(runLogger.warn).toHaveBeenCalled();
  });

  it('should handle save errors', () => {
    // 【補足】書き込み失敗も例外にせず警告ログだけにする（状態保存は補助的な機能のため）。
    vi.mocked(fs.existsSync).mockReturnValue(false);
    vi.mocked(fs.writeFileSync).mockImplementation(() => {
      throw new Error('Write error');
    });

    persistentState.set('startupWarningCounts', { banner1: 1 });
    expect(runLogger.warn).toHaveBeenCalled();
  });

  it('should update against the latest disk state instead of its cache', () => {
    // 【補足】readFileSync は 1 回目に alpha=9、2 回目に alpha=10 を返す（その間に別プロセスが更新した想定）。
    // get() のキャッシュ（9）ではなく、update() 内でロック後に読み直した最新値（10）で判定するので、
    // 上限 10 に達しているとして更新を見送り、書き込みも行わない。
    vi.mocked(fs.existsSync).mockReturnValue(true);
    vi.mocked(fs.readFileSync)
      .mockReturnValueOnce(
        JSON.stringify({ startupWarningCounts: { alpha: 9 } }),
      )
      .mockReturnValueOnce(
        JSON.stringify({ startupWarningCounts: { alpha: 10 } }),
      );

    expect(persistentState.get('startupWarningCounts')).toEqual({ alpha: 9 });
    const reserved = persistentState.update(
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
    expect(fs.writeFileSync).not.toHaveBeenCalled();
    expect(persistentState.get('startupWarningCounts')).toEqual({ alpha: 10 });
  });

  it('should preserve other process state and retired keys during an atomic update', () => {
    // 【補足】update() は対象キー以外（他プロセスが書いた tipsShown や、今は使われていない旧キー
    // retiredStateKey）を消さずにそのまま書き戻す。消してしまうと、古い/新しいバージョンの CLI が
    // 同じ state.json を共有したときにデータが失われる。
    const retiredState = { retiredStateKey: { legacy: 5 } };
    vi.mocked(fs.existsSync).mockReturnValue(true);
    vi.mocked(fs.readFileSync).mockReturnValue(
      JSON.stringify({
        ...retiredState,
        tipsShown: 4,
        startupWarningCounts: { alpha: 9 },
      }),
    );

    const reserved = persistentState.update(
      'startupWarningCounts',
      (counts) => ({
        value: { ...counts, alpha: (counts?.['alpha'] ?? 0) + 1 },
        result: 'alpha',
      }),
    );

    expect(reserved).toBe('alpha');
    expect(fs.writeFileSync).toHaveBeenCalledWith(
      mockFilePath,
      JSON.stringify(
        {
          ...retiredState,
          tipsShown: 4,
          startupWarningCounts: { alpha: 10 },
        },
        null,
        2,
      ),
    );
  });

  it('should fail closed when another process holds the state lock', () => {
    // 【補足】ロック取得が ELOCKED（他プロセスがロック中）で失敗したら、読み込みも書き込みもせず
    // undefined を返す（安全側に倒す = fail closed）。警告ログにはロック失敗の内容が出る。
    vi.mocked(fs.existsSync).mockReturnValue(true);
    vi.mocked(lockSync).mockImplementation(() => {
      throw Object.assign(new Error('locked'), { code: 'ELOCKED' });
    });

    const reserved = persistentState.update(
      'startupWarningCounts',
      () => ({ value: { alpha: 1 }, result: true }),
    );

    expect(reserved).toBeUndefined();
    expect(fs.readFileSync).not.toHaveBeenCalled();
    expect(fs.writeFileSync).not.toHaveBeenCalled();
    expect(runLogger.warn).toHaveBeenCalledWith(
      'Failed to lock persistent state:',
      expect.objectContaining({ code: 'ELOCKED' }),
    );
  });
});
