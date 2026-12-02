/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: acp-output.ts の createAcpOutput() の単体テスト（vitest）。
// ACP モードでは acpAgent.ts が createAcpOutput(process.stdout) で出力を作り、
// 終了時に output.close() を await して未送信の JSON-RPC フレームを吐き出す。
// ここでは本物の stdout の代わりに、write/final の完了タイミングを手動制御できる
// Node.js の Writable を自作して渡し、次の性質を検証する:
//   - close() は下層ストリームの finish（全データ書き出し完了）まで待つ
//   - close() 開始後の新規書き込みは拒否される
//   - close() は冪等（何度呼んでも同じ Promise、final は 1 回だけ）
//   - 書き込みエラー / final エラーが close() に正しく伝播する
//   - 排出が詰まったら 2000ms でタイムアウトし、ストリームを破棄してタイマーも残さない

import { Writable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createAcpOutput } from './acp-output.js';

// 【補足】イベントループを 1 周進めるヘルパー。setImmediate は I/O コールバックの後に
// 実行されるので、これを await すると保留中のストリーム処理やマイクロタスクが先に進む。
// 「まだ完了していないこと」を確認する前に、非同期処理に進む機会を与えるために使う。
const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve));

// 【補足】一部のテストは vi.useFakeTimers() で偽タイマーに切り替えるため、
// 各テスト後に必ず本物のタイマーへ戻し、他のテストへ影響が漏れないようにする。
afterEach(() => vi.useRealTimers());

