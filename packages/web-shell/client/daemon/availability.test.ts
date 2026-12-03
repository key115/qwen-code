import { afterEach, expect, it, vi } from 'vitest';
import {
  DaemonTransportClosedError,
  type DaemonTransport,
} from '@qwen-code/sdk/daemon';
import {
  AcpWsTransport,
  AutoReconnectTransport,
  RestSseTransport,
} from '@qwen-code/sdk/daemon/transports';
import {
  DaemonAvailability,
  DaemonUnavailableError,
  createDaemonClient,
  findDaemonAvailability,
  registerDaemonAvailability,
} from './availability.js';

// 【補足】このファイルの役割: ./availability.ts の DaemonAvailability（daemon の死活状態を管理し、
// 障害中は業務リクエストを止めて自動復旧を試みる「ゲート」）を検証する。
// 状態は 'available'（利用可能）/ 'unavailable'（障害中）/ 'auth-required'（認証が必要）の 3 つ。
// 障害を検知すると /health → /capabilities の順でプローブ（probe: 生存確認）し、失敗したら
// 5 秒 → 15 秒 → 30 秒（以後 30 秒）の間隔で再試行する。generation は available から外れるたびに
// 増える世代番号で、古いリクエストの結果が新しい状態を上書きしないために使う。
// 主な観点: 業務通信を同期的に止めること、再試行スケジュール、Retry-After の尊重と上限、
// 「業務エラー」「呼び出し側のキャンセル」「消費側のバグ」を障害と誤認しないこと、
// 古い結果の無視、dispose 後の振る舞い、トランスポート（REST/ACP WebSocket）経由の呼び出しのゲート。

// 【補足】各テストで作った DaemonAvailability を記録し、afterEach で必ず dispose する
// （タイマーが残って他のテストに影響しないように）。偽タイマーも実タイマーに戻す。
const connections: DaemonAvailability[] = [];
afterEach(() => {
  for (const connection of connections) connection.dispose();
  connections.length = 0;
  vi.useRealTimers();
});

// 【補足】テスト用の fetch（native）を注入した DaemonAvailability を作るヘルパー。
// プローブ（/health, /capabilities）はこの native を通るので、応答を自由に制御できる。
function connectionWith(
  native: typeof fetch,
  baseUrl = 'https://daemon',
  token?: string,
) {
  const connection = new DaemonAvailability(baseUrl, token, native);
  connections.push(connection);
  return connection;
}

// 【補足】プローブの正常応答を作る関数。Response は使い回せない（本文は一度しか読めない）ため、
// 毎回新しく作れるよう関数にしている。
const health = () => Response.json({ status: 'ok' });
const capabilities = () => Response.json({ features: ['test'] });

// 【補足】復旧を通知されたリスナーが即座にリクエストを出し、それが同期的な例外（sync）または
// 拒否された Promise（async）で失敗した場合でも、プローブのループが壊れずに継続し、最終的に
// 'available' に戻ることを確認する。リスナー内の失敗で復旧処理が止まるのを防ぐ回帰テスト。
it.each(['sync', 'async'] as const)(
  'keeps probing when a recovery listener immediately sees a %s fetch failure',
  async (mode) => {
    vi.useFakeTimers();
    const native = vi
      .fn()
      .mockRejectedValueOnce(new TypeError('offline'))
      .mockImplementation((input: string) =>
        Promise.resolve(input.endsWith('/health') ? health() : capabilities()),
      );
    const connection = connectionWith(native);
    let failed = false;
    const request = connection.wrapFetch(() => {
      if (mode === 'sync') throw new TypeError('recovery read failed');
      return Promise.reject(new TypeError('recovery read failed'));
    });
    connection.subscribe(() => {
      if (connection.getSnapshot() === 'available' && !failed) {
        failed = true;
        void request('/catalog').catch(() => {});
      }
    });
    await connection.check();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(failed).toBe(true);
    expect(connection.getSnapshot()).toBe('available');
    expect(native).toHaveBeenCalledTimes(5);
  },
);

