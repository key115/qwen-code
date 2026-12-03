/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { mkdtemp, rm, rmdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it, vi } from 'vitest';
import {
  ENV_TERMINAL_PTY_BACKEND,
  spawnTerminalPtyProcess,
  type TerminalPtyProcess,
} from './terminalPtyProcess.js';

// 【補足】このファイルの役割: terminalPtyProcess.ts の「node-helper バックエンド」を実プロセスで動かす結合テスト。
// PTY（疑似端末, pseudo-terminal）は対話的なシェルやコマンドを端末として動かす仕組み。Windows や Bun では
// node-pty を直接読み込めない/不安定なため、別の Node プロセス（ヘルパー）に PTY を持たせ、JSON 行で
// やり取りする方式（node-helper）を使う。ENV_TERMINAL_PTY_BACKEND でこの方式を強制できる。
// 検証内容:
//   1. あるセッションを kill しても、並行する別セッション（sibling）は巻き込まれない
//   2. 最後のヘルパーを閉じた後、作業ディレクトリ（cwd）が解放され削除できる（Windows でのロック残り対策）
// モックは使わず、実際に process.execPath（現在の node 実行ファイル）を PTY 内で起動する。

// 【補足】現在の Node 実行ファイルで引数 args を PTY 内に起動するテスト用ヘルパー。
function spawnNodePty(args: string[], cwd = process.cwd()) {
  return spawnTerminalPtyProcess(process.execPath, args, {
    cwd,
    name: 'xterm',
    cols: 80,
    rows: 24,
    env: process.env as Record<string, string>,
  });
}

// 【補足】何も出力しない（setInterval で待ち続けるだけの）プロセスを 2 つ起動し、片方だけ kill する。
// process.kill(pid, 0) はシグナルを送らず「プロセスが存在するか」だけを調べるイディオムで、
// 存在しなければ例外を投げる。kill した側は消え、もう片方は生きていることを確認する。
it('stops a silent PTY without stopping a sibling session', async () => {
  vi.stubEnv(ENV_TERMINAL_PTY_BACKEND, 'node-helper');
  const sessions: TerminalPtyProcess[] = [];
  try {
    for (let i = 0; i < 2; i++) {
      sessions.push(await spawnNodePty(['-e', 'setInterval(() => {}, 60000)']));
    }
    const [silent, sibling] = sessions;
    await silent.kill();
    expect(() => process.kill(silent.pid, 0)).toThrow();
    expect(() => process.kill(sibling.pid, 0)).not.toThrow();
  } finally {
    vi.unstubAllEnvs();
    await Promise.all(sessions.map((pty) => pty.kill()));
  }
});

// 【補足】一時ディレクトリを cwd として node の REPL（-i）を 2 つ起動し、
// 1 つは `.exit` で自然終了、もう 1 つは kill する。最後に rmdir(cwd) が成功すれば、
// どのプロセスもディレクトリを掴んだままになっていない（Windows ではディレクトリ使用中だと削除できない）ことが分かる。
// NODE_REPL_HISTORY を空にするのは、REPL が履歴ファイルを書いて副作用を残さないようにするため。
it('releases the working directory when closing the remaining PTY helper', async () => {
  vi.stubEnv(ENV_TERMINAL_PTY_BACKEND, 'node-helper');
  const originalCwd = process.cwd();
  const cwd = await mkdtemp(path.join(os.tmpdir(), 'qwen-pty-'));
  const sessions: TerminalPtyProcess[] = [];
  vi.stubEnv('NODE_REPL_HISTORY', '');
  try {
    // ConPTY and the helper inherit the CLI's working directory.
    // ConPTY（Windows の疑似端末 API）とヘルパーは CLI の作業ディレクトリを引き継ぐ。
    // 【補足】そのため一時的に process.chdir(cwd) して「CLI 自身が cwd にいる」状況を再現している。
    process.chdir(cwd);
    for (let i = 0; i < 2; i++) {
      sessions.push(await spawnNodePty(['-i'], cwd));
    }
    process.chdir(originalCwd);
    const [live, second] = sessions;
    const secondExited = new Promise<void>((resolve) => {
      second.onExit(() => resolve());
    });
    // 【補足】REPL に `.exit` + Enter（\r）を送り、正常終了を待つ。
    await second.write('.exit\r');
    await secondExited;
    await live.kill();

    expect(() => process.kill(live.pid, 0)).toThrow();
    await rmdir(cwd);
  } finally {
    process.chdir(originalCwd);
    vi.unstubAllEnvs();
    await Promise.all(sessions.map((pty) => pty.kill()));
    await rm(cwd, { recursive: true, force: true });
  }
});
