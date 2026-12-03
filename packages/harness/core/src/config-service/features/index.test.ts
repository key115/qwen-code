/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// 【補足】このファイルの役割: 組み込み機能ゲートの登録処理（./index.ts の registerBuiltInFeatures()）の結合テスト。
// initializeConfigService() を呼ぶと、導入済みの設定ソースに対して各機能ゲートが onValueChange() で購読登録されることを確認する。
// モックは使わず本物の EnvConfigService を導入し、vi.spyOn で onValueChange の呼び出しだけを記録している。
import { describe, expect, it, vi } from 'vitest';
import { EnvConfigService } from '../env-config-service.js';
import { AGENTS_MD_SIZE_POLICY_KEY } from './agentsMdSizePolicy.js';
import { MODEL_REQUEST_ZSTD_GATE } from './modelRequestZstd.js';
import { CODE_MODE_FEATURE_GATE } from './codeMode.js';
import { PROMPT_SUGGESTION_FEATURE_GATE } from './promptSuggestion.js';
import { DYNAMIC_TURN_BUDGET_GATE } from './dynamicTurnBudget.js';
import {
  initializeConfigService,
  installConfigService,
  stopConfigService,
} from '../index.js';

describe('config-service/features registration', () => {
  // 【補足】代表的な機能ゲート（agents_md_size_policy / model_request_zstd / code_mode / prompt_suggestion / dynamic_turn_budget）の
  // キーで購読されていること、そして登録対象外のキー（'auto_mode_jev'）では購読されないことを確認する。
  // 購読は「ソースの start() より前」に行われる必要がある（start 時に届く最初の値を取りこぼさないため）。
  // try/finally で、テストが失敗しても必ず stopConfigService() でシングルトン状態を片付ける。
  it('registers Core feature gates against the installed source before it starts', async () => {
    const source = new EnvConfigService();
    const onValueChange = vi.spyOn(source, 'onValueChange');
    installConfigService(source);

    try {
      await initializeConfigService();

      expect(onValueChange).toHaveBeenCalledWith(
        AGENTS_MD_SIZE_POLICY_KEY,
        expect.any(Function),
      );
      expect(onValueChange).not.toHaveBeenCalledWith(
        'auto_mode_jev', expect.any(Function),
      );
      expect(onValueChange).toHaveBeenCalledWith(
        MODEL_REQUEST_ZSTD_GATE,
        expect.any(Function),
      );
      expect(onValueChange).toHaveBeenCalledWith(
        CODE_MODE_FEATURE_GATE,
        expect.any(Function),
      );
      expect(onValueChange).toHaveBeenCalledWith(
        PROMPT_SUGGESTION_FEATURE_GATE,
        expect.any(Function),
      );
      expect(onValueChange).toHaveBeenCalledWith(
        DYNAMIC_TURN_BUDGET_GATE,
        expect.any(Function),
      );
    } finally {
      await stopConfigService();
    }
  });
});