// 【補足】業務リクエスト（/goals）がネットワークエラーで失敗した瞬間に 'unavailable' になり、
// 次の業務リクエストは送信せずに DaemonUnavailableError で即拒否する（同期的にゲートを閉じる）。
// その後のプローブ間隔が 0 → 5 秒 → 15 秒 → 30 秒であること、プローブに Authorization と
// cache: 'no-store' が付くこと、復旧後に /capabilities の内容が recoveredCapabilities に入ることを確認。
it('closes business traffic synchronously and uses one bounded 5/15/30-second recovery loop', async () => {
  vi.useFakeTimers();
  const native = vi.fn().mockRejectedValue(new TypeError('offline'));
  const connection = connectionWith(native, 'https://daemon/', 'secret');
  const business = vi.fn().mockRejectedValue(new TypeError('offline'));
  const request = connection.wrapFetch(business);
  await expect(request('https://daemon/goals')).rejects.toThrow('offline');
  expect(connection.getSnapshot()).toBe('unavailable');
  await expect(request('https://daemon/goals')).rejects.toBeInstanceOf(
    DaemonUnavailableError,
  );
  expect(business).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(0);
  expect(native).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(4_999);
  expect(native).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(native).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(15_000);
  expect(native).toHaveBeenCalledTimes(3);
  native.mockResolvedValueOnce(health()).mockResolvedValueOnce(capabilities());
  await vi.advanceTimersByTimeAsync(30_000);
  expect(native).toHaveBeenCalledTimes(5);
  expect(native.mock.calls.map(([url]) => url)).toEqual([
    'https://daemon/health',
    'https://daemon/health',
    'https://daemon/health',
    'https://daemon/health',
    'https://daemon/capabilities',
  ]);
  expect(
    new Headers(native.mock.calls[0][1].headers).get('authorization'),
  ).toBe('Bearer secret');
  expect(native.mock.calls[0][1].cache).toBe('no-store');
  expect(connection.getSnapshot()).toBe('available');
  expect(connection.recoveredCapabilities?.features).toEqual(['test']);
  // Recovery never sends the rejected business operation again.
  // 復旧処理は、拒否された業務操作を再送しない（重複実行の防止）。
  expect(business).toHaveBeenCalledTimes(1);
});

// 【補足】起動中の daemon が 503 + Retry-After: 1 を返したら、既定の 5 秒ではなく 1 秒後に再プローブする。
it('honours a Retry-After hint from a cold-starting daemon', async () => {
  vi.useFakeTimers();
  const native = vi
    .fn()
    .mockResolvedValueOnce(health())
    .mockResolvedValueOnce(
      new Response('', { status: 503, headers: { 'retry-after': '1' } }),
    );
  const connection = connectionWith(native);
  await connection.check();
  expect(connection.getSnapshot()).toBe('unavailable');
  await vi.advanceTimersByTimeAsync(999);
  expect(native).toHaveBeenCalledTimes(2);
  native.mockResolvedValueOnce(health()).mockResolvedValueOnce(capabilities());
  await vi.advanceTimersByTimeAsync(1);
  expect(native).toHaveBeenCalledTimes(4);
  expect(connection.getSnapshot()).toBe('available');
});

// 【補足】Retry-After: 600（10 分）のような長すぎる指示は上限 30 秒に切り詰める。
// 利用者を何分も待たせるより早めに再確認する方が良い、という判断。
it('clamps an excessive Retry-After to the operator-patience ceiling', async () => {
  vi.useFakeTimers();
  const native = vi
    .fn()
    .mockResolvedValueOnce(health())
    .mockResolvedValueOnce(
      new Response('', { status: 503, headers: { 'retry-after': '600' } }),
    );
  const connection = connectionWith(native);
  await connection.check();
  await vi.advanceTimersByTimeAsync(29_999);
  expect(native).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1);
  expect(native).toHaveBeenCalledTimes(3);
});

// 【補足】/health と /capabilities がそれぞれ 4 秒かかる場合、合計 8 秒でもタイムアウト（5 秒）に
// ならないこと。タイムアウトはプローブ全体ではなく各段階（leg）ごとに適用される。
it('gives each probe leg its own deadline', async () => {
  vi.useFakeTimers();
  const slow =
    (response: () => Response) => (_input: unknown, init?: RequestInit) =>
      new Promise<Response>((resolve, reject) => {
        init?.signal?.addEventListener('abort', () =>
          reject(init.signal?.reason),
        );
        setTimeout(() => resolve(response()), 4_000);
      });
  const native = vi
    .fn()
    .mockImplementationOnce(slow(health))
    .mockImplementationOnce(slow(capabilities));
  const connection = connectionWith(native);
  const check = connection.check();
  await vi.advanceTimersByTimeAsync(8_000);
  await check;
  expect(native).toHaveBeenCalledTimes(2);
  expect(connection.getSnapshot()).toBe('available');
});

