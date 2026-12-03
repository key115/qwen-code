/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, expect, it } from 'vitest';
import {
  buildApiErrorDetails,
  isServerRetryDisabled,
  parseApiErrorBody,
} from '../qoder-api-error.js';

// 【補足】このファイルの役割: packages/harness/core/src/protocol/provider/qoder-api-error.ts の
// テスト。Qoder API（モデル呼び出しを中継するゲートウェイ）が HTTP エラー時に返すレスポンスボディは、
// `{ code, message, error: {...}, body: "JSON文字列" ... }` のように多段にネストし、
// 中身が JSON 文字列として埋め込まれていることもある。そこから次を取り出す処理を検証する:
// - 業務コード（business code。例: '105' = ログイン期限切れ）: 認証のやり直しなど UI の分岐に使われる
// - retryable（サーバーが「再試行してよいか」を示す真偽値）: 再試行判定に使われる
//   （packages/harness/core/src/client/pipeline/valve/retryValve.ts、model-request/stream-interruption.ts）
// - retry_after_ms / upstream_error_type、および秘密情報の伏せ字化（redaction）
// 外側と内側のどちらのコードを採用するかの優先規則が誤ると、ユーザーに誤った案内を出したり、
// サーバーが禁止している再試行を繰り返したりするため、境界ケースを細かく固定している。

