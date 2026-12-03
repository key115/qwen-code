/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: device-flow.ts（`qwen serve` デーモン上で OAuth 2.0 デバイス認可グラント
// RFC 8628 を仲介する DeviceFlowRegistry）の単体テスト。
// デバイスフローとは「デーモンが IdP（認証サーバー）からユーザーコードと検証 URL を受け取り、ユーザーが
// ブラウザでそのコードを入力して承認するまで、デーモンが定期的に IdP をポーリングしてトークンを取得する」方式。
// 主な検証観点:
// - BrandedSecret: device_code や PKCE verifier が文字列変換・JSON 化・ログで漏れないこと
// - start / get / cancel: プロバイダーごとのシングルトン、同時実行数上限、公開ビューの秘匿
// - ポーリング: slow_down による間隔延長、期限切れ、エラー、成功時のトークン保存（persist）
// - タイムアウト: 応答しないプロバイダーでもレジストリ側の Promise.race で必ず抜け出せること
// - 終了後の猶予期間（TERMINAL_GRACE_MS）と sweep による掃除、dispose 時の後片付け
// 本物のタイマーは使わず、時計（now）とスケジューラー（schedule/scheduleInterval）を依存注入で差し替えた
// 偽物を使い、時間経過を決定的に再現している。

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  brandSecret,
  unsafeRevealSecret,
  DEVICE_FLOW_DEFAULT_INTERVAL_MS,
  DEVICE_FLOW_MAX_CONCURRENT,
  DEVICE_FLOW_MAX_EXPIRES_IN_SEC,
  DEVICE_FLOW_MAX_INTERVAL_MS,
  DEVICE_FLOW_PERSIST_TIMEOUT_MS,
  DEVICE_FLOW_POLL_TIMEOUT_MS,
  DEVICE_FLOW_SLOW_DOWN_BUMP_MS,
  DEVICE_FLOW_START_TIMEOUT_MS,
  DeviceFlowPollTimeoutError,
  DEVICE_FLOW_TERMINAL_GRACE_MS,
  DeviceFlowRegistry,
  TooManyActiveDeviceFlowsError,
  UnsupportedDeviceFlowProviderError,
  type DeviceFlowEventEmission,
  type DeviceFlowEventSink,
  type DeviceFlowPollResult,
  type DeviceFlowProvider,
  type DeviceFlowProviderId,
} from './device-flow.js';

// 【補足】ここからテスト用の偽の時計とスケジューラー。
// - FakeClock: now を手動で進める（tick）
// - FakeScheduler: setTimeout 相当（callbacks）と setInterval 相当（intervals）を記録するだけで自動では実行しない。
//   flushDue(now) で「その時刻までに期限が来たワンショットのコールバック」をまとめて実行する。
// これにより「5 秒後にポーリング」のような処理を、実時間を待たずにテストから任意のタイミングで発火できる。
interface FakeClock {
  now: number;
  tick(ms: number): void;
}

interface ScheduledCallback {
  fireAt: number;
  cb: () => void;
  cancelled: boolean;
}

interface FakeScheduler {
  callbacks: ScheduledCallback[];
  intervals: Array<{ ms: number; cb: () => void; cancelled: boolean }>;
  flushDue(now: number): void;
}

// 【補足】DeviceFlowRegistry のコンストラクターに渡す依存（now / schedule / scheduleInterval / clear*）一式を作る。
// 返されるハンドルは記録用オブジェクトそのもので、clear* は cancelled フラグを立てるだけ。
function makeClockAndScheduler(): {
  clock: FakeClock;
  scheduler: FakeScheduler;
  schedule: (ms: number, cb: () => void) => unknown;
  scheduleInterval: (ms: number, cb: () => void) => unknown;
  clearScheduled: (handle: unknown) => void;
  clearScheduledInterval: (handle: unknown) => void;
  now: () => number;
} {
  const clock: FakeClock = {
    now: 1_700_000_000_000,
    tick(ms) {
      clock.now += ms;
    },
  };
  const callbacks: ScheduledCallback[] = [];
  const intervals: Array<{ ms: number; cb: () => void; cancelled: boolean }> =
    [];
  return {
    clock,
    scheduler: {
      callbacks,
      intervals,
      flushDue(now) {
        for (const c of callbacks) {
          if (!c.cancelled && c.fireAt <= now) {
            c.cancelled = true;
            c.cb();
          }
        }
      },
    },
    now: () => clock.now,
    schedule: (ms, cb) => {
      const entry: ScheduledCallback = {
        fireAt: clock.now + ms,
        cb,
        cancelled: false,
      };
      callbacks.push(entry);
      return entry;
    },
    scheduleInterval: (ms, cb) => {
      const entry = { ms, cb, cancelled: false };
      intervals.push(entry);
      return entry;
    },
    clearScheduled: (h) => {
      (h as ScheduledCallback).cancelled = true;
    },
    clearScheduledInterval: (h) => {
      (h as { cancelled: boolean }).cancelled = true;
    },
  };
}

// 【補足】DeviceFlowProvider の偽実装（本物は qwen-device-flow-provider.ts で、実際に Qwen の IdP と HTTP 通信する）。
// - start(): 呼ばれるたびに連番の deviceCode / pkceVerifier / userCode を返す（startCount で識別）
// - poll(): pollScript 配列の先頭から結果を 1 つずつ返す。空なら常に 'pending'（ユーザー未承認）
// - 成功結果の persist（トークン保存）は呼び出し回数を数えるラッパーで包む
// 各種フラグ（startError / startHangs / pollThrowsWith / pollHangs）で異常系を再現する。
class FakeProvider implements DeviceFlowProvider {
  readonly providerId: DeviceFlowProviderId = 'qwen-oauth';
  startCount = 0;
  pollCount = 0;
  pollScript: DeviceFlowPollResult[] = [];
  persistCalls = 0;
  startError: Error | undefined;
  expiresIn = 600; // 10 minutes （有効期限は 10 分）
  interval: number | undefined = undefined;
  /** Test hook: when `true`, `start()` returns a Promise that NEVER
   *  resolves and ignores the supplied `signal`. Models a misbehaving
   *  / future provider whose underlying I/O isn't abortable —
   *  registry's authoritative timeout (Promise.race) is the only
   *  thing that can rescue the await. PR #4255 fold-in 7 #1.
   *
   *  日本語
   *  テスト用フック: `true` のとき、`start()` は決して解決しない Promise を返し、渡された `signal` も無視する。
   *  下層の I/O が中断（abort）できない、行儀の悪い／将来のプロバイダーを模したもの。
   *  この await から抜け出せるのは、レジストリ側の確定的なタイムアウト（Promise.race）だけ。 */
  startHangs = false;
  /** Test hook: when set, `poll()` throws this Error on the next call.
   *  Models a non-conforming provider that violates the
   *  `DeviceFlowProvider.poll()` `@remarks` sanitization contract by
   *  throwing raw IdP detail. PR #4255 fold-in 8 #1.
   *
   *  日本語
   *  テスト用フック: 設定されていると、次の `poll()` 呼び出しでこの Error を投げる。
   *  IdP の生の詳細を含む例外を投げることで、`DeviceFlowProvider.poll()` の `@remarks` にある
   *  サニタイズ（無害化）の契約に違反する、規約不適合なプロバイダーを模したもの。 */
  pollThrowsWith: Error | undefined;
  /** Test hook: when `true`, `poll()` returns a Promise that NEVER
   *  resolves and ignores the supplied `signal`. Models a misbehaving
   *  provider whose underlying I/O isn't abortable — registry's
   *  authoritative `Promise.race` against `DEVICE_FLOW_POLL_TIMEOUT_MS`
   *  is the only thing that can rescue the await. PR #4255 follow-up
   *  review thread (deepseek-v4-pro).
   *
   *  日本語
   *  テスト用フック: `true` のとき、`poll()` は決して解決しない Promise を返し、`signal` も無視する。
   *  下層の I/O を中断できない行儀の悪いプロバイダーを模したもの。この await から抜け出せるのは、
   *  レジストリ側の `DEVICE_FLOW_POLL_TIMEOUT_MS` との `Promise.race` だけ。 */
  pollHangs = false;
  /** Most recent `opts.signal` observed by `poll`. Test hook for the
   *  abort-mid-poll assertion: after `registry.cancel(...)`, this
   *  signal MUST report `.aborted === true` so the upstream HTTP
   *  socket can be torn down.
   *
   *  日本語
   *  `poll` が最後に受け取った `opts.signal`。ポーリング途中の中断を検証するためのテスト用フック:
   *  `registry.cancel(...)` の後、このシグナルは必ず `.aborted === true` を示さなければならない。
   *  そうすることで上流（IdP）への HTTP ソケットを閉じられる。 */
  lastPollSignal: AbortSignal | undefined;

  async start(): Promise<{
    deviceCode: ReturnType<typeof brandSecret>;
    pkceVerifier: ReturnType<typeof brandSecret>;
    userCode: string;
    verificationUri: string;
    verificationUriComplete?: string;
    expiresIn: number;
    interval?: number;
  }> {
    this.startCount += 1;
    if (this.startError) throw this.startError;
    if (this.startHangs) {
      // Never resolves and intentionally ignores `signal` — models a
      // non-cooperative provider. Registry's Promise.race timeout is
      // what must rescue this `await`.
      // 決して解決せず、意図的に `signal` を無視する — 協調しないプロバイダーを模している。
      // この `await` を救い出すべきなのは、レジストリの Promise.race によるタイムアウト。
      await new Promise<never>(() => {});
      throw new Error('unreachable');
    }
    return {
      deviceCode: brandSecret(`device-${this.startCount}`),
      pkceVerifier: brandSecret(`pkce-${this.startCount}`),
      userCode: `USER-${this.startCount}`,
      verificationUri: 'https://idp.example/verify',
      verificationUriComplete: 'https://idp.example/verify?user=AB12',
      expiresIn: this.expiresIn,
      ...(this.interval !== undefined ? { interval: this.interval } : {}),
    };
  }

  async poll(
    _state: unknown,
    opts: { signal: AbortSignal },
  ): Promise<DeviceFlowPollResult> {
    this.pollCount += 1;
    this.lastPollSignal = opts.signal;
    if (this.pollThrowsWith !== undefined) {
      const err = this.pollThrowsWith;
      this.pollThrowsWith = undefined;
      throw err;
    }
    if (this.pollHangs) {
      // Never resolves, ignores `signal`. Registry's Promise.race
      // timeout is the only path out.
      // 決して解決せず、`signal` も無視する。レジストリの Promise.race タイムアウトが唯一の出口。
      await new Promise<never>(() => {});
      throw new Error('unreachable');
    }
    if (opts.signal.aborted) return { kind: 'pending' };
    if (this.pollScript.length === 0) {
      return { kind: 'pending' };
    }
    const next = this.pollScript.shift()!;
    if (next.kind === 'success') {
      const inner = next;
      return {
        kind: 'success',
        persist: async (persistOpts: { signal: AbortSignal }) => {
          this.persistCalls += 1;
          return inner.persist(persistOpts);
        },
      };
    }
    return next;
  }
}

// 【補足】レジストリが発行するイベント（started / authorized / failed など）を配列に記録する偽の配信先。
// 本番ではワークスペースの SSE ストリームに流れ、SDK クライアントが受信する。clientId は発端となったクライアントの ID。
function makeEventSink(): {
  sink: DeviceFlowEventSink;
  emissions: Array<{ emission: DeviceFlowEventEmission; clientId?: string }>;
} {
  const emissions: Array<{
    emission: DeviceFlowEventEmission;
    clientId?: string;
  }> = [];
  return {
    emissions,
    sink: {
      publish(emission, originatorClientId) {
        emissions.push({ emission, clientId: originatorClientId });
      },
    },
  };
}

// 【補足】偽の時計・スケジューラー・イベント配信先・監査ログ記録先を注入して DeviceFlowRegistry を組み立てる。
// resolveProvider は 'qwen-oauth' のときだけ偽プロバイダーを返す（それ以外は未対応プロバイダー扱い）。
// `as never` は、テスト用の緩い型をコンストラクターの厳密なタイマー型に合わせるための型アサーション。
function buildRegistry(provider: FakeProvider) {
  const env = makeClockAndScheduler();
  const events = makeEventSink();
  const auditLines: Array<Record<string, unknown>> = [];
  const registry = new DeviceFlowRegistry({
    events: events.sink,
    audit: { record: (line) => auditLines.push({ ...line }) },
    resolveProvider: (id) => (id === 'qwen-oauth' ? provider : undefined),
    now: env.now,
    schedule: env.schedule as never,
    scheduleInterval: env.scheduleInterval as never,
    clearScheduled: env.clearScheduled as never,
    clearScheduledInterval: env.clearScheduledInterval as never,
  });
  return { registry, env, events: events.emissions, auditLines };
}