// 【補足】実行中に check() を何度呼んでも同じ Promise を返し、プローブを重複して走らせないこと
// （coalesce = まとめる）。応答の無いプローブは 5 秒で打ち切られ、次は 5 秒後に 1 回だけ再試行する。
it('coalesces checks and does not overlap a slow probe with foreground retries', async () => {
  vi.useFakeTimers();
  const native = vi.fn(
    (_input: unknown, init?: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () =>
          reject(init.signal?.reason),
        );
      }),
  );
  const connection = connectionWith(native);
  const first = connection.check();
  expect(connection.check()).toBe(first);
  await vi.advanceTimersByTimeAsync(4_999);
  expect(native).toHaveBeenCalledTimes(1);
  expect(connection.check()).toBe(first);
  await vi.advanceTimersByTimeAsync(1);
  await first;
  expect(connection.getSnapshot()).toBe('unavailable');
  await vi.advanceTimersByTimeAsync(5_000);
  expect(native).toHaveBeenCalledTimes(2);
});

// 【補足】/health は認証不要だが /capabilities は認証が要る。/capabilities が 401 なら 'auth-required' に
// し、トークンが変わらない限り成功しないので自動再試行しない（120 秒進めても呼び出し 2 回のまま）。
it('requires authenticated capabilities before resuming and stops retrying rejected credentials', async () => {
  vi.useFakeTimers();
  const native = vi
    .fn()
    .mockResolvedValueOnce(health())
    .mockResolvedValueOnce(new Response('', { status: 401 }));
  const connection = connectionWith(native, 'https://daemon', 'old');
  await connection.check();
  expect(connection.getSnapshot()).toBe('auth-required');
  await vi.advanceTimersByTimeAsync(120_000);
  expect(native).toHaveBeenCalledTimes(2);
});

// 【補足】呼び出し側が自分で中断（abort）した失敗や、400/403/404/409 などの業務上のエラーは
// daemon が生きている証拠なので、障害とみなさずプローブもしない。
it('does not treat business rejection or intentional cancellation as an outage', async () => {
  const native = vi.fn();
  const connection = connectionWith(native);
  const controller = new AbortController();
  controller.abort();
  connection.reportFailure(new TypeError('aborted fetch'), controller.signal);
  connection.reportFailure({ status: 400 });
  connection.reportFailure({ status: 403 });
  connection.reportFailure({ status: 404 });
  connection.reportFailure({ status: 409 });
  expect(connection.getSnapshot()).toBe('available');
  expect(native).not.toHaveBeenCalled();
});

// 【補足】特定エンドポイントが 401/5xx を返しても、直ちにゲートを閉じず（リスナーにも通知せず）、
// プローブで診断する。診断が正常ならそのまま 'available' で、新しい capabilities を一度だけ通知する。
// 一部の API だけの不調でシェル全体を止めないため。
it.each([401, 502, 503, 504])(
  'diagnoses endpoint %s without suspending a healthy connection',
  async (status) => {
    const native = vi
      .fn()
      .mockResolvedValueOnce(health())
      .mockResolvedValueOnce(capabilities());
    const connection = connectionWith(native);
    const listener = vi.fn();
    connection.subscribe(listener);
    connection.reportFailure({ status });
    expect(connection.getSnapshot()).toBe('available');
    expect(listener).not.toHaveBeenCalled();
    await connection.check();
    expect(connection.getSnapshot()).toBe('available');
    expect(listener).toHaveBeenCalledOnce();
    expect(connection.recoveredCapabilities?.features).toEqual(['test']);
  },
);

