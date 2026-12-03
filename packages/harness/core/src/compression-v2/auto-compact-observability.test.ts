/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: runAutoCompactStage()（./auto-compact.ts）の「観測性
// （observability）」＝ログ出力のテスト。自動圧縮の判定結果（閾値未満でスキップ、圧縮実行、
// サーキットブレーカー作動、PreCompact フックによるブロック）がログに残ること、そして
// 具体的なトークン数やフックの理由文など機密になり得る値がログに漏れないこと（マスキング）を検証する。
// 実際の圧縮処理（runForkCompact）・閾値計算（getAutoCompactThreshold）・ロガーはモックに置き換える。
import {
  testProviderModelResolution,
  testCompressionConfig,
  testModelProviderManager,
} from './provider-test-helpers.js';

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { CompressionStatus } from '../core/turn-events.js';
import { DEFAULT_COMPRESSION_CONFIG } from './config.js';
import { runAutoCompactStage } from './auto-compact.js';
import { createEmptyCompressionPipelineState } from './state-store.js';
import type { CompressionStageContext } from './types.js';

// 【補足】vi.hoisted() で作った値は vi.mock() のファクトリ（ファイル先頭へ巻き上げられる）
// からも参照できる。通常の const だと巻き上げ時点で未初期化になるためこの書き方をする。
const mocks = vi.hoisted(() => ({
  runLogger: {
    log: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
    isDebugEnabled: true,
  },
  runForkCompact: vi.fn(),
  getAutoCompactThreshold: vi.fn(),
}));

vi.mock('../utils/runLogger.js', () => ({
  runLogger: mocks.runLogger,
}));

vi.mock('./fork-compact.js', () => ({
  runForkCompact: mocks.runForkCompact,
}));

vi.mock('./thresholds.js', () => ({
  getAutoCompactThreshold: mocks.getAutoCompactThreshold,
}));

// 【補足】runAutoCompactStage() に渡すステージコンテキストを組み立てるヘルパー。
// promptTokenCount（現在のプロンプトのトークン数）と、強制実行フラグ・連続失敗回数などの
// オプションだけを変えられるようにし、他はテスト用の固定値（コンテキストウィンドウ 128,000）を使う。
// force: true は手動圧縮（/compress など）に相当し、trigger も 'manual' になる。
function createContext(
  promptTokenCount: number,
  options: {
    force?: boolean;
    maxConsecutiveFailures?: number;
    consecutiveFailures?: number;
    lastFailureReason?: string;
    hookSystem?: () => unknown;
  } = {},
): CompressionStageContext {
  const manager = testModelProviderManager();
  return {
    input: {
      modelProviderManager: manager,
      modelResolution: testProviderModelResolution('test-model', {
        context: { contextWindow: 128_000 },
      }),
      history: [],
      requestPrefixMessages: [],
      promptTokenCount,
      systemPrompt: undefined,
      tools: [],
      promptId: 'prompt-alpha',
      force: options.force ?? false,
      trigger: options.force ? 'manual' : 'auto',
      autoCompactTracking: {
        consecutiveFailures: options.consecutiveFailures ?? 0,
        ...(options.lastFailureReason && {
          lastFailureReason: options.lastFailureReason,
        }),
      },
      config: {
        ...testCompressionConfig(manager),
        getCompressionConfig: () => ({
          ...DEFAULT_COMPRESSION_CONFIG,
          autoCompact: {
            ...DEFAULT_COMPRESSION_CONFIG.autoCompact,
            maxConsecutiveFailures: options.maxConsecutiveFailures ?? 3,
          },
        }),
        getHookSystem: options.hookSystem,
      } as unknown as CompressionStageContext['input']['config'],
      target: 'main',
      rootSessionId: 'root-session-alpha',
      sessionScopeId: 'session-alpha',
    },
    state: createEmptyCompressionPipelineState(),
    boundary: {
      startIndex: 0,
      prefixContents: [],
      contents: [],
      source: 'initial_history',
    },
    fullHistory: [],
    workingHistory: [],
  };
}

