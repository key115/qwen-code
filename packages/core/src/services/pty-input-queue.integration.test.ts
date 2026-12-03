/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: pty-input-queue.ts の getPtyInputQueueBytes() を、モックではなく
// 実際のネイティブ PTY（node-pty）で動かして検証する結合テスト。
// 単体テスト（pty-input-queue.test.ts）は内部フィールドの「形」を手作りしているだけなので、
// node-pty の実装が本当にその形をしているか（バージョンアップで変わっていないか）をここで確かめる。
// Windows では POSIX 用の起動コマンドが使えないためスキップする。

import { describe, expect, it } from 'vitest';
import { loadPty, type PtyProcess } from '../utils/getPty.js';
import {
  getPtyInputQueueBytes,
  type PtyInputQueueInternals,
} from './pty-input-queue.js';

describe('native PTY input queue', () => {
  // 【補足】手順:
  //   1. 入力を一切読まない子プロセス（sleep）を PTY 上で起動する
  //   2. 書き込み前は滞留 0 バイトであることを確認
  //   3. 512KiB を書き込み、カーネルのバッファに入りきらない分が node-pty の
  //      書き込みキューに残る → 滞留バイト数が正の数値として取れることを確認
  //   4. finally で必ずプロセスを強制終了し、終了を待ってからテストを終える（リーク防止）
  it.skipIf(process.platform === 'win32')(
    'measures pending bytes on a real POSIX backend',
    async (context) => {
      const { impl } = await loadPty();
      // 【補足】ネイティブモジュールが読み込めない環境（ビルド未済など）ではテスト自体をスキップする。
      if (impl === null) {
        context.skip();
        return;
      }

      // A sleeping process never consumes input; exec keeps cleanup to one PID.
      // sleep するプロセスは入力を読まない。exec を使うことで sh を sleep に置き換え、
      // 後始末（kill）の対象を 1 つのプロセス ID だけにしている。
      const pty = impl.module.spawn('/bin/sh', ['-c', 'exec sleep 60'], {
        name: 'xterm-256color',
        cols: 80,
        rows: 24,
        cwd: process.cwd(),
        env: process.env,
      }) as PtyProcess & PtyInputQueueInternals & { write(data: Buffer): void };
      const exited = new Promise<void>((resolve) => {
        pty.onExit(() => resolve());
      });
      // 【補足】出力を読み捨てるリスナー。出力側が詰まって子プロセスが止まるのを防ぐ。
      pty.onData(() => {});

      try {
        expect(getPtyInputQueueBytes(pty)).toBe(0);
        pty.write(Buffer.alloc(512 * 1024, 'x'));
        const pendingBytes = getPtyInputQueueBytes(pty);
        expect(typeof pendingBytes).toBe('number');
        expect(pendingBytes).toBeGreaterThan(0);
      } finally {
        pty.kill('SIGKILL');
        await exited;
      }
    },
  );
});