describe('ACP EOF output', () => {
  // 【補足】検証内容: Web 側の writer.write() が resolve しても（小さいデータは
  // 内部バッファに入った時点で完了扱いになる）、close() は下層 Writable が実際に
  // 書き終わって finish するまで完了しないこと。
  // 手順: write コールバックを呼ばずに保持 → close() が未完了であることを確認 →
  // finishWrite() で書き込み完了させる → close() が完了し writableFinished=true になる。
  // 必要性: これが無いとプロセス終了時に stdout の末尾フレームが欠ける恐れがある。
  // `let finishWrite!: ...` の `!` は「確定代入アサーション」で、後で必ず代入されると
  // コンパイラに伝える TypeScript 構文（Java にはない）。
  it('waits for native finish even when a small Web write already resolved', async () => {
    let finishWrite!: () => void;
    const native = new Writable({
      write(_chunk, _encoding, callback) {
        finishWrite = callback;
      },
    });
    const output = createAcpOutput(native);
    const writer = output.stream.getWriter();
    await writer.write(new TextEncoder().encode('{}\n'));
    expect(native.writableLength).toBe(3);
    let closed = false;
    const closing = output.close().then(() => {
      closed = true;
    });

    await nextTurn();
    expect(closed).toBe(false);
    expect(native.writableFinished).toBe(false);
    finishWrite();
    await closing;
    expect(native.writableFinished).toBe(true);
    writer.releaseLock();
  });

  // 【補足】検証内容: highWaterMark=16 バイトの Writable に 256KiB 超のフレームを書き、
  // 背圧（backpressure）で書き込みが保留中の状態で close() を呼んでも、
  //   1. 保留中のフレームは最後まで欠けずに書き出される（chunks の連結 == frame）
  //   2. close() 開始後の書き込みは 'ACP output is closed' エラーで拒否される
  //   3. 最終的に下層ストリームは finish する
  // ことを確認する。lateWrite は .catch でエラー値を取り出し、resolves で比較している。
  it('finishes a backpressured frame before closing and refuses later frames', async () => {
    let finishWrite!: () => void;
    const chunks: Buffer[] = [];
    const native = new Writable({
      highWaterMark: 16,
      write(chunk: Buffer, _encoding, callback) {
        chunks.push(Buffer.from(chunk));
        finishWrite = callback;
      },
    });
    const output = createAcpOutput(native);
    const writer = output.stream.getWriter();
    const frame = new TextEncoder().encode(
      `${JSON.stringify({ text: 'x'.repeat(256 * 1024) })}\n`,
    );
    const writing = writer.write(frame);
    await nextTurn();
    const closing = output.close();
    const lateWrite = writer
      .write(new TextEncoder().encode('{"late":true}\n'))
      .catch((error: unknown) => error);

    finishWrite();
    await writing;
    await closing;
    await expect(lateWrite).resolves.toEqual(new Error('ACP output is closed'));
    expect(Buffer.concat(chunks)).toEqual(Buffer.from(frame));
    expect(native.writableFinished).toBe(true);
    writer.releaseLock();
  });

  // 【補足】検証内容: close() の冪等性。完了前・完了後のどちらで再度呼んでも
  // 同じ Promise インスタンスが返り（toBe は参照の同一性比較）、下層 Writable の
  // final（終了処理）は 1 回しか呼ばれないこと。シャットダウン経路が複数あっても
  // 二重クローズで壊れないことを保証する。final は vi.fn() のスパイで呼び出し回数を数える。
  it('reuses the close promise and only finalizes the native output once', async () => {
    const finalize = vi.fn((callback: (error?: Error | null) => void) =>
      callback(),
    );
    const native = new Writable({
      write(_chunk, _encoding, callback) {
        callback();
      },
      final: finalize,
    });
    const output = createAcpOutput(native);
    const closing = output.close();
    expect(output.close()).toBe(closing);
    await closing;
    expect(output.close()).toBe(closing);
    expect(finalize).toHaveBeenCalledOnce();
  });

  // 【補足】検証内容: 書き込みが EPIPE（読み手が閉じたパイプへの書き込み）で失敗した後に
  // close() を呼ぶと、close() は「不正状態」などの二次的なエラーではなく、
  // 元の書き込みエラー（同一インスタンス）で reject されること。
  // 実装側では writer.closed（drained）が元のエラーを保持しているので、それが伝わる。
  // Object.assign で Error に code プロパティを付け、Node.js のシステムエラーを模している。
  it('retains the original write error when EOF arrives after the stream errored', async () => {
    const error = Object.assign(new Error('reader closed'), { code: 'EPIPE' });
    const native = new Writable({
      highWaterMark: 1,
      write(_chunk, _encoding, callback) {
        callback(error);
      },
    });
    const output = createAcpOutput(native);
    const writer = output.stream.getWriter();
    await expect(writer.write(new Uint8Array([1]))).rejects.toBe(error);

    await expect(output.close()).rejects.toBe(error);
    writer.releaseLock();
  });

  // 【補足】検証内容: 下層 Writable の final（終了処理）がエラーを返した場合、
  // close() がそのエラーで reject されること（終了時の失敗を握りつぶさない）。
  it('propagates a native finish failure', async () => {
    const error = new Error('finish failed');
    const output = createAcpOutput(
      new Writable({
        write(_chunk, _encoding, callback) {
          callback();
        },
        final(callback) {
          callback(error);
        },
      }),
    );

    await expect(output.close()).rejects.toBe(error);
  });

  // 【補足】検証内容: write コールバックを永遠に呼ばない（相手が stdout を読まず詰まった）
  // Writable に対し、close() が 2000ms（OUTPUT_DRAIN_TIMEOUT_MS）で打ち切られること。
  // 手順:
  //   1. 書き込みを 1 件保留させてから偽タイマー（vi.useFakeTimers）に切り替え close() する
  //   2. 1999ms 時点ではまだ destroy されていない（境界値の確認）
  //   3. 2000ms でタイムアウトエラーにより reject され、下層ストリームが destroy される
  //   4. finish はしておらず、タイマーも残っていない（getTimerCount()=0）
  // 必要性: タイムアウトが無いと、詰まった出力のせいでプロセス終了が無期限に待たされる。
  // 偽タイマーを nextTurn() の後に有効化しているのは、setImmediate を使う nextTurn まで
  // 偽物にされて進まなくなるのを避けるため【推測】。
  it('bounds a stalled native write, destroys it, and clears the deadline', async () => {
    const native = new Writable({
      highWaterMark: 1,
      write() {},
    });
    const output = createAcpOutput(native);
    const writer = output.stream.getWriter();
    const writing = writer.write(new Uint8Array([1])).catch(() => {});
    await nextTurn();
    vi.useFakeTimers();
    const closing = output.close();
    const rejection = closing.catch((error: unknown) => error);

    await vi.advanceTimersByTimeAsync(1_999);
    expect(native.destroyed).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(rejection).resolves.toEqual(
      new Error('ACP output did not drain within 2000ms'),
    );
    await writing;
    expect(native.destroyed).toBe(true);
    expect(native.writableFinished).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    writer.releaseLock();
  });

  // 【補足】検証内容: close() が正常完了したら、タイムアウト用タイマーが clearTimeout で
  // 解除されること。完了後にタイマー数が 0 で、さらに 2000ms 進めても destroy が
  // 走らない（＝正常終了したストリームを後から誤って破棄しない）ことを確認する。
  // autoDestroy: false は、finish 後に Node.js が自動で destroy するのを止め、
  // 「タイマー経由で destroy されたか」を destroyed フラグで判別できるようにするための設定。
  // 最後の native.destroy() はテスト後の後始末。
  it('cancels the deadline after successful finish', async () => {
    const native = new Writable({
      write(_chunk, _encoding, callback) {
        callback();
      },
      autoDestroy: false,
    });
    const output = createAcpOutput(native);
    vi.useFakeTimers();

    await output.close();
    expect(vi.getTimerCount()).toBe(0);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(native.destroyed).toBe(false);
    native.destroy();
  });
});
