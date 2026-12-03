/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  _resetRipgrepUtilsCachesForTest,
  ensureRipgrepHealthy,
} from './ripgrepUtils.js';

// 【補足】このファイルの役割: ripgrepUtils.ts の ensureRipgrepHealthy（rg コマンドが実際に使えるかを小さな検索で
// 確認する「プローブ」）を、モックなしで本物の子プロセスを起動して検証する結合テスト（*.real.test.ts）。
// 検証内容: 起動処理を AbortSignal で中断したとき、プローブの子プロセスが SIGTERM を無視するような行儀の悪いものでも、
// そのプロセスが確実に終了してから Promise が完了すること。
// これが崩れると、CLI の初期化失敗・キャンセル後も rg プロセスが孤児（ゾンビ）として残り続けてしまう。
// シグナルの扱いが異なる Windows ではスキップする。

describe.skipIf(process.platform === 'win32')(
  'ripgrep startup cancellation',
  () => {
    // 【補足】手順:
    // 1. 一時ディレクトリに偽の rg（Node スクリプト rg.cjs）を作る。これは SIGTERM を無視し、自分の PID を
    //    ファイルに書き出して、setInterval で永久に動き続ける。
    // 2. その偽 rg を「システムの rg」として ensureRipgrepHealthy に渡し、プローブを開始する。
    // 3. PID ファイルができる（＝子プロセスが起動した）のを vi.waitFor で待ち、AbortController で中断する。
    // 4. Promise が中断理由（reason）で reject されることと、その時点で子プロセスが既に存在しないこと
    //    （process.kill(pid, 0) はプロセスの存在確認で、存在しなければ例外）を確認する。
    //    SIGTERM が効かないので、実装側は SIGKILL などで強制終了してから完了する必要がある。
    // finally ではキャッシュの初期化と一時ディレクトリの削除を必ず行い、他テストに影響を残さない。
    it('does not finish until a probe that ignores SIGTERM has exited', async () => {
      const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'rg-startup-'));
      const command = path.join(directory, 'rg.cjs');
      const pidFile = path.join(directory, 'pid');
      fs.writeFileSync(
        command,
        `#!/usr/bin/env node
process.on('SIGTERM', () => {});
require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
setInterval(() => {}, 1000);
`,
        { mode: 0o700 },
      );
      _resetRipgrepUtilsCachesForTest();
      const controller = new AbortController();
      const reason = new Error('initialization failed');
      const probe = ensureRipgrepHealthy(
        { mode: 'system', command },
        controller.signal,
      );
      const result = probe.catch((error: unknown) => error);
      let pid: number | undefined;
      try {
        await vi.waitFor(() => expect(fs.existsSync(pidFile)).toBe(true), {
          timeout: 5_000,
        });
        pid = Number(fs.readFileSync(pidFile, 'utf8'));
        expect(Number.isInteger(pid) && pid > 0).toBe(true);
        controller.abort(reason);
        expect(await result).toBe(reason);

        expect(() => process.kill(pid!, 0)).toThrow();
      } finally {
        controller.abort(reason);
        await probe.catch(() => undefined);
        _resetRipgrepUtilsCachesForTest();
        fs.rmSync(directory, { recursive: true, force: true });
      }
    }, 10_000);
  },
);
