/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Behavioural regression for the Bun PTY backend (bun-pty.ts).
 *
 * The suite runs under vitest/Node: the backend drives the pinned native
 * addon directly from a main-thread async `fs.read` pump, so its observable
 * contract — output streaming, writes, resize reaching the child's terminal,
 * kill/exit, pause hold, flow control, encoding, and the bounded-hold /
 * write-queue / admission resource limits — is exercised directly here. The Bun-leg round-trip through the real `getPty()` seam lives in
 * bun-pty.node-bun.test.ts.
 *
 * 日本語
 * Bun 用 PTY バックエンド（bun-pty.ts）の挙動に関する回帰テスト。
 *
 * このスイートは vitest/Node 上で動く: バックエンドはバージョン固定のネイティブアドオンを、メインスレッドの
 * 非同期 `fs.read` による汲み上げ（pump）で直接操作するので、その観測可能な契約 —— 出力のストリーミング、書き込み、
 * 子プロセスの端末に届く resize、kill/exit、一時停止中の保持、フロー制御、エンコーディング、そして
 * 上限付き保持／書き込みキュー／受け入れ数（admission）のリソース上限 —— をここで直接検証できる。
 * 本物の `getPty()` の継ぎ目を通した Bun 側の往復テストは bun-pty.node-bun.test.ts にある。
 *
 * 【補足】このファイルの役割: 実際に /bin/sh などの子プロセスを PTY 上で起動する統合寄りのテスト（POSIX のみ）。
 * 実行ランタイムは Node だが、bun-pty.ts の実装自体はランタイムに依存しない部分が大半なので、ここで挙動を網羅する。
 * 主な構成:
 * - describe('BunPtyProcess'): 出力・書き込み・環境変数・resize・kill・pause/resume など基本契約
 * - fd の寿命テスト: node:fs をモックで「捕捉モード」にし、読み書きのコールバックが返るタイミングをテストが決める
 * - リソース上限テスト: 保持バイト・書き込みキュー・同時稼働数の上限（processPtyBudget を一時的に小さくして検証）
 * 各テスト後に cleanupPtys()（bun-pty-test-utils.ts）で全 pty を kill し、予算カウンターが元に戻ることを確認する。
 */

import { spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { MAX_CONCURRENT_WEB_TERMINALS } from '../services/web-terminal-registry.js';
import { cleanupPtys, waitFor } from './bun-pty-test-utils.js';
import {
  getPtyBudgetStats,
  processPtyBudget,
  PtyLimitError,
  spawn,
} from './bun-pty.js';

// 【補足】fs.read / fs.write のコールバックの型（テスト内で捕捉したコールバックを呼ぶときに使う）。
type FsReadCallback = (
  err: NodeJS.ErrnoException | null,
  bytesRead: number,
  buffer: Buffer,
) => void;
type FsWriteCallback = (
  err: NodeJS.ErrnoException | null,
  written: number,
  buffer: Buffer,
) => void;

// The fd-lifetime tests decide exactly when an in-flight libuv op settles.
// node:fs is an ESM namespace (its exports cannot be redefined for
// vi.spyOn), so the module is mocked with a passthrough that captures read
// and write callbacks — and records closeSync — only while a test arms it.
//
// 日本語
// fd の寿命に関するテストは、実行中の libuv 操作（非同期 I/O）がいつ完了するかをテスト側で厳密に決める。
// node:fs は ESM の名前空間で（そのエクスポートは vi.spyOn のために再定義できない）、モジュールを素通しの
// モックに差し替えている。テストが「装填（arm）」している間だけ read と write のコールバックを捕捉し、
// closeSync を記録する。
// 【補足】armed が false の間は本物の fs.read / fs.write / closeSync にそのまま委譲するので、
// 他のテストは本物の I/O で動く。armed が true の間は、read/write のコールバックを reads/writes 配列へ保存して
// 即座には完了させず、テストが好きな順序で callback(err, bytes) を呼んで完了させる。
const fsCapture = vi.hoisted(() => ({
  armed: false,
  reads: [] as Array<{
    buffer: Buffer;
    callback: (err: NodeJS.ErrnoException | null, bytesRead: number) => void;
  }>,
  writes: [] as Array<{
    callback: (err: NodeJS.ErrnoException | null, written: number) => void;
  }>,
  closes: [] as number[],
}));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return {
    ...actual,
    read: (...args: unknown[]) => {
      const callback = args[args.length - 1];
      if (
        fsCapture.armed &&
        args.length === 6 &&
        typeof callback === 'function'
      ) {
        const buffer = args[1] as Buffer;
        fsCapture.reads.push({
          buffer,
          callback: (err, bytesRead) => {
            (callback as FsReadCallback)(err, bytesRead, buffer);
          },
        });
        return undefined;
      }
      return (actual.read as (...a: unknown[]) => unknown)(...args);
    },
    write: (...args: unknown[]) => {
      const callback = args[args.length - 1];
      if (fsCapture.armed && typeof callback === 'function') {
        fsCapture.writes.push({
          callback: (err, written) => {
            (callback as FsWriteCallback)(err, written, Buffer.alloc(0));
          },
        });
        return undefined;
      }
      return (actual.write as (...a: unknown[]) => unknown)(...args);
    },
    closeSync: (fd: number) => {
      if (fsCapture.armed) fsCapture.closes.push(fd);
      actual.closeSync(fd);
    },
  };
});

// 【補足】POSIX（Linux / macOS）でのみ実行する。Windows は bun-pty.ts 自体が未対応（ConPTY 未検証）。
const POSIX = process.platform !== 'win32';

// The OS pty driver occasionally inserts an extra CR before LF (a plain
// `script(1)` probe reproduces it on macOS), so strict byte identity is not
// an available oracle for a stream read through the master. Collapse runs of
// CR before LF; line content, order, duplication and loss still compare
// exactly.
//
// 日本語
// OS の pty ドライバーは LF の前に余分な CR を挿入することがある（macOS ではただの `script(1)` で再現する）。
// そのため、マスター側から読んだストリームについて厳密なバイト一致を判定基準（oracle）にはできない。
// LF の前の連続する CR を 1 つにまとめる。行の内容・順序・重複・欠落は引き続き厳密に比較される。
const withoutPtyCrJitter = (stream: string): string =>
  stream.replace(/\r+\n/g, '\r\n');

// 【補足】pty の内部プロパティ fd（マスター側のファイル記述子）を型を無視して取り出す。
// expectFdClosed は fstat が EBADF（不正な fd）で失敗すること＝fd が閉じられたことを確認する。
const fdOf = (pty: unknown): number => (pty as { fd: number }).fd;

const expectFdClosed = (pty: unknown): void => {
  try {
    fs.fstatSync(fdOf(pty));
    throw new Error('expected the master fd to be closed, but fstat succeeded');
  } catch (error) {
    expect((error as NodeJS.ErrnoException).code).toBe('EBADF');
  }
};

