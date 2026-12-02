/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { getEventListeners } from 'node:events';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { LlmChat } from './llm-chat.js';
import { runAgentLoop } from './agent-loop.js';
import { SendMessageType, type LlmClient } from './client.js';
import { CompressionStatus, LlmEventType, Turn } from './turn.js';
import type { Config } from '../config/config.js';
import { ChatCompressionService } from '../services/chatCompressionService.js';
import { modelChunk } from '../test-utils/model-fixtures.js';

// 【補足】このファイルの役割: プロバイダー（LLM API）が応答の確立中・読み取り中・クローズ中に停止（stall）した状態で
// ユーザーがキャンセル（AbortSignal の abort）したとき、
//   1. エージェントループ（agent-loop.ts の runAgentLoop）が上限時間内に 'cancelled' で終わり次のプロンプトを受け付けること
//   2. 後から遅れて届いた古いデータ（'OLD LATE DATA'）が履歴・記録・トークン数・UI 通知に混入しないこと
//   3. abort イベントリスナーがリークしないこと
// を、手続き型ループとイベントバス型ループの両方で検証する結合テスト。
// 実物の LlmChat / Turn / runAgentLoop を使い、Config とコンテンツ生成器（generateContentStream）だけを偽物にしている。

// 【補足】スリープ抑止（OS のスリープを防ぐ仕組み）はテストでは不要なので何もしない偽実装に差し替える。
vi.mock('../services/sleepInhibitor.js', () => ({
  acquireSleepInhibitor: () => ({ release: () => {} }),
}));

afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

// 【補足】外部から resolve できる Promise を作るヘルパー（いわゆる Deferred）。
// プロバイダーの停止状態を作り、任意のタイミングで解放するために使う。
// `let resolve!: () => void` の `!` は「代入前に使わない」ことをコンパイラに約束する明確な代入アサーション。
function held() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => (resolve = done));
  return { promise, resolve };
}

