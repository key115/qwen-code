/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: modelThinkingUtils.ts の ModelThinkingUtils（思考〔thinking/reasoning〕設定を解釈する静的ユーティリティ）のテスト。
// 設定には「effort（推論の強さ: none/low/medium/high/xhigh/max）」と「thinking（disabled/enabled+予算トークン/adaptive）」の
// 2 つの表現が混在しうる。各トランスポートのリクエストファクトリー（transport/impl/*-factory）は API ごとにどちらか一方しか
// 送れないため、このユーティリティで「思考は無効か」「実際に有効か」「単一の effort 値にするとどれか」を統一的に判定する。
// describe/it 名は中国語の文字列リテラル（変更不可）なので、直前に日本語訳を付けている。
import { describe, expect, it } from 'vitest';
import type { Model } from '../model/model.js';
import { ModelThinkingUtils } from './modelThinkingUtils.js';

// 【補足】思考対応（supported）の有無だけを切り替えたテスト用モデルを作るヘルパー。
function model(supported: boolean): Model {
  return {
    source: 'local',
    key: 'example',
    displayName: 'Example',
    capabilities: {
      tools: true,
      vision: false,
      reasoning: { supported, supportedEfforts: [] },
      contextWindows: [],
    },
    limits: { maxContextTokens: 200_000 },
  };
}

describe('ModelThinkingUtils', () => {
  // 【補足】訳: 「effort 'none' または thinking 'disabled' を明示的な無効化とみなし、無効化は他の effort 指定より優先する」。
  // effort: 'high' でも thinking: disabled があれば無効、adaptive は無効扱いしないことを確認。
  it('档位 none 或思考 disabled 视为显式关闭，关闭优先于其余档位', () => {
    expect(ModelThinkingUtils.isDisabled({})).toBe(false);
    expect(
      ModelThinkingUtils.isDisabled({ reasoning: { effort: 'none' } }),
    ).toBe(true);
    expect(
      ModelThinkingUtils.isDisabled({
        reasoning: { effort: 'high', thinking: { type: 'disabled' } },
      }),
    ).toBe(true);
    expect(
      ModelThinkingUtils.isDisabled({
        reasoning: { thinking: { type: 'adaptive' } },
      }),
    ).toBe(false);
  });

  // 【補足】訳: 「実際に有効になるのは、モデルが思考に対応し、かつ設定で無効化されていない場合」。
  // 未指定（{}）は対応モデルなら有効、非対応モデルは effort: 'high' を指定しても無効。
  it('实际开启需要模型支持思考且配置未关闭', () => {
    expect(ModelThinkingUtils.isEnabled(model(true), {})).toBe(true);
    expect(
      ModelThinkingUtils.isEnabled(model(true), {
        reasoning: { thinking: { type: 'enabled', budgetTokens: 4096 } },
      }),
    ).toBe(true);
    expect(
      ModelThinkingUtils.isEnabled(model(true), {
        reasoning: { effort: 'none' },
      }),
    ).toBe(false);
    expect(
      ModelThinkingUtils.isEnabled(model(false), {
        reasoning: { effort: 'high' },
      }),
    ).toBe(false);
  });

  // 【補足】訳: 「単一の effort 値の決定: 無効化なら 'none'、次に明示 effort、最後に予算トークンから推定」。
  // 予算からの換算境界: 〜1024→low、〜8192→medium、〜24576→high、〜49152→xhigh、それを超えると max。
  // 何も指定が無い場合や adaptive の場合は undefined（API に effort を送らない）。
  it('单一档位：关闭为 none，其次显式档位，最后由预算推导', () => {
    expect(ModelThinkingUtils.resolveEffort({})).toBeUndefined();
    expect(
      ModelThinkingUtils.resolveEffort({
        reasoning: { thinking: { type: 'adaptive' } },
      }),
    ).toBeUndefined();
    expect(
      ModelThinkingUtils.resolveEffort({
        reasoning: { effort: 'high', thinking: { type: 'disabled' } },
      }),
    ).toBe('none');
    expect(
      ModelThinkingUtils.resolveEffort({
        reasoning: {
          effort: 'low',
          thinking: { type: 'enabled', budgetTokens: 60_000 },
        },
      }),
    ).toBe('low');
    const fromBudget = (budgetTokens: number) =>
      ModelThinkingUtils.resolveEffort({
        reasoning: { thinking: { type: 'enabled', budgetTokens } },
      });
    expect(fromBudget(1024)).toBe('low');
    expect(fromBudget(8192)).toBe('medium');
    expect(fromBudget(24_576)).toBe('high');
    expect(fromBudget(49_152)).toBe('xhigh');
    expect(fromBudget(49_153)).toBe('max');
  });
});
