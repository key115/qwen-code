/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: managed-dingtalk-deps.ts の discoverEndpoint()（DingTalk Stream の
// 接続先 WebSocket URL を調べる処理）が、SDK の getEndpoint() を正しく置き換えているかを検証するテスト。
// 探索の手順は 1. gettoken でアクセストークン取得 → 2. ゲートウェイ API に POST して endpoint/ticket を
// 受け取る → 3. `endpoint?ticket=...` へ WebSocket 接続、の 3 段階。
// 確認すること: リクエストの形が SDK と同一か／失敗時に秘密情報（clientSecret）を漏らさないか／
// 期限（AbortSignal.timeout）が効くか／プロキシ（undici の EnvHttpProxyAgent）を使い終わったら破棄するか／
// console.log を乗っ取らないか／SDK の実装が変わったら検知できるか。
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// #17173 R11: the SDK's getEndpoint() has no timeout and console.log()s the
// resolved config (clientSecret) and the gateway response (endpoint/ticket).
// Wrapping it in a process-wide console suppression therefore muted the whole
// process for as long as discovery stayed pending — past the attempt budget,
// which rejects the attempt without settling that promise. The wrapper now
// owns discovery: bounded, abortable and silent. Only the network boundary
// (ws, fetch) is fake; the SDK and the production wrapper run for real.
//
// 日本語
// #17173 R11: SDK の getEndpoint() にはタイムアウトが無く、解決した設定（clientSecret を含む）と
// ゲートウェイの応答（endpoint/ticket）を console.log() する。そのためプロセス全体のコンソール抑制で
// 包むと、探索が保留中の間ずっとプロセス全体が無音になっていた — 試行の期限を過ぎても、その Promise は
// 確定させずに試行だけを reject するため。現在はラッパーが探索を自前で持つ: 時間制限付き・中断可能・
// 無出力。偽物にするのはネットワーク境界（ws, fetch）だけで、SDK と本番ラッパーは本物を動かす。

// 【補足】偽 WebSocket の生成記録。urls には接続先 URL が入り、探索結果が正しく使われたかの証拠になる。
const wsState = vi.hoisted(() => ({
  instances: [] as unknown[],
  urls: [] as string[],
}));

// 【補足】'ws' を偽物に置き換える（managed-dingtalk-reconnect.test.ts と同じ作り）。readyState は
// 0=CONNECTING, 1=OPEN, 3=CLOSED。
vi.mock('ws', () => {
  class FakeWebSocket {
    readyState = 0;
    listeners = new Map<string, Set<(...args: unknown[]) => void>>();
    ping = vi.fn();
    terminate = vi.fn();
    close = vi.fn(() => {
      if (this.readyState === 3) return;
      this.readyState = 3;
      this.emit('close');
    });
    constructor(url: string) {
      wsState.instances.push(this);
      wsState.urls.push(url);
    }
    on(event: string, cb: (...args: unknown[]) => void): void {
      if (!this.listeners.has(event)) this.listeners.set(event, new Set());
      this.listeners.get(event)!.add(cb);
    }
    off(event: string, cb: (...args: unknown[]) => void): void {
      this.listeners.get(event)?.delete(cb);
    }
    emit(event: string, ...args: unknown[]): void {
      if (event === 'close') this.readyState = 3;
      this.listeners.get(event)?.forEach((cb) => cb(...args));
    }
    open(): void {
      this.readyState = 1;
      this.emit('open');
    }
  }
  return { default: FakeWebSocket };
});

import { createManagedDingtalkDeps } from './managed-dingtalk-deps.js';

type FakeSocket = { open: () => void; emit: (e: string) => void };
type Call = { url: string; init?: RequestInit };

const SETTINGS = {
  clientId: 'robot app',
  clientSecret: 's/ecret+&',
  pollInterval: 2_000,
};
const CONNECT_TIMEOUT_MS = 20_000;

// 【補足】calls は偽 fetch が受けたリクエストの記録。mode で偽 fetch の応答パターンを切り替える:
// ok=正常 / hang=応答しない / no-token・no-ticket・no-endpoint=必須項目が欠けた応答 /
// refused=トークン取得が HTTP エラー / gateway-refused=ゲートウェイが HTTP エラー / transport=通信自体の失敗。
// `let mode: 'ok' | 'hang' | ...` は文字列リテラルのユニオン型で、Java の enum に近い役割。
const calls: Call[] = [];
let mode:
  | 'ok'
  | 'hang'
  | 'no-token'
  | 'no-ticket'
  | 'no-endpoint'
  | 'refused'
  | 'gateway-refused'
  | 'transport' = 'ok';

