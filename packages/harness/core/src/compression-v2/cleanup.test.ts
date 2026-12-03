/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: runCompressionCleanup()（./cleanup.ts）の単体テスト。
// runCompressionCleanup() は圧縮パイプラインの最後に呼ばれ、圧縮結果に応じて
// autoCompactTracking（自動圧縮の失敗追跡状態）を更新する。
//   - consecutiveFailures: 連続失敗回数。上限に達するとサーキットブレーカーが開き自動圧縮を止める
//   - lastFailureReason: 最後の失敗理由（ログ・診断用）
//   - blockedReason: 「今のクエリでは再試行しても無駄」な前提条件エラー（クォータ切れ・認証エラー等）
// どの失敗を「1 回の失敗（strike）」として数え、どれを数えずにブロックするか、を検証する。
import {
  testProviderModelResolution,
  testModelProviderManager,
} from './provider-test-helpers.js';

import { describe, expect, it } from 'vitest';
import { CompressionStatus } from '../core/turn-events.js';
import { runCompressionCleanup } from './cleanup.js';
import { createEmptyCompressionPipelineState } from './state-store.js';
import type {
  CompressionPipelineResult,
  CompressionStageContext,
} from './types.js';

// 【補足】trigger（auto / manual / reactive）だけを変えられる最小のステージコンテキスト。
function createContext(
  trigger: CompressionStageContext['input']['trigger'] = 'auto',
): CompressionStageContext {
  return {
    input: {
      modelProviderManager: testModelProviderManager(),
      modelResolution: testProviderModelResolution('test-model'),
      history: [],
      requestPrefixMessages: [],
      promptTokenCount: 0,
      promptId: 'prompt-1',
      force: false,
      trigger,
      autoCompactTracking: { consecutiveFailures: 0 },
      config: {} as CompressionStageContext['input']['config'],
      target: 'main',
      rootSessionId: 'root-session-main',
      sessionScopeId: 'session-main',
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

// 【補足】圧縮結果を模したオブジェクトを作る。failureReason が渡された時だけ info に含める
// （`...(cond && { ... })` は条件が偽ならプロパティを追加しない TypeScript/JS の定番イディオム）。
function createResult(
  compressionStatus: CompressionStatus,
  failureReason?: string,
): CompressionPipelineResult {
  return {
    newHistory: null,
    info: {
      originalTokenCount: 100,
      newTokenCount: 80,
      compressionStatus,
      ...(failureReason !== undefined && { failureReason }),
    },
  };
}

describe('runCompressionCleanup', () => {
  // 【補足】プロバイダーへのアクセス準備の失敗（provider_access）は圧縮自体の問題ではないため、
  // 4 回続けても失敗回数に数えない（サーキットブレーカーを開かない）こと。
  it('does not retain a circuit-breaker strike for an access preparation failure', async () => {
    const context = createContext();
    for (let attempt = 0; attempt < 4; attempt++) {
      await runCompressionCleanup(
        createResult(
          CompressionStatus.COMPRESSION_FAILED_MODEL_REQUEST,
          'provider_access',
        ),
        context,
      );
    }
    expect(context.input.autoCompactTracking).toEqual({
      consecutiveFailures: 0,
    });
  });
  // 【補足】要約が空だった失敗は 1 回の失敗として数え、理由を記録すること。
  it('increments consecutive failures for compression failures', async () => {
    const context = createContext();

    await runCompressionCleanup(
      createResult(CompressionStatus.COMPRESSION_FAILED_EMPTY_SUMMARY),
      context,
    );

    expect(context.input.autoCompactTracking.consecutiveFailures).toBe(1);
    expect(context.input.autoCompactTracking.lastFailureReason).toBe(
      'compression_failed_empty_summary',
    );
  });

  // 【補足】要約用モデルへのリクエスト失敗（理由不明）も 1 回の失敗として数えること。
  it('increments consecutive failures for compaction model request failures', async () => {
    const context = createContext();

    await runCompressionCleanup(
      createResult(CompressionStatus.COMPRESSION_FAILED_MODEL_REQUEST),
      context,
    );

    expect(context.input.autoCompactTracking.consecutiveFailures).toBe(1);
    expect(context.input.autoCompactTracking.lastFailureReason).toBe(
      'compression_failed_model_request',
    );
  });

  // 【補足】レート制限・キュー待ち・ネットワーク・サーバーエラーなどの一時的な失敗は、
  // 内部リトライを使い切った後の結果として 1 回だけ数えること（リトライ回数分は数えない）。
  it.each(['rate_limited', 'model_queued', 'network_error', 'server_error'])(
    'counts exhausted transient model failure %s once',
    async (failureReason) => {
      const context = createContext();

      await runCompressionCleanup(
        createResult(
          CompressionStatus.COMPRESSION_FAILED_MODEL_REQUEST,
          failureReason,
        ),
        context,
      );

      expect(context.input.autoCompactTracking).toEqual({
        consecutiveFailures: 1,
        lastFailureReason: failureReason,
      });
    },
  );

  // 【補足】クォータ切れや認証エラーは、同じクエリ中に再試行しても必ず失敗する。
  // そのため失敗回数は増やさず、blockedReason を立てて現在のクエリ中の再試行だけを止めること。
  it.each([
    ['quota_exhausted', 'quota_exhausted'],
    ['auth_error', 'auth_error'],
  ] as const)(
    'blocks the current query for %s without consuming a strike',
    async (failureReason, blockedReason) => {
      const context = createContext();

      await runCompressionCleanup(
        createResult(
          CompressionStatus.COMPRESSION_FAILED_MODEL_REQUEST,
          failureReason,
        ),
        context,
      );

      expect(context.input.autoCompactTracking).toEqual({
        consecutiveFailures: 0,
        lastFailureReason: failureReason,
        blockedReason,
      });
    },
  );

  // 【補足】ローカルのトークン数計算エラーもブロック扱い（blockedReason: 'local_error'）で、失敗回数は増やさない。
  it('blocks the current query for local token-count errors without a strike', async () => {
    const context = createContext();

    await runCompressionCleanup(
      createResult(CompressionStatus.COMPRESSION_FAILED_TOKEN_COUNT_ERROR),
      context,
    );

    expect(context.input.autoCompactTracking.consecutiveFailures).toBe(0);
    expect(context.input.autoCompactTracking.blockedReason).toBe('local_error');
  });

  // 【補足】ユーザーによる中断（cancelled）は失敗ではないので何も記録しないこと。
  it('does not count cancellation', async () => {
    const context = createContext();

    await runCompressionCleanup(
      createResult(
        CompressionStatus.COMPRESSION_FAILED_MODEL_REQUEST,
        'cancelled',
      ),
      context,
    );

    expect(context.input.autoCompactTracking).toEqual({
      consecutiveFailures: 0,
    });
  });

  // 【補足】サーキットブレーカーは自動圧縮専用なので、手動・リアクティブ圧縮の失敗は数えないこと。
  it.each(['manual', 'reactive'] as const)(
    'does not count %s compaction failures',
    async (trigger) => {
      const context = createContext(trigger);

      await runCompressionCleanup(
        createResult(
          CompressionStatus.COMPRESSION_FAILED_MODEL_REQUEST,
          'rate_limited',
        ),
        context,
      );

      expect(context.input.autoCompactTracking).toEqual({
        consecutiveFailures: 0,
      });
    },
  );

  // 【補足】圧縮に成功したら失敗回数を 0 に戻し、最後の失敗理由も消すこと。
  it('resets consecutive failures after a successful compaction outcome', async () => {
    const context = createContext();
    context.input.autoCompactTracking.consecutiveFailures = 2;
    context.input.autoCompactTracking.blockedReason = 'quota_exhausted';
    context.input.autoCompactTracking.lastFailureReason = 'quota_exhausted';

    await runCompressionCleanup(
      createResult(CompressionStatus.COMPRESSED),
      context,
    );

    expect(context.input.autoCompactTracking.consecutiveFailures).toBe(0);
    expect(context.input.autoCompactTracking.lastFailureReason).toBeUndefined();
  });
});