describe('Qoder API error envelope', () => {
  // 【補足】外側の code が業務コード（HTTP ステータスや汎用カテゴリではない値）なら、ゲートウェイの契約として
  // それを最優先し、内側（message に埋め込まれた JSON）の既知コード '100401' で上書きしない。
  // ただし message 文字列自体は内側の詳細を含んだまま残る。
  it.each(['101400', '105', '406', '430', 'GatewayDenied'])(
    'preserves the outer business code %s over an inner known code',
    (code) => {
      const parsed = parseApiErrorBody(
        JSON.stringify({
          code,
          message: JSON.stringify({ code: '100401', message: 'inner detail' }),
        }),
      );
      expect(parsed?.code).toBe(code);
      expect(parsed?.message).toContain('inner detail');
    },
  );

  // 【補足】外側の code が HTTP ステータス相当（400〜599 の数値）や汎用ラッパーコード（http_error など。
  // 大文字小文字は区別しない）の場合だけ、内側（ここでは error.code）を探して既知の業務コードを採用する。
  it.each([400, '401', '502', 'http_error', 'PROVIDER_ERROR'])(
    'looks through the outer HTTP or generic code %s for a business code',
    (code) => {
      expect(
        parseApiErrorBody(
          JSON.stringify({
            code,
            message: 'outer detail',
            error: { code: '105', message: 'login expired' },
          }),
        ),
      ).toMatchObject({ code: '105', message: 'login expired' });
    },
  );

  // 【補足】message に埋め込まれた JSON 文字列も解析対象になることの確認。
  // - 外側 101400（業務コード）+ 内側 401 → 外側を維持（401 は HTTP 相当で業務コードではない）
  // - 外側 502（HTTP 相当）+ 内側 105（既知の業務コード）→ 内側の 105 と、その message を採用
  it('reads nested JSON messages without replacing the outer business meaning', () => {
    expect(
      parseApiErrorBody(
        JSON.stringify({ code: 101400, message: '{"code":401}' }),
      ),
    ).toMatchObject({ code: '101400', message: '{"code":401}' });
    expect(
      parseApiErrorBody(
        JSON.stringify({
          code: 502,
          message: '{"code":105,"message":"expired"}',
        }),
      ),
    ).toMatchObject({ code: '105', message: 'expired' });
  });

  // 【補足】ただの文字列・壊れた JSON・配列・null からは構造化エラーをでっち上げず undefined を返す。
  // 呼び出し側はこれを見て「構造化情報なし」として素のメッセージ扱いにする。
  it.each(['plain failure', '{', '[]', 'null'])(
    'does not manufacture a structured envelope from %s',
    (body) => expect(parseApiErrorBody(body)).toBeUndefined(),
  );

  // 【補足】retryable は本物の boolean のときだけ採用する。文字列 'false' や 0、null は
  // 「指定なし」（undefined）扱いで、buildApiErrorDetails の結果にもプロパティ自体を出さない。
  // 型の曖昧な値を再試行禁止と誤解すると、本来再試行できる失敗で即座に諦めてしまうため。
  it.each([false, true, undefined, 'false', 'true', null, 0])(
    'preserves only a boolean retryable field: %s',
    (retryable) => {
      const body = JSON.stringify({ code: '101400', retryable });
      const expected = typeof retryable === 'boolean' ? retryable : undefined;
      expect(parseApiErrorBody(body)?.retryable).toBe(expected);
      const details = buildApiErrorDetails({ statusCode: 502, body });
      expect(details.retryable).toBe(expected);
      expect(details.source).toBe('qoder_api');
      if (expected === undefined)
        expect(details).not.toHaveProperty('retryable');
    },
  );

  // 【補足】retryable の優先順位: 外側（ボディ直下）の boolean → なければ業務コードを選んだ内側レコードの boolean。
  // parse(outer, inner) の結果で、外側が boolean なら常に外側が勝ち、外側が非 boolean（'false' や undefined）
  // のときだけ内側の値が使われることを確認している。
  it('uses the outer boolean contract before the selected inner envelope', () => {
    const parse = (outer: unknown, inner: unknown) =>
      parseApiErrorBody(
        JSON.stringify({
          code: 'http_error',
          retryable: outer,
          error: { code: '105', message: 'expired', retryable: inner },
        }),
      )?.retryable;
    expect(parse(false, true)).toBe(false);
    expect(parse(true, false)).toBe(true);
    expect(parse('false', false)).toBe(false);
    expect(parse(undefined, false)).toBe(false);
  });

  // 【補足】HTTP ステータス（502）と業務コード（101400）は別フィールドとして両方残り、互いを上書きしない。
  // さらに message・body に含まれる passkey などの秘密値は '[redacted]' に置き換えられる。
  // これらはログや UI に出るため、伏せ字化されないと認証情報が漏れる。
  it('keeps redaction and HTTP status independent from the selected business code', () => {
    const details = buildApiErrorDetails({
      status: 'Bad Gateway',
      statusCode: 502,
      body: JSON.stringify({
        code: '101400',
        retryable: false,
        message: '{"code":401,"passkey":"secret"}',
        passkey: 'secret',
      }),
    });
    expect(details).toMatchObject({
      source: 'qoder_api',
      status_code: 502,
      code: '101400',
      retryable: false,
    });
    expect(details.message).not.toContain('secret');
    expect(details.body).not.toContain('secret');
    expect(details.message).toContain('[redacted]');
    expect(details.body).toContain('[redacted]');
  });
});