// 【補足】'Cannot read properties of null' のような TypeError は、ネットワーク障害（fetch の
// TypeError）とも消費側コードのバグとも区別がつかない。そのため即座に閉じずプローブで診断し、
// 診断中も業務リクエストは通す。daemon が健全なら generation も 0 のまま。
// `let release!:` の `!` は「後で必ず代入される」と型検査に伝える明確な代入アサーション。
it('diagnoses consumer TypeErrors without declaring a healthy daemon unavailable', async () => {
  let release!: (response: Response) => void;
  const native = vi
    .fn()
    .mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          release = resolve;
        }),
    )
    .mockResolvedValueOnce(capabilities());
  const connection = connectionWith(native);
  const listener = vi.fn();
  connection.subscribe(listener);
  connection.reportFailure(new TypeError('Cannot read properties of null'));
  const check = connection.check();
  await Promise.resolve();
  expect(connection.getSnapshot()).toBe('available');
  expect(connection.getGeneration()).toBe(0);
  expect(listener).not.toHaveBeenCalled();
  const business = vi.fn().mockResolvedValue(Response.json({ ok: true }));
  await expect(
    connection.wrapFetch(business)('/goals'),
  ).resolves.toBeInstanceOf(Response);
  release(health());
  await check;
  expect(connection.getSnapshot()).toBe('available');
  expect(connection.getGeneration()).toBe(0);
  expect(native).toHaveBeenCalledTimes(2);
});

// 【補足】wrapTransport で包んだ独自トランスポートの fetch がネットワークエラー（TypeError）で
// 失敗した場合は、ゲートを閉じ generation を 1 に進める。
it('closes the gate when a custom transport fetch rejects with TypeError', async () => {
  const native = vi.fn().mockRejectedValue(new TypeError('offline'));
  const connection = connectionWith(native);
  const transport = connection.wrapTransport({
    fetch: vi.fn().mockRejectedValue(new TypeError('network failed')),
    subscribeEvents: vi.fn(),
    dispose: vi.fn(),
  } as unknown as import('@qwen-code/sdk/daemon').DaemonTransport);
  await expect(transport.fetch('/goals', {})).rejects.toThrow('network failed');
  expect(connection.getSnapshot()).toBe('unavailable');
  expect(connection.getGeneration()).toBe(1);
});

// 【補足】自動再接続（AutoReconnectTransport）で ACP WebSocket ⇔ REST/SSE にトランスポートが
// 入れ替わったとき、クライアントから見える type と supportsReplay（イベント再送対応）も
// 新しいトランスポートの値に更新されることを確認する。初期トランスポートを dispose 済みにして、
// 最初の呼び出しで必ず再接続（factory）が走るようにしている。
it.each([
  ['acp-ws', false, 'rest', true],
  ['rest', true, 'acp-ws', false],
] as const)(
  'updates the Web Shell client metadata from %s (replay %s) to %s (replay %s)',
  async (initialType, initialReplay, replacementType, replacementReplay) => {
    const native = vi
      .fn<typeof fetch>()
      .mockImplementation(async () => health());
    const connection = connectionWith(native);
    const initial =
      initialType === 'acp-ws'
        ? new AcpWsTransport('wss://daemon/acp', undefined, native)
        : new RestSseTransport('https://daemon', undefined, native);
    initial.dispose();
    const replacement: DaemonTransport = {
      type: replacementType,
      supportsReplay: replacementReplay,
      connected: true,
      fetch: native,
      subscribeEvents: vi.fn(async function* () {}),
      dispose: vi.fn(),
    };
    const reconnecting = new AutoReconnectTransport({
      baseUrl: 'https://daemon',
      initial,
      factory: async () => replacement,
    });
    const client = createDaemonClient(
      { baseUrl: 'https://daemon', transport: reconnecting },
      connection,
    );

    try {
      expect(client.transport.type).toBe(initialType);
      expect(client.transport.supportsReplay).toBe(initialReplay);

      await expect(client.health()).resolves.toEqual({ status: 'ok' });

      expect(reconnecting.type).toBe(replacementType);
      expect(reconnecting.supportsReplay).toBe(replacementReplay);
      expect(client.transport.type).toBe(replacementType);
      expect(client.transport.supportsReplay).toBe(replacementReplay);
      expect(connection.getSnapshot()).toBe('available');
    } finally {
      client.transport.dispose();
    }
  },
);

