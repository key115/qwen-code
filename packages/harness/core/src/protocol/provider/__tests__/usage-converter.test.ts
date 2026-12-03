/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import {
  addAnthropicUsage,
  annotateContextUsageRatio,
  attachThinkingTokenCount,
  getThinkingTokenCount,
  getTotalTokenCount,
} from '../usage-converter.js';
import {
  EMPTY_USAGE,
  cloneUsage,
  isCacheReadUsageAvailable,
  isCacheWriteUsageAvailable,
  markCacheReadUsageAvailable,
  markCacheWriteUsageAvailable,
} from '../empty-usage.js';

// 【補足】このファイルの役割: トークン使用量（usage）を扱うユーティリティのテスト。
// - usage-converter.ts: コンテキスト使用率の付与（annotateContextUsageRatio）、複数リクエストの usage 合算
//   （addAnthropicUsage。core/src/event-bus/conversation/model-settled.ts などでターンごとの usage を積み上げる）、
//   思考（thinking）トークン数・total_tokens の付与と読み出し
// - empty-usage.ts: 全フィールドがゼロの usage 雛形（EMPTY_USAGE）と、その複製（cloneUsage）
// usage は Anthropic Messages API 形式（input_tokens / output_tokens など）に揃えた構造で、SDK や UI の
// トークン表示・課金表示・自動圧縮の判断などに使われる。合算ルールを誤ると表示値や圧縮判断がずれる。
//
// 【補足】`(usage as Record<string, unknown>)['context_usage_ratio']` のようなキャストが多いのは、
// context_usage_ratio が NonNullableUsage 型に宣言されていない追加フィールドだから。
// また thinking_tokens / total_tokens / キャッシュ利用可否マーカーは enumerable: false（列挙されない）
// プロパティとして付けられるため、直接読まずに getXxx / isXxx 系のヘルパーで確認している。

describe('annotateContextUsageRatio', () => {
  // 【補足】入力トークン数 ÷ モデルの最大入力トークン数 = 使用率。45,000 / 180,000 = 0.25。
  it('stores the current request context usage ratio', () => {
    const usage = cloneUsage();
    usage.input_tokens = 45_000;

    annotateContextUsageRatio(usage, 180_000);

    expect((usage as Record<string, unknown>)['context_usage_ratio']).toBe(
      0.25,
    );
  });

  // 【補足】最大値を超えた入力（200 / 100）でも 1 で頭打ち（clamp）にする。表示が 100% を超えないように。
  it('clamps the ratio to one', () => {
    const usage = cloneUsage();
    usage.input_tokens = 200;

    annotateContextUsageRatio(usage, 100);

    expect((usage as Record<string, unknown>)['context_usage_ratio']).toBe(1);
  });
});

