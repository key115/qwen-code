/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import { startLogin, waitForLogin, type WeixinLoginEvent } from './login.js';

// 【補足】このファイルの役割: login.ts の QR コードログイン処理を検証する。
// - startLogin(): ログイン用 QR コードを発行（mint）する（get_bot_qrcode API）
// - waitForLogin(): QR のスキャン状態を約 1 秒ごとにポーリングし（get_qrcode_status API）、
//   confirmed で成功、expired なら QR を再発行（最大 2 回）、AbortSignal でキャンセルできる
// 呼び出し元は packages/cli/src/commands/channel/configure.ts（CLI での設定）と
// packages/cli/src/serve/routes/weixin-auth.ts（デーモンの Web 認証フロー）。
// テストは fetch をグローバルにスタブし、vi.useFakeTimers() で待ち時間を仮想的に進めて高速に実行する。

const API_BASE = 'https://ilink-bot.example.com';

/**
 * The iLink identity every Bot API request must declare; produced by
 * `buildHeaders()` in api.ts. `X-WECHAT-UIN` is random per call, so the
 * assertions below match partially rather than comparing whole header objects.
 *
 * 日本語
 * Bot API のすべてのリクエストが宣言しなければならない iLink の識別ヘッダー。api.ts の `buildHeaders()` が生成する。
 * `X-WECHAT-UIN` は呼び出しごとにランダムなので、下の検証ではヘッダーオブジェクト全体ではなく部分一致で比較する。
 */
const ILINK_IDENTITY = {
  'iLink-App-Id': 'bot',
  'iLink-App-ClientVersion': expect.stringMatching(/^\d+$/),
};

// 【補足】fetch が返す Response の最小限の偽物（ok/status/json だけ）を作るヘルパー。
// stubFetch は常に同じ本文を返す fetch モックをグローバルに設定する。
function response(body: unknown) {
  return {
    ok: true,
    status: 200,
    json: vi.fn().mockResolvedValue(body),
  };
}

