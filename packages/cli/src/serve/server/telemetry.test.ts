/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: telemetry.ts（デーモン qwen serve の HTTP リクエストを OpenTelemetry の
// スパン・メトリクス・ログとして記録する Express ミドルウェア群）の単体テスト。検証対象:
// - daemonTelemetryMiddleware: レスポンス完了時に 1 回だけ記録すること、ダッシュボード用 recordRequest への
//   受け渡し、traceparent（W3C Trace Context ヘッダー）の扱いと不正値のログ（レート制限・無害化）、
//   SSE やハートビートの除外、ワークスペース帰属（ハッシュ化）の決め方、テレメトリ失敗の握りつぶし
// - resolveDaemonTelemetryRoute: 実パスを ID を含まない低カーディナリティのルート名へ変換する規則
// - legacySessionTelemetryRoutes: 旧来ルート一覧の件数と帰属方式の監査
// - daemonInboundTraceIdCaptureMiddleware: アクセスログ用に呼び出し元トレース ID を取得する
// core パッケージの OTel 関数はすべてモックに置き換え、Request/Response も最小限の偽物で代用する。
import { beforeEach, describe, it, expect, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import type { NextFunction, Request, Response } from 'express';

// 【補足】@qwen-code/qwen-code-core のテレメトリ関数のモック群。vi.hoisted() で定義し、巻き上げられる
// vi.mock() ファクトリから参照できるようにしている。withDaemonRequestSpan は渡された関数に
// setAttribute だけを持つ偽スパンを渡してそのまま実行する。
const coreMocks = vi.hoisted(() => ({
  emitDaemonLog: vi.fn(),
  extractDaemonHttpTraceContext: vi.fn((): unknown => undefined),
  extractInboundTraceId: vi.fn((): string | undefined => undefined),
  hashDaemonWorkspace: vi.fn((workspace: string) => `hash:${workspace}`),
  isTelemetrySdkInitialized: vi.fn(() => true),
  recordDaemonError: vi.fn(),
  recordDaemonHttpRequest: vi.fn(),
  recordDaemonHttpResponse: vi.fn(),
  spanSetAttribute: vi.fn(),
  withDaemonRequestSpan: vi.fn(
    (_attrs: unknown, fn: (span: unknown) => Promise<void>) =>
      fn({ setAttribute: coreMocks.spanSetAttribute }),
  ),
}));

// The middleware only touches the core helpers stubbed below (the import
// list of telemetry.ts); keep this mock surface in sync with that list so
// the test stays a pure unit on the `recordRequest` seam.
// `withDaemonRequestSpan` just runs the wrapped fn (which registers the res
// listeners and calls next()).
//
// 日本語
// ミドルウェアが触る core のヘルパーは下でスタブ化したもの（telemetry.ts の import 一覧）だけである。
// このモックの範囲をその一覧と同期させておくことで、テストは `recordRequest` の継ぎ目（seam）に対する
// 純粋な単体テストのまま保たれる。`withDaemonRequestSpan` は包んだ関数（res のリスナー登録と next() 呼び出しを行う）
// をそのまま実行するだけである。
vi.mock('@qwen-code/qwen-code-core', () => ({
  ...coreMocks,
}));

import {
  daemonInboundTraceIdCaptureMiddleware,
  daemonTelemetryMiddleware,
  legacySessionTelemetryRoutes,
  resolveDaemonTelemetryRoute,
  setDaemonTelemetryWorkspace,
} from './telemetry.js';
// Deliberately imported from the context module (not telemetry.ts's
// re-export): the middleware must write and this getter must read the SAME
// symbol — if either side ever declares its own, the readback tests below
// fail (the access log reads through this exact seam).
//
// 日本語
// あえて（telemetry.ts の再エクスポートではなく）コンテキストモジュールから import している: ミドルウェアが書き込み、
// この getter が読むのは「同じ」Symbol でなければならない — どちらかが独自に宣言してしまうと、下の読み戻しテストが
// 失敗する（アクセスログはまさにこの継ぎ目を通して読む）。
import { getDaemonTelemetryInboundTraceId } from './telemetry-context.js';
import {
  getDeferredRuntimeRequestTiming,
  MAX_CLIENT_ID_LENGTH,
  setDeferredRuntimeRequestTiming,
} from './request-helpers.js';

// 【補足】ミドルウェアが参照するプロパティ（method / path / headers / get）だけを持つ偽の Request。
// get() は常に undefined を返す（クライアント ID ヘッダーなし）。
function mockReq(
  method: string,
  path: string,
  headers?: Record<string, unknown>,
): Request {
  return {
    method,
    path,
    headers,
    get: () => undefined,
  } as unknown as Request;
}

// 【補足】EventEmitter を Response として使う偽物。ミドルウェアは res.once('finish' | 'close') で
// 完了を検知するため、テストでは res.emit('finish') を呼んでレスポンス完了を再現する。
// headersSent は既定で true（ヘッダー送信済み）にしてあり、SSE 判定のテストで書き換えられるよう writable にしている。
function mockRes(statusCode: number): Response & EventEmitter {
  const res = new EventEmitter() as Response & EventEmitter;
  (res as { statusCode: number }).statusCode = statusCode;
  Object.defineProperty(res, 'headersSent', { value: true, writable: true });
  return res;
}

describe('daemonTelemetryMiddleware — recordRequest seam', () => {
  // 【補足】vi.clearAllMocks() は呼び出し履歴と mockReturnValueOnce 等を消すが、vi.fn(impl) の初期実装も
  // 失われる場合があるため、使う実装を改めて設定し直している。
  beforeEach(() => {
    vi.clearAllMocks();
    coreMocks.hashDaemonWorkspace.mockImplementation(
      (workspace: string) => `hash:${workspace}`,
    );
    coreMocks.spanSetAttribute.mockImplementation(() => undefined);
  });

  // 【補足】通常のリクエストには「遅延ランタイム待ち（deferred runtime）」の計測情報が付いていないこと。
  it('has no deferred timing for ordinary requests', () => {
    expect(getDeferredRuntimeRequestTiming(mockReq('GET', '/health'))).toBe(
      undefined,
    );
  });

  // 【補足】対象ルートでは next() は同期的に呼ばれ、recordRequest（ダッシュボード用の記録関数）は
  // レスポンス完了（finish）時にだけ (所要時間, ステータスコード) で呼ばれること。
  it('calls recordRequest with (durationMs, statusCode) once the response finishes on a matched route', () => {
    const recordRequest = vi.fn();
    const mw = daemonTelemetryMiddleware(() => '/ws', recordRequest);
    const res = mockRes(200);
    const next = vi.fn() as unknown as NextFunction;

    mw(mockReq('GET', '/session/abc/artifacts'), res, next);
    // next runs synchronously; the record fires only when the response finishes.
    // next は同期的に実行される。記録はレスポンスが完了したときにだけ行われる。
    expect(next).toHaveBeenCalledTimes(1);
    expect(recordRequest).not.toHaveBeenCalled();

    res.emit('finish');
    expect(recordRequest).toHaveBeenCalledTimes(1);
    expect(recordRequest).toHaveBeenCalledWith(expect.any(Number), 200);
  });

  // 【補足】エラー応答でも実際のステータスコード（ここでは 503）がそのまま記録されること。
  it('records the real status code (not just 200) on error responses', () => {
    const recordRequest = vi.fn();
    const mw = daemonTelemetryMiddleware(() => '/ws', recordRequest);
    const res = mockRes(503);
    mw(
      mockReq('POST', '/session/abc/prompt'),
      res,
      vi.fn() as unknown as NextFunction,
    );
    res.emit('finish');
    expect(recordRequest).toHaveBeenCalledWith(expect.any(Number), 503);
  });

  // 【補足】ワークスペースランタイムの起動待ちなどで処理が遅延したリクエストでは、スパンの開始時刻を
  // 実際の受信時刻（startedAt）にし、待ち時間と待ちの種類（path: 'joined' 等）をスパンとメトリクスに含めること。
  it('includes deferred runtime wait in the request span', () => {
    const req = mockReq('POST', '/session');
    const startedAt = new Date(Date.now() - 25);
    setDeferredRuntimeRequestTiming(req, {
      startedAt,
      path: 'joined',
      waitMs: 24.5,
    });
    const res = mockRes(200);

    daemonTelemetryMiddleware(() => '/ws')(
      req,
      res,
      vi.fn() as unknown as NextFunction,
    );
    res.emit('finish');

    expect(coreMocks.withDaemonRequestSpan).toHaveBeenCalledWith(
      expect.objectContaining({
        startTime: startedAt,
        deferredRuntimeWaitMs: 24.5,
        deferredRuntimePath: 'joined',
      }),
      expect.any(Function),
    );
    expect(coreMocks.recordDaemonHttpRequest).toHaveBeenCalledWith(
      expect.any(Number),
      'POST /session',
      200,
      'joined',
    );
  });

  // 【補足】受信した traceparent から親コンテキストを取り出せた場合、それをリクエストスパンの親として渡すこと
  // （呼び出し元サービスのトレースにデーモンのスパンがつながる）。
  it('links the request span to an inbound traceparent header when extraction succeeds', () => {
    const parentContext = { __remoteParent: true };
    coreMocks.extractDaemonHttpTraceContext.mockReturnValueOnce(parentContext);
    const res = mockRes(200);

    daemonTelemetryMiddleware(() => '/ws')(
      mockReq('GET', '/daemon/status', {
        traceparent: `00-${'3'.repeat(32)}-${'4'.repeat(16)}-01`,
      }),
      res,
      vi.fn() as unknown as NextFunction,
    );
    res.emit('finish');

    expect(coreMocks.extractDaemonHttpTraceContext).toHaveBeenCalledWith({
      traceparent: `00-${'3'.repeat(32)}-${'4'.repeat(16)}-01`,
    });
    expect(coreMocks.withDaemonRequestSpan).toHaveBeenCalledWith(
      expect.objectContaining({ parentContext }),
      expect.any(Function),
    );
  });

  // 【補足】traceparent が無い場合は parentContext キー自体を渡さず、拒否ログも出さないこと。
  it('omits the parent context when no valid traceparent header is present', () => {
    const res = mockRes(200);

    daemonTelemetryMiddleware(() => '/ws')(
      mockReq('GET', '/daemon/status', {}),
      res,
      vi.fn() as unknown as NextFunction,
    );
    res.emit('finish');

    expect(coreMocks.extractDaemonHttpTraceContext).toHaveBeenCalledWith({});
    const options = coreMocks.withDaemonRequestSpan.mock
      .calls[0]?.[0] as Record<string, unknown>;
    expect('parentContext' in options).toBe(false);
    expect(coreMocks.emitDaemonLog).not.toHaveBeenCalled();
  });

  // 【補足】テレメトリ SDK が初期化されていない（無効）なら、トレースコンテキストの抽出も拒否ログも行わないこと。
  it('skips span-context extraction when the telemetry SDK is not initialized', () => {
    coreMocks.isTelemetrySdkInitialized.mockReturnValueOnce(false);
    const res = mockRes(200);

    daemonTelemetryMiddleware(() => '/ws')(
      mockReq('GET', '/daemon/status', {
        traceparent: `00-${'3'.repeat(32)}-${'4'.repeat(16)}-01`,
      }),
      res,
      vi.fn() as unknown as NextFunction,
    );
    res.emit('finish');

    // Telemetry off: no span parent and no breadcrumb. The access-log
    // trace id capture lives in daemonInboundTraceIdCaptureMiddleware, not
    // here.
    // テレメトリ無効: スパンの親もパンくずログもない。アクセスログ用のトレース ID 取得は
    // daemonInboundTraceIdCaptureMiddleware が担当しており、ここではない。
    expect(coreMocks.extractDaemonHttpTraceContext).not.toHaveBeenCalled();
    expect(coreMocks.extractInboundTraceId).not.toHaveBeenCalled();
    const options = coreMocks.withDaemonRequestSpan.mock
      .calls[0]?.[0] as Record<string, unknown>;
    expect('parentContext' in options).toBe(false);
    expect(coreMocks.emitDaemonLog).not.toHaveBeenCalled();
  });

  // 【補足】traceparent ヘッダーが存在するのに不正で拒否された場合、DEBUG 重要度（severityNumber 5）で
  // ルート名と拒否した値を含む「パンくず（breadcrumb）」ログを出すこと（サービス間の結合失敗を診断するため）。
  it('logs at debug severity when a present traceparent header is rejected', () => {
    const res = mockRes(200);

    daemonTelemetryMiddleware(() => '/ws')(
      mockReq('GET', '/daemon/status', { traceparent: 'junk-header' }),
      res,
      vi.fn() as unknown as NextFunction,
    );
    res.emit('finish');

    expect(coreMocks.extractDaemonHttpTraceContext).toHaveBeenCalledWith({
      traceparent: 'junk-header',
    });
    expect(coreMocks.emitDaemonLog).toHaveBeenCalledWith(
      'Rejected invalid inbound traceparent header.',
      {
        'http.route': 'GET /daemon/status',
        'http.request.header.traceparent': 'junk-header',
      },
      {
        eventName: 'qwen-code.daemon.traceparent.invalid',
        severityNumber: 5,
      },
    );
    const options = coreMocks.withDaemonRequestSpan.mock
      .calls[0]?.[0] as Record<string, unknown>;
    expect('parentContext' in options).toBe(false);
  });

  // 【補足】ログに記録する拒否ヘッダーの値は 128 文字に切り詰めること（巨大なヘッダーでログが肥大化しないように）。
  it('truncates the rejected traceparent header value in the breadcrumb', () => {
    const longHeader = 'x'.repeat(300);
    const res = mockRes(200);

    daemonTelemetryMiddleware(() => '/ws')(
      mockReq('GET', '/daemon/status', { traceparent: longHeader }),
      res,
      vi.fn() as unknown as NextFunction,
    );
    res.emit('finish');

    expect(coreMocks.emitDaemonLog).toHaveBeenCalledWith(
      'Rejected invalid inbound traceparent header.',
      expect.objectContaining({
        'http.request.header.traceparent': 'x'.repeat(128),
      }),
      expect.objectContaining({
        eventName: 'qwen-code.daemon.traceparent.invalid',
      }),
    );
  });

  // 【補足】拒否ヘッダーの制御文字（NUL・ESC・改行）を無害化すること（ログ注入・ANSI エスケープ注入対策）。
  it('neutralizes control characters in the rejected traceparent breadcrumb', () => {
    const forgedHeader = 'junk\u0000\u001bheader\nvalue';
    const res = mockRes(200);

    daemonTelemetryMiddleware(() => '/ws')(
      mockReq('GET', '/daemon/status', { traceparent: forgedHeader }),
      res,
      vi.fn() as unknown as NextFunction,
    );
    res.emit('finish');

    // NUL and ESC collapse to spaces and the newline renders visibly, so a
    // crafted header cannot forge log line structure or inject ANSI codes.
    // NUL と ESC は空白に置き換わり、改行は目に見える形（文字列 `\n`）で表示されるので、細工したヘッダーで
    // ログ行の構造を偽造したり ANSI コードを注入したりできない。
    expect(coreMocks.emitDaemonLog).toHaveBeenCalledWith(
      'Rejected invalid inbound traceparent header.',
      expect.objectContaining({
        'http.request.header.traceparent': 'junk  header\\nvalue',
      }),
      expect.objectContaining({
        eventName: 'qwen-code.daemon.traceparent.invalid',
      }),
    );
  });

  // 【補足】不正な traceparent を大量に送られても、拒否ログはトークンバケットでレート制限され、
  // 1 件以上は出るが全件（200 件）は出ないこと。
  it('rate-limits the rejected traceparent breadcrumb', () => {
    const mw = daemonTelemetryMiddleware(() => '/ws');
    for (let i = 0; i < 200; i += 1) {
      const res = mockRes(200);
      mw(
        mockReq('GET', '/daemon/status', { traceparent: 'junk-header' }),
        res,
        vi.fn() as unknown as NextFunction,
      );
      res.emit('finish');
    }
    // The per-instance burst budget (60, +2/s refill) caps a flood of
    // invalid headers; the loop runs well under a second, so refill is
    // negligible.
    // ミドルウェアインスタンスごとのバースト枠（60、毎秒 +2 補充）が不正ヘッダーの洪水を抑える。
    // ループは 1 秒よりずっと短時間で終わるので、補充分は無視できる。
    expect(coreMocks.emitDaemonLog.mock.calls.length).toBeGreaterThan(0);
    expect(coreMocks.emitDaemonLog.mock.calls.length).toBeLessThan(200);
  });

  // 【補足】ヘッダー抽出が例外を投げても、ミドルウェアは例外を外に出さず（fail closed＝親コンテキスト無し扱い）、
  // リクエストは通常どおり記録まで完了すること。
  it('fails closed and settles the request when header extraction throws', () => {
    coreMocks.extractDaemonHttpTraceContext.mockImplementationOnce(() => {
      throw new Error('extract failed');
    });
    const res = mockRes(200);
    const next = vi.fn() as unknown as NextFunction;

    expect(() =>
      daemonTelemetryMiddleware(() => '/ws')(
        mockReq('GET', '/daemon/status', {
          traceparent: `00-${'3'.repeat(32)}-${'4'.repeat(16)}-01`,
        }),
        res,
        next,
      ),
    ).not.toThrow();
    res.emit('finish');

    // The request still settles normally through the telemetry pipeline.
    // リクエストはそれでもテレメトリの処理経路を通って通常どおり確定する。
    expect(coreMocks.recordDaemonHttpRequest).toHaveBeenCalledTimes(1);
    const options = coreMocks.withDaemonRequestSpan.mock
      .calls[0]?.[0] as Record<string, unknown>;
    expect('parentContext' in options).toBe(false);
    // Fail-closed extraction counts as rejected, so the breadcrumb still
    // fires for the present-but-unparsed header.
    // 抽出失敗（fail closed）は拒否として扱われるので、存在するが解析できなかったヘッダーについて
    // パンくずログは出力される。
    expect(coreMocks.emitDaemonLog).toHaveBeenCalledTimes(1);
  });

  // 【補足】拒否ログを出さないケース 3 つ: 抽出成功、ヘッダー無し、配列のヘッダー値（同名ヘッダーの重複）。
  it('does not log when extraction succeeds, no header, or an array header is sent', () => {
    const parentContext = { __remoteParent: true };
    coreMocks.extractDaemonHttpTraceContext.mockReturnValueOnce(parentContext);
    const resA = mockRes(200);
    daemonTelemetryMiddleware(() => '/ws')(
      mockReq('GET', '/daemon/status', {
        traceparent: `00-${'3'.repeat(32)}-${'4'.repeat(16)}-01`,
      }),
      resA,
      vi.fn() as unknown as NextFunction,
    );
    resA.emit('finish');

    const resB = mockRes(200);
    daemonTelemetryMiddleware(() => '/ws')(
      mockReq('GET', '/daemon/status', {}),
      resB,
      vi.fn() as unknown as NextFunction,
    );
    resB.emit('finish');

    // Array header values stay fail-closed (rejected) but are not the
    // "present-but-invalid string" breadcrumb case.
    // 配列のヘッダー値は fail closed（拒否）のままだが、「存在するが不正な文字列」というパンくずの対象ではない。
    const resC = mockRes(200);
    daemonTelemetryMiddleware(() => '/ws')(
      mockReq('GET', '/daemon/status', {
        traceparent: [`00-${'3'.repeat(32)}-${'4'.repeat(16)}-01`],
      }),
      resC,
      vi.fn() as unknown as NextFunction,
    );
    resC.emit('finish');

    expect(coreMocks.emitDaemonLog).not.toHaveBeenCalled();
  });

  // 【補足】'finish' と 'close' の両方が発火しても、記録は 1 回だけであること（done フラグによる重複防止）。
  it('fires exactly once even if both finish and close emit', () => {
    const recordRequest = vi.fn();
    const mw = daemonTelemetryMiddleware(() => '/ws', recordRequest);
    const res = mockRes(200);
    mw(
      mockReq('GET', '/session/abc/artifacts'),
      res,
      vi.fn() as unknown as NextFunction,
    );
    res.emit('finish');
    res.emit('close');
    expect(recordRequest).toHaveBeenCalledTimes(1);
    expect(coreMocks.recordDaemonHttpRequest).toHaveBeenCalledTimes(1);
    expect(coreMocks.recordDaemonHttpResponse).toHaveBeenCalledTimes(1);
  });

  // 【補足】テレメトリ対象外のルートでは next() を呼ぶだけで、何も記録しないこと。
  it('does NOT call recordRequest for an unmatched route', () => {
    const recordRequest = vi.fn();
    const mw = daemonTelemetryMiddleware(() => '/ws', recordRequest);
    const res = mockRes(200);
    const next = vi.fn() as unknown as NextFunction;
    mw(mockReq('GET', '/not-a-daemon-route'), res, next);
    expect(next).toHaveBeenCalledTimes(1);
    res.emit('finish');
    expect(recordRequest).not.toHaveBeenCalled();
  });

  // 【補足】複数形の `/workspaces/<id>/sessions` は、既存のルート名 'GET /workspace/:id/sessions' に
  // まとめて記録されること（ダッシュボード等の既存集計と互換性を保つため）。
  it('maps plural workspace session listing to the existing route label', () => {
    const recordRequest = vi.fn();
    const mw = daemonTelemetryMiddleware(() => '/ws', recordRequest);
    const res = mockRes(200);

    mw(
      mockReq('GET', '/workspaces/ws-secondary/sessions'),
      res,
      vi.fn() as unknown as NextFunction,
    );
    res.emit('finish');

    expect(recordRequest).toHaveBeenCalledTimes(1);
    expect(coreMocks.withDaemonRequestSpan).toHaveBeenCalledWith(
      expect.objectContaining({
        method: 'GET',
        route: 'GET /workspace/:id/sessions',
      }),
      expect.any(Function),
    );
  });

  // 【補足】ワークスペース単位の live-state ルートは、ID を含まない専用ラベルに変換されること
  // （低カーディナリティ＝ラベルの種類数を抑えてメトリクスの爆発を防ぐ）。
  it('maps the workspace live-state route to its own low-cardinality label', () => {
    expect(
      resolveDaemonTelemetryRoute(
        mockReq('GET', '/workspaces/ws-secondary/sessions/live-state'),
      ),
    ).toEqual({ route: 'GET /workspaces/:workspace/sessions/live-state' });
  });

  // 【補足】セッションを含まない言語設定ルート（単数・ワークスペース付き）のラベル変換。
  it('maps the sessionless language route', () => {
    expect(resolveDaemonTelemetryRoute(mockReq('POST', '/language'))).toEqual({
      route: 'POST /language',
    });
    expect(
      resolveDaemonTelemetryRoute(
        mockReq('POST', '/workspaces/ws-secondary/language'),
      ),
    ).toEqual({
      route: 'POST /workspaces/:workspace/language',
    });
  });

  // 【補足】セッションの成果物ライブラリ API（一覧取得・削除）がワークスペース付きのラベルになり、
  // パーセントエンコードされたセッション ID（session%2F1）がデコードされて帰属されること。
  // it.each は同じテストを表の各行（%s に値を埋め込む）について実行するパラメータ化テスト。
  it.each([
    [
      'GET',
      '/workspaces/ws/session/session%2F1/artifact-library',
      'GET /workspaces/:workspace/session/:id/artifact-library',
    ],
    [
      'DELETE',
      '/workspaces/ws/session/session%2F1/artifact-library/artifact-1',
      'DELETE /workspaces/:workspace/session/:id/artifact-library/:artifactId',
    ],
  ])('attributes %s artifact library requests', (method, path, route) => {
    expect(resolveDaemonTelemetryRoute(mockReq(method, path))).toEqual({
      route,
      sessionId: 'session/1',
    });
  });

  // 【補足】ワークスペース全体の成果物ライブラリ API（一覧・検索・削除）のラベル変換。
  it.each([
    ['GET', ''],
    ['POST', '/query'],
    ['POST', '/delete'],
  ])('attributes %s workspace artifact library%s', (method, suffix) => {
    expect(
      resolveDaemonTelemetryRoute(
        mockReq(method, `/workspaces/ws/artifact-library${suffix}`),
      ),
    ).toEqual({
      route: `${method} /workspaces/:workspace/artifact-library${suffix}`,
    });
  });

  // 【補足】トランスクリプト読み取りが、対象ワークスペース（ハッシュ化）とデコード済みセッション ID に帰属されること。
  it('attributes workspace transcript reads to the target workspace and session', () => {
    const mw = daemonTelemetryMiddleware(() => '/workspace/secondary');
    const res = mockRes(200);

    mw(
      mockReq('GET', '/workspaces/ws-secondary/session/session%2F1/transcript'),
      res,
      vi.fn() as unknown as NextFunction,
    );
    res.emit('finish');

    expect(coreMocks.withDaemonRequestSpan).toHaveBeenCalledWith(
      expect.objectContaining({
        method: 'GET',
        route: 'GET /workspaces/:workspace/session/:id/transcript',
        sessionId: 'session/1',
        workspaceHash: 'hash:/workspace/secondary',
      }),
      expect.any(Function),
    );
  });

  // 【補足】ターン索引（turn-index）読み取りも同様に、対象ワークスペースとセッションに帰属されること。
  it('attributes workspace turn-index reads to the target workspace and session', () => {
    const mw = daemonTelemetryMiddleware(() => '/workspace/secondary');
    const res = mockRes(200);

    mw(
      mockReq('GET', '/workspaces/ws-secondary/session/session%2F1/turn-index'),
      res,
      vi.fn() as unknown as NextFunction,
    );
    res.emit('finish');

    expect(coreMocks.withDaemonRequestSpan).toHaveBeenCalledWith(
      expect.objectContaining({
        method: 'GET',
        route: 'GET /workspaces/:workspace/session/:id/turn-index',
        sessionId: 'session/1',
        workspaceHash: 'hash:/workspace/secondary',
      }),
      expect.any(Function),
    );
  });

  // 【補足】フック一覧ページの読み取りで、プロンプト ID は :promptId に置き換えられ、セッション ID はデコードされること。
  it('attributes Hook-page reads to a stable workspace route and decoded session', () => {
    expect(
      resolveDaemonTelemetryRoute(
        mockReq(
          'GET',
          '/workspaces/ws/session/session%2F1/turns/session%23%23%23%23%23%23%23%231/hooks',
        ),
      ),
    ).toEqual({
      route: 'GET /workspaces/:workspace/session/:id/turns/:promptId/hooks',
      sessionId: 'session/1',
    });
  });

  // 【補足】ツール呼び出し一覧の読み取りのラベル変換とセッション ID のデコード。
  it('attributes tool-call reads to a stable workspace route and decoded session', () => {
    expect(
      resolveDaemonTelemetryRoute(
        mockReq('GET', '/workspaces/ws/session/session%2F1/tool-calls'),
      ),
    ).toEqual({
      route: 'GET /workspaces/:workspace/session/:id/tool-calls',
      sessionId: 'session/1',
    });
  });

  // 【補足】単数形 `/workspace/<エンコード済みパス>/session-info` は共通の session-info ルート名で記録されること。
  it('attributes workspace session-info reads to the shared session-info route', () => {
    const mw = daemonTelemetryMiddleware(() => '/ws');
    const res = mockRes(200);

    mw(
      mockReq('GET', '/workspace/%2Fwork%2Fa/session-info'),
      res,
      vi.fn() as unknown as NextFunction,
    );
    res.emit('finish');

    expect(coreMocks.withDaemonRequestSpan).toHaveBeenCalledWith(
      expect.objectContaining({
        method: 'GET',
        route: 'GET /workspace/:id/session-info',
      }),
      expect.any(Function),
    );
  });

  // 【補足】複数形 `/workspaces/<id>/session-info` も同じ共通ルート名に集約されること。
  it('attributes plural workspace session-info reads to the shared session-info route', () => {
    const mw = daemonTelemetryMiddleware(() => '/workspace/secondary');
    const res = mockRes(200);

    mw(
      mockReq('GET', '/workspaces/ws-secondary/session-info'),
      res,
      vi.fn() as unknown as NextFunction,
    );
    res.emit('finish');

    expect(coreMocks.withDaemonRequestSpan).toHaveBeenCalledWith(
      expect.objectContaining({
        method: 'GET',
        route: 'GET /workspace/:id/session-info',
      }),
      expect.any(Function),
    );
  });

  // 【補足】セッションのエクスポートが、対象ワークスペースとセッションに帰属されること。
  it('attributes workspace exports to the target workspace and session', () => {
    const mw = daemonTelemetryMiddleware(() => '/workspace/secondary');
    const res = mockRes(200);

    mw(
      mockReq('GET', '/workspaces/ws-secondary/session/session%2F1/export'),
      res,
      vi.fn() as unknown as NextFunction,
    );
    res.emit('finish');

    expect(coreMocks.withDaemonRequestSpan).toHaveBeenCalledWith(
      expect.objectContaining({
        method: 'GET',
        route: 'GET /workspaces/:workspace/session/:id/export',
        sessionId: 'session/1',
        workspaceHash: 'hash:/workspace/secondary',
      }),
      expect.any(Function),
    );
  });

  // 【補足】アーカイブ済みセッションのエクスポートも同様に帰属されること。
  it('attributes archived workspace exports to the target workspace and session', () => {
    const mw = daemonTelemetryMiddleware(() => '/workspace/secondary');
    const res = mockRes(200);

    mw(
      mockReq(
        'GET',
        '/workspaces/ws-secondary/session/session%2F1/archive/export',
      ),
      res,
      vi.fn() as unknown as NextFunction,
    );
    res.emit('finish');

    expect(coreMocks.withDaemonRequestSpan).toHaveBeenCalledWith(
      expect.objectContaining({
        method: 'GET',
        route: 'GET /workspaces/:workspace/session/:id/archive/export',
        sessionId: 'session/1',
        workspaceHash: 'hash:/workspace/secondary',
      }),
      expect.any(Function),
    );
  });

  // 【補足】旧来の `/session/:id/...` ルートは、ミドルウェア時点ではどのワークスペースのセッションか分からない
  // （handler_resolved）。そのためスパン作成時にはワークスペースハッシュを付けず、ハンドラーが
  // setDaemonTelemetryWorkspace() で実際のランタイム（ここでは secondary）を設定した後、完了時にスパン属性として
  // 付与されること。プライマリワークスペースに誤って帰属させないための仕組み。
  it('defers singular owner-routed workspace attribution until the handler selects a runtime', () => {
    const mw = daemonTelemetryMiddleware(() => '/workspace/primary');

    for (const [method, path, route] of [
      [
        'GET',
        '/session/secondary-session/artifacts/saved-version/content',
        'GET /session/:id/artifacts/:artifactId/content',
      ],
      [
        'GET',
        '/session/secondary-session/rewind/snapshots',
        'GET /session/:id/rewind/snapshots',
      ],
      ['POST', '/session/secondary-session/rewind', 'POST /session/:id/rewind'],
      ['POST', '/session/secondary-session/shell', 'POST /session/:id/shell'],
    ] as const) {
      const res = mockRes(200);
      mw(mockReq(method, path), res, vi.fn() as unknown as NextFunction);
      expect(coreMocks.withDaemonRequestSpan).toHaveBeenLastCalledWith(
        expect.not.objectContaining({ workspaceHash: expect.anything() }),
        expect.any(Function),
      );
      setDaemonTelemetryWorkspace(res, '/workspace/secondary');
      res.emit('finish');
      expect(coreMocks.withDaemonRequestSpan).toHaveBeenLastCalledWith(
        expect.objectContaining({
          method,
          route,
          sessionId: 'secondary-session',
        }),
        expect.any(Function),
      );
      expect(coreMocks.spanSetAttribute).toHaveBeenLastCalledWith(
        'qwen-code.workspace.hash',
        'hash:/workspace/secondary',
      );
    }
  });

  // 【補足】スパンに付けるセッション ID はパーセントデコード済みであること。
  it('decodes session ids before span attribution', () => {
    const mw = daemonTelemetryMiddleware(() => '/workspace/primary');
    const res = mockRes(200);

    mw(
      mockReq('POST', '/session/secondary%2Fsession/rewind'),
      res,
      vi.fn() as unknown as NextFunction,
    );
    res.emit('finish');

    expect(coreMocks.withDaemonRequestSpan).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 'secondary/session' }),
      expect.any(Function),
    );
  });

  // 【補足】不正なパーセントエンコード（bad%ZZ）でも例外を出さず、元の文字列のまま帰属させること。
  it('keeps malformed session id encodings without throwing', () => {
    const mw = daemonTelemetryMiddleware(() => '/workspace/primary');
    const res = mockRes(200);

    expect(() => {
      mw(
        mockReq('POST', '/session/bad%ZZ/rewind'),
        res,
        vi.fn() as unknown as NextFunction,
      );
    }).not.toThrow();
    res.emit('finish');

    expect(coreMocks.withDaemonRequestSpan).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 'bad%ZZ' }),
      expect.any(Function),
    );
  });

  // 【補足】複数形ワークスペースのエージェント管理 API が、単数形の既存ラベル（:agentType 付き）に正規化されること。
  it('normalizes plural workspace agent routes to stable route labels', () => {
    const mw = daemonTelemetryMiddleware(() => '/ws');
    for (const [method, path, route] of [
      ['GET', '/workspaces/ws-secondary/agents', 'GET /workspace/agents'],
      [
        'GET',
        '/workspaces/ws-secondary/agents/reviewer',
        'GET /workspace/agents/:agentType',
      ],
      ['POST', '/workspaces/ws-secondary/agents', 'POST /workspace/agents'],
      [
        'POST',
        '/workspaces/ws-secondary/agents/reviewer',
        'POST /workspace/agents/:agentType',
      ],
      [
        'DELETE',
        '/workspaces/ws-secondary/agents/reviewer',
        'DELETE /workspace/agents/:agentType',
      ],
    ] as const) {
      const res = mockRes(200);
      mw(mockReq(method, path), res, vi.fn() as unknown as NextFunction);
      res.emit('finish');
      expect(coreMocks.withDaemonRequestSpan).toHaveBeenLastCalledWith(
        expect.objectContaining({ method, route }),
        expect.any(Function),
      );
    }
  });

  // 【補足】ファイルのアップロード／削除 API のラベル正規化。
  it.each(['upload', 'delete'])(
    'normalizes the plural workspace %s route to a stable route label',
    (operation) => {
      const mw = daemonTelemetryMiddleware(() => '/ws');
      const res = mockRes(200);
      mw(
        mockReq('POST', `/workspaces/ws-secondary/file/${operation}`),
        res,
        vi.fn() as unknown as NextFunction,
      );
      res.emit('finish');
      expect(coreMocks.withDaemonRequestSpan).toHaveBeenLastCalledWith(
        expect.objectContaining({
          method: 'POST',
          route: `POST /workspace/file/${operation}`,
        }),
        expect.any(Function),
      );
    },
  );

  // 【補足】音声関連 API が正規化されたラベルで、選択されたワークスペースに帰属されること。
  it('attributes plural workspace voice requests to the selected workspace', () => {
    const mw = daemonTelemetryMiddleware(() => '/workspace/secondary');
    for (const [method, path, route] of [
      ['GET', '/workspaces/ws-secondary/voice', 'GET /workspace/voice'],
      ['POST', '/workspaces/ws-secondary/voice', 'POST /workspace/voice'],
      [
        'POST',
        '/workspaces/ws-secondary/voice/transcribe',
        'POST /workspace/voice/transcribe',
      ],
    ] as const) {
      const res = mockRes(200);
      mw(mockReq(method, path), res, vi.fn() as unknown as NextFunction);
      res.emit('finish');

      expect(coreMocks.withDaemonRequestSpan).toHaveBeenLastCalledWith(
        expect.objectContaining({
          method,
          route,
          workspaceHash: 'hash:/workspace/secondary',
        }),
        expect.any(Function),
      );
    }
  });

  // 【補足】ダッシュボード自身のステータスポーリングは recordRequest（ダッシュボード用のメトリクスリング）からは
  // 除外するが、OTel のメトリクス（recordDaemonHttpRequest）には記録すること。
  it('excludes the dashboard status poll (GET /daemon/status) from recordRequest', () => {
    const recordRequest = vi.fn();
    const mw = daemonTelemetryMiddleware(() => '/ws', recordRequest);
    const res = mockRes(200);
    // GET /daemon/status IS a matched telemetry route, but the metrics ring must
    // not count the dashboard's own 5s poll as request traffic.
    // GET /daemon/status はテレメトリ対象のルートだが、メトリクスリングはダッシュボード自身の
    // 5 秒ごとのポーリングをリクエストトラフィックとして数えてはならない。
    mw(
      mockReq('GET', '/daemon/status'),
      res,
      vi.fn() as unknown as NextFunction,
    );
    res.emit('finish');
    expect(recordRequest).not.toHaveBeenCalled();
    expect(coreMocks.recordDaemonHttpRequest).toHaveBeenCalledTimes(1);
  });

  // 【補足】セッションのハートビートも同様に、OTel には記録するがメトリクスリングからは除外すること。
  it('keeps heartbeat in OTel HTTP metrics but excludes it from the metrics ring', () => {
    const recordRequest = vi.fn();
    const mw = daemonTelemetryMiddleware(() => '/ws', recordRequest);
    const res = mockRes(200);

    mw(
      mockReq('POST', '/session/abc/heartbeat'),
      res,
      vi.fn() as unknown as NextFunction,
    );
    setDaemonTelemetryWorkspace(res, '/ws');
    res.emit('finish');

    expect(coreMocks.recordDaemonHttpRequest).toHaveBeenCalledWith(
      expect.any(Number),
      'POST /session/:id/heartbeat',
      200,
      undefined,
    );
    expect(recordRequest).not.toHaveBeenCalled();
  });

  // 【補足】成功した SSE（Server-Sent Events）接続 GET /session/:id/events は長時間つながり続けるため、
  // その接続時間をリクエストのレイテンシとして記録しないこと（レスポンスのステータス記録だけは行う）。
  it('does not record successful SSE connection lifetime as HTTP request latency', () => {
    const recordRequest = vi.fn();
    const mw = daemonTelemetryMiddleware(() => '/ws', recordRequest);
    const res = mockRes(200);

    mw(
      mockReq('GET', '/session/abc/events'),
      res,
      vi.fn() as unknown as NextFunction,
    );
    setDaemonTelemetryWorkspace(res, '/ws');
    res.emit('close');

    expect(coreMocks.recordDaemonHttpResponse).toHaveBeenCalledTimes(1);
    expect(coreMocks.recordDaemonHttpRequest).not.toHaveBeenCalled();
    expect(recordRequest).not.toHaveBeenCalled();
  });

  // 【補足】1 リクエスト内で完結する生成ストリーム（POST /session/:id/generate）は、SSE 形式でも
  // 通常のリクエストとしてレイテンシを記録すること（除外対象は events ルートだけ）。
  it('records request-scoped generation SSE duration as ordinary HTTP latency', () => {
    const recordRequest = vi.fn();
    const mw = daemonTelemetryMiddleware(() => '/ws', recordRequest);
    const res = mockRes(200);

    mw(
      mockReq('POST', '/session/abc/generate'),
      res,
      vi.fn() as unknown as NextFunction,
    );
    setDaemonTelemetryWorkspace(res, '/ws');
    res.emit('finish');

    expect(coreMocks.recordDaemonHttpRequest).toHaveBeenCalledWith(
      expect.any(Number),
      'POST /session/:id/generate',
      200,
      undefined,
    );
    expect(recordRequest).toHaveBeenCalledWith(expect.any(Number), 200);
  });

  // 【補足】ステータス 200 でも、ヘッダー送信前（headersSent=false）に閉じた SSE リクエストは「成功した SSE 接続」
  // ではないので、通常のリクエストとして記録すること。
  it('counts a 200 SSE request that closes before response headers are sent', () => {
    const recordRequest = vi.fn();
    const mw = daemonTelemetryMiddleware(() => '/ws', recordRequest);
    const res = mockRes(200);
    (res as unknown as { headersSent: boolean }).headersSent = false;

    mw(
      mockReq('GET', '/session/abc/events'),
      res,
      vi.fn() as unknown as NextFunction,
    );
    res.emit('close');

    expect(coreMocks.recordDaemonHttpRequest).toHaveBeenCalledWith(
      expect.any(Number),
      'GET /session/:id/events',
      200,
      undefined,
    );
    expect(recordRequest).toHaveBeenCalledWith(expect.any(Number), 200);
  });

  // 【補足】SSE のハンドシェイクがエラー（400/404/429/500）で終わった場合は、通常のリクエストとして記録すること。
  it.each([400, 404, 429, 500])(
    'records an SSE handshake failure with status %s as an ordinary request',
    (statusCode) => {
      const recordRequest = vi.fn();
      const mw = daemonTelemetryMiddleware(() => '/ws', recordRequest);
      const res = mockRes(statusCode);

      mw(
        mockReq('GET', '/session/abc/events'),
        res,
        vi.fn() as unknown as NextFunction,
      );
      res.emit('finish');

      expect(coreMocks.recordDaemonHttpRequest).toHaveBeenCalledWith(
        expect.any(Number),
        'GET /session/:id/events',
        statusCode,
        undefined,
      );
      expect(recordRequest).toHaveBeenCalledWith(
        expect.any(Number),
        statusCode,
      );
    },
  );

  // 【補足】recordRequest を省略しても（`recordRequest?.(...)` のオプショナルチェーン経路）例外にならないこと。
  it('is a silent no-op when recordRequest is omitted (the optional-chaining path)', () => {
    const mw = daemonTelemetryMiddleware(() => '/ws');
    const res = mockRes(200);
    expect(() => {
      mw(
        mockReq('GET', '/session/abc/artifacts'),
        res,
        vi.fn() as unknown as NextFunction,
      );
      res.emit('finish');
    }).not.toThrow();
  });

  // 【補足】テレメトリ無効でスパンが作られない（span=undefined）場合も正常に完了し、使われないワークスペースの
  // ハッシュ計算は行わず、メトリクスとダッシュボードへの記録は行うこと。
  it('settles normally when telemetry is disabled and no span is created', () => {
    const recordRequest = vi.fn();
    coreMocks.withDaemonRequestSpan.mockImplementationOnce(
      (_attrs: unknown, fn: (span: unknown) => Promise<void>) => fn(undefined),
    );
    const mw = daemonTelemetryMiddleware(
      () => '/workspace/primary',
      recordRequest,
    );
    const res = mockRes(200);

    mw(
      mockReq('POST', '/session/abc/prompt'),
      res,
      vi.fn() as unknown as NextFunction,
    );
    setDaemonTelemetryWorkspace(res, '/workspace/secondary');
    expect(() => res.emit('finish')).not.toThrow();

    expect(coreMocks.hashDaemonWorkspace).not.toHaveBeenCalled();
    expect(coreMocks.recordDaemonHttpResponse).toHaveBeenCalledWith(
      undefined,
      200,
    );
    expect(coreMocks.recordDaemonHttpRequest).toHaveBeenCalledTimes(1);
    expect(recordRequest).toHaveBeenCalledTimes(1);
  });

  // 【補足】ワークスペースハッシュはリクエストごとに解決すること（ミドルウェア生成時のプライマリを
  // クロージャで固定してしまわない）。2 つのリクエストがそれぞれ別のワークスペースに帰属される。
  it('resolves workspace hash per request instead of closing over the primary workspace', () => {
    const mw = daemonTelemetryMiddleware(() => '/workspace/primary');
    const firstRes = mockRes(200);

    mw(
      mockReq('POST', '/session'),
      firstRes,
      vi.fn() as unknown as NextFunction,
    );
    setDaemonTelemetryWorkspace(firstRes, '/workspace/one');
    firstRes.emit('finish');

    const secondRes = mockRes(200);
    mw(
      mockReq('POST', '/session/abc/prompt'),
      secondRes,
      vi.fn() as unknown as NextFunction,
    );
    setDaemonTelemetryWorkspace(secondRes, '/workspace/two');
    secondRes.emit('finish');

    expect(coreMocks.hashDaemonWorkspace).toHaveBeenNthCalledWith(
      1,
      '/workspace/one',
    );
    expect(coreMocks.hashDaemonWorkspace).toHaveBeenNthCalledWith(
      2,
      '/workspace/two',
    );
    expect(coreMocks.spanSetAttribute).toHaveBeenNthCalledWith(
      1,
      'qwen-code.workspace.hash',
      'hash:/workspace/one',
    );
    expect(coreMocks.spanSetAttribute).toHaveBeenNthCalledWith(
      2,
      'qwen-code.workspace.hash',
      'hash:/workspace/two',
    );
  });

  // 【補足】同じ cwd のハッシュはメモ化（キャッシュ）され、hashDaemonWorkspace は 1 回しか呼ばれないこと。
  it('memoizes workspace hashes by resolved workspace cwd', () => {
    const mw = daemonTelemetryMiddleware(() => '/workspace/one');
    const firstRes = mockRes(200);
    const secondRes = mockRes(200);

    mw(
      mockReq('POST', '/session'),
      firstRes,
      vi.fn() as unknown as NextFunction,
    );
    setDaemonTelemetryWorkspace(firstRes, '/workspace/one');
    firstRes.emit('finish');
    mw(
      mockReq('POST', '/session/abc/prompt'),
      secondRes,
      vi.fn() as unknown as NextFunction,
    );
    setDaemonTelemetryWorkspace(secondRes, '/workspace/one');
    secondRes.emit('finish');

    expect(coreMocks.hashDaemonWorkspace).toHaveBeenCalledTimes(1);
    expect(coreMocks.hashDaemonWorkspace).toHaveBeenCalledWith(
      '/workspace/one',
    );
  });

  // 【補足】ハンドラーが設定したワークスペースは、そのランタイムがレスポンス完了前に削除されても、
  // 設定時の cwd でスパン属性が付くこと（完了時にランタイムを引き直したりプライマリに戻したりしない）。
  it('settles a published workspace after its runtime is removed', () => {
    const resolveWorkspaceCwd = vi.fn(() => '/workspace/primary');
    const mw = daemonTelemetryMiddleware(resolveWorkspaceCwd);
    const runtimes = new Map([
      ['secondary', { workspaceCwd: '/workspace/secondary' }],
    ]);
    const runtime = runtimes.get('secondary')!;
    const res = mockRes(200);

    mw(
      mockReq('POST', '/session/abc/prompt'),
      res,
      vi.fn() as unknown as NextFunction,
    );
    setDaemonTelemetryWorkspace(res, runtime.workspaceCwd);
    runtimes.delete('secondary');
    res.emit('finish');

    expect(resolveWorkspaceCwd).not.toHaveBeenCalled();
    expect(coreMocks.spanSetAttribute).toHaveBeenCalledWith(
      'qwen-code.workspace.hash',
      'hash:/workspace/secondary',
    );
  });

  // 【補足】setDaemonTelemetryWorkspace() は最初の設定だけが有効（first-selection-wins）で、完了後は
  // コンテキストが削除されるため、それ以降の設定は無視されること。
  it('uses first-selection-wins and clears deferred context after settlement', () => {
    const mw = daemonTelemetryMiddleware(() => '/workspace/primary');
    const res = mockRes(200);
    mw(
      mockReq('POST', '/session/abc/prompt'),
      res,
      vi.fn() as unknown as NextFunction,
    );

    setDaemonTelemetryWorkspace(res, '/workspace/first');
    setDaemonTelemetryWorkspace(res, '/workspace/first');
    setDaemonTelemetryWorkspace(res, '/workspace/second');
    res.emit('finish');
    setDaemonTelemetryWorkspace(res, '/workspace/after-finish');

    expect(coreMocks.spanSetAttribute).toHaveBeenCalledTimes(1);
    expect(coreMocks.spanSetAttribute).toHaveBeenCalledWith(
      'qwen-code.workspace.hash',
      'hash:/workspace/first',
    );
  });

  // 【補足】複数セッションをまとめて扱う batch カタログ API は、末尾スラッシュや大文字小文字の違いがあっても
  // 同じルート名になり、プライマリワークスペースに帰属させない（ハンドラーが解決する）こと。
  it.each(['/sessions/catalog', '/sessions/catalog/', '/SESSIONS/CATALOG'])(
    'records batch catalog metrics without attributing %s to primary',
    (path) => {
      const resolveWorkspaceCwd = vi.fn(() => '/workspace/primary');
      const recordRequest = vi.fn();
      const res = mockRes(200);
      const req = mockReq('POST', path);
      expect(resolveDaemonTelemetryRoute(req)).toEqual({
        route: 'POST /sessions/catalog',
        attribution: 'handler_resolved',
      });

      daemonTelemetryMiddleware(resolveWorkspaceCwd, recordRequest)(
        req,
        res,
        vi.fn() as unknown as NextFunction,
      );
      res.emit('finish');

      expect(recordRequest).toHaveBeenCalledWith(expect.any(Number), 200);
      expect(coreMocks.recordDaemonHttpRequest).toHaveBeenCalledWith(
        expect.any(Number),
        'POST /sessions/catalog',
        200,
        undefined,
      );
      expect(resolveWorkspaceCwd).not.toHaveBeenCalled();
      expect(coreMocks.hashDaemonWorkspace).not.toHaveBeenCalled();
      expect(coreMocks.spanSetAttribute).not.toHaveBeenCalled();
    },
  );

  // 【補足】batch live-state API も同様に、表記ゆれを吸収し、ミドルウェア時点でワークスペースを解決しないこと。
  it.each([
    '/sessions/live-state',
    '/sessions/live-state/',
    '/SESSIONS/LIVE-STATE',
  ])('labels batch live-state without attributing %s to primary', (path) => {
    const resolveWorkspaceCwd = vi.fn(() => '/workspace/primary');
    const req = mockReq('POST', path);
    expect(resolveDaemonTelemetryRoute(req)).toEqual({
      route: 'POST /sessions/live-state',
      attribution: 'handler_resolved',
    });
    daemonTelemetryMiddleware(resolveWorkspaceCwd)(
      req,
      mockRes(200),
      vi.fn() as unknown as NextFunction,
    );
    expect(resolveWorkspaceCwd).not.toHaveBeenCalled();
  });

  // 【補足】ハンドラーがワークスペースを解決しないまま（例: セッションが見つからず 404）終わった場合は、
  // ワークスペースハッシュを付けないこと（推測でプライマリに帰属させない）。
  it('omits workspace hash when a dynamic target is never resolved', () => {
    const resolveWorkspaceCwd = vi.fn(() => '/workspace/primary');
    const mw = daemonTelemetryMiddleware(resolveWorkspaceCwd);
    const res = mockRes(404);

    mw(
      mockReq('POST', '/session/missing/prompt'),
      res,
      vi.fn() as unknown as NextFunction,
    );
    res.emit('finish');

    expect(resolveWorkspaceCwd).not.toHaveBeenCalled();
    expect(coreMocks.hashDaemonWorkspace).not.toHaveBeenCalled();
    expect(coreMocks.spanSetAttribute).not.toHaveBeenCalled();
  });

  // 【補足】ミドルウェア時点でワークスペースを解決する関数が例外を投げても、リクエスト処理と記録には影響しないこと。
  it('keeps pre-resolved resolver failures from affecting request settlement', () => {
    const recordRequest = vi.fn();
    const next = vi.fn() as unknown as NextFunction;
    const mw = daemonTelemetryMiddleware(() => {
      throw new Error('resolver failed');
    }, recordRequest);
    const res = mockRes(200);

    expect(() => mw(mockReq('GET', '/daemon/status'), res, next)).not.toThrow();
    res.emit('finish');

    expect(next).toHaveBeenCalledTimes(1);
    expect(coreMocks.withDaemonRequestSpan).toHaveBeenCalledWith(
      expect.not.objectContaining({ workspaceHash: expect.anything() }),
      expect.any(Function),
    );
    expect(coreMocks.recordDaemonHttpRequest).toHaveBeenCalledTimes(1);
  });

  // 【補足】完了時のハッシュ計算やスパン属性の設定が失敗しても、メトリクス記録は 2 件とも行われること。
  it('keeps late hash and span attribute failures from affecting metrics', () => {
    const recordRequest = vi.fn();
    const mw = daemonTelemetryMiddleware(
      () => '/workspace/primary',
      recordRequest,
    );
    const hashFailureRes = mockRes(200);
    coreMocks.hashDaemonWorkspace.mockImplementationOnce(() => {
      throw new Error('hash failed');
    });

    mw(
      mockReq('POST', '/session/abc/prompt'),
      hashFailureRes,
      vi.fn() as unknown as NextFunction,
    );
    setDaemonTelemetryWorkspace(hashFailureRes, '/workspace/secondary');
    expect(() => hashFailureRes.emit('finish')).not.toThrow();

    const attributeFailureRes = mockRes(200);
    coreMocks.spanSetAttribute.mockImplementationOnce(() => {
      throw new Error('attribute failed');
    });
    mw(
      mockReq('POST', '/session/def/prompt'),
      attributeFailureRes,
      vi.fn() as unknown as NextFunction,
    );
    setDaemonTelemetryWorkspace(attributeFailureRes, '/workspace/secondary');
    expect(() => attributeFailureRes.emit('finish')).not.toThrow();

    expect(coreMocks.recordDaemonHttpRequest).toHaveBeenCalledTimes(2);
    expect(recordRequest).toHaveBeenCalledTimes(2);
  });

  // 【補足】ミドルウェアを通っていない（コンテキストが無い）レスポンスに setDaemonTelemetryWorkspace() を
  // 呼んでも、例外にならず何もしないこと。
  it('is a safe no-op when workspace selection is published without middleware context', () => {
    const res = mockRes(200);
    expect(() =>
      setDaemonTelemetryWorkspace(res, '/workspace/secondary'),
    ).not.toThrow();
    expect(coreMocks.spanSetAttribute).not.toHaveBeenCalled();
  });

  // 【補足】Object.preventExtensions() でプロパティ追加を禁止した Response（コンテキストを保存できない）でも、
  // リクエストは続行され、メトリクスは記録されること（属性付与だけが諦められる）。
  it('continues a dynamic request when its Response cannot store telemetry context', () => {
    const next = vi.fn() as unknown as NextFunction;
    const mw = daemonTelemetryMiddleware(() => '/workspace/primary');
    const res = Object.preventExtensions(mockRes(200));

    expect(() =>
      mw(mockReq('POST', '/session/abc/prompt'), res, next),
    ).not.toThrow();
    expect(() =>
      setDaemonTelemetryWorkspace(res, '/workspace/secondary'),
    ).not.toThrow();
    res.emit('finish');

    expect(next).toHaveBeenCalledTimes(1);
    expect(coreMocks.spanSetAttribute).not.toHaveBeenCalled();
    expect(coreMocks.recordDaemonHttpRequest).toHaveBeenCalledTimes(1);
  });
});