// 【補足】addAnthropicUsage(accumulated, next) の合算ルールを検証する。
// 原則は「トークン数は足し算、リクエスト単位の状態は後勝ち（next 優先）、課金メタデータは合算しない」。
describe('addAnthropicUsage', () => {
  // 【補足】トークン数は足し算し、request_id（どのリクエストかの識別子）は最新のものを残す。
  it('keeps the latest request_id while summing token counts', () => {
    const accumulated = cloneUsage();
    accumulated.input_tokens = 10;
    accumulated.request_id = 'req-prev';
    const next = cloneUsage();
    next.output_tokens = 5;
    next.request_id = 'req-next';

    const result = addAnthropicUsage(accumulated, next);

    expect(result.input_tokens).toBe(10);
    expect(result.output_tokens).toBe(5);
    expect(result.request_id).toBe('req-next');
  });

  // 【補足】context_usage_ratio は「直近のリクエスト時点でコンテキストがどれだけ埋まっているか」という状態なので、
  // 足したり平均したりせず最新値（0.2）を採用する。input_tokens は合計（150）になる。
  it('keeps context_usage_ratio as the latest request state while summing token counts', () => {
    const accumulated = cloneUsage();
    accumulated.input_tokens = 100;
    (accumulated as Record<string, unknown>)['context_usage_ratio'] = 0.4;
    const next = cloneUsage();
    next.input_tokens = 50;
    (next as Record<string, unknown>)['context_usage_ratio'] = 0.2;

    const result = addAnthropicUsage(accumulated, next);

    expect(result.input_tokens).toBe(150);
    expect((result as Record<string, unknown>)['context_usage_ratio']).toBe(
      0.2,
    );
  });

  // 【補足】思考（thinking / reasoning）トークン数は列挙されない隠しプロパティだが、合算で失われず 3 + 4 = 7 になる。
  it('sums thinking tokens across requests', () => {
    const accumulated = attachThinkingTokenCount(cloneUsage(), 3);
    const next = attachThinkingTokenCount(cloneUsage(), 4);

    const result = addAnthropicUsage(accumulated, next);

    expect(getThinkingTokenCount(result)).toBe(7);
  });

  // 【補足】プロバイダーが返した生の total_tokens があれば、それ自体を合計する（15 + 27 = 42）。
  // input + output から再計算すると、思考トークンを含めるかなどのプロバイダー差で値がずれるため。
  it('sums raw total_tokens across requests when present', () => {
    const accumulated = attachThinkingTokenCount(
      Object.assign(cloneUsage(), {
        input_tokens: 10,
        output_tokens: 5,
        total_tokens: 15,
      }),
      3,
    );
    const next = attachThinkingTokenCount(
      Object.assign(cloneUsage(), {
        input_tokens: 20,
        output_tokens: 7,
        total_tokens: 27,
      }),
      4,
    );

    const result = addAnthropicUsage(accumulated, next);

    expect(getThinkingTokenCount(result)).toBe(7);
    expect(getTotalTokenCount(result)).toBe(42);
  });

  // 【補足】billable / credits / original_credits はリクエスト単位の課金情報で、単純に足すと意味が壊れる。
  // そのため合算結果からはプロパティごと取り除く。
  it('does not sum request-level credits metadata across requests', () => {
    const accumulated = Object.assign(cloneUsage(), {
      billable: true,
      credits: 1,
      original_credits: 2,
    });
    const next = Object.assign(cloneUsage(), {
      billable: true,
      credits: 3,
      original_credits: 4,
    });

    const result = addAnthropicUsage(accumulated, next);

    expect(result).not.toHaveProperty('billable');
    expect(result).not.toHaveProperty('credits');
    expect(result).not.toHaveProperty('original_credits');
  });

  // 【補足】キャッシュ読み取り / 書き込みトークン数を「プロバイダーが報告したか（利用可能か）」のマーカーは
  // 読み取り・書き込みで独立しており、どちらかのリクエストで利用可能なら合算後も利用可能のまま残る（OR 的な挙動）。
  // next を省略した呼び出し（単なる複製）でもマーカーが保たれることも確認する。
  // マーカーが失われると、UI が「キャッシュ 0 トークン」と「報告なし」を区別できなくなる。
  it('preserves independent cache-field availability while accumulating requests', () => {
    const unavailable = cloneUsage();
    const readAvailable = markCacheReadUsageAvailable(cloneUsage(), true);
    const writeAvailable = markCacheWriteUsageAvailable(cloneUsage(), true);

    const readAccumulated = addAnthropicUsage(unavailable, readAvailable);
    expect(isCacheReadUsageAvailable(readAccumulated)).toBe(true);
    expect(isCacheWriteUsageAvailable(readAccumulated)).toBe(false);
    const bothAccumulated = addAnthropicUsage(readAccumulated, writeAvailable);
    expect(isCacheReadUsageAvailable(bothAccumulated)).toBe(true);
    expect(isCacheWriteUsageAvailable(bothAccumulated)).toBe(true);
    expect(isCacheReadUsageAvailable(addAnthropicUsage(unavailable))).toBe(false);
    expect(isCacheWriteUsageAvailable(addAnthropicUsage(unavailable))).toBe(false);
  });
});

// 【補足】usage の雛形と複製の検証。cloneUsage はネストしたオブジェクト・配列まで新しく作るので、
// 片方を書き換えてももう片方（や共有の EMPTY_USAGE）が汚染されないことを確認する。
describe('EMPTY_USAGE / cloneUsage', () => {
  it('EMPTY_USAGE has all zero defaults', () => {
    expect(EMPTY_USAGE.input_tokens).toBe(0);
    expect(EMPTY_USAGE.output_tokens).toBe(0);
    expect(EMPTY_USAGE.service_tier).toBe('standard');
    expect(EMPTY_USAGE.iterations).toEqual([]);
  });

  it('cloneUsage returns a distinct object', () => {
    const a = cloneUsage();
    const b = cloneUsage();
    expect(a).not.toBe(b);
    expect(a.server_tool_use).not.toBe(b.server_tool_use);
    expect(a.cache_creation).not.toBe(b.cache_creation);
    expect(a.iterations).not.toBe(b.iterations);
  });
});
