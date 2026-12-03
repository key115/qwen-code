/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: compression-v2 のテスト用に、モデル選択（ModelSelection）・
// ModelProviderManager・Config の最小限のスタブを作るヘルパー。テスト専用で、vitest の vi.fn() を使う。
// 主な利用元: compact-model.test.ts、auto-compact.test.ts、pipeline-order.test.ts など。
import { vi } from 'vitest';
import type { Config } from '../config/config.js';
import type { WorkspaceContext } from '../utils/workspaceContext.js';
import type { ModelConfig } from '../provider/model/model.js';
import type { ModelSelection } from '../provider/model/modelSelection.js';
import type { ModelSelectContext } from '../provider/model/modelSelectContext.js';
import type { ModelProviderManager } from '../provider/impl/modelProviderManager.js';

// 【補足】コンテキストウィンドウ 200k トークン・出力上限 32k のテスト用モデル選択を作る。
// key と config は引数の既定値（デフォルト引数）で上書き可能。
export function testProviderModelResolution(
  key = 'test-model',
  config: ModelConfig = {},
): ModelSelection {
  return {
    model: {
      source: 'qoder',
      key,
      displayName: key,
      capabilities: {
        tools: true,
        vision: true,
        reasoning: {
          supported: true,
          supportedEfforts: ['none', 'low', 'medium', 'high'],
        },
        contextWindows: [{ tokens: 200_000 }],
      },
      limits: { maxContextTokens: 200_000, maxOutputTokens: 32_000 },
    },
    config,
  };
}

// 【補足】select() は overrideSelection → parentSelection → 既定モデルの順で返すモック。
// `as unknown as ModelProviderManager` は二段階キャストで、必要なメソッドだけ持つオブジェクトを
// 型チェックを迂回してインターフェース型として扱う（テストでの部分モックの常套手段）。
export function testModelProviderManager(): ModelProviderManager {
  return {
    select: vi.fn(
      async (input: ModelSelectContext) =>
        input.overrideSelection ??
        input.parentSelection ??
        testProviderModelResolution(),
    ),
    getModelConfig: vi.fn(() => undefined),
    getModel: vi.fn(
      async (key: string) => testProviderModelResolution(key).model,
    ),
  } as unknown as ModelProviderManager;
}

/** Stable session ownership for compression tests that exercise request guards. （リクエストガードを通す圧縮テスト用に、セッションの所有者情報を固定値で返す。） */
// 【補足】戻り値型 Pick<Config, ...> は Config のうち列挙したメソッドだけを持つ型。
// createModelRequestGuard 等が参照するモデル名・リクエスト識別子・セッション ID が常に同じ値を返すので、
// ガードが「途中でモデル／アカウントが変わった」と誤検知しない。
export function testCompressionConfig(
  manager = testModelProviderManager(),
): Pick<
  Config,
  | 'getModel'
  | 'getModelRequestIdentity'
  | 'getSessionId'
  | 'getModelProviderManager'
  | 'hasModelProviderManager'
  | 'getWorkspaceContext'
  | 'getToolExecutor'
> {
  return {
    getModel: () => 'test-model',
    getModelRequestIdentity: () => 'test-account',
    getSessionId: () => 'test-session',
    getModelProviderManager: () => manager,
    hasModelProviderManager: () => true,
    getWorkspaceContext: () =>
      ({ getDirectories: () => [] }) as unknown as WorkspaceContext,
    getToolExecutor: vi.fn(),
  };
}
