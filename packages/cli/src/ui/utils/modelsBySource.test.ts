/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import {
  MAIN_SOURCE,
  type ModelMetrics,
  type ModelMetricsCore,
} from '@qwen-code/qwen-code-core';
import { flattenModelsBySource } from './modelsBySource.js';

// 【補足】このファイルの役割: modelsBySource.ts の flattenModelsBySource の単体テスト。
// この関数はモデル別メトリクス（ModelMetrics、内部に source 別の内訳 bySource を持つ）を、
// /stats 画面（components/ModelStatsDisplay.tsx、StatsDisplay.tsx）の表の行
// { key, label, billableOutputTokens, ... } の配列に平坦化する。
// source は呼び出し元の区別で、MAIN_SOURCE（'main'）がメイン会話、それ以外はサブエージェント等。
// ラベル付け・並び順・React の key の一意性・課金トークンの割り当てを検証する。

// 【補足】以下はテスト用のメトリクス生成ヘルパー。
// emptyCore: すべて 0 の ModelMetricsCore を返す。
// coreWithRequests: リクエスト数だけ指定したもの（行の表示有無の判定に使われる）。
// makeModel: source 別の内訳から、合計リクエスト数を集計した ModelMetrics を作る。
const emptyCore = (): ModelMetricsCore => ({
  api: { totalRequests: 0, totalErrors: 0, totalLatencyMs: 0 },
  tokens: {
    prompt: 0,
    candidates: 0,
    total: 0,
    cached: 0,
    thoughts: 0,
  },
});

const coreWithRequests = (requests: number): ModelMetricsCore => ({
  ...emptyCore(),
  api: { totalRequests: requests, totalErrors: 0, totalLatencyMs: 0 },
});

const makeModel = (
  bySource: Record<string, ModelMetricsCore>,
): ModelMetrics => {
  const totalRequests = Object.values(bySource).reduce(
    (sum, m) => sum + m.api.totalRequests,
    0,
  );
  return {
    ...emptyCore(),
    api: { totalRequests, totalErrors: 0, totalLatencyMs: 0 },
    bySource,
  };
};