// 【補足】障害発生前に送った遅いリクエスト（/old, /slow）の失敗（タイムアウト・503）が、
// 復旧完了後に届いても、再びゲートを閉じたりプローブしたりしないこと。generation で
// 「古い世代の結果」と判定して無視する。
it('ignores pre-outage request failures that arrive after a successful recovery', async () => {
  let rejectOld!: (error: unknown) => void;
  let completeOld!: (response: Response) => void;
  const native = vi
    .fn()
    .mockResolvedValueOnce(health())
    .mockResolvedValueOnce(capabilities());
  const connection = connectionWith(native);
  const business = vi
    .fn()
    .mockImplementationOnce(
      () =>
        new Promise<Response>((_resolve, reject) => {
          rejectOld = reject;
        }),
    )
    .mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          completeOld = resolve;
        }),
    );
  const request = connection.wrapFetch(business);
  const oldFailure = request('/old').catch((error) => error);
  const oldResponse = request('/slow');
  connection.reportFailure(new DaemonTransportClosedError('offline'));
  await connection.check();
  expect(connection.getSnapshot()).toBe('available');
  rejectOld(new DOMException('timeout', 'TimeoutError'));
  completeOld(new Response('', { status: 503 }));
  await oldFailure;
  await oldResponse;
  expect(connection.getSnapshot()).toBe('available');
  expect(native).toHaveBeenCalledTimes(2);
});

// 【補足】診断プローブの実行中に新たな障害が発生した場合、その古いプローブが後から成功しても
// 'available' に戻さず（recoveredCapabilities も設定しない）、新しい障害に対して改めてプローブすること。
// vi.waitFor は条件が満たされるまで再評価を繰り返すユーティリティ。
it('rechecks an outage discovered while an older diagnostic probe is in flight', async () => {
  let completeOld!: (response: Response) => void;
  const native = vi
    .fn()
    .mockResolvedValueOnce(health())
    .mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          completeOld = resolve;
        }),
    )
    .mockRejectedValue(new TypeError('offline'));
  const connection = connectionWith(native);
  connection.reportFailure({ status: 503 });
  const oldProbe = connection.check();
  await vi.waitFor(() => expect(native).toHaveBeenCalledTimes(2));
  connection.reportFailure(new DaemonTransportClosedError('new outage'));
  expect(connection.getSnapshot()).toBe('unavailable');
  completeOld(capabilities());
  await oldProbe;
  await vi.waitFor(() => expect(native).toHaveBeenCalledTimes(3));
  expect(connection.getSnapshot()).toBe('unavailable');
  expect(connection.recoveredCapabilities).toBeUndefined();
  expect(native).toHaveBeenCalledTimes(3);
});

// 【補足】waitUntilAvailable(signal) は復旧まで待つ Promise。signal を中断すると AbortError で終わり、
// dispose すると待機中のものは DaemonUnavailableError で終わる。dispose 後に遅れて届いた
// プローブ成功で状態を戻したり、続きのプローブ（/capabilities）を送ったりしないことも確認する。
it('does not let late successes restore a disposed connection and cancels waiters', async () => {
  let release!: (response: Response) => void;
  const native = vi
    .fn()
    .mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          release = resolve;
        }),
    )
    .mockResolvedValueOnce(capabilities());
  const connection = connectionWith(native);
  connection.reportFailure(new DaemonTransportClosedError('offline'));
  const check = connection.check();
  await Promise.resolve();
  const signal = new AbortController();
  const cancelled = connection
    .waitUntilAvailable(signal.signal)
    .catch((error) => error);
  signal.abort();
  expect((await cancelled).name).toBe('AbortError');
  const waiter = connection.waitUntilAvailable().catch((error) => error);
  connection.dispose();
  expect(await waiter).toBeInstanceOf(DaemonUnavailableError);
  release(health());
  await check;
  expect(native).toHaveBeenCalledTimes(1);
  expect(connection.getSnapshot()).toBe('unavailable');
});

// 【補足】イベント購読（SSE 等）の開始処理が待っている間に障害が起きたら、待機明けにゲートを
// 再確認して DaemonUnavailableError で失敗し、実際の購読（subscribe）は呼ばないこと。
it('rechecks the gate after an event subscription wait resolves', async () => {
  const native = vi.fn().mockRejectedValue(new TypeError('offline'));
  const connection = connectionWith(native);
  const subscribe = vi.fn(async function* () {});
  const transport = connection.wrapTransport({
    fetch: vi.fn(),
    subscribeEvents: subscribe,
    dispose: vi.fn(),
  } as unknown as import('@qwen-code/sdk/daemon').DaemonTransport);
  const subscription = transport
    .subscribeEvents('session', { signal: new AbortController().signal })
    .next();
  connection.reportFailure(new DaemonTransportClosedError('offline'));
  await expect(subscription).rejects.toBeInstanceOf(DaemonUnavailableError);
  expect(subscribe).not.toHaveBeenCalled();
});

