/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: http-client.ts の単体テスト。
//   - postJson(): プロバイダーへ JSON を POST し、応答本文を上限（MAX_RESPONSE_BYTES = 1 MiB）付きで読む
//     （providers.ts の各プロバイダー実装から呼ばれる）
//   - validateProviderBaseUrl(): 設定されたプロバイダー URL が安全か（HTTPS かループバック HTTP か等）を検査する
// fetch はグローバル関数なので vi.stubGlobal('fetch', ...) で差し替え、ReadableStream を自作して
// 「分割して届く本文」「終わらない本文」「途中で切れる本文」などを再現する。
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_RESPONSE_BYTES,
  postJson,
  validateProviderBaseUrl,
} from './http-client.js';

// Behavioral net for readBoundedBody's reader loop. The loop was rewritten
// from `for await (const chunk of response.body)` to an explicit getReader()
// loop — async-iterating a ReadableStream needs [Symbol.asyncIterator] on the
// TYPE, and that resolution flipped underneath the file when #8693's
// @types/jsdom install dragged lib.dom into this program (TS2504 on the
// `for await`). These tests pin what the rewrite must preserve: bounded
// accumulation, the oversize rejection, and — the easy one to drop —
// cancelling the stream on early exit, which `for await` used to do
// implicitly via iterator return().
//
// 日本語
// readBoundedBody のリーダーループ（読み込みループ）の振る舞いを守るための安全網。このループは
// `for await (const chunk of response.body)` から、明示的な getReader() ループに書き換えられた。
// ReadableStream を非同期反復するには「型」の上で [Symbol.asyncIterator] が必要だが、#8693 で
// @types/jsdom を導入した際に lib.dom がこのプログラムに引き込まれ、その型解決が知らないうちに変わって
// `for await` が TS2504 エラーになったためである。これらのテストは書き換え後も維持すべき点を固定する:
// 上限付きの蓄積、サイズ超過時の拒否、そして（最も落としやすい）途中で抜けるときのストリームのキャンセル。
// 最後の点は、以前は `for await` がイテレーターの return() を通じて暗黙に行っていた。