describe('BrandedSecret', () => {
  // The earlier `new String(value)` shape leaked through `+`, template
  // literals, and `valueOf` — coercion via `Symbol.toPrimitive` followed
  // the wrapper's `valueOf` which returned the primitive. The fix uses a
  // frozen plain object + WeakMap; ALL four coercion paths
  // (`String()`, `JSON.stringify`, `+`, template literal) must redact.
  //
  // 日本語
  // 以前の `new String(value)` 形式は、`+`、テンプレートリテラル、`valueOf` 経由で漏れていた —
  // `Symbol.toPrimitive` による型変換がラッパーの `valueOf` をたどり、それが生の文字列を返していたため。
  // 修正版は凍結した素のオブジェクト + WeakMap を使う。4 つの変換経路
  // （`String()`、`JSON.stringify`、`+`、テンプレートリテラル）すべてで伏せ字にならなければならない。
  // 【補足】BrandedSecret は「中身を持たない目印オブジェクト」で、本当の値はモジュール内の WeakMap に保存される。
  // unsafeRevealSecret() でのみ取り出せるので、うっかりログや HTTP 応答に混ざっても '[redacted]' としか出ない。

  it('JSON.stringify on a secret returns "[redacted]" and preserves siblings', () => {
    const secret = brandSecret('SUPER-SECRET-DEVICE-CODE');
    const wrapped = { deviceCode: secret, label: 'demo' };
    const json = JSON.stringify(wrapped);
    expect(json).not.toContain('SUPER-SECRET-DEVICE-CODE');
    expect(json).toContain('[redacted]');
    expect(json).toContain('"label":"demo"');
  });

  it('String(secret) redacts (toString hook)', () => {
    const secret = brandSecret('LEAK-ME-IF-YOU-DARE');
    expect(String(secret)).toBe('[redacted]');
  });

  it('"prefix" + secret redacts (the path the old String-wrapper LEAKED)', () => {
    const secret = brandSecret('PRIMITIVE-WOULD-LEAK');
    const concatenated = 'device_code=' + secret;
    expect(concatenated).not.toContain('PRIMITIVE-WOULD-LEAK');
    expect(concatenated).toBe('device_code=[redacted]');
  });

  it('template literal `${secret}` redacts', () => {
    const secret = brandSecret('TEMPLATE-LEAK');
    const interpolated = `code=${secret} mode=foo`;
    expect(interpolated).not.toContain('TEMPLATE-LEAK');
    expect(interpolated).toBe('code=[redacted] mode=foo');
  });

  // 【補足】単項 `+` による数値変換でも元の文字列が出てこない（NaN になる）こと。
  it('`+secret` (numeric coercion) yields NaN — does not expose primitive', () => {
    const secret = brandSecret('NUMERIC-COERCION-LEAK');
    expect(Number.isNaN(+secret)).toBe(true);
  });

  it('unsafeRevealSecret returns the original primitive', () => {
    const secret = brandSecret('THE-REAL-VALUE');
    expect(unsafeRevealSecret(secret)).toBe('THE-REAL-VALUE');
  });

  // 【補足】toString が '[redacted]' を返すだけの偽物では WeakMap に登録が無いので、取り出しは例外になること。
  it('unsafeRevealSecret throws when called on a non-secret object', () => {
    const fake = { toString: () => '[redacted]' } as unknown as ReturnType<
      typeof brandSecret
    >;
    expect(() => unsafeRevealSecret(fake)).toThrowError(/not a BrandedSecret/);
  });

  // 【補足】同じ値から作っても別オブジェクト（参照が違う）であること。中身の比較は unsafeRevealSecret 経由でのみ可能。
  it('two distinct brands compare unequal even when contents match', () => {
    const a = brandSecret('SAME');
    const b = brandSecret('SAME');
    expect(a).not.toBe(b);
    expect(unsafeRevealSecret(a)).toBe(unsafeRevealSecret(b));
  });
});

// 【補足】start() と、その結果として HTTP 応答・イベント・監査ログに出る「公開ビュー」の内容を検証するグループ。
describe('DeviceFlowRegistry — start / public view', () => {
  let provider: FakeProvider;
  let registry: DeviceFlowRegistry;
  let events: ReturnType<typeof buildRegistry>['events'];
  let auditLines: ReturnType<typeof buildRegistry>['auditLines'];

  beforeEach(() => {
    provider = new FakeProvider();
    const built = buildRegistry(provider);
    registry = built.registry;
    events = built.events;
    auditLines = built.auditLines;
  });

  afterEach(() => {
    registry.dispose();
  });

  // 【補足】新規開始（attached: false）で状態が 'pending'、ユーザーコードが見え、device_code / PKCE verifier は
  // 公開ビューに含まれず、'started' イベントが 1 件だけ出ることを確認する。
  it('emits started + returns redacted public view', async () => {
    const { view, attached } = await registry.start({
      providerId: 'qwen-oauth',
    });
    expect(attached).toBe(false);
    expect(view.status).toBe('pending');
    expect(view.userCode).toBe('USER-1');
    // Critical: public view never carries device_code / pkce_verifier.
    // 重要: 公開ビューには device_code / pkce_verifier を決して含めない。
    expect(JSON.stringify(view)).not.toContain('device-1');
    expect(JSON.stringify(view)).not.toContain('pkce-1');
    expect(events).toHaveLength(1);
    expect(events[0].emission.type).toBe('started');
    // Started emission MUST NOT include userCode/verificationUri (PR 21 §3).
    // started イベントには userCode / verificationUri を含めてはならない（PR 21 §3）。
    // 【補足】イベントはワークスペースの全購読者に配信されるため、ユーザーコードを流すと、開始したクライアント以外の
    // 誰かがそのコードで先に承認してしまう恐れがある。コードは開始した呼び出し元の HTTP 応答と GET でのみ取得させる。
    expect(JSON.stringify(events[0].emission.data)).not.toContain('USER-1');
    expect(JSON.stringify(events[0].emission.data)).not.toContain(
      'idp.example/verify',
    );
  });

  // 【補足】同じプロバイダーに対して 2 回目の start() は新規フローを作らず、既存の pending フローに
  // 合流（attached: true、同じ deviceFlowId）すること。IdP への start 呼び出しも 1 回のまま。
  it('idempotent take-over for the same providerId', async () => {
    const first = await registry.start({ providerId: 'qwen-oauth' });
    expect(first.attached).toBe(false);
    expect(provider.startCount).toBe(1);
    const second = await registry.start({ providerId: 'qwen-oauth' });
    expect(second.attached).toBe(true);
    expect(second.view.deviceFlowId).toBe(first.view.deviceFlowId);
    // Critical: provider.start should NOT have been called a second time.
    // 重要: provider.start が 2 回目に呼ばれていてはならない。
    expect(provider.startCount).toBe(1);
  });

  // 【補足】別のクライアント（sdk-client-B）が既存フローに合流した場合は、監査ログに 'take-over' で始まるヒントを残し、
  // 元の開始者（sdk-client-A）の ID も含めること。誰が他人のログインフローに相乗りしたか追跡できるようにするため。
  it('take-over by a different clientId emits a take-over audit (fold-in 6 #6)', async () => {
    await registry.start({
      providerId: 'qwen-oauth',
      initiatorClientId: 'sdk-client-A',
    });
    auditLines.length = 0;
    await registry.start({
      providerId: 'qwen-oauth',
      initiatorClientId: 'sdk-client-B',
    });
    const takeoverAudit = auditLines.find(
      (line) =>
        line['status'] === 'started' &&
        line['clientId'] === 'sdk-client-B' &&
        typeof line['hint'] === 'string' &&
        (line['hint'] as string).startsWith('take-over'),
    );
    expect(takeoverAudit).toBeDefined();
    expect(takeoverAudit?.['hint']).toContain('sdk-client-A');
  });

  // 【補足】同じクライアントが再送しただけ（リトライ等）なら、take-over の監査は出さないこと（ノイズ削減）。
  it('take-over by the SAME clientId does not emit a take-over audit', async () => {
    await registry.start({
      providerId: 'qwen-oauth',
      initiatorClientId: 'sdk-client-A',
    });
    auditLines.length = 0;
    await registry.start({
      providerId: 'qwen-oauth',
      initiatorClientId: 'sdk-client-A',
    });
    expect(
      auditLines.some(
        (line) =>
          typeof line['hint'] === 'string' &&
          (line['hint'] as string).startsWith('take-over'),
      ),
    ).toBe(false);
  });

  it('concurrent start() for the same providerId coalesces — provider.start fires once', async () => {
    // Without the in-flight Promise map, both concurrent callers would
    // pass the "no existing pending entry" check, both would call
    // provider.start (two IdP round-trips), and the second's byProvider
    // write would clobber the first — leaking an orphan poll timer.
    // 実行中の Promise を保持するマップが無いと、同時に呼んだ 2 つの呼び出し元が両方とも「既存の pending エントリーなし」
    // の確認を通過し、両方が provider.start を呼び（IdP への往復が 2 回）、2 つ目の byProvider への書き込みが
    // 1 つ目を上書きする — その結果、孤立したポーリングタイマーが漏れる。
    // 【補足】JavaScript はシングルスレッドだが、await を挟むと他の処理が割り込むため、このような競合が起きる。
    const [first, second, third] = await Promise.all([
      registry.start({ providerId: 'qwen-oauth' }),
      registry.start({ providerId: 'qwen-oauth' }),
      registry.start({ providerId: 'qwen-oauth' }),
    ]);
    expect(provider.startCount).toBe(1);
    // All three observers should agree on the same deviceFlowId.
    // 3 つの呼び出し元すべてが同じ deviceFlowId を受け取るはず。
    expect(first.view.deviceFlowId).toBe(second.view.deviceFlowId);
    expect(second.view.deviceFlowId).toBe(third.view.deviceFlowId);
    // Exactly one is the fresh start; the other two are take-overs.
    // ちょうど 1 つが新規開始で、残り 2 つは合流（take-over）。
    const attachedCount = [first, second, third].filter(
      (r) => r.attached,
    ).length;
    expect(attachedCount).toBe(2);
  });

  // 【補足】resolveProvider が undefined を返すプロバイダー ID は UnsupportedDeviceFlowProviderError で拒否すること。
  it('rejects unsupported provider', async () => {
    await expect(
      registry.start({ providerId: 'unknown-idp' as DeviceFlowProviderId }),
    ).rejects.toBeInstanceOf(UnsupportedDeviceFlowProviderError);
  });

  // 【補足】同時に有効なフローの上限（4 件）を、別々のプロバイダー ID を 5 つ用意して順番に start() し、
  // 5 件目が TooManyActiveDeviceFlowsError になることで確認する（濫用対策）。
  // このテストだけは複数プロバイダーが必要なので、buildRegistry を使わず個別にレジストリを組み立てている。
  it('caps at DEVICE_FLOW_MAX_CONCURRENT', async () => {
    const providers = new Map<DeviceFlowProviderId, FakeProvider>();
    for (let i = 0; i < DEVICE_FLOW_MAX_CONCURRENT + 1; i += 1) {
      providers.set(
        `provider-${i}` as DeviceFlowProviderId,
        new FakeProvider(),
      );
    }
    const env = makeClockAndScheduler();
    const events = makeEventSink();
    const reg = new DeviceFlowRegistry({
      events: events.sink,
      resolveProvider: (id) => providers.get(id),
      now: env.now,
      schedule: env.schedule as never,
      scheduleInterval: env.scheduleInterval as never,
      clearScheduled: env.clearScheduled as never,
      clearScheduledInterval: env.clearScheduledInterval as never,
    });
    try {
      for (let i = 0; i < DEVICE_FLOW_MAX_CONCURRENT; i += 1) {
        await reg.start({
          providerId: `provider-${i}` as DeviceFlowProviderId,
        });
      }
      await expect(
        reg.start({
          providerId:
            `provider-${DEVICE_FLOW_MAX_CONCURRENT}` as DeviceFlowProviderId,
        }),
      ).rejects.toBeInstanceOf(TooManyActiveDeviceFlowsError);
    } finally {
      reg.dispose();
    }
  });

  it('caps at DEVICE_FLOW_MAX_CONCURRENT under CONCURRENT distinct-provider starts (round-13 #1)', async () => {
    // PR #4255 round-13 #1 (gpt-5.5 review C1gh0): the sequential
    // cap test above established the accounting rule, but only the
    // CONCURRENT case exposes the bug fix. Pre-fix:
    // `countActive()` counted only `byProvider`; concurrent
    // `start()` calls for MAX+1 distinct providers all reach the
    // cap check synchronously (before any awaits), all see count=0
    // (no byProvider entries yet), and all pass. Post-fix: the
    // counter includes `inFlightStarts.size`, so the second concurrent
    // caller sees count=1, the third count=2, and the (MAX+1)th
    // caller is rejected.
    //
    // 日本語
    // 上の逐次版の上限テストで数え方の規則は確認済みだが、修正したバグが表面化するのは「同時」の場合だけ。
    // 修正前: `countActive()` は `byProvider` だけを数えていた。MAX+1 個の異なるプロバイダーへの `start()` を
    // 同時に呼ぶと、全員が（await より前に）同期的に上限チェックに到達し、全員が count=0（まだ byProvider に
    // エントリーが無い）を見て通過してしまっていた。修正後: カウンターに `inFlightStarts.size`（開始処理中の数）を
    // 含めるので、2 番目の同時呼び出しは count=1、3 番目は count=2 を見て、MAX+1 番目は拒否される。
    // 【補足】Promise.allSettled は全 Promise の成否を待って結果を配列で返す（1 つが失敗しても他を待つ）。
    const providers = new Map<DeviceFlowProviderId, FakeProvider>();
    for (let i = 0; i < DEVICE_FLOW_MAX_CONCURRENT + 1; i += 1) {
      providers.set(
        `provider-${i}` as DeviceFlowProviderId,
        new FakeProvider(),
      );
    }
    const env = makeClockAndScheduler();
    const events = makeEventSink();
    const reg = new DeviceFlowRegistry({
      events: events.sink,
      resolveProvider: (id) => providers.get(id),
      now: env.now,
      schedule: env.schedule as never,
      scheduleInterval: env.scheduleInterval as never,
      clearScheduled: env.clearScheduled as never,
      clearScheduledInterval: env.clearScheduledInterval as never,
    });
    try {
      const results = await Promise.allSettled(
        Array.from({ length: DEVICE_FLOW_MAX_CONCURRENT + 1 }, (_, i) =>
          reg.start({
            providerId: `provider-${i}` as DeviceFlowProviderId,
          }),
        ),
      );
      const fulfilled = results.filter((r) => r.status === 'fulfilled');
      const rejected = results.filter((r) => r.status === 'rejected');
      expect(fulfilled).toHaveLength(DEVICE_FLOW_MAX_CONCURRENT);
      expect(rejected).toHaveLength(1);
      expect(
        rejected[0]!.status === 'rejected' ? rejected[0]!.reason : null,
      ).toBeInstanceOf(TooManyActiveDeviceFlowsError);
    } finally {
      reg.dispose();
    }
  });
});

