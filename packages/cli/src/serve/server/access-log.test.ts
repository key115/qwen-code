/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { EventEmitter } from 'node:events';
import { context, ROOT_CONTEXT } from '@opentelemetry/api';
import type { Application, RequestHandler } from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DaemonLogContext, DaemonLogger } from '../daemon-logger.js';

// 【補足】このファイルの役割: ./access-log.ts の installAccessLogMiddleware()（qwen serve デーモンの
// HTTP アクセスログ用 Express ミドルウェア。packages/cli/src/serve/server.ts から登録される）の単体テスト。
// 検証の観点:
//   - /health・heartbeat・正常終了した SSE（/events）をログから除外し、リクエスト処理（next()）は妨げない
//   - 400 未満は info、400 以上は warn。エラー時は res.locals 経由で渡されたエラーコード/理由を付ける
//   - 受信トレース ID（traceparent 由来）の付与、UTF-8 バイト数での切り詰め
//   - トークンバケットによるレート制限（通常 60 件バースト・毎秒 2 件回復、認証前の拒否は 30 件・毎秒 1 件）と
//     抑制件数の集計警告（'access logs suppressed'）、シャットダウン時の seal
// 本物の Express は使わず、app.use() に渡されたミドルウェア関数を捕まえて直接呼び出す軽量ハーネスで検証する。

// 【補足】vi.hoisted() はこのブロックを vi.mock() と同様にファイル先頭へ巻き上げて実行させる。
// vi.mock のファクトリはモジュール読み込み時に走るため、そこから参照するモック関数は
// vi.hoisted で先に作っておく必要がある（AGENTS.md の「Test gotchas」参照）。
const telemetryMocks = vi.hoisted(() => ({
  getDaemonTelemetryInboundTraceId: vi.fn((): string | undefined => undefined),
}));

// The access log reads the caller trace id through this seam; mocking it
// keeps the suite off the real telemetry module (and its core import graph).
// アクセスログは呼び出し元のトレース ID をこの差し替え口（seam）経由で読む。ここをモックすることで、
// テストスイートが本物のテレメトリモジュール（とそれが引き込む core の import グラフ）に依存しないようにする。
vi.mock('./telemetry-context.js', () => ({
  getDaemonTelemetryInboundTraceId:
    telemetryMocks.getDaemonTelemetryInboundTraceId,
}));

import {
  ACCESS_LOG_ERROR_CODE_LOCAL,
  ACCESS_LOG_ERROR_REASON_LOCAL,
  ACCESS_LOG_REJECT_LOCAL,
  installAccessLogMiddleware,
} from './access-log.js';

afterEach(() => {
  vi.restoreAllMocks();
  telemetryMocks.getDaemonTelemetryInboundTraceId.mockReset();
});

// 【補足】DaemonLogger（../daemon-logger.ts）の偽物。info/warn/error を vi.fn() にして、
// どのレベル・どのメッセージ・どのコンテキストで呼ばれたかを検証できるようにする。
// getStatus() などは型を満たすためだけのダミー値。
function fakeLogger(): DaemonLogger {
  return {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    raw: vi.fn(),
    setPort: vi.fn(),
    getLogPath: () => '',
    getDaemonId: () => 'daemon:test',
    getStatus: () => ({
      runId: '00000000000000000000000000000000',
      mode: 'stderr-only',
      health: 'ok',
      issues: [],
      droppedRecords: 0,
      droppedBytes: 0,
    }),
    flush: vi.fn(async () => {}),
    close: vi.fn(async () => {}),
  };
}

