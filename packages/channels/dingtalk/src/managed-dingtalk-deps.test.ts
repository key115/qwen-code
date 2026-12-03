/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: managed-dingtalk-deps.ts の createManagedDingtalkDeps() が返す本番用の
// 送信関数を、global fetch を偽物に差し替えて検証するテスト。主な対象は 2 つ:
// - sendWebhook: sessionWebhook（DingTalk が受信メッセージごとに渡す返信用 URL）へのテキスト送信。
//   長文の分割、URL 検証、プロキシ、チャンクごとの送信期限、結果の分類を確認する。
// - sendCardSegment: インタラクティブカードの作成（createAndDeliver）／更新（updateInstance）と、
//   アクセストークンのキャッシュ・失効時の再取得・結果の分類。
// 「結果の分類」とは、失敗を DingtalkWebhookFailure の definitive フラグで 2 種に分けること:
//   definitive: true  = 確実に届いていない（再送しても無駄・未送信として記録してよい）
//   definitive: false = 届いたか不明（unknown）。アダプター（managed-dingtalk-adapter.ts）が後で再試行・照合する。
// この区別を誤ると、届いた返信を二重送信したり、届いていない返信を送信済み扱いにしたりする。
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createManagedDingtalkDeps } from './managed-dingtalk-deps.js';
import { DINGTALK_MAX_CHUNK_LENGTH, splitChunks } from './markdown.js';

const WEBHOOK = 'https://oapi.dingtalk.com/robot/sendBySession?session=abc';

// 【補足】JSON 本文を持つ本物の Response（Fetch API の型）を作るヘルパー。偽 fetch の戻り値に使う。
function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

// A fetch double that answers after a fixed delay and rejects on abort, like a
// real fetch. The abort listener is load-bearing: a double that resolved on
// abort would let a shared budget truncate the tail on the wire while every
// assertion here still passed. Shared so the two witnesses that depend on it
// cannot drift apart.
//
// 日本語
// 一定の遅延の後に応答し、中断（abort）されたら reject する、本物の fetch と同じ振る舞いの fetch の代役。
// abort のリスナーが肝心: 中断時に resolve してしまう代役だと、共有の期限が実際の通信では後半のチャンクを
// 切り捨てているのに、ここのアサーションはすべて通ってしまう。これに依存する 2 つの検証がずれないよう共通化している。
const latencyFetch = (latencyMs: number) =>
  vi.fn(
    (_url: string, init: { signal: AbortSignal }) =>
      new Promise<Response>((resolve, reject) => {
        const timer = setTimeout(
          () => resolve(jsonResponse({ errcode: 0 })),
          latencyMs,
        );
        init.signal.addEventListener('abort', () => {
          clearTimeout(timer);
          reject(new Error('aborted'));
        });
      }),
  );

afterEach(() => {
  vi.unstubAllGlobals();
});

// 【補足】1 チャンク送信の結果分類の基本パターン: errcode 0 は成功、非 0 の errcode と 4xx は確定的失敗、
// 5xx と通信エラーは不明（届いた可能性がある）。
describe('managed DingTalk webhook classifier', () => {
  it('resolves on a zero errcode', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse({ errcode: 0 })),
    );
    const { sendWebhook } = createManagedDingtalkDeps();
    await expect(sendWebhook(WEBHOOK, 'hello')).resolves.toBeUndefined();
  });

  it('classifies a non-zero errcode as definitive', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse({ errcode: 310000, errmsg: 'expired' })),
    );
    const { sendWebhook } = createManagedDingtalkDeps();
    await expect(sendWebhook(WEBHOOK, 'hello')).rejects.toMatchObject({
      definitive: true,
    });
  });

  it('classifies a 4xx refusal as definitive', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse({}, 403)),
    );
    const { sendWebhook } = createManagedDingtalkDeps();
    await expect(sendWebhook(WEBHOOK, 'hello')).rejects.toMatchObject({
      definitive: true,
    });
  });

  it('classifies a 5xx failure as non-definitive', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse({}, 500)),
    );
    const { sendWebhook } = createManagedDingtalkDeps();
    await expect(sendWebhook(WEBHOOK, 'hello')).rejects.toMatchObject({
      definitive: false,
    });
  });

  it('classifies a network failure as non-definitive', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('connection dropped');
      }),
    );
    const { sendWebhook } = createManagedDingtalkDeps();
    await expect(sendWebhook(WEBHOOK, 'hello')).rejects.toMatchObject({
      definitive: false,
    });
  });
});

