/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: サブスクリプション（Qwen の有料プラン）経由の Web 検索バックエンド
// SubscriptionWebSearchBackend（web-search-subscription.ts）が、ゲートウェイ（proxy）から返る
// エラー応答（402/403/429/503）をどう扱うかを再現・検証する「repro（再現）」テスト。
// 確認したいことは次の 3 点:
//   1. ゲートウェイが返したエラーメッセージ本文がそのまま利用者向けの結果に含まれること
//   2. エラー時に再試行（retry）せず fetch が 1 回だけ呼ばれること
//   3. 調査用の request id（ヘッダー・本文の両方）とエラーコードが結果かログに残ること
// これが崩れると、利用者は「クレジット不足」「会員プランが必要」などの理由を知れず、
// サポート側も request id から障害を追跡できなくなる。

import { beforeEach, expect, it, vi } from 'vitest';
import type { Config } from '../config/config.js';
import { SubscriptionWebSearchBackend } from './web-search-subscription.js';

// 【補足】vi.hoisted() は vi.mock() のファクトリ（モジュール読み込み時に先に実行される）から
// 参照できるよう、変数定義をファイル先頭へ巻き上げる vitest の仕組み。
// fetchMock は HTTP 通信の代役、log はデバッグログ出力をすべて記録する spy。
const { fetchMock, log } = vi.hoisted(() => ({
  fetchMock: vi.fn<typeof fetch>(),
  log: vi.fn(),
}));

// 【補足】認証（アクセストークン取得）は本テストの関心外なので、固定トークンを返すクラスに置き換える。
vi.mock('../qwen/subscription-session.js', () => ({
  QwenSubscriptionSession: class {
    getAccessToken = async () => 'synthetic-access';
  },
}));

// 【補足】ネットワークへ実際に出ないよう、バックエンドが使う fetch を fetchMock に差し替える。
vi.mock('../utils/runtimeFetchOptions.js', () => ({
  buildRuntimeFetchOptions: () => ({ fetch: fetchMock }),
}));

// 【補足】ロガーは本物を残しつつ createDebugLogger だけ差し替え、全レベルのログを log spy に集める。
// 後で「request id がログに出ているか」を確認するため。isEnabled を true にしてログを必ず出させる。
vi.mock('../utils/debugLogger.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../utils/debugLogger.js')>()),
  createDebugLogger: () => ({
    isEnabled: () => true,
    debug: log,
    info: log,
    warn: log,
    error: log,
  }),
}));

const config = {
  getCliVersion: () => 'test',
  getProxy: () => undefined,
} as Config;

// 【補足】検証ケース: [HTTP ステータス, ゲートウェイのエラーコード, 利用者向けメッセージ]。
// 402=クレジット不足, 403=会員プラン必須, 429=同時リクエスト上限, 503=上流サービス停止。
// `as const` は配列をタプル（各要素の型が固定）として扱わせ、it.each の引数型を正確にする。
const cases = [
  [
    402,
    'PROXY_ENTITLEMENT_INSUFFICIENT_CREDITS',
    'insufficient credits: top up and retry',
  ],
  [403, 'PROXY_MEMBER_REQUIRED', 'membership required: upgrade to plus or pro'],
  [429, 'PROXY_RATE_LIMITED', 'concurrent request limit exceeded'],
  [
    503,
    'PROXY_UPSTREAM_UNAVAILABLE',
    'service temporarily unavailable, please retry',
  ],
] as const;

beforeEach(() => {
  fetchMock.mockReset();
  log.mockClear();
});

// 【補足】各ケースで「ゲートウェイのメッセージを再試行なしでそのまま見せる」ことを検証する。
// 応答本文の request_id と、ヘッダーの x-request-id / x-gateway-request-id を別々の値にしておき、
// どれが診断情報に残るかを区別できるようにしている。
// expect.soft は失敗しても後続の検証を続ける「ソフトアサーション」（全ての不足を一度に洗い出すため）。
it.each(cases)(
  'exposes the gateway message for HTTP %s without retrying',
  async (status, code, message) => {
    fetchMock.mockImplementation(async () =>
      Response.json(
        {
          error: {
            code,
            message,
            request_id: 'body-request-repro',
            retryable: status >= 429,
          },
        },
        {
          status,
          headers: {
            'x-request-id': 'caller-request-repro',
            'x-gateway-request-id': 'gateway-request-repro',
          },
        },
      ),
    );
    const result = await new SubscriptionWebSearchBackend(config, 5000).search({
      query: 'reproduction',
      signal: new AbortController().signal,
    });
    expect(result.ok).toBe(false);
    expect.soft(result).toMatchObject({
      message: expect.stringContaining(message),
    });
    // 【補足】1 回だけ呼ばれた = 再試行していない。
    expect(fetchMock).toHaveBeenCalledOnce();
    // 【補足】結果オブジェクトとログ呼び出し全体を 1 つの文字列にまとめ、
    // 調査用 ID とエラーコードがどこかに含まれていれば良しとする。
    const diagnostics = JSON.stringify([result, log.mock.calls]);
    expect.soft(diagnostics).toContain('gateway-request-repro');
    expect.soft(diagnostics).toContain('body-request-repro');
    expect.soft(diagnostics).toContain(code);
  },
);
