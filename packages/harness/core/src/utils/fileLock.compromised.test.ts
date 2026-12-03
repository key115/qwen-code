/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// 【補足】このファイルの役割: fileLock.ts の withFileLock と mcp/oauthFileLock.ts の
// withMcpOAuthCredentialLock について、実ファイルシステムでは再現しにくい異常系を検証する。
// 1. ロック保持中に他プロセスへロックが奪われた（compromised）場合、書き込みを確定させないこと
// 2. ロック取得時のエラー（ディレクトリ作成失敗・ロックファイル作成失敗）を握りつぶさずそのまま伝えること
// 3. 競合（ELOCKED）のときだけ「別プロセスが書き込み中」という分かりやすいメッセージに変換すること
// そのため外部ライブラリ proper-lockfile をモックに差し替え、onCompromised コールバックを
// テストから任意のタイミングで呼べるようにしている。

// 【補足】vi.hoisted() はこの初期化をファイル先頭（import より前）へ巻き上げる。
// 下の vi.mock() のファクトリは import 解決時に実行されるため、通常の const では
// まだ初期化されておらず参照できない。モックとテスト本体で共有する可変状態をここに置く。
// - onCompromised: fileLock.ts が lock() に渡した「ロック喪失時コールバック」を保存する
// - release: ロック解放関数のモック（呼ばれたかを検証する）
// - acquisitionError: 設定すると lock() がこのエラーで失敗する

const lockState = vi.hoisted(() => ({
  onCompromised: undefined as ((error: Error) => void) | undefined,
  release: vi.fn(async () => {}),
  acquisitionError: undefined as Error | undefined,
}));

// 【補足】proper-lockfile の lock() を差し替える。実際にはロックファイルを作らず、
// 渡された onCompromised を保存して release モックを返すだけ。
vi.mock('proper-lockfile', () => ({
  lock: async (
    _file: string,
    options: { onCompromised: (error: Error) => void },
  ) => {
    if (lockState.acquisitionError) throw lockState.acquisitionError;
    lockState.onCompromised = options.onCompromised;
    return lockState.release;
  },
}));

import { withFileLock } from './fileLock.js';
import { withMcpOAuthCredentialLock } from '../mcp/oauthFileLock.js';

const file = join(tmpdir(), 'file-lock-compromised', 'tokens.json');

// 【補足】各テスト前に共有状態をリセットし、fs.mkdir をモックして実ディスクに
// ディレクトリを作らないようにする（tmpdir 配下のパスは実在しなくてよい）。
beforeEach(() => {
  lockState.acquisitionError = undefined;
  lockState.onCompromised = undefined;
  lockState.release.mockClear();
  vi.spyOn(fs, 'mkdir').mockResolvedValue(undefined);
});

afterEach(() => {
  vi.restoreAllMocks();
});

// 【補足】ロック保持中に他プロセスがロックを奪った（stale 判定による乗っ取り）ケース。
// action 内で assertHeld() を呼ぶと LockLostError が投げられ、後続の書き込みが実行されないことを確認する。
// これがないと、古いデータを読んだプロセスが他プロセスの更新を上書きしてしまう（lost update）。
describe('withFileLock when the lock is taken over', () => {
  // 【補足】'read' の後でロック喪失を発生させ、'write' まで進まないこと（committed が ['read'] のみ）を検証。
  it('does not let the operation commit what it read under the lost lock', async () => {
    const committed: string[] = [];

    await expect(
      withFileLock(file, async (assertHeld) => {
        committed.push('read');
        lockState.onCompromised?.(new Error('taken over'));
        assertHeld();
        committed.push('write');
      }),
    ).rejects.toThrow(/took it over/);

    expect(committed).toEqual(['read']);
  });

  // 【補足】ロックを失っていなければ assertHeld() は何も投げず、action の戻り値がそのまま返る。
  it('commits while the lock is still held', async () => {
    await expect(
      withFileLock(file, async (assertHeld) => {
        assertHeld();
        return 'written';
      }),
    ).resolves.toBe('written');
  });
});

// 【補足】describe.each で同じテスト群を 2 種類のロック関数（通常のファイルロックと
// MCP OAuth 資格情報ロック）に対して実行する。`as const` は配列をタプル型として固定し、
// 各要素の型を正確に推論させるための TypeScript 構文。
// 検証内容: EACCES（権限なし）/ENOSPC（容量不足）は元のエラーオブジェクトのまま投げ直され（toBe で同一性確認）、
// ELOCKED（競合）だけが分かりやすいメッセージ＋cause（元エラー）に包まれる。
// いずれの場合も action は実行されず、取得していないロックの release も呼ばれない。
describe.each([
  ['physical file', (action: () => Promise<void>) => withFileLock(file, action)],
  ['OAuth credential', (action: () => Promise<void>) =>
    withMcpOAuthCredentialLock('write', 'server', action)],
] as const)('%s lock acquisition errors', (_name, withLock) => {
  it.each(['EACCES', 'ENOSPC'])('preserves directory creation error %s', async (code) => {
    const error = Object.assign(new Error('cannot create directory'), { code });
    vi.mocked(fs.mkdir).mockRejectedValueOnce(error);
    const action = vi.fn(async () => {});

    await expect(withLock(action)).rejects.toBe(error);

    expect(action).not.toHaveBeenCalled();
    expect(lockState.release).not.toHaveBeenCalled();
  });

  it.each(['EACCES', 'ENOSPC'])('preserves lockfile error %s', async (code) => {
    const error = Object.assign(new Error('cannot create lockfile'), { code });
    lockState.acquisitionError = error;
    const action = vi.fn(async () => {});

    await expect(withLock(action)).rejects.toBe(error);

    expect(action).not.toHaveBeenCalled();
    expect(lockState.release).not.toHaveBeenCalled();
  });

  it('keeps the contention message for ELOCKED', async () => {
    const error = Object.assign(new Error('already locked'), { code: 'ELOCKED' });
    lockState.acquisitionError = error;
    const action = vi.fn(async () => {});

    await expect(withLock(action)).rejects.toMatchObject({
      message: expect.stringContaining('another process'),
      cause: error,
    });

    expect(action).not.toHaveBeenCalled();
    expect(lockState.release).not.toHaveBeenCalled();
  });
});