describe('flattenModelsBySource', () => {
  // 【補足】第 2 引数の課金対象出力トークン数（billableOutputTokens）が、元のモデル名（raw key）で
  // 引かれて各行に付くことを 4 パターンで確認する:
  //   1. 集約（main のみ → 1 行にまとめる）: モデル合計の total（30）
  //   2. 分割（main と agent::child の 2 行）: source 別の値（0 と 30）
  //   3. bySource が空の集計フォールバック: total（30）
  //   4. 第 2 引数を省略: undefined（表示しない）
  it('attaches raw-key billing to collapsed, split, and aggregate fallback entries', () => {
    const model = 'model-001';
    const counts = {
      [model]: { total: 30, bySource: { main: 0, 'agent::child': 30 } },
    };
    const main = coreWithRequests(1);
    expect(
      flattenModelsBySource({ [model]: makeModel({ main }) }, counts)[0]
        .billableOutputTokens,
    ).toBe(30);
    expect(
      flattenModelsBySource(
        { [model]: makeModel({ main, 'agent::child': main }) },
        counts,
      ).map((entry) => entry.billableOutputTokens),
    ).toEqual([0, 30]);
    expect(
      flattenModelsBySource({ [model]: { ...main, bySource: {} } }, counts)[0]
        .billableOutputTokens,
    ).toBe(30);
    expect(
      flattenModelsBySource({ [model]: makeModel({ main }) })[0]
        .billableOutputTokens,
    ).toBeUndefined();
  });

  it('omits models with zero requests', () => {
    const entries = flattenModelsBySource({
      'idle-model': makeModel({}),
    });
    expect(entries).toEqual([]);
  });

  // 【補足】セッション全体で main 以外の source が無ければ「(main)」を付けずモデル名だけの行にする。
  it('collapses to plain label when no non-main source exists in the session', () => {
    const entries = flattenModelsBySource({
      'glm-5': makeModel({ [MAIN_SOURCE]: coreWithRequests(3) }),
      'qwen-max': makeModel({ [MAIN_SOURCE]: coreWithRequests(2) }),
    });
    expect(entries.map((e) => e.label)).toEqual(['glm-5', 'qwen-max']);
    expect(entries.map((e) => e.key)).toEqual(['glm-5', 'qwen-max']);
  });

  // 【補足】どれか 1 つのモデルにでも main 以外の source があれば、表の見た目を揃えるため
  // 全モデルの行を「モデル名 (source)」形式に分割する（モデル単位ではなくセッション単位の規則）。
  it('splits every row when any model has a non-main source (session-wide rule)', () => {
    const entries = flattenModelsBySource({
      'glm-5': makeModel({ [MAIN_SOURCE]: coreWithRequests(2) }),
      'qwen-plus': makeModel({ researcher: coreWithRequests(1) }),
    });
    expect(entries.map((e) => e.label)).toEqual([
      'glm-5 (main)',
      'qwen-plus (researcher)',
    ]);
  });

  it('orders sources with MAIN_SOURCE first then alphabetically', () => {
    const entries = flattenModelsBySource({
      'glm-5': makeModel({
        bravo: coreWithRequests(1),
        [MAIN_SOURCE]: coreWithRequests(2),
        alpha: coreWithRequests(1),
      }),
    });
    expect(entries.map((e) => e.label)).toEqual([
      'glm-5 (main)',
      'glm-5 (alpha)',
      'glm-5 (bravo)',
    ]);
  });

  it('produces distinct keys when two raw model names normalize to the same label', () => {
    // `normalizeModelName` strips `-001`, so `foo` and `foo-001` both render
    // as the label `foo`. The React key must still be unique across entries.
    // `normalizeModelName` は `-001` を取り除くため、`foo` と `foo-001` はどちらもラベル `foo` になる。
    // それでも React の key はエントリ間で一意でなければならない（重複すると React が警告し、
    // 行の再利用が誤る）。key には正規化前の元のモデル名を使う。
    const entries = flattenModelsBySource({
      foo: makeModel({ [MAIN_SOURCE]: coreWithRequests(1) }),
      'foo-001': makeModel({ [MAIN_SOURCE]: coreWithRequests(1) }),
    });
    expect(entries).toHaveLength(2);
    expect(entries.map((e) => e.label)).toEqual(['foo', 'foo']);
    const keys = entries.map((e) => e.key);
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys).toEqual(['foo', 'foo-001']);
  });

  // 【補足】分割時の key は「モデル名::source」形式になり、異なるモデルで同じ source 名（alpha）でも衝突しない。
  it('produces distinct keys across (model, source) pairs in the split case', () => {
    const entries = flattenModelsBySource({
      'glm-5': makeModel({
        [MAIN_SOURCE]: coreWithRequests(1),
        alpha: coreWithRequests(1),
      }),
      'qwen-plus': makeModel({
        alpha: coreWithRequests(1),
      }),
    });
    const keys = entries.map((e) => e.key);
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys).toEqual(['glm-5::main', 'glm-5::alpha', 'qwen-plus::alpha']);
  });

  it('falls back to the aggregate when bySource is empty (defensive)', () => {
    // Callers shouldn't hit this, but the helper should still produce a
    // usable row rather than dropping the model.
    // 通常の呼び出し元がこの状態になることはないはずだが、ヘルパーはモデルを捨てずに
    // 集計値から使える行を作るべきである（防御的な実装の確認）。
    const entries = flattenModelsBySource({
      'glm-5': {
        ...coreWithRequests(1),
        bySource: {},
      },
    });
    expect(entries).toHaveLength(1);
    expect(entries[0]?.label).toBe('glm-5');
    expect(entries[0]?.key).toBe('glm-5');
  });
});
