/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  context as otelContext,
  createContextKey,
  propagation,
  ROOT_CONTEXT,
  SpanStatusCode,
  trace,
  TraceFlags,
  type Context,
  type Span,
  type Tracer,
} from '@opentelemetry/api';
import { W3CTraceContextPropagator } from '@opentelemetry/core';

// 【補足】このファイルの役割: daemon-tracing.ts（`qwen serve` デーモンの分散トレーシング）の単体テスト。
// 分散トレーシングでは、処理全体を 1 つの trace ID でつなぎ、各処理単位を span として記録する。
// プロセスをまたいで trace を引き継ぐため、W3C Trace Context 形式の traceparent
// （"バージョン-traceId(32桁)-spanId(16桁)-flags" の文字列）を受け渡す。主な検証対象:
// 1. 受信: HTTP ヘッダーの traceparent や、プロンプトの `_meta` 内の予約キー
//    （'qwen.telemetry.traceparent' / 'qwen.telemetry.tracestate'）から親コンテキストを取り出す。
// 2. 送信: デーモンから ACP エージェント（子プロセス）へ渡すプロンプトの `_meta` に、
//    現在のスパンの traceparent を書き込む。クライアントが偽装した値は上書き・除去する。
// 3. デーモンのリクエストスパン／ブリッジスパンの属性、サンプリングフラグの扱い、ワークスペースパスのハッシュ化。
// 呼び出し元: packages/cli/src/serve/server/telemetry.ts, packages/cli/src/serve/core-runtime.ts,
// packages/cli/src/acp-integration/acpAgent.ts など。

// 【補足】SDK 初期化済みとみなすようにモックする（未初期化だとトレース処理が何もしないため）。
vi.mock('./sdk.js', () => ({
  isTelemetrySdkInitialized: () => true,
}));
import {
  DAEMON_TRACEPARENT_META_KEY,
  DAEMON_TRACESTATE_META_KEY,
  addDaemonRequestAttribute,
  captureDaemonTelemetryContext,
  createDaemonBridgeTelemetry,
  extractDaemonHttpTraceContext,
  extractDaemonTraceContext,
  extractInboundTraceId,
  hashDaemonWorkspace,
  injectDaemonTraceContext,
  runWithDaemonTelemetryContext,
  setDaemonFallbackPropagator,
  withDaemonSpan,
  withDaemonRequestSpan,
  type DaemonRequestSpanOptions,
} from './daemon-tracing.js';
import { getSessionIdFromContext } from './session-context.js';

// Mirror the post-init state: `sdk-impl.ts` injects the W3C fallback
// propagator once the lazy SDK chunk assembles successfully (this suite
// mocks `isTelemetrySdkInitialized` as true above, so the holder must be
// populated the same way the real SDK would).
//
// 日本語
// 初期化後の状態を再現する。本番では、遅延読み込み（lazy）される SDK のチャンクが正常に組み立てられた時点で
// `sdk-impl.ts` が W3C 形式の予備（fallback）プロパゲーターを注入する。このテストは上で
// `isTelemetrySdkInitialized` を true にモックしているので、その保持先も本物の SDK と同じように埋めておく必要がある。
// 【補足】プロパゲーター（propagator）は、トレースコンテキストを文字列ヘッダーへ書き出す/読み込む部品。
setDaemonFallbackPropagator(new W3CTraceContextPropagator());

// vitest transpiles without type-checking: this compile-time assertion keeps
// the optional parentContext field from silently disappearing (only `tsc`
// would notice), while the runtime suite guards the behavior it enables.
//
// 日本語
// vitest は型チェックをせずにトランスパイルだけ行う。このコンパイル時アサーションは、省略可能な
// parentContext フィールドが黙って消えるのを防ぐ（気付けるのは `tsc` だけ）。そのフィールドで
// 可能になる振る舞い自体は、実行時のテスト群が守る。
// 【補足】`A extends B ? true : false` は条件型（conditional type）。型 A が B に代入可能なら true 型になる。
// parentContext が無くなると型が false になり、`= true` の代入が型エラーになる仕組み。
type DaemonRequestSpanOptionsExposesParentContext =
  DaemonRequestSpanOptions extends { parentContext?: Context } ? true : false;
