/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: CompressionPipeline.compress()（./pipeline.ts）が各ステージを
// 決められた順序で呼ぶことを検証するテスト。各ステージのモジュールを vi.mock で差し替え、
// 呼ばれた関数名を callOrder 配列に記録して、最後に並び順を比較する。
import {
  testProviderModelResolution,
  testCompressionConfig,
  testModelProviderManager,
} from './provider-test-helpers.js';

import { testRequestConfig } from '../test-utils/model-resolution.js';

/**
 * CTX70 — Multi-stage compression pipeline ordering.
 *
 * The pipeline doc-comment (pipeline.ts:85-92) promises a specific stage
 * order. This test mocks each stage module and asserts the call sequence
 * so future refactors can't silently reorder stages.
 *
 * 日本語
 * CTX70 — 多段階の圧縮パイプラインの実行順序。
 *
 * パイプラインのドキュメントコメント（pipeline.ts:85-92）は特定のステージ順序を約束している。
 * このテストは各ステージのモジュールをモックして呼び出し順を検証し、将来のリファクタリングで
 * ステージの順序が気付かれないまま入れ替わることを防ぐ。
 *
 * 【注意: 実装との差異】基準コミット時点の pipeline.ts の 85-92 行目はステージ順序の説明ではなく
 * SessionStart フック出力の組み立て処理であり、行番号の参照は古くなっている。
 * 実際の順序は CompressionPipeline.compress() の本体で確認すること。
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CompressionStatus } from '../core/turn-events.js';
import type { Message } from './message-types.js';
import { makeAssistant, makeUser } from './test-helpers.js';
import { DEFAULT_COMPRESSION_CONFIG } from './config.js';
import { createEmptyCompressionPipelineState } from './state-store.js';
import type { CompressionStateStore } from './state-store.js';

// 【補足】各モックが呼ばれた順に関数名を積む配列。vi.mock のファクトリから参照するため vi.hoisted で作る。
const { callOrder } = vi.hoisted(() => ({
  callOrder: [] as string[],
}));

// 【補足】以下の 4 つのモックはいずれも vi.importActual で本物のモジュールを読み込み、
// 対象のステージ関数だけを「callOrder に名前を記録して、無害な値を返す」関数に置き換える。
//   - applyToolResultBudget: ツール結果のサイズ予算適用（履歴をそのまま返す）
//   - runAutoCompactStage: 自動圧縮（常に NOOP を返す）
//   - runCompressionCleanup: 失敗追跡の更新（何もしない）
//   - findCompressionBoundary: 境界探索（履歴全体を contents として返す）
vi.mock('./tool-result-budget.js', async () => {
  const actual = await vi.importActual<
    typeof import('./tool-result-budget.js')
  >('./tool-result-budget.js');
  return {
    ...actual,
    applyToolResultBudget: vi.fn(async (history: readonly Message[]) => {
      callOrder.push('applyToolResultBudget');
      return [...history];
    }),
  };
});

vi.mock('./auto-compact.js', async () => {
  const actual =
    await vi.importActual<typeof import('./auto-compact.js')>(
      './auto-compact.js',
    );
  return {
    ...actual,
    runAutoCompactStage: vi.fn(async () => {
      callOrder.push('runAutoCompactStage');
      return {
        newHistory: null,
        info: {
          compressionStatus: CompressionStatus.NOOP,
          originalTokenCount: 0,
          newTokenCount: 0,
        },
      };
    }),
  };
});

// post-compact-restore was retired in favor of `finalizePostCompact()` invoked
// via the onCompressionCompleted hook (see pipeline.ts comment near
// `restoredResult`). The pipeline no longer calls a restore stage of its own,
// so this test no longer expects that step in the call order.
//
// 日本語
// post-compact-restore ステージは廃止され、onCompressionCompleted フック経由で呼ばれる
// `finalizePostCompact()` に置き換えられた（pipeline.ts の `restoredResult` 付近のコメント参照）。
// パイプライン自身はもう復元ステージを呼ばないので、このテストも呼び出し順にその手順を期待しない。

vi.mock('./cleanup.js', async () => {
  const actual =
    await vi.importActual<typeof import('./cleanup.js')>('./cleanup.js');
  return {
    ...actual,
    runCompressionCleanup: vi.fn(async () => {
      callOrder.push('runCompressionCleanup');
    }),
  };
});

vi.mock('./boundary.js', async () => {
  const actual =
    await vi.importActual<typeof import('./boundary.js')>('./boundary.js');
  return {
    ...actual,
    findCompressionBoundary: vi.fn((history: readonly Message[]) => {
      callOrder.push('findCompressionBoundary');
      return {
        contents: [...history],
        prefixContents: [] as Message[],
      };
    }),
  };
});

// 【補足】vi.mock はファイル先頭に巻き上げられるので、ここで import しても上のモックが適用された
// 状態の pipeline.js が読み込まれる。配置は読みやすさのためで、動作上の意味はない。
import { CompressionPipeline, type CompressOptions } from './pipeline.js';

function makeHistory(): Message[] {
  return [
    makeUser([{ type: 'text' as const, text: 'hello' }]),
    makeAssistant([{ type: 'text' as const, text: 'hi' }]),
  ];
}

// 【補足】パイプラインが参照する最小限の設定（セッション ID、トランスクリプトのパス等）を持つスタブ。
function makeConfig(): CompressOptions['config'] {
  return {
    ...testRequestConfig(),
    ...testCompressionConfig(),
    getCompressionConfig: () => DEFAULT_COMPRESSION_CONFIG,
    getSessionId: () => 'session-order',
    getActiveSessionTranscriptPath: () => '/tmp/session-order.jsonl',
    getTargetDir: () => '/tmp/order-test',
  } as unknown as CompressOptions['config'];
}

describe('CompressionPipeline stage ordering [CTX70]', () => {
  beforeEach(() => {
    callOrder.length = 0;
  });

  // 【補足】通常の履歴（user + assistant）を force: true で圧縮すると、
  // 境界探索 → ツール結果予算 → 自動圧縮 → 後始末 の順に 1 回ずつ呼ばれること。
  it('runs stages in the documented order: boundary → budget → autocompact → cleanup', async () => {
    const state = createEmptyCompressionPipelineState();
    const stateStore = {
      getState: vi.fn(() => state),
      saveState: vi.fn(),
    } as unknown as CompressionStateStore;

    const pipeline = new CompressionPipeline(
      { modelProviderManager: testModelProviderManager(), target: 'main' },
      stateStore,
    );

    await pipeline.compress(makeHistory(), {
      modelResolution: testProviderModelResolution('test-model', {}),
      promptId: 'prompt-order',
      force: true,
      config: makeConfig(),
    });

    expect(callOrder).toEqual([
      'findCompressionBoundary',
      'applyToolResultBudget',
      'runAutoCompactStage',
      'runCompressionCleanup',
    ]);
  });

  it('short-circuits before budget/autocompact when boundary has no model turn', async () => {
    const state = createEmptyCompressionPipelineState();
    const stateStore = {
      getState: vi.fn(() => state),
      saveState: vi.fn(),
    } as unknown as CompressionStateStore;

    const pipeline = new CompressionPipeline(
      { modelProviderManager: testModelProviderManager(), target: 'main' },
      stateStore,
    );

    // User-only history: boundary.contents has no assistant role, so the
    // pipeline must exit immediately after boundary detection (pipeline.ts
    // lines 142-147), without running downstream stages.
    //
    // 日本語
    // user だけの履歴: boundary.contents に assistant ロールが無いので、パイプラインは
    // 境界検出の直後に終了し（pipeline.ts の 142-147 行目）、後続のステージを実行してはならない。
    // 【補足】要約すべきモデルの応答がまだ無い状態で圧縮しても意味がないための早期リターン。
    // 行番号の参照は上記と同様に古くなっている可能性がある。
    await pipeline.compress(
      [makeUser([{ type: 'text' as const, text: 'only user' }])],
      {
        modelResolution: testProviderModelResolution('test-model', {}),
        promptId: 'prompt-nomodel',
        force: true,
        config: makeConfig(),
      },
    );

    expect(callOrder).toEqual(['findCompressionBoundary']);
  });
});