// 【補足】テスト用の応答を作るヘルパー。chunks を 1 回の pull（読み手からの要求）ごとに 1 つずつ流し、
// 全部流したら close する。読み手がキャンセルしたら onCancel を呼ぶので、キャンセルの有無を検査できる。
function streamingResponse(
  chunks: Uint8Array[],
  onCancel: () => void,
): Response {
  let next = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (next < chunks.length) {
        controller.enqueue(chunks[next]);
        next += 1;
      } else {
        controller.close();
      }
    },
    cancel() {
      onCancel();
    },
  });
  return new Response(body, {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

// 【補足】postJson に渡す最小限の引数（URL・認証ヘッダー・本文・中断シグナル）を作るヘルパー。
// `as const` で name をリテラル型 'authorization' に固定し、型定義の期待に合わせている。
function requestArgs() {
  return {
    url: new URL('https://provider.example/'),
    credentialHeader: {
      name: 'authorization' as const,
      value: 'Bearer test',
    },
    body: { q: 'x' },
    signal: new AbortController().signal,
  };
}

// 【補足】stubGlobal で差し替えた fetch を各テスト後に元に戻す。
afterEach(() => {
  vi.unstubAllGlobals();
});

// 【補足】応答本文の読み込み（上限付き）の検証。
describe('postJson bounded body reading', () => {
  // 【補足】2 つのチャンクに分かれて届いた本文を連結して正しく JSON パースでき、最後まで読み切った場合は
  // キャンセルが呼ばれない（正常な close で終わる）ことを確認する。
  it('assembles a multi-chunk body and parses it', async () => {
    const encoder = new TextEncoder();
    const payload = JSON.stringify({ answer: 42, pad: 'y'.repeat(4096) });
    const mid = Math.floor(payload.length / 2);
    const cancelled = vi.fn();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        streamingResponse(
          [
            encoder.encode(payload.slice(0, mid)),
            encoder.encode(payload.slice(mid)),
          ],
          cancelled,
        ),
      ),
    );

    await expect(postJson(requestArgs())).resolves.toEqual({
      answer: 42,
      pad: 'y'.repeat(4096),
    });
    // A fully-drained stream is closed, not cancelled.
    // （訳）最後まで読み切ったストリームは close されるのであって、cancel はされない。
    expect(cancelled).not.toHaveBeenCalled();
  });

  it('accepts a body of exactly MAX_RESPONSE_BYTES', async () => {
    // The bound is `total > MAX`, so a payload landing exactly on it passes.
    // （訳）上限判定は `total > MAX` なので、ちょうど上限に達する本文は通る。
    // 【補足】境界値テスト。`["` と `"]` の 4 バイトを差し引いてちょうど 1 MiB の JSON を作っている。
    const exact = `["${'a'.repeat(MAX_RESPONSE_BYTES - 4)}"]`;
    expect(exact.length).toBe(MAX_RESPONSE_BYTES);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        streamingResponse([new TextEncoder().encode(exact)], vi.fn()),
      ),
    );

    await expect(postJson(requestArgs())).resolves.toEqual([
      'a'.repeat(MAX_RESPONSE_BYTES - 4),
    ]);
  });

  it('rejects an over-budget stream AND cancels it', async () => {
    // No content-length header, so only the streaming bound can catch it.
    // （訳）content-length ヘッダーがないので、ストリーミング読み込み時の上限チェックだけが頼りになる。
    const chunk = new Uint8Array(512 * 1024);
    const cancelled = vi.fn();
    let enqueued = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        // Endless stream: the reject must come from the byte budget, and the
        // cancel is what stops this producer.
        // （訳）終わらないストリーム: 拒否はバイト数の上限から起きなければならず、このデータ生成側を止めるのは cancel である。
        controller.enqueue(chunk);
        enqueued += 1;
      },
      cancel() {
        cancelled();
      },
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(body, { status: 200 })),
    );

    await expect(postJson(requestArgs())).rejects.toThrow(
      'External context provider returned an invalid response.',
    );
    // `for await` cancelled the stream via its implicit iterator return();
    // the reader loop must do the same or the producer keeps running.
    //
    // 日本語
    // `for await` はイテレーターの暗黙の return() でストリームをキャンセルしていた。
    // リーダーループも同じことをしないと、データ生成側が動き続けてしまう。
    expect(cancelled).toHaveBeenCalledTimes(1);
    // Budget is 1 MiB: two 512 KiB chunks reach it, the third crosses it.
    // （訳）上限は 1 MiB: 512 KiB のチャンク 2 つで到達し、3 つ目で超える。
    // 【補足】ストリームは先読みで少し多めに enqueue されることがあるので、上限 4 回以内で止まればよいとしている。
    expect(enqueued).toBeLessThanOrEqual(4);
  });

  // 【補足】cancel() が非同期で完了を待たせる（Promise を返す）場合、その完了までエラーの通知（reject）を保留することを確認する。
  // cancelBarrier は手動で解決するまで終わらない Promise、cancelCalled は cancel が呼ばれたことを知るための Promise。
  // `let x!: T` の `!` は「後で必ず代入される」とコンパイラに伝える明確な代入アサーション（definite assignment assertion）。
  it('holds the oversize reject until a deferred cancellation settles', async () => {
    // `for await` awaited iterator return() before propagating, so a caller
    // retrying immediately could not overlap the old transport's teardown.
    //
    // 日本語
    // `for await` はエラーを伝える前にイテレーターの return() を await していたので、すぐにリトライする
    // 呼び出し元が古い通信の後始末と重なることはなかった。
    let resolveCancel!: () => void;
    const cancelBarrier = new Promise<void>((resolve) => {
      resolveCancel = resolve;
    });
    let cancelSeen!: () => void;
    const cancelCalled = new Promise<void>((resolve) => {
      cancelSeen = resolve;
    });
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(512 * 1024));
      },
      cancel() {
        cancelSeen();
        return cancelBarrier;
      },
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(body, { status: 200 })),
    );

    let rejected = false;
    let rejection: unknown;
    const pending = postJson(requestArgs()).catch((error: unknown) => {
      rejected = true;
      rejection = error;
    });

    await cancelCalled;
    // Let any racing microtasks land; the reject must still be on hold.
    // （訳）競合しうるマイクロタスクをすべて処理させる。それでも reject は保留されていなければならない。
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(rejected).toBe(false);

    resolveCancel();
    await pending;
    expect(rejected).toBe(true);
    expect((rejection as Error).message).toBe(
      'External context provider returned an invalid response.',
    );
  });

  // 【補足】JSON の途中まで受け取った後で接続が切れた場合、「不正な応答」ではなく「通信が完了しなかった」エラーに
  // 分類されることを確認する。
  it('maps a mid-stream read failure after partial data to a transport error', async () => {
    // The provider disconnects after sending part of the JSON: read() rejects
    // with the partial chunk already accumulated.
    //
    // 日本語
    // プロバイダーが JSON の一部を送った後に切断する: 一部のチャンクが既に蓄積された状態で read() が reject する。
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"answer":'));
      },
      pull(controller) {
        controller.error(new Error('connection reset'));
      },
    });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response(body, { status: 200 })),
    );

    await expect(postJson(requestArgs())).rejects.toThrow(
      'External context provider request did not complete.',
    );
    // Cleanup must still run: the reader lock is released on mid-read errors.
    // （訳）後始末は必ず実行されなければならない: 読み込み途中のエラーでもリーダーのロックが解放される。
    // 【補足】body.locked が false なら getReader() のロックが releaseLock() されている。ロックが残るとストリームを再利用・破棄できない。
    expect(body.locked).toBe(false);
  });

  // 【補足】不正な UTF-8 バイト列を含む本文は拒否されることを確認する（TextDecoder の fatal モードでデコードしているかの検証）。
  it('rejects a body that is not valid UTF-8', async () => {
    const cancelled = vi.fn();
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        // `{"a":"<invalid byte>"}`: the invalid byte sits inside otherwise-
        // valid JSON, so only fatal decoding rejects it — lax decoding would
        // resolve `{ a: '\uFFFD' }` and accept corrupted provider content.
        //
        // 日本語
        // `{"a":"<不正なバイト>"}`: 不正なバイト（0xff）はそれ以外は正しい JSON の内部にあるので、
        // 厳格（fatal）なデコードでしか拒否できない。緩いデコードだと `{ a: '�' }`（置換文字）として成功し、
        // 壊れたプロバイダーの内容を受け入れてしまう。
        streamingResponse(
          [
            new Uint8Array([
              0x7b, 0x22, 0x61, 0x22, 0x3a, 0x22, 0xff, 0x22, 0x7d,
            ]),
          ],
          cancelled,
        ),
      ),
    );

    await expect(postJson(requestArgs())).rejects.toThrow(
      'External context provider returned an invalid response.',
    );
  });
});