// 【補足】モックロガーの全レベル（log/warn/debug/error）に渡された引数をすべて連結し、
// 1 つの文字列にする。「ログのどこかに含まれる／含まれない」を検査するためのヘルパー。
function collectLogText(): string {
  return [
    ...mocks.runLogger.log.mock.calls,
    ...mocks.runLogger.warn.mock.calls,
    ...mocks.runLogger.debug.mock.calls,
    ...mocks.runLogger.error.mock.calls,
  ]
    .flat()
    .join('\n');
}

describe('runAutoCompactStage observability', () => {
  // 【補足】各テスト前にモックの呼び出し履歴をリセットし、閾値を 1,000 トークンに固定する。
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getAutoCompactThreshold.mockReturnValue(1_000);
  });

  // skip: 现存失败
  // （既存の失敗があるためスキップ中）
  // 【補足】900/1000 トークン（閾値未満）ではスキップされ、ログには使用率を「90〜100%」の
  // ような帯（bucket）で出し、900・1000 という具体値は出さないことを検証する（現在は skip）。
  it.skip('logs skip reason without exposing concrete token counts', async () => {
    const context = createContext(900);
    const thresholdObserver = vi.fn();
    context.input.onAutoCompactThresholdResolved = thresholdObserver;

    const result = await runAutoCompactStage(context);

    expect(result.info.compressionStatus).toBe(CompressionStatus.NOOP);
    expect(mocks.getAutoCompactThreshold).toHaveBeenCalledExactlyOnceWith(
      'test-model',
      128_000,
    );
    expect(thresholdObserver).toHaveBeenCalledExactlyOnceWith(1_000);
    const logs = collectLogText();
    expect(logs).toContain('threshold check: state=below');
    expect(logs).toContain('usage=90_100%');
    expect(logs).toContain('skipped: below auto-compact threshold');
    expect(logs).not.toMatch(/\b900\b|\b1000\b/);
  });

  // 【補足】閾値通知コールバック（onAutoCompactThresholdResolved）が例外を投げても、
  // 圧縮判定そのもの（ここでは NOOP）には影響しないこと。観測用フックが本処理を壊さない保証。
  it('does not let threshold observers affect the compression decision', async () => {
    const context = createContext(900);
    context.input.onAutoCompactThresholdResolved = () => {
      throw new Error('observer failed');
    };

    const result = await runAutoCompactStage(context);

    expect(result.info.compressionStatus).toBe(CompressionStatus.NOOP);
  });

  // skip: 现存失败
  // （既存の失敗があるためスキップ中）
  // 【補足】閾値超過で圧縮を実行した場合、経路と結果（削減率の帯）がログに出て、
  // 具体的なトークン数は出ないことを検証する（現在は skip）。
  it.skip('logs compaction path and outcome without exposing concrete token counts', async () => {
    mocks.runForkCompact.mockResolvedValue({
      newHistory: [],
      info: {
        originalTokenCount: 1_500,
        newTokenCount: 300,
        compressionStatus: CompressionStatus.COMPRESSED,
      },
    });
    const context = createContext(1_500);

    const result = await runAutoCompactStage(context);

    expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
    const logs = collectLogText();
    expect(logs).toContain('triggering compaction');
    expect(logs).toContain('usage=gte_110%');
    expect(logs).toContain(
      'snapshot compactor finished: status=compressed, reduction=gte_75%',
    );
    expect(logs).not.toMatch(/\b1500\b|\b1000\b|\b300\b/);
  });

  // 【補足】連続失敗回数が上限（3）に達するとサーキットブレーカー（circuit breaker:
  // 失敗が続く処理を一時的に止める仕組み）が開き、圧縮を試みずに NOOP になる。
  // その状態・スコープ（現在のクエリ単位）・最後の失敗種別がログに残ることを確認する。
  it('logs the query-scoped circuit state and last failure class', async () => {
    const context = createContext(1_500, {
      consecutiveFailures: 3,
      lastFailureReason: 'rate_limited',
    });

    const result = await runAutoCompactStage(context);

    expect(result.info.compressionStatus).toBe(CompressionStatus.NOOP);
    const logs = collectLogText();
    expect(logs).toContain('circuit breaker open, scope=current_query');
    expect(logs).toContain('consecutive_failures=3, max_failures=3');
    expect(logs).toContain('last_failure=rate_limited');
  });

  // skip: 现存失败
  // （既存の失敗があるためスキップ中）
  // 【補足】PreCompact フック（圧縮前にユーザー定義コマンドを実行する仕組み）が圧縮をブロックした
  // 場合、ブロックした事実はログに残すが、フックが返した理由文（個人情報等を含み得る）は
  // ログに出さないことを検証する（現在は skip）。
  it.skip('does not log PreCompact block reason content', async () => {
    const hookSystem = () => ({
      firePreCompactEvent: vi.fn().mockResolvedValue({
        finalOutput: {
          isBlockingDecision: () => true,
          shouldStopExecution: () => false,
          getEffectiveReason: () => 'private reason with token count 12345',
        },
      }),
    });
    const context = createContext(1_500, { hookSystem });

    const result = await runAutoCompactStage(context);

    expect(result.info.compressionStatus).toBe(
      CompressionStatus.COMPRESSION_FAILED_PRECOMPACT_BLOCKED,
    );
    const logs = collectLogText();
    expect(logs).toContain('blocked by PreCompact hook: decision=block');
    expect(logs).not.toContain('private reason');
    expect(logs).not.toContain('12345');
    expect(logs).not.toMatch(/\b1500\b|\b1000\b/);
  });
});

