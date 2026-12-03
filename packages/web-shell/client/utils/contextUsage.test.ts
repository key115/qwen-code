import { describe, expect, it } from 'vitest';
import {
  CONTEXT_USAGE_ERROR_PCT,
  CONTEXT_USAGE_WARNING_PCT,
  getContextUsageLevel,
} from './contextUsage';

// 【補足】このファイルの役割: utils/contextUsage.ts の getContextUsageLevel() の単体テスト。
// この関数はコンテキストウィンドウ（LLM に送れるトークン上限）の使用率（%）を
// 'normal' / 'warning' / 'error' の 3 段階に分類する。入力欄（composer）横の使用率リングと
// /context パネル（components/messages/ContextUsageMessage.tsx など）が同じ関数を共有しているため、
// 境界値がずれると 2 つの画面で色が食い違う。それを防ぐための境界値テスト。

describe('getContextUsageLevel', () => {
  // 【補足】閾値ちょうどの値と閾値 +1 の値を並べ、「>（より大きい）」で判定していることを確かめる。
  it('escalates strictly above each threshold, matching the /context panel', () => {
    // Both thresholds are strict `>`: exactly 60% is still normal and
    // exactly 80% is still warning. The composer ring and the /context
    // panel both consume this helper, so these boundaries are the shared
    // contract between the two surfaces.
    //
    // 日本語
    // どちらの閾値も厳密な `>` 判定: ちょうど 60% はまだ normal、ちょうど 80% はまだ warning。
    // 入力欄のリング表示と /context パネルの両方がこのヘルパーを使うので、
    // この境界は 2 つの画面の間で共有される約束事（contract）になっている。
    expect(getContextUsageLevel(0)).toBe('normal');
    expect(getContextUsageLevel(CONTEXT_USAGE_WARNING_PCT)).toBe('normal');
    expect(getContextUsageLevel(CONTEXT_USAGE_WARNING_PCT + 1)).toBe('warning');
    expect(getContextUsageLevel(CONTEXT_USAGE_ERROR_PCT)).toBe('warning');
    expect(getContextUsageLevel(CONTEXT_USAGE_ERROR_PCT + 1)).toBe('error');
    expect(getContextUsageLevel(150)).toBe('error');
  });
});
