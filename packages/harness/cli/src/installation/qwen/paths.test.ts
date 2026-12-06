/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { afterEach, expect, it } from 'vitest';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { getQwenPaths } from './paths.js';

// 【補足】このファイルの役割: qwen/paths.ts の getQwenPaths() の単体テスト。
// ネイティブインストールで使うパス（データ dir ~/.qwen、バイナリ配置先 bin/qwen、
// PATH 上の起動リンク、更新用ロックファイル）が OS ごとに正しく決まることを確認する。
// Windows では qwen.exe を bin dir に直接置き、macOS/Linux では ~/.local/bin/qwen に
// リンクを張る、という違い以外は設定ルート（~/.qwen）が共通であることが要点。

// 【補足】process.platform は読み取り専用なので Object.defineProperty で一時的に書き換えて
// OS を偽装する。afterEach で元の値に戻し、他のテストへ影響しないようにしている。

const originalPlatform = process.platform;
afterEach(() =>
  Object.defineProperty(process, 'platform', { value: originalPlatform }),
);

it.each(['win32', 'darwin', 'linux'])(
  'uses the native %s entry without changing the configuration root',
  (platform) => {
    Object.defineProperty(process, 'platform', { value: platform });
    const paths = getQwenPaths();
    expect(paths.dataDir).toBe(join(homedir(), '.qwen'));
    expect(paths.binDir).toBe(join(paths.dataDir, 'bin', 'qwen'));
    expect(paths.linkPath).toBe(
      platform === 'win32'
        ? join(paths.binDir, 'qwen.exe')
        : join(homedir(), '.local/bin/qwen'),
    );
    expect(paths.lockFile).toBe(join(paths.dataDir, 'update.lock'));
  },
);
