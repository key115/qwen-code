/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Deterministic wrapper tests: no native addon, fd, process or signal exists.
// 日本語: 決定的（deterministic）なラッパーのテスト。ネイティブアドオン・fd・プロセス・シグナルは一切存在しない。
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { getPtyBudgetStats, spawn } from './bun-pty.js';

// 【補足】このファイルの役割: bun-pty.ts（Bun ランタイム用の PTY = 疑似端末バックエンド）の
// 「データ・終了の配送（delivery）」まわりを、本物の端末を使わずに検証するテスト。
// node:module（ネイティブアドオンの読み込み）と node:fs（マスター fd の read/write/close）を丸ごとモックし、
// テスト側が「いつ・何バイト読めたか」「いつ子プロセスが終了したか」を手で発生させる。
// これにより、タイミングに依存しがちな次の契約を再現性よく確かめられる:
// - 購読者（onData / onExit / 'error' リスナー）が例外を投げても、後続の購読者への配送や予算の返却が止まらないこと
// - 一時停止中に保持したバイト数がプロセス全体の予算（getPtyBudgetStats）に計上され、配送後に返却されること
// - 書き込みキューの上限超過は 'error'（QWEN_PTY_WRITE_LIMIT）で明示的に失敗し、onExit は偽造されないこと
// 本物の PTY を使う統合寄りのテストは bun-pty.test.ts / bun-pty.node-bun.test.ts にある。

// The product spawn entry rejects Windows; these fake-I/O tests do not
// validate ConPTY and must not claim that platform as covered.
// 日本語: 製品の spawn 入口は Windows を拒否する。これらの偽 I/O テストは ConPTY を検証しないので、
// そのプラットフォームをカバーしているかのように主張してはならない。
// 【補足】it.runIf(条件) は条件が真のときだけ実行する it。名前を test にして以降のテスト定義に使う。
const test = it.runIf(process.platform !== 'win32');

// 【補足】モック間で共有する状態。vi.mock() のファクトリーはファイル先頭へ巻き上げ（hoist）られて
// import より先に実行されるため、そこから参照する変数は vi.hoisted() で同じく先に作っておく必要がある。
// - read: 保留中の fs.read 呼び出し（読み込み先バッファと完了コールバック）。テストが output()/eof() で完了させる。
// - exit: ネイティブ fork に渡された終了コールバック。テストが io.exit!(code, signal) で子の終了を模擬する。
// - closes / writes: closeSync / write の呼び出し記録。
const io = vi.hoisted(() => ({
  read: null as null | {
    buffer: Buffer;
    done: (error: NodeJS.ErrnoException | null, bytes: number) => void;
  },
  exit: null as null | ((code: number, signal: number) => void),
  closes: vi.fn(),
  writes: vi.fn(),
}));
// 【補足】ネイティブアドオンの偽物。createRequire() が返す require 関数は、どのパスを読んでも
// fork / resize を持つオブジェクトを返す。fork の最後の引数（終了コールバック）を io.exit に保存しておく。
vi.mock('node:module', () => ({
  createRequire: () =>
    Object.assign(
      () => ({
        fork: (...args: unknown[]) => {
          io.exit = args[args.length - 1] as typeof io.exit;
          return { pid: 424242, fd: 424243, pty: 'fake' };
        },
        resize: vi.fn(),
      }),
      { resolve: () => '/fixture/node-pty/lib/index.js' },
    ),
}));
// 【補足】node:fs の偽物。fs.read は即座には完了させず、コールバックを io.read に保存するだけ
// （＝「データがまだ来ていない」状態）。テストが output() / eof() で好きなタイミングに完了させる。
vi.mock('node:fs', () => ({
  existsSync: () => true,
  read: (
    _fd: number,
    buffer: Buffer,
    _offset: number,
    _length: number,
    _position: null,
    done: NonNullable<typeof io.read>['done'],
  ) => {
    io.read = { buffer, done };
  },
  write: io.writes,
  closeSync: io.closes,
}));

// 【補足】保留中の read を「bytes を読めた」として完了させる（子プロセスが出力を出したことの模擬）。
function output(bytes: Buffer) {
  const pending = io.read!;
  io.read = null;
  bytes.copy(pending.buffer);
  pending.done(null, bytes.length);
}
// 【補足】保留中の read を 0 バイトで完了させる（EOF = 出力の終わりの模擬）。
function eof() {
  const pending = io.read!;
  io.read = null;
  pending.done(null, 0);
}

