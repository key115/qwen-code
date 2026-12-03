/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: model-request/credit-usage.ts の getForkCompletionBilling のテスト。
// フォーク（サブエージェント等、本体の会話から分岐して走る別エージェント実行）が完了したとき、
// 内部で行われた複数のモデルリクエストのクレジット（課金単位）を合計し、課金対象/非課金の件数を数える処理を検証する。
// 重点: (1) 値が無いものを 0 円扱いにしない、(2) 同じ requestId を二重計上しない、
// (3) リクエスト単位の値が無いときだけ totalUsage にフォールバックする、(4) 判断根拠がデバッグログに残る。
// 本体は agents/run-agent.ts や agents/run-subagent.ts などから呼ばれる。
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ForkedAgentCompletion } from '../core/forkedAgent.js';
import { cloneUsage } from '../protocol/provider/empty-usage.js';
import type { ModelRequestCompletedSnapshot } from './types.js';
import { getForkCompletionBilling } from './credit-usage.js';

// 【補足】runLogger.debug をモックし、出力されたログ文字列を検証できるようにする。
// vi.mock のファクトリはモジュール読み込み時（テスト実行前）に巻き上げ（hoist）て実行されるため、
// そこで参照する値は vi.hoisted() で先に作っておく必要がある。
const mocks = vi.hoisted(() => ({
  runLogger: {
    debug: vi.fn(),
  },
}));

vi.mock('../utils/runLogger.js', () => ({
  runLogger: mocks.runLogger,
}));

// 【補足】テスト用の ModelRequestCompletedSnapshot（1 リクエストの完了記録）を作るヘルパー。
// metering = 課金関連（credits / original_credits / billable）、usage = トークン数の上書き、thinkingTokens = 思考トークン数。
function request(
  requestId: string,
  metering: {
    credits?: number;
    original_credits?: number;
    billable?: boolean;
  },
  usage: Partial<ModelRequestCompletedSnapshot['usage']> = {},
  thinkingTokens = 0,
): ModelRequestCompletedSnapshot {
  return {
    requestId,
    model: 'test-model',
    ttftMs: 10,
    durationMs: 20,
    usage: { ...cloneUsage(), ...metering, ...usage },
    thinkingTokens,
    finishReason: 'end_turn',
  };
}

// 【補足】フォーク完了結果のうち、getForkCompletionBilling が読む 2 項目（modelRequests と totalUsage）だけを作る。
// Pick<T, K> は Java にはない TypeScript の型操作で、型 T からプロパティ K だけを抜き出した型を作る。
function completion(
  modelRequests: ModelRequestCompletedSnapshot[],
  totalUsage = cloneUsage(),
): Pick<ForkedAgentCompletion, 'modelRequests' | 'totalUsage'> {
  return { modelRequests, totalUsage };
}

