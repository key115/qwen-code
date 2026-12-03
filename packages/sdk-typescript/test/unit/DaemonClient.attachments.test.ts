/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DaemonClient,
  DaemonHttpError,
} from '../../src/daemon/DaemonClient.js';
import { DaemonAttachmentUploadError } from '../../src/daemon/DaemonAttachmentUploadError.js';
import type { DaemonTransport } from '../../src/daemon/DaemonTransport.js';

// 【補足】このファイルの役割: セッションへの添付ファイルのアップロード
// （DaemonClient.uploadSessionAttachment()。src/daemon/DaemonClient.ts）のテスト。
// デーモンが分割アップロード（chunk upload）に対応していれば、次の手順で送る:
//   1. GET /capabilities で対応機能を確認（discovery。結果は 60 秒キャッシュ）
//   2. POST .../attachment-uploads でアップロードを作成し uploadId を得る
//   3. POST .../chunks?offset=N で 512 KiB ずつ順番にバイト列を送る
//   4. POST .../complete で完了させ、添付の参照情報（reference）を受け取る
//   失敗時は DELETE で後片付けする。
// 小さいファイルや旧デーモンでは、1 回の POST .../attachments?... で済ませる。
// 再試行してよい場合（同じ内容の再送で安全な場合）と、してはいけない場合の区別が重要な観点。

