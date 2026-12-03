/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  addModelStatisticsGap,
  boundManagedModelStatistics,
  createManagedModelStatistics,
  parseManagedStatisticsEnvelope,
  recordManagedModelObservation,
} from './managed-model-statistics.js';
import type { ModelInvocationObservation } from '../telemetry/model-observation.js';

// 【補足】このファイルの役割: managed-model-statistics.ts（Managed セッションのモデル呼び出し統計）の単体テスト。
// 統計はリクエスト数・成功/失敗数・トークン数・タイミングなどを集計し、永続リソースとして保存されるため
// サイズ上限（統計本体 40 KiB、モデル別バケット 16 個、直近サンプル 20 件、モデル名 128 バイト）がある。
// recordManagedModelObservation() は managed-session-diagnostics.ts から呼ばれ、
// parseManagedStatisticsEnvelope() は http-managed-session-store.ts などで保存データの検証に使われる。
// ここでは共有フィクスチャによるスキーマ検証、集計ロジック、推論（reasoning）トークンの扱い、
// 上限超過時の縮退（overflow バケットへの集約・ギャップ記録）を検証する。

// 【補足】共有フィクスチャ（Java 側と共通の契約データ）。valid は受理、invalid は拒否されるべき封筒（envelope）。

const fixtures = JSON.parse(
  readFileSync(
    new URL(
      './contracts/managed-model-statistics-v1.fixtures.json',
      import.meta.url,
    ),
    'utf8',
  ),
) as {
  valid: Array<{ name: string; kind: string; body: unknown }>;
  invalid: Array<{ name: string; kind: string; body: unknown }>;
};

// 【補足】テスト用のモデル呼び出し観測値（ModelInvocationObservation）を作るヘルパー。
// `Partial<T>` は全プロパティを省略可能にした型で、スプレッド構文 `...fields` で既定値を上書きする。
const observation = (
  fields: Partial<ModelInvocationObservation> = {},
): ModelInvocationObservation => ({
  executionId: randomUUID(),
  source: 'main',
  model: 'qwen-test',
  at: 10,
  outcome: 'success',
  durationMs: 200,
  failureKind: null,
  statusCode: null,
  backoffRetryOrdinal: 0,
  ...fields,
});

