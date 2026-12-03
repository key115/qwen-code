/**
 * @license
 * Copyright 2026 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: Qoder サーバーが返すモデル一覧 JSON（snake_case の生レスポンス）を
// アプリ内部のモデル定義（camelCase）へ変換する mapQoderModelCatalog（./model-catalog.ts）のテスト。
// 本番では qoder/api/client/impl/models/models.ts がモデル一覧 API の応答をこの関数に渡す。
// 変換結果はモデル選択 UI、コンテキストウィンドウ（扱える最大トークン数）、
// 推論（reasoning）努力度の選択肢などに使われるため、マッピングの正確さが重要。
import { describe, expect, it } from 'vitest';

import {
  QoderModelCatalogError,
  mapQoderModelCatalog,
} from './model-catalog.js';

describe('mapQoderModelCatalog', () => {
  // 【補足】入力の qcode 配列には 4 件あるが、
  //   - enable: false のモデル（disabled-model）は除外
  //   - key が無いエントリ（'no key'）は除外
  // されて、結果は 2 件になることを確認する。さらに qwen-max について:
  //   1. is_vl（Vision-Language、画像入力対応）→ isVision、is_reasoning → isReasoning
  //   2. context_config の各段階（200K / 1M）→ contextWindows 配列、is_default の段階 → defaultContextWindow
  //   3. thinking_config.enabled.efforts → reasoning.efforts、is_default の努力度 → defaultEffort
  //   4. thinking_config.disabled が存在 → canDisable: true（思考をオフにできる）
  // のように変換されることを toEqual（完全一致）で検証する。
  // auto モデルは toMatchObject（部分一致）で、省略された項目の既定値（false / 空配列）を確認する。
  it('maps capabilities, context tiers, and defaults', () => {
    const models = mapQoderModelCatalog({
      qcode: [
        {
          key: 'auto',
          display_name: 'Auto',
          is_default: true,
        },
        {
          key: 'qwen-max',
          display_name: 'Qwen Max',
          is_vl: true,
          is_reasoning: true,
          max_input_tokens: 180_000,
          max_output_tokens: 32_000,
          context_config: {
            '200K': { token_count: 200_000 },
            '1M': { token_count: 1_000_000, is_default: true },
          },
          thinking_config: {
            disabled: { description: 'off' },
            enabled: {
              efforts: {
                low: { is_default: true },
                high: {},
              },
            },
          },
        },
        { key: 'disabled-model', enable: false },
        { display_name: 'no key' },
      ],
    });

    expect(models).toHaveLength(2);
    expect(models[0]).toMatchObject({
      key: 'auto',
      displayName: 'Auto',
      isDefault: true,
      isVision: false,
      isReasoning: false,
      contextWindows: [],
    });
    expect(models[1]).toEqual({
      key: 'qwen-max',
      displayName: 'Qwen Max',
      enabled: true,
      isDefault: false,
      isVision: true,
      isReasoning: true,
      contextWindows: [200_000, 1_000_000],
      defaultContextWindow: 1_000_000,
      maxInputTokens: 180_000,
      maxOutputTokens: 32_000,
      reasoning: {
        efforts: ['low', 'high'],
        defaultEffort: 'low',
        canDisable: true,
      },
    });
  });

  // 【補足】期待するトップレベルキー（qcode）が無い応答は API 仕様変更などの異常とみなし、
  // 黙って空リストを返すのではなく QoderModelCatalogError を投げることを確認する。
  it('throws on an invalid response shape', () => {
    expect(() => mapQoderModelCatalog({ models: [] })).toThrow(
      QoderModelCatalogError,
    );
  });
});