const daemonRequestSpanOptionsExposesParentContext: DaemonRequestSpanOptionsExposesParentContext = true;

/** W3C traceparent header; ids default to all-3s / all-4s. （W3C の traceparent ヘッダー値を作る。ID の既定値は '3' の連続 / '4' の連続） */
// 【補足】引数は分割代入＋既定値付きのオブジェクト（`= {}` で引数省略も可）。上書きしたい部分だけ指定できる。
const traceparent = ({
  version = '00',
  traceId = '3'.repeat(32),
  spanId = '4'.repeat(16),
  flags = '01',
} = {}) => `${version}-${traceId}-${spanId}-${flags}`;

/** Prompt `_meta` carrying a daemon traceparent with 1s / 2s ids. （ID が '1' の連続 / '2' の連続の traceparent を載せたプロンプトの `_meta`） */
const metaWithParent = (flags = '01') => ({
  _meta: {
    [DAEMON_TRACEPARENT_META_KEY]: traceparent({
      traceId: '1'.repeat(32),
      spanId: '2'.repeat(16),
      flags,
    }),
  },
});

// 【補足】以下はスパン・トレーサーのモック用ヘルパー。spanMethods は Span の主要メソッドを vi.fn() で用意し、
// mockTracer / mockCurrentSpan は vi.spyOn で OTel API の trace.getTracer / trace.getSpan の戻り値を差し替える。
const spanMethods = () => ({
  setStatus: vi.fn(),
  end: vi.fn(),
  setAttribute: vi.fn(),
  setAttributes: vi.fn(),
  recordException: vi.fn(),
});

const mockTracer = (tracer: object) =>
  vi.spyOn(trace, 'getTracer').mockReturnValue(tracer as unknown as Tracer);

const mockCurrentSpan = (span: object | undefined) =>
  vi.spyOn(trace, 'getSpan').mockReturnValue(span as Span | undefined);

