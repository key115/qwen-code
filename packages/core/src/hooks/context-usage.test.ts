// 【補足】このファイルの役割: context-usage.ts の buildContextUsage() の単体テスト。
// buildContextUsage() はフック（Stop など）の入力 JSON に載せる「コンテキストウィンドウ使用率」を組み立てる関数で、
// packages/core/src/core/client.ts と packages/core/src/config/config.ts から呼ばれる。
// ここでは「正常値なら比率・上限・入力トークン数を返す」「不正値（undefined/0/負数/NaN）なら undefined を返して
// フック入力に含めない」「上限超過（比率 > 1）もそのまま返す」ことを検証する。
import { describe, it, expect } from 'vitest';
import { buildContextUsage } from './context-usage.js';

describe('buildContextUsage', () => {
  // 【補足】正常系: 200,000 中 140,000 なら使用率 0.7。キー名がスネークケース（フック JSON の形式）であることも確認。
  it('returns context usage data when both values are valid', () => {
    const result = buildContextUsage(200_000, 140_000);
    expect(result).toEqual({
      context_usage: 0.7,
      context_limit: 200_000,
      input_tokens: 140_000,
    });
  });

  // 【補足】以下の undefined 系テストは、ゼロ除算や無意味な比率（負数・NaN）がフックに渡らないことを保証する。
  // モデルのウィンドウサイズが不明なとき（undefined）や、まだ入力トークンが計測されていないとき（0）も該当する。
  it('returns undefined when contextWindowSize is undefined', () => {
    expect(buildContextUsage(undefined, 140_000)).toBeUndefined();
  });

  it('returns undefined when contextWindowSize is 0', () => {
    expect(buildContextUsage(0, 140_000)).toBeUndefined();
  });

  it('returns undefined when inputTokens is 0', () => {
    expect(buildContextUsage(200_000, 0)).toBeUndefined();
  });

  it('returns undefined when inputTokens is negative', () => {
    expect(buildContextUsage(200_000, -5)).toBeUndefined();
  });

  it('returns undefined when inputTokens is NaN', () => {
    expect(buildContextUsage(200_000, NaN)).toBeUndefined();
  });

  it('returns undefined when contextWindowSize is negative', () => {
    expect(buildContextUsage(-1, 140_000)).toBeUndefined();
  });

  // 【補足】入力がウィンドウを超えた場合も 1 に丸めず実際の比率（1.2）を返すことを確認する。
  // フック側が「溢れている」ことを検知できるようにするため。
  it('handles ratio > 1 (tokens exceed window)', () => {
    const result = buildContextUsage(100_000, 120_000);
    expect(result?.context_usage).toBe(1.2);
  });
});