// 【補足】DingTalk の 1 メッセージあたりの上限（DINGTALK_MAX_CHUNK_LENGTH）を超える本文の分割送信の検証。
describe('managed DingTalk webhook chunking', () => {
  // 【補足】分割された各チャンクが上限以下で、順番どおりに連結すると元の本文に戻ることの確認。
  it('splits an over-long segment into provider-sized chunks in order', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ errcode: 0 }));
    vi.stubGlobal('fetch', fetchMock);
    const { sendWebhook } = createManagedDingtalkDeps();
    const text = 'x'.repeat(DINGTALK_MAX_CHUNK_LENGTH + 5_000);
    await sendWebhook(WEBHOOK, text);
    expect(fetchMock.mock.calls.length).toBeGreaterThan(1);
    const contents = fetchMock.mock.calls.map((call) => {
      const init = call[1] as { body: string };
      return (JSON.parse(init.body) as { text: { content: string } }).text
        .content;
    });
    for (const content of contents) {
      expect(content.length).toBeLessThanOrEqual(DINGTALK_MAX_CHUNK_LENGTH);
    }
    expect(contents.join('')).toBe(text);
  });

  // 【補足】最初のチャンクで確定的に拒否されたら、残りのチャンクは送らないことの確認（mockResolvedValueOnce で
  // 1 回目だけ失敗応答を返している）。
  it('a definitive chunk refusal stops the remaining chunks', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ errcode: 310000 }))
      .mockResolvedValue(jsonResponse({ errcode: 0 }));
    vi.stubGlobal('fetch', fetchMock);
    const { sendWebhook } = createManagedDingtalkDeps();
    const text = 'x'.repeat(DINGTALK_MAX_CHUNK_LENGTH + 5_000);
    await expect(sendWebhook(WEBHOOK, text)).rejects.toMatchObject({
      definitive: true,
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  // 【補足】1 チャンク目が届いた後に 2 チャンク目が確定的に拒否されたら、全体は「不明」扱いにすることの確認。
  it('a definitive refusal after a delivered chunk is unknown, not rejected (R10-2)', async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(jsonResponse({ errcode: 0 }))
      .mockResolvedValueOnce(jsonResponse({ errcode: 310000 }));
    vi.stubGlobal('fetch', fetchMock);
    const { sendWebhook } = createManagedDingtalkDeps();
    const text = 'x'.repeat(4_000); // two provider chunks （プロバイダー側で 2 チャンクになる）
    // The first chunk reached the user, so the segment is partially delivered:
    // it must settle unknown (re-drivable), never rejected (recorded as never
    // sent, then re-sent in full by the resend path).
    // 1 チャンク目はユーザーに届いているので、この区切り（segment）は部分的に配信済み: 結果は「不明」
    // （再送処理の対象）で確定させなければならず、「拒否」にしてはならない（拒否だと未送信として記録され、
    // 再送経路で全文が再び送られてしまう）。
    await expect(sendWebhook(WEBHOOK, text)).rejects.toMatchObject({
      definitive: false,
    });
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

// 【補足】応答の判定に正直であること（R2-2）: HTTP 200 でも本文が読めない・空・errcode が数値でない場合は
// 成功とみなさず「不明」にする。プロキシの遮断ページ（HTML）などを成功と誤認しないため。
describe('managed DingTalk webhook verdict honesty (R2-2)', () => {
  it('a 200 with an unreadable body is unknown, not accepted', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () => new Response('<html>proxy blocked</html>', { status: 200 }),
      ),
    );
    const { sendWebhook } = createManagedDingtalkDeps();
    await expect(sendWebhook(WEBHOOK, 'hello')).rejects.toMatchObject({
      definitive: false,
    });
  });

  it('a 200 with an empty body is unknown, not accepted', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('', { status: 200 })),
    );
    const { sendWebhook } = createManagedDingtalkDeps();
    await expect(sendWebhook(WEBHOOK, 'hello')).rejects.toMatchObject({
      definitive: false,
    });
  });

  it('a 200 with a string errcode is unknown, not accepted', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse({ errcode: '310000' })),
    );
    const { sendWebhook } = createManagedDingtalkDeps();
    await expect(sendWebhook(WEBHOOK, 'hello')).rejects.toMatchObject({
      definitive: false,
    });
  });
});

// 【補足】一時的なエラー（R2-3）: 再試行で回復しうる errcode（システム混雑 -1、流量制限 88 など）や
// HTTP 429/408/425 は「不明」、恒久的なもの（403 や 310000）は確定的失敗のままであることを確認する。
// it.each の `$errcode` はオブジェクト引数のプロパティ、`%i` は整数引数でテスト名に埋め込まれる。
describe('managed DingTalk webhook transient verdicts (R2-3)', () => {
  it.each([
    { errcode: 410100 },
    { errcode: -1 },
    { errcode: 130101 },
    { errcode: 88 },
  ])('errcode $errcode is transient (non-definitive)', async (body) => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse(body)),
    );
    const { sendWebhook } = createManagedDingtalkDeps();
    await expect(sendWebhook(WEBHOOK, 'hello')).rejects.toMatchObject({
      definitive: false,
    });
  });

  it.each([429, 408, 425])(
    'HTTP %i is retryable (non-definitive)',
    async (status) => {
      vi.stubGlobal(
        'fetch',
        vi.fn(async () => jsonResponse({}, status)),
      );
      const { sendWebhook } = createManagedDingtalkDeps();
      await expect(sendWebhook(WEBHOOK, 'hello')).rejects.toMatchObject({
        definitive: false,
      });
    },
  );

  it('HTTP 403 stays definitive', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse({}, 403)),
    );
    const { sendWebhook } = createManagedDingtalkDeps();
    await expect(sendWebhook(WEBHOOK, 'hello')).rejects.toMatchObject({
      definitive: true,
    });
  });

  it('a permanent errcode stays definitive', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse({ errcode: 310000 })),
    );
    const { sendWebhook } = createManagedDingtalkDeps();
    await expect(sendWebhook(WEBHOOK, 'hello')).rejects.toMatchObject({
      definitive: true,
    });
  });
});

// 【補足】Webhook URL の検証（R4-7）: https・既定ポート・DingTalk のホスト以外の URL には fetch せず確定的失敗に
// する。受信メッセージ中の sessionWebhook が偽装された場合に、任意のホストへ本文を送らないための防御。
describe('managed DingTalk webhook URL validation (R4-7)', () => {
  it.each([
    'http://evil.example/hook',
    'https://evil.example/hook',
    'https://oapi.dingtalk.com:8443/robot/sendBySession',
    'not-a-url',
  ])('rejects %s without fetching', async (url) => {
    const fetchMock = vi.fn(async () => jsonResponse({ errcode: 0 }));
    vi.stubGlobal('fetch', fetchMock);
    const { sendWebhook } = createManagedDingtalkDeps();
    await expect(sendWebhook(url, 'hello')).rejects.toMatchObject({
      definitive: true,
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('admits the provider sessionWebhook host', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ errcode: 0 }));
    vi.stubGlobal('fetch', fetchMock);
    const { sendWebhook } = createManagedDingtalkDeps();
    await expect(sendWebhook(WEBHOOK, 'hello')).resolves.toBeUndefined();
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });
});