// 【補足】CHUNK はチャンク 1 個の大きさ（512 KiB）。large は CHUNK + 3 バイトで、
// ちょうど 2 チャンク（512 KiB と 3 バイト）に分かれる大きさにしてある。
// reference はアップロード完了時にデーモンが返す添付の参照情報。
const CHUNK = 512 * 1024;
const ID = '12345678-1234-4234-8234-123456789abc';
const large = new Blob([new Uint8Array(CHUNK + 3).fill(0xa7)]);
const reference = {
  type: 'resource',
  attachmentId: 'file.bin',
  mimeType: 'application/octet-stream',
  size: large.size,
};
// 【補足】JSON 本文の Response を作る小さなヘルパー。
const json = (value: unknown, status = 200, headers = {}) =>
  new Response(JSON.stringify(value), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
interface Call {
  url: string;
  init: RequestInit;
}
// 【補足】正常に分割アップロードできるデーモンを模した偽の fetch と DaemonClient を作る。
// reply を渡すと特定の呼び出しだけ応答を差し替えられる（undefined を返せば既定動作、
// 例外を投げれば通信断を模擬）。calls に全呼び出しが記録される。
// 既定動作: capabilities → 分割対応、作成 → uploadId、チャンク → 新しい offset、
// DELETE → 204、それ以外（complete）→ reference。
function setup(
  reply?: (
    call: Call,
    index: number,
  ) => Response | Promise<Response> | undefined,
) {
  const calls: Call[] = [];
  const fetch = vi.fn(
    async (input: RequestInfo | URL, init: RequestInit = {}) => {
      const call = { url: String(input), init };
      calls.push(call);
      const overridden = await reply?.(call, calls.length - 1);
      if (overridden) return overridden;
      if (call.url.endsWith('/capabilities'))
        return json({ features: ['session_attachment_chunk_upload'] });
      if (init.method === 'DELETE') return new Response(null, { status: 204 });
      if (call.url.endsWith('/attachment-uploads'))
        return json({ uploadId: ID }, 201);
      if (call.url.includes('/chunks?'))
        return json({
          offset:
            Number(new URL(call.url).searchParams.get('offset')) +
            (init.body as Blob).size,
        });
      return json(reference);
    },
  );
  const client = new DaemonClient({
    baseUrl: 'http://daemon',
    token: 'secret',
    fetch: fetch as typeof globalThis.fetch,
  });
  const upload = (signal?: AbortSignal) =>
    client.uploadSessionAttachment(
      'session 1',
      large,
      'file.bin',
      'application/octet-stream',
      { signal, clientId: 'client-1' },
    );
  return { client, upload, calls, fetch };
}
// 【補足】偽タイマーを使うテストがあるので、毎回本物のタイマーに戻す。
afterEach(() => vi.useRealTimers());

describe('session attachment chunk client', () => {
  // 【補足】正常系。呼び出しは 5 回（capabilities・作成・チャンク 2 個・complete）。
  // 作成時の本文（名前・MIME 型・サイズ）、チャンクのサイズ（512 KiB と 3 バイト）、
  // チャンクを連結すると元のバイト列と完全一致すること、全リクエストに認証ヘッダー、
  // capabilities 以外にクライアント ID ヘッダーが付くことを確認する。
  it('sends byte-exact sequential chunks with identity and validates completion', async () => {
    const { upload, calls } = setup();
    await expect(upload()).resolves.toEqual(reference);
    expect(calls).toHaveLength(5);
    expect(JSON.parse(calls[1]!.init.body as string)).toEqual({
      name: 'file.bin',
      mimeType: 'application/octet-stream',
      size: large.size,
    });
    expect(
      new Headers(calls[1]!.init.headers).get('Content-Type')?.split(';')[0],
    ).toBe('application/json');
    const chunks = calls.filter(({ url }) => url.includes('/chunks?'));
    expect(chunks.map(({ init }) => (init.body as Blob).size)).toEqual([
      CHUNK,
      3,
    ]);
    expect(
      new Uint8Array(
        await new Blob(
          chunks.map(({ init }) => init.body as Blob),
        ).arrayBuffer(),
      ),
    ).toEqual(new Uint8Array(await large.arrayBuffer()));
    for (const { init } of chunks) {
      expect(new Headers(init.headers).get('Content-Type')?.split(';')[0]).toBe(
        'application/octet-stream',
      );
    }
    for (const { init } of calls) {
      expect(new Headers(init.headers).get('Authorization')).toBe(
        'Bearer secret',
      );
    }
    for (const { init } of calls.slice(1)) {
      expect(new Headers(init.headers).get('X-Qwen-Client-Id')).toBe(
        'client-1',
      );
    }
  });

  // 【補足】ACP トランスポートを使っていても、添付のアップロードは JSON-RPC 変換経路
  // （transport.fetch）を使わず、素の REST（restFetch）で送ること。バイナリを JSON-RPC に
  // 載せるのは非効率なため。
  it('uses direct REST with ACP transport for discovery, chunks and small uploads', async () => {
    const { fetch, calls } = setup();
    const transportFetch = vi.fn(async () => {
      throw new Error('Must use REST');
    });
    const transport: DaemonTransport = {
      type: 'acp-http',
      supportsReplay: true,
      connected: true,
      fetch: transportFetch,
      restFetch: fetch as typeof globalThis.fetch,
      async *subscribeEvents() {},
      dispose() {},
    };
    const client = new DaemonClient({ baseUrl: 'http://daemon', transport });
    await client.uploadSessionAttachment(
      's',
      large,
      'file.bin',
      'application/octet-stream',
    );
    await client.uploadSessionAttachment(
      's',
      new Blob(['small']),
      'file.bin',
      'application/octet-stream',
    );
    expect(transportFetch).not.toHaveBeenCalled();
    expect(calls.at(-1)!.url).toContain('/attachments?');
  });

  // 【補足】1 チャンク以下の小さなファイルは capabilities すら確認せず 1 回の POST で送る。
  // 分割非対応の旧デーモン（features に session_attachments しか無い）では、大きなファイルでも
  // 1 回の POST .../attachments?... にフォールバックする。
  it('uses one raw POST for small files and negotiated old daemons', async () => {
    const { client, calls } = setup(({ url }) =>
      url.endsWith('/capabilities')
        ? json({ features: ['session_attachments'] })
        : undefined,
    );
    await client.uploadSessionAttachment(
      's',
      new Blob([new Uint8Array(CHUNK)]),
      'x.bin',
      'application/octet-stream',
    );
    expect(calls).toHaveLength(1);
    await client.uploadSessionAttachment(
      's',
      large,
      'x.bin',
      'application/octet-stream',
    );
    expect(calls).toHaveLength(3);
    expect(calls[2]!.url).toContain('/attachments?');
  });

  // 【補足】同時に 3 件アップロードしても capabilities の確認は 1 回にまとめ（coalesce）、
  // その結果は 60 秒間キャッシュする。60 秒を過ぎたら再確認する。
  // vi.setSystemTime() は偽タイマー下で Date.now() の値を進める。
  it('coalesces discovery and caches only valid results for sixty seconds', async () => {
    vi.useFakeTimers();
    const { upload, calls } = setup();
    await Promise.all([upload(), upload(), upload()]);
    expect(
      calls.filter(({ url }) => url.endsWith('/capabilities')),
    ).toHaveLength(1);
    vi.setSystemTime(Date.now() + 60_001);
    await upload();
    expect(
      calls.filter(({ url }) => url.endsWith('/capabilities')),
    ).toHaveLength(2);
  });

  // 【補足】capabilities 確認の途中で client.dispose() した場合、遅れて届いたその結果を
  // キャッシュに入れないこと（古い接続の情報で後続の挙動が決まるのを防ぐ）。
  // 手順: 1 回目の確認を保留 → dispose → 2 回目の確認（features: [] → 1 回 POST）→
  // 1 回目を完了させても、以後のアップロードは 2 回目の結果（非分割）に従う。
  it('ignores an in-flight discovery result after disposal', async () => {
    let resolveFirst!: (response: Response) => void;
    const first = new Promise<Response>((resolve) => {
      resolveFirst = resolve;
    });
    let discoveries = 0;
    const { fetch, calls } = setup(({ url }) => {
      if (!url.endsWith('/capabilities')) return undefined;
      discoveries += 1;
      return discoveries === 1 ? first : json({ features: [] });
    });
    const transportFetch = vi.fn(async () => {
      throw new Error('Must use REST');
    });
    const transport: DaemonTransport = {
      type: 'acp-http',
      supportsReplay: true,
      connected: true,
      fetch: transportFetch,
      restFetch: fetch as typeof globalThis.fetch,
      async *subscribeEvents() {},
      dispose() {},
    };
    const client = new DaemonClient({ baseUrl: 'http://daemon', transport });
    const upload = () =>
      client.uploadSessionAttachment(
        's',
        large,
        'file.bin',
        'application/octet-stream',
      );

    const pending = upload();
    await vi.waitFor(() => expect(discoveries).toBe(1));
    client.dispose();
    await upload();
    resolveFirst(json({ features: ['session_attachment_chunk_upload'] }));
    await pending;
    await upload();

    expect(discoveries).toBe(2);
    expect(calls.at(-1)!.url).toContain('/attachments?');
    expect(transportFetch).not.toHaveBeenCalled();
  });

  // 【補足】capabilities の確認が失敗（形式不正・404・401）した場合は、黙って旧方式に
  // フォールバックせずエラーにする。認証エラーなどを隠さないため。
  it.each([
    json({ features: null }),
    json({ error: 'not found' }, 404),
    json({ error: 'unauthorized' }, 401),
  ])('never silently falls back on failed discovery', async (response) => {
    const { upload, calls } = setup(() => response);
    await expect(upload()).rejects.toBeInstanceOf(DaemonAttachmentUploadError);
    expect(calls).toHaveLength(1);
  });

  // 【補足】失敗した確認結果はキャッシュしないので、次のアップロードで再確認され成功する。
  it('retries discovery on the next upload after a failed probe', async () => {
    let discoveries = 0;
    const { upload, calls } = setup(({ url }) =>
      url.endsWith('/capabilities') && discoveries++ === 0
        ? json({ error: 'unavailable' }, 503)
        : undefined,
    );
    await expect(upload()).rejects.toBeInstanceOf(DaemonAttachmentUploadError);
    await expect(upload()).resolves.toEqual(reference);
    expect(discoveries).toBe(2);
    expect(calls.at(-1)!.url).toContain('/complete');
  });

  // 【補足】チャンク送信や complete の応答が通信断で失われても、同じ内容で再送すれば安全
  // （冪等: 何度送っても結果が同じ）なので再試行する。ただし作成（attachment-uploads）は
  // やり直さない（二重作成になるため）。再送するチャンクは同一の Blob であることも確認。
  // vi.runAllTimersAsync() は再試行の待ち時間（バックオフ）を一気に進める。
  it('retries identical append and complete after lost responses without creating again', async () => {
    vi.useFakeTimers();
    const seen = new Map<string, number>();
    const { upload, calls } = setup(({ url }) => {
      const count = seen.get(url) ?? 0;
      seen.set(url, count + 1);
      if (
        (url.includes('/chunks?offset=0') || url.endsWith('/complete')) &&
        count === 0
      )
        throw new TypeError('connection lost after commit');
      return undefined;
    });
    const result = upload();
    await vi.runAllTimersAsync();
    await expect(result).resolves.toEqual(reference);
    expect(
      calls.filter(({ url }) => url.endsWith('/attachment-uploads')),
    ).toHaveLength(1);
    const retried = calls.filter(({ url }) => url.includes('/chunks?offset=0'));
    expect(retried).toHaveLength(2);
    expect(retried[0]!.init.body).toBe(retried[1]!.init.body);
    expect(calls.filter(({ url }) => url.endsWith('/complete'))).toHaveLength(
      2,
    );
  });

  // 【補足】チャンク送信が明確な HTTP エラー（4xx）で拒否されたら、再試行も旧方式への
  // フォールバックもせず、即座に DELETE で後片付けして DaemonAttachmentUploadError を投げる。
  // 404 の場合だけ status は undefined（アップロード自体が消えた扱い）だが、httpStatus には
  // 実際の値が残る。
  it.each([400, 404, 409, 413, 415])(
    'fails chunk HTTP %s immediately and cleans up without legacy fallback',
    async (status) => {
      const { upload, calls } = setup(({ url }) =>
        url.includes('/chunks?') ? json({ code: 'failed' }, status) : undefined,
      );
      const failure = await upload().catch((error: unknown) => error);
      expect(failure).toBeInstanceOf(DaemonAttachmentUploadError);
      expect(failure).not.toBeInstanceOf(DaemonHttpError);
      expect((failure as DaemonAttachmentUploadError).status).toBe(
        status === 404 ? undefined : status,
      );
      expect((failure as DaemonAttachmentUploadError).httpStatus).toBe(status);
      expect(calls.at(-1)!.init.method).toBe('DELETE');
      expect(calls.filter(({ url }) => url.includes('/chunks?'))).toHaveLength(
        1,
      );
      expect(calls.some(({ url }) => url.includes('/attachments?'))).toBe(
        false,
      );
    },
  );

  // 【補足】デーモン形式でない（HTML の）413 は、途中のリバースプロキシの本文サイズ制限が
  // 原因である可能性が高いので、エラーメッセージで「reverse proxy」を示唆する。
  it('points generic chunk 413 responses to a request-body limit', async () => {
    const { upload } = setup(({ url }) =>
      url.includes('/chunks?')
        ? new Response('<html>413 Request Entity Too Large</html>', {
            status: 413,
          })
        : undefined,
    );
    const failure = await upload().catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(DaemonAttachmentUploadError);
    expect((failure as DaemonAttachmentUploadError).cause).toMatchObject({
      message: expect.stringContaining('reverse proxy'),
    });
  });

  // 【補足】デーモン自身のサイズ超過エラー（attachment_upload_too_large）の場合は、
  // プロキシのせいではないのでそのヒントを付けない。
  it('preserves the daemon size error without a proxy hint', async () => {
    const { upload } = setup(({ url }) =>
      url.includes('/chunks?')
        ? json({ code: 'attachment_upload_too_large' }, 413)
        : undefined,
    );
    const failure = await upload().catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(DaemonAttachmentUploadError);
    expect((failure as DaemonAttachmentUploadError).cause).not.toMatchObject({
      message: expect.stringContaining('reverse proxy'),
    });
  });

  // 【補足】作成前（uploadId がまだ無い）に invalid_client_id で拒否された場合は、呼び出し元が
  // クライアント ID を直して再試行できるよう、生の DaemonHttpError をそのまま返す。
  // 一方、作成後（チャンク送信中）なら DaemonAttachmentUploadError に包み、再実行はしない。
  it('preserves definitive pre-ID invalid_client_id for repair but never replays after an ID exists', async () => {
    const rejected = json({ code: 'invalid_client_id' }, 400);
    const first = setup(({ url }) =>
      url.endsWith('/attachment-uploads') ? rejected : undefined,
    );
    await expect(first.upload()).rejects.toBeInstanceOf(DaemonHttpError);
    const second = setup(({ url }) =>
      url.includes('/chunks?')
        ? json({ code: 'invalid_client_id' }, 400)
        : undefined,
    );
    await expect(second.upload()).rejects.toBeInstanceOf(
      DaemonAttachmentUploadError,
    );
  });

  // 【補足】作成リクエストの応答が失われた場合（サーバー側で作られたか不明＝曖昧）や、
  // 容量超過（capacity_exceeded の 429）の場合は、作成を再試行しない。呼び出しは
  // capabilities と作成の 2 回だけ。曖昧な作成を再送すると、サーバーにゴミが残る恐れがある。
  it('does not retry ambiguous create or capacity exhaustion', async () => {
    for (const response of [
      undefined,
      json({ code: 'attachment_upload_capacity_exceeded' }, 429, {
        'Retry-After': '1',
      }),
    ]) {
      const { upload, calls } = setup(({ url }) => {
        if (!url.endsWith('/attachment-uploads')) return undefined;
        if (response) return response;
        throw new TypeError('lost response');
      });
      await expect(upload()).rejects.toBeInstanceOf(
        DaemonAttachmentUploadError,
      );
      expect(calls).toHaveLength(2);
    }
  });

  // 【補足】明確なレート制限（429 + Retry-After: 1 秒）なら、指定どおり 1 秒待ってから再試行する
  // （999ms 時点ではまだ再試行していない）。ただし Retry-After が 600 秒のように全体の
  // 期限を超える場合は、待たずに失敗させる。
  it('honors Retry-After for definite rate rejection and stops at the deadline', async () => {
    vi.useFakeTimers();
    let attempts = 0;
    const { upload } = setup(({ url }) =>
      url.endsWith('/attachment-uploads') && attempts++ === 0
        ? json({ error: 'rate' }, 429, { 'Retry-After': '1' })
        : undefined,
    );
    const result = upload();
    await vi.advanceTimersByTimeAsync(999);
    expect(attempts).toBe(1);
    await vi.advanceTimersByTimeAsync(1);
    await expect(result).resolves.toEqual(reference);
    const second = setup(({ url }) =>
      url.includes('/chunks?')
        ? json({ error: 'rate' }, 429, { 'Retry-After': '600' })
        : undefined,
    );
    await expect(second.upload()).rejects.toBeInstanceOf(
      DaemonAttachmentUploadError,
    );
  });

  // 【補足】チャンクの応答ヘッダーは返ったが本文が届かず止まった（fetchTimeoutMs=20ms で中断）
  // 場合も、同じチャンクで再送して成功すること。終了後にタイマーが残っていない
  // （vi.getTimerCount() が 0。リーク防止）ことも確認する。
  it('retries a response-body timeout using the identical chunk', async () => {
    vi.useFakeTimers();
    let stalled = false;
    const { fetch, calls } = setup(({ url, init }) => {
      if (!url.includes('/chunks?') || stalled) return undefined;
      stalled = true;
      return new Response(
        new ReadableStream({
          start(controller) {
            init.signal?.addEventListener(
              'abort',
              () =>
                controller.error(
                  new DOMException('body aborted', 'AbortError'),
                ),
              { once: true },
            );
          },
        }),
      );
    });
    const client = new DaemonClient({
      baseUrl: 'http://daemon',
      fetch: fetch as typeof globalThis.fetch,
      fetchTimeoutMs: 20,
    });
    const result = client.uploadSessionAttachment(
      's',
      large,
      'file.bin',
      'application/octet-stream',
    );
    await vi.runAllTimersAsync();
    await expect(result).resolves.toEqual(reference);
    const chunks = calls.filter(({ url }) => url.includes('/chunks?offset=0'));
    expect(chunks).toHaveLength(2);
    expect(chunks[0]!.init.body).toBe(chunks[1]!.init.body);
    expect(vi.getTimerCount()).toBe(0);
  });

  // 【補足】一時的なエラー（503）の再試行は最大 2 回（チャンク送信は合計 3 回）まで。
  // また、クライアント既定のタイムアウトを無効（fetchTimeoutMs: 0）にしても、
  // 応答の無い転送は 5 分（300,000ms）で打ち切り、DELETE で後片付けすること。
  it('bounds transient retries at two and aborts a hung transfer at five minutes', async () => {
    vi.useFakeTimers();
    const first = setup(({ url }) =>
      url.includes('/chunks?')
        ? json({ error: 'unavailable' }, 503)
        : undefined,
    );
    const rejected = first.upload().catch((error: unknown) => error);
    await vi.runAllTimersAsync();
    expect(await rejected).toMatchObject({ httpStatus: 503 });
    expect(
      first.calls.filter(({ url }) => url.includes('/chunks?')),
    ).toHaveLength(3);
    const second = setup(({ url, init }) =>
      url.includes('/chunks?')
        ? new Promise<Response>((_resolve, reject) =>
            init.signal?.addEventListener(
              'abort',
              () => reject(init.signal?.reason),
              { once: true },
            ),
          )
        : undefined,
    );
    const client = new DaemonClient({
      baseUrl: 'http://daemon',
      fetch: second.fetch as typeof globalThis.fetch,
      fetchTimeoutMs: 0,
    });
    const timedOut = client
      .uploadSessionAttachment(
        's',
        large,
        'file.bin',
        'application/octet-stream',
      )
      .catch((error: unknown) => error);
    await vi.advanceTimersByTimeAsync(300_000);
    expect(await timedOut).toMatchObject({
      cause: expect.objectContaining({ name: 'TimeoutError' }),
    });
    expect(second.calls.at(-1)!.init.method).toBe('DELETE');
    expect(vi.getTimerCount()).toBe(0);
  });

  // 【補足】同時に進めるアップロードは 2 件まで（先着順 FIFO のスロットが 2 つ）。
  // 3 件目は待ち行列に入り、待っている間にキャンセルされたら、サーバー側にアップロードを
  // 一切作らずに（作成は 2 回のまま）呼び出し元の中断理由で reject する。
  // gates は complete の応答を保留し、好きなタイミングで完了させるための関数の配列。
  it('has two FIFO slots and cancelling a queued file creates no server upload', async () => {
    const gates: Array<() => void> = [];
    const { upload, calls } = setup(({ url }) =>
      url.endsWith('/complete')
        ? new Promise<Response>((resolve) =>
            gates.push(() => resolve(json(reference))),
          )
        : undefined,
    );
    const a = upload();
    const b = upload();
    const controller = new AbortController();
    const reason = new Error('queued cancellation');
    const c = upload(controller.signal);
    const check = c.catch((error: unknown) => error);
    await vi.waitFor(() => expect(gates).toHaveLength(2));
    controller.abort(reason);
    expect(await check).toBe(reason);
    expect(
      calls.filter(({ url }) => url.endsWith('/attachment-uploads')),
    ).toHaveLength(2);
    gates.splice(0).forEach((resolve) => resolve());
    await Promise.all([a, b]);
    const d = upload();
    await vi.waitFor(() => expect(gates).toHaveLength(1));
    gates[0]!();
    await d;
  });

  // 【補足】呼び出し元が中断したら、その中断理由（reason）をそのまま reject する。
  // 後片付けの DELETE には中断済みのシグナルを使い回さず、独立したシグナルを使う
  // （使い回すと DELETE も即中断され、サーバーにゴミが残る）。
  it('preserves caller abort reason and uses independent cleanup signal', async () => {
    const controller = new AbortController();
    const reason = new Error('cancel');
    const { upload, calls } = setup(({ url }) => {
      if (url.includes('/chunks?')) {
        controller.abort(reason);
        throw reason;
      }
      return undefined;
    });
    await expect(upload(controller.signal)).rejects.toBe(reason);
    const cleanup = calls.at(-1)!;
    expect(cleanup.init.method).toBe('DELETE');
    expect(cleanup.init.signal?.aborted).toBe(false);
  });

  // 【補足】デーモンの応答が矛盾している（offset が送った量と合わない、complete のサイズが
  // 違う）場合は成功扱いせずエラーにして DELETE で後片付けする。
  // また 8 MiB を超えるファイルは通信前に RangeError で拒否する（呼び出しは 0 回）。
  it('rejects invalid acknowledgements and file limits without silent success', async () => {
    for (const suffix of ['/chunks?offset=0', '/complete']) {
      const { upload, calls } = setup(({ url }) =>
        url.endsWith(suffix)
          ? json({ offset: 5, ...reference, size: 1 })
          : undefined,
      );
      await expect(upload()).rejects.toBeInstanceOf(
        DaemonAttachmentUploadError,
      );
      expect(calls.at(-1)!.init.method).toBe('DELETE');
    }
    const { client, calls } = setup();
    await expect(
      client.uploadSessionAttachment(
        's',
        new Blob([new Uint8Array(8 * 1024 * 1024 + 1)]),
        'x.bin',
        'application/octet-stream',
      ),
    ).rejects.toBeInstanceOf(RangeError);
    expect(calls).toHaveLength(0);
  });
});
