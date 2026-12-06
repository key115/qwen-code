/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { execFile, spawn } from 'node:child_process';
import { once } from 'node:events';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import lockfile from 'proper-lockfile';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  appendShellHistoryFile,
  readShellHistoryFile,
} from './shell-history-file.js';

// 【補足】このファイルの役割: shell-history-file.ts（シェルモードのコマンド履歴ファイルの読み書き）の単体テスト。
// 履歴ファイルは TUI（packages/cli/src/ui/hooks/useShellHistory.ts）と Web Shell 側
// （packages/cli/src/serve/workspace-input-history.ts）の複数プロセスから同時に追記されうるため、
// proper-lockfile によるファイルロック（`<path>.lock` ディレクトリ）で排他制御している。
// テストは実ファイル・実プロセスを使い、形式の互換性、パーミッション、並行追記、
// ロック待ち中の再読込、古い（stale）ロックの回収、重複排除、件数上限を検証する。

// 【補足】promisify はコールバック形式の関数を Promise を返す関数に変換する（await できるようにする）。
const execFileAsync = promisify(execFile);

describe('shell-history-file', () => {
  let scratch: string;
  let historyPath: string;

  beforeEach(async () => {
    scratch = await fs.mkdtemp(path.join(os.tmpdir(), 'qwen-shell-history-'));
    historyPath = path.join(scratch, 'shell_history');
  });

  afterEach(async () => {
    await fs.rm(scratch, { recursive: true, force: true });
  });

  // 【補足】現在の形式（古い順の JSON 配列）を読み、追記後も同じ形式で書き戻すこと。
  it('round-trips the TUI oldest-first JSON format', async () => {
    await fs.writeFile(historyPath, JSON.stringify(['ls', 'git status']));
    expect(await readShellHistoryFile(historyPath)).toEqual([
      'ls',
      'git status',
    ]);
    expect(await appendShellHistoryFile(historyPath, 'npm test')).toEqual([
      'ls',
      'git status',
      'npm test',
    ]);
    expect(JSON.parse(await fs.readFile(historyPath, 'utf8'))).toEqual([
      'ls',
      'git status',
      'npm test',
    ]);
  });

  // 【補足】旧形式（1 行 1 コマンドのテキスト）も読めること。行末のバックスラッシュが奇数個なら
  // 行継続とみなして次の行と連結する。追記後も旧データが失われないこと。
  it('preserves legacy line-based history and odd-backslash continuations', async () => {
    const original = 'echo start\nprintf "a\\\nb"\n';
    await fs.writeFile(historyPath, original);
    expect(await readShellHistoryFile(historyPath)).toEqual([
      'echo start',
      'printf "a b"',
    ]);
    await appendShellHistoryFile(historyPath, 'npm test');
    expect(await readShellHistoryFile(historyPath)).toEqual([
      'echo start',
      'printf "a b"',
      'npm test',
    ]);
  });

  // 【補足】履歴にはパスワードなどの機密を含むコマンドが残りうるため、追記時にファイルの
  // パーミッションを所有者のみ（0o600）に絞ること（Windows はパーミッションビットが無いので除外）。
  it('keeps or tightens history permissions to owner-only', async () => {
    await fs.writeFile(historyPath, JSON.stringify(['old']), { mode: 0o644 });
    await appendShellHistoryFile(historyPath, 'new');
    if (process.platform !== 'win32') {
      expect((await fs.stat(historyPath)).mode & 0o777).toBe(0o600);
    }
    const content = await fs.readFile(historyPath, 'utf8');
    expect(content).toContain('"old"');
    expect(content).toContain('"new"');
  });

  // 【補足】40 個の独立した Node.js プロセスから同時に追記しても、ロックによって 1 件も失われないこと。
  // 子プロセスは `node --input-type=module -e <script>` でテスト対象モジュールを直接 import して実行する。
  it('retains every append across real independent processes', async () => {
    const moduleUrl = pathToFileURL(
      path.resolve('src/utils/shell-history-file.ts'),
    ).href;
    const childScript = `
      const { appendShellHistoryFile } = await import(${JSON.stringify(moduleUrl)});
      const historyPath = process.argv[1];
      const entry = process.argv[2];
      await appendShellHistoryFile(historyPath, entry);
    `;
    await Promise.all(
      Array.from({ length: 40 }, (_, index) =>
        execFileAsync(
          process.execPath,
          [
            '--input-type=module',
            '-e',
            childScript,
            historyPath,
            `child-${String(index).padStart(2, '0')}`,
          ],
          { timeout: 10_000 },
        ),
      ),
    );

    const entries = await readShellHistoryFile(historyPath);
    expect(entries).toHaveLength(40);
    expect(new Set(entries)).toEqual(
      new Set(
        Array.from(
          { length: 40 },
          (_, index) => `child-${String(index).padStart(2, '0')}`,
        ),
      ),
    );
  }, 20_000);

  // 【補足】手順:
  //   1. テスト側で先にロックを取得し、追記処理を待たせる
  //   2. 待機中もイベントループを塞がない（setInterval の ticks が進む）ことを確認する
  //   3. 待機中に別の書き込み手（TUI）がファイルを置き換える
  //   4. ロック解放後、追記処理はファイルを読み直してから書くので、置き換え後の内容に追記されること
  it('yields while contending for the lock and rereads before writing', async () => {
    const release = await lockfile.lock(historyPath, {
      realpath: false,
      stale: 10_000,
    });
    let ticks = 0;
    const timer = setInterval(() => ticks++, 5);
    const pending = appendShellHistoryFile(historyPath, 'from-web-shell');
    try {
      await new Promise<void>((resolve) => setTimeout(resolve, 50));
      expect(ticks).toBeGreaterThan(0);

      // A different producer replaced its state while this append waited.
      //
      // 日本語
      // 追記を待っている間に、別の書き込み側が状態を置き換えた。
      await fs.writeFile(historyPath, JSON.stringify(['from-tui']));
      await release();
      await pending;
      expect(await readShellHistoryFile(historyPath)).toEqual([
        'from-tui',
        'from-web-shell',
      ]);
    } finally {
      clearInterval(timer);
      await release().catch(() => {});
    }
  });

  // 【補足】更新時刻が古い（stale 判定の 10 秒より前）ロックディレクトリは、
  // 前回プロセスのクラッシュの残骸とみなして回収し、追記できること。
  it('reclaims a genuinely stale lock directory', async () => {
    const lockDir = `${historyPath}.lock`;
    await fs.mkdir(lockDir, { recursive: true });
    const staleTime = new Date(Date.now() - 11_000);
    await fs.utimes(lockDir, staleTime, staleTime);

    await appendShellHistoryFile(historyPath, 'recovered');
    expect(await readShellHistoryFile(historyPath)).toEqual(['recovered']);
  });

  // 【補足】実際にロックを保持した子プロセスを SIGKILL で強制終了させ、ロックが残った状態を作る。
  // その後の追記は、ロックが stale になるまで（約 10 秒）待ってから回収して成功すること、
  // 完了後にロックディレクトリが消えていることを確認する。
  // holder は IPC（process.send）で「ロック取得済み」を通知し、それより先に終了したら earlyFailure で失敗させる。
  it('recovers a new append after a crashed writer becomes stale', async () => {
    await fs.writeFile(historyPath, JSON.stringify(['seed']));
    const holderProgram = `
      import lockfile from 'proper-lockfile';
      await lockfile.lock(process.argv.at(-1), {
        realpath: false,
        stale: 10_000,
        retries: 0,
        onCompromised: () => {},
      });
      process.send('locked');
      setInterval(() => {}, 60_000);
    `;
    const holder = spawn(
      process.execPath,
      ['--input-type=module', '--eval', holderProgram, historyPath],
      { stdio: ['ignore', 'pipe', 'pipe', 'ipc'] },
    );
    try {
      const errorChunks: Buffer[] = [];
      holder.stderr?.on('data', (chunk: Buffer) => errorChunks.push(chunk));
      const holderExit = once(holder, 'exit');
      const earlyFailure = holderExit.then(([code, signal]) => {
        throw new Error(
          `holder exited before locking (${code}/${signal}): ${Buffer.concat(errorChunks)}`,
        );
      });
      await Promise.race([once(holder, 'message'), earlyFailure]);
      holder.kill('SIGKILL');
      const [code, signal] = await holderExit;
      if (process.platform === 'win32') {
        expect(code !== 0 || signal !== null).toBe(true);
      } else {
        expect(signal).toBe('SIGKILL');
      }
      expect((await fs.stat(`${historyPath}.lock`)).isDirectory()).toBe(true);

      const started = performance.now();
      await appendShellHistoryFile(historyPath, 'after-stale');
      const elapsed = performance.now() - started;
      expect(elapsed).toBeGreaterThan(8_000);
      expect(elapsed).toBeLessThan(20_000);
      expect(await readShellHistoryFile(historyPath)).toEqual([
        'seed',
        'after-stale',
      ]);
      await expect(fs.stat(`${historyPath}.lock`)).rejects.toMatchObject({
        code: 'ENOENT',
      });
    } finally {
      if (!holder.killed) holder.kill('SIGKILL');
    }
  }, 20_000);

  // 【補足】既にあるコマンドを再実行したら、重複させずに最新位置（末尾）へ移動すること。
  it('moves a repeated command to the newest position without duplicates', async () => {
    await fs.writeFile(
      historyPath,
      JSON.stringify(['first', 'middle', 'last']),
    );
    await appendShellHistoryFile(historyPath, 'first');
    expect(await readShellHistoryFile(historyPath)).toEqual([
      'middle',
      'last',
      'first',
    ]);
    expect(await fs.readFile(historyPath, 'utf8')).toContain('"last"');
  });

  // 【補足】履歴は最大 100 件。超えた分は古い方から捨てられ、ファイルは 2 スペース字下げの JSON で保存されること。
  it('caps real file appends at the shared history limit', async () => {
    await fs.writeFile(
      historyPath,
      JSON.stringify(
        Array.from({ length: 120 }, (_, index) => `command-${index}`),
      ),
    );
    const bounded = await appendShellHistoryFile(historyPath, 'latest');
    expect(bounded).toHaveLength(100);
    expect(bounded[0]).toBe('command-21');
    expect(bounded.at(-1)).toBe('latest');
    expect(await fs.readFile(historyPath, 'utf8')).toBe(
      JSON.stringify(bounded, null, 2),
    );
  });
});