// 【補足】テスト用ハーネス。
//   - app は use() だけを持つ偽の Express Application。登録されたミドルウェアを middleware 変数に捕まえる。
//   - 時計（monotonicNow）は `() => now` を注入し、setNow() で任意の時刻に動かせる（初期値 1000ms）。
//     これでトークンの回復量や所要時間（durationMs）を決定的に制御できる。
//   - begin() は 1 リクエスト分のミドルウェア呼び出しを行い、EventEmitter 製の偽レスポンスを返す。
//     テスト側が response.emit('finish') すると、レスポンス完了としてログ処理が走る。
//   - `as never` は「どんな型にも代入可能」な never 型へのアサーションで、Request/Response の
//     完全な型を満たさない最小オブジェクトを渡すための抜け道（テスト専用の書き方）。
function harness() {
  let middleware: RequestHandler | undefined;
  const app = {
    locals: {},
    use: vi.fn((handler: RequestHandler) => {
      middleware = handler;
    }),
  } as unknown as Application;
  const logger = fakeLogger();
  let now = 1_000;
  const controller = installAccessLogMiddleware(app, logger, () => now);

  const begin = (
    input: {
      path?: string;
      method?: string;
      status?: number;
      rawHeaders?: string[];
      locals?: Record<string, unknown>;
    } = {},
  ) => {
    if (!middleware) throw new Error('Access middleware was not installed');
    const response = new EventEmitter() as EventEmitter & {
      statusCode: number;
      locals: Record<string, unknown>;
    };
    response.statusCode = input.status ?? 200;
    response.locals = input.locals ?? {};
    const next = vi.fn();
    middleware(
      {
        method: input.method ?? 'GET',
        path: input.path ?? '/test',
        rawHeaders: input.rawHeaders ?? [],
      } as never,
      response as never,
      next,
    );
    return { response, next };
  };

  return {
    logger,
    controller,
    begin,
    setNow: (value: number) => {
      now = value;
    },
  };
}