describe('legacy session telemetry route catalog', () => {
  // MCP App calls, attachment uploads, the batch live-state snapshot, Mod rows,
  // restart recovery snapshots, shell runtime, worktree, message group, and
  // Generated UI state and retirement routes resolve ownership in the handler,
  // preserving the two pre-resolved routes.
  //
  // 日本語
  // MCP App 呼び出し、添付ファイルのアップロード、batch の live-state スナップショット、Mod 行、再起動からの
  // 復旧スナップショット、シェルランタイム、worktree、メッセージグループ、Generated UI の状態、退役（retirement）
  // の各ルートはハンドラー内で所有ワークスペースを解決し、事前解決（pre_resolved）のルートは 2 つだけに保たれている。
  // 【補足】旧来ルート一覧の件数（99、重複なし）と帰属方式の内訳（handler_resolved 97 / pre_resolved 2）を固定する。
  // ルート追加時に帰属方式を意図的に選んだかをレビューで確認させるための「監査済み」の数値。
  // また各エントリの route がメソッドとパスから機械的に作られていることも確認する。
  it('contains 99 unique routes with the audited 97/2 attribution split', () => {
    const keys = legacySessionTelemetryRoutes.map(
      ({ method, path }) => `${method} ${path}`,
    );
    expect(keys).toHaveLength(99);
    expect(new Set(keys).size).toBe(99);
    expect(
      legacySessionTelemetryRoutes.filter(
        ({ attribution }) => attribution === 'handler_resolved',
      ),
    ).toHaveLength(97);
    expect(
      legacySessionTelemetryRoutes.filter(
        ({ attribution }) => attribution === 'pre_resolved',
      ),
    ).toHaveLength(2);
    expect(
      legacySessionTelemetryRoutes
        .filter(({ attribution }) => attribution === 'pre_resolved')
        .map(({ method, path }) => `${method} ${path}`)
        .sort(),
    ).toEqual(
      ['POST /permission/:requestId', 'POST /session/:id/a2ui-action'].sort(),
    );
    for (const entry of legacySessionTelemetryRoutes) {
      expect(entry.route).toBe(`${entry.method} ${entry.path}`);
    }
  });

  // 【補足】一覧の全エントリについて、パラメータ（:id 等）にダミー値を入れた実パスを作り、
  // resolveDaemonTelemetryRoute() が宣言どおりのルート名・帰属方式・セッション ID・権限リクエスト ID を返すこと。
  it('matches every catalog entry with its declared canonical attribution', () => {
    for (const entry of legacySessionTelemetryRoutes) {
      const path = entry.path.replace(
        /:([A-Za-z][A-Za-z0-9_]*)/g,
        (_match, name: string) => {
          if (name === 'id') return 'session-1';
          if (name === 'requestId') return 'request-1';
          return `${name}-1`;
        },
      );

      expect(resolveDaemonTelemetryRoute(mockReq(entry.method, path))).toEqual({
        route: entry.route,
        attribution: entry.attribution,
        ...(entry.path.includes('/:id') ? { sessionId: 'session-1' } : {}),
        ...(entry.path.endsWith('/permission/:requestId')
          ? { permissionRequestId: 'request-1' }
          : {}),
      });
    }
  });

  // 【補足】パス照合の正規化規則: 大文字小文字と末尾スラッシュは無視、セッション ID は 1 回だけデコード
  // （%252F → %2F。二重デコードしない）、UTF-8 の多バイト文字もデコード、不正なエンコードはそのまま残す。
  it.each([
    ['POST', '/SeSsIoN/abc/PrOmPt/', 'POST /session/:id/prompt', 'abc'],
    [
      'POST',
      '/session/session%2Fchild/prompt',
      'POST /session/:id/prompt',
      'session/child',
    ],
    [
      'POST',
      '/session/session%252Fchild/prompt',
      'POST /session/:id/prompt',
      'session%2Fchild',
    ],
    [
      'GET',
      '/session/%E4%BD%A0%E5%A5%BD/status',
      'GET /session/:id/status',
      '你好',
    ],
    ['POST', '/session/bad%ZZ/rewind', 'POST /session/:id/rewind', 'bad%ZZ'],
  ])(
    'matches %s %s with a canonical label',
    (method, path, route, sessionId) => {
      expect(resolveDaemonTelemetryRoute(mockReq(method, path))).toMatchObject({
        route,
        sessionId,
      });
    },
  );

  // 【補足】BTW（by the way＝割り込み質問）ストリームの取り消しルートの :requestId を、権限リクエスト ID と
  // 誤認してスパン属性 permissionRequestId に入れないこと。
  it('does not label a BTW cancellation request as a permission request', () => {
    const route = resolveDaemonTelemetryRoute(
      mockReq('DELETE', '/session/session-1/btw/stream/btw-123'),
    );
    expect(route).toEqual({
      route: 'DELETE /session/:id/btw/stream/:requestId',
      attribution: 'handler_resolved',
      sessionId: 'session-1',
    });
    expect(route).not.toHaveProperty('permissionRequestId');
  });

  // 【補足】権限リクエスト ID は、セグメント単位で照合した後にデコードし、さらに形式（CLIENT_ID_RE と長さ上限）を
  // 検証すること。デコード後に `/` を含むもの、不正なエンコード、長すぎるものは属性に含めない。
  it('decodes and validates permission request ids after segment matching', () => {
    expect(
      resolveDaemonTelemetryRoute(
        mockReq('POST', '/session/abc/permission/%72eq-1'),
      ),
    ).toMatchObject({
      route: 'POST /session/:id/permission/:requestId',
      sessionId: 'abc',
      permissionRequestId: 'req-1',
    });
    expect(
      resolveDaemonTelemetryRoute(
        mockReq('POST', '/session/abc/permission/req%2F1'),
      ),
    ).not.toHaveProperty('permissionRequestId');
    expect(
      resolveDaemonTelemetryRoute(mockReq('POST', '/permission/bad%ZZ')),
    ).not.toHaveProperty('permissionRequestId');
    expect(
      resolveDaemonTelemetryRoute(
        mockReq('POST', `/permission/${'a'.repeat(MAX_CLIENT_ID_LENGTH + 1)}`),
      ),
    ).not.toHaveProperty('permissionRequestId');
  });

  // 【補足】メソッド違い、余分なセグメント、空のセグメント、HEAD メソッドなどは一致させない（undefined）こと。
  it.each([
    ['GET', '/session/abc/prompt'],
    ['POST', '/session/abc/prompt/extra'],
    ['POST', '/session/abc/prompt//'],
    ['POST', '/session//prompt'],
    ['HEAD', '/session/abc/status'],
  ])('does not match the wrong method or path: %s %s', (method, path) => {
    expect(resolveDaemonTelemetryRoute(mockReq(method, path))).toBeUndefined();
  });
});