// 【補足】isServerRetryDisabled は「サーバーが明示的に再試行を禁止したか」を判定する関数で、
// retryValve.ts（リクエスト再試行の判定）や stream-interruption.ts（ストリーム中断時の再試行判定）から呼ばれる。
// エラーオブジェクトの qoderApiError / providerError フィールドにある構造化情報だけを信用し、
// cause（原因エラー）チェーンをたどって探す。
describe('isServerRetryDisabled', () => {
  // 【補足】両方のフィールド名について、retryable が厳密に false のときだけ true になることを確認する。
  // Error の cause に包まれた（ラップされた）エラーでも同じ結果になることも検証している。
  // `as const` はリテラル型（'qoderApiError' | 'providerError'）として扱わせ、計算プロパティ名 [key] の型を正確にする。
  it.each(['qoderApiError', 'providerError'] as const)(
    'uses only structured boolean false in %s, including causes',
    (key) => {
      for (const retryable of [false, true, undefined, 'false', null, 0]) {
        const error = Object.assign(new Error('gateway failure'), {
          [key]: { retryable },
        });
        expect(isServerRetryDisabled(error)).toBe(retryable === false);
        expect(
          isServerRetryDisabled(new Error('wrapper', { cause: error })),
        ).toBe(retryable === false);
      }
    },
  );

  // 【補足】次のものはサーバーの指示とみなさない: エラー直下の retryable（ローカルで付けたフラグ）、
  // エラーメッセージ内の JSON 風テキスト、文字列や配列になっている qoderApiError / providerError。
  // 人が読むためのテキストから再試行方針を推測すると誤判定するため。
  it('does not treat local flags or human-readable text as server instructions', () => {
    expect(isServerRetryDisabled({ retryable: false })).toBe(false);
    expect(isServerRetryDisabled(new Error('{"retryable":false}'))).toBe(false);
    expect(
      isServerRetryDisabled({
        qoderApiError: '{"retryable":false}',
        providerError: [{ retryable: false }],
      }),
    ).toBe(false);
  });

  // 【補足】外側に retryable: true があっても、cause の奥にサーバーの「再試行禁止」（veto）があれば
  // それが優先される（1 か所でも false があれば true を返す）。
  it('keeps a deeper server veto despite local or outer retryable flags', () => {
    expect(
      isServerRetryDisabled({
        retryable: true,
        qoderApiError: { retryable: true },
        cause: { providerError: { retryable: false } },
      }),
    ).toBe(true);
  });

  // 【補足】cause が自分自身を指す循環参照でも無限ループにならないこと（訪問済み Set で防いでいる）、
  // undefined・文字列・配列などオブジェクトでない値を渡しても例外を投げず false を返すことを確認する。
  it('handles circular causes and non-object values', () => {
    const cycle: Record<string, unknown> = {};
    cycle['cause'] = cycle;
    expect(isServerRetryDisabled(cycle)).toBe(false);
    cycle['qoderApiError'] = { retryable: false };
    expect(isServerRetryDisabled(cycle)).toBe(true);
    for (const error of [undefined, null, false, 'failure', []]) {
      expect(isServerRetryDisabled(error)).toBe(false);
    }
  });
});

// 【補足】再試行の待ち時間などのメタデータ抽出の検証。
describe('request retry metadata', () => {
  // 【補足】body → body（JSON 文字列）→ details（JSON 文字列）→ error と深くネストした場所からも、
  // retry_after_ms（数字の文字列 '1500' も数値 1500 に変換）と上流プロバイダーのエラー種別
  // （upstream_error_type）を取り出す。旧仕様の queue フィールドは出力しない。
  it('preserves deep retry delay and upstream type without legacy queue fields', () => {
    const details = buildApiErrorDetails({
      statusCode: 503,
      body: JSON.stringify({
        body: JSON.stringify({
          code: 'provider_error',
          retryable: false,
          details: JSON.stringify({
            error: { type: 'internal_server_error', retry_after_ms: '1500' },
          }),
        }),
      }),
    });
    expect(details).toMatchObject({
      code: 'provider_error',
      retryable: false,
      retry_after_ms: 1500,
      upstream_error_type: 'internal_server_error',
    });
    expect(details).not.toHaveProperty('queue');
  });

  // 【補足】retryAfterSeconds（秒）はミリ秒に換算する（2 → 2000）。0 も「すぐ再試行してよい」という
  // 有効な値なので、falsy（偽とみなされる値）として捨てずに 0 のまま残すことを確認している。
  it('keeps zero and converts server seconds to milliseconds', () => {
    for (const [seconds, expected] of [
      [0, 0],
      [2, 2000],
    ]) {
      expect(
        buildApiErrorDetails({
          body: JSON.stringify({
            code: 'server_error',
            retryAfterSeconds: seconds,
          }),
        }).retry_after_ms,
      ).toBe(expected);
    }
  });
});
