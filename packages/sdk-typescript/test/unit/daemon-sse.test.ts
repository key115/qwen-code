/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: daemon から届く SSE（Server-Sent Events）ストリームのパーサー
// src/daemon/sse.ts の parseSseStream / parseNamedSseStream の単体テスト。
// SSE は `id: 1\nevent: x\ndata: {...}\n\n` のように「フィールド行の並び + 空行」で 1 フレームを表す
// テキスト形式。parseSseStream は fetch のレスポンスボディ（ReadableStream<Uint8Array>）を受け取り、
// フレームごとの data を JSON として解析して DaemonEvent を順に yield する非同期ジェネレーター。
// RestSseTransport（イベント購読）や DaemonClient.streamSessionBtw() などから使われる。
// 主に次を検証する:
//   - 正常系: 複数フレーム、チャンク境界をまたぐフレーム、CRLF、コメント行・retry 行の読み飛ばし。
//   - 防御: 不正 JSON・形の合わないイベント・不正な id のフレームを捨てる。16 MiB 超の区切りなしデータは
//     SseFramingError（メモリを使い果たさないための上限）。
//   - 中断: AbortSignal で中断したら、バッファ済みのフレームも含めそれ以上届けず、元ストリームを cancel する。
//     中断に伴う read() の reject は利用者に投げずに正常終了扱いにする。
import { describe, it, expect } from 'vitest';
import {
  parseNamedSseStream,
  parseSseStream,
  SseFramingError,
  type NamedSseFrame,
} from '../../src/daemon/sse.js';
import type { DaemonEvent } from '../../src/daemon/types.js';

// 【補足】テスト用ヘルパー: 文字列全体を 1 チャンクとして流して閉じる ReadableStream を作る。
function bodyFromString(s: string): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(encoder.encode(s));
      controller.close();
    },
  });
}

// 【補足】テスト用ヘルパー: 複数チャンクに分けて流す（ネットワークで任意の位置で分割される状況の再現）。
function bodyFromChunks(chunks: string[]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const c of chunks) controller.enqueue(encoder.encode(c));
      controller.close();
    },
  });
}

// 【補足】テスト用ヘルパー: 非同期イテラブルを最大 max 件まで配列に集める（無限ストリーム対策の上限付き）。
async function collect(
  iter: AsyncIterable<DaemonEvent>,
  max = 100,
): Promise<DaemonEvent[]> {
  const out: DaemonEvent[] = [];
  for await (const e of iter) {
    out.push(e);
    if (out.length >= max) break;
  }
  return out;
}