describe('getForkCompletionBilling', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  // 【補足】基本の集計と分類を検証する。
  //   - credits=1.25（billable=false でも）→ クレジットが正なので課金対象
  //   - credits なし・billable=true → フラグにより課金対象
  //   - credits=0・billable=false → 非課金
  //   - どちらも無い → 未分類（どちらの件数にも入らない）
  // 合計は 1.25、課金対象 2 件・非課金 1 件。明細には元の値が無いフィールドは含まれない。
  it('sums credits and classifies requests from credits or billable', () => {
    expect(
      getForkCompletionBilling(
        completion([
          request('charged-by-credit', { credits: 1.25, billable: false }),
          request('charged-by-flag', { billable: true }),
          request('free', { credits: 0, billable: false }),
          request('missing', {}),
        ]),
      ),
    ).toEqual({
      credits: 1.25,
      billableRequestCount: 2,
      nonBillableRequestCount: 1,
      requestDetails: [
        {
          request_id: 'charged-by-credit',
          model: 'test-model',
          credits: 1.25,
          billable: false,
          input_tokens: 0,
          output_tokens: 0,
          cache_read_tokens: 0,
          cache_write_tokens: 0,
          thinking_tokens: 0,
          total_tokens: 0,
        },
        {
          request_id: 'charged-by-flag',
          model: 'test-model',
          billable: true,
          input_tokens: 0,
          output_tokens: 0,
          cache_read_tokens: 0,
          cache_write_tokens: 0,
          thinking_tokens: 0,
          total_tokens: 0,
        },
        {
          request_id: 'free',
          model: 'test-model',
          credits: 0,
          billable: false,
          input_tokens: 0,
          output_tokens: 0,
          cache_read_tokens: 0,
          cache_write_tokens: 0,
          thinking_tokens: 0,
          total_tokens: 0,
        },
        {
          request_id: 'missing',
          model: 'test-model',
          input_tokens: 0,
          output_tokens: 0,
          cache_read_tokens: 0,
          cache_write_tokens: 0,
          thinking_tokens: 0,
          total_tokens: 0,
        },
      ],
    });
  });

  // 【補足】サーバーが課金情報を返さなかった場合、credits を 0 ではなく undefined（不明）として返すことを確認する。
  // 0 にすると「無料だった」と誤って報告してしまうため。
  it('does not turn missing server metering into zero cost', () => {
    expect(
      getForkCompletionBilling(
        completion([request('missing', {})]),
      ),
    ).toEqual({
        credits: undefined,
        billableRequestCount: 0,
        nonBillableRequestCount: 0,
        requestDetails: [
          {
            request_id: 'missing',
            model: 'test-model',
            input_tokens: 0,
            output_tokens: 0,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            thinking_tokens: 0,
            total_tokens: 0,
          },
        ],
      });
  });

  // 【補足】リクエスト単位の記録が無い（空配列）とき、フォーク全体の合計使用量（totalUsage）の credits=2 を使い、
  // クレジットが正なので 1 件の課金対象として数えるフォールバックを確認する。
  it('falls back to terminal usage when no completed snapshot has billing', () => {
    expect(
      getForkCompletionBilling(
        completion([], {
          ...cloneUsage(),
          credits: 2,
          billable: false,
        }),
      ),
    ).toEqual({
      credits: 2,
      billableRequestCount: 1,
      nonBillableRequestCount: 0,
      requestDetails: [],
    });
  });

  // 【補足】各リクエストの計算過程と最終サマリーがデバッグログに正確に出ることを確認する（課金トラブル調査用）。
  // credits=-1 は不正値として無視（ignored_invalid）されるが、billable=true なので課金対象に数えられる。
  // リクエスト単位のクレジットがあるので totalUsage の 9 は使われない（not_used_request_credits_available）。
  it('logs each request calculation and the final reported credits source', () => {
    getForkCompletionBilling(
      completion(
        [
          request('charged', {
            credits: 1.25,
            original_credits: 2.5,
            billable: false,
          }),
          request('invalid-credit', { credits: -1, billable: true }),
        ],
        {
          ...cloneUsage(),
          credits: 9,
          original_credits: 10,
          billable: true,
        },
      ),
    );

    const messages = mocks.runLogger.debug.mock.calls.map(([message]) =>
      String(message),
    );
    expect(messages).toEqual([
      '[ForkCompletionBilling] requestIndex=0, requestId=charged, model=test-model, credits=1.25, originalCredits=2.5, billable=false, creditCalculation=included, creditsBefore=0, creditsAdded=1.25, creditsAfter=1.25, classification=billable',
      '[ForkCompletionBilling] requestIndex=1, requestId=invalid-credit, model=test-model, credits=-1, originalCredits=missing, billable=true, creditCalculation=ignored_invalid, creditsBefore=1.25, creditsAdded=0, creditsAfter=1.25, classification=billable',
      '[ForkCompletionBilling] summary requestCount=2, uniqueRequestIdCount=2, duplicateRequestIdCount=0, totalUsageCredits=9, totalUsageOriginalCredits=10, totalUsageBillable=true, totalUsageCreditCalculation=not_used_request_credits_available, creditSource=model_requests, reportedCredits=1.25, classificationSource=model_requests, billableRequestCount=2, nonBillableRequestCount=0',
    ]);
  });

  // 【補足】同じ requestId（リトライ等で重複記録され得る）は 1 回しか数えず、2 件目は重複としてログに記録されることを確認する。
  // 二重課金の防止が目的。
  it('counts a repeated request ID only once', () => {
    expect(
      getForkCompletionBilling(
        completion([
          request('repeated', { credits: 1 }),
          request('repeated', { credits: 1 }),
        ]),
      ),
    ).toEqual({
      credits: 1,
      billableRequestCount: 1,
      nonBillableRequestCount: 0,
      requestDetails: [
        {
          request_id: 'repeated',
          model: 'test-model',
          credits: 1,
          input_tokens: 0,
          output_tokens: 0,
          cache_read_tokens: 0,
          cache_write_tokens: 0,
          thinking_tokens: 0,
          total_tokens: 0,
        },
      ],
    });

    const messages = mocks.runLogger.debug.mock.calls.map(([message]) =>
      String(message),
    );
    expect(messages[0]).toContain(
      '[ForkCompletionBilling] dedup requestIndex=1, requestId=repeated',
    );
    expect(messages[0]).toContain(
      'action=ignored_duplicate_request_id',
    );
    expect(messages.at(-1)).toContain(
      'requestCount=2, uniqueRequestIdCount=1, duplicateRequestIdCount=1',
    );
  });

  // 【補足】重複分は分類にも影響しないこと。1 件目（非課金・0 クレジット）が採用され、2 件目（課金・9 クレジット）は無視される。
  it('does not let a duplicate request change billable classification', () => {
    expect(
      getForkCompletionBilling(
        completion([
          request('repeated', { credits: 0, billable: false }),
          request('repeated', { credits: 9, billable: true }),
        ]),
      ),
    ).toEqual({
      credits: 0,
      billableRequestCount: 0,
      nonBillableRequestCount: 1,
      requestDetails: [
        {
          request_id: 'repeated',
          model: 'test-model',
          credits: 0,
          billable: false,
          input_tokens: 0,
          output_tokens: 0,
          cache_read_tokens: 0,
          cache_write_tokens: 0,
          thinking_tokens: 0,
          total_tokens: 0,
        },
      ],
    });
  });

  // 【補足】明細の全フィールドを確認する。キャッシュ読み取り/作成トークンは cache_read_tokens / cache_write_tokens に対応し、
  // total_tokens は入力 + 出力のみ（120 + 30 = 150。キャッシュや思考トークンは含めない）。
  it('reports all request-level billing and token fields', () => {
    expect(
      getForkCompletionBilling(
        completion([
          request(
            'request-with-usage',
            { credits: 1.25, original_credits: 2.5, billable: true },
            {
              input_tokens: 120,
              output_tokens: 30,
              cache_read_input_tokens: 80,
              cache_creation_input_tokens: 10,
            },
            14,
          ),
        ]),
      ).requestDetails,
    ).toEqual([
      {
        request_id: 'request-with-usage',
        model: 'test-model',
        credits: 1.25,
        original_credits: 2.5,
        billable: true,
        input_tokens: 120,
        output_tokens: 30,
        cache_read_tokens: 80,
        cache_write_tokens: 10,
        thinking_tokens: 14,
        total_tokens: 150,
      },
    ]);
  });
});
