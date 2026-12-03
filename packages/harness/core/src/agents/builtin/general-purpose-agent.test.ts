/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { BRAND_NAME } from '../../config/brand.js';
import { describe, it, expect } from 'vitest';
import { GeneralPurposeAgent } from './general-purpose-agent.js';
import { makeFakeConfig } from '../../test-utils/config.js';

// 【補足】このファイルの役割: 組み込みサブエージェント「general-purpose」（general-purpose-agent.ts）の
// 定義が期待どおりかを確認するテスト。general-purpose は汎用の委譲先で、
// src/agents/registry/agentRegistry.ts で組み込みエージェントとして登録される。

describe('GeneralPurposeAgent', () => {
  // 【補足】次の点を検証している:
  //   - 名前が 'general-purpose'、種別がローカル実行（kind: 'local'）
  //   - モデルは親エージェントと同じものを使う（'inherit'）
  //   - ツールは全許可（['*']）
  //   - システムプロンプトにブランド名・ガイドラインと、
  //     「任された仕事を丸ごと別のサブエージェントに再委譲するな」という指示が入っている
  //     （再委譲を繰り返すと無限に委譲の連鎖が起きたりコストが膨らむため）
  it('should create a valid general-purpose agent definition', () => {
    const config = makeFakeConfig();
    const agent = GeneralPurposeAgent(config);

    expect(agent.name).toBe('general-purpose');
    expect(agent.kind).toBe('local');
    expect(agent.modelConfig.model).toBe('inherit');
    expect(agent.toolConfig?.tools).toEqual(['*']);
    expect(agent.promptConfig.systemPrompt).toContain(BRAND_NAME);
    expect(agent.promptConfig.systemPrompt).toContain('Guidelines');
    expect(agent.promptConfig.systemPrompt).toContain(
      'do not re-delegate your entire assignment',
    );
  });
});
