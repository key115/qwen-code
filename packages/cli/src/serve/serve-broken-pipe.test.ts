/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import * as acpBridge from '@qwen-code/acp-bridge/bridge';
import { runQwenServe } from './run-qwen-serve.js';

// Records stdout 'error' listener counts at every boot write: the guard must
// be installed BEFORE the first stdout write, so moving it below the write
// turns the first recorded count red. This pins ordering in a fresh module
// registry — run-qwen-serve.test.ts cannot, because the guard's module-level
// once-flag means only the first boot in a registry ever attaches.
//
// 日本語
// 起動時の stdout 書き込みのたびに、stdout の 'error' リスナー数を記録する。ガードは最初の stdout 書き込みより
// 「前に」インストールされなければならないので、それを書き込みの後ろに移すと最初に記録された数が不一致（テスト失敗）になる。
// このテストは新しいモジュールレジストリ上で順序を固定する。run-qwen-serve.test.ts ではそれができない。
// ガードのモジュールレベルの一度きりフラグ（once-flag）により、1 つのレジストリでは最初の起動だけがリスナーを付けるため。
// 【補足】このファイルの役割: runQwenServe()（packages/cli/src/serve/run-qwen-serve.ts）が、
// 読み手が消えたパイプへの書き込みで発生する EPIPE をプロセスクラッシュにしないためのガード
// （stdout/stderr の 'error' リスナー）を、最初の出力より前に取り付けることを検証する。
// writeStdoutLine（packages/cli/src/utils/stdioHelpers.ts）をラップしたモックで、各書き込み時点の
// リスナー数を counts に蓄える。
const counts = vi.hoisted(() => [] as number[]);

vi.mock('../utils/stdioHelpers.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../utils/stdioHelpers.js')>();
  return {
    ...actual,
    writeStdoutLine: (
      ...args: Parameters<typeof actual.writeStdoutLine>
    ): ReturnType<typeof actual.writeStdoutLine> => {
      counts.push(process.stdout.listenerCount('error'));
      return actual.writeStdoutLine(...args);
    },
  };
});

describe('serve broken-pipe guard install order', () => {
  it('attaches the stdout/stderr EPIPE guard before the first stdout write', async () => {
    // A listen-only boot: the deferred runtime never creates a bridge here.
    // 待ち受けのみの起動: 遅延ランタイムなので、ここでは ACP ブリッジは一切作られない。
    // 【補足】deferRuntimeUntilFirstHealth により、最初の /health 要求まで ACP 子プロセス用のブリッジを作らない。
    // 万一作られたらテストを失敗させるため createAcpSessionBridge を例外を投げるスパイに差し替えている。
    // resolveOnListen: true で HTTP サーバーが listen した時点で runQwenServe() が解決する。
    vi.spyOn(acpBridge, 'createAcpSessionBridge').mockImplementation(() => {
      throw new Error('bridge must not be created during a listen-only boot');
    });
    const tmp = fs.realpathSync(
      fs.mkdtempSync(path.join(os.tmpdir(), 'qws-broken-pipe-')),
    );
    const stdoutBefore = process.stdout.listenerCount('error');
    const stderrBefore = process.stderr.listenerCount('error');
    const handle = await runQwenServe(
      {
        port: 0,
        hostname: '127.0.0.1',
        mode: 'http-bridge',
        workspace: tmp,
        serveWebShell: false,
      },
      {
        resolveOnListen: true,
        deferRuntimeUntilFirstHealth: true,
        runtimeStartupTimeoutMs: 0,
      },
    );
    // 【補足】検証内容: (1) 少なくとも 1 回は stdout に書き込まれた、(2) どの書き込み時点でも
    // リスナーは起動前 +1 になっていた（＝最初の書き込みより前にガード装着済み）、
    // (3) stdout/stderr ともにガードがちょうど 1 つずつ追加されている（重複装着なし）。
    try {
      expect(counts.length).toBeGreaterThan(0);
      for (const count of counts) {
        expect(count).toBe(stdoutBefore + 1);
      }
      expect(process.stdout.listenerCount('error')).toBe(stdoutBefore + 1);
      expect(process.stderr.listenerCount('error')).toBe(stderrBefore + 1);
    } finally {
      await handle.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