function stubFetch(body: unknown) {
  const fetchMock = vi.fn().mockResolvedValue(response(body));
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

/** One body per call; the last repeats once the script is exhausted. （呼び出しごとに 1 つずつ本文を返し、使い切ったら最後の本文を繰り返す） */
// 【補足】ポーリングの進行（waiting → scaned → confirmed など）を台本どおりに再現するために使う。
function stubFetchSequence(bodies: unknown[]) {
  let call = 0;
  const fetchMock = vi.fn().mockImplementation(async () => {
    const body = bodies[Math.min(call, bodies.length - 1)];
    call += 1;
    return response(body);
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

// 【補足】QR 発行・状態ポーリングの両方のリクエストが iLink 識別ヘッダーを付けていること、
// および QR 発行にタイムアウトが効くことを検証するグループ。
// afterEach で fetch のスタブ・スパイ・偽タイマーをすべて元に戻す。
describe('weixin login iLink request headers', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('declares the iLink client version when minting the QR code', async () => {
    const fetchMock = stubFetch({
      qrcode: 'qrcode-1',
      qrcode_img_content: 'https://scan.example/qr-1',
    });

    await expect(startLogin(API_BASE)).resolves.toEqual({
      qrcodeId: 'qrcode-1',
      qrcodeUrl: 'https://scan.example/qr-1',
    });

    expect(fetchMock).toHaveBeenCalledWith(
      `${API_BASE}/ilink/bot/get_bot_qrcode?bot_type=3`,
      expect.objectContaining({
        headers: expect.objectContaining(ILINK_IDENTITY),
      }),
    );
  });

  it('returns no qrcodeUrl when the server omits the image content', async () => {
    stubFetch({ qrcode: 'qrcode-1' });

    await expect(startLogin(API_BASE)).resolves.toEqual({
      qrcodeId: 'qrcode-1',
      qrcodeUrl: undefined,
    });
  });

  it('bounds the QR mint so a hung upstream cannot hold a flow slot', async () => {
    // The daemon holds a flow slot for the whole mint, so an unanswered mint
    // would wedge the cap. A fetch that settles only on abort proves the
    // signal is actually wired, not merely present.
    //
    // 日本語
    // デーモンは QR 発行の間ずっとフロー枠（flow slot）を 1 つ占有するので、応答の無い発行が続くと
    // 同時実行数の上限（cap）が詰まってしまう。中断（abort）されたときだけ決着する fetch を使うことで、
    // signal が単に渡されているだけでなく実際に結線されていることを証明する。
    let abortedAt: number | undefined;
    const fetchMock = vi.fn().mockImplementation(
      (_url: string, init: { signal?: AbortSignal }) =>
        new Promise((_resolve, reject) => {
          init.signal?.addEventListener('abort', () => {
            abortedAt = Date.now();
            reject(Object.assign(new Error('aborted'), { name: 'AbortError' }));
          });
        }),
    );
    vi.stubGlobal('fetch', fetchMock);

    const startedAt = Date.now();
    // Shrink the bound so the pin costs milliseconds; the wiring is what is
    // being proven, not the 30 s default.
    // 上限を縮めて、この確認を数ミリ秒で済ませる。証明したいのは結線であって、既定の 30 秒という値ではない。
    // 【補足】このテストは本物のタイマーを使い、abort が 40ms 以上 5 秒未満で起きたこと（＝timeoutMs が効いたこと）を確認する。
    await expect(startLogin(API_BASE, { timeoutMs: 50 })).rejects.toThrow();

    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(abortedAt).toBeDefined();
    expect(abortedAt! - startedAt).toBeGreaterThanOrEqual(40);
    expect(abortedAt! - startedAt).toBeLessThan(5_000);
  });

  it('declares the iLink client version when polling the scan status', async () => {
    const fetchMock = stubFetch({
      status: 'confirmed',
      bot_token: 'token-1',
      baseurl: API_BASE,
      ilink_user_id: 'user-1',
    });

    const result = await waitForLogin({
      qrcodeId: 'qrcode-1',
      apiBaseUrl: API_BASE,
      timeoutMs: 1000,
    });

    expect(result.connected).toBe(true);
    expect(fetchMock).toHaveBeenCalledWith(
      `${API_BASE}/ilink/bot/get_qrcode_status?qrcode=qrcode-1`,
      expect.objectContaining({
        headers: expect.objectContaining(ILINK_IDENTITY),
      }),
    );
  });
});

// 【補足】waitForLogin が onEvent で通知する進捗イベント（scanned / expired / qrcode）と、
// QR 期限切れ時の再発行ロジック（再試行の上限、URL 無し QR の扱い、タイムアウト時の再試行）を検証するグループ。
// 偽タイマーで advanceTimersByTimeAsync を呼び、ポーリング間隔（約 1 秒）の sleep を一気に進めている。
describe('weixin login progress events', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  // 【補足】'scaned'（API 側の綴り）で scanned イベントが 1 回通知され、次の confirmed で認証情報が返ることを確認する。
  it('reports a scan and then the confirmed credentials', async () => {
    vi.useFakeTimers();
    stubFetchSequence([
      { status: 'scaned' },
      {
        status: 'confirmed',
        bot_token: 'token-1',
        baseurl: API_BASE,
        ilink_user_id: 'user-1',
      },
    ]);
    const events: WeixinLoginEvent[] = [];

    const pending = waitForLogin({
      qrcodeId: 'qrcode-1',
      apiBaseUrl: API_BASE,
      onEvent: (event) => events.push(event),
    });
    await vi.advanceTimersByTimeAsync(1100);
    const result = await pending;

    expect(events).toEqual([{ type: 'scanned' }]);
    expect(result).toEqual({
      connected: true,
      token: 'token-1',
      baseUrl: API_BASE,
      userId: 'user-1',
      message: 'Connected to WeChat successfully!',
    });
  });

  it('reports the expiry and the replacement QR code', async () => {
    vi.useFakeTimers();
    const fetchMock = stubFetchSequence([
      { status: 'expired' },
      { qrcode: 'qrcode-2', qrcode_img_content: 'https://scan.example/qr-2' },
      { status: 'confirmed', bot_token: 'token-2' },
    ]);
    const events: WeixinLoginEvent[] = [];

    const pending = waitForLogin({
      qrcodeId: 'qrcode-1',
      apiBaseUrl: API_BASE,
      onEvent: (event) => events.push(event),
    });
    await vi.advanceTimersByTimeAsync(1100);
    const result = await pending;

    expect(events).toEqual([
      { type: 'expired' },
      {
        type: 'qrcode',
        qrcodeId: 'qrcode-2',
        qrcodeUrl: 'https://scan.example/qr-2',
      },
    ]);
    expect(result.connected).toBe(true);
    // The poll after the refresh must carry the replacement id, not the
    // expired one — otherwise the operator scans a QR nobody is watching.
    // 再発行後のポーリングは期限切れの ID ではなく新しい ID を使わなければならない ——
    // さもないと、操作者は誰も監視していない QR をスキャンすることになる。
    expect(fetchMock).toHaveBeenCalledWith(
      `${API_BASE}/ilink/bot/get_qrcode_status?qrcode=qrcode-2`,
      expect.anything(),
    );
  });

  it('stops after the refresh budget instead of looping forever', async () => {
    vi.useFakeTimers();
    const fetchMock = stubFetchSequence([
      { status: 'expired' },
      { qrcode: 'qrcode-2', qrcode_img_content: 'https://scan.example/qr-2' },
      { status: 'expired' },
      { qrcode: 'qrcode-3', qrcode_img_content: 'https://scan.example/qr-3' },
      { status: 'expired' },
    ]);

    const pending = waitForLogin({
      qrcodeId: 'qrcode-1',
      apiBaseUrl: API_BASE,
    });
    await vi.advanceTimersByTimeAsync(3100);
    const result = await pending;

    expect(result).toEqual({
      connected: false,
      message: 'QR code expired after maximum retries.',
      reason: 'expired',
    });
    // Two refreshes, then the third expiry terminates: the budget is checked
    // before minting, so the loop never issues a fourth QR request.
    // 再発行は 2 回、3 回目の期限切れで終了する: 上限の確認は発行の前に行われるので、
    // ループが余分な QR 発行リクエストを出すことはない。
    // 【補足】login.ts では retryCount >= 3 で打ち切る。get_bot_qrcode の呼び出し回数を数えて上限を確認している。
    const qrCalls = fetchMock.mock.calls.filter(([url]) =>
      String(url).includes('get_bot_qrcode'),
    );
    expect(qrCalls).toHaveLength(2);
  });

  it('does not publish a refresh that has no scannable URL', async () => {
    // A URL-less replacement would overwrite the view with one that has
    // nothing to scan and no link to open, and a live flow renders no retry
    // action — the operator would be stuck. Keep the expired id instead and
    // let the retry budget end the flow.
    //
    // 日本語
    // URL の無い再発行 QR を通知すると、画面がスキャンするものも開くリンクも無い表示に上書きされてしまい、
    // しかも進行中のフローには再試行ボタンが表示されない —— 操作者は立ち往生する。
    // そこで期限切れの ID を保持したままにし、再試行の上限でフローを終わらせる。
    vi.useFakeTimers();
    const fetchMock = stubFetchSequence([
      { status: 'expired' },
      { qrcode: 'qrcode-2' },
      { status: 'expired' },
      { qrcode: 'qrcode-3' },
      { status: 'expired' },
    ]);
    const events: WeixinLoginEvent[] = [];

    const pending = waitForLogin({
      qrcodeId: 'qrcode-1',
      apiBaseUrl: API_BASE,
      onEvent: (event) => events.push(event),
    });
    await vi.advanceTimersByTimeAsync(3100);
    const result = await pending;

    expect(result).toMatchObject({ connected: false, reason: 'expired' });
    expect(events.filter((event) => event.type === 'qrcode')).toEqual([]);
    expect(events.filter((event) => event.type === 'expired')).toHaveLength(2);
    // Both refresh mints were still attempted; only their publication is held.
    // 再発行自体は 2 回とも試みられている。保留されているのは通知（qrcode イベント）だけ。
    const qrCalls = fetchMock.mock.calls.filter(([url]) =>
      String(url).includes('get_bot_qrcode'),
    );
    expect(qrCalls).toHaveLength(2);
  });

  it('retries a refresh mint that outlives its bound', async () => {
    // `AbortSignal.timeout` rejects with TimeoutError, not AbortError. A catch
    // that retries only AbortError turns one stalled refresh into a failed
    // login with most of the 480 s budget unspent.
    //
    // 日本語
    // `AbortSignal.timeout` は AbortError ではなく TimeoutError で reject する。AbortError だけを
    // 再試行する catch だと、再発行が 1 回止まっただけで、480 秒の持ち時間の大半を残したままログイン失敗になってしまう。
    // 【補足】QR 発行は常に TimeoutError、状態ポーリングは常に expired を返すよう fetch を偽装している。
    vi.useFakeTimers();
    let mintCalls = 0;
    const fetchMock = vi.fn().mockImplementation((url: string) => {
      if (String(url).includes('get_bot_qrcode')) {
        mintCalls += 1;
        return Promise.reject(
          Object.assign(new Error('The operation was aborted due to timeout'), {
            name: 'TimeoutError',
          }),
        );
      }
      return Promise.resolve(response({ status: 'expired' }));
    });
    vi.stubGlobal('fetch', fetchMock);

    const pending = waitForLogin({
      qrcodeId: 'qrcode-1',
      apiBaseUrl: API_BASE,
    });
    await vi.advanceTimersByTimeAsync(3100);

    // The retry budget, not the first timeout, decides when this ends.
    // いつ終わるかを決めるのは最初のタイムアウトではなく、再試行の上限である。
    await expect(pending).resolves.toMatchObject({
      connected: false,
      reason: 'expired',
    });
    expect(mintCalls).toBe(2);
  });
});

// 【補足】呼び出し側の AbortSignal によるキャンセルを検証するグループ。デーモンでは、ユーザーのキャンセル・
// 認証取り消し（revoke）・サーバー停止（shutdown）のときに signal が abort される。どの段階
// （ポーリング中・QR 再発行中・レスポンス本文の読み取り中・開始前）で abort されても、
// 開いたままのリクエストやイベントリスナーを残さず 'cancelled' で終わることを確認する。
describe('weixin login cancellation', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it('cancels the refresh mint too, not just the poll', async () => {
    // The expired branch mints a replacement. Without the caller's signal on
    // that request, cancel/revoke/shutdown return while it stays open for the
    // whole mint bound.
    //
    // 日本語
    // 期限切れの分岐では代わりの QR を発行する。そのリクエストに呼び出し側の signal が付いていないと、
    // キャンセル・取り消し・停止は戻ってくるのに、発行リクエストは発行タイムアウトの間ずっと開いたままになる。
    vi.useFakeTimers();
    let mintAborted = false;
    let call = 0;
    const fetchMock = vi
      .fn()
      .mockImplementation((url: string, init: { signal?: AbortSignal }) => {
        call += 1;
        if (String(url).includes('get_bot_qrcode')) {
          return new Promise((_resolve, reject) => {
            init.signal?.addEventListener('abort', () => {
              mintAborted = true;
              reject(
                Object.assign(new Error('aborted'), { name: 'AbortError' }),
              );
            });
          });
        }
        return Promise.resolve(response({ status: 'expired' }));
      });
    vi.stubGlobal('fetch', fetchMock);
    const controller = new AbortController();

    const pending = waitForLogin({
      qrcodeId: 'qrcode-1',
      apiBaseUrl: API_BASE,
      signal: controller.signal,
    });
    // Let the poll report expiry and the refresh mint start.
    // ポーリングが期限切れを報告し、QR の再発行が始まるところまで進める。
    // 【補足】advanceTimersByTimeAsync(0) は時間を進めずに保留中の Promise（マイクロタスク）だけを消化させる。
    await vi.advanceTimersByTimeAsync(0);
    expect(call).toBeGreaterThanOrEqual(2);
    controller.abort();
    await vi.advanceTimersByTimeAsync(1100);

    await expect(pending).resolves.toMatchObject({
      connected: false,
      reason: 'cancelled',
    });
    expect(mintAborted).toBe(true);
  });

  it('keeps cancellation armed until the response body is consumed', async () => {
    // `fetch` resolves at the headers. If the abort listener is detached
    // there, an upstream that sends headers and then stalls is uncancellable:
    // cancel, revoke and shutdown all return while the request stays open.
    //
    // 日本語
    // `fetch` はヘッダー到着の時点で resolve する。そこで abort リスナーを外してしまうと、ヘッダーを送った後に
    // 止まる上流サーバーに対してキャンセルできなくなる: キャンセル・取り消し・停止は戻るのに、リクエストは開いたまま。
    vi.useFakeTimers();
    let bodyAborted = false;
    const fetchMock = vi
      .fn()
      .mockImplementation((_url: string, init: { signal?: AbortSignal }) =>
        Promise.resolve({
          ok: true,
          status: 200,
          // The body never completes on its own — only an abort ends it.
          // 本文の読み取りは自然には完了しない —— abort だけがそれを終わらせる。
          json: () =>
            new Promise((_resolve, reject) => {
              init.signal?.addEventListener('abort', () => {
                bodyAborted = true;
                reject(
                  Object.assign(new Error('aborted'), { name: 'AbortError' }),
                );
              });
            }),
        }),
      );
    vi.stubGlobal('fetch', fetchMock);
    const controller = new AbortController();

    const pending = waitForLogin({
      qrcodeId: 'qrcode-1',
      apiBaseUrl: API_BASE,
      signal: controller.signal,
    });
    // Headers land and the body read starts.
    // ヘッダーが届き、本文の読み取りが始まった状態。
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    controller.abort();
    await vi.advanceTimersByTimeAsync(1100);

    await expect(pending).resolves.toMatchObject({
      connected: false,
      reason: 'cancelled',
    });
    expect(bodyAborted).toBe(true);
  });

  it('settles as cancelled when the signal aborts mid-poll', async () => {
    vi.useFakeTimers();
    const fetchMock = stubFetch({ status: 'waiting' });
    const controller = new AbortController();

    const pending = waitForLogin({
      qrcodeId: 'qrcode-1',
      apiBaseUrl: API_BASE,
      signal: controller.signal,
    });
    // Let the first poll land so the abort hits a live loop, not a cold start.
    // 最初のポーリングを完了させ、abort が開始前ではなく動作中のループに当たるようにする。
    // 【補足】abort 後に 1.1 秒進めても fetch が 1 回のままであること（次のポーリングに進まないこと）も確認する。
    await vi.advanceTimersByTimeAsync(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    controller.abort();
    await vi.advanceTimersByTimeAsync(1100);

    await expect(pending).resolves.toEqual({
      connected: false,
      message: 'Login cancelled.',
      reason: 'cancelled',
    });
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  // 【補足】開始前に abort 済みの signal を渡すと、fetch を一度も呼ばずに即座に cancelled を返すことを確認する。
  it('returns immediately when the signal is already aborted', async () => {
    const fetchMock = stubFetch({ status: 'waiting' });
    const controller = new AbortController();
    controller.abort();

    await expect(
      waitForLogin({
        qrcodeId: 'qrcode-1',
        apiBaseUrl: API_BASE,
        signal: controller.signal,
      }),
    ).resolves.toEqual({
      connected: false,
      message: 'Login cancelled.',
      reason: 'cancelled',
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // 【補足】イベントリスナーのリーク（leak）検出テスト。同じ signal に対し、ポーリングの各周で
  // addEventListener('abort') した数と removeEventListener('abort') した数が一致することを確認する。
  // 長時間（最大 480 秒）のポーリングでリスナーが溜まり続けると、メモリリークや MaxListeners 警告の原因になる。
  it('detaches every abort listener it attaches across poll ticks', async () => {
    vi.useFakeTimers();
    stubFetch({ status: 'waiting' });
    const controller = new AbortController();
    const addSpy = vi.spyOn(controller.signal, 'addEventListener');
    const removeSpy = vi.spyOn(controller.signal, 'removeEventListener');

    const pending = waitForLogin({
      qrcodeId: 'qrcode-1',
      apiBaseUrl: API_BASE,
      signal: controller.signal,
      timeoutMs: 5000,
    });
    await vi.advanceTimersByTimeAsync(5000);
    await pending;

    const abortAdds = addSpy.mock.calls.filter(
      ([type]) => type === 'abort',
    ).length;
    const abortRemovals = removeSpy.mock.calls.filter(
      ([type]) => type === 'abort',
    ).length;
    // The loop never aborted, so every attach must have an explicit detach.
    // A sleep that left its listener behind would make adds exceed removals
    // by one per tick.
    // ループは一度も abort されていないので、すべての登録に明示的な解除が対応していなければならない。
    // リスナーを残したままにする sleep があると、1 周ごとに登録数が解除数を 1 つずつ上回ってしまう。
    expect(abortAdds).toBeGreaterThan(0);
    expect(abortRemovals).toBe(abortAdds);
    expect(controller.signal.aborted).toBe(false);
  });
});