describe('installAccessLogMiddleware', () => {
  // 【補足】除外対象（GET /health、POST .../heartbeat、200 で終わった GET .../events）はログに出ないこと、
  // かつどのリクエストでも next() がちょうど 1 回呼ばれる（アクセスログがリクエストの受付可否に影響しない）こと。
  it('preserves exclusions and never changes HTTP admission', () => {
    const h = harness();
    for (const request of [
      { method: 'GET', path: '/health', status: 200 },
      { method: 'POST', path: '/session/s/heartbeat', status: 204 },
      { method: 'GET', path: '/session/s/events', status: 200 },
    ]) {
      const { response, next } = h.begin(request);
      expect(next).toHaveBeenCalledOnce();
      response.emit('finish');
    }
    expect(h.logger.info).not.toHaveBeenCalled();
    expect(h.logger.warn).not.toHaveBeenCalled();
  });

  // 【補足】境界値: 399 は info、400 は warn。route は「メソッド + 空白 + パス」形式で記録される。
  it('routes non-error responses to info and errors to warn', () => {
    const h = harness();
    h.begin({ path: '/success', status: 399 }).response.emit('finish');
    h.begin({ path: '/failure', status: 400 }).response.emit('finish');

    expect(h.logger.info).toHaveBeenCalledWith(
      'request completed',
      expect.objectContaining({ route: 'GET /success', status: 399 }),
    );
    expect(h.logger.warn).toHaveBeenCalledWith(
      'request completed',
      expect.objectContaining({ route: 'GET /failure', status: 400 }),
    );
  });

  // 【補足】ルートハンドラーが res.locals に ACCESS_LOG_ERROR_CODE_LOCAL / ACCESS_LOG_ERROR_REASON_LOCAL を
  // 置くと、どの分岐で拒否したかがログに残る。3 ケースを確認する:
  //   1. code と reason の両方 → 両方出る
  //   2. code だけ → reason フィールド自体が無い（undefined の項目を出さない）
  //   3. 成功（200）時は locals に値があっても code/reason を出さない（エラー時専用）
  // `mock.calls.at(-1)?.[1]` は最後の呼び出しの第 2 引数（ログコンテキスト）を取り出している。
  it('logs the rejecting branch code and reason on error responses', () => {
    const h = harness();
    h.begin({
      path: '/conflict',
      status: 409,
      locals: {
        [ACCESS_LOG_ERROR_CODE_LOCAL]: 'hosted_turn_recovery_required',
        [ACCESS_LOG_ERROR_REASON_LOCAL]: 'restore_blocked',
      },
    }).response.emit('finish');

    expect(h.logger.warn).toHaveBeenCalledWith(
      'request completed',
      expect.objectContaining({
        route: 'GET /conflict',
        status: 409,
        code: 'hosted_turn_recovery_required',
        reason: 'restore_blocked',
      }),
    );

    h.begin({
      path: '/conflict-without-branch',
      status: 409,
      locals: {
        [ACCESS_LOG_ERROR_CODE_LOCAL]: 'hosted_turn_active',
      },
    }).response.emit('finish');
    const codeOnly = vi.mocked(h.logger.warn).mock.calls.at(-1)?.[1] as
      | DaemonLogContext
      | undefined;
    expect(codeOnly).toMatchObject({ code: 'hosted_turn_active' });
    expect('reason' in (codeOnly ?? {})).toBe(false);

    h.begin({
      path: '/success',
      status: 200,
      locals: {
        [ACCESS_LOG_ERROR_CODE_LOCAL]: 'never_logged',
        [ACCESS_LOG_ERROR_REASON_LOCAL]: 'never_logged',
      },
    }).response.emit('finish');
    const success = vi.mocked(h.logger.info).mock.calls.at(-1)?.[1] as
      | DaemonLogContext
      | undefined;
    expect(success).toMatchObject({ route: 'GET /success', status: 200 });
    expect('code' in (success ?? {})).toBe(false);
    expect('reason' in (success ?? {})).toBe(false);
  });

  // 【補足】テレメトリ無効時でも、受信した traceparent のトレース ID（32 桁 16 進）が
  // traceId フィールドとしてログ行に付き、呼び出し元のトレースと突き合わせられること。
  it('joins the request log line to the caller trace when telemetry is off', () => {
    telemetryMocks.getDaemonTelemetryInboundTraceId.mockReturnValueOnce(
      '3'.repeat(32),
    );
    const h = harness();
    h.begin({ path: '/traced' }).response.emit('finish');

    expect(h.logger.info).toHaveBeenCalledWith(
      'request completed',
      expect.objectContaining({ traceId: '3'.repeat(32) }),
    );
  });

  // 【補足】トレース ID が無いときは traceId: undefined ではなく、フィールド自体が存在しないこと。
  it('omits the traceId field when no inbound trace id was captured', () => {
    const h = harness();
    h.begin({ path: '/untraced' }).response.emit('finish');

    const context = vi.mocked(h.logger.info).mock.calls[0]?.[1] as
      | DaemonLogContext
      | undefined;
    expect(context).toBeDefined();
    expect('traceId' in (context ?? {})).toBe(false);
  });

  // 【補足】3 つの防御を一度に確認する:
  //   1. 切り詰めは文字数ではなく UTF-8 バイト数で行う。漢字は 1 文字 3 バイトなので
  //      100 文字 = 300 バイト → sessionId/clientId は 256 バイト以内、route は 2KB 以内に切られ、
  //      元のバイト数が *OriginalBytes として残る（巨大ヘッダーによるログ肥大化を防ぐ）。
  //   2. X-Qwen-Client-Id ヘッダーが複数あれば最初のもの（rawHeaders は [名前, 値, 名前, 値, ...] の
  //      フラット配列で、ヘッダー名の大文字小文字は区別しない）を使う。
  //   3. 完了時に時計が 1000 → 900 に戻っても所要時間は負にならず 0 になる。
  it('caps UTF-8 fields, uses the first raw client header, and tolerates clock retreat', () => {
    const h = harness();
    const sessionId = '你'.repeat(100);
    const routeSuffix = '界'.repeat(900);
    const firstClientId = '客'.repeat(100);
    const { response } = h.begin({
      path: `/session/${sessionId}/${routeSuffix}`,
      rawHeaders: [
        'X-Qwen-Client-Id',
        firstClientId,
        'x-qwen-client-id',
        'second-client',
      ],
    });
    h.setNow(900);
    response.emit('finish');

    const context = vi.mocked(h.logger.info).mock.calls[0]?.[1] as
      | DaemonLogContext
      | undefined;
    expect(context).toBeDefined();
    expect(
      Buffer.byteLength(String(context?.route), 'utf8'),
    ).toBeLessThanOrEqual(2 * 1024);
    expect(context?.['routeOriginalBytes']).toBeGreaterThan(2 * 1024);
    expect(
      Buffer.byteLength(String(context?.sessionId), 'utf8'),
    ).toBeLessThanOrEqual(256);
    expect(context?.['sessionIdOriginalBytes']).toBe(300);
    expect(
      Buffer.byteLength(String(context?.clientId), 'utf8'),
    ).toBeLessThanOrEqual(256);
    expect(context?.['clientIdOriginalBytes']).toBe(300);
    expect(context?.clientId).not.toBe('second-client');
    expect(context?.['durationMs']).toBe(0);
  });

  // 【補足】トークンバケットの挙動を数値で追う:
  //   1. 時間を止めたまま 60 件 → 全部 info（バースト上限 60 を使い切る）。
  //   2. 続く 5 件（201/302/404/503/700）は抑制され、ステータス区分（2xx/3xx/4xx/5xx/その他）ごとに数えられる。
  //   3. 500ms 進める → 毎秒 2 件なので 1 トークン回復。その 1 トークンは今回の行ではなく
  //      「抑制集計の警告」に優先して使われ、/summary-priority 自体は抑制側に数えられる（info は 60 のまま）。
  //   4. sealAndFlushSuppressed() を 2 回呼んでも集計警告は 1 回だけ（冪等）で、残りの 1 件（2xx）が出る。
  it('bounds bursts, emits summaries before individual records, and keeps fixed status buckets', () => {
    const h = harness();
    for (let i = 0; i < 60; i += 1) {
      h.begin({ path: `/burst/${i}` }).response.emit('finish');
    }
    for (const status of [201, 302, 404, 503, 700]) {
      h.begin({ path: `/suppressed/${status}`, status }).response.emit(
        'finish',
      );
    }
    expect(h.logger.info).toHaveBeenCalledTimes(60);

    h.setNow(1_500);
    h.begin({ path: '/summary-priority', status: 204 }).response.emit('finish');
    expect(h.logger.warn).toHaveBeenCalledWith('access logs suppressed', {
      suppressed: 5,
      status2xx: 1,
      status3xx: 1,
      status4xx: 1,
      status5xx: 1,
      statusOther: 1,
    });
    expect(h.logger.info).toHaveBeenCalledTimes(60);

    h.controller.sealAndFlushSuppressed();
    h.controller.sealAndFlushSuppressed();
    expect(h.logger.warn).toHaveBeenLastCalledWith('access logs suppressed', {
      suppressed: 1,
      status2xx: 1,
      status3xx: 0,
      status4xx: 0,
      status5xx: 0,
      statusOther: 0,
    });
    expect(h.logger.warn).toHaveBeenCalledTimes(2);
  });

  // 【補足】バーストを使い切って 1 件抑制した後、1 秒進めて 2 トークン回復させる。次のリクエストでは
  //   - 抑制集計の警告が OpenTelemetry の ROOT_CONTEXT 内で（＝現在のリクエストのトレースに紐付かずに）出る
  //   - その後に現在のリクエスト /current の info が出る
  // ことを、context.with のスパイと invocationCallOrder（全モックを通した呼び出し順の通し番号）で確認する。
  it('flushes aggregate summaries in root context before the current request', () => {
    const withContext = vi.spyOn(context, 'with');
    const h = harness();
    for (let i = 0; i < 60; i += 1) {
      h.begin({ path: `/burst/${i}` }).response.emit('finish');
    }
    h.begin({ path: '/suppressed' }).response.emit('finish');

    h.setNow(2_000);
    h.begin({ path: '/current' }).response.emit('finish');

    expect(withContext).toHaveBeenCalledWith(
      ROOT_CONTEXT,
      expect.any(Function),
    );
    expect(h.logger.warn).toHaveBeenCalledWith(
      'access logs suppressed',
      expect.objectContaining({ suppressed: 1 }),
    );
    expect(h.logger.info).toHaveBeenLastCalledWith(
      'request completed',
      expect.objectContaining({ route: 'GET /current' }),
    );
    expect(
      vi.mocked(h.logger.warn).mock.invocationCallOrder.at(-1),
    ).toBeLessThan(vi.mocked(h.logger.info).mock.invocationCallOrder.at(-1)!);
  });

  // 【補足】'finish'（送信完了）が無く 'close'（接続切断）だけが来た中断リクエストはログに出さない。
  it('does not add access records for response close without finish', () => {
    const h = harness();
    h.begin({ path: '/aborted', status: 500 }).response.emit('close');
    expect(h.logger.info).not.toHaveBeenCalled();
    expect(h.logger.warn).not.toHaveBeenCalled();
  });

  // 【補足】バーストを使い切った後に時計を 0 へ戻し、次に 1200 へ進める。回復の基準時刻（baseline）が
  // 0 へ巻き戻っていれば 1.2 秒分＝2.4 トークン回復して出力されてしまうが、正しくは基準が 1000 のまま
  // なので 0.2 秒分＝0.4 トークンしか回復せず、2 件とも抑制される（seal 時に suppressed: 2）。
  it('does not move the token refill baseline backward with the clock', () => {
    const h = harness();
    for (let i = 0; i < 60; i += 1) {
      h.begin({ path: `/burst/${i}` }).response.emit('finish');
    }

    h.setNow(0);
    h.begin({ path: '/clock-retreat' }).response.emit('finish');
    h.setNow(1_200);
    h.begin({ path: '/small-forward-step' }).response.emit('finish');

    expect(h.logger.info).toHaveBeenCalledTimes(60);
    expect(h.logger.warn).not.toHaveBeenCalled();
    h.controller.sealAndFlushSuppressed();
    expect(h.logger.warn).toHaveBeenCalledWith('access logs suppressed', {
      suppressed: 2,
      status2xx: 2,
      status3xx: 0,
      status4xx: 0,
      status5xx: 0,
      statusOther: 0,
    });
  });

  // 【補足】シャットダウン（seal）後に届いた 'finish' は無視する。終了処理中・終了後のロガーへ書かないため。
  it('ignores finish callbacks that arrive after sealing', () => {
    const h = harness();
    const pending = h.begin({ path: '/late', status: 500 });
    h.controller.sealAndFlushSuppressed();
    pending.response.emit('finish');
    expect(h.logger.info).not.toHaveBeenCalled();
    expect(h.logger.warn).not.toHaveBeenCalled();
  });

  // 【補足】認証前ゲートでの拒否（res.locals[ACCESS_LOG_REJECT_LOCAL] = true の印付き）は、
  // 運用者向けの通常予算とは別の「拒否用予算」（バースト 30）で数えられること。
  // 未認証の攻撃者が大量リクエストを送っても、正規の運用ログ（/capabilities など）が押し出されない
  // ようにするための分離（ログ・フラッディング対策）。
  it('charges pre-auth gate rejects to their own budget, never the operator one', () => {
    const h = harness();
    // 92 marked rejects: past the reject burst (30) AND past the point where
    // a shared-suppressed flush would have drained the operator's burst
    // entirely — a 65-request burst was not far enough to see that cliff.
    //
    // 日本語
    // 印付きの拒否を 92 件送る。これは拒否用バースト（30）を超え、さらに「抑制集計を共有していた場合に
    // そのフラッシュが運用者のバーストを完全に食い尽くしてしまう」地点も超える件数。
    // 65 件のバーストでは、その崖（cliff）が見える所まで届かなかった。
    for (let i = 0; i < 92; i += 1) {
      const { response } = h.begin({
        method: 'POST',
        path: '/session',
        status: 403,
        locals: { [ACCESS_LOG_REJECT_LOCAL]: true },
      });
      response.emit('finish');
    }
    expect(
      vi
        .mocked(h.logger.warn)
        .mock.calls.filter(([message]) => message === 'request completed'),
    ).toHaveLength(30);
    // The operator's own line is untouched by the flood.
    // 運用者自身のログ行は、この洪水の影響を受けない。
    const { response } = h.begin({ path: '/capabilities', status: 200 });
    response.emit('finish');
    expect(h.logger.info).toHaveBeenCalledWith(
      'request completed',
      expect.objectContaining({ route: 'GET /capabilities', status: 200 }),
    );
    // The reject flood's overflow surfaces at seal, counted on the reject
    // side only — the flush spends nothing from the operator budget.
    // 拒否の洪水のあふれ分は seal 時に表に出るが、数えられるのは拒否側だけ（92 - 30 = 62 件）。
    // そのフラッシュは運用者の予算を一切消費しない。
    h.controller.sealAndFlushSuppressed();
    expect(h.logger.warn).toHaveBeenCalledWith(
      'access logs suppressed',
      expect.objectContaining({ suppressed: 62 }),
    );
  });
});