// 【補足】start() 後のポーリング（一定間隔で IdP に「承認されたか」を問い合わせる処理）の状態遷移を検証するグループ。
// 各テストの基本パターン:
// 1. provider.pollScript にポーリング結果を仕込む
// 2. start() する（この時点で最初のポーリングがスケジュールされる）
// 3. 時計を間隔 + 1ms 進め、flushDue で期限の来たコールバックを実行
// 4. flushAsync() で非同期のポーリング処理（Promise チェーン）を完了させる
// 5. イベントや get() の結果を確認する
describe('DeviceFlowRegistry — polling state machine', () => {
  let provider: FakeProvider;
  let env: ReturnType<typeof buildRegistry>['env'];
  let registry: DeviceFlowRegistry;
  let events: ReturnType<typeof buildRegistry>['events'];

  beforeEach(() => {
    provider = new FakeProvider();
    const built = buildRegistry(provider);
    env = built.env;
    registry = built.registry;
    events = built.events;
  });

  afterEach(() => {
    registry.dispose();
  });

  // 【補足】RFC 8628 では IdP が slow_down を返したらクライアントはポーリング間隔を 5 秒延ばさなければならない。
  // 間隔が既定 + 5 秒になり、'throttled' イベントが新しい間隔付きで出て、状態は 'pending' のままであることを確認する。
  it('honors slow_down by bumping intervalMs and emits throttled', async () => {
    provider.pollScript = [{ kind: 'slow_down' }];
    const { view: started } = await registry.start({
      providerId: 'qwen-oauth',
    });
    // Advance past one polling interval and flush.
    // ポーリング間隔 1 回分を超えて時計を進め、期限の来たコールバックを実行する。
    env.clock.tick(DEVICE_FLOW_DEFAULT_INTERVAL_MS + 1);
    env.scheduler.flushDue(env.clock.now);
    // Wait for the async poll handler to settle.
    // 非同期のポーリングハンドラーが完了するのを待つ。
    await flushAsync();

    const throttled = events.find((e) => e.emission.type === 'throttled');
    expect(throttled).toBeDefined();
    expect(
      (throttled!.emission.data as { intervalMs: number }).intervalMs,
    ).toBe(DEVICE_FLOW_DEFAULT_INTERVAL_MS + DEVICE_FLOW_SLOW_DOWN_BUMP_MS);

    const refreshed = registry.get(started.deviceFlowId);
    expect(refreshed?.intervalMs).toBe(
      DEVICE_FLOW_DEFAULT_INTERVAL_MS + DEVICE_FLOW_SLOW_DOWN_BUMP_MS,
    );
    expect(refreshed?.status).toBe('pending');
  });

  // 【補足】ユーザーが承認しポーリングが success を返したら、persist()（トークンをデーモンのディスクに保存）を
  // 1 回だけ呼び、'authorized' イベントを出し、状態を 'authorized' にすること。
  // 認可済みになった後の公開ビューからはユーザーコード・検証 URL が消える（もう不要で、漏れる理由がないため）。
  it('persists credentials on success and emits authorized', async () => {
    let persisted = false;
    provider.pollScript = [
      {
        kind: 'success',
        persist: async () => {
          persisted = true;
          return { expiresAt: 9_999, accountAlias: 'demo-user' };
        },
      },
    ];
    const { view: started } = await registry.start({
      providerId: 'qwen-oauth',
    });
    env.clock.tick(DEVICE_FLOW_DEFAULT_INTERVAL_MS + 1);
    env.scheduler.flushDue(env.clock.now);
    await flushAsync();

    expect(persisted).toBe(true);
    expect(provider.persistCalls).toBe(1);
    const authorized = events.find((e) => e.emission.type === 'authorized');
    expect(authorized).toBeDefined();
    const refreshed = registry.get(started.deviceFlowId);
    expect(refreshed?.status).toBe('authorized');
    // Public view of an authorized entry should NOT echo userCode/verificationUri.
    // 認可済みエントリーの公開ビューは userCode / verificationUri を返すべきではない。
    expect(refreshed?.userCode).toBeUndefined();
    expect(refreshed?.verificationUri).toBeUndefined();
  });

  // 【補足】IdP が RFC 8628 のエラー（access_denied＝ユーザーが拒否）を返したら、'failed' イベントを errorKind 付きで出し、
  // 状態を 'error' にすること。
  it('emits failed with errorKind on upstream RFC 8628 error', async () => {
    provider.pollScript = [
      { kind: 'error', errorKind: 'access_denied', hint: 'user said no' },
    ];
    const { view: started } = await registry.start({
      providerId: 'qwen-oauth',
    });
    env.clock.tick(DEVICE_FLOW_DEFAULT_INTERVAL_MS + 1);
    env.scheduler.flushDue(env.clock.now);
    await flushAsync();

    const failed = events.find((e) => e.emission.type === 'failed');
    expect(failed).toBeDefined();
    expect((failed!.emission.data as { errorKind: string }).errorKind).toBe(
      'access_denied',
    );
    const refreshed = registry.get(started.deviceFlowId);
    expect(refreshed?.status).toBe('error');
    expect(refreshed?.errorKind).toBe('access_denied');
  });

  // 【補足】終了状態（error など）のエントリーは、猶予期間（TERMINAL_GRACE_MS = 5 分）内なら get() で読めて、
  // それを過ぎて sweep（定期掃除）が走ると削除されること。SDK が切断・再接続しても結果を確認できるようにするため。
  it('terminal entries are readable via GET within grace, evicted after', async () => {
    provider.pollScript = [
      // Note: an upstream `expired_token` error puts the entry into
      // `status: 'error'` with `errorKind: 'expired_token'`. The
      // `'expired'` status is reserved for the time-based path
      // (now >= expiresAt) — see PR 21 §2 status machine.
      // 注意: 上流（IdP）の `expired_token` エラーは、エントリーを `status: 'error'`・`errorKind: 'expired_token'` にする。
      // `'expired'` という状態は、時刻ベースの経路（now >= expiresAt）専用 — PR 21 §2 の状態機械を参照。
      { kind: 'error', errorKind: 'expired_token' },
    ];
    const { view: started } = await registry.start({
      providerId: 'qwen-oauth',
    });
    // Drive to terminal.
    // 終了状態まで進める。
    env.clock.tick(DEVICE_FLOW_DEFAULT_INTERVAL_MS + 1);
    env.scheduler.flushDue(env.clock.now);
    await flushAsync();
    expect(registry.get(started.deviceFlowId)?.status).toBe('error');
    expect(registry.get(started.deviceFlowId)?.errorKind).toBe('expired_token');

    // Advance to just before grace expires — entry still readable.
    // 猶予期間が切れる直前まで進める — エントリーはまだ読める。
    env.clock.tick(DEVICE_FLOW_TERMINAL_GRACE_MS - 1);
    runSweepers(env);
    expect(registry.get(started.deviceFlowId)?.status).toBe('error');

    // Push past grace + one sweeper tick.
    // 猶予期間を超えて進め、掃除処理を 1 回実行する。
    env.clock.tick(2);
    runSweepers(env);
    expect(registry.get(started.deviceFlowId)).toBeUndefined();
  });

  it('does NOT import child_process or browser-launch helpers anywhere in the device-flow source path', () => {
    // Static-source check (PR 21 §8 #1 — runtime-locality contract).
    //
    // ESM module-namespace immutability prevents a runtime spawn-spy
    // (`Cannot redefine property: spawn`), so we assert structurally:
    // the source files must not reference any of the spawn / browser-
    // launch primitives that could break the "daemon never opens a
    // browser" property. A future commit that re-introduces one fails
    // here loudly.
    //
    // 日本語
    // ソースの静的チェック（PR 21 §8 #1 — 実行場所に関する契約）。
    //
    // ESM のモジュール名前空間は変更不可なので、実行時に spawn をスパイすることはできない
    // （`Cannot redefine property: spawn` になる）。そのため構造的に検証する: ソースファイルは、
    // 「デーモンは決してブラウザを開かない」という性質を壊しうる、プロセス起動／ブラウザ起動の仕組みを
    // 一切参照してはならない。将来のコミットがそれを再導入すると、ここで明確に失敗する。
    // 【補足】デーモンはリモートのサーバー上で動くことがあり、そこでブラウザを開いても利用者には見えない。
    // 検証 URL は SDK クライアント側に表示させるのが設計。
    const dir = path.dirname(fileURLToPath(import.meta.url));
    const sources = [
      fs.readFileSync(path.join(dir, 'device-flow.ts'), 'utf8'),
      fs.readFileSync(path.join(dir, 'qwen-device-flow-provider.ts'), 'utf8'),
    ];
    const forbiddenPatterns = [
      // Static imports
      // 静的な import 文での読み込み
      /from\s*['"]node:child_process['"]/,
      /from\s*['"]child_process['"]/,
      /from\s*['"]open['"]/,
      /from\s*['"]execa['"]/,
      /from\s*['"]shelljs['"]/,
      // Dynamic imports / requires
      // 動的な import() や require() での読み込み
      /import\s*\(\s*['"](node:)?child_process['"]\s*\)/,
      /require\s*\(\s*['"](node:)?child_process['"]\s*\)/,
      /require\s*\(\s*['"]open['"]\s*\)/,
      // Direct API surface
      // API の直接呼び出し
      /\bxdg-open\b/,
      /\bshell\.openExternal\b/,
      /\bprocess\.spawn\b/,
    ];
    for (const src of sources) {
      for (const pattern of forbiddenPatterns) {
        expect(src).not.toMatch(pattern);
      }
    }
  });
});

// 【補足】プロバイダーが応答しなくなった場合でも、レジストリ側のタイムアウト（Promise.race）で確実に抜け出せることを
// 検証するグループ。「authoritative（確定的）」とは、プロバイダーが AbortSignal に協力しなくても効くという意味。
describe('DeviceFlowRegistry — authoritative timeouts (fold-in 7)', () => {
  // 【補足】start() が永遠に返らないプロバイダーでも、START_TIMEOUT_MS（30 秒）経過で 'start timeout' エラーになり、
  // さらに「開始処理中」の枠が解放されて、次の start() が新規フロー（attached: false）として成功することを確認する。
  it('start() rejects when a non-abortable provider.start() hangs past START_TIMEOUT_MS (#1)', async () => {
    const provider = new FakeProvider();
    provider.startHangs = true;
    const built = buildRegistry(provider);
    const { registry, env } = built;
    try {
      const startPromise = registry.start({ providerId: 'qwen-oauth' });
      // Let the registry register its race timer.
      // レジストリが競争用（race）のタイマーを登録するのを待つ。
      await flushAsync();
      env.clock.tick(DEVICE_FLOW_START_TIMEOUT_MS + 1);
      env.scheduler.flushDue(env.clock.now);
      await expect(startPromise).rejects.toThrow(/start timeout/);
      // Critical: inFlightStarts slot must be released so a future
      // POST creates a fresh flow rather than re-attaching to the
      // hung promise.
      // 重要: inFlightStarts の枠を解放しなければならない。そうすれば、次の POST は止まった Promise に
      // 再合流するのではなく、新しいフローを作る。
      provider.startHangs = false;
      await expect(
        registry.start({ providerId: 'qwen-oauth' }),
      ).resolves.toMatchObject({ attached: false });
    } finally {
      registry.dispose();
    }
  });

  // 【補足】poll() が永遠に返らない場合の検証:
  // 1. 最初のポーリングを発火させ、30 秒（POLL_TIMEOUT_MS）経過まではまだ 'pending'
  // 2. 30 秒を超えるとレジストリのタイマーが AbortSignal を中断し、'failed'（upstream_error）イベントを出す
  // 3. エラーのヒント文はタイムアウトであることを明示し（「provider が例外を投げた」と誤解させない）、監査ログも同じ文言
  // 4. signal.reason は DeviceFlowPollTimeoutError のインスタンス
  // 5. タイムアウト後に次のポーリングを再スケジュールしない（pollCount は 1 のまま）
  it('poll() that hangs past POLL_TIMEOUT_MS surfaces as upstream_error and aborts the entry signal (follow-up review)', async () => {
    // PR #4255 follow-up review thread (deepseek-v4-pro): runPollTick
    // now races provider.poll() against DEVICE_FLOW_POLL_TIMEOUT_MS so
    // a non-abortable provider can no longer pin the per-providerId
    // singleton waiting for sweeper-level expiry. Aborts the signal
    // first so cooperative providers tear down cleanly; reject
    // surfaces in the catch as the bounded `upstream_error` hint.
    // runPollTick は provider.poll() と DEVICE_FLOW_POLL_TIMEOUT_MS を競争（race）させるようになったので、
    // 中断できないプロバイダーが、掃除処理による期限切れを待つ間ずっとプロバイダー単位のシングルトンを
    // 占有し続けることはなくなった。協調的なプロバイダーがきれいに後片付けできるよう、まずシグナルを中断する。
    // 拒否は catch 節で、長さに上限のある `upstream_error` のヒントとして表面化する。
    const provider = new FakeProvider();
    provider.pollHangs = true;
    const built = buildRegistry(provider);
    const { registry, env, events, auditLines } = built;
    try {
      const { view } = await registry.start({ providerId: 'qwen-oauth' });
      // Trigger the first poll tick.
      // 最初のポーリングを発火させる。
      env.clock.tick(DEVICE_FLOW_DEFAULT_INTERVAL_MS + 1);
      env.scheduler.flushDue(env.clock.now);
      // Let runPollTick reach the await.
      // runPollTick が await に到達するまで進める。
      await flushAsync();
      expect(provider.pollCount).toBe(1);
      // Race timer hasn't fired yet — entry is still pending.
      // 競争用タイマーはまだ発火していない — エントリーはまだ pending。
      expect(registry.get(view.deviceFlowId)?.status).toBe('pending');
      // Advance clock past POLL_TIMEOUT_MS; race timer fires, aborts
      // the entry signal, and rejects the wrapper promise.
      // 時計を POLL_TIMEOUT_MS を超えて進める。競争用タイマーが発火し、エントリーのシグナルを中断し、
      // ラッパーの Promise を拒否（reject）する。
      env.clock.tick(DEVICE_FLOW_POLL_TIMEOUT_MS + 1);
      env.scheduler.flushDue(env.clock.now);
      await flushAsync();
      // Signal must be aborted so cooperative providers can abandon
      // their in-flight fetch.
      // 協調的なプロバイダーが実行中の fetch を放棄できるよう、シグナルは中断されていなければならない。
      expect(provider.lastPollSignal?.aborted).toBe(true);
      // The catch block surfaces a bounded upstream_error to SSE.
      // catch 節が、長さに上限のある upstream_error を SSE に流す。
      const failed = events.find(
        (e) =>
          e.emission.type === 'failed' &&
          e.emission.data.deviceFlowId === view.deviceFlowId,
      );
      expect(failed).toBeDefined();
      if (failed && failed.emission.type === 'failed') {
        expect(failed.emission.data.errorKind).toBe('upstream_error');
        // PR #4291 follow-up review (qwen-latest, #2): the SSE/HTTP
        // hint must distinguish a registry-side timeout from a
        // provider throw. At 3 AM, on-call reading "provider.poll()
        // threw" would grep the provider source for a non-existent
        // throw site — when the actual issue is a hung IdP.
        // SSE / HTTP のヒントは、レジストリ側のタイムアウトとプロバイダーの例外を区別しなければならない。
        // 深夜 3 時に当番が「provider.poll() threw」を読むと、実際の原因は応答しない IdP なのに、
        // プロバイダーのソースから存在しない throw 箇所を探し回ることになる。
        expect(failed.emission.data.hint).toContain('timed out after');
        expect(failed.emission.data.hint).toContain('check IdP connectivity');
        // Negative assertion: the misleading provider-throw hint
        // MUST NOT appear on the timeout path.
        // 否定のアサーション: 誤解を招くプロバイダー例外用のヒントは、タイムアウトの経路で出てはならない。
        expect(failed.emission.data.hint).not.toContain(
          'see daemon audit log for details',
        );
      }
      // Audit captures the timeout for the operator. The hint must
      // NOT route through the misleading `provider.poll() threw (raw)`
      // template (that's reserved for real provider throws), and —
      // PR #4291 follow-up review (qwen-latest, round-4 #5) — the hint
      // MUST be present so operators reading the durable audit trail
      // can distinguish timeout from generic upstream_error. Audit
      // hint must match the SSE hint exactly.
      // 監査ログは運用者向けにタイムアウトを記録する。ヒントは誤解を招く `provider.poll() threw (raw)` の
      // テンプレート（本当にプロバイダーが例外を投げた場合専用）を通ってはならない。また、永続的な監査記録を読む
      // 運用者がタイムアウトと一般的な upstream_error を区別できるよう、ヒントは必ず存在しなければならない。
      // 監査ログのヒントは SSE のヒントと完全に一致しなければならない。
      const auditFailure = auditLines.find(
        (line) =>
          line['status'] === 'failed' && line['errorKind'] === 'upstream_error',
      );
      expect(auditFailure).toBeDefined();
      const auditHint = auditFailure?.['hint'] as string | undefined;
      expect(auditHint).toBeDefined();
      expect(auditHint).not.toContain('provider.poll() threw (raw)');
      expect(auditHint).toContain('timed out after');
      expect(auditHint).toContain('check IdP connectivity');
      // PR #4291 follow-up review (qwen-latest, round-4 #3): the
      // timeout sentinel built ONCE per timer-fire — `signal.reason`
      // and the rejection should be the SAME instance. Pin: the
      // signal we observed is aborted with a DeviceFlowPollTimeoutError
      // reason.
      // タイムアウトを示す目印のエラーはタイマー発火ごとに 1 回だけ作られる — `signal.reason` と拒否理由は
      // 同じインスタンスであるべき。固定する内容: 観測したシグナルは DeviceFlowPollTimeoutError を理由に中断されている。
      expect(provider.lastPollSignal?.aborted).toBe(true);
      const reason = provider.lastPollSignal?.reason as unknown;
      expect(reason).toBeInstanceOf(DeviceFlowPollTimeoutError);
      // PR #4291 follow-up review (Qwen Code review summary):
      // poll-tick must NOT reschedule itself after a timeout-driven
      // upstream_error (the entry has already transitioned to error
      // state; another poll would be a `entry.status !== 'pending'`
      // no-op at best, log noise at worst). Pin the invariant.
      // タイムアウトによる upstream_error の後、ポーリング処理は自分自身を再スケジュールしてはならない
      // （エントリーは既に error 状態に遷移している。もう一度ポーリングしても、良くて `entry.status !== 'pending'` による
      // 何もしない処理、悪ければログのノイズになる）。この不変条件を固定する。
      expect(provider.pollCount).toBe(1);
    } finally {
      registry.dispose();
    }
  });

  it('records lost_late_poll_after_timeout when provider.poll() resolves AFTER the registry race timeout (follow-up review #5)', async () => {
    // PR #4291 follow-up review (qwen-latest, #5): symmetric with
    // `lost_success_after_timeout` on the persist path. A flaky IdP
    // that responds 1s past the 30s ceiling should leave an audit
    // breadcrumb saying "IdP IS responsive, just slow" — without
    // this, the daemon and the operator get the same observability
    // as a fully unresponsive IdP. The fix attaches a passive
    // observer to the original `provider.poll()` promise.
    // persist 経路の `lost_success_after_timeout` と対になるもの。上限 30 秒の 1 秒後に応答するような
    // 不安定な IdP については、「IdP は応答している、ただ遅いだけ」という監査の手がかりを残すべき — これが無いと、
    // デーモンと運用者には、完全に応答しない IdP と同じ情報しか得られない。修正では、元の `provider.poll()` の
    // Promise に受動的な観測者（then/catch）を取り付ける。
    // 【補足】手順: (1) 解決を外から制御できる Promise を poll() から返す、(2) タイムアウトさせて error にする、
    // (3) その時点では遅延応答の監査はまだ無い、(4) 遅れて pending で解決させる、(5) 'lost_late_poll_after_timeout' の
    // 監査行が「応答はあるが遅い」というヒント付きで記録されることを確認する。
    const provider = new FakeProvider();
    let resolveLate!: (r: DeviceFlowPollResult) => void;
    const latePollPromise = new Promise<DeviceFlowPollResult>((resolve) => {
      resolveLate = resolve;
    });
    // Custom hook: poll returns the controllable promise, ignoring signal.
    // 独自のフック: poll は外部から制御できる Promise を返し、シグナルは無視する。
    provider.poll = async () => {
      provider.pollCount += 1;
      return latePollPromise;
    };
    const built = buildRegistry(provider);
    const { registry, env, auditLines } = built;
    try {
      const { view } = await registry.start({ providerId: 'qwen-oauth' });
      env.clock.tick(DEVICE_FLOW_DEFAULT_INTERVAL_MS + 1);
      env.scheduler.flushDue(env.clock.now);
      await flushAsync();
      expect(provider.pollCount).toBe(1);
      // Fire the registry race timer.
      // レジストリの競争用タイマーを発火させる。
      env.clock.tick(DEVICE_FLOW_POLL_TIMEOUT_MS + 1);
      env.scheduler.flushDue(env.clock.now);
      await flushAsync();
      // Outer wrapper rejected; entry transitioned to error/upstream_error.
      // 外側のラッパーは拒否され、エントリーは error / upstream_error に遷移した。
      const snapshot = registry.get(view.deviceFlowId);
      expect(snapshot?.status).toBe('error');
      // No `lost_late_poll_after_timeout` line YET — the original
      // promise hasn't resolved.
      // `lost_late_poll_after_timeout` の行は「まだ」無い — 元の Promise が解決していないため。
      expect(
        auditLines.some((line) =>
          (line['hint'] as string | undefined)?.includes(
            'lost_late_poll_after_timeout',
          ),
        ),
      ).toBe(false);
      // Now the IdP belatedly responds.
      // ここで IdP が遅れて応答する。
      resolveLate({ kind: 'pending' });
      await flushAsync();
      // The passive observer must have recorded an audit line.
      // 受動的な観測者が監査行を記録しているはず。
      const lateAudit = auditLines.find((line) =>
        (line['hint'] as string | undefined)?.includes(
          'lost_late_poll_after_timeout',
        ),
      );
      expect(lateAudit).toBeDefined();
      expect(lateAudit?.['errorKind']).toBe('upstream_error');
      expect(lateAudit?.['hint']).toContain('kind=pending');
      expect(lateAudit?.['hint']).toContain(
        `${DEVICE_FLOW_POLL_TIMEOUT_MS}ms ceiling`,
      );
      // PR #4291 follow-up review (qwen-latest, N1): kind=pending is a
      // real late response (the IdP eventually responded), so the
      // "responsive but slow" hint is appropriate here. The negative
      // is the kind === 'error' branch (separately tested below).
      // kind=pending は本物の遅延応答（IdP は最終的に応答した）なので、ここでは「応答はあるが遅い」というヒントが
      // 適切。その逆のケースは kind === 'error' の分岐（下で別途テスト）。
      expect(lateAudit?.['hint']).toContain('IdP is responsive but slow');
      expect(lateAudit?.['hint']).not.toContain('abort-driven');
    } finally {
      registry.dispose();
    }
  });

  it('records lost_late_poll_after_timeout with abort-driven hint when late resolution is kind=error (qwen-latest review N1)', async () => {
    // PR #4291 follow-up review (qwen-latest, N1): when the registry
    // race timer aborts `entry.cancelController.signal`, a cooperative
    // provider's `pollDeviceToken({signal})` typically throws
    // AbortError; the provider's catch then resolves to
    // `{kind: 'error', errorKind: 'upstream_error'}`. This success
    // handler fires with `latePollResult.kind === 'error'`. Earlier
    // shape would have audited "IdP is responsive but slow" — but the
    // IdP could be totally down; the "response" is just the provider's
    // abort cooperation. Pin the corrected attribution.
    // レジストリの競争用タイマーが `entry.cancelController.signal` を中断すると、協調的なプロバイダーの
    // `pollDeviceToken({signal})` は通常 AbortError を投げ、プロバイダーの catch がそれを
    // `{kind: 'error', errorKind: 'upstream_error'}` として解決する。すると（遅延観測者の）成功ハンドラーが
    // `latePollResult.kind === 'error'` で呼ばれる。以前の形では「IdP は応答しているが遅い」と監査していたが、
    // IdP は完全に落ちているかもしれず、その「応答」はプロバイダーが中断に協力しただけのもの。修正後の原因の帰属を固定する。
    const provider = new FakeProvider();
    let resolveLate!: (r: DeviceFlowPollResult) => void;
    const latePollPromise = new Promise<DeviceFlowPollResult>((resolve) => {
      resolveLate = resolve;
    });
    provider.poll = async () => {
      provider.pollCount += 1;
      return latePollPromise;
    };
    const built = buildRegistry(provider);
    const { registry, env, auditLines } = built;
    try {
      const { view } = await registry.start({ providerId: 'qwen-oauth' });
      env.clock.tick(DEVICE_FLOW_DEFAULT_INTERVAL_MS + 1);
      env.scheduler.flushDue(env.clock.now);
      await flushAsync();
      env.clock.tick(DEVICE_FLOW_POLL_TIMEOUT_MS + 1);
      env.scheduler.flushDue(env.clock.now);
      await flushAsync();
      // Cooperative abort path: provider resolves to error AFTER the
      // race timer fired.
      // 協調的な中断の経路: 競争用タイマーの発火「後」に、プロバイダーが error として解決する。
      resolveLate({
        kind: 'error',
        errorKind: 'upstream_error',
        hint: 'aborted by signal',
      });
      await flushAsync();
      const lateAudit = auditLines.find((line) =>
        (line['hint'] as string | undefined)?.includes(
          'lost_late_poll_after_timeout',
        ),
      );
      expect(lateAudit).toBeDefined();
      expect(lateAudit?.['hint']).toContain('kind=error');
      // The corrected hint MUST NOT claim the IdP is responsive.
      // 修正後のヒントは、IdP が応答していると主張してはならない。
      expect(lateAudit?.['hint']).not.toContain('IdP is responsive but slow');
      expect(lateAudit?.['hint']).toContain('abort-driven cooperation');
      expect(lateAudit?.['hint']).toContain('IdP responsiveness unknown');
      // dispose the entry to keep the test isolated.
      // テストを独立させるためにエントリーを破棄する。
      // 【補足】`void view;` は未使用変数の警告を避けるための式で、実際の破棄は finally の dispose() が行う。
      void view;
    } finally {
      registry.dispose();
    }
  });

  it('records lost_late_poll_after_timeout when provider.poll() REJECTS after the race timeout (qwen-latest review N2)', async () => {
    // PR #4291 follow-up review (qwen-latest, N2): the late observer
    // also has an `onRejected` branch covering three sub-paths that
    // were previously zero-tested:
    //   1. `if (lateErr instanceof DeviceFlowPollTimeoutError) return;`
    //      (don't double-audit our own race-timer rejection)
    //   2. The `detail.length > 256` truncation tail
    //   3. The audit record for the rejection itself
    // Late rejection is realistic: TCP RST or proxy 502 arriving 1s
    // past the 30s ceiling.
    //
    // 日本語
    // 遅延観測者には `onRejected`（拒否時）の分岐もあり、以前は一度もテストされていなかった 3 つの経路を含む:
    //   1. `if (lateErr instanceof DeviceFlowPollTimeoutError) return;`
    //      （自分の競争用タイマーによる拒否を二重に監査しない）
    //   2. `detail.length > 256` の場合の切り詰め部分
    //   3. 拒否そのものの監査記録
    // 遅延した拒否は現実に起こりうる: 30 秒の上限の 1 秒後に TCP RST やプロキシの 502 が届く場合など。
    // 【注意: 実装との差異】下のテスト本文のコメントによると、2 の「先頭 256 バイトへの切り詰め」は round-4 #7 で
    // 「エラー名 + メッセージ長のみ記録」方式に変わっており、1 の判定も round-6 で instanceof からブランド判定に変わっている。
    const provider = new FakeProvider();
    let rejectLate!: (e: Error) => void;
    const latePollPromise = new Promise<DeviceFlowPollResult>(
      (_resolve, reject) => {
        rejectLate = reject;
      },
    );
    provider.poll = async () => {
      provider.pollCount += 1;
      return latePollPromise;
    };
    const built = buildRegistry(provider);
    const { registry, env, auditLines } = built;
    try {
      await registry.start({ providerId: 'qwen-oauth' });
      env.clock.tick(DEVICE_FLOW_DEFAULT_INTERVAL_MS + 1);
      env.scheduler.flushDue(env.clock.now);
      await flushAsync();
      env.clock.tick(DEVICE_FLOW_POLL_TIMEOUT_MS + 1);
      env.scheduler.flushDue(env.clock.now);
      await flushAsync();
      // Late upstream failure (NOT our own DeviceFlowPollTimeoutError).
      // Use a long message that, in the pre-round-4 code, would have
      // been truncated to its first 256 bytes — and those 256 bytes
      // can carry a full RFC 8628 `device_code` (≤80 chars) verbatim
      // if the upstream wrapper templates it into the response. The
      // round-4 #7 fix switches to the same `name + length` pattern
      // the provider catch uses, so the raw detail never reaches
      // stderr / audit even when settled late.
      // 遅れて届いた上流の失敗（自分の DeviceFlowPollTimeoutError ではない）。round-4 以前のコードなら先頭 256 バイトに
      // 切り詰められていたであろう長いメッセージを使う — 上流のラッパーが device_code を応答に埋め込んでいれば、
      // その 256 バイトに RFC 8628 の `device_code`（80 文字以下）がそのまま丸ごと入りうる。round-4 #7 の修正で、
      // プロバイダーの catch と同じ「エラー名 + 長さ」方式に切り替えたので、遅れて確定した場合でも生の詳細は
      // 標準エラーや監査ログに決して届かない。
      const seededDeviceCode = 'device-code-secret-AAAA1111';
      const longDetail = `connection reset by peer ${seededDeviceCode} ${'x'.repeat(400)}`;
      rejectLate(new Error(longDetail));
      await flushAsync();
      const lateAudit = auditLines.find((line) =>
        (line['hint'] as string | undefined)?.includes(
          'lost_late_poll_after_timeout',
        ),
      );
      expect(lateAudit).toBeDefined();
      expect(lateAudit?.['errorKind']).toBe('upstream_error');
      const auditHint = lateAudit?.['hint'] as string;
      expect(auditHint).toContain('rejected after');
      expect(auditHint).toContain(`${DEVICE_FLOW_POLL_TIMEOUT_MS}ms ceiling`);
      // PR #4291 follow-up review (qwen-latest, round-4 #7): the
      // late-rejection observer must use the `name + length` pattern,
      // NOT the raw message slice. Hard-negate the seeded device_code
      // to pin the security regression — a future change that goes
      // back to slicing `lateErr.message` would fail CI immediately.
      // 遅延拒否の観測者は、生のメッセージの切り出しではなく「名前 + 長さ」方式を使わなければならない。
      // 仕込んだ device_code が含まれないことを明示的に否定して、セキュリティ上の退行を固定する —
      // 将来 `lateErr.message` の切り出しに戻す変更があれば、CI がすぐに失敗する。
      expect(auditHint).toContain('Error (message');
      expect(auditHint).toContain('bytes; raw suppressed)');
      expect(auditHint).not.toContain(seededDeviceCode);
      expect(auditHint).not.toContain('connection reset by peer');
    } finally {
      registry.dispose();
    }
  });

  it('audits a provider-thrown DeviceFlowPollTimeoutError as a real failure (round-6 #4: brand-aware self-filter)', async () => {
    // 【補足】日本語訳（下の英語コメント全体）:
    // 遅延拒否の観測者にある「自分自身の拒否を除外する」ガードは、素の `instanceof` ではなく実行時のブランド
    // （`_isRegistryTimeout === true`）を確認しなければならない。理由: `DeviceFlowPollTimeoutError` は
    // （テストでフィクスチャ用にコンストラクターが必要なため）`export class` されているので、規約に従わない
    // プロバイダーがそれを import して `new DeviceFlowPollTimeoutError(...)` を投げると、「自分がタイムアウトを
    // 起こした」と偽装でき、フィルターに黙って握りつぶされて監査されなくなってしまう。そこで逆のシナリオを固定する:
    // ブランドが false のプロバイダー由来の例外は `lost_late_poll_after_timeout` として監査される。
    // 注意: このテストの準備は、自然な遅延拒否の経路（レジストリの競争用タイマーが先に発火し、その後プロバイダーの
    // Promise が遅れて拒否で確定する）を再現している。遅延観測者のフィルターは、このテストと他のテストで 2 通りに検証される:
    //   - ここ: ブランド false → 遅延監査が「出る」
    //   - 他: ブランド true のレジストリ自身のタイムアウト → 遅延監査は出ない（前出の応答しないプロバイダーのテストが、
    //     自然な正常系をカバーしている。レジストリ本物のタイムアウトはブランド true で、Promise は遅れて確定しない）
    // （英語コメント中の `'\''` はシェルのエスケープが混入したもので、単なるアポストロフィ `'` のこと）
    // Round-6 review (qwen-latest, #4): the self-filter guard in the
    // late-rejection observer must check the runtime brand
    // (`_isRegistryTimeout === true`), NOT bare `instanceof`. Reason:
    // `DeviceFlowPollTimeoutError` is `export class` (the test file
    // needs the constructor for fixture purposes), so a non-conforming
    // provider that imported and threw `new DeviceFlowPollTimeoutError(...)`
    // would otherwise spoof "I caused the timeout" — silently swallowed
    // by the filter and never audited. Pin the inverted scenario:
    // brand-false provider throw IS audited as `lost_late_poll_after_timeout`.
    //
    // Note: this test'\''s setup mirrors the natural late-rejection path
    // (registry race timer fires first, then the provider'\''s promise
    // settles late with the rejection). The late-observer'\''s filter is
    // exercised in two ways across this and the next test:
    //   - here: brand-FALSE → late audit DOES appear (this test)
    //   - elsewhere: brand-TRUE registry timeout → no late audit (the
    //     hanging-provider test below covers the natural happy-path
    //     since the registry'\''s real timeout is brand-true and the
    //     promise never settles late)
    const provider = new FakeProvider();
    let rejectLate!: (e: Error) => void;
    const latePollPromise = new Promise<DeviceFlowPollResult>(
      (_resolve, reject) => {
        rejectLate = reject;
      },
    );
    provider.poll = async () => {
      provider.pollCount += 1;
      return latePollPromise;
    };
    const built = buildRegistry(provider);
    const { registry, env, auditLines } = built;
    try {
      await registry.start({ providerId: 'qwen-oauth' });
      env.clock.tick(DEVICE_FLOW_DEFAULT_INTERVAL_MS + 1);
      env.scheduler.flushDue(env.clock.now);
      await flushAsync();
      env.clock.tick(DEVICE_FLOW_POLL_TIMEOUT_MS + 1);
      env.scheduler.flushDue(env.clock.now);
      await flushAsync();
      // Provider throws the EXPORTED class directly (brand-false). The
      // round-5 shape would have silently filtered this; round-6 audits
      // it correctly as a real failure.
      // プロバイダーが export されたクラスを直接投げる（ブランド false）。round-5 の形ではこれを黙って除外していたが、
      // round-6 では本物の失敗として正しく監査する。
      const providerThrown = new DeviceFlowPollTimeoutError(
        DEVICE_FLOW_POLL_TIMEOUT_MS,
      );
      expect(providerThrown._isRegistryTimeout).toBe(false);
      rejectLate(providerThrown);
      await flushAsync();
      const lateAudits = auditLines.filter((line) =>
        (line['hint'] as string | undefined)?.includes(
          'lost_late_poll_after_timeout',
        ),
      );
      // Brand-false → NOT filtered, audited as a real late rejection.
      // ブランド false → 除外されず、本物の遅延拒否として監査される。
      expect(lateAudits.length).toBeGreaterThanOrEqual(1);
      expect(lateAudits[0]?.['errorKind']).toBe('upstream_error');
      expect(lateAudits[0]?.['hint']).toContain('rejected after');
    } finally {
      registry.dispose();
    }
  });

  // (Round-5 N2's "filter out registry's own timeout" guard is now
  //  brand-aware — see round-6 #4 above. The natural happy-path "no
  //  double-audit when the registry's own race timer settles the
  //  wrapper" is implicitly covered by the hanging-provider test
  //  earlier, which exercises a brand-true `makeRegistryPollTimeoutError`
  //  via the actual race-timer path; the provider's promise never
  //  settles late, so the late-observer's brand-true filter is the only
  //  thing keeping a phantom `lost_late_poll_after_timeout` from
  //  appearing alongside the wrapper-catch audit.)
  //
  // （round-5 N2 の「レジストリ自身のタイムアウトを除外する」ガードは、現在はブランドを意識した判定になっている —
  //  上の round-6 #4 を参照。「レジストリ自身の競争用タイマーがラッパーを確定させたとき二重監査しない」という自然な
  //  正常系は、前出の応答しないプロバイダーのテストで暗黙的にカバーされている。そのテストは実際のタイマー経路で
  //  ブランド true の `makeRegistryPollTimeoutError` を通り、プロバイダーの Promise は遅れて確定しないので、
  //  ラッパーの catch による監査と並んで幻の `lost_late_poll_after_timeout` が出るのを防いでいるのは、
  //  遅延観測者のブランド true フィルターだけである。）

  it('does NOT attach late-poll observer when the provider beats the timeout (round-5 #1: pollTimedOut race)', async () => {
    // PR #4291 follow-up review (deepseek-v4-pro, round-5 #1): the
    // `pollTimedOut = true` flag was previously set unconditionally
    // inside the timer callback. If the provider settled the wrapper
    // first (e.g., at 29.9s), the timer callback could still fire
    // afterwards in a tight race, mark the flag, and the late-observer
    // would attach to an already-settled promise — emitting a
    // spurious `lost_late_poll_after_timeout` for a flow that
    // completed within the ceiling. Fix: set the flag in the catch
    // block only when `err instanceof DeviceFlowPollTimeoutError`.
    // Pin: provider responds with `pending` BEFORE the race timer
    // fires; assert NO late audit.
    //
    // 日本語
    // 以前は `pollTimedOut = true` フラグをタイマーのコールバック内で無条件に立てていた。プロバイダーが先に
    // ラッパーを確定させた（例: 29.9 秒時点）場合でも、際どい競合でその後タイマーのコールバックが発火してフラグを立て、
    // 遅延観測者が既に確定済みの Promise に取り付けられてしまい — 上限内に完了したフローに対して誤った
    // `lost_late_poll_after_timeout` を出していた。修正: フラグは catch 節で `err instanceof DeviceFlowPollTimeoutError`
    // のときだけ立てる。固定する内容: 競争用タイマーの発火「前」にプロバイダーが `pending` で応答した場合、遅延監査は出ない。
    const provider = new FakeProvider();
    provider.pollScript = [{ kind: 'pending' }];
    const built = buildRegistry(provider);
    const { registry, env, auditLines } = built;
    try {
      await registry.start({ providerId: 'qwen-oauth' });
      // Drive the first poll. Provider returns synchronously; wrapper
      // resolves, finally clears the timer.
      // 最初のポーリングを実行する。プロバイダーは即座に返し、ラッパーが解決し、finally がタイマーを解除する。
      env.clock.tick(DEVICE_FLOW_DEFAULT_INTERVAL_MS + 1);
      env.scheduler.flushDue(env.clock.now);
      await flushAsync();
      expect(provider.pollCount).toBe(1);
      // Tick well past POLL_TIMEOUT_MS to confirm the timer was
      // properly cleared. If `pollTimedOut` had been set in the
      // callback, this would attach a late observer + audit line.
      // POLL_TIMEOUT_MS を十分に超えて時計を進め、タイマーが正しく解除されたことを確認する。もしコールバック内で
      // `pollTimedOut` が立てられていたら、ここで遅延観測者と監査行が付いてしまう。
      env.clock.tick(DEVICE_FLOW_POLL_TIMEOUT_MS * 2);
      env.scheduler.flushDue(env.clock.now);
      await flushAsync();
      const spuriousLate = auditLines.find((line) =>
        (line['hint'] as string | undefined)?.includes(
          'lost_late_poll_after_timeout',
        ),
      );
      expect(spuriousLate).toBeUndefined();
    } finally {
      registry.dispose();
    }
  });

  it('sanitizes hostile latePollResult.kind in late-observer audit (round-5 #3)', async () => {
    // PR #4291 follow-up review (deepseek-v4-pro, round-5 #3): a
    // non-conforming provider could return `{kind: '<hostile string
    // with newlines/controls>'}`. The audit hint interpolates `kind`
    // directly — without sanitization, that's a log-forging vector
    // even though the typed shape is `'pending' | 'slow_down' | ...`.
    // 規約に従わないプロバイダーは `{kind: '<改行や制御文字を含む悪意ある文字列>'}` を返しうる。監査のヒントは
    // `kind` を直接埋め込むので、型の上では `'pending' | 'slow_down' | ...` であっても、無害化しなければ
    // ログ偽装（log forging: 改行で偽のログ行を作る、ANSI エスケープで端末表示を乱す）の経路になる。
    // 【補足】TypeScript の型は実行時には存在しない（コンパイル時だけのチェック）ため、実行時の値は別途検証が必要。
    const provider = new FakeProvider();
    let resolveLate!: (r: DeviceFlowPollResult) => void;
    const latePollPromise = new Promise<DeviceFlowPollResult>((resolve) => {
      resolveLate = resolve;
    });
    provider.poll = async () => {
      provider.pollCount += 1;
      return latePollPromise;
    };
    const built = buildRegistry(provider);
    const { registry, env, auditLines } = built;
    try {
      await registry.start({ providerId: 'qwen-oauth' });
      env.clock.tick(DEVICE_FLOW_DEFAULT_INTERVAL_MS + 1);
      env.scheduler.flushDue(env.clock.now);
      await flushAsync();
      env.clock.tick(DEVICE_FLOW_POLL_TIMEOUT_MS + 1);
      env.scheduler.flushDue(env.clock.now);
      await flushAsync();
      // Non-conforming late resolve with hostile `kind`. (Casting
      // to `DeviceFlowPollResult` simulates a provider violating the
      // typed contract at runtime.)
      // 悪意ある `kind` による、規約違反の遅延解決。（`DeviceFlowPollResult` へのキャストは、実行時に型の契約を破る
      // プロバイダーを模している。）
      const hostile = 'pending\n[serve] FORGED LINE\x1b[31m';
      resolveLate({ kind: hostile } as unknown as DeviceFlowPollResult);
      await flushAsync();
      const lateAudit = auditLines.find((line) =>
        (line['hint'] as string | undefined)?.includes(
          'lost_late_poll_after_timeout',
        ),
      );
      expect(lateAudit).toBeDefined();
      const hint = lateAudit?.['hint'] as string;
      // The forged log line text MUST NOT lead a real newline.
      // 偽装されたログ行のテキストの前に、本物の改行があってはならない。
      expect(hint.split('\n').length).toBe(1);
      expect(hint).not.toContain('\x1b[31m');
      // Substantive parts preserved (`?`-replaced).
      // 中身の部分は保持される（制御文字は `?` に置換）。
      expect(hint).toContain('FORGED LINE');
    } finally {
      registry.dispose();
    }
  });

  it('sanitizes hostile lateErr.name in late-rejection observer audit (round-5 #2)', async () => {
    // PR #4291 follow-up review (deepseek-v4-pro, round-5 #2): same
    // log-injection vector via `Error.name` (freely assignable). The
    // round-4 fix used name+length but didn't sanitize `name` itself.
    // `Error.name`（自由に代入できる）経由でも同じログ注入の経路がある。round-4 の修正は「名前 + 長さ」を使ったが、
    // `name` 自体は無害化していなかった。
    const provider = new FakeProvider();
    let rejectLate!: (e: Error) => void;
    const latePollPromise = new Promise<DeviceFlowPollResult>(
      (_resolve, reject) => {
        rejectLate = reject;
      },
    );
    provider.poll = async () => {
      provider.pollCount += 1;
      return latePollPromise;
    };
    const built = buildRegistry(provider);
    const { registry, env, auditLines } = built;
    try {
      await registry.start({ providerId: 'qwen-oauth' });
      env.clock.tick(DEVICE_FLOW_DEFAULT_INTERVAL_MS + 1);
      env.scheduler.flushDue(env.clock.now);
      await flushAsync();
      env.clock.tick(DEVICE_FLOW_POLL_TIMEOUT_MS + 1);
      env.scheduler.flushDue(env.clock.now);
      await flushAsync();
      const hostileErr = new Error('upstream HTTP 502');
      hostileErr.name = 'Hostile\n[serve] FORGED ERR LINE\x1b[31m';
      rejectLate(hostileErr);
      await flushAsync();
      const lateAudit = auditLines.find((line) =>
        (line['hint'] as string | undefined)?.includes(
          'lost_late_poll_after_timeout',
        ),
      );
      expect(lateAudit).toBeDefined();
      const hint = lateAudit?.['hint'] as string;
      expect(hint.split('\n').length).toBe(1);
      expect(hint).not.toContain('\x1b[31m');
      expect(hint).toContain('FORGED ERR LINE');
    } finally {
      registry.dispose();
    }
  });

  it('survives a throwing audit sink in the late-poll observer (round-6 #2: terminal .catch())', async () => {
    // PR #4291 follow-up review (qwen-latest, round-6 #2): the late-poll
    // `void tracked.then(...)` was missing a terminal `.catch(() => {})`.
    // If `audit.record` throws synchronously inside either handler (a
    // misbehaving sink: throwing on backpressure, on a malformed
    // payload, on out-of-disk for a file sink), the resulting promise
    // rejects unhandled. Node 22's default
    // `--unhandled-rejections=throw` would crash the daemon. Pin the
    // resilience: a poison audit sink in the late-resolve path must
    // NOT throw out of `flushAsync()`.
    //
    // 日本語
    // 遅延ポーリング観測の `void tracked.then(...)` には、末尾の `.catch(() => {})` が抜けていた。
    // どちらかのハンドラー内で `audit.record` が同期的に例外を投げると（バックプレッシャー、不正なペイロード、
    // ファイル出力先のディスク不足などで例外を投げる行儀の悪い記録先）、その Promise は誰にも処理されない拒否
    // （unhandled rejection）になる。Node 22 の既定 `--unhandled-rejections=throw` ではデーモンがクラッシュする。
    // 耐性を固定する: 遅延解決の経路で例外を投げる監査記録先があっても、`flushAsync()` から例外が漏れてはならない。
    const provider = new FakeProvider();
    let resolveLate!: (r: DeviceFlowPollResult) => void;
    const latePollPromise = new Promise<DeviceFlowPollResult>((resolve) => {
      resolveLate = resolve;
    });
    provider.poll = async () => {
      provider.pollCount += 1;
      return latePollPromise;
    };
    const env = makeClockAndScheduler();
    const events = makeEventSink();
    const allRecords: Array<Record<string, unknown>> = [];
    const registry = new DeviceFlowRegistry({
      events: events.sink,
      audit: {
        // Throw ONLY for the late-observer's audit call (identified by
        // its `lost_late_poll_after_timeout` hint). Earlier audit calls
        // (start, in-flight poll-timeout failure) record normally so
        // we exercise the specific code path the round-6 #2 fix targets.
        // 遅延観測者の監査呼び出し（`lost_late_poll_after_timeout` のヒントで識別）のときだけ例外を投げる。
        // それより前の監査呼び出し（開始、実行中のポーリングのタイムアウト失敗）は通常どおり記録させ、
        // round-6 #2 の修正が対象とする特定のコード経路だけを検証する。
        record: (line) => {
          allRecords.push({ ...line });
          if (
            typeof line.hint === 'string' &&
            line.hint.includes('lost_late_poll_after_timeout')
          ) {
            throw new Error('audit sink crashed during late-observer call');
          }
        },
      },
      resolveProvider: (id) => (id === 'qwen-oauth' ? provider : undefined),
      now: env.now,
      schedule: env.schedule as never,
      scheduleInterval: env.scheduleInterval as never,
      clearScheduled: env.clearScheduled as never,
      clearScheduledInterval: env.clearScheduledInterval as never,
    });
    try {
      await registry.start({ providerId: 'qwen-oauth' });
      env.clock.tick(DEVICE_FLOW_DEFAULT_INTERVAL_MS + 1);
      env.scheduler.flushDue(env.clock.now);
      await flushAsync();
      env.clock.tick(DEVICE_FLOW_POLL_TIMEOUT_MS + 1);
      env.scheduler.flushDue(env.clock.now);
      await flushAsync();
      // Resolve late — the late-resolve handler will call audit.record
      // which throws. The terminal `.catch(() => {})` swallows it.
      // 遅れて解決させる — 遅延解決ハンドラーが audit.record を呼び、それが例外を投げる。
      // 末尾の `.catch(() => {})` がそれを握りつぶす。
      resolveLate({ kind: 'pending' });
      // If the chain were unhandled, this `flushAsync()` would surface
      // an unhandled-rejection warning on Node 22. With `.catch()`
      // attached, it completes cleanly.
      // チェーンが未処理なら、この `flushAsync()` で Node 22 の unhandled-rejection 警告が表面化する。
      // `.catch()` が付いていれば、きれいに完了する。
      await expect(flushAsync()).resolves.toBeUndefined();
    } finally {
      registry.dispose();
    }
  });

  it('sanitizes rawProviderError before interpolating into the audit hint (round-6 #3)', async () => {
    // PR #4291 follow-up review (qwen-latest, round-6 #3): the
    // `case 'error'` audit branch interpolates the captured
    // `rawProviderError` (raw `err.message`) into the hint. Per ES2019+
    // `JSON.stringify` no longer escapes U+2028 / U+2029 (they're
    // valid JSON), so a hostile provider throw with those characters
    // in `err.message` would otherwise forge log lines downstream.
    // Apply `sanitizeForStderr` before interpolation; pin via a
    // hostile message containing U+2028 + ANSI escape.
    //
    // 日本語
    // `case 'error'` の監査分岐は、捕捉した `rawProviderError`（生の `err.message`）をヒントに埋め込む。
    // ES2019 以降の `JSON.stringify` は U+2028 / U+2029（行区切り・段落区切り文字）をエスケープしなくなった
    // （JSON として正当なため）ので、`err.message` にそれらを含む例外を悪意あるプロバイダーが投げると、
    // 下流でログ行を偽装できてしまう。埋め込む前に `sanitizeForStderr` を適用する。U+2028 と ANSI エスケープを
    // 含む悪意あるメッセージでこれを固定する。
    const U_2028 = '\u2028';
    const provider = new FakeProvider();
    provider.poll = async () => {
      provider.pollCount += 1;
      throw new Error(
        `upstream${U_2028}[serve] FORGED PROVIDER LINE\x1b[31mRED`,
      );
    };
    const built = buildRegistry(provider);
    const { registry, env, auditLines } = built;
    try {
      await registry.start({ providerId: 'qwen-oauth' });
      env.clock.tick(DEVICE_FLOW_DEFAULT_INTERVAL_MS + 1);
      env.scheduler.flushDue(env.clock.now);
      await flushAsync();
      const auditLine = auditLines.find((line) =>
        (line['hint'] as string | undefined)?.includes(
          'provider.poll() threw (raw)',
        ),
      );
      expect(auditLine).toBeDefined();
      const hint = auditLine?.['hint'] as string;
      // U+2028 is replaced with `?`. ANSI escape replaced too.
      // U+2028 は `?` に置換される。ANSI エスケープも置換される。
      expect(hint).not.toContain(U_2028);
      expect(hint).not.toContain('\x1b[31m');
      // Substantive parts preserved.
      // 中身の部分は保持される。
      expect(hint).toContain('FORGED PROVIDER LINE');
      expect(hint).toContain('RED');
    } finally {
      registry.dispose();
    }
  });

  // 【補足】ポーリングは成功したが、トークンのディスク保存（persist）が永遠に終わらない場合、PERSIST_TIMEOUT_MS（30 秒）で
  // 打ち切って error / persist_failed に遷移し、'failed' イベントを出すことを確認する。
  it('persist() that hangs past PERSIST_TIMEOUT_MS maps to persist_failed (#2)', async () => {
    const provider = new FakeProvider();
    // Single poll tick returns success whose persist() never resolves.
    // 1 回のポーリングで success を返すが、その persist() は決して解決しない。
    provider.pollScript = [
      {
        kind: 'success',
        persist: () =>
          new Promise<{ expiresAt?: number; accountAlias?: string }>(
            () => undefined,
          ),
      },
    ];
    const built = buildRegistry(provider);
    const { registry, env, events } = built;
    try {
      const { view } = await registry.start({ providerId: 'qwen-oauth' });
      // Drive the first poll → success → enters persist race.
      // 最初のポーリングを実行 → success → persist の競争（race）に入る。
      env.clock.tick(DEVICE_FLOW_DEFAULT_INTERVAL_MS + 1);
      env.scheduler.flushDue(env.clock.now);
      await flushAsync();
      // Now advance past the persist timeout.
      // ここで persist のタイムアウトを超えて進める。
      env.clock.tick(DEVICE_FLOW_PERSIST_TIMEOUT_MS + 1);
      env.scheduler.flushDue(env.clock.now);
      await flushAsync();
      const snapshot = registry.get(view.deviceFlowId);
      expect(snapshot?.status).toBe('error');
      expect(snapshot?.errorKind).toBe('persist_failed');
      const failed = events.find(
        (e) =>
          e.emission.type === 'failed' &&
          e.emission.data.errorKind === 'persist_failed',
      );
      expect(failed).toBeDefined();
    } finally {
      registry.dispose();
    }
  });

  // 【補足】IdP（または不正なプロバイダー）が返す有効期限・ポーリング間隔が極端な値でも、上限（1 時間 / 60 秒）に
  // 切り詰めること。そうしないと、プロバイダー単位のシングルトンが何年も占有されたり、setTimeout が巨大な値を
  // 扱えずに即座に発火したりする（Node の setTimeout は約 24.8 日を超える値を 1ms 扱いにする）。
  it('clamps an extreme expiresIn to DEVICE_FLOW_MAX_EXPIRES_IN_SEC (#3)', async () => {
    const provider = new FakeProvider();
    provider.expiresIn = 1e12; // years; would pin singleton without clamp （何年分にもなる。切り詰めなければシングルトンを占有し続ける）
    const built = buildRegistry(provider);
    const { registry, env } = built;
    try {
      const { view } = await registry.start({ providerId: 'qwen-oauth' });
      const ttlMs = (view.expiresAt ?? 0) - env.clock.now;
      expect(ttlMs).toBeLessThanOrEqual(DEVICE_FLOW_MAX_EXPIRES_IN_SEC * 1000);
      expect(ttlMs).toBeGreaterThan(0);
    } finally {
      registry.dispose();
    }
  });

  it('clamps an extreme interval to DEVICE_FLOW_MAX_INTERVAL_MS (#3)', async () => {
    const provider = new FakeProvider();
    provider.interval = 1e9; // billions of seconds; setTimeout(huge) is dropped （数十億秒。巨大な値の setTimeout は正しく扱われない）
    const built = buildRegistry(provider);
    const { registry } = built;
    try {
      const { view } = await registry.start({ providerId: 'qwen-oauth' });
      expect(view.intervalMs).toBeLessThanOrEqual(DEVICE_FLOW_MAX_INTERVAL_MS);
    } finally {
      registry.dispose();
    }
  });

  // 【補足】poll() が秘密を含みうる生の長大な例外を投げた場合、SSE（全購読者に配信される）には固定文言のヒントだけを流し、
  // 生の詳細（秘密の目印を含む）は運用者の障害対応用に監査ログにだけ残すことを確認する。情報の出し分けの検証。
  it('runPollTick catch uses a static SSE hint and preserves raw on the audit (fold-in 9 #1)', async () => {
    // Models a non-conforming provider that violates the @remarks
    // sanitization contract by throwing a multi-KB raw payload that
    // could include secret material (here, an HTML-error-page-shaped
    // string with a fake-secret marker).
    // @remarks の無害化の契約に違反し、秘密情報を含みうる数 KB の生のペイロードを投げる、規約不適合なプロバイダーを
    // 模している（ここでは偽の秘密の目印を含む、HTML のエラーページのような文字列）。
    const provider = new FakeProvider();
    const secretMarker = 'CONFIDENTIAL-DEVICE-CODE-DO-NOT-LEAK';
    const longRaw = `${secretMarker} ${'X'.repeat(4_000)}`;
    provider.pollThrowsWith = new Error(longRaw);
    const built = buildRegistry(provider);
    const { registry, env, events, auditLines } = built;
    try {
      const { view } = await registry.start({ providerId: 'qwen-oauth' });
      env.clock.tick(DEVICE_FLOW_DEFAULT_INTERVAL_MS + 1);
      env.scheduler.flushDue(env.clock.now);
      await flushAsync();
      const failedEvent = events.find(
        (e) =>
          e.emission.type === 'failed' &&
          e.emission.data.deviceFlowId === view.deviceFlowId,
      );
      expect(failedEvent).toBeDefined();
      const sseHint =
        failedEvent && failedEvent.emission.type === 'failed'
          ? failedEvent.emission.data.hint
          : undefined;
      // fold-in 9 strengthens fold-in 8: SSE hint is now a STATIC
      // bounded message — even the truncated prefix could carry
      // secret material if the provider templated it into
      // err.message. Static keeps SSE broadcasters fully isolated
      // from raw provider text.
      // fold-in 9 は fold-in 8 を強化した: SSE のヒントは固定の短いメッセージになった — プロバイダーが err.message に
      // 秘密を埋め込んでいれば、切り詰めた先頭部分にすら秘密が含まれうるため。固定文言にすれば、SSE の配信先は
      // プロバイダーの生のテキストから完全に隔離される。
      expect(sseHint).toBeDefined();
      expect(sseHint).not.toContain(secretMarker);
      expect(sseHint).toBe(
        'provider.poll() failed; see daemon audit log for details',
      );
      // Audit line still retains the FULL raw detail (including the
      // secret marker) for operator incident response.
      // 監査行には、運用者の障害対応のために生の詳細の「全体」（秘密の目印を含む）が引き続き残る。
      const failedAudit = auditLines.find(
        (line) =>
          line['status'] === 'failed' &&
          line['errorKind'] === 'upstream_error' &&
          typeof line['hint'] === 'string',
      );
      expect(failedAudit).toBeDefined();
      expect(failedAudit?.['hint']).toContain(secretMarker);
    } finally {
      registry.dispose();
    }
  });
});

// 【補足】cancel() / dispose() が、実行中の provider.poll に渡した AbortSignal を確実に中断することを検証するグループ。
// 本物のプロバイダーはこのシグナルを fetch に渡すので、中断すれば IdP への HTTP 接続が即座に閉じられる。
describe('DeviceFlowRegistry — abort propagation to provider.poll', () => {
  it('cancel() aborts the signal observed by the in-flight provider.poll', async () => {
    const provider = new FakeProvider();
    const built = buildRegistry(provider);
    const { registry, env } = built;
    try {
      const { view: started } = await registry.start({
        providerId: 'qwen-oauth',
      });
      // Drive one polling tick so the provider records its signal.
      // ポーリングを 1 回実行し、プロバイダーにシグナルを記録させる。
      env.clock.tick(DEVICE_FLOW_DEFAULT_INTERVAL_MS + 1);
      env.scheduler.flushDue(env.clock.now);
      // Two microtask flushes so the poll handler resolves and
      // `lastPollSignal` is populated.
      // マイクロタスクを 2 回消化し、ポーリングハンドラーを解決させて `lastPollSignal` を埋める。
      await Promise.resolve();
      await Promise.resolve();
      expect(provider.lastPollSignal).toBeDefined();
      expect(provider.lastPollSignal!.aborted).toBe(false);

      // Cancel the flow — registry should abort the entry's
      // cancelController, which is the SAME signal the provider's
      // `poll` saw. A real Qwen provider passes this to `fetch`, so
      // an in-flight HTTP socket gets torn down immediately.
      // フローを取り消す — レジストリはエントリーの cancelController を中断するはずで、それはプロバイダーの `poll` が
      // 受け取ったのと「同じ」シグナル。本物の Qwen プロバイダーはこれを `fetch` に渡すので、実行中の HTTP ソケットは
      // 即座に閉じられる。
      registry.cancel(started.deviceFlowId);
      expect(provider.lastPollSignal!.aborted).toBe(true);
    } finally {
      registry.dispose();
    }
  });

  // 【補足】デーモン終了時の dispose() でも、有効なすべてのフローのシグナルが中断されること。
  it('dispose() also aborts the signal observed by every active flow', async () => {
    const provider = new FakeProvider();
    const built = buildRegistry(provider);
    const { registry, env } = built;
    await registry.start({ providerId: 'qwen-oauth' });
    env.clock.tick(DEVICE_FLOW_DEFAULT_INTERVAL_MS + 1);
    env.scheduler.flushDue(env.clock.now);
    await Promise.resolve();
    await Promise.resolve();
    expect(provider.lastPollSignal!.aborted).toBe(false);
    registry.dispose();
    expect(provider.lastPollSignal!.aborted).toBe(true);
  });
});

describe('DeviceFlowRegistry — persist failure paths (fold-in 10 #1)', () => {
  // Round-8 thread Cvho9 (Critical): persist failure branches are the
  // most consequential code paths in the success arm — `persist_failed`
  // was specifically introduced for disk-write failures (EACCES,
  // EROFS, ENOSPC) and the cancel-during-persist + past-expiresAt
  // branches were added by fold-in 5/9 to handle race conditions.
  // Every prior test used a persist that always succeeded; this
  // block exercises the three terminal mappings.
  //
  // 日本語
  // persist（トークン保存）の失敗分岐は、成功側の処理の中で最も影響の大きいコード経路 — `persist_failed` は
  // ディスク書き込みの失敗（EACCES、EROFS、ENOSPC）のために導入されたもので、「persist 中の取り消し」と
  // 「expiresAt 経過後」の分岐は競合状態に対処するために fold-in 5/9 で追加された。これより前のテストはすべて
  // 常に成功する persist を使っていたので、このブロックで 3 つの終了状態への対応付けを検証する。

  // 【補足】persist が EACCES（権限なし）で失敗 → error / persist_failed に遷移し、SSE には生の EACCES 文言を含まない
  // 固定のヒントを出し、監査ログにも persist_failed を記録することを確認する。
  it('persist throws → entry transitions to error/persist_failed + failed event emitted', async () => {
    const provider = new FakeProvider();
    const persistError = new Error('EACCES: permission denied');
    provider.pollScript = [
      {
        kind: 'success',
        persist: async () => {
          throw persistError;
        },
      },
    ];
    const built = buildRegistry(provider);
    const { registry, env, events, auditLines } = built;
    try {
      const { view } = await registry.start({ providerId: 'qwen-oauth' });
      env.clock.tick(DEVICE_FLOW_DEFAULT_INTERVAL_MS + 1);
      env.scheduler.flushDue(env.clock.now);
      await flushAsync();
      const snapshot = registry.get(view.deviceFlowId);
      expect(snapshot?.status).toBe('error');
      expect(snapshot?.errorKind).toBe('persist_failed');
      const failedEvent = events.find(
        (e) =>
          e.emission.type === 'failed' &&
          e.emission.data.deviceFlowId === view.deviceFlowId,
      );
      expect(failedEvent).toBeDefined();
      if (failedEvent && failedEvent.emission.type === 'failed') {
        expect(failedEvent.emission.data.errorKind).toBe('persist_failed');
        // SSE hint is the static bounded string; no raw EACCES text.
        // SSE のヒントは固定の短い文字列で、生の EACCES のテキストは含まない。
        expect(failedEvent.emission.data.hint).toContain(
          'credentials could not be written',
        );
      }
      const failedAudit = auditLines.find(
        (line) =>
          line['status'] === 'failed' && line['errorKind'] === 'persist_failed',
      );
      expect(failedAudit).toBeDefined();
    } finally {
      registry.dispose();
    }
  });

  // 【補足】persist の実行中に cancel() され、その後 persist が（中断により）失敗した場合は、persist_failed ではなく
  // 'cancelled' として扱い、cancelled イベントは取り消しを要求したクライアント（sdk-canceller）に帰属させること。
  // ユーザーが自分で取り消したのに「保存失敗」と表示されるのを防ぐため。
  it('persist throws after cancel() → entry transitions to cancelled (not authorized; not persist_failed)', async () => {
    const provider = new FakeProvider();
    // Persist takes a controllable promise so the test can fire cancel
    // mid-await and then resolve persist (with rejection) afterward.
    // persist は外から制御できる Promise を返すので、テストは await の途中で cancel を発火し、その後で
    // persist を（拒否で）確定させられる。
    let rejectPersist!: (err: Error) => void;
    const persistPromise = new Promise<{ expiresAt?: number }>(
      (_resolve, reject) => {
        rejectPersist = reject;
      },
    );
    provider.pollScript = [
      {
        kind: 'success',
        persist: () => persistPromise,
      },
    ];
    const built = buildRegistry(provider);
    const { registry, env, events } = built;
    try {
      const { view } = await registry.start({ providerId: 'qwen-oauth' });
      // First poll tick: enters success → persist starts.
      // 最初のポーリング: success に入る → persist が始まる。
      env.clock.tick(DEVICE_FLOW_DEFAULT_INTERVAL_MS + 1);
      env.scheduler.flushDue(env.clock.now);
      await flushAsync();
      // While persist is in flight, request cancel via the route
      // surface (cancellerClientId differs from the initiator).
      // persist の実行中に、ルート経由で取り消しを要求する（cancellerClientId は開始者とは異なる）。
      const cancelResult = registry.cancel(view.deviceFlowId, 'sdk-canceller');
      expect(cancelResult).toEqual({ alreadyTerminal: false });
      // Persist now fails (signal-aborted by cancel). Resolve with
      // an abort-shaped error. The registry's persistError branch
      // routes through `cancelDuringPersist` → `cancelled`.
      // ここで persist が失敗する（cancel によりシグナルが中断された）。中断らしいエラーで確定させる。
      // レジストリの persistError 分岐は `cancelDuringPersist` を経由して `cancelled` に進む。
      rejectPersist(new Error('aborted: cancel during persist'));
      await flushAsync();
      const snapshot = registry.get(view.deviceFlowId);
      expect(snapshot?.status).toBe('cancelled');
      expect(snapshot?.errorKind).toBeUndefined();
      // Event emission is on the canceller's id (fold-in 9 #5).
      // イベントは取り消した側の ID で発行される（fold-in 9 #5）。
      const cancelledEvent = events.find(
        (e) =>
          e.emission.type === 'cancelled' &&
          e.emission.data.deviceFlowId === view.deviceFlowId,
      );
      expect(cancelledEvent).toBeDefined();
      expect(cancelledEvent?.clientId).toBe('sdk-canceller');
      // No `failed`/`persist_failed` event leaked through.
      // `failed` / `persist_failed` のイベントは漏れ出ていない。
      expect(
        events.some(
          (e) =>
            e.emission.type === 'failed' &&
            e.emission.data.errorKind === 'persist_failed',
        ),
      ).toBe(false);
    } finally {
      registry.dispose();
    }
  });

  it('cancellerClientId is first-writer-wins across concurrent cancel() calls during persist', async () => {
    // PR #4255 follow-up review thread (deepseek-v4-pro): two SDK
    // clients racing `cancel()` on the same persist-in-flight entry
    // must NOT silently overwrite attribution. The first cancel that
    // observes `persistInFlight` is the one that drove the transition;
    // the persist-resolution event should be attributed to it. The
    // second cancel is functionally a no-op on the entry (it's already
    // marked `cancelRequestedDuringPersist`); its caller still appears
    // in the audit trail through the `audit.record(...)` path but
    // does not overwrite the SSE event's `originatorClientId`.
    //
    // 日本語
    // persist 実行中の同じエントリーに対して 2 つの SDK クライアントが競うように `cancel()` しても、帰属（誰の操作か）を
    // 黙って上書きしてはならない。`persistInFlight` を最初に観測した cancel が遷移を引き起こしたものであり、
    // persist 確定時のイベントはそちらに帰属させるべき。2 つ目の cancel はエントリーに対しては実質的に何もしない
    // （既に `cancelRequestedDuringPersist` が付いている）。その呼び出し元は `audit.record(...)` 経由で監査記録には
    // 現れるが、SSE イベントの `originatorClientId` は上書きしない。
    const provider = new FakeProvider();
    let rejectPersist!: (err: Error) => void;
    const persistPromise = new Promise<{ expiresAt?: number }>(
      (_resolve, reject) => {
        rejectPersist = reject;
      },
    );
    provider.pollScript = [
      {
        kind: 'success',
        persist: () => persistPromise,
      },
    ];
    const built = buildRegistry(provider);
    const { registry, env, events } = built;
    try {
      const { view } = await registry.start({ providerId: 'qwen-oauth' });
      env.clock.tick(DEVICE_FLOW_DEFAULT_INTERVAL_MS + 1);
      env.scheduler.flushDue(env.clock.now);
      await flushAsync();
      // First canceller wins.
      // 最初に取り消した側が勝つ。
      const first = registry.cancel(view.deviceFlowId, 'sdk-A');
      expect(first).toEqual({ alreadyTerminal: false });
      // Second canceller observes `persistInFlight` already set; the
      // entry is still marked `cancelRequestedDuringPersist`. Its id
      // MUST NOT overwrite the first-writer's attribution.
      // 2 番目に取り消した側は、既に設定済みの `persistInFlight` を観測する。エントリーには引き続き
      // `cancelRequestedDuringPersist` が付いている。その ID で最初の書き込み者の帰属を上書きしてはならない。
      const second = registry.cancel(view.deviceFlowId, 'sdk-B');
      expect(second).toEqual({ alreadyTerminal: false });
      // Persist now fails — the registry emits `cancelled` with
      // `originatorClientId = entry.cancellerClientId` (sdk-A).
      // ここで persist が失敗する — レジストリは `originatorClientId = entry.cancellerClientId`（sdk-A）で
      // `cancelled` を発行する。
      rejectPersist(new Error('aborted: cancel during persist'));
      await flushAsync();
      const snapshot = registry.get(view.deviceFlowId);
      expect(snapshot?.status).toBe('cancelled');
      const cancelledEvent = events.find(
        (e) =>
          e.emission.type === 'cancelled' &&
          e.emission.data.deviceFlowId === view.deviceFlowId,
      );
      expect(cancelledEvent).toBeDefined();
      // First-writer-wins: sdk-A drove the transition.
      // 最初の書き込み者が勝つ: 遷移を引き起こしたのは sdk-A。
      expect(cancelledEvent?.clientId).toBe('sdk-A');
    } finally {
      registry.dispose();
    }
  });

  it('cancellerClientId is first-writer-wins even when the first canceller is anonymous (no clientId)', async () => {
    // PR #4291 follow-up review (Copilot): the first version of the
    // first-writer-wins guard used `entry.cancellerClientId === undefined`
    // as the gate, which silently broke when the first canceller was
    // anonymous: `cancel(id, undefined)` left the field undefined, and
    // a later `cancel(id, 'sdk-B')` saw the gate as still open and
    // overwrote attribution. The fix decouples the "have we recorded a
    // canceller" question (`cancellerRecorded` flag) from the "do we
    // have a clientId" question. An anonymous first canceller still
    // flips the flag, blocking any later writer.
    //
    // 日本語
    // 「最初の書き込み者が勝つ」ガードの最初の版は `entry.cancellerClientId === undefined` を判定条件にしていたため、
    // 最初の取り消し者が匿名だと黙って壊れていた: `cancel(id, undefined)` ではフィールドが undefined のまま残り、
    // 後の `cancel(id, 'sdk-B')` は判定条件がまだ開いていると見て帰属を上書きしていた。修正では、「取り消し者を
    // 記録したか」（`cancellerRecorded` フラグ）と「clientId があるか」の 2 つの問いを分離した。匿名の最初の取り消し者も
    // フラグを立てるので、後の書き込み者はすべて阻止される。
    // 【補足】undefined を「未設定」の目印に使うと「値として undefined を設定した」と区別できない、という
    // TypeScript/JavaScript でよくある落とし穴の例。
    const provider = new FakeProvider();
    let rejectPersist!: (err: Error) => void;
    const persistPromise = new Promise<{ expiresAt?: number }>(
      (_resolve, reject) => {
        rejectPersist = reject;
      },
    );
    provider.pollScript = [
      {
        kind: 'success',
        persist: () => persistPromise,
      },
    ];
    const built = buildRegistry(provider);
    const { registry, env, events } = built;
    try {
      const { view } = await registry.start({ providerId: 'qwen-oauth' });
      env.clock.tick(DEVICE_FLOW_DEFAULT_INTERVAL_MS + 1);
      env.scheduler.flushDue(env.clock.now);
      await flushAsync();
      // First (anonymous) canceller wins. cancellerClientId stays
      // undefined; cancellerRecorded is now true.
      // 最初の（匿名の）取り消し者が勝つ。cancellerClientId は undefined のまま、cancellerRecorded は true になる。
      const first = registry.cancel(view.deviceFlowId);
      expect(first).toEqual({ alreadyTerminal: false });
      // Second canceller IS identified — but the first-writer-wins
      // gate must reject the overwrite.
      // 2 番目の取り消し者は ID を持っている — しかし「最初の書き込み者が勝つ」ガードは上書きを拒否しなければならない。
      const second = registry.cancel(view.deviceFlowId, 'sdk-B');
      expect(second).toEqual({ alreadyTerminal: false });
      rejectPersist(new Error('aborted: cancel during persist'));
      await flushAsync();
      const snapshot = registry.get(view.deviceFlowId);
      expect(snapshot?.status).toBe('cancelled');
      const cancelledEvent = events.find(
        (e) =>
          e.emission.type === 'cancelled' &&
          e.emission.data.deviceFlowId === view.deviceFlowId,
      );
      expect(cancelledEvent).toBeDefined();
      // The deferred SSE event must NOT carry sdk-B as originator —
      // the anonymous first writer wins, so `entry.cancellerClientId`
      // stays undefined, and the runPollTick deferred-cancel branch
      // falls back to `entry.initiatorClientId` (which is also
      // undefined here because `start()` itself was anonymous). The
      // critical assertion: sdk-B did NOT silently take credit.
      // 遅延して発行される SSE イベントの発信元を sdk-B にしてはならない — 匿名の最初の書き込み者が勝つので
      // `entry.cancellerClientId` は undefined のままで、runPollTick の遅延取り消し分岐は `entry.initiatorClientId` に
      // フォールバックする（ここでは `start()` 自体が匿名だったのでそれも undefined）。重要なアサーション:
      // sdk-B が黙って手柄を横取りしていないこと。
      expect(cancelledEvent?.clientId).not.toBe('sdk-B');
    } finally {
      registry.dispose();
    }
  });

  it('records lost_success_after_timeout when persist resolves AFTER the registry timeout (round-12 #8)', async () => {
    // PR #4255 round-12 #8 (Cy_ZH): pins the split-brain detector
    // for non-conforming providers. fold-in 9 #7 added an
    // independent tracker on the original `result.persist(...)`
    // promise: if the race timed out (`persistTimedOut === true`)
    // AND the underlying persist later resolved successfully,
    // emit a `lost_success_after_timeout` audit breadcrumb.
    // Reachable scenario: provider's persist runs non-abortable
    // I/O (mkdir/chmod/mv outside the `fs.writeFile` signal
    // path) and the disk write succeeds 100ms after the 30s
    // timeout fires.
    //
    // 日本語
    // 規約不適合なプロバイダーに対する「分裂状態（split-brain）」検出器を固定する。fold-in 9 #7 で、元の
    // `result.persist(...)` の Promise に独立した追跡処理を追加した: 競争がタイムアウトし（`persistTimedOut === true`）、
    // かつ下層の persist が後で成功した場合、`lost_success_after_timeout` という監査の手がかりを残す。
    // 実際に起こりうるシナリオ: プロバイダーの persist が中断できない I/O（`fs.writeFile` のシグナル経路の外にある
    // mkdir / chmod / mv）を実行し、30 秒のタイムアウト発火の 100ms 後にディスク書き込みが成功する。
    // 【補足】このとき利用者には persist_failed と通知されるが、実際にはトークンがディスクにある、という食い違いが起きる。
    const provider = new FakeProvider();
    let resolveLate!: (m: { expiresAt?: number }) => void;
    const latePersist = new Promise<{ expiresAt?: number }>((resolve) => {
      resolveLate = resolve;
    });
    provider.pollScript = [
      {
        kind: 'success',
        // Persist intentionally ignores signal — models a
        // non-conforming provider. Resolves only when the test
        // fires it.
        // persist は意図的にシグナルを無視する — 規約不適合なプロバイダーを模している。
        // テストが発火させたときだけ解決する。
        persist: () => latePersist,
      },
    ];
    const built = buildRegistry(provider);
    const { registry, env, auditLines } = built;
    try {
      await registry.start({ providerId: 'qwen-oauth' });
      // Drive first poll → success → enter persist race.
      // 最初のポーリングを実行 → success → persist の競争に入る。
      env.clock.tick(DEVICE_FLOW_DEFAULT_INTERVAL_MS + 1);
      env.scheduler.flushDue(env.clock.now);
      await flushAsync();
      // Advance past PERSIST_TIMEOUT_MS so the race fires its timer.
      // PERSIST_TIMEOUT_MS を超えて進め、競争のタイマーを発火させる。
      env.clock.tick(DEVICE_FLOW_PERSIST_TIMEOUT_MS + 1);
      env.scheduler.flushDue(env.clock.now);
      await flushAsync();
      // Registry already published persist_failed and transitioned.
      // Now the non-cooperative provider "silently" commits anyway.
      // レジストリは既に persist_failed を発行し、状態を遷移させた。ここで、協調しないプロバイダーが
      // 「黙って」書き込みを確定させてしまう。
      resolveLate({ expiresAt: 1_700_000_999_000 });
      await flushAsync();
      const lostSuccessAudit = auditLines.find(
        (line) =>
          typeof line['hint'] === 'string' &&
          (line['hint'] as string).startsWith('lost_success_after_timeout'),
      );
      expect(lostSuccessAudit).toBeDefined();
      // The audit line records `status: 'authorized'` so operators
      // can grep "tokens are on disk despite persist_failed event."
      // 監査行は `status: 'authorized'` を記録するので、運用者は「persist_failed イベントが出たのにトークンは
      // ディスクにある」状況を grep で探せる。
      expect(lostSuccessAudit?.['status']).toBe('authorized');
      expect(lostSuccessAudit?.['hint']).toContain('1700000999000');
    } finally {
      registry.dispose();
    }
  });

  it('persist throws past expiresAt → persist_failed (NOT expired_token; fold-in 9 #13)', async () => {
    // Round-8 #13: previously the registry classified this branch as
    // `expired_token`, routing operator remediation to "tell user to
    // retry" (RFC 8628 expiry) when the actual root cause is disk
    // I/O. fold-in 9 #13 reclassified to `persist_failed` with a
    // `persist_also_failed_past_expiry` audit hint preserving the
    // timing detail.
    // 以前、レジストリはこの分岐を `expired_token` に分類していたため、本当の原因はディスク I/O なのに、運用者の対処が
    // 「ユーザーに再試行してもらう」（RFC 8628 の期限切れ）に誘導されていた。fold-in 9 #13 で `persist_failed` に
    // 再分類し、タイミングの詳細は `persist_also_failed_past_expiry` という監査のヒントに残すようにした。
    const provider = new FakeProvider();
    provider.expiresIn = 60; // 60s flow window （フローの有効期間 60 秒）
    let rejectPersist!: (err: Error) => void;
    const persistPromise = new Promise<{ expiresAt?: number }>(
      (_resolve, reject) => {
        rejectPersist = reject;
      },
    );
    provider.pollScript = [
      {
        kind: 'success',
        persist: () => persistPromise,
      },
    ];
    const built = buildRegistry(provider);
    const { registry, env, events, auditLines } = built;
    try {
      const { view } = await registry.start({ providerId: 'qwen-oauth' });
      // Drive first poll → success → persist begins.
      // 最初のポーリングを実行 → success → persist が始まる。
      env.clock.tick(DEVICE_FLOW_DEFAULT_INTERVAL_MS + 1);
      env.scheduler.flushDue(env.clock.now);
      await flushAsync();
      // Advance past `expiresAt` (60s) WHILE persist is still pending.
      // persist がまだ未確定の「間に」、`expiresAt`（60 秒）を超えて進める。
      env.clock.tick(120_000);
      // Now resolve persist with rejection — non-cancel disk error.
      // ここで persist を拒否で確定させる — 取り消しではないディスクエラー。
      rejectPersist(new Error('ENOSPC: no space left'));
      await flushAsync();
      const snapshot = registry.get(view.deviceFlowId);
      expect(snapshot?.status).toBe('error');
      expect(snapshot?.errorKind).toBe('persist_failed');
      // Audit hint preserves the past-expiry timing detail for
      // operator visibility (per fold-in 9 #13).
      // 監査のヒントは、運用者が把握できるよう「期限切れ後だった」というタイミングの詳細を保持する（fold-in 9 #13）。
      const failedAudit = auditLines.find(
        (line) =>
          line['status'] === 'failed' &&
          line['errorKind'] === 'persist_failed' &&
          typeof line['hint'] === 'string' &&
          (line['hint'] as string).startsWith(
            'persist_also_failed_past_expiry',
          ),
      );
      expect(failedAudit).toBeDefined();
      // Critical: no `expired_token` classification anywhere.
      // 重要: どこにも `expired_token` という分類が出ていないこと。
      expect(
        events.some(
          (e) =>
            e.emission.type === 'failed' &&
            e.emission.data.errorKind === 'expired_token',
        ),
      ).toBe(false);
    } finally {
      registry.dispose();
    }
  });
});

// 【補足】cancel() の基本動作を検証するグループ（HTTP の DELETE ルートから呼ばれる）。
describe('DeviceFlowRegistry — cancel', () => {
  // 【補足】pending のフローを取り消すと alreadyTerminal: false を返し、取り消したクライアントに帰属する cancelled イベントを出す。
  // 2 回目の取り消しは alreadyTerminal: true を返すだけで、イベントは追加で出さない（冪等）。
  it('cancels a pending flow, emits cancelled, idempotent on terminal', async () => {
    const provider = new FakeProvider();
    const built = buildRegistry(provider);
    const { registry, events } = built;
    try {
      const { view: started } = await registry.start({
        providerId: 'qwen-oauth',
      });

      const result = registry.cancel(started.deviceFlowId, 'client-X');
      expect(result).toEqual({ alreadyTerminal: false });
      const cancelled = events.find((e) => e.emission.type === 'cancelled');
      expect(cancelled?.clientId).toBe('client-X');

      // Second cancel is a no-op (no second event).
      // 2 回目の cancel は何もしない（2 つ目のイベントは出ない）。
      const second = registry.cancel(started.deviceFlowId, 'client-Y');
      expect(second).toEqual({ alreadyTerminal: true });
      expect(
        events.filter((e) => e.emission.type === 'cancelled'),
      ).toHaveLength(1);
    } finally {
      registry.dispose();
    }
  });

  // 【補足】存在しない ID の取り消しは undefined を返す（ルート側で 404 に変換される想定）。
  it('returns undefined for unknown id', async () => {
    const provider = new FakeProvider();
    const built = buildRegistry(provider);
    try {
      expect(built.registry.cancel('nonexistent', 'client-X')).toBeUndefined();
    } finally {
      built.registry.dispose();
    }
  });
});

// 【補足】dispose()（デーモン終了時の後片付け）を検証するグループ。
describe('DeviceFlowRegistry — dispose', () => {
  // 【補足】dispose 後は、予約済みのポーリングタイマーと定期掃除のインターバルがすべて解除され、pending 一覧も空になること。
  // 解除し忘れると、Node プロセスがタイマーのせいで終了できなくなる。
  it('clears all pending poll handles and the sweeper interval', async () => {
    const provider = new FakeProvider();
    const built = buildRegistry(provider);
    const { registry, env } = built;
    await registry.start({ providerId: 'qwen-oauth' });
    expect(env.scheduler.callbacks.some((c) => !c.cancelled)).toBe(true);
    expect(env.scheduler.intervals.some((i) => !i.cancelled)).toBe(true);
    registry.dispose();
    expect(env.scheduler.callbacks.every((c) => c.cancelled)).toBe(true);
    expect(env.scheduler.intervals.every((i) => i.cancelled)).toBe(true);
    expect(registry.listPending()).toHaveLength(0);
  });
});

// 【補足】登録済みのインターバル（定期掃除 sweep）を、時間経過を待たずに 1 回ずつ実行するヘルパー。
function runSweepers(env: {
  clock: FakeClock;
  scheduler: FakeScheduler;
}): void {
  for (const interval of env.scheduler.intervals) {
    if (!interval.cancelled) interval.cb();
  }
}

async function flushAsync(): Promise<void> {
  // Five microtask flushes cover the longest synchronous chain inside
  // `runPollTick`: `await provider.poll` → `await result.persist` →
  // a few intermediate state-transition + publish microtasks. Five is
  // enough headroom while still finishing in <1ms wall-clock.
  // 5 回のマイクロタスク消化で、`runPollTick` 内の最も長い連鎖をカバーできる: `await provider.poll` →
  // `await result.persist` → 状態遷移とイベント発行のための中間のマイクロタスクがいくつか。5 回なら十分な余裕があり、
  // それでも実時間 1ms 未満で終わる。
  // 【補足】`await Promise.resolve()` は「今キューに積まれている Promise の続き（マイクロタスク）を 1 段進める」ための
  // 定番のテクニック。フェイクタイマーとは別に、非同期処理を決定的に進めるために使う。
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
}