describe('daemon-tracing', () => {
  // 【補足】spyOn による差し替えと、vi.stubEnv で設定した環境変数をテストごとに元へ戻す。
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  });

  // 【補足】送信側: アクティブなスパンの ID から traceparent を直接組み立てて `_meta` に書き込む
  // （グローバルなプロパゲーターに依存しない）。クライアントが送ってきた偽の traceparent/tracestate は
  // 上書き・削除され、無関係なキー（keep）は残ることを確認する。
  it('injects traceparent from the active span without the global propagator', () => {
    const traceId = '1234567890abcdef1234567890abcdef';
    const spanId = 'abcdef1234567890';
    const activeSpan = {
      spanContext: () => ({
        traceId,
        spanId,
        traceFlags: 1,
      }),
    } as Span;
    vi.spyOn(trace, 'getActiveSpan').mockReturnValue(activeSpan);
    const injectSpy = vi.spyOn(propagation, 'inject');

    const injected = injectDaemonTraceContext({
      prompt: [],
      _meta: {
        keep: true,
        [DAEMON_TRACEPARENT_META_KEY]: 'client-spoof',
        [DAEMON_TRACESTATE_META_KEY]: 'client-state',
      },
    });

    const meta = injected._meta as Record<string, unknown>;
    expect(injectSpy).not.toHaveBeenCalled();
    expect(meta['keep']).toBe(true);
    expect(meta[DAEMON_TRACEPARENT_META_KEY]).toBe(
      `00-${traceId}-${spanId}-01`,
    );
    expect(meta[DAEMON_TRACESTATE_META_KEY]).toBeUndefined();
  });

  // 【補足】ブリッジ用テレメトリ（createDaemonBridgeTelemetry）経由の流れを検証する。
  // 1. captureContext() で現在のコンテキストを保存 → 2. runWithContext() でそのコンテキストに戻して実行
  // → 3. withSpan() で 'qwen-code.daemon.bridge' スパンを開始 → 4. その中で injectPromptContext() すると、
  // デーモン側スパンではなく内側のブリッジスパン（spanId 2222...）が親として書き込まれること。
  // startActiveSpan のモックは、コールバック実行中だけ activeSpan を差し替えて「アクティブなスパン」を再現している。
  it('injects the active bridge span context through the bridge telemetry seam', async () => {
    const traceId = 'fedcba0987654321fedcba0987654321';
    const daemonSpan = {
      spanContext: () => ({
        traceId,
        spanId: '1111111111111111',
        traceFlags: 1,
      }),
    } as Span;
    const bridgeSpan = {
      spanContext: () => ({
        traceId,
        spanId: '2222222222222222',
        traceFlags: 1,
      }),
      ...spanMethods(),
    } as unknown as Span;
    let activeSpan: Span | undefined = daemonSpan;
    vi.spyOn(trace, 'getActiveSpan').mockImplementation(() => activeSpan);
    const startActiveSpan = vi.fn(
      async (
        _name: string,
        _opts: unknown,
        fn: (span: Span) => Promise<unknown>,
      ) => {
        activeSpan = bridgeSpan;
        try {
          return await fn(bridgeSpan);
        } finally {
          activeSpan = daemonSpan;
        }
      },
    );
    mockTracer({ startActiveSpan });

    const telemetry = createDaemonBridgeTelemetry();
    const captured = telemetry.captureContext();
    let injected: { _meta?: Record<string, unknown> } | undefined;
    await telemetry.runWithContext(captured, async () => {
      await telemetry.withSpan(
        'prompt.dispatch',
        { 'session.id': 'session-A' },
        async () => {
          injected = telemetry.injectPromptContext({
            prompt: [],
            _meta: {},
          });
        },
      );
    });

    const extracted = extractDaemonTraceContext(injected);
    expect(trace.getSpanContext(extracted!)?.traceId).toBe(traceId);
    expect(trace.getSpanContext(extracted!)?.spanId).toBe('2222222222222222');
    expect(startActiveSpan).toHaveBeenCalledWith(
      'qwen-code.daemon.bridge',
      expect.objectContaining({
        attributes: expect.objectContaining({
          'qwen-code.daemon.operation': 'prompt.dispatch',
          'session.id': 'session-A',
        }),
      }),
      expect.any(Function),
    );
  });

  // 【補足】受信側（ACP エージェント側）: `_meta` の予約キーから traceId・spanId・tracestate を復元できること。
  it('extracts daemon trace context from reserved prompt metadata keys', () => {
    const traceId = '1'.repeat(32);
    const spanId = '2'.repeat(16);
    const extracted = extractDaemonTraceContext({
      _meta: {
        [DAEMON_TRACEPARENT_META_KEY]: `00-${traceId}-${spanId}-01`,
        [DAEMON_TRACESTATE_META_KEY]: 'vendor=value',
      },
    });

    expect(extracted).toBeDefined();
    const spanContext = trace.getSpanContext(extracted!);
    expect(spanContext?.traceId).toBe(traceId);
    expect(spanContext?.spanId).toBe(spanId);
    expect(spanContext?.traceState?.get('vendor')).toBe('value');
  });

  // 【補足】HTTP クライアントが送った traceparent ヘッダーから親コンテキストを取り出す。
  // isRemote=true は「別プロセスから来たスパン」という印。
  it('extracts trace context from inbound HTTP traceparent headers', () => {
    const extracted = extractDaemonHttpTraceContext({
      traceparent: traceparent(),
    });

    expect(extracted).toBeDefined();
    const spanContext = trace.getSpanContext(extracted!);
    expect(spanContext?.traceId).toBe('3'.repeat(32));
    expect(spanContext?.spanId).toBe('4'.repeat(16));
    expect(spanContext?.isRemote).toBe(true);
  });

  // 【補足】ヘッダー無し・形式不正・全 0 の traceId（W3C で無効）・配列（同名ヘッダーが複数）はすべて無視する。
  it('rejects invalid inbound HTTP traceparent headers', () => {
    for (const headers of [
      undefined,
      {},
      { traceparent: 'not-a-traceparent' },
      { traceparent: traceparent({ traceId: '0'.repeat(32) }) },
      { traceparent: [traceparent()] },
    ]) {
      expect(extractDaemonHttpTraceContext(headers)).toBeUndefined();
    }
  });

  it('rejects traceparent headers the W3C propagator rejects', () => {
    for (const header of [
      // version ff is reserved for future use and always invalid
      // バージョン ff は将来用に予約されており、常に無効
      traceparent({ version: 'ff' }),
      // version 00 must not carry the optional future-extension field
      // バージョン 00 には、将来拡張用の追加フィールドを付けてはならない
      `${traceparent()}-extra`,
    ]) {
      expect(
        extractDaemonHttpTraceContext({ traceparent: header }),
      ).toBeUndefined();
    }
  });

  // 【補足】テレメトリ無効時でも、ログに trace ID を書いて外部のトレースと突き合わせ（join）できるよう、
  // 正規表現だけで trace ID を取り出す経路（extractInboundTraceId）がある。
  // その受理条件がプロパゲーター経路と完全に一致すること（片方だけ受理するヘッダーが無いこと）を確認する。
  it('extracts only the trace id for the telemetry-off log join', () => {
    for (const header of [
      traceparent(),
      traceparent({ version: '01' }),
      // Acceptance mirrors the vendored W3C propagator: a single optional
      // whitespace on either edge, and trailing extension fields above
      // version 00 — so a header joins on both paths or neither.
      //
      // 日本語
      // 受理条件は同梱（vendored）している W3C プロパゲーターと同じ: 両端にそれぞれ 1 つまで空白を許し、
      // バージョン 00 より新しいものは末尾の拡張フィールドを許す。こうすることで、あるヘッダーは
      // 両方の経路で突き合わせられるか、どちらでも突き合わせられないかのどちらかになる。
      ` ${traceparent()} `,
      `${traceparent({ version: '01' })}-future-field`,
    ]) {
      expect(extractInboundTraceId({ traceparent: header })).toBe(
        '3'.repeat(32),
      );
    }
  });

  it('rejects invalid headers on the telemetry-off trace id path', () => {
    for (const headers of [
      undefined,
      {},
      { traceparent: 'not-a-traceparent' },
      { traceparent: traceparent({ traceId: '0'.repeat(32) }) },
      { traceparent: traceparent({ spanId: '0'.repeat(16) }) },
      { traceparent: traceparent({ version: 'ff' }) },
      // version 00 must not carry extension fields — same as the propagator
      // バージョン 00 は拡張フィールドを持ってはならない（プロパゲーターと同じ）
      { traceparent: `${traceparent()}-extra` },
      { traceparent: [traceparent()] },
    ]) {
      expect(extractInboundTraceId(headers)).toBeUndefined();
    }
  });

  it('yields no parent context until the SDK chunk injects the fallback propagator', async () => {
    // Fresh module registry: daemon-tracing without the sdk-impl injection.
    // The global propagator stays a no-op in tests (nothing registers one),
    // so a valid traceparent resolves to nothing while the fallback holder
    // is empty — the telemetry-off / SDK-chunk-not-loaded state.
    //
    // 日本語
    // モジュールの登録を作り直し、sdk-impl による注入が無い状態の daemon-tracing を読み込む。
    // テストでは誰もグローバルなプロパゲーターを登録しないので何もしない（no-op）ままであり、
    // 予備プロパゲーターの保持先も空なので、正しい traceparent でも何も得られない。
    // これはテレメトリ無効、または SDK チャンクが未読み込みの状態に相当する。
    vi.resetModules();
    const fresh = await import('./daemon-tracing.js');

    expect(
      fresh.extractDaemonHttpTraceContext({ traceparent: traceparent() }),
    ).toBeUndefined();
    // The telemetry-off trace id path needs no propagator — that is the
    // whole point of the plain regex parse.
    // テレメトリ無効時の trace ID 経路はプロパゲーターを必要としない。単純な正規表現で解析する理由はまさにそこにある。
    expect(fresh.extractInboundTraceId({ traceparent: traceparent() })).toBe(
      '3'.repeat(32),
    );
    expect(fresh.extractDaemonTraceContext(metaWithParent())).toBeUndefined();
  });

  // 【補足】W3C 仕様どおり、未知の将来バージョン（01）も 00 と同じ形として受け付ける（前方互換）。
  it('accepts future traceparent versions like the registered W3C propagator', () => {
    const extracted = extractDaemonHttpTraceContext({
      traceparent: traceparent({ version: '01' }),
    });

    const spanContext = trace.getSpanContext(extracted!);
    expect(spanContext?.traceId).toBe('3'.repeat(32));
    expect(spanContext?.spanId).toBe('4'.repeat(16));
    expect(spanContext?.isRemote).toBe(true);
  });

  it('preserves inbound tracestate on the extracted HTTP context', () => {
    const extracted = extractDaemonHttpTraceContext({
      traceparent: traceparent(),
      tracestate: 'vendor=value',
    });

    expect(trace.getSpanContext(extracted!)?.traceState?.get('vendor')).toBe(
      'value',
    );
  });

  // 【補足】flags の最下位ビットは「サンプリング（記録）対象か」を表す。既定のサンプラー
  // （ParentBased: 親の判断に従う）のままだと、呼び出し元が 00（記録しない）を送ってきた場合に
  // デーモン側のスパンも全部捨てられてしまう。そのため既定設定時はサンプリングフラグを強制的に立てる。
  // vi.stubEnv で環境変数 OTEL_TRACES_SAMPLER を一時的に設定している。
  it('forces the sampled flag on inbound HTTP parents under the default sampler', () => {
    vi.stubEnv('OTEL_TRACES_SAMPLER', '');
    const forced = extractDaemonHttpTraceContext({
      traceparent: traceparent({ flags: '00' }),
    });
    const forcedContext = trace.getSpanContext(forced!);
    expect(forcedContext).toBeDefined();
    expect((forcedContext?.traceFlags ?? 0) & TraceFlags.SAMPLED).toBe(
      TraceFlags.SAMPLED,
    );
    expect(forcedContext?.isRemote).toBe(true);
    // already-sampled parents keep their flags
    // 既にサンプリング対象の親はフラグをそのまま保つ
    const sampled = extractDaemonHttpTraceContext({
      traceparent: traceparent({
        traceId: '5'.repeat(32),
        spanId: '6'.repeat(16),
      }),
    });
    const sampledFlags = trace.getSpanContext(sampled!)?.traceFlags ?? 0;
    expect(sampledFlags & TraceFlags.SAMPLED).toBe(TraceFlags.SAMPLED);
  });

  // 【補足】ユーザーが明示的にサンプラーを設定した場合は、その意図を尊重して強制しない。
  it('keeps the caller flags when the sampler config opts out of forcing', () => {
    for (const sampler of ['parentbased_always_off', 'traceidratio']) {
      vi.stubEnv('OTEL_TRACES_SAMPLER', sampler);
      const extracted = extractDaemonHttpTraceContext({
        traceparent: traceparent({ flags: '00' }),
      });
      expect(trace.getSpanContext(extracted!)?.traceFlags).toBe(0);
    }
  });

  // 【補足】上の 2 つと同じ規則が、HTTP ヘッダー経路だけでなく `_meta` 経路にも適用されることの確認。
  it('forces the sampled flag on _meta parents under the default sampler', () => {
    vi.stubEnv('OTEL_TRACES_SAMPLER', '');
    const extracted = extractDaemonTraceContext(metaWithParent('00'));
    expect(
      (trace.getSpanContext(extracted!)?.traceFlags ?? 0) & TraceFlags.SAMPLED,
    ).toBe(TraceFlags.SAMPLED);
  });

  it('keeps the caller flags on the _meta path when the sampler opts out', () => {
    vi.stubEnv('OTEL_TRACES_SAMPLER', 'parentbased_always_off');
    const extracted = extractDaemonTraceContext(metaWithParent('00'));
    expect(trace.getSpanContext(extracted!)?.traceFlags).toBe(0);
  });

  it('keeps parentContext on DaemonRequestSpanOptions (type-level guard)', () => {
    expect(daemonRequestSpanOptionsExposesParentContext).toBe(true);
  });

  // Tracer whose startActiveSpan takes the parent context as its third argument.
  // startActiveSpan の第 3 引数に親コンテキストを受け取るトレーサーのモック。
  // 【補足】OTel の startActiveSpan は (名前, オプション, [親コンテキスト], コールバック) とオーバーロードされている。
  const mockParentedTracer = () => {
    const span = spanMethods() as unknown as Span;
    const startActiveSpan = vi.fn(
      async (
        _name: string,
        _options: unknown,
        _parent: unknown,
        fn: (span: Span) => Promise<string>,
      ) => await fn(span),
    );
    mockTracer({ startActiveSpan });
    return { span, startActiveSpan };
  };

  // 【補足】parentContext を指定すると、それが startActiveSpan にそのまま渡り、スパンが必ず end() されることを確認する。
  it('starts a daemon span under an explicit remote parent context', async () => {
    const parentContext = extractDaemonTraceContext(metaWithParent());
    const { span, startActiveSpan } = mockParentedTracer();

    await expect(
      withDaemonSpan('child', {}, async () => 'ok', {
        parentContext: parentContext!,
      }),
    ).resolves.toBe('ok');

    expect(startActiveSpan).toHaveBeenCalledWith(
      'child',
      expect.objectContaining({ kind: expect.any(Number) }),
      parentContext!,
      expect.any(Function),
    );
    expect(span.end).toHaveBeenCalledOnce();
  });

  it('starts a daemon request span under an extracted HTTP parent context', async () => {
    const parentContext = extractDaemonHttpTraceContext({
      traceparent: traceparent({
        traceId: '5'.repeat(32),
        spanId: '6'.repeat(16),
      }),
    });
    const { span, startActiveSpan } = mockParentedTracer();

    await expect(
      withDaemonRequestSpan(
        {
          method: 'GET',
          route: 'GET /daemon/status',
          parentContext,
        },
        async () => 'ok',
      ),
    ).resolves.toBe('ok');

    expect(startActiveSpan).toHaveBeenCalledWith(
      'qwen-code.daemon.request',
      expect.objectContaining({
        attributes: expect.objectContaining({
          'http.request.method': 'GET',
        }),
      }),
      parentContext!,
      expect.any(Function),
    );
    expect(span.end).toHaveBeenCalledOnce();
  });

  // 【補足】'session.id' 属性を渡すと、コールバック実行中の OTel コンテキストにもセッション ID が載ること。
  // これにより、コールバック内で作られる子スパンやログが同じセッション ID を参照できる（session-context.ts）。
  it('binds an explicit daemon session to the callback context', async () => {
    const span = {
      setStatus: vi.fn(),
      end: vi.fn(),
    } as unknown as Span;
    mockTracer({
      startActiveSpan: vi.fn(
        async (
          _name: string,
          _options: unknown,
          fn: (span: Span) => Promise<string>,
        ) => await fn(span),
      ),
    });
    let scopedSessionId: string | undefined;
    vi.spyOn(otelContext, 'with').mockImplementation(
      (ctx, fn: () => Promise<string>) => {
        scopedSessionId = getSessionIdFromContext(ctx);
        return fn();
      },
    );

    await withDaemonSpan(
      'daemon-session',
      { 'session.id': 'daemon-session-B' },
      async () => 'ok',
    );

    expect(scopedSessionId).toBe('daemon-session-B');
  });

  // 【補足】アクティブなスパンが無い場合も、クライアントが偽装した予約キーは必ず削除する（なりすまし防止）。
  it('strips reserved metadata when no active daemon span exists', () => {
    const injected = injectDaemonTraceContext({
      prompt: [],
      _meta: {
        keep: true,
        [DAEMON_TRACEPARENT_META_KEY]: 'client-spoof',
      },
    });

    const meta = injected._meta as Record<string, unknown>;
    expect(meta['keep']).toBe(true);
    expect(meta[DAEMON_TRACEPARENT_META_KEY]).toBeUndefined();
    expect(meta[DAEMON_TRACESTATE_META_KEY]).toBeUndefined();
    expect(extractDaemonTraceContext(injected)).toBeUndefined();
  });

  // 【補足】ワークスペースのパスはユーザー名やプロジェクト名を含みうる個人情報なので、16 桁の 16 進ハッシュにして出す。
  it('hashes workspace paths without exposing the raw path', () => {
    const hash = hashDaemonWorkspace('/tmp/project');

    expect(hash).toMatch(/^[0-9a-f]{16}$/);
    expect(hash).not.toContain('project');
  });

  // 【補足】親になるスパンが無いときにブリッジのイベント（例: チャネル終了）が発生した場合は、
  // イベント 1 つだけを持つ独立したスパンを作ってすぐ終了する（イベントを捨てないため）。
  it('emits bridge events as standalone spans without an active span', () => {
    const addEvent = vi.fn();
    const setStatus = vi.fn();
    const end = vi.fn();
    const startSpan = vi.fn(
      () => ({ addEvent, setStatus, end }) as unknown as Span,
    );
    mockCurrentSpan(undefined);
    mockTracer({ startSpan });

    createDaemonBridgeTelemetry().event('channel.exited', {
      'qwen-code.daemon.channel.session_count': 2,
    });

    expect(startSpan).toHaveBeenCalledWith(
      'qwen-code.daemon.bridge',
      expect.objectContaining({
        attributes: expect.objectContaining({
          'event.name': 'channel.exited',
          'qwen-code.daemon.operation': 'event.channel.exited',
          'qwen-code.daemon.channel.session_count': 2,
        }),
      }),
    );
    expect(addEvent).toHaveBeenCalledWith('channel.exited', {
      'qwen-code.daemon.channel.session_count': 2,
    });
    expect(setStatus).toHaveBeenCalledWith({ code: SpanStatusCode.OK });
    expect(end).toHaveBeenCalled();
  });

  function mockTracerStartActiveSpan() {
    const startActiveSpan = vi.fn(
      (_name: string, _opts: unknown, fn: (span: Span) => Promise<void>) =>
        fn(spanMethods() as unknown as Span),
    );
    mockTracer({ startActiveSpan });
    return startActiveSpan;
  }

  // 【補足】リクエストスパンに付く属性名の対応を固定する（clientId → 'qwen-code.client_id' など）。
  // startTime を渡すと、実際のリクエスト受信時刻からスパンを開始できる。
  it('includes clientId and permissionRequestId in request span attributes', async () => {
    const startActiveSpan = mockTracerStartActiveSpan();
    const startTime = new Date('2026-07-15T00:00:00.000Z');

    await withDaemonRequestSpan(
      {
        method: 'POST',
        route: 'POST /session/:id/permission/:requestId',
        startTime,
        deferredRuntimeWaitMs: 42.5,
        deferredRuntimePath: 'joined',
        workspaceHash: 'abc123',
        sessionId: 'sess-1',
        clientId: 'client-42',
        permissionRequestId: 'perm-99',
      },
      async () => {},
    );

    expect(startActiveSpan).toHaveBeenCalledWith(
      'qwen-code.daemon.request',
      expect.objectContaining({
        attributes: expect.objectContaining({
          'http.request.method': 'POST',
          'http.route': 'POST /session/:id/permission/:requestId',
          'session.id': 'sess-1',
          'qwen-code.client_id': 'client-42',
          'qwen-code.daemon.permission.request_id': 'perm-99',
          'qwen-code.daemon.runtime.wait_ms': 42.5,
          'qwen-code.daemon.runtime.path': 'joined',
        }),
        startTime,
      }),
      expect.any(Function),
    );
  });

  // 【補足】未指定の項目は undefined の属性として付けるのではなく、キー自体を付けないことを確認する。
  it('omits clientId and permissionRequestId when not provided', async () => {
    const startActiveSpan = mockTracerStartActiveSpan();

    await withDaemonRequestSpan(
      { method: 'POST', route: 'POST /session' },
      async () => {},
    );

    const attrs = (
      startActiveSpan.mock.calls[0]![1] as {
        attributes: Record<string, unknown>;
      }
    ).attributes;
    for (const key of [
      'qwen-code.client_id',
      'qwen-code.daemon.permission.request_id',
      'qwen-code.daemon.runtime.wait_ms',
      'qwen-code.daemon.runtime.path',
    ]) {
      expect(attrs).not.toHaveProperty(key);
    }
  });

  // 【補足】処理の途中で判明した情報（例: プロンプト ID）を、現在のリクエストスパンに後から追加する関数。
  it('addDaemonRequestAttribute sets attribute on the active span', () => {
    const setAttribute = vi.fn();
    mockCurrentSpan({
      setAttribute,
    });

    addDaemonRequestAttribute('qwen-code.prompt_id', 'test-prompt-id');

    expect(setAttribute).toHaveBeenCalledWith(
      'qwen-code.prompt_id',
      'test-prompt-id',
    );
  });

  it('addDaemonRequestAttribute is a no-op without an active span', () => {
    mockCurrentSpan(undefined);
    expect(() =>
      addDaemonRequestAttribute('qwen-code.prompt_id', 'orphan'),
    ).not.toThrow();
  });

  // 【補足】SSE（Server-Sent Events）配信のように、リクエスト処理の後で別の場所（publisher）から非同期に
  // 実行される処理でも、元のリクエストのコンテキストで実行されることを確認する。
  // capture 時のコンテキスト（requestContext）が、実行時点のアクティブなコンテキスト（publisherContext）ではなく
  // otelContext.with() に渡されれば OK。Node.js の非同期処理ではコンテキストが自動では引き継がれない場面があるため。
  it('runs deferred telemetry under the context captured by the request', async () => {
    const requestContext = ROOT_CONTEXT.setValue(
      createContextKey('daemon-sse-request'),
      'request',
    );
    const publisherContext = ROOT_CONTEXT.setValue(
      createContextKey('daemon-publisher'),
      'publisher',
    );
    let activeContext = requestContext;
    vi.spyOn(otelContext, 'active').mockImplementation(() => activeContext);
    const withSpy = vi.spyOn(otelContext, 'with');

    const captured = captureDaemonTelemetryContext();
    activeContext = publisherContext;
    await runWithDaemonTelemetryContext(captured, async () => undefined);

    expect(withSpy).toHaveBeenCalledWith(requestContext, expect.any(Function));
  });

  // 【補足】setActiveSpanAttributes は省略可能なメソッド（`?.()` は存在するときだけ呼ぶオプショナル呼び出し）。
  it('bridge telemetry sets attributes on the active span', () => {
    const setAttributes = vi.fn();
    mockCurrentSpan({
      setAttributes,
    });

    createDaemonBridgeTelemetry().setActiveSpanAttributes?.({
      'qwen-code.daemon.acp_startup.profile.version': 1,
    });

    expect(setAttributes).toHaveBeenCalledWith({
      'qwen-code.daemon.acp_startup.profile.version': 1,
    });
  });
});
