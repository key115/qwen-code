/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import { tipRegistry, type TipContext } from './tipRegistry.js';

// 【補足】このファイルの役割: tips/tipRegistry.ts に登録されたヒントのうち、コンテキストウィンドウ
// （LLM に一度に渡せるトークン量）の使用率に応じて出る 3 つのヒント
// （compress-intro / context-high / context-critical）の表示条件 isRelevant() を検証する。
// 閾値 warn/auto/hard は自動圧縮（auto-compaction）の 3 段階の境界で、本番では
// ui/hooks/useContextualTips.ts が computeThresholds(contextWindowSize) で計算して渡す。
// ヒントの出る範囲がこの閾値とずれると「圧縮済みなのに警告が出る」などの不整合が起きるため、
// 境界の前後の値で true/false をテストしている。

// 【補足】各テストの土台になるコンテキスト。`: TipContext` で型注釈しておくことで、
// 必須プロパティの書き漏れがコンパイルエラーになる。各テストでは
// `{ ...baseCtx, lastPromptTokenCount: N }`（スプレッド構文で複製して一部だけ上書き）で使う。
// 閾値は warn=147k < auto=167k < hard=177k の順。
const baseCtx: TipContext = {
  lastPromptTokenCount: 0,
  contextWindowSize: 200_000,
  sessionPromptCount: 10,
  sessionCount: 1,
  platform: 'darwin',
  thresholds: {
    warn: 147_000,
    auto: 167_000,
    hard: 177_000,
    effectiveWindow: 180_000,
  },
};

// 【補足】登録済みヒントを ID で取り出す。末尾の `!` は非 null アサーション
// （find() の戻り値 `T | undefined` から undefined を除外したことにする TypeScript 構文）。
function tipById(id: string) {
  return tipRegistry.find((t) => t.id === id)!;
}

describe('context-* tip thresholds align with computeThresholds', () => {
  // 【補足】compress-intro は warn 以上 auto 未満のときだけ表示される（/compress の紹介）。
  // 100k（warn 未満）→ false、150k（範囲内）→ true、168k（auto 以上）→ false。
  it('compress-intro fires between warn and auto', () => {
    const t = tipById('compress-intro');
    expect(t.isRelevant({ ...baseCtx, lastPromptTokenCount: 100_000 })).toBe(
      false,
    );
    expect(t.isRelevant({ ...baseCtx, lastPromptTokenCount: 150_000 })).toBe(
      true,
    );
    expect(t.isRelevant({ ...baseCtx, lastPromptTokenCount: 168_000 })).toBe(
      false,
    );
  });

  // 【補足】context-high は auto 以上 hard 未満で表示される。170k → true、178k（hard 以上）→ false。
  it('context-high fires between auto and hard', () => {
    const t = tipById('context-high');
    expect(t.isRelevant({ ...baseCtx, lastPromptTokenCount: 150_000 })).toBe(
      false,
    );
    expect(t.isRelevant({ ...baseCtx, lastPromptTokenCount: 170_000 })).toBe(
      true,
    );
    expect(t.isRelevant({ ...baseCtx, lastPromptTokenCount: 178_000 })).toBe(
      false,
    );
  });

  // 【補足】context-critical は hard 以上で表示される（上限なし）。
  it('context-critical fires at or above hard', () => {
    const t = tipById('context-critical');
    expect(t.isRelevant({ ...baseCtx, lastPromptTokenCount: 170_000 })).toBe(
      false,
    );
    expect(t.isRelevant({ ...baseCtx, lastPromptTokenCount: 178_000 })).toBe(
      true,
    );
  });

  it('falls back gracefully when thresholds undefined (legacy callers)', () => {
    const ctx = { ...baseCtx, thresholds: undefined };
    // All three context-* tips return false when thresholds are missing
    // (the comparison would be unsafe without them).
    //
    // 日本語
    // 閾値が渡されていない場合、context-* 系の 3 つのヒントはすべて false を返す
    // （閾値なしでは比較が安全に行えないため）。
    // 【補足】thresholds は TipContext 上で省略可能（`?`）なので、古い呼び出し元が渡さなくても
    // 例外にならず、単に表示されないことを確認している。
    expect(tipById('compress-intro').isRelevant(ctx)).toBe(false);
    expect(tipById('context-high').isRelevant(ctx)).toBe(false);
    expect(tipById('context-critical').isRelevant(ctx)).toBe(false);
  });

  it('compress-intro additionally gates on sessionPromptCount > 5', () => {
    const t = tipById('compress-intro');
    // Above warn, below auto, but session is too new.
    // warn 以上 auto 未満だが、セッション内のプロンプト回数がまだ少ない（5 以下）ので表示しない。
    expect(
      t.isRelevant({
        ...baseCtx,
        lastPromptTokenCount: 150_000,
        sessionPromptCount: 3,
      }),
    ).toBe(false);
    expect(
      t.isRelevant({
        ...baseCtx,
        lastPromptTokenCount: 150_000,
        sessionPromptCount: 6,
      }),
    ).toBe(true);
  });
});
