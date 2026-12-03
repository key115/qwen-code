/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { InteractiveSession } from './interactive-session.js';

// 【補足】このファイルの役割:
// テスト用ドライバー InteractiveSession（./interactive-session.ts）自体の動作を確かめるテスト。
// 本物の CLI ではなく、`node -e "<小さなスクリプト>"` をスタブ（stub: 代役）として options.command で起動し、
// 決まった文字列や ANSI エスケープを出力させる。そのうえで screen()/viewport()/viewportCells()/resize()/
// close() が「ユーザーに見える画面」を正しく再現・操作できるかを検証する。
// スタブはどれも最初に 'Type your message' を出力する（start() がこの文字列を起動完了の目印として待つため）。
// また `setInterval(() => {}, 1000)` で、テストが close() するまでプロセスが終了しないようにしている。

describe('InteractiveSession visible evidence', () => {
  let session: InteractiveSession | undefined;

  // 【補足】vi.stubEnv で書き換えた環境変数は vi.unstubAllEnvs() で元に戻す。
  afterEach(async () => {
    try {
      await session?.close();
    } finally {
      session = undefined;
      vi.unstubAllEnvs();
    }
  });

  // 【補足】5 行の端末に 10 行出力させ、最初の行 SCROLLBACK_ONLY を画面外（スクロールバック）へ押し出す。
  // screen() はスクロールバック込みなので含み、viewport() は見えている 5 行だけなので含まないこと、
  // そして output() は ANSI の色コード（\x1b[31m = 赤）を加工せず保持していることを確認する。
  it('distinguishes visible rows from scrollback and preserves raw ANSI', async () => {
    session = await InteractiveSession.start({
      rows: 5,
      cols: 30,
      command: {
        bin: process.execPath,
        args: [
          '-e',
          `console.log('SCROLLBACK_ONLY');
for (let i = 0; i < 8; i++) console.log('line ' + i);
console.log('\\x1b[31mType your message\\x1b[0m');
setInterval(() => {}, 1000);`,
        ],
      },
    });
    await session.idle(300);
    expect(await session.screen()).toContain('SCROLLBACK_ONLY');
    const viewport = await session.viewport();
    expect(viewport).not.toContain('SCROLLBACK_ONLY');
    expect(viewport).toContain('Type your message');
    expect(viewport.split('\n')).toHaveLength(5);
    expect(session.output()).toContain('\x1b[31m');
  });

  // 【補足】resize() が子プロセス側の pty（子に resize イベントが届き、新しいサイズを出力する）と、
  // テスト側の xterm 画面（viewport の行数が変わる）の両方を変えることを確認する。
  it('resizes both the child PTY and the emulated viewport', async () => {
    session = await InteractiveSession.start({
      rows: 12,
      cols: 80,
      command: {
        bin: process.execPath,
        args: [
          '-e',
          `console.log('Type your message');
process.stdout.on('resize', () => {
  console.log('SIZE:' + process.stdout.columns + 'x' + process.stdout.rows);
});
setInterval(() => {}, 1000);`,
        ],
      },
    });
    session.resize(40, 6);
    await session.waitFor('SIZE:40x6', 5000);
    expect((await session.viewport()).split('\n')).toHaveLength(6);
    session.resize(80, 12);
    await session.waitFor('SIZE:80x12', 5000);
    expect((await session.viewport()).split('\n')).toHaveLength(12);
  });

  // 【補足】スタブは 2 行目先頭（\x1b[2;1H）に、RGB 色 #C52553 で 'C'、さらに dim（淡色）を加えて 'D'、
  // 属性をリセット（\x1b[0m）して 'R' を書く。viewportCells() がセルごとの文字・色・RGB 指定・dim を
  // 正しく取得できることを確認する（ステータスラインの色の検査などがこれに依存する）。
  it('captures visible RGB and dim attributes after pending writes are flushed', async () => {
    session = await InteractiveSession.start({
      cols: 30,
      rows: 5,
      command: {
        bin: process.execPath,
        args: [
          '-e',
          `console.log('Type your message');
process.stdout.write('\\x1b[2;1H\\x1b[38;2;197;37;83mC\\x1b[2mD\\x1b[0mR');
setInterval(() => {}, 1000);`,
        ],
      },
    });
    await session.idle(300);
    const rows = await session.viewportCells();
    expect(rows).toHaveLength(5);
    expect(rows[1].text).toBe('CDR');
    expect(rows[1].cells).toHaveLength(30);
    expect(rows[1].cells[0]).toEqual({
      text: 'C',
      fg: 0xc52553,
      rgb: true,
      dim: false,
    });
    expect(rows[1].cells[1]).toEqual({
      text: 'D',
      fg: 0xc52553,
      rgb: true,
      dim: true,
    });
    expect(rows[1].cells[2]).toMatchObject({
      text: 'R',
      rgb: false,
      dim: false,
    });
  });

  // 【補足】inheritEnv: false で起動すると親の環境変数（ここでは秘密を模した SENTINEL）が子に漏れないこと、
  // かつテストの env で QWEN_TUI_RENDERER を 'opentui' にしても、レンダラーマトリクスで固定された
  // 'ink' が優先されることを確認する（start() で e2eRendererEnv を最後に重ねている効果）。
  it('can isolate child configuration without losing the pinned renderer', async () => {
    vi.stubEnv('QWEN_E2E_PRIVATE_SENTINEL', 'must-not-leak');
    vi.stubEnv('QWEN_E2E_RENDERER', 'ink');
    session = await InteractiveSession.start({
      inheritEnv: false,
      env: { TERM: 'xterm-256color', QWEN_TUI_RENDERER: 'opentui' },
      command: {
        bin: process.execPath,
        args: [
          '-e',
          `console.log('Type your message');
console.log('PRIVATE:' + (process.env.QWEN_E2E_PRIVATE_SENTINEL ?? 'absent'));
console.log('RENDERER:' + process.env.QWEN_TUI_RENDERER);
setInterval(() => {}, 1000);`,
        ],
      },
    });
    await session.idle(300);
    expect(session.output()).toContain('PRIVATE:absent');
    expect(session.output()).toContain('RENDERER:ink');
    expect(session.output()).not.toContain('must-not-leak');
  });

  // 【補足】全角文字（甲乙）と絵文字（🙂）はそれぞれ 2 セル幅。1 列目から書くと 6 セル使うので、
  // 7 列目（\x1b[2;7H）に書いた _DONE がすき間なく続くはず。Unicode 11 の幅表が有効でないと
  // 絵文字が 1 セル扱いになり、表示がずれてこの検査が失敗する。
  it('uses modern emoji widths for explicitly positioned terminal cells', async () => {
    session = await InteractiveSession.start({
      command: {
        bin: process.execPath,
        args: [
          '-e',
          `console.log('Type your message');
process.stdout.write('\\x1b[2;1H甲乙🙂\\x1b[2;7H_DONE');
setInterval(() => {}, 1000);`,
        ],
      },
    });
    await session.idle(300);
    expect(await session.viewport()).toContain('甲乙🙂_DONE');
  });

  // 【補足】代替画面（alternate screen、\x1b[?1049h。全画面 TUI が使う別バッファ）の 60 列目に文字を書いた後、
  // 端末を 40 列に狭める。xterm は内部的に画面外の列のデータを保持し続けることがあるが、viewport() は
  // 端末幅（cols）までしか読まないので、見えなくなった OFFSCREEN を含めないことを確認する。
  it('excludes retained offscreen columns after narrowing the alternate screen', async () => {
    session = await InteractiveSession.start({
      cols: 100,
      rows: 12,
      command: {
        bin: process.execPath,
        args: [
          '-e',
          `console.log('Type your message');
process.stdout.write('\\x1b[?1049h\\x1b[1;1HVISIBLE\\x1b[1;60HOFFSCREEN');
setInterval(() => {}, 1000);`,
        ],
      },
    });
    await session.idle(300);
    expect(await session.viewport()).toContain('OFFSCREEN');
    session.resize(40, 12);
    await session.idle(300);
    expect(await session.viewport()).toContain('VISIBLE');
    expect(await session.viewport()).not.toContain('OFFSCREEN');
  });

  // 【補足】close() が子プロセスの終了処理（後片付けの書き込み）完了まで待つことを確認する。
  // スタブは SIGHUP を受けてから delay ミリ秒後にファイルを書いて終了する。150ms と、製品の
  // クリーンアップ猶予 5 秒を超える 5100ms の 2 パターンで試す（close() は最大 10 秒待つ）。
  // これが無いと、テストの後片付けで作業ディレクトリを消した後に子プロセスが書き込み、失敗やゴミが残る。
  // `.each([...])` と '%i' で、値ごとにテストを生成しテスト名に数値を埋め込む。
  it.skipIf(process.platform === 'win32').each([150, 5_100])(
    'waits for the child to finish writing after %i ms before removing its directory',
    async (delay) => {
      const scratch = mkdtempSync(join(tmpdir(), 'qwen-pty-close-'));
      const marker = join(scratch, 'exited.txt');
      try {
        session = await InteractiveSession.start({
          command: {
            bin: process.execPath,
            args: [
              '-e',
              `process.on('SIGHUP', () => setTimeout(() => {
  require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'finished');
  process.exit(0);
}, ${delay}));
console.log('Type your message');
setInterval(() => {}, 1000);`,
            ],
          },
        });
        await session.close();
        expect(readFileSync(marker, 'utf8')).toBe('finished');
        expect(session.exitResult()?.exitCode).toBe(0);
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
    },
  );

  // 【補足】SIGHUP を無視するスタブとその子プロセス（孫）を起動し、close() の強制終了経路を検証する:
  // 1. 通常の kill（SIGHUP）では終わらないので、猶予時間後にプロセスグループごと SIGKILL される。
  // 2. close() は「猶予時間超過」のエラーで reject し（強制終了したことをテスト失敗として報告する）、
  //    全体で 20 秒未満に収まる。終了シグナルは 9（SIGKILL）。
  // 3. スタブも孫プロセスも、2 秒以内に存在しなくなる（process.kill(pid, 0) は生存確認だけを行う）。
  // スタブは IPC で孫の起動完了を受け取ってから PID をファイルに書き、'Type your message' を出力する。
  it.skipIf(process.platform === 'win32')(
    'reaps a HUP-ignoring PTY group and still reports the forced cleanup',
    async () => {
      const scratch = mkdtempSync(join(tmpdir(), 'qwen-pty-close-'));
      const pidFile = join(scratch, 'pids.json');
      let pids: number[] = [];
      try {
        session = await InteractiveSession.start({
          inheritEnv: false,
          command: {
            bin: process.execPath,
            args: [
              '-e',
              `process.on('SIGHUP', () => {});
const child = require('node:child_process').spawn(process.execPath, ['-e',
  "process.on('SIGHUP', () => {}); process.send('ready'); setInterval(() => {}, 1000);"
], { stdio: ['ignore', 'ignore', 'ignore', 'ipc'] });
child.once('message', () => {
  require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, JSON.stringify([process.pid, child.pid]));
  console.log('Type your message');
});
setInterval(() => {}, 1000);`,
            ],
          },
        });
        pids = JSON.parse(readFileSync(pidFile, 'utf8')) as number[];
        const started = Date.now();
        await expect(session.close()).rejects.toThrow(
          'PTY exceeded its close grace period',
        );
        expect(Date.now() - started).toBeLessThan(20_000);
        expect(session.exitResult()?.signal).toBe(9);
        for (const pid of pids) {
          await expect
            .poll(
              () => {
                try {
                  process.kill(pid, 0);
                  return true;
                } catch {
                  return false;
                }
              },
              { timeout: 2_000 },
            )
            .toBe(false);
        }
      } finally {
        for (const pid of pids) {
          try {
            process.kill(pid, 'SIGKILL');
          } catch {
            // The assertions above, before this fallback, prove cleanup.
            // 後片付けできたことは、この保険の処理より前のアサーションで証明済み（ここでの失敗は無視してよい）。
          }
        }
        rmSync(scratch, { recursive: true, force: true });
      }
    },
  );
});