// 【補足】registerDaemonAvailability で接続先ごとに登録した可用性管理を、createDaemonClient で作った
// クライアントが自動で見つけて共有すること（末尾スラッシュの有無は同一視）。REST の失敗で閉じた
// ゲートが、トランスポート経由の呼び出し（capabilities）も止めることを確認する。
it('gates both native REST and custom transport calls through the shared connection', async () => {
  const native = vi.fn().mockRejectedValue(new TypeError('offline'));
  const transportFetch = vi.fn().mockResolvedValue(Response.json({}));
  const connection = connectionWith(native, 'http://localhost');
  const unregister = registerDaemonAvailability(
    'http://localhost/',
    undefined,
    connection,
  );
  expect(findDaemonAvailability('http://localhost')).toBe(connection);
  const client = createDaemonClient({
    baseUrl: 'http://localhost',
    transport: {
      fetch: transportFetch,
      restFetch: native,
      dispose: vi.fn(),
    } as unknown as import('@qwen-code/sdk/daemon').DaemonTransport,
  });
  await expect(client.requestRest('/goals', {}, 0)).rejects.toThrow('offline');
  await expect(client.capabilities()).rejects.toBeInstanceOf(
    DaemonUnavailableError,
  );
  expect(transportFetch).not.toHaveBeenCalled();
  unregister();
});

// 【補足】呼び出し側の期限切れ（caller）、SDK のタイムアウト（sdk）、中断された signal と TypeError の
// 組み合わせ（caller-type-error）のいずれも、ゲートを閉じない（generation 0 のまま）こと。
// タイムアウトは daemon の遅延の可能性はあっても障害とは断定できないため。
it('keeps healthy traffic open when a caller or SDK deadline expires', async () => {
  for (const mode of ['caller', 'sdk', 'caller-type-error']) {
    const callerOwned = mode !== 'sdk';
    const native = vi
      .fn()
      .mockResolvedValueOnce(health())
      .mockResolvedValueOnce(capabilities());
    const connection = connectionWith(native);
    const controller = new AbortController();
    const error = new DOMException('deadline', 'TimeoutError');
    if (callerOwned) controller.abort(error);
    connection.reportFailure(
      mode === 'caller-type-error' ? new TypeError('aborted') : error,
      callerOwned ? controller.signal : undefined,
    );
    expect(connection.getSnapshot()).toBe('available');
    expect(connection.getGeneration()).toBe(0);
    await connection.check();
    expect(connection.getSnapshot()).toBe('available');
  }
});

// 【補足】障害中に通常の check() を何度呼んでも再試行スケジュール（5 秒間隔）を前倒ししない。
// 一方 check(true)（利用者の「再試行」ボタン等）は即座にプローブする。復旧後は余計なプローブを
// 走らせない（60 秒進めても呼び出し回数は 4 のまま）。
it('keeps ordinary checks inside the recovery schedule and permits an immediate retry', async () => {
  vi.useFakeTimers();
  const native = vi.fn().mockRejectedValue(new TypeError('offline'));
  const connection = connectionWith(native);
  await connection.check();
  for (let i = 0; i < 4; i++) {
    await vi.advanceTimersByTimeAsync(1000);
    await connection.check();
  }
  expect(native).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1000);
  expect(native).toHaveBeenCalledTimes(2);
  native.mockResolvedValueOnce(health()).mockResolvedValueOnce(capabilities());
  await connection.check(true);
  expect(connection.getSnapshot()).toBe('available');
  await vi.advanceTimersByTimeAsync(60_000);
  expect(native).toHaveBeenCalledTimes(4);
});

// 【補足】認証で拒否された後は、通常の check() ではプローブしない（同じトークンでは結果が変わらない）。
// 明示的な check(true) のときだけ再プローブする。
it('ignores ordinary checks after authentication rejection until explicit retry', async () => {
  const native = vi
    .fn()
    .mockResolvedValueOnce(new Response('', { status: 401 }));
  const connection = connectionWith(native);
  await connection.check();
  await connection.check();
  expect(native).toHaveBeenCalledTimes(1);
  native.mockResolvedValueOnce(health()).mockResolvedValueOnce(capabilities());
  await connection.check(true);
  expect(connection.getSnapshot()).toBe('available');
});