// 【補足】プロキシ経由の送信（R6-1）: プロキシ指定時は undici の EnvHttpProxyAgent を dispatcher として
// fetch に渡し、送信後（成功・失敗とも）に破棄することを確認する。
describe('managed DingTalk webhook proxy (R6-1)', () => {
  it('carries a proxy dispatcher on the request when a proxy is configured', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ errcode: 0 }));
    vi.stubGlobal('fetch', fetchMock);
    const { sendWebhook } = createManagedDingtalkDeps(
      'http://proxy.internal:8080',
    );
    await sendWebhook(WEBHOOK, 'hello');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const init = fetchMock.mock.calls[0]![1] as { dispatcher?: unknown };
    expect(init.dispatcher).toBeDefined();
  });

  it('sends without a dispatcher when no proxy is configured', async () => {
    const fetchMock = vi.fn(async () => jsonResponse({ errcode: 0 }));
    vi.stubGlobal('fetch', fetchMock);
    const { sendWebhook } = createManagedDingtalkDeps();
    await sendWebhook(WEBHOOK, 'hello');
    const init = fetchMock.mock.calls[0]![1] as { dispatcher?: unknown };
    expect(init.dispatcher).toBeUndefined();
  });

  // 【補足】本物の undici の EnvHttpProxyAgent.prototype.destroy をスパイし、送信ごとに 1 回破棄されることを数える。
  it('destroys the proxy dispatcher after the send so it never leaks', async () => {
    const { EnvHttpProxyAgent } = await import('undici');
    const destroySpy = vi
      .spyOn(EnvHttpProxyAgent.prototype, 'destroy')
      .mockResolvedValue(undefined);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => jsonResponse({ errcode: 0 })),
    );
    const { sendWebhook } = createManagedDingtalkDeps(
      'http://proxy.internal:8080',
    );
    await sendWebhook(WEBHOOK, 'hello');
    expect(destroySpy).toHaveBeenCalledTimes(1);
    destroySpy.mockRestore();
  });

  it('destroys the proxy dispatcher on a failed send too (R12)', async () => {
    const { EnvHttpProxyAgent } = await import('undici');
    const destroySpy = vi
      .spyOn(EnvHttpProxyAgent.prototype, 'destroy')
      .mockResolvedValue(undefined);
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('connection dropped');
      }),
    );
    const { sendWebhook } = createManagedDingtalkDeps(
      'http://proxy.internal:8080',
    );
    // The leaking path is the failure path: the finally must run even when
    // the send throws, or every failed send strands a dispatcher.
    // リークが起きるのは失敗経路: 送信が例外を投げても finally が実行されなければならない。そうでないと
    // 失敗した送信のたびに dispatcher が置き去りになる。
    await expect(sendWebhook(WEBHOOK, 'hello')).rejects.toMatchObject({
      definitive: false,
    });
    expect(destroySpy).toHaveBeenCalledTimes(1);
    destroySpy.mockRestore();
  });

  it('constructs the dispatcher from the default namespace, as the bundled CJS interop exposes it (R6-1)', async () => {
    // In the bundled CLI a dynamic import of the CJS undici package is
    // default-only; a named destructure binds undefined and throws before the
    // POST. Simulate that shape so reverting to the named destructure reds.
    // バンドルされた CLI では、CJS パッケージである undici を動的 import すると default しか無い。名前付きの
    // 分割代入だと undefined が束縛され、POST の前に例外になる。その形を再現し、名前付き分割代入に戻すと
    // このテストが失敗する（赤くなる）ようにしている。
    // 【補足】vi.resetModules() + vi.doMock() + 動的 import で、undici の代役を使う新しいモジュールを読み込む。
    vi.resetModules();
    vi.doMock('undici', () => ({
      default: {
        EnvHttpProxyAgent: class {
          async destroy() {}
        },
      },
    }));
    try {
      const fetchMock = vi.fn(async () => jsonResponse({ errcode: 0 }));
      vi.stubGlobal('fetch', fetchMock);
      const fresh = await import('./managed-dingtalk-deps.js');
      const { sendWebhook } = fresh.createManagedDingtalkDeps(
        'http://proxy.internal:8080',
      );
      await expect(sendWebhook(WEBHOOK, 'hello')).resolves.toBeUndefined();
      expect(fetchMock).toHaveBeenCalledTimes(1);
      const init = fetchMock.mock.calls[0]![1] as { dispatcher?: unknown };
      expect(init.dispatcher).toBeDefined();
    } finally {
      vi.doUnmock('undici');
      vi.resetModules();
    }
  });
});