// 【補足】認証より前にマウントされ、アクセスログ用に呼び出し元のトレース ID を取得するミドルウェアのテスト。
describe('daemonInboundTraceIdCaptureMiddleware', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // 【補足】有効な traceparent からトレース ID を取り出し、レスポンスに保存（getter で読み戻せる）して next() を呼ぶこと。
  it('captures the caller trace id from a valid traceparent header', () => {
    coreMocks.extractInboundTraceId.mockReturnValueOnce('3'.repeat(32));
    const res = mockRes(200);
    const next = vi.fn() as unknown as NextFunction;

    daemonInboundTraceIdCaptureMiddleware(
      mockReq('GET', '/session/abc/prompt', {
        traceparent: `00-${'3'.repeat(32)}-${'4'.repeat(16)}-01`,
      }),
      res,
      next,
    );

    expect(coreMocks.extractInboundTraceId).toHaveBeenCalledWith({
      traceparent: `00-${'3'.repeat(32)}-${'4'.repeat(16)}-01`,
    });
    expect(getDaemonTelemetryInboundTraceId(res)).toBe('3'.repeat(32));
    expect(next).toHaveBeenCalledTimes(1);
  });

  // 【補足】解析できないヘッダーなら何も保存せず、next() は呼ぶこと。
  it('leaves the response untouched when no valid header parses', () => {
    const res = mockRes(200);
    const next = vi.fn() as unknown as NextFunction;

    daemonInboundTraceIdCaptureMiddleware(
      mockReq('GET', '/session/abc/prompt', { traceparent: 'junk-header' }),
      res,
      next,
    );

    expect(getDaemonTelemetryInboundTraceId(res)).toBeUndefined();
    expect(next).toHaveBeenCalledTimes(1);
  });

  // 【補足】抽出が例外を投げても、例外を外に出さず next() を呼ぶこと（テレメトリが本処理を妨げない）。
  it('still calls next when extraction throws', () => {
    coreMocks.extractInboundTraceId.mockImplementationOnce(() => {
      throw new Error('extract failed');
    });
    const res = mockRes(200);
    const next = vi.fn() as unknown as NextFunction;

    expect(() =>
      daemonInboundTraceIdCaptureMiddleware(
        mockReq('GET', '/anything', {}),
        res,
        next,
      ),
    ).not.toThrow();

    expect(getDaemonTelemetryInboundTraceId(res)).toBeUndefined();
    expect(next).toHaveBeenCalledTimes(1);
  });

  // 【補足】トレース ID の取得が、ワークスペース帰属のゲート（テレメトリコンテキストの存在）を開けてしまわないこと
  // （過去のバグの回帰テスト）。
  it('capturing the trace id does not open the workspace attribution gate', () => {
    // Regression: capture used to create the telemetry response context,
    // whose mere presence is the opt-in for handler-resolved workspace
    // attribution — so a caller merely sending a traceparent header changed
    // the span's workspace.hash. Capture now stores the id under its own
    // symbol, and setDaemonTelemetryWorkspace stays a no-op here.
    //
    // 日本語
    // 回帰テスト: 以前は取得処理がテレメトリのレスポンスコンテキストを作っていた。そのコンテキストが存在すること自体が
    // handler-resolved のワークスペース帰属へのオプトインなので、呼び出し元が traceparent ヘッダーを送るだけで
    // スパンの workspace.hash が変わってしまっていた。現在は取得した ID を専用の Symbol の下に保存するので、
    // ここでの setDaemonTelemetryWorkspace は何もしない。
    coreMocks.extractInboundTraceId.mockReturnValueOnce('3'.repeat(32));
    const res = mockRes(200);

    daemonInboundTraceIdCaptureMiddleware(
      mockReq('GET', '/daemon/status', {
        traceparent: `00-${'3'.repeat(32)}-${'4'.repeat(16)}-01`,
      }),
      res,
      vi.fn() as unknown as NextFunction,
    );
    daemonTelemetryMiddleware(() => '/ws')(
      mockReq('GET', '/daemon/status', {}),
      res,
      vi.fn() as unknown as NextFunction,
    );
    setDaemonTelemetryWorkspace(res, '/ws');
    res.emit('finish');

    expect(coreMocks.spanSetAttribute).not.toHaveBeenCalledWith(
      'qwen-code.workspace.hash',
      expect.anything(),
    );
  });

  // 【補足】逆に、テレメトリミドルウェアが handler_resolved ルートでコンテキストを初期化しても、
  // 取得済みのトレース ID が消えないこと（別々の Symbol に保存されているため）。
  it('keeps the captured trace id when the telemetry middleware initializes the workspace context', () => {
    coreMocks.extractInboundTraceId.mockReturnValueOnce('3'.repeat(32));
    const res = mockRes(200);

    daemonInboundTraceIdCaptureMiddleware(
      mockReq('POST', '/session', {
        traceparent: `00-${'3'.repeat(32)}-${'4'.repeat(16)}-01`,
      }),
      res,
      vi.fn() as unknown as NextFunction,
    );
    daemonTelemetryMiddleware(() => '/ws')(
      mockReq('POST', '/session', {}),
      res,
      vi.fn() as unknown as NextFunction,
    );

    // The handler_resolved branch initializes the workspace context; the
    // captured trace id lives under its own symbol and must survive.
    // handler_resolved の分岐はワークスペースコンテキストを初期化する。取得したトレース ID は専用の Symbol の下に
    // あり、消えずに残らなければならない。
    expect(getDaemonTelemetryInboundTraceId(res)).toBe('3'.repeat(32));

    res.emit('finish');
  });
});