describe('bounded Managed model statistics', () => {
  // 【補足】共有フィクスチャの妥当な封筒はそのまま（toEqual で同値に）パースでき、不正な封筒は例外になること。
  it.each(fixtures.valid)('accepts shared $name', ({ kind, body }) => {
    expect(parseManagedStatisticsEnvelope(kind, body)).toEqual(body);
  });
  it.each(fixtures.invalid)('rejects shared $name', ({ kind, body }) => {
    expect(() => parseManagedStatisticsEnvelope(kind, body)).toThrow();
  });

  // 【補足】生の予算カウンター（rawOutputTokensTotal と budget.outputTokensAtTurnStart）に
  // 負数・NaN・Infinity・安全な整数範囲外の値が入っていたら、該当フィールド名入りのエラーで拒否すること。
  // これらはトークン予算（budget）判定に使われるため、壊れた値で予算超過判定が狂うのを防ぐ。
  it.each([-1, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])(
    'rejects invalid raw budget values %s',
    (value) => {
      const statistics = createManagedModelStatistics();
      statistics.snapshotRevision = 1;
      const budget = {
        sessionId: 'session-1',
        promptId: 'turn-1',
        budget: 5000,
        outputTokensAtTurnStart: 0,
      };
      const body = { version: 1, statistics, budget, context: null };
      statistics.rawOutputTokensTotal = value;
      expect(() =>
        parseManagedStatisticsEnvelope('managed-session-model-stats', body),
      ).toThrow('rawOutputTokensTotal');
      statistics.rawOutputTokensTotal = 0;
      budget.outputTokensAtTurnStart = value;
      expect(() =>
        parseManagedStatisticsEnvelope('managed-session-model-stats', body),
      ).toThrow('outputTokensAtTurnStart');
    },
  );

  // 【補足】生の使用量（rawOutputTokensTotal）は小数を許すが、正規化済みカウンター（tokens.candidates）や
  // リビジョン番号（snapshotRevision）は整数でなければ拒否されることを検証する。
  it('keeps normalized counters and revisions integral with fractional raw usage', () => {
    const statistics = createManagedModelStatistics();
    statistics.snapshotRevision = 1;
    statistics.rawOutputTokensTotal = 38.25;
    const body = { version: 1, statistics, budget: null, context: null };
    statistics.totals.tokens.candidates = 11.25;
    expect(() =>
      parseManagedStatisticsEnvelope('managed-session-model-stats', body),
    ).toThrow('tokens.candidates');
    statistics.totals.tokens.candidates = 0;
    statistics.snapshotRevision = 1.5;
    expect(() =>
      parseManagedStatisticsEnvelope('managed-session-model-stats', body),
    ).toThrow('snapshotRevision');
  });

  // 【補足】呼び出し回数は応答内容のパース結果と無関係に数えられること、使用量が無い呼び出しでは
  // トークンを 0 とみなさず「不明」として usageKnown に数えず、ギャップ 'missing_usage' を記録することを検証する。
  // - hook 由来の成功 1 件（使用量あり）と compression 由来の 429 エラー 1 件（使用量なし）を記録
  // - backoffRetryOrdinal > 0 の呼び出しはバックオフ再試行（backoff retry）として 1 回数えられる
  it('counts invocations independently of business parsing, and preserves unknown token fields', () => {
    const statistics = createManagedModelStatistics();
    recordManagedModelObservation(
      statistics,
      observation({
        source: 'hook',
        usage: { promptTokenCount: 10, candidatesTokenCount: 4 },
        ttftMs: 20,
        generationMs: 120,
      }),
    );
    recordManagedModelObservation(
      statistics,
      observation({
        source: 'compression',
        outcome: 'error',
        failureKind: 'http',
        statusCode: 429,
        backoffRetryOrdinal: 2,
      }),
    );
    expect(statistics.totals.requests).toEqual({
      total: 2,
      success: 1,
      error: 1,
      cancelled: 0,
      interrupted: 0,
    });
    expect(statistics.sources.hook.requests.success).toBe(1);
    expect(statistics.sources.compression.backoffRetries).toBe(1);
    expect(statistics.totals.usageKnown).toEqual({
      prompt: 1,
      candidates: 1,
      total: 1,
      cached: 0,
      thoughts: 0,
    });
    expect(statistics.totals.tokens.total).toBe(14);
    expect(statistics.totals.timing.throughputOutputTokens).toBe(4);
    expect(statistics.coverage.gaps).toContain('missing_usage');
  });

  // 【補足】1000 種類のモデル名で記録しても、モデル別バケットは 16 個に制限され、残り 984 件は
  // overflow バケットに集約されること。直近サンプルは 20 件に切り詰められ（samplesTruncated=true）、
  // 長いモデル名は 128 バイト以内に切り詰められ、合計件数は失われず、JSON 全体が 40 KiB 以内に収まることを確認する。
  it('keeps 16 model buckets, one overflow and 20 samples over a long session', () => {
    const statistics = createManagedModelStatistics();
    for (let i = 0; i < 1000; i++)
      recordManagedModelObservation(
        statistics,
        observation({ model: `model-${i}` + '界'.repeat(200), at: i }),
      );
    const bounded = boundManagedModelStatistics(statistics);
    expect(bounded.models).toHaveLength(16);
    expect(
      bounded.models.every((model) => Buffer.byteLength(model.name!) <= 128),
    ).toBe(true);
    expect(bounded.overflow.requests.total).toBe(984);
    expect(bounded.recent).toHaveLength(20);
    expect(bounded.samplesTruncated).toBe(true);
    expect(bounded.totals.requests.total).toBe(1000);
    expect(Buffer.byteLength(JSON.stringify(bounded))).toBeLessThanOrEqual(
      40 * 1024,
    );
  });

  // 【補足】推論（reasoning / thoughts）トークンを二重計上しないことを検証する。
  // Gemini は candidates に推論を含まない（10 + 20 = 30）、OpenAI 互換は candidates に推論を含む（30 のまま）。
  // telemetry/gen-ai-usage.ts の outputTokenCount() が authType と total - prompt から出力トークン数を決める。
  // また予算用の生カウンター rawOutputTokensTotal はこの関数では変更されない（managed-session-diagnostics.ts 側で更新）。
  it.each([
    { authType: 'gemini-api-key', candidates: 10, expected: 30 },
    { authType: 'openai', candidates: 30, expected: 30 },
  ])(
    'counts reasoning once for $authType without changing raw budget counters',
    ({ authType, candidates, expected }) => {
      const statistics = createManagedModelStatistics();
      recordManagedModelObservation(
        statistics,
        observation({
          authType,
          usage: {
            promptTokenCount: 100,
            candidatesTokenCount: candidates,
            thoughtsTokenCount: 20,
            totalTokenCount: 130,
          },
          generationMs: 200,
        }),
      );
      expect(statistics.totals.tokens.candidates).toBe(expected);
      expect(statistics.totals.tokens.total).toBe(130);
      expect(statistics.recent[0].outputTokens).toBe(expected);
      expect(statistics.totals.timing.throughputOutputTokens).toBe(expected);
      expect(statistics.rawOutputTokensTotal).toBe(0);
      expect(statistics.totals.usageKnown.cached).toBe(0);
    },
  );

  // 【補足】出力トークン数（candidates）が報告されない場合は、total や thoughts から推測せず「不明」（null）のままにすること。
  it('keeps missing output unknown when only total and reasoning are reported', () => {
    const statistics = createManagedModelStatistics();
    recordManagedModelObservation(
      statistics,
      observation({
        usage: {
          totalTokenCount: 130,
          promptTokenCount: 100,
          thoughtsTokenCount: 20,
        },
      }),
    );
    expect(statistics.totals.usageKnown.candidates).toBe(0);
    expect(statistics.recent[0].outputTokens).toBeNull();
  });

  // 【補足】キャッシュ済み入力トークン（cachedContentTokenCount）だけでは、プロンプト全体のトークン数が分かったことにしないこと。
  // キャッシュ分は cached に数えるが、prompt / total の usageKnown は 0 のまま。
  it('does not turn cached input into a known complete prompt count', () => {
    const statistics = createManagedModelStatistics();
    recordManagedModelObservation(
      statistics,
      observation({
        usage: {
          cachedContentTokenCount: 100,
          candidatesTokenCount: 10,
          thoughtsTokenCount: 0,
        },
      }),
    );
    expect(statistics.totals.usageKnown.prompt).toBe(0);
    expect(statistics.totals.usageKnown.total).toBe(0);
    expect(statistics.totals.tokens.prompt).toBe(0);
    expect(statistics.totals.tokens.cached).toBe(100);
  });

  // 【補足】カウンターが Number.MAX_SAFE_INTEGER を超えそうな場合は飽和（その値で止める）させ、
  // ギャップ 'counter_overflow' を記録すること。既存ギャップ（'unclosed_turn'）や 'missing_usage' も保持され、
  // 長いモデル名で縮退してもリクエスト合計（17 件）は失われず、サイズは 40 KiB 以内に収まることを確認する。
  it('retains gaps and aggregate counters under overflow and bounded degradation', () => {
    const statistics = createManagedModelStatistics();
    addModelStatisticsGap(statistics, 'unclosed_turn');
    for (let i = 0; i < 16; i++)
      recordManagedModelObservation(
        statistics,
        observation({
          model: '界'.repeat(100) + i,
          durationMs: Number.MAX_SAFE_INTEGER,
          usage: {
            promptTokenCount: Number.MAX_SAFE_INTEGER,
            candidatesTokenCount: Number.MAX_SAFE_INTEGER,
            cachedContentTokenCount: Number.MAX_SAFE_INTEGER,
            thoughtsTokenCount: Number.MAX_SAFE_INTEGER,
          },
        }),
      );
    recordManagedModelObservation(statistics, observation());
    const bounded = boundManagedModelStatistics(statistics);
    expect(bounded.coverage.gaps).toEqual([
      'unclosed_turn',
      'missing_usage',
      'counter_overflow',
    ]);
    expect(bounded.totals.tokens.prompt).toBe(Number.MAX_SAFE_INTEGER);
    expect(bounded.totals.requests.total).toBe(17);
    expect(Buffer.byteLength(JSON.stringify(bounded))).toBeLessThanOrEqual(
      40 * 1024,
    );
  });
});