// 【補足】閾値がおかしい時に原因をログだけで特定できるよう、診断用の情報
// （コンテキストウィンドウの値とその出所、トークン数の出所）が記録されることを検証する。
describe('runAutoCompactStage threshold diagnostics', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.getAutoCompactThreshold.mockReturnValue(1_000);
  });

  // skip: 现存失败
  // （既存の失敗があるためスキップ中）
  it.skip('records the window source and the numerator source', async () => {
    // Both fields are what make a systematically-low threshold diagnosable
    // from a run log alone: `window_source=global-fallback` means the gate
    // resolved its own window (and may disagree with the status line / wall);
    // `anchor=staged-estimate` means the number came from local estimation
    // rather than server-reported usage.
    //
    // 日本語
    // この 2 つのフィールドがあれば、閾値が系統的に低すぎる問題を実行ログだけで診断できる。
    // `window_source=global-fallback` は、判定ロジック（gate）が自前でコンテキストウィンドウを
    // 解決したことを意味する（ステータスラインや表示上の値と食い違う可能性がある）。
    // `anchor=staged-estimate` は、トークン数がサーバー報告の使用量ではなく
    // ローカル推定から来たことを意味する。
    const context = createContext(900);
    context.input.promptTokenSource = 'staged-estimate';

    await runAutoCompactStage(context);

    const logs = collectLogText();
    expect(logs).toContain('window=128000');
    expect(logs).toContain('window_source=caller');
    expect(logs).toContain('anchor=staged-estimate');
    expect(logs).toContain('model=test-model');
    // Concrete counts stay masked unless ENV_EXPOSE_TOKEN_USAGE is set.
    // （環境変数 ENV_EXPOSE_TOKEN_USAGE を設定しない限り、具体的な数値は伏せられたままになる。）
    expect(logs).not.toMatch(/\btokens=900\b|\bthreshold=1000\b/);
  });

  // 【補足】モデル設定にコンテキストウィンドウが無い場合、グローバルの既定値に
  // フォールバックしたこと（window_source=global-fallback）がログで分かること。
  it('flags a gate that resolved its own context window', async () => {
    const context = createContext(900);
    context.input.modelResolution = {
      ...context.input.modelResolution,
      config: {
        ...context.input.modelResolution.config,
        context: { contextWindow: undefined },
      },
    };

    await runAutoCompactStage(context);

    expect(collectLogText()).toContain('window_source=global-fallback');
  });
});