// 【補足】プロバイダー URL の安全性検査。資格情報を送る先なので、原則 HTTPS のみ、例外はローカルホスト（ループバック）の HTTP。
describe('validateProviderBaseUrl', () => {
  // 【補足】HTTPS と、127.0.0.1 / localhost / [::1] への HTTP は既定で許可される。
  it('accepts HTTPS and loopback HTTP by default', () => {
    expect(validateProviderBaseUrl('https://mem0.example.com').protocol).toBe(
      'https:',
    );
    expect(validateProviderBaseUrl('http://127.0.0.1:8080').hostname).toBe(
      '127.0.0.1',
    );
    expect(validateProviderBaseUrl('http://localhost:8080').hostname).toBe(
      'localhost',
    );
    expect(validateProviderBaseUrl('http://[::1]:8080').hostname).toBe('[::1]');
  });

  // 【補足】プロバイダーが allowInsecureHttp 設定に対応している場合（allowInsecureHttpHint: true）、
  // エラーメッセージで「この設定を true にすれば使える」と案内することを確認する。
  it('points at the allowInsecureHttp opt-in when the provider offers one', () => {
    expect(() =>
      validateProviderBaseUrl('http://192.0.2.1:8080', {
        allowInsecureHttpHint: true,
      }),
    ).toThrow('set "allowInsecureHttp": true');
  });

  // 【補足】wss:// など HTTP 以外のスキームは、allowInsecureHttp で解決できないので案内を出さないことを確認する。
  it('does not suggest the HTTP opt-in for non-HTTP schemes', () => {
    expect(() =>
      validateProviderBaseUrl('wss://mem0.internal:8443', {
        allowInsecureHttpHint: true,
      }),
    ).toThrow('Provider URL must use HTTPS or loopback HTTP.');
  });

  // 【補足】ループバック以外の HTTP は、allowInsecureHttp: true を明示した場合だけ許可される。
  it('rejects non-loopback HTTP unless explicitly allowed', () => {
    expect(() => validateProviderBaseUrl('http://192.0.2.1:8080')).toThrow(
      'Provider URL must use HTTPS or loopback HTTP.',
    );
    expect(
      validateProviderBaseUrl('http://192.0.2.1:8080', {
        allowInsecureHttp: true,
      }).hostname,
    ).toBe('192.0.2.1');
  });

  // 【補足】HTTP を許可していても、URL にユーザー情報（key@host）やパスを含むものは拒否する。
  // 資格情報が URL に埋め込まれてログに残る事故や、パス指定による想定外のエンドポイントへの送信を防ぐ。
  it('still rejects credentialed and pathed URLs when HTTP is allowed', () => {
    expect(() =>
      validateProviderBaseUrl('http://key@192.0.2.1:8080', {
        allowInsecureHttp: true,
      }),
    ).toThrow('Provider URL must not contain credentials');
    expect(() =>
      validateProviderBaseUrl('http://192.0.2.1:8080/prefix', {
        allowInsecureHttp: true,
      }),
    ).toThrow('Provider URL must not contain credentials, path');
  });
});