// 【補足】URL に応じた応答本文を作る。三項演算子の入れ子で「gettoken ならトークン、それ以外は
// ゲートウェイ応答」を mode に合わせて欠けさせている。
const body = (url: string) =>
  url.includes('gettoken')
    ? mode === 'no-token'
      ? {}
      : { access_token: 'tok' }
    : mode === 'no-ticket'
      ? { endpoint: 'wss://fake.invalid' }
      : mode === 'no-endpoint'
        ? { ticket: 'tk' }
        : { endpoint: 'wss://fake.invalid', ticket: 'tk' };

const latest = (): FakeSocket =>
  wsState.instances[wsState.instances.length - 1] as FakeSocket;

const newStream = () => {
  const { createStreamClient } = createManagedDingtalkDeps();
  return createStreamClient(SETTINGS, () => true);
};

// 【補足】接続済みにするヘルパー: connect() → タイマーを 0ms 進めて探索を完了させる → 偽ソケットを
// open → connect() の完了を待つ。
const startOpen = async () => {
  const stream = newStream();
  const connecting = stream.connect();
  await vi.advanceTimersByTimeAsync(0);
  latest().open();
  await connecting;
  return stream;
};

beforeEach(() => {
  wsState.instances.length = 0;
  wsState.urls.length = 0;
  calls.length = 0;
  mode = 'ok';
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      if (mode === 'hang') return new Promise(() => {});
      if (mode === 'transport') throw new TypeError('fetch failed');
      // 'refused' fails the token leg; 'gateway-refused' answers the token and
      // fails the gateway, so both refusal branches are actually reached.
      // 'refused' はトークン取得の段で失敗させ、'gateway-refused' はトークンには応答してゲートウェイで失敗
      // させる。こうして拒否の 2 つの分岐の両方に実際に到達させる。
      const ok =
        mode === 'refused'
          ? false
          : mode === 'gateway-refused'
            ? url.includes('gettoken')
            : true;
      return { ok, json: async () => body(url) };
    }),
  );
  vi.useFakeTimers();
  vi.spyOn(console, 'info').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  vi.spyOn(console, 'error').mockImplementation(() => {});
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('managed DingTalk endpoint discovery (#17173 R11)', () => {
  // 【補足】探索の 2 つのリクエストが SDK と同じ URL・ヘッダー・本文で送られることを検証する。
  // clientId/clientSecret に空白や記号を含めた SETTINGS により、URL エンコードされることも確認している。
  it('requests the token and the gateway with the SDK contract', async () => {
    const stream = await startOpen();

    expect(calls).toHaveLength(2);
    const [token, gateway] = calls;
    expect(token!.url).toBe(
      'https://oapi.dingtalk.com/gettoken' +
        `?appkey=${encodeURIComponent(SETTINGS.clientId)}` +
        `&appsecret=${encodeURIComponent(SETTINGS.clientSecret)}`,
    );
    expect(gateway!.url).toBe(
      'https://api.dingtalk.com/v1.0/gateway/connections/open',
    );
    // Neither leg may follow a redirect: the first URL carries the appsecret
    // and the second carries the access token.
    // どちらのリクエストもリダイレクトを辿ってはならない: 1 つ目の URL には appsecret、2 つ目には
    // アクセストークンが含まれるため（リダイレクト先へ秘密が漏れるのを防ぐ）。
    expect(token!.init?.redirect).toBe('error');
    expect(gateway!.init?.redirect).toBe('error');
    expect(gateway!.init?.method).toBe('POST');
    const headers = gateway!.init?.headers as Record<string, string>;
    expect(headers['access-token']).toBe('tok');
    // The SDK marks Accept as load-bearing (without it the gateway answers
    // XML); Content-Type is what makes the JSON body readable.
    // SDK は Accept を必須としている（無いとゲートウェイが XML で返す）。Content-Type は JSON 本文を
    // 読んでもらうために必要。
    expect(headers['Accept']).toBe('application/json');
    expect(headers['Content-Type']).toBe('application/json');
    expect(JSON.parse(String(gateway!.init?.body))).toMatchObject({
      clientId: SETTINGS.clientId,
      clientSecret: SETTINGS.clientSecret,
      subscriptions: expect.arrayContaining([
        { type: 'CALLBACK', topic: '/v1.0/im/bot/messages/get' },
      ]),
    });

    stream.disconnect();
  });

  // 【補足】ゲートウェイが返した endpoint と ticket から WebSocket の接続先 URL が組み立てられることの確認。
  it('assigns the url the SDK connects with from the discovered ticket', async () => {
    const stream = await startOpen();
    // _connect() builds the socket from dw_url, so the url it received is the
    // proof that discovery assigned it.
    // _connect() は dw_url からソケットを作るので、ソケットが受け取った URL こそが、探索が dw_url を設定した証拠になる。
    expect(wsState.urls).toEqual(['wss://fake.invalid?ticket=tk']);
    stream.disconnect();
  });

  // 【補足】it.each は同じテストを引数違いで繰り返す仕組み（JUnit の @ParameterizedTest に相当）。`%s` が
  // 各引数に置き換わる。どの失敗パターンでも、初回 connect が「定型のメッセージ」で reject され、
  // clientSecret（生の値・URL エンコード後の値とも）がメッセージに含まれず、ソケットも作られないことを確認する。
  it.each([
    'no-token',
    'no-ticket',
    'no-endpoint',
    'refused',
    'gateway-refused',
    'transport',
  ] as const)(
    'a %s answer rejects the first connect without leaking the secret',
    async (m) => {
      mode = m;
      const stream = newStream();
      const message = await stream.connect().then(
        () => 'resolved',
        (error: Error) => error.message,
      );
      // The redacted message is a constant, so it cannot discriminate the
      // branches. The request count can: a token-side refusal must
      // short-circuit before the authenticated gateway POST goes out.
      // 伏せたメッセージは定数なので、どの分岐を通ったかの区別には使えない。リクエスト数なら区別できる:
      // トークン側の拒否なら、認証付きのゲートウェイ POST が送られる前に打ち切られていなければならない。
      const gatewaySide =
        m === 'gateway-refused' || m === 'no-ticket' || m === 'no-endpoint';
      expect(calls).toHaveLength(gatewaySide ? 2 : 1);
      expect(message).toMatch(/check the clientId\/clientSecret and network/);
      expect(message).not.toContain(SETTINGS.clientSecret);
      // The token URL carries the encoded form, so the raw check alone is blind. （トークン URL にはエンコード済みの形が含まれるので、生の値のチェックだけでは見逃す）
      expect(message).not.toContain(encodeURIComponent(SETTINGS.clientSecret));
      expect(wsState.instances).toHaveLength(0);
      stream.disconnect();
    },
  );

  // A signal that never aborts would satisfy an instanceof check, so pin the
  // deadline itself: one real timeout, at the attempt's horizon. Sharing that
  // horizon is deliberate — a shorter bound would narrow the allowance
  // discovery already had under the attempt budget.
  // 決して中断しないシグナルでも instanceof の検査は通ってしまうので、期限そのものを固定して検証する:
  // 実際のタイムアウトが 1 つ、試行の期限と同じ長さで作られること。同じ期限を共有するのは意図的 — より短い
  // 期限にすると、試行の予算の範囲内で探索がこれまで持っていた猶予を狭めてしまう。
  // 【補足】AbortSignal.timeout をスパイして生成されたシグナルを集め、setTimeout もスパイして、試行側の
  // タイマーと同じ値か、fetch に渡されたのが同じシグナルかを突き合わせている。
  it('gives discovery the deadline the attempt itself armed, and uses it', async () => {
    const realTimeout = AbortSignal.timeout.bind(AbortSignal);
    const created: AbortSignal[] = [];
    const timeout = vi
      .spyOn(AbortSignal, 'timeout')
      .mockImplementation((ms: number) => {
        const signal = realTimeout(ms);
        created.push(signal);
        return signal;
      });
    const setTimer = vi.spyOn(globalThis, 'setTimeout');
    const stream = await startOpen();

    expect(timeout).toHaveBeenCalledTimes(1);
    const deadline = timeout.mock.calls[0]![0];
    expect(deadline).toBe(CONNECT_TIMEOUT_MS);
    // Comparing against this file's constant alone would let the attempt arm a
    // different, shorter clock while discovery kept this one — a second, later
    // deadline. Tie it to a delay the attempt actually armed.
    // このファイルの定数と比べるだけだと、試行がもっと短い別の時計を仕掛け、探索はこちらの時計を使い続ける
    // — 2 つ目の、より遅い期限ができる — という実装でも通ってしまう。試行が実際に仕掛けた遅延と結び付ける。
    expect(setTimer.mock.calls.map((c) => c[1])).toContain(deadline);
    // And the constructed deadline must be the signal the requests carry, not
    // one that was built and discarded.
    // さらに、作った期限シグナルがリクエストに渡されたものでなければならない。作って捨てたものではいけない。
    expect(created).toHaveLength(1);
    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect(call.init?.signal).toBe(created[0]);
    }
    stream.disconnect();
  });

  // The undici double exposes ONLY the default namespace, as the bundled CJS
  // interop does: a named destructure binds undefined and throws before the
  // first request. It also records how the agent was built and destroyed, so
  // "some dispatcher arrived" is not enough to pass.
  // この undici の代役（double）は、バンドルされた CJS 相互運用（interop）と同じく default 名前空間「だけ」を
  // 公開する: 名前付きの分割代入だと undefined が束縛され、最初のリクエスト前に例外になる。さらにエージェントが
  // どう作られどう破棄されたかを記録するので、「何らかの dispatcher が届いた」だけでは合格しない。
  // 【補足】vi.doMock は vi.mock と違い巻き上げられない。vi.resetModules() でモジュールキャッシュを捨ててから
  // 動的 import し直すことで、undici の代役を使う新しい managed-dingtalk-deps.js を読み込む。
  // 終了後は doUnmock + resetModules で他のテストに影響しないよう元に戻す。
  const withUndiciDouble = async (
    run: (
      built: Array<Record<string, unknown>>,
      destroys: () => number,
    ) => Promise<void>,
  ) => {
    vi.useRealTimers();
    const built: Array<Record<string, unknown>> = [];
    let destroyed = 0;
    vi.resetModules();
    vi.doMock('undici', () => ({
      default: {
        EnvHttpProxyAgent: class {
          constructor(options: Record<string, unknown>) {
            built.push(options);
          }
          async destroy() {
            destroyed += 1;
          }
        },
      },
    }));
    try {
      await run(built, () => destroyed);
    } finally {
      vi.doUnmock('undici');
      vi.resetModules();
    }
  };

  const PROXY = 'http://proxy.invalid:8080';

  // 【補足】プロキシ指定時、探索の両リクエストに dispatcher（undici のプロキシエージェント）が付き、
  // 終了後にそのエージェントが 1 回だけ destroy されること（接続の後始末漏れが無いこと）の確認。
  it('builds the proxy dispatcher from the resolved proxy and destroys it', async () => {
    await withUndiciDouble(async (built, destroys) => {
      const fresh = await import('./managed-dingtalk-deps.js');
      const stream = fresh
        .createManagedDingtalkDeps(PROXY)
        .createStreamClient(SETTINGS, () => true);
      const connecting = stream.connect();
      try {
        // Condition wait, not a turn count: a cold dynamic import takes far
        // longer than any fixed number of event-loop turns.
        // ターン数ではなく条件で待つ: 初回の動的 import は、固定回数のイベントループのターンよりずっと時間がかかる。
        await vi.waitFor(() => expect(wsState.instances).toHaveLength(1), {
          timeout: 10_000,
        });
        latest().open();
        await connecting;
      } finally {
        // Never leave with a connect in flight: afterEach unstubs fetch. （connect 実行中のまま抜けない: afterEach が fetch のスタブを外すため）
        stream.disconnect();
      }

      expect(built).toEqual([{ httpProxy: PROXY, httpsProxy: PROXY }]);
      expect(calls).toHaveLength(2);
      for (const call of calls) {
        expect(
          (call.init as { dispatcher?: unknown } | undefined)?.dispatcher,
        ).toBeDefined();
      }
      expect(destroys()).toBe(1);
    });
  });

  // 【補足】探索が失敗した場合もプロキシエージェントが破棄されること（finally 相当の後始末）の確認。
  it('destroys the proxy dispatcher when discovery fails too', async () => {
    mode = 'transport';
    await withUndiciDouble(async (built, destroys) => {
      const fresh = await import('./managed-dingtalk-deps.js');
      const stream = fresh
        .createManagedDingtalkDeps(PROXY)
        .createStreamClient(SETTINGS, () => true);
      await expect(stream.connect()).rejects.toThrow(
        /check the clientId\/clientSecret and network/,
      );
      stream.disconnect();
      expect(built).toEqual([{ httpProxy: PROXY, httpsProxy: PROXY }]);
      expect(destroys()).toBe(1);
    });
  });

  // 【補足】プロキシ未設定なら dispatcher を付けず、Node 既定（ambient）の通信設定に任せることの確認。
  it('leaves discovery on the ambient dispatcher when no proxy is configured', async () => {
    const stream = await startOpen();
    for (const call of calls) {
      expect(
        (call.init as { dispatcher?: unknown } | undefined)?.dispatcher,
      ).toBeUndefined();
    }
    stream.disconnect();
  });

  // 【補足】成功時に何も console.log しない（SDK のように設定や秘密をログに出さない）ことの確認。
  it('prints nothing on a successful connect', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const stream = await startOpen();
    expect(log).not.toHaveBeenCalled();
    stream.disconnect();
  });

  // 【補足】探索が応答しないまま期限切れになっても、console.log が差し替えられたまま（＝プロセスが無音の
  // まま）にならないことの確認。修正前の不具合（#17173 R11）の回帰テスト。
  it('a discovery that never answers leaves console.log intact past the budget', async () => {
    mode = 'hang';
    // eslint-disable-next-line no-console -- the witness is console.log identity
    const original = console.log;
    const stream = newStream();
    const connecting = stream.connect();
    // The first failure is redacted by the wrapper, so match that message. （初回の失敗はラッパーがメッセージを伏せるので、そのメッセージに一致させる）
    const assertion = expect(connecting).rejects.toThrow(
      /check the clientId\/clientSecret and network/,
    );
    await vi.advanceTimersByTimeAsync(CONNECT_TIMEOUT_MS);
    await assertion;

    // The attempt gave up; the process must not still be muted.
    // 試行はもう諦めた。プロセスがまだ無音のままであってはならない。
    // eslint-disable-next-line no-console -- the witness is console.log identity
    expect(console.log).toBe(original);
    stream.disconnect();
  });

  // 【補足】discoverEndpoint は SDK（dist/client.mjs）の getEndpoint() を手で書き写したもの。インストール
  // 済み SDK のソースを直接読み、URL・ヘッダー・パラメーター名が今も同じかを確認する。SDK の更新で仕様が
  // 変わったらここが失敗し、書き写し側の更新漏れに気付ける。
  it('the discovery contract still matches the pinned SDK source', () => {
    const require = createRequire(import.meta.url);
    const sdk = readFileSync(
      require
        .resolve('dingtalk-stream-sdk-nodejs')
        .replace(/index\.[cm]?js$/, 'client.mjs'),
      'utf8',
    );
    expect(sdk).toContain('https://oapi.dingtalk.com/gettoken');
    expect(sdk).toContain(
      'https://api.dingtalk.com/v1.0/gateway/connections/open',
    );
    expect(sdk).toContain('"access-token": result.data.access_token');
    expect(sdk).toContain('this.dw_url = `${endpoint}?ticket=${ticket}`');
    // The names discoverEndpoint hand-transcribes. Pinning only the URLs and
    // the header would let a rename of any of these pass while discovery kept
    // sending the old names, failing every managed connect.
    // discoverEndpoint が手で書き写している名前。URL とヘッダーだけを固定すると、これらのどれかが改名されても
    // テストは通り、探索は古い名前を送り続けて、すべてのマネージド接続が失敗することになる。
    for (const literal of [
      'Accept: "application/json"',
      'appkey=${this.config.clientId}',
      'appsecret=${this.config.clientSecret}',
      'clientId: this.config.clientId',
      'clientSecret: this.config.clientSecret',
      'ua: this.config.ua',
      'subscriptions: this.config.subscriptions',
    ]) {
      expect(sdk).toContain(literal);
    }
  });
});
