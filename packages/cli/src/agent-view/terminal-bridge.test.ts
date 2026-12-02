/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: terminal-bridge.ts の bridgeAgentViewTerminal() を検証する単体テスト。
// この関数は「stdin → PTY（疑似端末）への入力転送」と「PTY 出力 → stdout への書き出し」を
// 双方向に中継し、終了理由（'stdin-ended' か 'detached'）を返す。Agent View で
// バックグラウンドのエージェントセッションに端末をアタッチするときの中核部品で、
// supervisor-client.ts / supervisor-process.ts / pty-host-process.ts から呼ばれる。
// 実 PTY の代わりに FakeTerminalPty、stdout の代わりに各種 Writable を使い、次を検証する:
//   - 入力形式（AsyncIterable / Readable / Uint8Array のオフセット）の扱い
//   - デタッチ（AbortSignal）時のリスナー解除と、stdin を破棄しないこと
//   - 書き込み失敗・リサイズ失敗・dispose 失敗などのエラー耐性
//   - stdout のバックプレッシャー（書き込み待ち）時に PTY を一時停止/再開すること
import { Readable, Writable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import {
  bridgeAgentViewTerminal,
  type AgentViewTerminalBytes,
  type AgentViewTerminalDisposable,
  type AgentViewTerminalPty,
  type AgentViewTerminalSize,
} from './terminal-bridge.js';

describe('bridgeAgentViewTerminal', () => {
  // 【補足】AsyncIterable（非同期ジェネレーター）で与えた文字列/Buffer 混在の入力が PTY に順に
  // 書き込まれ、入力が尽きると 'stdin-ended' で終わることを検証する。
  it('writes AsyncIterable stdin bytes into the PTY', async () => {
    const pty = new FakeTerminalPty();
    const stdout = new MemoryWritable();

    await expect(
      bridgeAgentViewTerminal({
        stdin: bytes(['hello ', Buffer.from('world')]),
        stdout,
        pty,
      }),
    ).resolves.toEqual({ reason: 'stdin-ended' });

    expect(pty.input()).toBe('hello world');
  });

  // 【補足】subarray(1, 6) は元の ArrayBuffer を共有した「窓」なので、Buffer へ変換する際に
  // byteOffset/byteLength を無視すると前後の 0 バイトまで混入する。'hello' だけが届くことを確認する。
  it('preserves Uint8Array subarray offsets when writing stdin bytes', async () => {
    const pty = new FakeTerminalPty();
    const chunk = new Uint8Array([0, 104, 101, 108, 108, 111, 0]).subarray(
      1,
      6,
    );

    await expect(
      bridgeAgentViewTerminal({
        stdin: bytes([chunk]),
        stdout: new MemoryWritable(),
        pty,
      }),
    ).resolves.toEqual({ reason: 'stdin-ended' });

    expect(pty.input()).toBe('hello');
  });

  // 【補足】Node.js の Readable ストリーム（実際の process.stdin と同じ形）でも入力転送できることを検証する。
  it('writes Readable stdin bytes into the PTY', async () => {
    const pty = new FakeTerminalPty();

    await bridgeAgentViewTerminal({
      stdin: Readable.from([Buffer.from('abc'), Buffer.from('123')]),
      stdout: new MemoryWritable(),
      pty,
    });

    expect(pty.input()).toBe('abc123');
  });

  // 【補足】逆方向: PTY の出力（onData で通知されるバイト）が stdout に書き出されることを検証する。
  it('writes PTY output bytes to stdout', async () => {
    const pty = new FakeTerminalPty();
    const stdout = new MemoryWritable();
    const done = bridgeAgentViewTerminal({
      stdin: bytes(['input']),
      stdout,
      pty,
    });

    pty.emitData('output ');
    pty.emitData(Buffer.from('bytes'));

    await done;
    expect(stdout.output()).toBe('output bytes');
  });

  // 【補足】stdout への書き込みが失敗した（出力先の端末やソケットが閉じた）場合、例外にせず
  // 'detached' で終了することを検証する。セッション自体は生かしたまま、表示側だけ切り離すため。
  it('detaches when stdout write fails after output closes', async () => {
    const pty = new FakeTerminalPty();
    let releaseInput: (() => void) | undefined;
    const done = bridgeAgentViewTerminal({
      stdin: delayedInput((release) => {
        releaseInput = release;
      }),
      stdout: new FailingWritable(),
      pty,
    });

    pty.emitData('output');

    await expect(done).resolves.toEqual({ reason: 'detached' });
    releaseInput?.();
  });

  // 【補足】onResize で登録されたコールバック経由の端末サイズ変更が pty.resize() に転送されることを検証する。
  // delayedInput() で stdin の終了を遅らせ、ブリッジが動作中のうちにリサイズを発生させている。
  it('forwards resize events to the PTY', async () => {
    const pty = new FakeTerminalPty();
    let resize: ((size: AgentViewTerminalSize) => void) | undefined;
    let releaseInput: (() => void) | undefined;
    const done = bridgeAgentViewTerminal({
      stdin: delayedInput((release) => {
        releaseInput = release;
      }),
      stdout: new MemoryWritable(),
      pty,
      onResize: (callback) => {
        resize = callback;
      },
    });

    resize?.({ columns: 120, rows: 40 });
    releaseInput?.();
    await done;

    expect(pty.resizes).toEqual([{ columns: 120, rows: 40 }]);
  });

  // 【補足】pty.resize() が reject する Promise を返しても、未処理の Promise 拒否
  // （unhandledRejection: Node.js ではプロセスを落としうる）にならないことを検証する。
  // process.on('unhandledRejection') を一時的に監視し、呼ばれないことを確認している。
  it('swallows a rejecting pty.resize without an unhandled rejection', async () => {
    const unhandled = vi.fn();
    process.on('unhandledRejection', unhandled);
    try {
      let resize: ((size: AgentViewTerminalSize) => void) | undefined;
      let releaseInput: (() => void) | undefined;
      const pty: AgentViewTerminalPty = {
        write: () => {},
        onData: () => ({ dispose: () => {} }),
        resize: () => Promise.reject(new Error('pty gone')),
      };
      const done = bridgeAgentViewTerminal({
        stdin: delayedInput((release) => {
          releaseInput = release;
        }),
        stdout: new MemoryWritable(),
        pty,
        onResize: (callback) => {
          resize = callback;
        },
      });

      resize?.({ columns: 120, rows: 40 });
      // Let the rejected resize promise settle before ending the bridge.
      //
      // 日本語
      // ブリッジを終了する前に、失敗したリサイズ処理の Promise が確定するまで待つ。
      await new Promise((resolve) => setTimeout(resolve, 0));
      releaseInput?.();

      await expect(done).resolves.toEqual({ reason: 'stdin-ended' });
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      process.removeListener('unhandledRejection', unhandled);
    }
  });

  // 【補足】detachSignal（AbortController の中断シグナル）で切り離すと、以後の PTY 出力（'after'）は
  // stdout に流れず、PTY のデータリスナーが全て解除され、'detached' で終わることを検証する。
  it('disposes listeners and resolves when detached', async () => {
    const pty = new FakeTerminalPty();
    const stdout = new MemoryWritable();
    const controller = new AbortController();
    let releaseInput: (() => void) | undefined;
    const done = bridgeAgentViewTerminal({
      stdin: delayedInput((release) => {
        releaseInput = release;
      }),
      stdout,
      pty,
      detachSignal: controller.signal,
    });

    pty.emitData('before');
    controller.abort();
    pty.emitData('after');
    releaseInput?.();

    await expect(done).resolves.toEqual({ reason: 'detached' });
    expect(stdout.output()).toBe('before');
    expect(pty.listenerCount).toBe(0);
  });

  // 【補足】開始時点で既に中断済みのシグナルなら、入力を 1 バイトも PTY に書かずに即 'detached' になる。
  it('detaches immediately when the detach signal is already aborted', async () => {
    const pty = new FakeTerminalPty();
    const controller = new AbortController();
    controller.abort();

    await expect(
      bridgeAgentViewTerminal({
        stdin: bytes(['late input']),
        stdout: new MemoryWritable(),
        pty,
        detachSignal: controller.signal,
      }),
    ).resolves.toEqual({ reason: 'detached' });

    expect(pty.input()).toBe('');
  });

  // 【補足】デタッチ時に Readable の stdin を destroy しないことを検証する。stdin が process.stdin の場合、
  // 破棄すると CLI がデタッチ後に入力を読めなくなる（Agent View の一覧画面へ戻れない）ため。
  it('does not destroy Readable stdin when detached', async () => {
    const pty = new FakeTerminalPty();
    const stdin = new Readable({
      read() {},
    });
    const controller = new AbortController();
    const done = bridgeAgentViewTerminal({
      stdin,
      stdout: new MemoryWritable(),
      pty,
      detachSignal: controller.signal,
    });

    controller.abort();

    await expect(done).resolves.toEqual({ reason: 'detached' });
    expect(stdin.destroyed).toBe(false);
    stdin.destroy();
  });

  // 【補足】後片付けで 1 つの dispose() が例外を投げても、残り（resize リスナー）の dispose が
  // 続けて実行されることを検証する（リスナーのリーク防止）。
  it('continues disposing listeners after one dispose throws', async () => {
    const disposed: string[] = [];
    const pty: AgentViewTerminalPty = {
      write: () => {},
      onData: () => ({
        dispose: () => {
          disposed.push('data');
          throw new Error('dispose failed');
        },
      }),
      resize: () => {},
    };

    await expect(
      bridgeAgentViewTerminal({
        stdin: bytes([]),
        stdout: new MemoryWritable(),
        pty,
        onResize: () => ({
          dispose: () => {
            disposed.push('resize');
          },
        }),
      }),
    ).resolves.toEqual({ reason: 'stdin-ended' });

    expect(disposed).toEqual(['data', 'resize']);
  });

  // 【補足】初期化途中（onResize の登録）で例外が出た場合、それまでに登録した PTY データリスナーと
  // stdout の 'error' リスナーを解除してから例外を伝播することを検証する。
  it('cleans up setup listeners when resize registration throws', async () => {
    const disposed: string[] = [];
    const stdout = new MemoryWritable();
    const pty: AgentViewTerminalPty = {
      write: () => {},
      onData: () => ({
        dispose: () => {
          disposed.push('data');
        },
      }),
    };

    await expect(
      bridgeAgentViewTerminal({
        stdin: bytes([]),
        stdout,
        pty,
        onResize: () => {
          throw new Error('resize registration failed');
        },
      }),
    ).rejects.toThrow('resize registration failed');

    expect(disposed).toEqual(['data']);
    expect(stdout.listenerCount('error')).toBe(0);
  });

  // 【補足】デタッチ時、ブリッジは読み取り中のイテレーターの return() を呼んで停止させるが、
  // その return() が reject してもデタッチ自体は 'detached' で正常終了することを検証する。
  // next() は永遠に解決しない Promise にして「入力待ちのまま」を再現している。
  it('ignores iterator return rejections on detach', async () => {
    const pty = new FakeTerminalPty();
    const controller = new AbortController();
    const stdin: AsyncIterable<AgentViewTerminalBytes> = {
      [Symbol.asyncIterator]: () => ({
        next: () =>
          new Promise<IteratorResult<AgentViewTerminalBytes>>(() => {}),
        return: () => Promise.reject(new Error('return failed')),
      }),
    };
    const done = bridgeAgentViewTerminal({
      stdin,
      stdout: new MemoryWritable(),
      pty,
      detachSignal: controller.signal,
    });

    controller.abort();

    await expect(done).resolves.toEqual({ reason: 'detached' });
  });

  // 【補足】PTY への書き込みが失敗した（PTY が閉じた）場合も 'detached' で終わることを検証する。
  it('detaches when a PTY write fails', async () => {
    const pty: AgentViewTerminalPty = {
      write: () => Promise.reject(new Error('pty closed')),
      onData: () => ({ dispose: () => {} }),
    };

    await expect(
      bridgeAgentViewTerminal({
        stdin: bytes(['input']),
        stdout: new MemoryWritable(),
        pty,
      }),
    ).resolves.toEqual({ reason: 'detached' });
  });

  // 【補足】stdin の読み取り（入力ポンプ）が例外で失敗しても、保留中の stdout 書き込みが完了するまで
  // ブリッジは確定せず、完了後にその例外で reject することを検証する（出力の取りこぼし防止）。
  // DeferredWritable は書き込みコールバックを flush() まで保留するテスト用 Writable。
  it('drains pending stdout writes when the input pump fails', async () => {
    const pty = new FakeTerminalPty();
    const stdout = new DeferredWritable();
    const stdin: AsyncIterable<AgentViewTerminalBytes> = {
      [Symbol.asyncIterator]: () => ({
        next: () =>
          Promise.reject<IteratorResult<AgentViewTerminalBytes>>(
            new Error('stdin failed'),
          ),
      }),
    };

    const done = bridgeAgentViewTerminal({ stdin, stdout, pty });
    pty.emitData('output');

    // Let microtasks settle: the output write reaches DeferredWritable._write
    // (which defers the callback) and the pump failure reaches the finally.
    //
    // 日本語
    // マイクロタスクが落ち着くまで待つ。出力の書き込みが DeferredWritable._write に到達し、
    // そこでコールバックが保留される一方、転送処理の失敗は finally に到達する。
    await new Promise((resolve) => setTimeout(resolve, 0));

    // The bridge must not settle while the write callback is deferred.
    //
    // 日本語
    // 書き込みコールバックが保留中の間は、ブリッジの処理が確定してはいけない。
    let settled = false;
    void done.then(
      () => {
        settled = true;
      },
      () => {
        settled = true;
      },
    );
    await Promise.resolve();
    expect(settled).toBe(false);

    stdout.flush();
    await expect(done).rejects.toThrow('stdin failed');
    expect(stdout.output()).toBe('output');
  });

  // 【補足】バックプレッシャー（受け手の処理が追いつかない状態）の検証。highWaterMark=16 バイトの
  // stdout に 64 バイト書くと write() が false を返すので、ブリッジは pty.pause() で出力元を止め、
  // 'drain' イベントで pty.resume() する。これが無いと遅い端末で無制限にメモリへ溜まる。
  it('pauses the PTY source when stdout signals backpressure', async () => {
    const pty = new FakeTerminalPty();
    const stdout = new BackpressureWritable();
    let releaseInput: (() => void) | undefined;
    const done = bridgeAgentViewTerminal({
      stdin: delayedInput((release) => {
        releaseInput = release;
      }),
      stdout,
      pty,
    });

    pty.emitData('x'.repeat(64));

    // Let the chained write execute: stdout.write returns false, bridge pauses.
    //
    // 日本語
    // 連結された書き込みを実行させる。stdout.write が false を返すと、ブリッジは一時停止する。
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(pty.paused).toBe(true);

    // Flush stdout so the internal buffer drains and 'drain' fires.
    //
    // 日本語
    // 標準出力をフラッシュし、内部バッファーを空にして 'drain' を発生させる。
    stdout.flush();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(pty.paused).toBe(false);

    releaseInput?.();
    await done;
    expect(stdout.output()).toBe('x'.repeat(64));
  });

  // 【補足】PTY を一時停止したままデタッチすると、PTY が止まりっぱなしになり次のアタッチや
  // セッション本体の出力が詰まる。中断時にも resume() されることを検証する。
  it('resumes the PTY when the bridge aborts with a pending backpressured write', async () => {
    const pty = new FakeTerminalPty();
    const stdout = new BackpressureWritable();
    const controller = new AbortController();
    let releaseInput: (() => void) | undefined;
    const done = bridgeAgentViewTerminal({
      stdin: delayedInput((release) => {
        releaseInput = release;
      }),
      stdout,
      pty,
      detachSignal: controller.signal,
    });

    pty.emitData('x'.repeat(64));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(pty.paused).toBe(true);

    // Abort while the write callback is still deferred.
    //
    // 日本語
    // 書き込みコールバックがまだ保留中に中断する。
    controller.abort();
    releaseInput?.();

    // The bridge drains pending writes before settling, so flush the callback.
    //
    // 日本語
    // ブリッジは残りの書き込みを終えてから確定するので、保留中のコールバックを実行させる。
    stdout.flush();
    await expect(done).resolves.toEqual({ reason: 'detached' });
    expect(pty.paused).toBe(false);
  });
});

// 【補足】与えたチャンクを順に yield して終わる入力（即座に stdin-ended になる）。
async function* bytes(
  chunks: AgentViewTerminalBytes[],
): AsyncIterable<AgentViewTerminalBytes> {
  for (const chunk of chunks) {
    yield chunk;
  }
}

// 【補足】テストが release() を呼ぶまで入力を止めておく入力。ブリッジを「動作中」に保つために使う。
async function* delayedInput(
  registerRelease: (release: () => void) => void,
): AsyncIterable<AgentViewTerminalBytes> {
  await new Promise<void>((resolve) => {
    registerRelease(resolve);
  });
  yield 'late';
}

// 【補足】PTY の偽物。書き込まれた入力・リサイズ履歴・一時停止状態を記録し、emitData() で
// 任意の PTY 出力を発生させられる。listenerCount で dispose 漏れを検査する。
class FakeTerminalPty implements AgentViewTerminalPty {
  private readonly inputChunks: Buffer[] = [];
  private dataCallbacks: Array<(data: AgentViewTerminalBytes) => void> = [];
  readonly resizes: AgentViewTerminalSize[] = [];
  paused = false;

  get listenerCount(): number {
    return this.dataCallbacks.length;
  }

  write(data: Buffer): void {
    this.inputChunks.push(Buffer.from(data));
  }

  onData(
    callback: (data: AgentViewTerminalBytes) => void,
  ): AgentViewTerminalDisposable {
    this.dataCallbacks.push(callback);
    return {
      dispose: () => {
        this.dataCallbacks = this.dataCallbacks.filter(
          (item) => item !== callback,
        );
      },
    };
  }

  resize(size: AgentViewTerminalSize): void {
    this.resizes.push(size);
  }

  pause(): void {
    this.paused = true;
  }

  resume(): void {
    this.paused = false;
  }

  emitData(data: AgentViewTerminalBytes): void {
    for (const callback of this.dataCallbacks) {
      callback(data);
    }
  }

  input(): string {
    return Buffer.concat(this.inputChunks).toString('utf8');
  }
}

// 【補足】以下はテスト用の stdout 代替:
//   - MemoryWritable: 即座に書き込み完了し、内容を記録する
//   - DeferredWritable: 完了コールバックを flush() まで保留する
//   - FailingWritable: 常に書き込みエラーを返す
//   - BackpressureWritable: highWaterMark を小さくして早期にバックプレッシャーを発生させる
class MemoryWritable extends Writable {
  private readonly chunks: Buffer[] = [];

  override _write(
    chunk: Buffer,
    _encoding: BufferEncoding,
    callback: (error?: Error | null) => void,
  ): void {
    this.chunks.push(Buffer.from(chunk));
    callback();
  }

  output(): string {
    return Buffer.concat(this.chunks).toString('utf8');
  }
}

class DeferredWritable extends Writable {
  private readonly chunks: Buffer[] = [];
  private pending: Array<() => void> = [];

  override _write(
    chunk: Buffer,
    _encoding: BufferEncoding,
    callback: (error?: Error | null) => void,
  ): void {
    this.chunks.push(Buffer.from(chunk));
    this.pending.push(callback);
  }

  flush(): void {
    for (const cb of this.pending.splice(0)) cb();
  }

  output(): string {
    return Buffer.concat(this.chunks).toString('utf8');
  }
}

class FailingWritable extends Writable {
  override _write(
    _chunk: Buffer,
    _encoding: BufferEncoding,
    callback: (error?: Error | null) => void,
  ): void {
    callback(new Error('stdout closed'));
  }
}

class BackpressureWritable extends Writable {
  private readonly chunks: Buffer[] = [];
  private pending: Array<() => void> = [];

  constructor() {
    super({ highWaterMark: 16 });
  }

  override _write(
    chunk: Buffer,
    _encoding: BufferEncoding,
    callback: (error?: Error | null) => void,
  ): void {
    this.chunks.push(Buffer.from(chunk));
    this.pending.push(callback);
  }

  flush(): void {
    for (const cb of this.pending.splice(0)) cb();
  }

  output(): string {
    return Buffer.concat(this.chunks).toString('utf8');
  }
}
