/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { leaveStaleSocket } from '../test-utils/stale-socket.js';

// 【補足】このファイルの役割: uds-inbox.ts の孤児ソケット掃除（sweepOrphanSockets /
// sweepOrphanSocketDirs）が「プローブ（probePeerSocketVerdict）の await 後に PID の生存を
// 読み直す」ことを検証する専用テスト。isPidAlive をモックする必要があるため、
// uds-inbox.test.ts とは別ファイルに分けている【推測】（vi.mock はファイル単位で効くため）。
// 検証したい競合: 1 回目の生存確認では死んでいた PID が、プローブの往復中に（PID 再利用などで）
// 生き返った場合、ファイル/ディレクトリを削除してはならない。

// 【補足】vi.hoisted() は vi.mock() のファクトリより先に評価される変数を作る仕組み。
// vi.mock() はファイル先頭に巻き上げ（hoist）られるため、通常の const はファクトリから参照できない。

const { isPidAlive } = vi.hoisted(() => ({
  isPidAlive: vi.fn<(pid: number) => boolean>(),
}));

// 【補足】process-liveness.js の他のエクスポートは本物のまま残し、isPidAlive だけを差し替える。
vi.mock('../utils/process-liveness.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../utils/process-liveness.js')>();
  return { ...actual, isPidAlive };
});

// 【補足】モック登録後に動的 import（トップレベル await）で読み込み、uds-inbox.js が
// モック版の isPidAlive を参照するようにしている。
const { sweepOrphanSocketDirs, sweepOrphanSockets } = await import(
  './uds-inbox.js'
);

// 【補足】2^31-1。実在しにくい PID をソケット名に使う（生死の判定自体は isPidAlive のモックで制御）。
const DEAD_PID = 2_147_483_647;
const isWindows = process.platform === 'win32';
let tmpDir: string;

beforeEach(async () => {
  isPidAlive.mockReset();
  // 【補足】UNIX ソケットのパス長上限（sun_path、約 104〜108 バイト）に収めるため、
  // Windows 以外では os.tmpdir() ではなく短い /tmp 直下に一時ディレクトリを作る。
  tmpDir = await fs.mkdtemp(
    isWindows ? path.join(os.tmpdir(), 'qsl-') : '/tmp/qsl-',
  );
});

afterEach(async () => {
  await fs.rm(tmpDir, { recursive: true, force: true });
});

// 【補足】Windows は UNIX ドメインソケットのファイルを扱わないためスキップする。
describe.skipIf(isWindows)('orphan sweep liveness recheck', () => {
  // 【補足】ファイル単位の掃除（XDG_RUNTIME_DIR 配下の 'qwen-socks' ディレクトリ想定）:
  // 1. leaveStaleSocket() で誰も listen していないソケットファイルを置く（プローブ結果は 'dead'）。
  // 2. isPidAlive を「1 回目 false（プローブへ進む）→ 2 回目 true（削除直前の読み直し）」にする。
  // 3. 削除数 0、isPidAlive がちょうど 2 回呼ばれ、ファイルが残っていることを確認する。
  it('keeps a socket when its PID revives after the probe', async () => {
    const dir = path.join(tmpDir, 'qwen-socks');
    const socketPath = path.join(dir, `${DEAD_PID}.sock`);
    await fs.mkdir(dir);
    await leaveStaleSocket(socketPath);
    isPidAlive.mockReturnValueOnce(false).mockReturnValueOnce(true);

    expect(
      await sweepOrphanSockets(dir, path.join(dir, `${DEAD_PID - 1}.sock`)),
    ).toBe(0);
    expect(isPidAlive).toHaveBeenCalledTimes(2);
    await expect(fs.stat(socketPath)).resolves.toBeDefined();
  });

  // 【補足】ディレクトリ単位の掃除（'qwen-socks-<16 桁ノンス>' のフォールバックディレクトリ想定）でも、
  // 削除直前の読み直しで PID が生き返っていればディレクトリごと残すことを検証する。
  // 第 2 引数 selfDir には別のノンス名を渡し、自分自身のディレクトリとして除外されないようにしている。
  it('keeps a fallback directory when its PID revives after the probe', async () => {
    const dir = path.join(tmpDir, `qwen-socks-${'a'.repeat(16)}`);
    const socketPath = path.join(dir, `${DEAD_PID}.sock`);
    await fs.mkdir(dir);
    await leaveStaleSocket(socketPath);
    isPidAlive.mockReturnValueOnce(false).mockReturnValueOnce(true);

    expect(
      await sweepOrphanSocketDirs(
        tmpDir,
        path.join(tmpDir, `qwen-socks-${'b'.repeat(16)}`),
      ),
    ).toBe(0);
    expect(isPidAlive).toHaveBeenCalledTimes(2);
    await expect(fs.stat(dir)).resolves.toBeDefined();
  });
});