describe('parseSseStream', () => {
  // 【補足】1 回の read() で 3 フレーム分がまとめて届いても、1 件目を受け取った直後に abort したら
  // 残り 2 件（既にバッファ内にある）を届けず、元ストリームも cancel されることを確認する。
  it.each(['\n\n', '\r\n\r\n'])(
    'stops a buffered batch immediately after abort (%j)',
    async (separator) => {
      const controller = new AbortController();
      let cancelled = false;
      const body = new ReadableStream<Uint8Array>({
        start(stream) {
          stream.enqueue(
            new TextEncoder().encode(
              [1, 2, 3]
                .map((id) => `data: ${JSON.stringify({ id, v: 1, type: 'x' })}`)
                .join(separator) + separator,
            ),
          );
        },
        cancel() {
          cancelled = true;
        },
      });
      const events: number[] = [];
      for await (const event of parseSseStream(body, controller.signal)) {
        events.push(event.id!);
        controller.abort();
      }
      expect(events).toEqual([1]);
      expect(cancelled).toBe(true);
    },
  );

  // 【補足】pull（データ要求）の中でデータ投入と abort が同時に起きた場合、その読み取り結果は届けない。
  it('does not deliver a read that settles during cancellation', async () => {
    const controller = new AbortController();
    const body = new ReadableStream<Uint8Array>({
      pull(stream) {
        stream.enqueue(
          new TextEncoder().encode('data: {"v":1,"type":"x"}\n\n'),
        );
        controller.abort();
      },
    });
    expect(await collect(parseSseStream(body, controller.signal))).toEqual([]);
  });

  // 【補足】既に close 済み（全データ到着済み）のストリームでも、abort 後は残りのフレームを届けない。
  it.each(['\n\n', '\r\n\r\n'])(
    'stops a batch from an already-closed stream after abort (%j)',
    async (separator) => {
      const controller = new AbortController();
      const body = bodyFromString(
        [1, 2, 3]
          .map((id) => `data: ${JSON.stringify({ id, v: 1, type: 'x' })}`)
          .join(separator) + separator,
      );
      const events: number[] = [];
      for await (const event of parseSseStream(body, controller.signal)) {
        events.push(event.id!);
        controller.abort();
      }
      expect(events).toEqual([1]);
    },
  );

  // 【補足】空行で終わっていない未完成フレームがバッファに残った状態で、次の read() 待ち（parked）中に
  // abort した場合、ストリーム終了時の「末尾フレームのフラッシュ」を行わず、何も届けないことを確認する。
  it('does not flush a buffered tail after abort settles a parked read', async () => {
    const controller = new AbortController();
    let pulls = 0;
    let cancelled = false;
    let onParkedRead!: () => void;
    const parkedRead = new Promise<void>((resolve) => {
      onParkedRead = resolve;
    });
    const body = new ReadableStream<Uint8Array>(
      {
        pull(stream) {
          if (++pulls === 1) {
            stream.enqueue(
              new TextEncoder().encode('data: {"id":7,"v":1,"type":"x"}'),
            );
          } else {
            onParkedRead();
          }
        },
        cancel() {
          cancelled = true;
        },
      },
      // Avoid prefetch: the second pull must be the parser's next read,
      // after it has retained the unterminated frame in its buffer.
      // 先読み（prefetch）を避ける: 2 回目の pull は、パーサーが未完成フレームをバッファに保持した後の
      // 「次の read()」でなければならない。
      { highWaterMark: 0 },
    );
    const pending = collect(parseSseStream(body, controller.signal));
    await parkedRead;
    controller.abort();

    await expect(pending).resolves.toEqual([]);
    expect(cancelled).toBe(true);
    expect(pulls).toBe(2);
  });

  // 【補足】16 MiB 超のデータが届いたのと同時に abort された場合は、サイズ超過エラーではなく正常終了とする。
  it('completes cleanly when an oversized read settles during cancellation', async () => {
    const controller = new AbortController();
    let source!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({
      start(stream) {
        source = stream;
      },
    });
    const pending = collect(parseSseStream(body, controller.signal));
    source.enqueue(new Uint8Array(16 * 1024 * 1024 + 1).fill(0x78));
    controller.abort();

    await expect(pending).resolves.toEqual([]);
  });

  // 【補足】中断されていなければ、16 MiB を超えても区切り（空行）が来ないデータは SseFramingError で拒否する。
  it('rejects an oversized separator-free read without cancellation', async () => {
    const body = bodyFromString('x'.repeat(16 * 1024 * 1024 + 1));

    await expect(collect(parseSseStream(body))).rejects.toBeInstanceOf(
      SseFramingError,
    );
  });

  it('parses a single frame', async () => {
    const stream = bodyFromString(
      'id: 1\nevent: session_update\ndata: {"id":1,"v":1,"type":"session_update","data":"hello"}\n\n',
    );
    const events = await collect(parseSseStream(stream));
    expect(events).toHaveLength(1);
    expect(events[0]).toEqual({
      id: 1,
      v: 1,
      type: 'session_update',
      data: 'hello',
    });
  });

  it('parses multiple frames', async () => {
    const stream = bodyFromString(
      'id: 1\nevent: session_update\ndata: {"id":1,"v":1,"type":"session_update","data":"a"}\n\n' +
        'id: 2\nevent: session_update\ndata: {"id":2,"v":1,"type":"session_update","data":"b"}\n\n',
    );
    const events = await collect(parseSseStream(stream));
    expect(events.map((e) => e.id)).toEqual([1, 2]);
  });

  // 【補足】`retry:`（再接続間隔の指示）や `: heartbeat`（コロンで始まるコメント行＝接続維持用）だけの
  // フレームはイベントとして出さない。
  it('skips comment lines and retry directives', async () => {
    const stream = bodyFromString(
      'retry: 3000\n\n' +
        ': heartbeat\n\n' +
        'id: 1\nevent: x\ndata: {"id":1,"v":1,"type":"x","data":1}\n\n',
    );
    const events = await collect(parseSseStream(stream));
    expect(events).toHaveLength(1);
    expect(events[0]?.id).toBe(1);
  });

  it('still parses a frame whose FIRST line is a comment / retry (BRgq-)', async () => {
    // Per SSE spec, comment + retry are line-level, not frame-level.
    // An intermediary that prepends `: keep-alive` or `retry: …` to
    // every frame must NOT cause the embedded event to be dropped.
    //
    // 日本語
    // SSE の仕様では、コメントと retry は「行」単位の扱いであり、「フレーム」単位ではない。
    // 中継サーバー（プロキシ等）が各フレームの先頭に `: keep-alive` や `retry: …` を付け足しても、
    // その中のイベントが捨てられてはならない。
    const stream = bodyFromString(
      ': intermediary keep-alive\nid: 1\nevent: x\ndata: {"id":1,"v":1,"type":"x","data":"ok"}\n\n' +
        'retry: 5000\nid: 2\nevent: x\ndata: {"id":2,"v":1,"type":"x","data":"ok"}\n\n',
    );
    const events = await collect(parseSseStream(stream));
    expect(events.map((e) => e.id)).toEqual([1, 2]);
  });

  it('handles frames split across read chunks', async () => {
    const stream = bodyFromChunks([
      'id: 1\nevent: x\nda',
      'ta: {"id":1,"v":1,"type"',
      ':"x","data":42}\n\n',
    ]);
    const events = await collect(parseSseStream(stream));
    expect(events).toHaveLength(1);
    expect(events[0]?.data).toBe(42);
  });

  it('skips frames whose data is not valid JSON', async () => {
    const stream = bodyFromString(
      'id: 1\ndata: {bogus json\n\n' +
        'id: 2\nevent: x\ndata: {"id":2,"v":1,"type":"x","data":"ok"}\n\n',
    );
    const events = await collect(parseSseStream(stream));
    expect(events).toHaveLength(1);
    expect(events[0]?.id).toBe(2);
  });

  it('skips frames whose `id` is present but not a safe integer (BSP1-)', async () => {
    // `DaemonEvent.id` is `number | undefined`. A string / float /
    // unsafe-bigint id from a misbehaving proxy would break the
    // consumer's Last-Event-ID resume math (which does numeric
    // comparisons against the in-memory monotonic counter).
    //
    // 日本語
    // `DaemonEvent.id` の型は `number | undefined`。挙動のおかしいプロキシから文字列・小数・
    // 安全な整数範囲を超える id が来ると、利用側の Last-Event-ID による再開計算
    // （メモリ上の単調増加カウンターとの数値比較）が壊れてしまう。
    const stream = bodyFromString(
      'data: {"id":"1","v":1,"type":"x","data":"ok"}\n\n' + // string id （文字列の id）
        'data: {"id":1.5,"v":1,"type":"x","data":"ok"}\n\n' + // float id （小数の id）
        'data: {"id":9007199254740993,"v":1,"type":"x","data":"ok"}\n\n' + // > MAX_SAFE_INTEGER （Number で正確に表せる最大整数を超える）
        'data: {"id":-1,"v":1,"type":"x","data":"ok"}\n\n' + // negative — BX8Y1 rejects (id < 1) （負数。id < 1 なので拒否）
        'data: {"id":0,"v":1,"type":"x","data":"ok"}\n\n' + // zero — BX8Y1 rejects (id < 1) （ゼロ。id < 1 なので拒否）
        'data: {"v":1,"type":"x","data":"ok"}\n\n' + // no id — passes （id なしは通す）
        'data: {"id":42,"v":1,"type":"x","data":"ok"}\n\n', // ok （正常）
    );
    const events = await collect(parseSseStream(stream));
    // BX8Y1: id must be a safe integer ≥ 1 (the daemon's
    // Last-Event-ID parser only accepts non-negative decimals and
    // EventBus emits monotonic ids starting at 1; negative / zero
    // would diverge from the daemon's resume math).
    //
    // 日本語
    // BX8Y1: id は 1 以上の安全な整数でなければならない（daemon の Last-Event-ID パーサーは
    // 非負の 10 進数しか受け付けず、EventBus は 1 から始まる単調増加の id を発行する。
    // 負数やゼロは daemon 側の再開計算と食い違ってしまう）。
    // 【補足】BX8Y1 や BSP1- などはレビュー指摘の識別子（どの指摘に対応した検査かを示す目印）。
    expect(events.map((e) => e.id)).toEqual([undefined, 42]);
  });

  it('skips non-DaemonEvent JSON (null/primitive/array/shape-mismatch) — BQ9ze+BREsR guards', async () => {
    // `JSON.parse('null')` / `JSON.parse('[...]')` / objects missing
    // `v === 1` / `type: string` parse cleanly but aren't
    // `DaemonEvent`-shaped. The generator's static type is
    // `AsyncGenerator<DaemonEvent>` — yielding non-event values
    // would violate the runtime contract. The daemon never emits
    // any of these; defense-in-depth against misbehaving proxies.
    //
    // 日本語
    // `JSON.parse('null')` や `JSON.parse('[...]')`、`v === 1` や `type: string` を欠くオブジェクトは、
    // JSON としては問題なく解析できるが `DaemonEvent` の形をしていない。ジェネレーターの静的型は
    // `AsyncGenerator<DaemonEvent>` なので、イベントでない値を yield すると実行時の契約に違反する。
    // daemon 自身はこれらを送らないが、挙動のおかしいプロキシに対する多層防御（defense-in-depth）として弾く。
    const stream = bodyFromString(
      'id: 1\ndata: null\n\n' +
        'id: 2\ndata: 42\n\n' +
        'id: 3\ndata: "string"\n\n' +
        'id: 4\ndata: [1,2,3]\n\n' +
        'id: 5\ndata: {"v":1}\n\n' + // missing `type` （type が無い）
        'id: 6\ndata: {"v":2,"type":"x","data":"ok"}\n\n' + // wrong `v` （v が 1 でない）
        'id: 7\ndata: {"v":1,"type":42,"data":"ok"}\n\n' + // type not string （type が文字列でない）
        'id: 8\nevent: x\ndata: {"id":8,"v":1,"type":"x","data":"ok"}\n\n',
    );
    const events = await collect(parseSseStream(stream));
    // Only the well-formed frame should yield.
    // 正しい形のフレームだけが yield されるべき。
    expect(events.map((e) => e.id)).toEqual([8]);
  });

  // 【補足】最後のフレームが空行で終わっていなくても、ストリームが閉じたら取りこぼさず出力する。
  it('flushes a trailing frame with no terminating blank line on stream close', async () => {
    const stream = bodyFromString(
      'id: 1\nevent: x\ndata: {"id":1,"v":1,"type":"x","data":1}',
    );
    const events = await collect(parseSseStream(stream));
    expect(events).toHaveLength(1);
  });

  it('yields nothing for an empty stream', async () => {
    const stream = bodyFromString('');
    const events = await collect(parseSseStream(stream));
    expect(events).toEqual([]);
  });

  it('parses CRLF-delimited frames', async () => {
    // Some proxies / Node http servers normalize line endings to CRLF.
    // 一部のプロキシや Node の http サーバーは改行コードを CRLF（\r\n）に正規化することがある。
    const stream = bodyFromString(
      'id: 1\r\nevent: x\r\ndata: {"id":1,"v":1,"type":"x","data":1}\r\n\r\n' +
        'id: 2\r\nevent: x\r\ndata: {"id":2,"v":1,"type":"x","data":2}\r\n\r\n',
    );
    const events = await collect(parseSseStream(stream));
    expect(events.map((e) => e.id)).toEqual([1, 2]);
  });

  it('parses a mix of LF and CRLF frame separators', async () => {
    const stream = bodyFromString(
      'id: 1\nevent: x\ndata: {"id":1,"v":1,"type":"x","data":1}\n\n' +
        'id: 2\r\nevent: x\r\ndata: {"id":2,"v":1,"type":"x","data":2}\r\n\r\n',
    );
    const events = await collect(parseSseStream(stream));
    expect(events.map((e) => e.id)).toEqual([1, 2]);
  });

  it('accepts data: lines without a trailing space (per SSE spec)', async () => {
    const stream = bodyFromString(
      'id: 1\nevent: x\ndata:{"id":1,"v":1,"type":"x","data":"no-space"}\n\n',
    );
    const events = await collect(parseSseStream(stream));
    expect(events).toHaveLength(1);
    expect(events[0]?.data).toBe('no-space');
  });

  it('accumulates multiple data: lines per spec (joined by \\n)', async () => {
    // Per SSE field parsing, a frame with two `data:` lines yields a value
    // with a `\n` between them. JSON-encoded objects with embedded newlines
    // round-trip fine when re-parsed.
    //
    // 日本語
    // SSE のフィールド解析では、`data:` 行が 2 つあるフレームは、その間を `\n` でつないだ値になる。
    // 改行を含んだ JSON オブジェクトでも、再度パースすれば問題なく元に戻る（JSON は改行を空白として扱う）。
    const stream = bodyFromString(
      'id: 1\nevent: x\ndata: {"id":1,"v":1,"type":"x",\ndata: "data":"split"}\n\n',
    );
    const events = await collect(parseSseStream(stream));
    expect(events).toHaveLength(1);
    expect(events[0]?.data).toBe('split');
  });

  it('cancels the underlying reader on early consumer break', async () => {
    let cancelled = false;
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            'id: 1\nevent: x\ndata: {"id":1,"v":1,"type":"x","data":1}\n\n',
          ),
        );
        // Hold the stream open — we expect the consumer to cancel before
        // we send another frame.
        // ストリームは開いたままにする。次のフレームを送る前に、コンシューマーが cancel するはず。
      },
      cancel() {
        cancelled = true;
      },
    });
    for await (const _e of parseSseStream(body)) {
      // First event arrives; break out immediately.
      // 最初のイベントが届いたら、すぐにループを抜ける。
      break;
    }
    // The for-await break invokes the iterator's `return()`, which runs
    // the parser's finally block and calls `reader.cancel()` — that
    // propagates to the underlying ReadableStream's `cancel()`.
    //
    // 日本語
    // for-await の break はイテレーターの `return()` を呼び、それがパーサーの finally ブロックを実行して
    // `reader.cancel()` を呼ぶ。それが元の ReadableStream の `cancel()` まで伝わる。
    // 【補足】これが無いと、読み手が抜けた後も HTTP 接続が開いたままになり、リソースがリークする。
    expect(cancelled).toBe(true);
  });

  it('abort during read() returns cleanly instead of rethrowing (BlqF_)', async () => {
    // Some fetch impls (undici on abort) settle the in-flight
    // `reader.read()` with a rejection AFTER `reader.cancel()`
    // fires. `parseSseStream`'s public contract is "abort cancels
    // cleanly" — that rejection must NOT bubble to the consumer's
    // `for await`.
    //
    // 日本語
    // 一部の fetch 実装（abort 時の undici: Node.js 組み込みの HTTP クライアント）は、`reader.cancel()` の後に
    // 実行中だった `reader.read()` を reject で決着させる。`parseSseStream` の公開契約は
    // 「abort すればきれいに取り消される」なので、その reject を利用者の `for await` に伝えてはならない。
    const controller = new AbortController();
    const body = new ReadableStream<Uint8Array>({
      start(streamController) {
        // Enqueue one valid frame then go idle. Abort fires later;
        // on abort, error the controller (mimicking undici's
        // body-stream-aborted-mid-read behavior).
        // 有効なフレームを 1 つ投入してから待機状態にする。後で abort が発火したら、
        // controller をエラー状態にする（undici の「読み取り途中でボディストリームが中断される」挙動の再現）。
        streamController.enqueue(
          new TextEncoder().encode(
            'id: 1\nevent: x\ndata: {"id":1,"v":1,"type":"x","data":1}\n\n',
          ),
        );
        controller.signal.addEventListener('abort', () => {
          streamController.error(
            new DOMException('BodyStreamBuffer was aborted', 'AbortError'),
          );
        });
      },
    });
    const events: number[] = [];
    const iter = parseSseStream(body, controller.signal);
    const firstFrame = await iter.next();
    if (!firstFrame.done) events.push(firstFrame.value.id ?? -1);
    controller.abort();
    // The for-await loop's next `read()` will reject due to the
    // streamController.error above. Pre-fix this rejection bubbled
    // to the consumer; the BlqF_ guard treats abort-while-aborted
    // as clean completion and `for await` exits cleanly.
    //
    // 日本語
    // for-await ループの次の `read()` は、上の streamController.error により reject される。
    // 修正前はこの reject が利用者まで伝わっていた。BlqF_ のガードは「中断済みの状態での中断エラー」を
    // 正常終了として扱うため、`for await` は正常に抜ける。
    await expect(
      (async () => {
        for await (const ev of iter) {
          events.push(ev.id ?? -1);
        }
      })(),
    ).resolves.toBeUndefined();
    expect(events).toEqual([1]);
  });

  it('non-abort stream errors still bubble (BlqF_ guard scope)', async () => {
    // The clean-shutdown path is ONLY for signal-driven aborts.
    // Real upstream errors (network drop, malformed close) must
    // still reach the consumer so they can distinguish "user
    // cancelled" from "the daemon hung up on us".
    //
    // 日本語
    // 正常終了として扱う経路は、AbortSignal による中断の場合「だけ」。
    // 本当の上流エラー（ネットワーク切断、不正なクローズ）は利用者に届けなければならない。
    // そうでないと利用者は「自分でキャンセルした」のか「daemon に切られた」のかを区別できない。
    const body = new ReadableStream<Uint8Array>({
      start(streamController) {
        streamController.error(new Error('upstream network drop'));
      },
    });
    await expect(
      (async () => {
        for await (const _ev of parseSseStream(body)) {
          /* drain */
          // 読み捨てる（中身は使わずストリームを最後まで読むだけ）
        }
      })(),
    ).rejects.toThrow(/upstream network drop/);
  });

  it('flushes the TextDecoder on stream close so the last UTF-8 char is preserved', async () => {
    // "中" is 3 bytes in UTF-8 (0xE4 0xB8 0xAD). Split the byte stream
    // mid-character to simulate a chunk boundary that lands inside the
    // multi-byte sequence; without `decoder.decode()` flush at end-of-
    // stream the trailing byte would be dropped and the JSON parse would
    // fail.
    //
    // 日本語
    // "中" は UTF-8 で 3 バイト（0xE4 0xB8 0xAD）。文字の途中でバイト列を分割し、
    // チャンク境界がマルチバイト文字の内部に来る状況を再現する。ストリーム終端で
    // `decoder.decode()` によるフラッシュ（TextDecoder 内に保留中のバイトの吐き出し）をしないと、
    // 末尾のバイトが失われて JSON の解析に失敗する。
    const fullFrame =
      'id: 1\nevent: x\ndata: {"id":1,"v":1,"type":"x","data":"中"}';
    const bytes = new TextEncoder().encode(fullFrame);
    const splitAt = bytes.length - 1; // chop off the last byte （最後の 1 バイトだけを切り離す）
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes.slice(0, splitAt));
        controller.enqueue(bytes.slice(splitAt));
        controller.close();
      },
    });
    const events = await collect(parseSseStream(stream));
    expect(events).toHaveLength(1);
    expect(events[0]?.data as string).toBe('中');
  });

  // 【補足】parseNamedSseStream は event: 名付きフレーム（{ event, data }）を返す派生版。
  // parseSseStream と同じフレーミング処理（CRLF、マルチバイト末尾のフラッシュ、中断時の正常終了、
  // 16 MiB 上限）を共有していることを 1 つのテストでまとめて確認する。
  it('parseNamedSseStream shares CRLF framing, split multi-byte tail flush, abort cancellation, and 16 MiB cap', async () => {
    const crlfAndSplit =
      ': comment\r\n\r\nevent: start\r\ndata: {"v":1,"total":2}\r\n\r\nevent: session\ndata: {"v":1,"title":"中文"}';
    const bytes = new TextEncoder().encode(crlfAndSplit);
    const splitAt = bytes.length - 1;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes.slice(0, splitAt));
        controller.enqueue(bytes.slice(splitAt));
        controller.close();
      },
    });
    const frames: NamedSseFrame[] = [];
    for await (const frame of parseNamedSseStream(stream)) {
      frames.push(frame);
    }
    expect(frames).toEqual([
      { event: 'start', data: { v: 1, total: 2 } },
      { event: 'session', data: { v: 1, title: '中文' } },
    ]);

    // Abort while parked on read() exits cleanly
    // read() で待機中に abort されたら、正常終了（done: true）になる
    const abortController = new AbortController();
    const parkedBody = new ReadableStream<Uint8Array>({
      start(streamController) {
        abortController.signal.addEventListener('abort', () => {
          streamController.error(
            new DOMException('BodyStreamBuffer was aborted', 'AbortError'),
          );
        });
      },
    });
    const parkedIter = parseNamedSseStream(parkedBody, abortController.signal);
    const pendingNext = parkedIter.next();
    abortController.abort();
    await expect(pendingNext).resolves.toEqual({
      done: true,
      value: undefined,
    });

    // Overflowing 16 MiB without separator throws SseFramingError naming parseNamedSseStream
    // 区切りなしで 16 MiB を超えたら、メッセージに parseNamedSseStream を含む SseFramingError を投げる
    const hugeChunk = new TextEncoder().encode(
      'x'.repeat(16 * 1024 * 1024 + 8),
    );
    const hugeBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(hugeChunk);
      },
    });
    await expect(async () => {
      for await (const _ of parseNamedSseStream(hugeBody)) {
        // unreachable
        // ここには到達しない
      }
    }).rejects.toSatisfy(
      (err: unknown) =>
        err instanceof SseFramingError &&
        err.message.includes('parseNamedSseStream'),
    );
  });
});