// 【補足】`describe.each` で同じテスト群を 2 つのループ実装（procedural / event-bus）に対して実行する。
// タイトルの `$loop` は各行オブジェクトの loop プロパティに置換される。
describe.each([
  { loop: 'procedural', useEventBus: false },
  { loop: 'event-bus', useEventBus: true },
])('$loop model cancellation', ({ useEventBus }) => {
  // 【補足】停止させる段階（stage）:
  //   - establish: ストリーム確立（generateContentStream の Promise 解決）前で停止
  //   - establish-error: 確立前で停止し、解放後に 503 エラーを投げる
  //   - read: 1 チャンク目を返した後、次のチャンクの読み取りで停止
  //   - close: 1 チャンク目の後、abort を待ってからストリームの後始末（finally）で停止
  it.each(['establish', 'establish-error', 'read', 'close'] as const)(
    'releases the next prompt during a stalled provider %s and discards late state',
    async (stage) => {
      // 【補足】偽タイマーにして、キャンセル後の上限待ち時間を advanceTimersByTimeAsync で即座に進められるようにする。
      vi.useFakeTimers();
      const release = held();
      const cancelled = held();
      const parent = new AbortController();
      parent.signal.addEventListener('abort', () => cancelled.resolve(), {
        once: true,
      });
      const establishing = stage.startsWith('establish');
      const providerClosed = vi.fn();
      // 【補足】1 回目の呼び出しは停止する古いストリーム（遅れて 'OLD LATE DATA' と大きなトークン数を返す）、
      // 2 回目は次のプロンプト用の正常なストリーム。mockImplementationOnce で呼び出し順に挙動を変えている。
      const generateContentStream = vi
        .fn()
        .mockImplementationOnce(async () => {
          if (establishing) await release.promise;
          if (stage === 'establish-error') {
            throw Object.assign(new Error('late provider unavailable'), {
              status: 503,
            });
          }
          return (async function* () {
            try {
              if (!establishing) {
                yield modelChunk([{ text: 'visible before abort' }]);
                await (stage === 'close' ? cancelled.promise : release.promise);
              }
              yield modelChunk([{ text: 'OLD LATE DATA' }], 'STOP', {
                promptTokenCount: 9999,
                candidatesTokenCount: 999,
                totalTokenCount: 10998,
              });
            } finally {
              if (stage === 'close') await release.promise;
              providerClosed();
            }
          })();
        })
        .mockImplementationOnce(async () =>
          (async function* () {
            yield modelChunk([{ text: 'new response' }], 'STOP', {
              promptTokenCount: 21,
              candidatesTokenCount: 2,
              totalTokenCount: 23,
            });
          })(),
        );
      const generator = { generateContentStream };
      // 【補足】LlmChat / runAgentLoop が参照する Config のメソッドだけを持つ最小限の偽オブジェクト。
      const config = {
        getSessionId: () => 'verification-session',
        getTelemetryLogPromptsEnabled: () => false,
        getUsageStatisticsEnabled: () => false,
        getDebugMode: () => false,
        getContentGeneratorConfig: () => ({
          authType: 'gemini',
          model: 'test-model',
        }),
        getModel: () => 'test-model',
        getModelRouteIdentity: () => 'test-model@test',
        setModel: () => {},
        getProjectRoot: () => '/tmp/verify-pr-17145',
        getTargetDir: () => '/tmp/verify-pr-17145',
        getCliVersion: () => '1.0.0',
        storage: { getProjectTempDir: () => '/tmp/verify-pr-17145' },
        getToolRegistry: () => ({ getTool: () => undefined }),
        getContentGenerator: () => generator,
        getEffectiveInputModalities: () => ({ image: true }),
        getBaseLlmClient: () => undefined,
        getModelFallbacks: () => [],
        getChatCompression: () => undefined,
        getClearContextOnIdle: () => ({
          toolResultsThresholdMinutes: 30,
          toolResultsNumToKeep: 1,
        }),
        getAutoCompactThreshold: () => undefined,
        getHookSystem: () => undefined,
        getDebugLogger: () => ({
          debug: () => {},
          warn: () => {},
          info: () => {},
        }),
        getApprovalMode: () => 'default',
        takePendingManualPlanExitNotice: () => undefined,
        restorePendingManualPlanExitNotice: () => {},
        getFileReadCache: () => ({
          clear: () => {},
          markAllReadsEvictedFromHistory: () => {},
        }),
        getRestoreAskUserQuestion: () => false,
        getChatRecordingService: () => undefined,
      } as unknown as Config;
      // 【補足】履歴圧縮は常に「何もしない（NOOP）」にして、テスト対象外の処理を排除する。
      vi.spyOn(ChatCompressionService.prototype, 'compress').mockResolvedValue({
        newHistory: null,
        info: {
          compressionStatus: CompressionStatus.NOOP,
          originalTokenCount: 0,
          newTokenCount: 0,
        },
      });
      const recordAssistantTurn = vi.fn();
      const recorder = {
        recordAssistantTurn,
        recordChatCompression: vi.fn(),
        recordMemoryCatalogSnapshot: vi.fn(),
      } as unknown as ConstructorParameters<typeof LlmChat>[3];
      const chat = new LlmChat(config, {}, [], recorder);
      // 【補足】LlmClient の最小実装。本物の Turn を生成して run() のイベントを `yield*` でそのまま委譲する。
      const client = {
        async *sendMessageStream(
          parts: string,
          signal: AbortSignal,
          promptId: string,
        ) {
          const turn = new Turn(chat, promptId);
          yield* turn.run('test-model', parts, signal);
          return turn;
        },
        getHistoryToolCallFingerprints: () => [],
      } as unknown as LlmClient;
      const heard: string[] = [];
      const run = (signal: AbortSignal, promptId: string) =>
        runAgentLoop({
          client,
          config,
          signal,
          useEventBus,
          first: {
            parts: promptId,
            promptId,
            options: { type: SendMessageType.UserQuery },
          },
          executor: { run: async () => [] },
          host: {
            onModelEvent: (event) => {
              if (event.type === LlmEventType.Content) heard.push(event.value);
            },
          },
        });
      // 【補足】検証手順:
      //   1. 1 回目のプロンプトを開始し、プロバイダーが停止した状態で abort する。
      //   2. 時間を 10 秒進め、1 回目が 'cancelled' で終わり abort リスナーが外れていることを確認する。
      //   3. 2 回目のプロンプトが（古いストリームの解放を待たずに）完了することを確認する。
      //   4. 履歴・記録・トークン数のスナップショットを取り、古いデータが含まれないことを確認する。
      //   5. 古いストリームを解放（release.resolve）し、遅れて届いたデータでスナップショットが変化しないこと、
      //      ストリームの後始末（providerClosed）が 1 回だけ走ることを確認する。
      const first = run(parent.signal, 'first prompt');
      await vi.advanceTimersByTimeAsync(0);
      expect(generateContentStream).toHaveBeenCalledTimes(1);
      if (!establishing) expect(heard).toContain('visible before abort');
      parent.abort();
      await vi.advanceTimersByTimeAsync(10_000);
      expect((await first).reason).toBe('cancelled');
      expect(getEventListeners(parent.signal, 'abort')).toHaveLength(0);
      const secondSettled = vi.fn();
      const nextSignal = new AbortController().signal;
      const second = run(nextSignal, 'second prompt').then(secondSettled);
      await vi.advanceTimersByTimeAsync(0);
      expect(generateContentStream).toHaveBeenCalledTimes(2);
      expect(secondSettled).toHaveBeenCalledWith(
        expect.objectContaining({ reason: 'completed' }),
      );
      await second;
      expect(getEventListeners(nextSignal, 'abort')).toHaveLength(0);
      // 【補足】structuredClone で深いコピーを取り、後で遅延データによる変化が無いか比較する基準にする。
      const history = structuredClone(chat.getHistory());
      const recorded = structuredClone(recordAssistantTurn.mock.calls);
      const promptTokens = chat.getLastPromptTokenCount();
      expect(heard).toContain('new response');
      expect(heard).not.toContain('OLD LATE DATA');
      expect(JSON.stringify(history)).not.toContain('OLD LATE DATA');
      if (!establishing)
        expect(JSON.stringify(history)).toContain('visible before abort');
      release.resolve();
      await vi.advanceTimersByTimeAsync(0);
      expect(chat.getHistory()).toEqual(history);
      expect(recordAssistantTurn.mock.calls).toEqual(recorded);
      expect(chat.getLastPromptTokenCount()).toBe(promptTokens);
      expect(generateContentStream).toHaveBeenCalledTimes(2);
      expect(heard).not.toContain('OLD LATE DATA');
      if (!establishing) expect(providerClosed).toHaveBeenCalledOnce();
    },
  );
});
