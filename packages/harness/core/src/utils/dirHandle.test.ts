/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: dirHandle.ts の closeDirHandleQuietly() の単体テスト。
// fs.opendir で開いたディレクトリハンドル（Dir）を、本当のエラーは握りつぶさずに安全に閉じるヘルパー。
// for await でディレクトリを走査すると Node がハンドルを自動で閉じるため、明示的な close は「既に閉じている」
// （ERR_DIR_CLOSED）になるのが普通。さらに配布版 CLI が動く Bun ランタイムでは、閉じ済みハンドルの close() が
// Promise を返さないため `.catch()` を連鎖すると TypeError になる。これらを吸収するのが目的。
// 呼び出し元: skills/skillManager.ts、plugins/pluginTreeCopy.ts など。
import type { Dir } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { closeDirHandleQuietly } from './dirHandle.js';
import { runLogger } from './runLogger.js';

// 【補足】ログ出力（runLogger）をモックし、「ログを出したか / 出さなかったか」を検証する。
vi.mock('./runLogger.js', () => ({
  runLogger: {
    debug: vi.fn(),
    warn: vi.fn(),
  },
}));

// 【補足】close 関数だけを持つ偽の Dir を作るヘルパー（型チェックを通すため as unknown as Dir で変換）。
function dirHandle(close: () => unknown): Dir {
  return { path: '/tmp/example', close } as unknown as Dir;
}

describe('closeDirHandleQuietly', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // 【補足】Node の通常ケース: close() が Promise を返し、成功すればログも出さない。
  it('awaits a promise-returning close', async () => {
    const close = vi.fn().mockResolvedValue(undefined);

    await expect(closeDirHandleQuietly(dirHandle(close))).resolves.toBeUndefined();

    expect(close).toHaveBeenCalledTimes(1);
    expect(runLogger.debug).not.toHaveBeenCalled();
  });

  it('tolerates a non-thenable close return (bun runtime)', async () => {
    // Bun returns a non-thenable value when the handle is already closed by
    // async iteration, which is why callers must never chain `.catch()` on it.
    // （日本語）Bun は、非同期イテレーションで既にハンドルが閉じられている場合に thenable でない値（Promise でない値）を返す。
    // だから呼び出し側は決してその戻り値に `.catch()` を連鎖してはいけない。
    const close = vi.fn().mockReturnValue(undefined);

    await expect(closeDirHandleQuietly(dirHandle(close))).resolves.toBeUndefined();

    expect(close).toHaveBeenCalledTimes(1);
    expect(runLogger.debug).not.toHaveBeenCalled();
  });

  // 【補足】既に閉じている（ERR_DIR_CLOSED）のは想定どおりの結果なので、ログも出さずに静かに終える。
  it('stays quiet when the handle is already closed', async () => {
    const alreadyClosed = Object.assign(new Error('Directory handle was closed'), {
      code: 'ERR_DIR_CLOSED',
    });

    await expect(
      closeDirHandleQuietly(dirHandle(() => Promise.reject(alreadyClosed))),
    ).resolves.toBeUndefined();

    expect(runLogger.debug).not.toHaveBeenCalled();
  });

  // 【補足】それ以外の失敗（例: EIO = I/O エラー）は例外として投げず、デバッグログに 1 行残す。
  it('logs other close failures instead of throwing', async () => {
    const failure = Object.assign(new Error('disk on fire'), { code: 'EIO' });

    await expect(
      closeDirHandleQuietly(dirHandle(() => Promise.reject(failure))),
    ).resolves.toBeUndefined();

    expect(runLogger.debug).toHaveBeenCalledTimes(1);
    expect(vi.mocked(runLogger.debug).mock.calls[0][0]).toContain('disk on fire');
  });

  // 【補足】close() が同期的に例外を投げた場合も、外へ再送出せずログに残すだけにすることを確認する。
  it('does not rethrow a synchronous close failure', async () => {
    const close = vi.fn(() => {
      throw new Error('sync boom');
    });

    await expect(closeDirHandleQuietly(dirHandle(close))).resolves.toBeUndefined();

    expect(runLogger.debug).toHaveBeenCalledTimes(1);
  });
});
