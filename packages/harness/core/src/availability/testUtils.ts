/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: テスト専用ヘルパー。ModelAvailabilityService の全メソッドを vi.fn() に
// 置き換えたモックを作る。主な利用元は utils/retry.test.ts。本番コードからは import しない。
import { vi } from 'vitest';
import type {
  ModelAvailabilityService,
  ModelSelectionResult,
} from './modelAvailabilityService.js';

/**
 * Test helper to create a fully mocked ModelAvailabilityService.
 *
 * 日本語
 * 全メソッドをモックした ModelAvailabilityService を作るテスト用ヘルパー。
 * 【補足】selectFirstAvailable() だけは引数 selection を返すよう設定する（既定は「選択なし」）。
 * private フィールドを持つクラス型へは直接代入できないため、`as unknown as` で二段キャストしている。
 * 【注意: 実装との差異】「fully mocked」とあるが reset() はモックに含まれていない。
 */
export function createAvailabilityServiceMock(
  selection: ModelSelectionResult = { selectedModel: null, skipped: [] },
): ModelAvailabilityService {
  const service = {
    markTerminal: vi.fn(),
    markHealthy: vi.fn(),
    markRetryOncePerTurn: vi.fn(),
    consumeStickyAttempt: vi.fn(),
    snapshot: vi.fn(),
    resetTurn: vi.fn(),
    selectFirstAvailable: vi.fn().mockReturnValue(selection),
  };

  return service as unknown as ModelAvailabilityService;
}