// 【補足】基本契約のテスト群。ownedSpawn で起動した pty は live 配列に登録され、afterEach の cleanupPtys で
// 必ず kill される。baseline はテスト開始時点の予算カウンター（前のテストの残りがあっても正しく比較するため）。
describe.skipIf(!POSIX)('BunPtyProcess', () => {
  const live: Array<ReturnType<typeof spawn>> = [];
  let baseline = getPtyBudgetStats();
  beforeEach(() => {
    baseline = getPtyBudgetStats();
  });
  const ownedSpawn: typeof spawn = (...args) => {
    const pty = spawn(...args);
    live.push(pty);
    return pty;
  };
  afterEach(() => cleanupPtys(live, baseline));

  it('streams child output through onData and reports the exit', async () => {
    const pty = ownedSpawn('/bin/sh', ['-c', 'echo BUN_PTY_ECHO_OK']);
    let output = '';
    const disposables = [pty.onData((data) => (output += data))];
    let exit: { exitCode: number; signal?: number } | undefined;
    disposables.push(pty.onExit((e) => (exit = e)));

    expect(await waitFor(() => output.includes('BUN_PTY_ECHO_OK'))).toBe(true);
    expect(await waitFor(() => exit !== undefined, 5_000)).toBe(true);
    expect(typeof pty.pid).toBe('number');
    expect(pty.pid).toBeGreaterThan(0);
    for (const dispose of disposables) dispose.dispose();
  }, 20_000);

  it('forwards writes to the child', async () => {
    const pty = ownedSpawn('/bin/sh', []);
    let output = '';
    pty.onData((data) => (output += data));
    await waitFor(() => output.length > 0);
    pty.write('echo $((21+21))\n');
    expect(await waitFor(() => output.includes('42'))).toBe(true);
    pty.kill();
  }, 20_000);

  // 【補足】tmux / screen などの端末固有の環境変数（TMUX, STY, COLUMNS, LINES など）は、
  // env を省略した場合と process.env そのものを渡した場合だけ子から消される（@lydell/node-pty と同じ挙動）。
  // コピー（{ ...process.env }）を渡した場合は呼び出し側の意図とみなしてそのまま渡す。
  // TERM は name オプション、PWD は cwd オプションの値になることも確認する。
  it('sanitizes the inherited environment only when it comes from process.env', async () => {
    const keys = [
      'TMUX',
      'TMUX_PANE',
      'STY',
      'WINDOW',
      'WINDOWID',
      'TERMCAP',
      'COLUMNS',
      'LINES',
    ] as const;
    const original = new Map(keys.map((key) => [key, process.env[key]]));
    for (const key of keys) process.env[key] = `QWEN_SENTINEL_${key}`;
    const command =
      'printf "ENV=[%s|%s|%s|%s|%s|%s|%s|%s] TERM=[%s] PWD=[%s]" "$TMUX" "$TMUX_PANE" "$STY" "$WINDOW" "$WINDOWID" "$TERMCAP" "$COLUMNS" "$LINES" "$TERM" "$PWD"';
    const check = async (
      env: typeof process.env | undefined,
      expected: string,
    ) => {
      const pty = ownedSpawn('/bin/sh', ['-c', command], {
        ...(env === undefined ? {} : { env }),
        cwd: '/',
        name: 'xterm-qwen-sentinel',
      });
      let output = '';
      pty.onData((data) => (output += data));
      expect(await waitFor(() => output.includes(expected), 5000)).toBe(true);
      expect(output).toContain('TERM=[xterm-qwen-sentinel] PWD=[/]');
    };
    try {
      await check(undefined, 'ENV=[|||||||]');
      // Reference identity, not a spread copy, must exercise this branch.
      // 日本語: この分岐を通すには、スプレッドによるコピーではなく参照が同一であること（=== process.env）が必要。
      await check(process.env, 'ENV=[|||||||]');
      await check(
        { ...process.env },
        'ENV=[' + keys.map((key) => process.env[key]).join('|') + ']',
      );
    } finally {
      for (const key of keys) {
        const value = original.get(key);
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  }, 20_000);

  it('passes spawn-time geometry and cwd to the child before any resize', async () => {
    // Root differs from this test process cwd and has a stable physical path.
    // 日本語: ルート（/）はこのテストプロセスの cwd とは異なり、物理パスも安定している。
    // 【補足】pwd -P はシンボリックリンクを解決した物理パスを出力する。
    expect(process.cwd()).not.toBe('/');
    const pty = ownedSpawn('/bin/sh', ['-c', 'stty size; pwd -P'], {
      cols: 103,
      rows: 37,
      cwd: '/',
    });
    let output = '';
    pty.onData((data) => (output += data));
    expect(await waitFor(() => output.includes('37 103\r\n/\r\n'), 5000)).toBe(
      true,
    );
    expect(pty.cols).toBe(103);
    expect(pty.rows).toBe(37);
  });

  it('resizes the terminal the child observes', async () => {
    const pty = ownedSpawn('/bin/sh', []);
    let output = '';
    pty.onData((data) => (output += data));
    await waitFor(() => output.length > 0);

    pty.resize(100, 40);
    expect(pty.cols).toBe(100);
    expect(pty.rows).toBe(40);
    pty.write('stty size\n');
    // stty prints "<rows> <cols>". （stty は "<行数> <列数>" の順で出力する）
    expect(await waitFor(() => output.includes('40 100'))).toBe(true);
    expect(() => pty.resize(0, 10)).toThrow(/positive cols and rows/);
    pty.kill();
  }, 20_000);

  it('delivers the exit event after kill and reaps the child', async () => {
    const pty = ownedSpawn('/bin/sh', ['-c', 'echo READY; read x']);
    let output = '';
    pty.onData((data) => (output += data));
    expect(await waitFor(() => output.includes('READY'))).toBe(true);

    let exit: { exitCode: number; signal?: number } | undefined;
    pty.onExit((e) => (exit = e));
    pty.kill('SIGHUP');

    expect(await waitFor(() => exit !== undefined, 5_000)).toBe(true);
    expect(exit!.signal).toBe(1);
  }, 20_000);

  // 【補足】onExit の 1 番目の購読者が例外を投げても、'error' に診断を通知したうえで 2 番目の購読者へ終了が届き、
  // fd も閉じられること（本物の子プロセスの終了で確認）。'error' 購読者自身が例外を投げても止まらない。
  it('reports a throwing exit listener and continues delivery after a real child exit', async () => {
    const baseline = getPtyBudgetStats();
    const live = [ownedSpawn('/bin/sh', ['-c', 'exit 0'])];
    try {
      const pty = live[0]!;
      const first = vi.fn(() => {
        throw new Error('native exit listener boom');
      });
      const diagnostic = vi.fn((error: Error) => {
        throw error;
      });
      const second = vi.fn();
      pty.onExit(first);
      pty.on('error', diagnostic);
      pty.onExit(second);

      expect(await waitFor(() => second.mock.calls.length > 0, 5_000)).toBe(
        true,
      );
      expect(first).toHaveBeenCalledExactlyOnceWith({
        exitCode: 0,
        signal: 0,
      });
      expect(second).toHaveBeenCalledExactlyOnceWith({
        exitCode: 0,
        signal: 0,
      });
      expect(diagnostic).toHaveBeenCalledTimes(1);
      expect(diagnostic.mock.calls[0]![0].message).toBe(
        'pty exit listener threw: native exit listener boom',
      );
      expectFdClosed(pty);
    } finally {
      await cleanupPtys(live, baseline);
    }
  });

  // 【補足】pause() 中は子の出力を onData へ配送せず保持し、resume() で配送が再開されること。
  it('resumes output after pause/resume', async () => {
    const pty = ownedSpawn('/bin/sh', []);
    let output = '';
    pty.onData((data) => (output += data));
    await waitFor(() => output.length > 0);

    pty.pause();
    pty.write('echo PAUSED_MARKER_7\n');
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(output).not.toContain('PAUSED_MARKER_7');

    pty.resume();
    expect(await waitFor(() => output.includes('PAUSED_MARKER_7'))).toBe(true);
    pty.kill();
  }, 20_000);

  // 【補足】一時停止中に子が終了した場合: onExit はちょうど 1 回届き（exitCode 7）、fd は閉じられる。
  // 一時停止中の出力（TAIL_AFTER_PAUSE）は配送されない（保持ごと破棄）。これは本家ラッパーと同じ挙動。
  it('delivers exit exactly once and closes the fd when the child exits while paused', async () => {
    const baseline = getPtyBudgetStats();
    const live = [
      ownedSpawn('/bin/sh', [
        '-c',
        'echo READY; read x; echo TAIL_AFTER_PAUSE; exit 7',
      ]),
    ];
    try {
      const pty = live[0]!;
      let output = '';
      pty.onData((data) => (output += data));
      let exits = 0;
      let exit: { exitCode: number; signal?: number } | undefined;
      pty.onExit((e) => {
        exits += 1;
        exit = e;
      });

      expect(await waitFor(() => output.includes('READY'), 5_000)).toBe(true);
      pty.pause();
      pty.write('go\n');

      expect(await waitFor(() => exits > 0, 5_000)).toBe(true);
      await new Promise((r) => setTimeout(r, 200));
      expect(exits).toBe(1);
      expect(exit!.exitCode).toBe(7);
      // Wrapper parity: a paused consumer receives no data, not even the tail.
      // 日本語: ラッパーと同じ挙動: 一時停止中の利用側には、末尾の出力も含めて一切データが届かない。
      expect(output).not.toContain('TAIL_AFTER_PAUSE');
      expectFdClosed(pty);
    } finally {
      await cleanupPtys(live, baseline);
    }
  }, 20_000);

  // 【補足】一時停止中に大量出力（3 MB）があっても、保持上限に余裕があれば読み取りを続けるので、
  // 子の終了を検出でき onExit がちょうど 1 回届くこと（macOS では読み取りを続けないと終了が観測できないため）。
  it('keeps exit detection while paused output floods past 3 MB', async () => {
    // The raw flood is 3 MB and reaches the master as ~4.5 MB (ONLCR), so the
    // hold cap is sized explicitly to keep the reads going: a parked pump
    // would leave the child blocked on write instead of exiting.
    // 日本語: 生の出力は 3 MB だが、マスター側には約 4.5 MB で届く（ONLCR: LF を CRLF に変換する端末設定のため）。
    // そこで保持上限を明示的に大きくして読み取りを続けさせる: 汲み上げが駐車してしまうと、子は終了せずに write でブロックしたままになる。
    const pty = ownedSpawn(
      '/bin/sh',
      ['-c', 'yes X | head -c 3000000; exit 0'],
      {
        limits: { pausedHoldBytes: 16 * 1024 * 1024 },
      },
    );
    pty.pause();
    let exits = 0;
    pty.onExit(() => {
      exits += 1;
    });

    expect(await waitFor(() => exits > 0, 10_000)).toBe(true);
    await new Promise((r) => setTimeout(r, 200));
    expect(exits).toBe(1);
    expectFdClosed(pty);
  }, 30_000);

  // 【補足】大量出力中に pause()/resume() を間を空けずに 500 回切り替えても、2 万行の出力が欠落・重複・順序入れ替わりなく届くこと。
  it('delivers the full stream across rapid no-gap pause/resume toggles', async () => {
    const LINES = 20_000;
    const pty = ownedSpawn('/bin/sh', [
      '-c',
      `awk 'BEGIN{for(i=0;i<${LINES};i++)print "LINE " i}'; sleep 30`,
    ]);
    let output = '';
    pty.onData((data) => (output += data));

    // Toggle while the flood is actively streaming, with no gap between
    // pause and resume, so resume() lands while a master-fd read is still in
    // flight — the exact shape of the shared-read-buffer race.
    // 日本語: 大量出力がストリーミング中のときに、pause と resume の間を空けずに切り替える。そうすると
    // マスター fd の読み取りがまだ実行中のときに resume() が呼ばれる —— これがまさに「共有の読み取りバッファの競合」の形である。
    // 【補足】読み取りバッファは pty ごとに 1 つを使い回すため、実行中の読み取りが書き込む前に別の処理が同じバッファを触ると壊れる。
    expect(await waitFor(() => output.length > 0)).toBe(true);
    for (let i = 0; i < 500; i += 1) {
      pty.pause();
      pty.resume();
    }

    expect(
      await waitFor(() => output.includes(`LINE ${LINES - 1}`), 15_000),
    ).toBe(true);
    pty.kill();

    const expected =
      Array.from({ length: LINES }, (_, i) => `LINE ${i}`).join('\r\n') +
      '\r\n';
    // Catches duplication, fragmentation, loss and reordering; the pty's
    // extra CR before LF is not the backend's.
    // 日本語: 重複・断片化・欠落・順序入れ替わりを検出する。LF の前の余分な CR は pty 側のもので、バックエンドのせいではない。
    expect(withoutPtyCrJitter(output)).toBe(expected);
    // Line-by-line: every line value, in order.
    // 日本語: 1 行ずつ: すべての行の値を順番どおりに確認する。
    const lines = withoutPtyCrJitter(output)
      .split('\r\n')
      .filter((line) => line.length > 0);
    expect(lines.length).toBe(LINES);
    for (let i = 0; i < LINES; i += 1) {
      expect(lines[i]).toBe(`LINE ${i}`);
    }
  }, 40_000);

  // 【補足】既定の保持上限（4 MiB）内に収まる約 1.9 MB の出力を一時停止中にすべて保持し、resume() で欠落なく配送すること。
  it('holds the entire flood while paused and resumes it without loss', async () => {
    const LINES = 200_000;
    const pty = ownedSpawn('/bin/sh', [
      '-c',
      `awk 'BEGIN{for(i=0;i<${LINES};i++)print "X" i}'; sleep 30`,
    ]);
    let output = '';
    pty.onData((data) => (output += data));

    // Pause before the flood arrives: ~1.9 MB accumulates in the lossless
    // hold while the pump keeps reading at full speed (exit detection stays
    // live), and the child runs to its sleep 30 long before resume.
    // 日本語: 大量出力が届く前に一時停止する: 約 1.9 MB が欠落のない保持領域に溜まり、その間も汲み上げは全速で
    // 読み続ける（終了検出は有効なまま）。子は resume のずっと前に sleep 30 に到達する。
    pty.pause();
    await new Promise((r) => setTimeout(r, 2_000));
    pty.resume();

    expect(await waitFor(() => output.includes(`X${LINES - 1}`), 20_000)).toBe(
      true,
    );
    pty.kill();

    const expected =
      Array.from({ length: LINES }, (_, i) => `X${i}`).join('\r\n') + '\r\n';
    // Nothing dropped while paused — line-exact (the pty's extra CR before
    // LF aside).
    // 日本語: 一時停止中に何も捨てられていない —— 行単位で完全一致（pty の LF 前の余分な CR は除く）。
    expect(withoutPtyCrJitter(output).length).toBe(expected.length);
    expect(withoutPtyCrJitter(output)).toBe(expected);
    const lines = withoutPtyCrJitter(output)
      .split('\r\n')
      .filter((line) => line.length > 0);
    expect(lines.length).toBe(LINES);
    expect(lines[0]).toBe('X0');
    expect(lines[LINES - 1]).toBe(`X${LINES - 1}`);
  }, 40_000);

  // 【補足】handleFlowControl: true のとき、書き込みデータ中の XOFF（\x13）/ XON（\x11）制御文字は子へ送らず、
  // それぞれ pause() / resume() として解釈される（端末のソフトウェアフロー制御）。
  // ここでは XOFF で一時停止した状態のまま kill でキャンセルしても、終了が 1 回届き、保持分が破棄されて fd が閉じることを確認する。
  it('releases the fd when flow-control pause is followed by cancel', async () => {
    const baseline = getPtyBudgetStats();
    const live = [
      ownedSpawn(
        '/bin/sh',
        ['-c', 'echo READY; read x; echo HELD_AFTER_XOFF; read y'],
        { handleFlowControl: true },
      ),
    ];
    try {
      const pty = live[0]!;
      let output = '';
      pty.onData((data) => (output += data));
      let exits = 0;
      let exit: { exitCode: number; signal?: number } | undefined;
      pty.onExit((e) => {
        exits += 1;
        exit = e;
      });

      expect(await waitFor(() => output.includes('READY'), 5_000)).toBe(true);
      const beforePause = output;
      pty.write('\x13'); // XOFF （XOFF: 一時停止の制御文字）
      expect(pty.stats.paused).toBe(true);
      pty.write('go\n');
      const heldBytes = Buffer.byteLength('go\r\nHELD_AFTER_XOFF\r\n');
      expect(
        await waitFor(() => pty.stats.pausedBytes >= heldBytes, 5_000),
      ).toBe(true);
      expect(output).toBe(beforePause);
      expect(pty.stats.resourceFailed).toBe(false);
      pty.kill('SIGHUP'); // cancel while paused （一時停止中にキャンセルする）

      expect(await waitFor(() => exits > 0, 5_000)).toBe(true);
      await new Promise((r) => setTimeout(r, 200));
      expect(exits).toBe(1);
      expect(exit!.signal).toBe(1);
      expect(pty.stats.pausedBytes).toBe(0);
      expect(output).toBe(beforePause);
      expectFdClosed(pty);
    } finally {
      await cleanupPtys(live, baseline);
    }
  }, 20_000);

  it('intercepts flow-control messages when handleFlowControl is on', async () => {
    const pty = ownedSpawn('/bin/sh', [], { handleFlowControl: true });
    let output = '';
    pty.onData((data) => (output += data));
    await waitFor(() => output.length > 0);

    pty.write('\x13');
    pty.write('echo FLOW_CTRL_OK\n');
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(output).not.toContain('FLOW_CTRL_OK');

    pty.write('\x11');
    expect(await waitFor(() => output.includes('FLOW_CTRL_OK'))).toBe(true);
    pty.kill();
  }, 20_000);

  // 【補足】encoding: null を指定すると、onData に文字列ではなく生の Buffer が渡されること。
  it('passes raw buffers through with encoding null', async () => {
    const pty = ownedSpawn('/bin/sh', ['-c', 'echo RAW_BUFFER_OK'], {
      encoding: null,
    });
    let chunk: string | Buffer | undefined;
    pty.onData((data) => {
      chunk ??= data;
    });

    expect(await waitFor(() => chunk !== undefined)).toBe(true);
    expect(Buffer.isBuffer(chunk)).toBe(true);
    pty.kill();
  }, 20_000);

  // 【補足】process（実行中プロセスの名前）が文字列で取れること、clear() が例外を投げないこと（POSIX では何もしない）。
  it('exposes a process title', () => {
    const pty = ownedSpawn('/bin/sh', ['-c', 'read x']);
    expect(typeof pty.process).toBe('string');
    expect(pty.process.length).toBeGreaterThan(0);
    expect(() => pty.clear()).not.toThrow();
    pty.kill();
  }, 20_000);
});

// 【補足】リソース上限（保持バイト・書き込みキュー・同時稼働数）に関するテスト群。
// 保持（hold）は上限に達すると「駐車（park）」して背圧をかけるだけで失敗しない。
// 書き込みキューと同時稼働数は上限を超えると PtyLimitError で明示的に失敗する。
describe.skipIf(!POSIX)('bounded pause hold and resource limits', () => {
  type Spawned = ReturnType<typeof spawn>;

  // Failure isolation: a test that aborts before its happy-path kill must
  // not leak a live child, an admission slot, or a charged hold into the
  // next case.
  //
  // 日本語
  // 失敗の隔離: 正常経路の kill に到達する前に中断したテストが、生きた子プロセス・受け入れ枠（admission slot）・
  // 計上済みの保持バイトを次のケースへ漏らしてはならない。
  const live: Spawned[] = [];
  const track = (pty: Spawned): Spawned => {
    live.push(pty);
    return pty;
  };
  afterEach(() => cleanupPtys(live));

  // 【補足】pty の 'error' イベントを配列に集めるヘルパー。waitForFdClosed は fd が閉じるまで、
  // waitForChildGone は子プロセスが消える（process.kill(pid, 0) が失敗する）まで待つ。
  // process.kill(pid, 0) はシグナルを送らず、プロセスの存在確認だけを行う POSIX の慣用句。
  const nextError = (pty: Spawned): { errors: PtyLimitError[] } => {
    const errors: PtyLimitError[] = [];
    pty.on('error', (error: Error) => {
      errors.push(error as PtyLimitError);
    });
    return { errors };
  };

  const waitForFdClosed = (pty: Spawned): Promise<boolean> =>
    waitFor(() => {
      try {
        fs.fstatSync(fdOf(pty));
        return false;
      } catch {
        return true;
      }
    });

  const waitForChildGone = (pty: Spawned): Promise<boolean> =>
    waitFor(() => {
      try {
        process.kill(pty.pid, 0);
        return false;
      } catch {
        return true;
      }
    }, 5_000);

  // 【補足】保持上限（128 KiB）に達すると読み取りを駐車する。駐車中は失敗扱いにせず子も生かしておき、
  // resume() で読み取りを再開するとストリーム全体がバイト単位で正確に届き、子も対話可能なままであること。
  it('parks reads at the per-pty hold cap: the child stays alive and the stream resumes byte-exact', async () => {
    const LIMIT = 128 * 1024;
    const LINES = 200_000;
    // Control terminal conversion while checking both literal CRLF and LF.
    // 日本語: 端末の変換（stty -onlcr で LF→CRLF 変換を無効化）を制御し、リテラルの CRLF と LF の両方を確認する。
    const pty = track(
      spawn(
        '/bin/sh',
        [
          '-c',
          `stty -onlcr && printf 'RAW_CRLF\\r\\n' && awk 'BEGIN{for(i=0;i<${LINES};i++)print "P" i}' && echo FLOOD_DONE && read x && echo GOT_$x`,
        ],
        { limits: { pausedHoldBytes: LIMIT } },
      ),
    );
    const { errors } = nextError(pty);
    let exits = 0;
    pty.onExit(() => {
      exits += 1;
    });
    let output = '';
    pty.onData((data) => {
      output += data;
    });

    pty.pause();
    expect(await waitFor(() => pty.stats.readParked)).toBe(true);
    const held = pty.stats.pausedBytes;
    expect(held).toBeGreaterThan(0);
    expect(held).toBeLessThanOrEqual(LIMIT);
    expect(getPtyBudgetStats().pausedHoldBytes).toBe(held);

    // Parked, not failed: no error, no exit, nothing delivered, the hold no
    // longer grows, the fd is open and the child is alive — blocked on its
    // write behind the full kernel buffer, as behind the wrapper's paused
    // socket.
    // 日本語: 失敗ではなく駐車: エラーなし・終了なし・何も配送されない・保持はもう増えない・fd は開いたまま・
    // 子は生きている —— ラッパーの一時停止したソケットの背後と同じように、満杯のカーネルバッファの裏で write にブロックしている。
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(pty.stats.readParked).toBe(true);
    expect(pty.stats.pausedBytes).toBe(held);
    expect(pty.stats.resourceFailed).toBe(false);
    expect(errors).toHaveLength(0);
    expect(exits).toBe(0);
    expect(output).toBe('');
    fs.fstatSync(fdOf(pty));
    expect(() => process.kill(pty.pid, 0)).not.toThrow();

    // resume() restarts the reads: nothing was dropped, and the child is
    // still interactive afterwards.
    // 日本語: resume() は読み取りを再開する: 何も捨てられておらず、その後も子は対話可能なまま。
    pty.resume();
    expect(pty.stats.readParked).toBe(false);
    expect(await waitFor(() => output.includes('FLOOD_DONE'), 20_000)).toBe(
      true,
    );
    const expected =
      'RAW_CRLF\r\n' +
      Array.from({ length: LINES }, (_, i) => `P${i}`).join('\n') +
      '\nFLOOD_DONE\n';
    expect(output).toBe(expected);
    pty.write('ok\n');
    expect(await waitFor(() => output.includes('GOT_ok'))).toBe(true);
    expect(await waitFor(() => exits === 1)).toBe(true);
    expect(errors).toHaveLength(0);
    expect(await waitForFdClosed(pty)).toBe(true);
    expect(getPtyBudgetStats().pausedHoldBytes).toBe(0);
  }, 40_000);

  it('reports the exit of a child killed while its reads are parked', async () => {
    // Linux reaps the killed child at once and the parked exit drains on the
    // fallback timer; macOS finishes the exit of a child with undrained
    // output only once the master is read again, which is why the shell
    // tool's cancel resumes before it signals. Either way exactly one real
    // exit is delivered and every budget is released.
    //
    // 日本語
    // Linux は kill された子をすぐに回収し、保留された終了はフォールバックのタイマーで排出される。macOS は
    // 未読の出力が残っている子の終了を、マスターが再び読まれたときにしか完了させない。シェルツールの
    // キャンセルがシグナルを送る前に resume するのはそのためである。いずれの場合も、本物の終了がちょうど 1 回
    // 配送され、すべての予算が解放される。
    // 【補足】process.kill(-pid, ...) の負の PID はプロセスグループ全体への送信を意味する。
    const LIMIT = 64 * 1024;
    const pty = track(
      spawn('/bin/sh', ['-c', 'yes X | head -c 4194304; sleep 30'], {
        limits: { pausedHoldBytes: LIMIT },
      }),
    );
    const { errors } = nextError(pty);
    let exits = 0;
    let exit: { exitCode: number; signal?: number } | undefined;
    pty.onExit((e) => {
      exits += 1;
      exit = e;
    });
    pty.onData(() => {});

    pty.pause();
    expect(await waitFor(() => pty.stats.readParked)).toBe(true);
    process.kill(-pty.pid, 'SIGKILL');
    await new Promise((resolve) => setTimeout(resolve, 300));
    pty.resume();

    expect(await waitFor(() => exits > 0)).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(exits).toBe(1);
    expect(exit!.signal).toBe(9);
    expect(errors).toHaveLength(0);
    expect(await waitForFdClosed(pty)).toBe(true);
    expect(getPtyBudgetStats().pausedHoldBytes).toBe(0);
  }, 30_000);

  // 【補足】保持上限を出力全体（ONLCR 変換後）＋64 バイトに設定し、上限以内なら失敗も駐車もせずすべて保持し、
  // resume() で欠落なく配送されること。
  it('holds a flood under the cap without loss and stays alive until resume', async () => {
    const LINES = 8000;
    const expected =
      Array.from({ length: LINES }, (_, i) => `K${i}`).join('\r\n') + '\r\n';
    const expectedBytes = Buffer.byteLength(expected);
    // 54,890 master bytes include ONLCR expansion; only 64 bytes remain. （54,890 バイトのマスター出力は ONLCR 変換による増加分を含む。余裕は 64 バイトのみ）
    const LIMIT = expectedBytes + 64;
    const pty = track(
      spawn(
        '/bin/sh',
        ['-c', `awk 'BEGIN{for(i=0;i<${LINES};i++)print "K" i}'; sleep 30`],
        { limits: { pausedHoldBytes: LIMIT } },
      ),
    );
    const { errors } = nextError(pty);
    let output = '';
    pty.onData((data) => {
      output += data;
    });

    pty.pause();
    // The OS pty's extra CR can push the hold past the logical byte count,
    // so wait for the whole flood rather than an exact value.
    // 日本語: OS の pty が挿入する余分な CR によって保持量が論理的なバイト数を超えることがあるので、
    // 厳密な値ではなく、出力全体が溜まるのを待つ。
    expect(
      await waitFor(() => pty.stats.pausedBytes >= expectedBytes, 10_000),
    ).toBe(true);
    expect(output).toBe('');
    expect(pty.stats.resourceFailed).toBe(false);
    expect(pty.stats.pausedBytes).toBeLessThanOrEqual(LIMIT);
    expect(errors.length).toBe(0);
    fs.fstatSync(fdOf(pty)); // still open: nothing was terminated （まだ開いている: 何も終了させられていない）

    pty.resume();
    expect(
      await waitFor(() => Buffer.byteLength(output) >= expectedBytes, 10_000),
    ).toBe(true);
    expect(withoutPtyCrJitter(output)).toBe(expected);
    expect(errors).toHaveLength(0);
    expect(pty.stats.resourceFailed).toBe(false);

    pty.kill();
    expect(await waitForFdClosed(pty)).toBe(true);
    expect(getPtyBudgetStats().pausedHoldBytes).toBe(0);
  }, 30_000);

  // 【補足】プロセス全体の保持予算（ここでは一時的に 160 KiB）に達した pty も、失敗させずに駐車させること。
  // A（約 100 KB を保持）と B（大量出力）の 2 つを一時停止し、B は自分の上限（4 MiB）ではなく共有の合計上限で
  // ちょうど合計値に達したところで駐車する。その後 A も B も resume() で欠落なく出力を受け取れることを確認する。
  it('parks the pty that reaches the process-wide hold budget without failing either', async () => {
    const original = processPtyBudget.totalPausedHoldBytes;
    const TOTAL = 160 * 1024;
    processPtyBudget.totalPausedHoldBytes = TOTAL;
    try {
      expect(getPtyBudgetStats().pausedHoldBytes).toBe(0);

      // A floods ~100 KB of master bytes (ONLCR included) and parks there,
      // well under the 160 KB global cap.
      // 日本語: A はマスター側で約 100 KB（ONLCR の増加分を含む）を出力し、そこで駐車する。160 KB の全体上限より十分小さい。
      const aLines = Array.from({ length: 15000 }, (_, i) => `A${i}`);
      const aExpected = aLines.join('\r\n') + '\r\n';
      const aExpectedBytes = Buffer.byteLength(aExpected);
      const a = track(
        spawn('/bin/sh', [
          '-c',
          'awk \'BEGIN{for(i=0;i<15000;i++)print "A" i}\'; sleep 30',
        ]),
      );
      const aErrors = nextError(a);
      let aOutput = '';
      a.onData((data) => {
        aOutput += data;
      });
      a.pause();
      // The OS pty occasionally emits an extra CR before LF (reproduced with
      // a plain `script(1)` probe on macOS), and the 25 ms poll can also step
      // over an exact value. Wait for the whole flood to be held instead.
      // 日本語: OS の pty はときどき LF の前に余分な CR を出す（macOS でただの `script(1)` で再現）。また 25ms 間隔の
      // ポーリングが厳密な値を飛び越えることもある。そこで出力全体が保持されるのを待つ。
      expect(
        await waitFor(() => a.stats.pausedBytes >= aExpectedBytes, 20_000),
      ).toBe(true);

      // B floods 3 MiB of master bytes: the shared total, not B's own 4 MiB
      // cap, parks it — exactly at the total, with no error and no kill.
      // 日本語: B はマスター側で 3 MiB を出力する: B 自身の 4 MiB の上限ではなく共有の合計が B を駐車させる ——
      // ちょうど合計値で、エラーも kill もなしに。
      // 【補足】head -c 2097152（2 MiB）が ONLCR で約 3 MiB に増える（"X\n" が "X\r\n" になるため 1.5 倍）。
      const b = track(
        spawn('/bin/sh', [
          '-c',
          'sleep 0.3; yes X | head -c 2097152; sleep 30',
        ]),
      );
      const bErrors = nextError(b);
      let bBytes = 0;
      b.onData((data) => {
        bBytes += Buffer.byteLength(data);
      });
      b.pause();
      expect(await waitFor(() => b.stats.readParked, 15_000)).toBe(true);
      expect(getPtyBudgetStats().pausedHoldBytes).toBe(TOTAL);
      expect(b.stats.pausedBytes).toBe(TOTAL - a.stats.pausedBytes);
      expect(bErrors.errors).toHaveLength(0);
      expect(b.stats.resourceFailed).toBe(false);
      expect(() => process.kill(b.pid, 0)).not.toThrow();

      // A keeps its hold, its child and zero errors, and replays every line.
      // 日本語: A は保持分・子プロセス・エラー 0 件を保ち、すべての行を再送する。
      expect(a.stats.resourceFailed).toBe(false);
      expect(aErrors.errors).toHaveLength(0);
      a.resume();
      expect(
        await waitFor(() => aOutput.includes(`A${aLines.length - 1}`), 20_000),
      ).toBe(true);
      expect(withoutPtyCrJitter(aOutput)).toBe(aExpected);

      // B's own resume() restarts its reads and loses nothing.
      // 日本語: B 自身の resume() で読み取りが再開され、何も失われない。
      b.resume();
      expect(await waitFor(() => bBytes >= 3 * 1024 * 1024, 15_000)).toBe(true);
      expect(bErrors.errors).toHaveLength(0);
      a.kill();
      b.kill();
      expect(await waitForFdClosed(a)).toBe(true);
      expect(await waitForFdClosed(b)).toBe(true);
    } finally {
      processPtyBudget.totalPausedHoldBytes = original;
    }
  }, 40_000);

  // 【補足】書き込みキューが上限（64 KiB）を超えたら、'error'（PtyLimitError / QWEN_PTY_WRITE_LIMIT）を 1 回だけ通知し、
  // 未送信の入力を破棄（hasUndeliveredData: true）、子を kill、fd を閉じる。onExit は呼ばない（本物の終了ではないため）。
  it('terminates with an explicit error when queued writes pass the cap', async () => {
    const LIMIT = 64 * 1024;
    const pty = track(
      spawn('/bin/sh', ['-c', 'sleep 30'], {
        limits: { writeQueueBytes: LIMIT },
      }),
    );
    const { errors } = nextError(pty);
    let exits = 0;
    pty.onExit(() => {
      exits += 1;
    });

    // A synchronous burst cannot interleave with the async write drain, so
    // the queue grows monotonically until the cap rejects it.
    // 日本語: 同期的な連続書き込みは非同期の書き込み排出処理と交互に実行されることがないので、
    // キューは上限で拒否されるまで単調に増え続ける。
    const chunk = Buffer.alloc(4096, 0x57);
    for (let i = 0; i < 40; i += 1) pty.write(chunk);

    expect(errors.length).toBe(1);
    const error = errors[0]!;
    expect(error).toBeInstanceOf(PtyLimitError);
    expect(error.code).toBe('QWEN_PTY_WRITE_LIMIT');
    expect(error.limitKind).toBe('write-queue-per-pty');
    expect(error.limit).toBe(LIMIT);
    expect(error.acceptedBytes).toBeGreaterThan(0);
    expect(error.acceptedBytes).toBeLessThanOrEqual(LIMIT);
    expect(error.hasUndeliveredData).toBe(true);
    expect(error.message).toContain('undelivered input was discarded');

    expect(pty.stats.resourceFailed).toBe(true);
    expect(pty.stats.writeQueuedBytes).toBe(0);
    // The close is deferred until the in-flight write settles, so it lands
    // asynchronously here — never synchronously at the cap trip.
    // 日本語: クローズは実行中の書き込みが完了するまで遅延されるので、ここでは非同期に起こる ——
    // 上限に達した瞬間に同期的に閉じられることは決してない。
    expect(await waitForFdClosed(pty)).toBe(true);
    expect(await waitForChildGone(pty)).toBe(true);

    await new Promise((resolve) => setTimeout(resolve, 900));
    expect(exits).toBe(0);
  }, 20_000);

  // 【補足】対話シェル（bash -i）はジョブを別のプロセスグループで動かす。そのジョブが SIGTERM / SIGHUP を無視しても、
  // 上限による強制終了時に（記録した子孫として）SIGKILL が届き、確実に終了させられること。
  it('kills a foreground job in its own process group when a limit trips', async () => {
    // An interactive shell runs the job in a new process group, and this job
    // ignores SIGTERM and SIGHUP: signalling only the leader and the leader's
    // group would leave it running after the failure is reported.
    //
    // 日本語
    // 対話シェルはジョブを新しいプロセスグループで実行し、このジョブは SIGTERM と SIGHUP を無視する:
    // リーダーとリーダーのグループにだけシグナルを送ると、失敗を報告した後もジョブが動き続けてしまう。
    const job = `perl -e '$SIG{TERM}=$SIG{HUP}="IGNORE"; print "JOB $$\\n"; sleep 60'`;
    const pty = track(
      spawn(
        '/bin/bash',
        ['--norc', '--noprofile', '-i', '-c', `${job}; echo after`],
        { limits: { writeQueueBytes: 4096 } },
      ),
    );
    const { errors } = nextError(pty);
    let output = '';
    pty.onData((data) => {
      output += data;
    });
    expect(await waitFor(() => /JOB \d+\r?\n/.test(output))).toBe(true);
    const jobPid = Number(/JOB (\d+)/.exec(output)![1]);
    const psField = (field: string): string =>
      spawnSync('ps', ['-o', `${field}=`, '-p', String(jobPid)], {
        encoding: 'utf8',
      }).stdout.trim();
    // A reparented zombie still answers kill(pid, 0) until it is reaped.
    // 日本語: 親が変わった（reparent された）ゾンビは、回収されるまで kill(pid, 0) に応答し続ける。
    // 【補足】そのため ps の stat 欄が 'Z'（ゾンビ）で始まる場合は終了済みとみなす。
    const jobLive = (): boolean => {
      try {
        process.kill(jobPid, 0);
      } catch {
        return false;
      }
      return !psField('stat').startsWith('Z');
    };
    try {
      expect(Number(psField('pgid'))).not.toBe(pty.pid);

      pty.write(Buffer.alloc(8192));
      expect(errors).toHaveLength(1);
      expect(errors[0]!.code).toBe('QWEN_PTY_WRITE_LIMIT');
      // SIGTERM is ignored; the SIGKILL pass after the grace period must
      // still reach the job by ownership.
      // 日本語: SIGTERM は無視される。猶予期間後の SIGKILL は、所有関係をたどってジョブにも届かなければならない。
      expect(await waitFor(() => !jobLive(), 5_000)).toBe(true);
      expect(await waitForChildGone(pty)).toBe(true);
    } finally {
      try {
        process.kill(jobPid, 'SIGKILL');
      } catch {
        // Already gone. （既に終了している）
      }
    }
  }, 20_000);

  it('delivers the reaped exit and skips the signal volley when a limit trips after the native exit', async (ctx) => {
    // Linux-only witness: macOS ends the master side as soon as the session
    // leader exits (a plain-pty probe reads EOF ~70 ms later even with a
    // HUP-ignoring grandchild), so the pump closes the fd before this write
    // and there is no drain window to trip a limit in — the write is a no-op
    // and the real exit is still delivered. The same guard is pinned on every
    // platform by bun-pty-failure-order.test.ts with a mocked native exit.
    //
    // 日本語
    // Linux 専用の証拠: macOS はセッションリーダーが終了するとすぐにマスター側を終わらせる（HUP を無視する孫が
    // いても、素の pty で試すと約 70ms 後に EOF が読める）。そのため汲み上げがこの書き込みより前に fd を閉じ、
    // 上限に達しうる排出待ちの時間帯がない —— 書き込みは何もせず、本物の終了はそのまま配送される。
    // 同じガードは、すべてのプラットフォームで bun-pty-failure-order.test.ts がモックのネイティブ終了を使って固定している。
    if (process.platform !== 'linux') ctx.skip();
    // A grandchild holding the slave parks the observed exit inside the
    // drain window (the HUP trap keeps it alive past the session leader's
    // exit — Linux SIGHUPs the foreground group when the leader dies). A
    // write-queue trip in that window must not signal the reaped pid (it
    // may be recycled) and must not discard the real exit.
    //
    // 日本語
    // slave 側を保持する孫プロセスが、観測した終了を排出待ちの時間帯に留める（HUP の trap がセッションリーダーの
    // 終了後も孫を生かしておく —— Linux はリーダーが死ぬとフォアグラウンドグループに SIGHUP を送る）。
    // その時間帯に書き込みキューの上限に達しても、回収済みの pid（再利用されているかもしれない）にシグナルを送っては
    // ならず、本物の終了を捨ててもならない。
    const killSpy = vi.spyOn(process, 'kill');
    const pty = track(
      spawn('/bin/sh', ['-c', 'trap "" HUP; sleep 30 & exit 3'], {
        limits: { writeQueueBytes: 4096 },
      }),
    );
    const { errors } = nextError(pty);
    const order: string[] = [];
    pty.on('error', () => order.push('error'));
    let exit: { exitCode: number; signal?: number } | undefined;
    pty.onExit((e) => {
      order.push('exit');
      exit = e;
    });
    try {
      expect(await waitForChildGone(pty)).toBe(true);
      // A reaped pid can disappear before its native callback enters the
      // drain window. Wait for that state before tripping the write limit.
      // 日本語: 回収済みの pid は、そのネイティブのコールバックが排出待ちに入る前に消えることがある。
      // 書き込み上限を発動させる前に、その状態になるのを待つ。
      expect(await waitFor(() => pty.stats.pendingNativeExit)).toBe(true);
      killSpy.mockClear();

      pty.write(Buffer.alloc(8192));

      expect(errors.length).toBe(1);
      expect(errors[0]!.code).toBe('QWEN_PTY_WRITE_LIMIT');
      // The real terminal status is delivered, not overwritten by the limit.
      // 日本語: 本物の終了ステータスが配送され、上限エラーで上書きされない。
      expect(await waitFor(() => exit !== undefined)).toBe(true);
      // The structured failure must reach consumers before the parked exit:
      // they settle once, and the exit listener detaches the failure one.
      // 日本語: 構造化された失敗は、保留された終了より先に利用側へ届かなければならない: 利用側は一度だけ
      // 確定させ、終了リスナーが失敗用のリスナーを外す。
      expect(order).toEqual(['error', 'exit']);
      expect(exit!.exitCode).toBe(3);
      expect(pty.stats.nativeExitRecord).toEqual({ exitCode: 3, signal: 0 });
      // No SIGTERM/SIGKILL at the reaped pid or its group — not even the
      // deferred safety net (this wait outlasts RESOURCE_KILL_GRACE_MS).
      // 日本語: 回収済みの pid やそのグループへ SIGTERM/SIGKILL を送らない —— 遅延実行の安全網さえも
      // （この待ち時間は RESOURCE_KILL_GRACE_MS より長い）。
      await new Promise((resolve) => setTimeout(resolve, 700));
      expect(killSpy).not.toHaveBeenCalled();
      expect(await waitForFdClosed(pty)).toBe(true);
    } finally {
      killSpy.mockRestore();
    }
  }, 20_000);

  it('leaves spawn headroom over the web-terminal admission cap', () => {
    // A full house of legitimate web terminals must not exhaust the
    // process-wide pty budget and starve the shell tool's spawns.
    // 日本語: 正当な Web ターミナルで満員になっても、プロセス全体の pty 予算を使い切って
    // シェルツールの起動を締め出してはならない。
    expect(processPtyBudget.maxActivePtys).toBeGreaterThan(
      MAX_CONCURRENT_WEB_TERMINALS,
    );
  });

  // 【補足】同時稼働数の上限（ここでは一時的に 1）に達すると、次の spawn() は QWEN_PTY_ACTIVE_LIMIT の
  // PtyLimitError を同期的に投げ、pty は作られない。先の pty を閉じれば枠が空いて再び起動できること。
  it('admits ptys up to the process-wide cap and frees the slot on close', async () => {
    const original = processPtyBudget.maxActivePtys;
    processPtyBudget.maxActivePtys = 1;
    try {
      expect(getPtyBudgetStats().activePtys).toBe(0);

      const first = track(spawn('/bin/sh', ['-c', 'sleep 30']));
      let caught: unknown;
      try {
        spawn('/bin/sh', ['-c', 'sleep 30']);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(PtyLimitError);
      const limitError = caught as PtyLimitError;
      expect(limitError.code).toBe('QWEN_PTY_ACTIVE_LIMIT');
      expect(limitError.limitKind).toBe('active-pty-count');
      expect(limitError.limit).toBe(1);
      // A refusal spawns nothing: the message must not claim a pty was
      // terminated, and acceptedBytes stays a byte count — zero here — not
      // a live-pty count.
      // 日本語: 拒否された場合は何も起動されない: メッセージで pty が終了させられたと主張してはならず、
      // acceptedBytes はバイト数のまま（ここでは 0）で、稼働中の pty 数ではない。
      expect(limitError.message).toContain('no pty was spawned');
      expect(limitError.message).not.toContain('terminated');
      expect(limitError.acceptedBytes).toBe(0);

      first.kill();
      expect(await waitFor(() => getPtyBudgetStats().activePtys === 0)).toBe(
        true,
      );

      const second = track(spawn('/bin/sh', ['-c', 'sleep 30']));
      expect(second.pid).toBeGreaterThan(0);
      second.kill();
      expect(await waitFor(() => getPtyBudgetStats().activePtys === 0)).toBe(
        true,
      );
    } finally {
      processPtyBudget.maxActivePtys = original;
    }
  }, 30_000);

  // 【補足】getPtyBudgetStats() の保持バイトが pty 自身の pausedBytes と一致し、resume() で 0 に戻ること、
  // kill 後に稼働数が元に戻ることを確認する。
  it('tracks hold, queue and admit counts in the process budget stats', async () => {
    const baseline = getPtyBudgetStats();
    expect(baseline.pausedHoldBytes).toBe(0);
    expect(baseline.writeQueueBytes).toBe(0);

    const pty = track(
      spawn('/bin/sh', [
        '-c',
        'awk \'BEGIN{for(i=0;i<15000;i++)print "O" i}\'; sleep 30',
      ]),
    );
    pty.pause();
    expect(
      await waitFor(() => getPtyBudgetStats().pausedHoldBytes >= 50_000),
    ).toBe(true);
    expect(getPtyBudgetStats().pausedHoldBytes).toBe(pty.stats.pausedBytes);
    expect(getPtyBudgetStats().activePtys).toBeGreaterThanOrEqual(1);

    pty.resume();
    expect(await waitFor(() => getPtyBudgetStats().pausedHoldBytes === 0)).toBe(
      true,
    );
    pty.kill();
    expect(
      await waitFor(
        () => getPtyBudgetStats().activePtys === baseline.activePtys,
      ),
    ).toBe(true);
  }, 30_000);
});

// 【補足】fd（ファイル記述子）の寿命と書き込みエラーの競合を検証するテスト群。
// armFsCapture() で node:fs モックを捕捉モードにし、読み書きのコールバックを返すタイミングをテストが決める。
// 実行中の I/O がある間に fd を閉じてしまうと、OS がその fd 番号を別のファイルに再利用し、
// 後から完了した I/O が無関係なファイルを読み書きする危険がある。そうならないことを確かめる。
describe.skipIf(!POSIX)('fd lifetime and write-error races', () => {
  const live: Array<ReturnType<typeof spawn>> = [];
  const ownedSpawn: typeof spawn = (...args) => {
    const pty = spawn(...args);
    live.push(pty);
    return pty;
  };

  // 【補足】捕捉モードを開始し、後片付け関数を返す。後片付けでは、保留中の読み書きをすべて EIO で完了させてから
  // cleanupPtys で pty を片付け、最後に捕捉モードを解除する（エラーはまとめて投げる）。
  const armFsCapture = (): (() => Promise<void>) => {
    const baseline = getPtyBudgetStats();
    fsCapture.armed = true;
    fsCapture.reads = [];
    fsCapture.writes = [];
    fsCapture.closes = [];
    return async () => {
      const errors: unknown[] = [];
      try {
        // Finish every captured operation while capture still owns it. EIO
        // stops the pump and write drain without dispatching another I/O.
        // 日本語: 捕捉している間に、捕捉したすべての操作を完了させる。EIO は汲み上げと書き込みの排出を止め、
        // 新たな I/O を発行させない。
        while (fsCapture.writes.length > 0 || fsCapture.reads.length > 0) {
          const callbacks = [
            ...fsCapture.writes.splice(0),
            ...fsCapture.reads.splice(0),
          ];
          for (const held of callbacks) {
            try {
              held.callback(eio(), 0);
            } catch (error) {
              errors.push(error);
            }
          }
        }
        try {
          await cleanupPtys(live, baseline);
        } catch (error) {
          errors.push(error);
        }
      } finally {
        fsCapture.armed = false;
        fsCapture.reads = [];
        fsCapture.writes = [];
        fsCapture.closes = [];
      }
      if (errors.length === 1) throw errors[0];
      if (errors.length > 1) {
        throw new AggregateError(errors, 'Captured PTY cleanup failed');
      }
    };
  };

  // 【補足】捕捉した read を「text を読めた」として完了させる（子の出力の模擬）。eio() は EIO エラー（子の終了＝読み取り終了の合図）を作る。
  const deliverOutput = (
    read: (typeof fsCapture.reads)[number],
    text: string,
  ) => {
    const bytes = Buffer.from(text, 'utf8');
    bytes.copy(read.buffer);
    read.callback(null, bytes.byteLength);
  };

  const eio = () => Object.assign(new Error('read EIO'), { code: 'EIO' });

  // 【補足】書き込みキュー上限（64 KiB）を超える書き込みを同期的に行い、リソース上限エラーをわざと発生させる。
  // 捕捉モード中なので最初の fs.write は完了せず、書き込み中（writeActive）のまま強制終了処理が走る状態になる。
  const spawnAndTripWriteCap = () => {
    const pty = ownedSpawn('/bin/sh', ['-c', 'sleep 30'], {
      limits: { writeQueueBytes: 64 * 1024 },
    });
    const errors: Error[] = [];
    pty.on('error', (error: Error) => errors.push(error));
    // A synchronous burst cannot interleave with the async write drain, so
    // the queue grows until the cap rejects it — with the first fs.write
    // held by the capture, terminateResourceFailure runs while writeActive.
    //
    // 日本語
    // 同期的な連続書き込みは非同期の書き込み排出処理と交互に実行されないので、キューは上限で拒否されるまで増える ——
    // 最初の fs.write は捕捉に保持されているので、terminateResourceFailure は writeActive の状態で実行される。
    const chunk = Buffer.alloc(4096, 0x57);
    for (let i = 0; i < 40; i += 1) pty.write(chunk);
    expect(errors).toHaveLength(1);
    expect((errors[0] as PtyLimitError).code).toBe('QWEN_PTY_WRITE_LIMIT');
    return pty;
  };

  // 【補足】書き込みがスレッドプール（libuv）でまだ実行中の間は、fd の実際のクローズを遅延させること。
  // 読み取りを先に完了させても閉じず、最後に残った書き込みが完了した時点でちょうど 1 回 closeSync が呼ばれる。
  it('defers the fd close while a write is still owned by the threadpool', async () => {
    const cleanup = armFsCapture();
    const baseline = getPtyBudgetStats().activePtys;
    try {
      const pty = spawnAndTripWriteCap();
      const fd = fdOf(pty);
      expect(pty.stats.writeActive).toBe(true);
      expect(pty.stats.readInFlight).toBe(true);

      // fdClosed flipped and the admission slot is already released, but the
      // real close is deferred: closeSync must not run against a live op —
      // the recycled descriptor number would take the next open() instead.
      // 日本語: fdClosed は切り替わり、受け入れ枠も既に解放されているが、実際のクローズは遅延される:
      // 実行中の操作がある fd に closeSync を実行してはならない —— 再利用された記述子番号が次の open() に
      // 割り当てられてしまう（そして実行中の操作がそのファイルを読み書きしてしまう）。
      expect(getPtyBudgetStats().activePtys).toBe(baseline);
      const closesOf = () =>
        fsCapture.closes.filter((closed) => closed === fd).length;
      expect(closesOf()).toBe(0);

      // Settling the held read first must not close: the write is still
      // outstanding.
      // 日本語: 保持していた読み取りを先に完了させても閉じてはならない: 書き込みがまだ残っている。
      fsCapture.reads.shift()!.callback(eio(), 0);
      expect(closesOf()).toBe(0);

      // The last outstanding op performs the close, exactly once.
      // 日本語: 最後に残った操作がクローズを行う。ちょうど 1 回だけ。
      fsCapture.writes.shift()!.callback(null, 4096);
      expect(closesOf()).toBe(1);
      expectFdClosed(pty);
    } finally {
      await cleanup();
    }
  });

  // 【補足】上のテストの逆順: 書き込みを先に完了させても閉じず、最後に残った読み取りの完了時に閉じること。
  it('defers the fd close while a read is still owned by the threadpool', async () => {
    const cleanup = armFsCapture();
    const baseline = getPtyBudgetStats().activePtys;
    try {
      const pty = spawnAndTripWriteCap();
      const fd = fdOf(pty);

      expect(getPtyBudgetStats().activePtys).toBe(baseline);
      const closesOf = () =>
        fsCapture.closes.filter((closed) => closed === fd).length;
      expect(closesOf()).toBe(0);

      // Settling the held write first must not close: the read is still
      // outstanding.
      // 日本語: 保持していた書き込みを先に完了させても閉じてはならない: 読み取りがまだ残っている。
      fsCapture.writes.shift()!.callback(null, 4096);
      expect(closesOf()).toBe(0);

      // The read settling performs the close, exactly once.
      // 日本語: 読み取りの完了がクローズを行う。ちょうど 1 回だけ。
      fsCapture.reads.shift()!.callback(eio(), 0);
      expect(closesOf()).toBe(1);
      expectFdClosed(pty);
    } finally {
      await cleanup();
    }
  });

  // 【補足】プロセス全体の書き込みキュー予算（一時的に 96 KiB）を複数の pty で共有すること。
  // A は自分の pty ごとの上限内で 64 KiB を溜め、B が合計を超えた時点で B だけが失敗する（limitKind: 'write-queue-process'）。
  it('enforces the process-wide write-queue budget across ptys', async () => {
    const cleanup = armFsCapture();
    const original = processPtyBudget.totalWriteQueueBytes;
    const baseline = getPtyBudgetStats();
    const limit = baseline.writeQueueBytes + 96 * 1024;
    processPtyBudget.totalWriteQueueBytes = limit;
    try {
      const a = ownedSpawn('/bin/sh', ['-c', 'sleep 30']);
      const b = ownedSpawn('/bin/sh', ['-c', 'sleep 30']);
      const aErrors: Error[] = [];
      a.on('error', (error: Error) => aErrors.push(error));
      const bErrors: Error[] = [];
      b.on('error', (error: Error) => bErrors.push(error));

      // The capture holds every fs.write open, so queued bytes stay charged:
      // A parks 64 KiB under its own per-pty cap, and B's growth past the
      // shared 96 KiB total terminates B only.
      // 日本語: 捕捉がすべての fs.write を未完了のまま保持するので、キューに積まれたバイトは計上されたままになる:
      // A は自分の pty ごとの上限内で 64 KiB を溜め、B が共有の合計 96 KiB を超えて増えると B だけが終了させられる。
      const chunk = Buffer.alloc(4096, 0x57);
      for (let i = 0; i < 16; i += 1) a.write(chunk);
      expect(aErrors).toHaveLength(0);
      expect(getPtyBudgetStats().writeQueueBytes).toBe(
        baseline.writeQueueBytes + 64 * 1024,
      );

      for (let i = 0; i < 16; i += 1) b.write(chunk);
      expect(bErrors).toHaveLength(1);
      const error = bErrors[0] as PtyLimitError;
      expect(error.code).toBe('QWEN_PTY_WRITE_LIMIT');
      expect(error.limitKind).toBe('write-queue-process');
      expect(error.limit).toBe(limit);
      expect(a.stats.resourceFailed).toBe(false);
      expect(getPtyBudgetStats().writeQueueBytes).toBe(
        baseline.writeQueueBytes + 64 * 1024,
      );

      // Settle the held writes, then the held reads, so both fds close.
      // 日本語: 保持していた書き込み、次に読み取りを完了させ、両方の fd を閉じさせる。
      for (const held of fsCapture.writes.splice(0)) {
        held.callback(
          Object.assign(new Error('write EIO'), { code: 'EIO' }),
          0,
        );
      }
      for (const held of fsCapture.reads.splice(0)) {
        held.callback(eio(), 0);
      }
      expect(getPtyBudgetStats().writeQueueBytes).toBe(
        baseline.writeQueueBytes,
      );
      expectFdClosed(a);
      expectFdClosed(b);
    } finally {
      try {
        await cleanup();
      } finally {
        processPtyBudget.totalWriteQueueBytes = original;
      }
    }
  });

  // 【補足】onData 購読者が例外を投げ、さらに 'error' 購読者がそれを投げ直しても、
  // fs のコールバックから例外が漏れず、失敗は報告され、汲み上げ（次の read）が再開されること。
  it('keeps pumping when a data-listener failure is re-thrown by an error listener', async () => {
    const cleanup = armFsCapture();
    try {
      const pty = ownedSpawn('/bin/sh', ['-c', 'sleep 30']);
      const delivered: string[] = [];
      let throwOnce = true;
      pty.onData((data) => {
        if (throwOnce) {
          throwOnce = false;
          throw new Error('data listener boom');
        }
        delivered.push(String(data));
      });
      const reported: Error[] = [];
      pty.on('error', (error: Error) => {
        reported.push(error);
        throw error;
      });

      // The data listener throws on the first chunk; reportListenerError
      // contains the error listener's re-throw (no throw escapes the fs
      // callback), the failure is still reported, and the pump still
      // re-arms — otherwise output stalls forever and no exit is ever
      // detected.
      //
      // 日本語
      // data リスナーは最初のチャンクで例外を投げる。reportListenerError は error リスナーの再 throw を封じ込め
      // （fs のコールバックから例外が漏れない）、失敗は引き続き報告され、汲み上げも再始動する ——
      // そうでなければ出力は永久に止まり、終了も二度と検出されない。
      expect(fsCapture.reads).toHaveLength(1);
      expect(() =>
        deliverOutput(fsCapture.reads.shift()!, 'chunk-one'),
      ).not.toThrow();
      expect(reported).toHaveLength(1);
      expect(reported[0]?.message).toBe(
        'pty data listener threw: data listener boom',
      );
      expect(fsCapture.reads).toHaveLength(1);
      expect(pty.stats.readInFlight).toBe(true);

      // Delivery resumes on the next chunk.
      // 日本語: 次のチャンクから配送が再開される。
      deliverOutput(fsCapture.reads.shift()!, 'chunk-two');
      expect(delivered).toEqual(['chunk-two']);
      expect(pty.stats.readInFlight).toBe(true);

      fsCapture.reads.shift()!.callback(eio(), 0);
      expectFdClosed(pty);
    } finally {
      await cleanup();
    }
  });

  // 【補足】書き込みが EAGAIN（カーネルのバッファが満杯で今は書けない）で返った場合、setImmediate で即座に再試行して
  // イベントループを空回り（busy loop）させるのではなく、タイマーで間隔を空けて再試行すること。
  // また汲み上げが終了（EIO）したら、予約済みの再試行は取り消され、閉じた fd へは書き込まないこと。
  it('retries an EAGAIN write on a timer instead of spinning the event loop', async () => {
    const cleanup = armFsCapture();
    try {
      const pty = ownedSpawn('/bin/sh', ['-c', 'sleep 30']);
      const errors: Error[] = [];
      pty.on('error', (error: Error) => errors.push(error));
      pty.write('keystroke');
      expect(fsCapture.writes).toHaveLength(1);

      fsCapture.writes
        .shift()!
        .callback(
          Object.assign(new Error('write EAGAIN'), { code: 'EAGAIN' }),
          0,
        );

      // A bare setImmediate retry would have issued the next fs.write by
      // the next check-phase turn; the timer-backed retry must not.
      // 日本語: 素の setImmediate による再試行なら、次の check フェーズまでに次の fs.write を発行していたはず。
      // タイマーによる再試行ではそうなってはならない。
      // 【補足】check フェーズは Node.js のイベントループで setImmediate のコールバックが実行される段階。
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(fsCapture.writes).toHaveLength(0);
      expect(errors).toHaveLength(0);

      // The retry lands on the read side's cadence rather than never.
      // 日本語: 再試行は（永遠に来ないのではなく）読み取り側と同じ間隔で行われる。
      expect(await waitFor(() => fsCapture.writes.length === 1)).toBe(true);

      // Ending the pump cancels the armed retry: nothing may write after
      // the fd is closed.
      // 日本語: 汲み上げを終了すると、予約済みの再試行は取り消される: fd が閉じた後に書き込んではならない。
      fsCapture.writes
        .shift()!
        .callback(
          Object.assign(new Error('write EAGAIN'), { code: 'EAGAIN' }),
          0,
        );
      fsCapture.reads.shift()!.callback(eio(), 0);
      const writesAtClose = fsCapture.writes.length;
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(fsCapture.writes).toHaveLength(writesAtClose);
      expectFdClosed(pty);
    } finally {
      await cleanup();
    }
  });

  // 【補足】書き込みの EIO は「子が終了した後の後片付け中に起こる想定内の競合」として扱い、何も報告しないこと。
  it('treats a write EIO as the expected teardown race and reports nothing', async () => {
    const cleanup = armFsCapture();
    try {
      const pty = ownedSpawn('/bin/sh', ['-c', 'sleep 30']);
      const errors: Error[] = [];
      pty.on('error', (error: Error) => errors.push(error));
      pty.write('keystroke');
      expect(fsCapture.writes).toHaveLength(1);
      expect(pty.stats.writeActive).toBe(true);

      // The child is gone; the write queue is dropped and nothing is
      // reported — the pump's read side owns the teardown, matching the
      // wrapper's swallowed EIO.
      // 日本語: 子はもういない。書き込みキューは破棄され、何も報告されない —— 後片付けは汲み上げの読み取り側が担当する。
      // これはラッパーが EIO を握りつぶすのと同じ挙動である。
      fsCapture.writes
        .shift()!
        .callback(Object.assign(new Error('write EIO'), { code: 'EIO' }), 0);
      expect(errors).toHaveLength(0);
      expect(pty.stats.writeQueuedBytes).toBe(0);
      expect(pty.stats.writeActive).toBe(false);

      fsCapture.reads.shift()!.callback(eio(), 0);
      expectFdClosed(pty);
    } finally {
      await cleanup();
    }
  });

  // 【補足】後片付け由来ではない書き込みエラー（EPIPE など）は 'error' で報告し、その際 errno の code を保持すること。
  it('reports a non-teardown write error with its errno code preserved', async () => {
    const cleanup = armFsCapture();
    try {
      const pty = ownedSpawn('/bin/sh', ['-c', 'sleep 30']);
      const errors: Error[] = [];
      pty.on('error', (error: Error) => errors.push(error));
      pty.write('keystroke');

      fsCapture.writes
        .shift()!
        .callback(
          Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }),
          0,
        );
      // Every downstream classifier keys on `code`; rewrapping without it
      // escapes isExpectedPtyRaceError and becomes an uncaught exception.
      // 日本語: 下流のすべての分類処理は `code` をキーにしている。code なしで包み直すと isExpectedPtyRaceError の判定を
      // すり抜け、捕捉されない例外になってしまう。
      expect(errors).toHaveLength(1);
      expect(errors[0]!.message).toContain('pty write failed:');
      expect((errors[0] as NodeJS.ErrnoException).code).toBe('EPIPE');

      fsCapture.reads.shift()!.callback(eio(), 0);
      expectFdClosed(pty);
    } finally {
      await cleanup();
    }
  });
});