// 【補足】各テストでフェイクタイマーを使い（再試行タイマーや終了排出のタイムアウトを手で進めるため）、
// process.kill をスパイして実際にシグナルを送らないようにする。
beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  vi.spyOn(process, 'kill').mockImplementation(() => true);
});
afterEach(() => {
  vi.clearAllTimers();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

// 【補足】一時停止中に保持した出力を resume() で再送するとき、1 番目の onData 購読者と 'error' リスナーが
// 両方とも例外を投げても:
// 1. resume() 自体は例外を投げない
// 2. 2 番目の購読者にも配送される（順序: first → error 通知 → second）
// 3. 保持していたバイト数がプロセス全体の予算から返却される
// 4. もう一度 resume() しても二重配送しない
// ことを確認する。購読者の不具合で予算が返却されないと、プロセス全体の上限に達して他の pty が止まってしまう。
test('refunds a paused replay even when data and error subscribers throw', () => {
  const baseline = getPtyBudgetStats();
  const pty = spawn('fake');
  const order: string[] = [];
  const first = vi.fn(() => {
    order.push('first');
    throw new Error('data boom');
  });
  const second = vi.fn(() => order.push('second'));
  const error = vi.fn(() => {
    order.push('error');
    throw new Error('error boom');
  });
  pty.onData(first);
  pty.onData(second);
  pty.on('error', error);
  try {
    pty.pause();
    output(Buffer.from('held bytes'));
    expect(first).not.toHaveBeenCalled();
    expect(second).not.toHaveBeenCalled();
    expect(getPtyBudgetStats().pausedHoldBytes).toBe(
      baseline.pausedHoldBytes + Buffer.byteLength('held bytes'),
    );
    expect(() => pty.resume()).not.toThrow();
    expect(first).toHaveBeenCalledExactlyOnceWith('held bytes');
    expect(second).toHaveBeenCalledExactlyOnceWith('held bytes');
    expect(error).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        message: 'pty data listener threw: data boom',
      }),
    );
    expect(order).toEqual(['first', 'error', 'second']);
    expect(getPtyBudgetStats().pausedHoldBytes).toBe(baseline.pausedHoldBytes);
    pty.resume();
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).toHaveBeenCalledTimes(1);
    expect(error).toHaveBeenCalledTimes(1);
    expect(getPtyBudgetStats().pausedHoldBytes).toBe(baseline.pausedHoldBytes);
  } finally {
    eof();
    io.exit!(0, 0);
  }
  expect(getPtyBudgetStats()).toEqual(baseline);
});

// 【補足】UTF-8 のマルチバイト文字の前半 2 バイト（0xe4 0xb8）だけを出力した状態で子が終了するケース。
// 終了時にデコーダーに残った不完全なバイト列は置換文字 '�' として最後に配送される（decoder tail）。
// その配送で購読者が例外を投げても、本物の終了コード 7 が onExit に届くことを確認する。
// io.exit の直後には onExit は呼ばれず、残り出力の排出タイムアウト（500ms）後に呼ばれる点にも注意。
test('preserves the real exit through a throwing decoder-tail delivery', () => {
  const baseline = getPtyBudgetStats();
  const pty = spawn('fake');
  const exit = vi.fn();
  const data = vi.fn(() => {
    throw new Error('tail boom');
  });
  const error = vi.fn(() => {
    throw new Error('error boom');
  });
  pty.onData(data);
  pty.on('error', error);
  pty.onExit(exit);
  try {
    output(Buffer.from([0xe4, 0xb8]));
    expect(data).not.toHaveBeenCalled();
    io.exit!(7, 0);
    expect(exit).not.toHaveBeenCalled();
    expect(() => vi.advanceTimersByTime(500)).not.toThrow();
    expect(data).toHaveBeenCalledExactlyOnceWith('\ufffd');
    expect(error).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        message: 'pty data listener threw: tail boom',
      }),
    );
    expect(exit).toHaveBeenCalledExactlyOnceWith({ exitCode: 7, signal: 0 });
  } finally {
    // The timeout logically closed the fake fd while one read was pending.
    // Complete that exact callback; no private state is overwritten.
    // 日本語: タイムアウトにより、読み取りが 1 つ保留中のまま偽の fd が論理的に閉じられた。
    // その保留中のコールバックをそのまま完了させる。内部の private な状態は一切上書きしない。
    eof();
  }
  expect(io.closes).toHaveBeenCalledOnce();
  expect(getPtyBudgetStats()).toEqual(baseline);
});

// 【補足】onExit の 1 番目の購読者が例外を投げても、'error' で診断を通知しつつ、2 番目の購読者へ終了を届けること。
test('diagnoses an exit subscriber failure without skipping the next subscriber', () => {
  const baseline = getPtyBudgetStats();
  const pty = spawn('fake');
  const error = vi.fn(() => {
    throw new Error('error sink boom');
  });
  const exit = vi.fn();
  pty.on('error', error);
  pty.onExit(() => {
    throw new Error('exit boom');
  });
  pty.onExit(exit);
  eof();
  io.exit!(3, 0);
  expect(error).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ message: 'pty exit listener threw: exit boom' }),
  );
  expect(exit).toHaveBeenCalledExactlyOnceWith({ exitCode: 3, signal: 0 });
  expect(getPtyBudgetStats()).toEqual(baseline);
});

// 【補足】アイドル状態で、1 回目の書き込みが既定の書き込みキュー上限（1 MiB）を 1 バイト超えるケース。
// 書き込みは一切行われず（io.writes 未呼び出し）、'error' に QWEN_PTY_WRITE_LIMIT が通知され、
// onExit は呼ばれない（本物の終了ではないため偽の終了コードを作らない）こと、予算が増えていないことを確認する。
test('explicitly fails an idle first write above the unchanged budget', () => {
  const baseline = getPtyBudgetStats();
  const pty = spawn('fake');
  const error = vi.fn();
  const exit = vi.fn();
  pty.on('error', error);
  pty.onExit(exit);
  try {
    pty.write(Buffer.alloc(1024 * 1024 + 1));
    expect(error).toHaveBeenCalledWith(
      expect.objectContaining({ code: 'QWEN_PTY_WRITE_LIMIT' }),
    );
    expect(io.writes).not.toHaveBeenCalled();
    expect(exit).not.toHaveBeenCalled();
    expect(getPtyBudgetStats().writeQueueBytes).toBe(baseline.writeQueueBytes);
  } finally {
    eof();
    io.exit!(0, 0);
  }
  expect(getPtyBudgetStats()).toEqual(baseline);
});