// 【補足】送信期限（#17173 R12）: 応答が止まっても 30 秒で中断され、永久に待ち続けないこと。
// vi.useFakeTimers() で時間をテストから進め、29 秒時点ではまだ未確定・30 秒で「不明」で確定することを確認する。
describe('managed DingTalk webhook send budget (#17173 R12)', () => {
  it('a stalled body is aborted at the 30s budget, not wedged forever', async () => {
    vi.useFakeTimers();
    try {
      // Headers arrive, the body never does: the read must be torn down by
      // the send budget, and the outcome is unknown (the provider may have
      // received the message), never a hang.
      // ヘッダーは届くが本文が届かない: 読み取りは送信期限で打ち切られねばならず、結果は「不明」（プロバイダーは
      // メッセージを受け取ったかもしれない）であって、ハングしてはならない。
      vi.stubGlobal(
        'fetch',
        vi.fn(
          async (_url: string, init: { signal: AbortSignal }) =>
            new Response(
              new ReadableStream({
                start(controller) {
                  init.signal.addEventListener('abort', () =>
                    controller.error(new Error('aborted')),
                  );
                },
              }),
              { status: 200, headers: { 'Content-Type': 'application/json' } },
            ),
        ),
      );
      const { sendWebhook } = createManagedDingtalkDeps();
      let settled = false;
      const sending = sendWebhook(WEBHOOK, 'hello').then(
        () => {
          settled = true;
        },
        (error) => {
          settled = true;
          throw error;
        },
      );
      const assertion = expect(sending).rejects.toMatchObject({
        definitive: false,
      });
      await vi.advanceTimersByTimeAsync(29_000);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1_000);
      await assertion;
      expect(settled).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('the budget is armed before the fetch, so a stalled header wait aborts too', async () => {
    vi.useFakeTimers();
    try {
      // No response at all: the budget must already be armed when fetch is
      // called. Arming it only around the body read would hang here.
      // 応答がまったく無い: fetch を呼ぶ時点で期限が既に仕掛けられていなければならない。本文の読み取りの
      // 周りだけで仕掛けると、ここでハングする。
      const fetchMock = vi.fn(
        (_url: string, init: { signal: AbortSignal }) =>
          new Promise<Response>((_resolve, reject) => {
            init.signal.addEventListener('abort', () =>
              reject(new Error('aborted')),
            );
          }),
      );
      vi.stubGlobal('fetch', fetchMock);
      const { sendWebhook } = createManagedDingtalkDeps();
      let settled = false;
      const sending = sendWebhook(WEBHOOK, 'hello').then(
        () => {
          settled = true;
        },
        (error) => {
          settled = true;
          throw error;
        },
      );
      const assertion = expect(sending).rejects.toMatchObject({
        definitive: false,
      });
      await vi.advanceTimersByTimeAsync(29_000);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1_000);
      await assertion;
      expect(fetchMock).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

// 【補足】チャンクごとの送信期限（#17173 R10）: 期限は全チャンク共有ではなくチャンクごとに 30 秒。
// 共有だと、遅いが進んでいる複数チャンクの送信が途中で打ち切られてしまう。
describe('managed DingTalk webhook per-chunk send budget (#17173 R10)', () => {
  // Headers arrive, the body never does: only the chunk's own budget can tear
  // this read down.
  // ヘッダーは届くが本文が届かない: この読み取りを打ち切れるのはそのチャンク自身の期限だけ。
  const stalledBody = (signal: AbortSignal): Response =>
    new Response(
      new ReadableStream({
        start(controller) {
          signal.addEventListener('abort', () =>
            controller.error(new Error('aborted')),
          );
        },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );

  // 【補足】1 チャンク目が 25 秒かかっても、2 チャンク目の期限は 2 チャンク目の開始から 30 秒であることの確認。
  it("a slow first chunk does not spend the second chunk's budget", async () => {
    vi.useFakeTimers();
    try {
      let call = 0;
      const fetchMock = vi.fn(
        async (_url: string, init: { signal: AbortSignal }) => {
          call += 1;
          if (call > 1) return stalledBody(init.signal);
          // Slow but progressing: the first chunk's body lands at 25s. （遅いが進んでいる: 1 チャンク目の本文は 25 秒で届く）
          return new Response(
            new ReadableStream({
              start(controller) {
                setTimeout(() => {
                  controller.enqueue(
                    new TextEncoder().encode(JSON.stringify({ errcode: 0 })),
                  );
                  controller.close();
                }, 25_000);
              },
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        },
      );
      vi.stubGlobal('fetch', fetchMock);
      const { sendWebhook } = createManagedDingtalkDeps();
      let settled = false;
      const sending = sendWebhook(WEBHOOK, 'x'.repeat(4_000)).then(
        () => {
          settled = true;
        },
        (error) => {
          settled = true;
          throw error;
        },
      );
      const assertion = expect(sending).rejects.toMatchObject({
        definitive: false,
        message: expect.stringContaining('body read timed out'),
      });
      await vi.advanceTimersByTimeAsync(25_000);
      expect(fetchMock).toHaveBeenCalledTimes(2); // chunk 1 delivered, chunk 2 sent （1 チャンク目は配信済み、2 チャンク目は送信済み）
      expect(settled).toBe(false);
      // One shared budget would abort here, 5s into the second chunk, and
      // settle the tail unknown while the provider was still answering.
      // 共有の期限だとここ（2 チャンク目の開始から 5 秒）で中断し、プロバイダーがまだ応答中なのに後半を「不明」で
      // 確定させてしまう。
      await vi.advanceTimersByTimeAsync(29_000);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1_000); // 55s: chunk 2's own 30s budget （55 秒: 2 チャンク目自身の 30 秒の期限）
      await assertion;
      expect(fetchMock).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】1 チャンク 20 秒かかる 3 チャンク以上の送信が、旧来の共有 30 秒の壁を越えても最後まで完了することの確認。
  it('a slow-but-progressing multi-chunk send completes past the shared 30s wall', async () => {
    vi.useFakeTimers();
    try {
      const text = 'x'.repeat(8_000);
      const chunks = splitChunks(text);
      expect(chunks.length).toBeGreaterThanOrEqual(3);
      // A real fetch rejects on abort; a mock that ignored the signal would
      // let a shared budget pass this witness unnoticed.
      // 本物の fetch は abort で reject する。シグナルを無視するモックだと、共有の期限でもこの検証を気付かれずに通ってしまう。
      const fetchMock = latencyFetch(20_000);
      vi.stubGlobal('fetch', fetchMock);
      const { sendWebhook } = createManagedDingtalkDeps();
      let settled = false;
      let failure: unknown;
      const sending = sendWebhook(WEBHOOK, text).then(
        () => {
          settled = true;
        },
        (error) => {
          settled = true;
          failure = error;
        },
      );
      await vi.advanceTimersByTimeAsync(30_000);
      // The old shared wall: a batch that is still progressing must not be
      // aborted here, and the tail chunks must still be sent.
      // 旧来の共有の壁: まだ進んでいる一括送信をここで中断してはならず、後半のチャンクもまだ送られなければならない。
      expect(settled).toBe(false);
      expect(fetchMock.mock.calls.length).toBeLessThan(chunks.length);
      await vi.advanceTimersByTimeAsync(chunks.length * 20_000 - 30_000);
      await sending;
      expect(failure).toBeUndefined();
      expect(fetchMock).toHaveBeenCalledTimes(chunks.length);
      // Every chunk's budget timer is cleared when that chunk settles; the
      // last one would still be pending here if the clear were dropped.
      // 各チャンクの期限タイマーは、そのチャンクの確定時に解除される。解除が抜けていると、最後のタイマーがここで
      // まだ保留中のはず。
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('managed DingTalk webhook sends are never truncated (#17529 R2-1)', () => {
  // Two real fixtures at the 48 KiB segment bound: heading-dense text packs
  // ~2000 units per chunk (24), paragraphs sized just over half the 3800-unit
  // target fit one per chunk (25, 47548 bytes). The counts are lower bounds,
  // not equalities — the reachable count keeps moving with the packing (a
  // heading-band sweep reaches 42, and the admission predicate allows 52), so
  // pinning an exact split would red these rows for a splitter change rather
  // than for truncation. Coverage of the whole band does not rest on them: the
  // splitter-independent witness below drives more chunks than the splitter
  // can admit, so any ceiling that could fire on a real segment reds it.
  //
  // Every row must deliver all of its chunks: a send that outlives the claim
  // lease is reconciled to unknown, but a late receipt moves unknown → partial
  // → delivered, so the ledger converges while the tail keeps arriving;
  // refusing the tail strands it instead (#17529 has the trace).
  //
  // 日本語
  // 区切り（segment）の上限 48 KiB における 2 つの実際の入力例: 見出しが密なテキストは 1 チャンクに約 2000 単位
  // を詰め込み（24 チャンク）、目標 3800 単位の半分を少し超える段落は 1 チャンクに 1 つずつ入る（25 チャンク、
  // 47548 バイト）。チャンク数は等式ではなく下限 — 到達しうる数は詰め方で変わり続ける（見出し帯の掃引では 42、
  // 受け入れ条件は 52 まで許す）ので、正確な分割数を固定すると、切り捨てではなく分割器（splitter）の変更で
  // これらの行が失敗してしまう。帯全体のカバーはこれらに依存しない: 下の分割器に依存しない検証が、分割器が
  // 受け入れられる以上のチャンクを流すので、実際の区切りで発動しうる上限があればそちらが失敗する。
  //
  // どの行もすべてのチャンクを配信しなければならない: 取得リース（claim lease）より長くかかった送信は「不明」に
  // 照合されるが、遅れて届いた受領で 不明 → 部分配信 → 配信済み と進むので、後半が届き続ける間に台帳（ledger）は
  // 収束する。後半を拒否すると逆に置き去りになる（経緯は #17529 にある）。
  // 【補足】要するに「送信全体に上限時間を設けて後半を切り捨てる」実装が入り込まないことを確かめるテスト群。
  it.each([
    { shape: 'heading', want: 24, latency: 1_000 },
    { shape: 'heading', want: 24, latency: 15_000 },
    { shape: 'heading', want: 24, latency: 20_000 },
    { shape: 'heading', want: 24, latency: 24_500 },
    { shape: 'heading', want: 24, latency: 25_000 },
    { shape: 'heading', want: 24, latency: 29_000 },
    { shape: 'heading', want: 24, latency: 29_999 },
    { shape: 'paragraph', want: 25, latency: 29_999 },
  ])(
    'a $shape segment of at least $want chunks at $latency ms per chunk delivers every chunk',
    async ({ shape, want, latency }) => {
      vi.useFakeTimers();
      try {
        let text: string;
        if (shape === 'paragraph') {
          // 25 paragraphs of 1900 units: two would exceed the 3800-unit target,
          // so each chunk carries exactly one. 47548 bytes, inside the bound.
          // 1900 単位の段落を 25 個: 2 つだと目標の 3800 単位を超えるので、各チャンクにちょうど 1 つずつ入る。47548 バイトで上限内。
          text = Array.from({ length: 25 }, () => 'x'.repeat(1_900)).join(
            '\n\n',
          );
        } else {
          text = '';
          while (text.length < 48 * 1024 - 200) {
            text += `#### h${text.length}\n`;
          }
        }
        expect(Buffer.byteLength(text, 'utf8')).toBeLessThanOrEqual(48 * 1024);
        const chunks = splitChunks(text);
        // A lower bound, not an equality: the row must sit in its band, but a
        // legitimate packing change that yields more chunks must not red a
        // witness about truncation with a message about the splitter.
        // 等式ではなく下限: 行は自分の帯の中にあるべきだが、正当な詰め方の変更でチャンクが増えたとき、切り捨てに
        // 関する検証が分割器についてのメッセージで失敗してはならない。
        expect(chunks.length).toBeGreaterThanOrEqual(want);
        const fetchMock = latencyFetch(latency);
        vi.stubGlobal('fetch', fetchMock);
        const { sendWebhook } = createManagedDingtalkDeps();
        let failure: unknown;
        const sending = sendWebhook(WEBHOOK, text).then(
          () => undefined,
          (error) => {
            failure = error;
          },
        );
        await vi.advanceTimersByTimeAsync(chunks.length * latency);
        await sending;
        expect(failure).toBeUndefined();
        expect(fetchMock).toHaveBeenCalledTimes(chunks.length);
        expect(vi.getTimerCount()).toBe(0);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it('delivers every chunk for any chunk count, past the splitter admission bound', async () => {
    // The rows above are real fixtures, so they can only certify the band those
    // fixtures reach — and the reachable count keeps moving with the packing
    // (24 heading, 25 paragraph, 42 by a heading-band sweep; the admission
    // predicate allows 52). This witness removes the fixture from the loop:
    // drive the send with more chunks than the splitter can admit at the
    // segment bound, so no aggregate ceiling that could ever fire on a real
    // segment can survive it, and a packing change cannot red it either.
    // 上の行は実際の入力例なので、その入力例が到達する帯しか保証できない — しかも到達しうる数は詰め方で変わり
    // 続ける（見出し 24、段落 25、見出し帯の掃引で 42、受け入れ条件は 52 まで）。この検証は入力例を外す:
    // 区切りの上限で分割器が受け入れられる以上のチャンク数で送信を動かすので、実際の区切りで発動しうる合計の
    // 上限はどれも生き残れず、詰め方の変更でこれが失敗することもない。
    // 【補足】vi.doMock で markdown.js の splitChunks だけを「常に 60 個返す」関数に差し替え、それ以外は
    // vi.importActual で本物を使う（部分モック）。
    const count = 60; // > 4 * ceil(49152 / 3800) = 52 （4 * ceil(49152 / 3800) = 52 より多い）
    const latency = 29_999; // inside the per-chunk budget, so only a ceiling cuts （チャンクごとの期限内なので、切れるとしたら合計の上限だけ）
    vi.useFakeTimers();
    vi.resetModules();
    vi.doMock('./markdown.js', async () => {
      const actual =
        await vi.importActual<typeof import('./markdown.js')>('./markdown.js');
      return {
        ...actual,
        splitChunks: () =>
          Array.from({ length: count }, (_, i) => `chunk-${i}`),
      };
    });
    try {
      const fresh = await import('./managed-dingtalk-deps.js');
      const fetchMock = latencyFetch(latency);
      vi.stubGlobal('fetch', fetchMock);
      const { sendWebhook } = fresh.createManagedDingtalkDeps();
      let failure: unknown;
      const sending = sendWebhook(WEBHOOK, 'segment').then(
        () => undefined,
        (error) => {
          failure = error;
        },
      );
      // 60 × 29999ms = 1799940ms, past 52 × 30s = 1560s — the longest a real
      // segment could ever take.
      // 60 × 29999ms = 1799940ms で、52 × 30 秒 = 1560 秒 — 実際の区切りでかかりうる最長時間 — を超える。
      await vi.advanceTimersByTimeAsync(count * latency);
      await sending;
      expect(failure).toBeUndefined();
      expect(fetchMock).toHaveBeenCalledTimes(count);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      vi.doUnmock('./markdown.js');
      vi.resetModules();
      vi.useRealTimers();
    }
  });
});

// 【補足】カード送信（H5e, #17716）: 資格情報（CREDS）を渡したときだけ sendCardSegment が提供される。
// トークン取得（gettoken）とカード API 呼び出しの両方を偽 fetch で受ける。
describe('managed DingTalk card transport (H5e, #17716)', () => {
  const CREDS = { clientId: 'robot-app', clientSecret: 'secret' };
  const CARD_INPUT = {
    outTrackId: 'ot-1',
    templateId: 'tpl.schema',
    target: { chatId: 'user-1', isGroup: false },
    body: 'hello',
    create: true,
  };
  const TOKEN_PREFIX = 'https://oapi.dingtalk.com/gettoken';

  // 【補足】URL で振り分ける偽 fetch を作るヘルパー。gettoken ならトークン応答、それ以外はカード API の
  // 成功応答を返す。overrides で各応答を差し替えられ、calls に全リクエストを記録する。
  // `?.()` は「関数があれば呼ぶ」、`??` は「左が null/undefined なら右」を意味する。
  function cardRoutes(
    overrides: {
      token?: () => Response;
      card?: (url: string, init?: RequestInit) => Response;
    } = {},
  ) {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, init: init ?? {} });
      if (url.startsWith(TOKEN_PREFIX)) {
        return (
          overrides.token?.() ??
          jsonResponse({ access_token: 'tok-1', expires_in: 7200 })
        );
      }
      return (
        overrides.card?.(url, init) ??
        jsonResponse({ result: { deliverResults: [{ success: true }] } })
      );
    });
    return { fetchMock, calls };
  }

  // 【補足】記録から特定のカード API 呼び出し／トークン取得呼び出しを取り出すヘルパー。
  const cardCallOf = (
    calls: Array<{ url: string; init: RequestInit }>,
    suffix: string,
  ) => calls.find((call) => call.url.endsWith(suffix))!;
  const tokenCallsOf = (calls: Array<{ url: string }>) =>
    calls.filter((call) => call.url.startsWith(TOKEN_PREFIX));

  // 【補足】B1: 新規カードが createAndDeliver（POST）で、送信者との 1 対 1 チャット（IM_ROBOT 空間）へ、
  // 取得したアクセストークン付きで送られることの確認。
  it('B1 creates and delivers a card to the sender IM_ROBOT space with a token', async () => {
    const { fetchMock, calls } = cardRoutes();
    vi.stubGlobal('fetch', fetchMock);
    const deps = createManagedDingtalkDeps(undefined, CREDS);
    await deps.sendCardSegment!(CARD_INPUT);
    const card = cardCallOf(calls, '/v1.0/card/instances/createAndDeliver');
    expect(card.init.method).toBe('POST');
    expect(JSON.parse(String(card.init.body))).toMatchObject({
      cardTemplateId: 'tpl.schema',
      outTrackId: 'ot-1',
      openSpaceId: 'dtv1.card//IM_ROBOT.user-1',
      cardData: { cardParamMap: { content: 'hello' } },
      imRobotOpenDeliverModel: {
        spaceType: 'IM_ROBOT',
        robotCode: 'robot-app',
      },
    });
    expect(
      (card.init.headers as Record<string, string>)[
        'x-acs-dingtalk-access-token'
      ],
    ).toBe('tok-1');
    const token = tokenCallsOf(calls)[0]!;
    expect(token.url).toContain('appkey=robot-app');
    expect(token.url).toContain('appsecret=secret');
  });

  // 【補足】B2: 既存カードの更新は PUT /v1.0/card/instances で、内容全体（full snapshot）を送ることの確認。
  it('B2 edits the card with a full-snapshot updateInstance', async () => {
    const { fetchMock, calls } = cardRoutes();
    vi.stubGlobal('fetch', fetchMock);
    const deps = createManagedDingtalkDeps(undefined, CREDS);
    await deps.sendCardSegment!({ ...CARD_INPUT, create: false });
    const card = cardCallOf(calls, '/v1.0/card/instances');
    expect(card.init.method).toBe('PUT');
    expect(JSON.parse(String(card.init.body))).toMatchObject({
      outTrackId: 'ot-1',
      cardData: { cardParamMap: { content: 'hello' } },
      cardUpdateOptions: { updateCardDataByKey: true },
    });
  });

  // 【補足】B3: アクセストークンはキャッシュされ、2 回のカード送信でも gettoken は 1 回だけ。
  it('B3 caches the access token across card calls', async () => {
    const { fetchMock, calls } = cardRoutes();
    vi.stubGlobal('fetch', fetchMock);
    const deps = createManagedDingtalkDeps(undefined, CREDS);
    await deps.sendCardSegment!(CARD_INPUT);
    await deps.sendCardSegment!({ ...CARD_INPUT, create: false });
    expect(tokenCallsOf(calls)).toHaveLength(1);
  });

  // 【補足】B4: カード API が 401（認証エラー）を返したら、キャッシュしたトークンを捨てて取り直し、1 回だけ再試行する。
  it('B4 invalidates the token and retries once on a 401', async () => {
    let cardHits = 0;
    const { fetchMock, calls } = cardRoutes({
      card: () => {
        cardHits += 1;
        return cardHits === 1
          ? jsonResponse({}, 401)
          : jsonResponse({ result: { deliverResults: [{ success: true }] } });
      },
    });
    vi.stubGlobal('fetch', fetchMock);
    const deps = createManagedDingtalkDeps(undefined, CREDS);
    await deps.sendCardSegment!(CARD_INPUT);
    expect(cardHits).toBe(2);
    expect(tokenCallsOf(calls)).toHaveLength(2);
  });

  // 【補足】B5/B6: トークン取得の errcode が恒久的（不正な appkey など）なら確定的失敗、一時的（システム混雑）なら不明。
  it('B5 classifies a permanent token errcode as definitive', async () => {
    const { fetchMock } = cardRoutes({
      token: () => jsonResponse({ errcode: 40001, errmsg: 'invalid appkey' }),
    });
    vi.stubGlobal('fetch', fetchMock);
    const deps = createManagedDingtalkDeps(undefined, CREDS);
    await expect(deps.sendCardSegment!(CARD_INPUT)).rejects.toMatchObject({
      definitive: true,
    });
  });

  it('B6 classifies a transient token errcode as ambiguous', async () => {
    const { fetchMock } = cardRoutes({
      token: () => jsonResponse({ errcode: -1, errmsg: 'system busy' }),
    });
    vi.stubGlobal('fetch', fetchMock);
    const deps = createManagedDingtalkDeps(undefined, CREDS);
    await expect(deps.sendCardSegment!(CARD_INPUT)).rejects.toMatchObject({
      definitive: false,
    });
  });

  // 【補足】B7: カード API の HTTP ステータスを再試行可能性で分類（429/500 は不明、400/403 は確定的失敗）。
  it('B7 classifies card HTTP statuses by retryability', async () => {
    for (const [status, definitive] of [
      [429, false],
      [500, false],
      [400, true],
      [403, true],
    ] as const) {
      const { fetchMock } = cardRoutes({
        card: () => jsonResponse({}, status),
      });
      vi.stubGlobal('fetch', fetchMock);
      const deps = createManagedDingtalkDeps(undefined, CREDS);
      await expect(deps.sendCardSegment!(CARD_INPUT)).rejects.toMatchObject({
        definitive,
      });
      vi.unstubAllGlobals();
    }
  });

  // 【補足】B8: 通信エラーは届いたか分からないので不明。
  it('B8 classifies a network failure as ambiguous', async () => {
    const { fetchMock } = cardRoutes({
      card: () => {
        throw new Error('connection reset');
      },
    });
    vi.stubGlobal('fetch', fetchMock);
    const deps = createManagedDingtalkDeps(undefined, CREDS);
    await expect(deps.sendCardSegment!(CARD_INPUT)).rejects.toMatchObject({
      definitive: false,
    });
  });

  // 【補足】B9: プロキシ指定時、トークン取得もカード API も dispatcher 付きで送られ、リクエストごとに破棄される。
  it('B9 routes token and card calls through the proxy dispatcher and destroys it', async () => {
    const { EnvHttpProxyAgent } = await import('undici');
    const destroySpy = vi
      .spyOn(EnvHttpProxyAgent.prototype, 'destroy')
      .mockResolvedValue(undefined);
    const { fetchMock } = cardRoutes();
    vi.stubGlobal('fetch', fetchMock);
    const deps = createManagedDingtalkDeps('http://proxy.internal:8080', CREDS);
    await deps.sendCardSegment!(CARD_INPUT);
    expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(2);
    for (const call of fetchMock.mock.calls) {
      expect((call[1] as { dispatcher?: unknown }).dispatcher).toBeDefined();
    }
    expect(destroySpy).toHaveBeenCalledTimes(fetchMock.mock.calls.length);
    destroySpy.mockRestore();
  });

  // 【補足】B10: deliverResults で success: false が返ったら（権限なし等）確定的失敗。
  it('B10 classifies a failed deliverResult as definitive', async () => {
    const { fetchMock } = cardRoutes({
      card: () =>
        jsonResponse({
          result: {
            deliverResults: [{ success: false, errorMsg: 'no permission' }],
          },
        }),
    });
    vi.stubGlobal('fetch', fetchMock);
    const deps = createManagedDingtalkDeps(undefined, CREDS);
    await expect(deps.sendCardSegment!(CARD_INPUT)).rejects.toMatchObject({
      definitive: true,
    });
  });

  // 【補足】資格情報なしなら sendCardSegment は undefined（アダプターはテキスト送信だけを使う）。
  it('provides no card send when no credential is given', () => {
    vi.stubGlobal('fetch', vi.fn());
    const deps = createManagedDingtalkDeps();
    expect(deps.sendCardSegment).toBeUndefined();
  });

  // 【補足】B11〜B14: strict モード（R1-2）。200 でも本文が読めない／deliverResults が無い・空の応答は
  // 成功とみなさず不明にする。
  it('B11 strict: a 200 with an unreadable body is ambiguous, not accepted (R1-2)', async () => {
    const { fetchMock } = cardRoutes({
      card: () => new Response('not json', { status: 200 }),
    });
    vi.stubGlobal('fetch', fetchMock);
    const deps = createManagedDingtalkDeps(undefined, CREDS);
    await expect(deps.sendCardSegment!(CARD_INPUT)).rejects.toMatchObject({
      definitive: false,
    });
  });

  it('B12 strict: a create answer with no deliverResults is ambiguous (R1-2)', async () => {
    const { fetchMock } = cardRoutes({
      card: () => jsonResponse({ result: {} }),
    });
    vi.stubGlobal('fetch', fetchMock);
    const deps = createManagedDingtalkDeps(undefined, CREDS);
    await expect(deps.sendCardSegment!(CARD_INPUT)).rejects.toMatchObject({
      definitive: false,
    });
  });

  it('B13 strict: a create answer with empty deliverResults is ambiguous (R1-2)', async () => {
    const { fetchMock } = cardRoutes({
      card: () => jsonResponse({ result: { deliverResults: [] } }),
    });
    vi.stubGlobal('fetch', fetchMock);
    const deps = createManagedDingtalkDeps(undefined, CREDS);
    await expect(deps.sendCardSegment!(CARD_INPUT)).rejects.toMatchObject({
      definitive: false,
    });
  });

  it('B14 strict: an edit with an unreadable body is ambiguous (R1-2)', async () => {
    const { fetchMock } = cardRoutes({
      card: () => new Response('', { status: 200 }),
    });
    vi.stubGlobal('fetch', fetchMock);
    const deps = createManagedDingtalkDeps(undefined, CREDS);
    await expect(
      deps.sendCardSegment!({ ...CARD_INPUT, create: false }),
    ).rejects.toMatchObject({ definitive: false });
  });

  // 【補足】B15: プロキシ使用時、レスポンス本文を読み終わる前に dispatcher を破棄してはいけないことの確認。
  it('B15 proxy: the body is consumed before the dispatcher is destroyed (R1-1)', async () => {
    // A streaming body that errors once the dispatcher is destroyed pins the
    // ordering: fetch resolves on headers, so destroying in the finally before
    // the caller reads the body aborts every proxied read (UND_ERR_DESTROYED).
    // dispatcher の破棄後にエラーになるストリーミング本文で順序を固定する: fetch はヘッダーの時点で resolve する
    // ので、呼び出し側が本文を読む前に finally で破棄すると、プロキシ経由の読み取りがすべて中断される（UND_ERR_DESTROYED）。
    vi.resetModules();
    vi.doMock('undici', () => ({
      default: {
        EnvHttpProxyAgent: class {
          destroyed = false;
          async destroy() {
            this.destroyed = true;
          }
        },
      },
    }));
    try {
      const fetchDouble = vi.fn(async (url: string, init?: RequestInit) => {
        const dispatcher = (
          init as { dispatcher?: { destroyed?: boolean } } | undefined
        )?.dispatcher;
        const payload = url.startsWith(TOKEN_PREFIX)
          ? JSON.stringify({ access_token: 'tok-1', expires_in: 7200 })
          : JSON.stringify({ result: { deliverResults: [{ success: true }] } });
        // highWaterMark 0: pull only when the body is actually read, not
        // eagerly at construction — otherwise the chunk buffers before the
        // destroy and the ordering regression would not be observable.
        // highWaterMark 0: 生成時に先読みせず、本文が実際に読まれたときだけ pull する — そうしないと破棄の前に
        // チャンクがバッファされ、順序の退行が観測できなくなる。
        const stream = new ReadableStream<Uint8Array>(
          {
            pull(controller) {
              if (dispatcher?.destroyed) {
                controller.error(new TypeError('terminated'));
                return;
              }
              controller.enqueue(new TextEncoder().encode(payload));
              controller.close();
            },
          },
          { highWaterMark: 0 },
        );
        return new Response(stream, {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        });
      });
      vi.stubGlobal('fetch', fetchDouble);
      const fresh = await import('./managed-dingtalk-deps.js');
      const deps = fresh.createManagedDingtalkDeps(
        'http://proxy.internal:8080',
        CREDS,
      );
      await expect(deps.sendCardSegment!(CARD_INPUT)).resolves.toBeUndefined();
      expect(fetchDouble.mock.calls.length).toBeGreaterThanOrEqual(2);
    } finally {
      vi.doUnmock('undici');
      vi.resetModules();
    }
  });

  // 【補足】B15b: プロキシ経由で本文をバッファして Response を作り直す際も、HTTP ステータス（400）を保ち、
  // リダイレクトを拒否（redirect: 'error'）することの確認。
  it('B15b proxy: a non-200 card answer keeps its status and refuses redirects (deferred round-3)', async () => {
    vi.resetModules();
    vi.doMock('undici', () => ({
      default: {
        EnvHttpProxyAgent: class {
          async destroy() {}
        },
      },
    }));
    try {
      const fetchDouble = vi.fn(async (url: string, init?: RequestInit) => {
        // The egress must refuse redirects so a redirect cannot replay the card
        // body and access-token header (deferred round-3).
        // 外向き通信（egress）はリダイレクトを拒否しなければならない。リダイレクトでカード本文とアクセストークンの
        // ヘッダーが再送されないようにするため（deferred round-3）。
        expect((init as { redirect?: string }).redirect).toBe('error');
        if (url.startsWith(TOKEN_PREFIX)) {
          return new Response(
            JSON.stringify({ access_token: 'tok-1', expires_in: 7200 }),
            { status: 200, headers: { 'Content-Type': 'application/json' } },
          );
        }
        return new Response(JSON.stringify({ code: 'forbidden' }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' },
        });
      });
      vi.stubGlobal('fetch', fetchDouble);
      const fresh = await import('./managed-dingtalk-deps.js');
      const deps = fresh.createManagedDingtalkDeps(
        'http://proxy.internal:8080',
        CREDS,
      );
      // The buffered re-wrap must preserve the 400 so the classifier lands
      // definitive; dropping the status would misread it as a success.
      // バッファして包み直す処理は 400 を保たねばならない。そうすれば分類器は確定的失敗と判定する。ステータスを
      // 落とすと成功と誤読してしまう。
      await expect(deps.sendCardSegment!(CARD_INPUT)).rejects.toMatchObject({
        definitive: true,
      });
    } finally {
      vi.doUnmock('undici');
      vi.resetModules();
    }
  });

  // 【補足】B16: トークンは期限（expires_in）の 60 秒前に更新する。Date だけを偽物にして（toFake: ['Date']）
  // システム時刻を進め、期限直前はキャッシュ、期限 60 秒前を過ぎると再取得することを確認する。
  it('B16 token refreshes a minute early, not at expiry (R1-5)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
      const { fetchMock, calls } = cardRoutes();
      vi.stubGlobal('fetch', fetchMock);
      const deps = createManagedDingtalkDeps(undefined, CREDS);
      await deps.sendCardSegment!(CARD_INPUT);
      expect(tokenCallsOf(calls)).toHaveLength(1);
      // expires_in 7200 → cached until t+7140s; at t+7139s still cached.
      // expires_in 7200 → t+7140 秒までキャッシュ。t+7139 秒ではまだキャッシュされている。
      vi.setSystemTime(new Date('2026-01-01T01:58:59Z'));
      await deps.sendCardSegment!({ ...CARD_INPUT, create: false });
      expect(tokenCallsOf(calls)).toHaveLength(1);
      // At t+7141s the early refresh has fired: a second gettoken.
      // t+7141 秒では早めの更新が発動している: 2 回目の gettoken。
      vi.setSystemTime(new Date('2026-01-01T01:59:01Z'));
      await deps.sendCardSegment!({ ...CARD_INPUT, create: false });
      expect(tokenCallsOf(calls)).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  // 【補足】B17: expires_in が短い（30 秒）場合でも、最低 60 秒はキャッシュする（下限 floor）ことの確認。
  it('B17 token floor: a short expires_in is not cached already-expired (R1-5)', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      vi.setSystemTime(new Date('2026-01-01T00:00:00Z'));
      const { fetchMock, calls } = cardRoutes({
        token: () => jsonResponse({ access_token: 'tok-1', expires_in: 30 }),
      });
      vi.stubGlobal('fetch', fetchMock);
      const deps = createManagedDingtalkDeps(undefined, CREDS);
      await deps.sendCardSegment!(CARD_INPUT);
      // The 60s floor keeps the token cached for an immediate second send;
      // without it, expires_in 30 - 60 caches an already-expired token.
      // 60 秒の下限のおかげで、直後の 2 回目の送信でもトークンはキャッシュされたまま。下限が無いと
      // expires_in 30 - 60 で、最初から期限切れのトークンをキャッシュしてしまう。
      await deps.sendCardSegment!({ ...CARD_INPUT, create: false });
      expect(tokenCallsOf(calls)).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });
});
