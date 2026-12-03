/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: pipeline.ts の CompressionPipeline（会話履歴の圧縮パイプライン）の統合寄りテスト。
// compress() の処理の流れ（概略）:
//   1. ツール結果の容量制限（tool-result-budget.ts）で巨大なツール結果をディスク保存＋プレビューに置換
//   2. 現在のトークン数を数え（直前応答の実測 usage を再利用できればそれを使う）、自動圧縮しきい値と比較
//   3. しきい値以上、または force=true（手動 /compress）なら、フォークしたサブエージェント
//      （runForkedAgent）に要約を作らせ、[境界マーカー(compact_boundary), 要約ユーザーメッセージ, 保持する末尾...]
//      という新しい履歴（newHistory）を返す。不要なら NOOP。
// runForkedAgent（実際に LLM を呼ぶ部分）はモックで、要約テキスト '<summary>compact snapshot</summary>' を返す。
// 主な検証観点: 圧縮の発火条件（トークン数の数え方）、使用量・失敗の報告、キャンセル、フック連携、
// 末尾の未完了ツール呼び出しの保持／破棄、ツール結果置換との組み合わせ。

import { ENV_AUTOCOMPACT_WINDOW } from '../config/brand.js';

import {
  testProviderModelResolution,
  testCompressionConfig,
  testModelProviderManager,
} from './provider-test-helpers.js';

import { ModelInferenceError } from '../provider/modelInferenceError.js';

import { createRequestTokenAnchor } from '../utils/request-token-count.js';

import {
  testRequestConfig,
  testModelResolution,
} from '../test-utils/model-resolution.js';
import type { ModelSelectContext } from '../provider/model/modelSelectContext.js';

import { systemPromptFromText } from '../prompts/system-prompt.js';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import type { Message } from './message-types.js';
import { getContentBlocks } from './message-types.js';
import { makeUser, makeAssistant } from './test-helpers.js';
import { CompressionStatus } from '../core/turn-events.js';
import { DEFAULT_COMPRESSION_CONFIG } from './config.js';
import { CompressionPipeline } from './pipeline.js';
import { createEmptyCompressionPipelineState } from './state-store.js';
import { READ_FILE_TOOL_NAME, SHELL_TOOL_NAME } from '../tools/tool-names.js';
import type { CompressOptions } from './pipeline.js';
import type { CompressionStateStore } from './state-store.js';
import type {
  AttachmentMessage,
  TextBlock,
} from '../protocol/transcript/message.js';
import { getConfigValue } from '../config-service/index.js';

import { runForkedAgent } from '../core/forkedAgent.js';
import { cloneUsage } from '../protocol/provider/empty-usage.js';
import { customProviderModelKey } from '../provider/custom/types.js';
import { CoreEvent, coreEvents } from '../utils/events.js';
import * as prompts from '../core/prompts.js';
import { createCompactBoundaryMessage } from './boundary.js';
import { createAttachmentMessage } from '../attachments/factory.js';
import {
  convertMessages,
  normalizeMessagesForAPI,
} from '../protocol/provider/request-converter.js';
import {
  HookOutputAttachment,
  HookSuccessAttachment,
} from '../attachments/models/hook-attachments.js';
import { HookEventName } from '../hooks/types.js';

// 【補足】Provider 層で「プロンプト過長（prompt_too_long）」と分類済みの推論エラーを作る。要約の PTL 再試行を起こすのに使う。
function ptlError(message: string): ModelInferenceError {
  return new ModelInferenceError(message, {
    kind: 'prompt_too_long',
    phase: 'before_output',
  });
}

// 【補足】要約に使うモデルを選ぶモデル管理のスタブ。select() は明示指定（overrideSelection）か
// 親リクエストのモデル（parentSelection）をそのまま返す。どちらも無ければテストの設定ミスとして例外にする。
const requestModelManager = {
  getModel: async (key: string) => testModelResolution(key).model,
  getModelConfig: () => undefined,
  select: async (input: ModelSelectContext) => {
    const selection = input.overrideSelection ?? input.parentSelection;
    if (!selection)
      throw new Error('Compression test requires a model selection');
    return selection;
  },
};
const requestModelSource = {
  getModelProviderManager: () => requestModelManager,
};

/**
 * Some tests in this file expect compression to fire on tiny histories,
 * which the model-derived auto-compact threshold would otherwise prevent.
 * They opt in by calling forceLowAutoCompactThreshold() at the top of the
 * test; the global test-setup afterEach unstubs envs between tests.
 *
 * 日本語
 * このファイルの一部のテストは、ごく短い履歴でも圧縮が発火することを前提にしているが、
 * モデルから導かれる自動圧縮しきい値のままでは発火しない。そうしたテストは冒頭で
 * forceLowAutoCompactThreshold() を呼んで明示的に有効化する。環境変数の差し替えは、
 * 共通のテストセットアップ（src/test-utils/setup.ts）の afterEach がテスト間で元に戻す。
 * 【補足】ENV_AUTOCOMPACT_WINDOW=100 でコンテキストウィンドウを 100 トークンに絞ると、
 * 有効ウィンドウもしきい値も 0 になり、どんな履歴でもしきい値以上と判定される。
 */
function forceLowAutoCompactThreshold(): void {
  vi.stubEnv(ENV_AUTOCOMPACT_WINDOW, '100');
}

// 【補足】以下はモジュール単位のモック（vi.mock はファイル先頭に巻き上げられ、import より先に適用される）。
// - prompts.js: 要約用プロンプトを固定文字列にし、要約ユーザーメッセージは要約テキストそのものにする
//   （importOriginal で本物を読み込み、2 関数だけ上書きする部分モック）
// - environmentContext.js: 初期履歴（環境情報メッセージ）を追加しない
// - tokenCalculation.js: 本物をそのまま使う（スパイ可能にするための差し替え【推測】）
// - forkedAgent.js: LLM を呼ばず、<analysis> と <summary> を含む固定の要約を返す
// - config-service: リモート設定の取得（getConfigValue）を最後の describe で制御するためのモック
vi.mock('../core/prompts.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../core/prompts.js')>()),
  getCompressionPrompt: () => 'compression prompt',
  getCompactSummaryUserMessage: (summary: string) => summary,
}));

vi.mock('../utils/environmentContext.js', () => ({
  getInitialChatHistory: async (_config: unknown, extraHistory?: Message[]) =>
    extraHistory ?? [],
}));

vi.mock('../utils/tokenCalculation.js', async () => {
  const actual = await vi.importActual('../utils/tokenCalculation.js');
  return { ...actual };
});

vi.mock('../core/forkedAgent.js', () => ({
  runForkedAgent: vi.fn(async () => ({
    messages: [],
    totalUsage: { input_tokens: 0, output_tokens: 0 },
    textContent:
      '<analysis>internal reasoning</analysis>\n<summary>compact snapshot</summary>',
  })),
}));

vi.mock('../config-service/index.js', () => ({
  getConfigValue: vi.fn(),
}));

describe('CompressionPipeline', () => {
  // Belt-and-suspenders: the global test-setup afterEach already calls
  // vi.unstubAllEnvs(), but when multiple setupFiles or re-entrant hooks
  // are in play the ordering isn't always honored, and a leaked
  // `ENV_AUTOCOMPACT_WINDOW=100` from forceLowAutoCompactThreshold()
  // drops the auto-compact threshold into negative territory and makes
  // every subsequent test's tiny history tip into runForkCompact.
  //
  // 日本語
  // 念のための二重対策（belt-and-suspenders）: 共通のテストセットアップの afterEach が既に
  // vi.unstubAllEnvs() を呼んでいるが、setupFiles が複数あったりフックが再入したりすると順序が
  // 守られないことがある。forceLowAutoCompactThreshold() の `ENV_AUTOCOMPACT_WINDOW=100` が漏れると、
  // 自動圧縮しきい値が負の領域まで下がり、後続のすべてのテストの小さな履歴が runForkCompact
  // （フォーク要約）に流れ込んでしまう。
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  // 【補足】メインセッション（main）とサブエージェント（subagent）の両方で次を確認する:
  // 1. 要約の 1 回目は PTL エラーで失敗し、2 回目で成功する（ptl-retry による再試行）
  // 2. 境界マーカーの compactUsage に両方の試行の使用量が合算される（input 20+30=50、credits 0.25+1.5=1.75）
  //    modelRequestIds にも両方の試行の ID が残る。成功時は CompressionUsage イベントを別途発行しない
  // 3. 要約メッセージ本文に、圧縮前の全文が残っているトランスクリプト（JSONL）のパスが書かれる。
  //    サブエージェントの場合は <bucket>/<セッションID>/subagents/agent-<agentId>.jsonl を指し、
  //    メインのパスを含めない（モデルが必要に応じて元の会話を読み返せるようにするため）
  // getCompactSummaryUserMessage は本物の実装をスパイ経由で使い、onTestFinished で元に戻す。
  it.each(['main', 'subagent'] as const)(
    'points compacted %s history to the retained legacy bucket',
    async (target) => {
      forceLowAutoCompactThreshold();
      const actualPrompts =
        await vi.importActual<typeof prompts>('../core/prompts.js');
      const summarySpy = vi
        .spyOn(prompts, 'getCompactSummaryUserMessage')
        .mockImplementation(actualPrompts.getCompactSummaryUserMessage);
      onTestFinished(() => summarySpy.mockRestore());
      const transcriptPath = path.join('/legacy-bucket', 'session-main.jsonl');
      const config = {
        ...testRequestConfig(),
        ...testCompressionConfig(),
        getModelProviderManager: requestModelSource.getModelProviderManager,
        getCompressionConfig: () => DEFAULT_COMPRESSION_CONFIG,
        getSessionId: () => 'session-main',
        getActiveSessionTranscriptPath: () => transcriptPath,
        storage: { getProjectRoot: () => '/original-project' },
        getWorkspaceContext: () => ({ getDirectories: () => [] }),
      } as unknown as CompressOptions['config'];
      const state = createEmptyCompressionPipelineState();
      vi.mocked(runForkedAgent)
        .mockImplementationOnce(async (params) => {
          params.onCompleted?.({
            model: params.model ?? params.config.getModel(),
            modelRequestIds: ['failed-attempt'],
            modelRequests: [],
            modelRequestResults: [],
            totalUsage: { ...cloneUsage(), input_tokens: 20, credits: 0.25 },
            durationMs: 10,
            success: false,
          });
          throw ptlError(
            'Prompt is too long: 120000 tokens exceeds the limit 100000',
          );
        })
        .mockImplementationOnce(async (params) => {
          const usage = { ...cloneUsage(), input_tokens: 30, credits: 1.5 };
          params.onCompleted?.({
            model: params.model ?? params.config.getModel(),
            modelRequestIds: ['successful-attempt'],
            modelRequests: [],
            modelRequestResults: [],
            totalUsage: usage,
            durationMs: 10,
            success: true,
          });
          return {
            messages: [],
            totalUsage: usage,
            textContent: '<summary>compact snapshot</summary>',
          };
        });
      const usageSpy = vi.spyOn(coreEvents, 'emit');
      onTestFinished(() => usageSpy.mockRestore());
      const pipeline = new CompressionPipeline(
        target === 'main'
          ? { target, modelProviderManager: testModelProviderManager() }
          : {
              target,
              modelProviderManager: testModelProviderManager(),
              sessionScopeId: 'prompt-scope',
              agentId: 'reviewer',
            },
        {
          getState: () => state,
          saveState: vi.fn(),
        } as unknown as CompressionStateStore,
      );

      const result = await pipeline.compress(
        [
          makeUser('old question '.repeat(300)),
          makeAssistant([{ type: 'text', text: 'old answer '.repeat(300) }]),
        ],
        {
          modelResolution: testProviderModelResolution('test-model', {}),
          promptId: 'compact-prompt',
          force: true,
          config,
        },
      );

      expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
      expect(result.newHistory?.[0]).toMatchObject({
        compactUsage: { input_tokens: 50, credits: 1.75 },
        modelRequestIds: ['failed-attempt', 'successful-attempt'],
        agentId: target === 'subagent' ? 'reviewer' : undefined,
      });
      expect(usageSpy).not.toHaveBeenCalledWith(
        CoreEvent.CompressionUsage,
        expect.anything(),
      );
      const summary = getContentBlocks(result.newHistory![1])[0] as TextBlock;
      const expectedPath =
        target === 'main'
          ? transcriptPath
          : path.join(
              '/legacy-bucket',
              'session-main',
              'subagents',
              'agent-reviewer.jsonl',
            );
      expect(summary.text).toContain(expectedPath);
      if (target === 'subagent') {
        expect(summary.text).not.toContain(transcriptPath);
      }
    },
  );

  it('short-circuits manual /compress on a fresh session (env_context-only history)', async () => {
    // Regression: a fresh chat's history is NOT empty — startChat prepends
    // a single env_context user message via getInitialChatHistory. A
    // length-based guard (`boundary.contents.length === 0`) therefore
    // never fires in production, and `/compress` on a truly fresh session
    // would spin up a fork subagent to summarize the env context alone.
    // The fix is to require at least one model turn past the boundary.
    //
    // 日本語
    // 回帰テスト: 新しいチャットの履歴は空ではない — startChat が getInitialChatHistory 経由で
    // 環境情報（env_context）の user メッセージを 1 件先頭に追加する。そのため長さによるガード
    // （`boundary.contents.length === 0`）は本番では決して働かず、本当に新しいセッションで `/compress` を
    // 実行すると、環境情報だけを要約するためにフォークしたサブエージェントを起動してしまっていた。
    // 修正は「境界より後にモデルのターンが少なくとも 1 つあること」を条件にすること。
    forceLowAutoCompactThreshold();
    const envContextHistory: Message[] = [
      makeUser([
        {
          type: 'text' as const,
          text: '<session_context>\n  cwd: /tmp/project\n</session_context>',
        },
      ]),
    ];

    const state = createEmptyCompressionPipelineState();
    const stateStore = {
      getState: vi.fn(() => state),
      saveState: vi.fn(),
    };
    vi.mocked(runForkedAgent).mockClear();
    const config = {
      ...testRequestConfig(),
      ...testCompressionConfig(),
      getModelProviderManager: requestModelSource.getModelProviderManager,
      getCompressionConfig: () => ({
        ...DEFAULT_COMPRESSION_CONFIG,
        autoCompact: {
          maxConsecutiveFailures: 3,
        },
      }),
      getSessionId: () => 'session-main',
      getActiveSessionTranscriptPath: () => '/tmp/session-main.jsonl',
      getWorkspaceContext: () => ({ getDirectories: () => [] }),
    } as unknown as CompressOptions['config'];

    const pipeline = new CompressionPipeline(
      { modelProviderManager: testModelProviderManager(), target: 'main' },
      stateStore as unknown as CompressionStateStore,
    );

    // force=true simulates the manual /compress command path.
    // force=true は手動の /compress コマンドの経路を模擬する。
    const result = await pipeline.compress([...envContextHistory], {
      modelResolution: testProviderModelResolution('test-model', {}),
      promptId: 'prompt-fresh-compress',
      force: true,
      config,
    });

    expect(result.info.compressionStatus).toBe(CompressionStatus.NOOP);
    expect(result.newHistory).toBeNull();
    // Most important: the fork subagent must not have been spun up.
    // 最も重要な点: フォークしたサブエージェントが起動されていないこと。
    expect(runForkedAgent).not.toHaveBeenCalled();
  });

  // 【補足】圧縮開始時点の入力（モデル解決結果・親リクエストセット ID）がスナップショットとして使われることを確認する。
  // 要約の実行中に呼び出し元が options を書き換えても影響を受けず、Config からモデル設定や
  // 有効コンテキストウィンドウを読み直さない（getModelConfig / getEffectiveContextWindow が呼ばれない）。
  // 要約リクエストの使用量（onCompleted で通知）が境界マーカーの compactUsage と modelRequestIds に記録されることも確認する。
  it('reports stage inputs and model observations without rereading config', async () => {
    forceLowAutoCompactThreshold();
    const getModelConfig = vi.fn(() => ({
      context: { contextWindow: 999_999 },
    }));
    const getEffectiveContextWindow = vi.fn(() => 888_888);
    const stateStore = {
      getState: vi.fn(() => createEmptyCompressionPipelineState()),
      saveState: vi.fn(),
    };
    const config = {
      ...testRequestConfig(),
      ...testCompressionConfig(),
      getCompressionConfig: () => ({
        ...DEFAULT_COMPRESSION_CONFIG,
        autoCompact: {
          maxConsecutiveFailures: 3,
        },
      }),
      getSessionId: () => 'session-trigger-snapshot',
      getActiveSessionTranscriptPath: () =>
        '/tmp/session-trigger-snapshot.jsonl',
      getModelProviderManager: () => manager,
      getEffectiveContextWindow,
      getWorkspaceContext: () => ({ getDirectories: () => [] }),
    } as unknown as CompressOptions['config'];
    const manager = testModelProviderManager();
    vi.mocked(manager.select).mockResolvedValue(
      testProviderModelResolution('compact-model-at-trigger', {
        context: { contextWindow: 220_000 },
      }),
    );
    const options: CompressOptions = {
      modelResolution: testProviderModelResolution('session-model-at-trigger', {
        context: { contextWindow: 240_000 },
      }),
      promptId: 'prompt-trigger-snapshot',
      force: true,
      config,
      parentRequestSetId: 'request-set-at-trigger',
    };
    const totalUsage = {
      ...cloneUsage(),
      input_tokens: 120,
      output_tokens: 30,
      cache_read_input_tokens: 80,
      cache_creation_input_tokens: 10,
      credits: 1.5,
      billable: true,
    };

    vi.mocked(runForkedAgent).mockImplementationOnce(async (params) => {
      options.modelResolution = testProviderModelResolution(
        'session-model-after-trigger',
        { context: { contextWindow: 120_000 } },
      );
      options.parentRequestSetId = 'request-set-after-trigger';
      params.onCompleted?.({
        model: params.model ?? params.config.getModel(),
        requestId: 'compact-request-1',
        modelRequestIds: ['compact-request-1'],
        modelRequests: [
          {
            requestId: 'compact-request-1',
            model: params.model ?? params.config.getModel(),
            ttftMs: 200,
            durationMs: 500,
            usage: totalUsage,
            thinkingTokens: 12,
            finishReason: 'end_turn',
          },
        ],
        modelRequestResults: [],
        totalUsage,
        durationMs: 500,
        success: true,
      });
      return {
        messages: [],
        totalUsage,
        textContent: '<summary>compact snapshot</summary>',
      };
    });

    const pipeline = new CompressionPipeline(
      { modelProviderManager: manager, target: 'main' },
      stateStore as unknown as CompressionStateStore,
    );
    const result = await pipeline.compress(
      [
        makeUser('trigger snapshot test'),
        makeAssistant([{ type: 'text', text: 'model response' }]),
      ],
      options,
    );

    expect(result.newHistory?.[0]).toMatchObject({
      subtype: 'compact_boundary',
      compactUsage: { credits: 1.5, input_tokens: 120, output_tokens: 30 },
      modelRequestIds: ['compact-request-1'],
    });
    expect(getModelConfig).not.toHaveBeenCalled();
    expect(getEffectiveContextWindow).not.toHaveBeenCalled();
  });

  // 【補足】要約が空文字だった場合は失敗（COMPRESSION_FAILED_EMPTY_SUMMARY、理由 'empty_summary'）として報告し、
  // 失敗しても消費した使用量（credits）は CompressionUsage イベントで報告される（課金表示の取りこぼしを防ぐ）。
  it('reports the existing compression failure without mutating it', async () => {
    forceLowAutoCompactThreshold();
    const stateStore = {
      getState: vi.fn(() => createEmptyCompressionPipelineState()),
      saveState: vi.fn(),
    };
    const config = {
      ...testRequestConfig(),
      ...testCompressionConfig(),
      getModelProviderManager: requestModelSource.getModelProviderManager,
      getCompressionConfig: () => ({
        ...DEFAULT_COMPRESSION_CONFIG,
        autoCompact: {
          maxConsecutiveFailures: 3,
        },
      }),
      getSessionId: () => 'session-empty-summary',
      getActiveSessionTranscriptPath: () => '/tmp/session-empty-summary.jsonl',
      getWorkspaceContext: () => ({ getDirectories: () => [] }),
    } as unknown as CompressOptions['config'];
    vi.mocked(runForkedAgent).mockImplementationOnce(async (params) => {
      params.onCompleted?.({
        model: params.model ?? params.config.getModel(),
        modelRequestIds: ['empty-summary-request'],
        modelRequests: [],
        modelRequestResults: [],
        totalUsage: { ...cloneUsage(), credits: 0.5 },
        durationMs: 10,
        success: true,
      });
      return { messages: [], totalUsage: cloneUsage(), textContent: '' };
    });
    const usageSpy = vi.spyOn(coreEvents, 'emit');

    const pipeline = new CompressionPipeline(
      { modelProviderManager: testModelProviderManager(), target: 'main' },
      stateStore as unknown as CompressionStateStore,
    );
    const result = await pipeline.compress(
      [
        makeUser('compact this history'),
        makeAssistant([{ type: 'text', text: 'working on it' }]),
      ],
      {
        modelResolution: testProviderModelResolution('test-model', {}),
        promptId: 'prompt-empty-summary',
        force: true,
        config,
      },
    );

    expect(result.info.compressionStatus).toBe(
      CompressionStatus.COMPRESSION_FAILED_EMPTY_SUMMARY,
    );
    expect(result.info.failureReason).toBe('empty_summary');
    expect(usageSpy).toHaveBeenCalledWith(
      CoreEvent.CompressionUsage,
      expect.objectContaining({
        modelRequestIds: ['empty-summary-request'],
        usage: expect.objectContaining({ credits: 0.5 }),
      }),
    );
    usageSpy.mockRestore();
  });

  // 【補足】要約リクエストがプロバイダーのエラーで失敗したとき、失敗理由 'provider_error' と
  // プロバイダー固有のエラーコード（providerCode → errorCode）、HTTP ステータス（httpStatus → providerStatus）を
  // 結果の info に載せることを確認する（UI やテレメトリで原因を表示するため）。
  it('reports provider error and status codes on compaction failure', async () => {
    forceLowAutoCompactThreshold();
    const stateStore = {
      getState: vi.fn(() => createEmptyCompressionPipelineState()),
      saveState: vi.fn(),
    };
    const config = {
      ...testRequestConfig(),
      ...testCompressionConfig(),
      getModelProviderManager: requestModelSource.getModelProviderManager,
      getCompressionConfig: () => ({
        ...DEFAULT_COMPRESSION_CONFIG,
        autoCompact: {
          maxConsecutiveFailures: 3,
        },
      }),
      getSessionId: () => 'session-provider-error',
      getActiveSessionTranscriptPath: () => '/tmp/session-provider-error.jsonl',
      getWorkspaceContext: () => ({ getDirectories: () => [] }),
    } as unknown as CompressOptions['config'];
    vi.mocked(runForkedAgent).mockRejectedValueOnce(
      Object.assign(new Error('Content filtered'), {
        code: 'MODEL_REFUSAL',
        httpStatus: 416,
        providerCode: '406',
      }),
    );

    const pipeline = new CompressionPipeline(
      { modelProviderManager: testModelProviderManager(), target: 'main' },
      stateStore as unknown as CompressionStateStore,
    );
    const result = await pipeline.compress(
      [
        makeUser('compact this history'),
        makeAssistant([{ type: 'text', text: 'working on it' }]),
      ],
      {
        modelResolution: testProviderModelResolution('test-model', {}),
        promptId: 'prompt-provider-error',
        force: true,
        config,
      },
    );

    expect(result.info.failureReason).toBe('provider_error');
    expect(result.info.errorCode).toBe('406');
    expect(result.info.providerStatus).toBe(416);
  });

  // 【補足】ユーザーのキャンセル（AbortError）で要約が中断された場合:
  // 1. 同じエラーオブジェクトがそのまま投げられる（キャンセルを失敗に変換しない）
  // 2. 中断までに消費した使用量は CompressionUsage イベントで報告される
  // 3. 最後の進捗イベントは stage: 'failed'、failureReason: 'cancelled' の終端イベントになる
  //    （UI の「圧縮中」表示が残り続けないようにするため）
  it('emits a terminal progress event and preserves user cancellation', async () => {
    forceLowAutoCompactThreshold();
    const stateStore = {
      getState: vi.fn(() => createEmptyCompressionPipelineState()),
      saveState: vi.fn(),
    };
    const config = {
      ...testRequestConfig(),
      ...testCompressionConfig(),
      getModelProviderManager: requestModelSource.getModelProviderManager,
      getCompressionConfig: () => ({
        ...DEFAULT_COMPRESSION_CONFIG,
        autoCompact: {
          maxConsecutiveFailures: 3,
        },
      }),
      getSessionId: () => 'session-cancelled-compact',
      getActiveSessionTranscriptPath: () =>
        '/tmp/session-cancelled-compact.jsonl',
      getWorkspaceContext: () => ({ getDirectories: () => [] }),
    } as unknown as CompressOptions['config'];
    const abortError = Object.assign(new Error('Operation cancelled by user'), {
      name: 'AbortError',
    });
    vi.mocked(runForkedAgent).mockImplementationOnce(async (params) => {
      params.onCompleted?.({
        model: params.model ?? params.config.getModel(),
        modelRequestIds: ['cancelled-request'],
        modelRequests: [],
        modelRequestResults: [],
        totalUsage: { ...cloneUsage(), credits: 0.25 },
        durationMs: 10,
        success: false,
      });
      throw abortError;
    });
    const usageSpy = vi.spyOn(coreEvents, 'emit');
    onTestFinished(() => usageSpy.mockRestore());
    const progressSpy = vi.spyOn(coreEvents, 'emitCompressionProgress');
    const pipeline = new CompressionPipeline(
      { modelProviderManager: testModelProviderManager(), target: 'main' },
      stateStore as unknown as CompressionStateStore,
    );

    try {
      await expect(
        pipeline.compress(
          [
            makeUser('compact this history'),
            makeAssistant([{ type: 'text', text: 'working on it' }]),
          ],
          {
            modelResolution: testProviderModelResolution('test-model', {}),
            promptId: 'prompt-cancelled-compact',
            force: false,
            config,
          },
        ),
      ).rejects.toBe(abortError);
      expect(usageSpy).toHaveBeenCalledWith(
        CoreEvent.CompressionUsage,
        expect.objectContaining({
          modelRequestIds: ['cancelled-request'],
          usage: expect.objectContaining({ credits: 0.25 }),
        }),
      );

      expect(progressSpy).toHaveBeenLastCalledWith({
        stage: 'failed',
        trigger: 'auto',
        sessionId: 'session-cancelled-compact',
        sessionScopeId: 'session-cancelled-compact',
        target: 'main',
        agentId: undefined,
        failureReason: 'cancelled',
      });
    } finally {
      progressSpy.mockRestore();
    }
  });

  // 【補足】しきい値未満で圧縮しない場合（NOOP）は、要約用モデルの選択（manager.select）すら行わない。
  // モデル解決には通信や設定読み込みのコストがかかるため、不要な処理を避ける。
  it('does not resolve the compact model below the auto-compact threshold', async () => {
    const history: Message[] = [
      makeUser([{ type: 'text', text: 'hello' }]),
      makeAssistant([{ type: 'text', text: 'hi' }]),
    ];
    const state = createEmptyCompressionPipelineState();
    const stateStore = {
      getState: vi.fn(() => state),
      saveState: vi.fn(),
    };
    const config = {
      ...testRequestConfig(),
      ...testCompressionConfig(),
      getModelProviderManager: requestModelSource.getModelProviderManager,
      getCompressionConfig: () => ({
        ...DEFAULT_COMPRESSION_CONFIG,
        autoCompact: {
          maxConsecutiveFailures: 3,
        },
      }),
      getSessionId: () => 'session-main',
      getActiveSessionTranscriptPath: () => '/tmp/session-main.jsonl',
    } as unknown as CompressOptions['config'];
    const manager = testModelProviderManager();
    const selectCompactModel = vi.mocked(manager.select);
    const pipeline = new CompressionPipeline(
      { modelProviderManager: manager, target: 'main' },
      stateStore as unknown as CompressionStateStore,
    );

    const result = await pipeline.compress(history, {
      modelResolution: testProviderModelResolution('test-model', {}),
      promptId: 'prompt-below-threshold',
      force: false,
      config,
    });

    expect(result.info.compressionStatus).toBe(CompressionStatus.NOOP);
    expect(selectCompactModel).not.toHaveBeenCalled();
  });

  // 【補足】最新の応答に usage が無い場合、古い応答の大きな usage（10 万トークン）を流用せず見積もりで数える。
  // 流用すると、小さな履歴なのに誤って圧縮が発火してしまう。
  it('does not reuse older usage when the latest request has no usage', async () => {
    const previous = makeAssistant([{ type: 'text', text: 'older response' }]);
    previous.message = { ...previous.message, model: 'current-model' };
    previous.message.usage = {
      ...cloneUsage(),
      input_tokens: 100_000,
      output_tokens: 10,
    };
    const latest = makeAssistant([{ type: 'text', text: 'latest response' }]);
    latest.message = { ...latest.message, model: 'current-model' };
    delete latest.message.usage;
    const pipeline = new CompressionPipeline(
      { modelProviderManager: testModelProviderManager(), target: 'main' },
      {
        getState: vi.fn(() => createEmptyCompressionPipelineState()),
        saveState: vi.fn(),
      } as unknown as CompressionStateStore,
    );
    const result = await pipeline.compress(
      [makeUser('hello'), previous, makeUser('next'), latest],
      {
        modelResolution: testProviderModelResolution('current-model', {
          context: { contextWindow: 50_000 },
        }),
        promptId: 'missing-latest-usage',
        force: false,
        config: {
          ...testRequestConfig(),
          ...testCompressionConfig(),
          getSessionId: () => 'missing-usage',
          getActiveSessionTranscriptPath: () => '/tmp/missing-usage.jsonl',
          getModelProviderManager: requestModelSource.getModelProviderManager,
          getCompressionConfig: () => DEFAULT_COMPRESSION_CONFIG,
        } as unknown as CompressOptions['config'],
      },
    );
    expect(result.info.compressionStatus).toBe(CompressionStatus.NOOP);
    expect(result.info.originalTokenCount).toBeLessThan(1000);
  });

  // 【補足】セッションのモデルを切り替えた後のトークン数の数え方を検証する（各行: 説明, usage の保存場所,
  // 直前応答のモデル, 現在のセッションモデル, 期待する結果）。
  // - モデルが切り替わった場合、旧モデルの usage（10 万トークン）は再利用せず見積もりで数える → 小さいので NOOP
  //   （usage がメッセージ内にある 'message' でも、保存済みで伏せられている 'persisted' でも同じ）
  // - 同じモデルなら usage を再利用 → 100,000 + 10 = 100,010 トークンで圧縮が発火する（要約モデルが別でも関係ない）
  // requestTokenAnchor は「どのモデル・どの入力で送ったリクエストの応答か」の指紋で、照合に使われる。
  it.each([
    [
      'embedded usage after a main-session model switch',
      'message',
      'old-session-model',
      'new-session-model',
      CompressionStatus.NOOP,
    ],
    [
      'redacted usage after a main-session model switch',
      'persisted',
      'old-session-model',
      'new-session-model',
      CompressionStatus.NOOP,
    ],
    [
      'usage from the current session model when the compact model differs',
      'message',
      'current-session-model',
      'current-session-model',
      CompressionStatus.COMPRESSED,
    ],
  ] as const)(
    'handles %s',
    async (
      _case,
      usageSource,
      previousResponseModel,
      sessionModel,
      expectedStatus,
    ) => {
      vi.stubEnv(ENV_AUTOCOMPACT_WINDOW, '50000');
      vi.mocked(runForkedAgent).mockClear();
      const previousResponse = makeAssistant([
        { type: 'text', text: 'response from the old model' },
      ]);
      previousResponse.message = {
        ...previousResponse.message,
        model: previousResponseModel,
      };
      const previousUsage = {
        ...cloneUsage(),
        input_tokens: 100_000,
        output_tokens: 10,
      };
      if (usageSource === 'message') {
        previousResponse.message.usage = previousUsage;
      } else {
        delete previousResponse.message.usage;
      }

      const priorInput = makeUser('small prompt');
      previousResponse.requestTokenAnchor = createRequestTokenAnchor({
        model: previousResponseModel,
        messages: [priorInput],
      })(previousResponse.message.content);
      const stateStore = {
        getState: vi.fn(() => createEmptyCompressionPipelineState()),
        saveState: vi.fn(),
      } as unknown as CompressionStateStore;
      const pipeline = new CompressionPipeline(
        { modelProviderManager: testModelProviderManager(), target: 'main' },
        stateStore,
      );
      const config = {
        ...testRequestConfig(),
        ...testCompressionConfig(),
        getModelProviderManager: requestModelSource.getModelProviderManager,
        getCompressionConfig: () => DEFAULT_COMPRESSION_CONFIG,
        getSessionId: () => 'model-switch-session',
        getActiveSessionTranscriptPath: () => '/tmp/model-switch-session.jsonl',
        getWorkspaceContext: () => ({ getDirectories: () => [] }),
      } as unknown as CompressOptions['config'];

      const result = await pipeline.compress([priorInput, previousResponse], {
        modelResolution: testProviderModelResolution(sessionModel, {
          context: { contextWindow: 50_000 },
        }),
        promptId: 'model-switch-token-count',
        force: false,
        config,
      });

      expect(result.info.compressionStatus).toBe(expectedStatus);
      if (expectedStatus === CompressionStatus.NOOP) {
        expect(result.info.originalTokenCount).toBeLessThan(1_000);
        expect(runForkedAgent).not.toHaveBeenCalled();
      } else {
        expect(result.info.originalTokenCount).toBe(100_010);
        expect(runForkedAgent).toHaveBeenCalledTimes(1);
      }
    },
  );

  // 【補足】カスタムプロバイダー（Custom Provider）経由のモデルで usage を再利用できるかを検証する
  // （各行: 説明, 応答のモデル ID, プロバイダー ID, セッションモデル（"プロバイダー/モデル" 形式のキー）,
  //  usage を保存済みで伏せるか, 再利用可能か）。
  // - 同じプロバイダー・同じモデル（モデル ID に '/' を含む場合も）なら再利用 → 100,010 トークンで圧縮
  // - プロバイダー内でのモデル切替や、同じモデル ID でもプロバイダーが違う場合は再利用しない → NOOP
  // - usage が伏せられている（persisted）場合はメッセージから取れないので見積もり → NOOP
  it.each([
    [
      'route model with embedded usage',
      'eval-model',
      'provider',
      'provider/eval-model',
      false,
      true,
    ],
    [
      'route model with redacted usage',
      'eval-model',
      'provider',
      'provider/eval-model',
      true,
      true,
    ],
    [
      'model ID containing a slash',
      'vendor/eval-model',
      'provider',
      'provider/vendor/eval-model',
      false,
      true,
    ],
    [
      'model switch within a provider',
      'old-model',
      'provider',
      'provider/new-model',
      false,
      false,
    ],
    [
      'provider switch with the same model ID',
      'eval-model',
      'old-provider',
      'provider/eval-model',
      false,
      false,
    ],
  ] as const)(
    'checks Custom Provider usage for %s',
    async (
      _case,
      responseModelId,
      providerId,
      sessionModel,
      persisted,
      reusable,
    ) => {
      vi.stubEnv(ENV_AUTOCOMPACT_WINDOW, '50000');
      vi.mocked(runForkedAgent).mockClear();
      // The assembled response stores the caller's route model, even when
      // the wire response reports a bare model ID.
      // 組み立てられた応答には、通信上の応答が素のモデル ID を返した場合でも、呼び出し側のルートモデル
      // （"プロバイダー/モデル" 形式のキー）が保存される。
      const responseModel = customProviderModelKey(providerId, responseModelId);
      const response = makeAssistant([{ type: 'text', text: 'hello' }]);
      response.message = { ...response.message, model: responseModel };
      response.message.usage = {
        ...cloneUsage(),
        input_tokens: 100_000,
        output_tokens: 10,
      };
      response.modelSource = 'custom';
      response.customProviderId = providerId;
      expect(response.message.model).toBe(responseModel);
      const usage = response.message.usage;
      expect(usage?.input_tokens).toBe(100_000);
      if (persisted) delete response.message.usage;
      const priorInput = makeUser('small prompt');
      response.requestTokenAnchor = createRequestTokenAnchor({
        model: responseModel,
        messages: [priorInput],
      })(response.message.content);
      const pipeline = new CompressionPipeline(
        { modelProviderManager: testModelProviderManager(), target: 'main' },
        {
          getState: vi.fn(() => createEmptyCompressionPipelineState()),
          saveState: vi.fn(),
        } as unknown as CompressionStateStore,
      );
      const result = await pipeline.compress([priorInput, response], {
        modelResolution: testProviderModelResolution(sessionModel, {
          context: { contextWindow: 50_000 },
        }),
        promptId: 'custom-provider-token-count',
        force: false,
        config: {
          ...testRequestConfig(),
          ...testCompressionConfig(),
          getModelProviderManager: requestModelSource.getModelProviderManager,
          getCompressionConfig: () => DEFAULT_COMPRESSION_CONFIG,
          getSessionId: () => 'custom-provider-session',
          getActiveSessionTranscriptPath: () =>
            '/tmp/custom-provider-session.jsonl',
          getWorkspaceContext: () => ({ getDirectories: () => [] }),
        } as unknown as CompressOptions['config'],
      });
      if (reusable && !persisted) {
        expect(result.info.originalTokenCount).toBe(100_010);
        expect(result.info.compressionStatus).toBe(
          CompressionStatus.COMPRESSED,
        );
        expect(runForkedAgent).toHaveBeenCalledTimes(1);
      } else {
        expect(result.info.originalTokenCount).toBeLessThan(1_000);
        expect(result.info.compressionStatus).toBe(CompressionStatus.NOOP);
        expect(runForkedAgent).not.toHaveBeenCalled();
      }
    },
  );

  // 【補足】これから送る予定のターン（pendingTurnForThreshold）もしきい値判定に含めることを確認する。
  // ユーザー入力だけなら小さいので NOOP だが、同じターンに付く巨大な添付（タスクリマインダー）を含めると
  // しきい値を超えて圧縮が発火する。含めないと、送信した瞬間にコンテキスト上限を超えてしまう。
  it('counts pending input attachments toward the auto-compact threshold', async () => {
    vi.stubEnv(ENV_AUTOCOMPACT_WINDOW, '50000');
    const config = {
      ...testRequestConfig(),
      ...testCompressionConfig(),
      getModelProviderManager: requestModelSource.getModelProviderManager,
      getCompressionConfig: () => ({
        ...DEFAULT_COMPRESSION_CONFIG,
        autoCompact: {
          maxConsecutiveFailures: 3,
        },
      }),
      getSessionId: () => 'session-main',
      getActiveSessionTranscriptPath: () => '/tmp/session-main.jsonl',
      getWorkspaceContext: () => ({ getDirectories: () => [] }),
    } as unknown as CompressOptions['config'];
    const history: Message[] = [
      makeUser('Earlier prompt'),
      makeAssistant([{ type: 'text', text: 'Earlier answer' }]),
    ];
    const pendingUser = makeUser('Current prompt');
    const reminder: AttachmentMessage = {
      type: 'attachment',
      uuid: 'large-pending-task-reminder',
      timestamp: '2026-08-04T00:00:00.000Z',
      attachment: {
        type: 'task_reminder',
        content: [
          {
            id: '1',
            subject: 'x'.repeat(100_000),
            description: 'Large reminder used for threshold coverage',
            status: 'pending',
            blocks: [],
            blockedBy: [],
          },
        ],
        itemCount: 1,
      },
    };
    const createPipeline = (): CompressionPipeline => {
      const stateStore = {
        getState: vi.fn(() => createEmptyCompressionPipelineState()),
        saveState: vi.fn(),
      } as unknown as CompressionStateStore;
      return new CompressionPipeline(
        { modelProviderManager: testModelProviderManager(), target: 'main' },
        stateStore,
      );
    };
    const baseOptions: CompressOptions = {
      modelResolution: testProviderModelResolution('test-model', {}),
      promptId: 'prompt-pending-turn-threshold',
      force: false,
      config,
    };

    const userOnlyResult = await createPipeline().compress(history, {
      ...baseOptions,
      pendingTurnForThreshold: [pendingUser],
    });
    const completeTurnResult = await createPipeline().compress(history, {
      ...baseOptions,
      pendingTurnForThreshold: [pendingUser, reminder],
    });

    expect(userOnlyResult.info.compressionStatus).toBe(CompressionStatus.NOOP);
    expect(completeTurnResult.info.compressionStatus).toBe(
      CompressionStatus.COMPRESSED,
    );
  });

  // 【補足】履歴には保存されないが毎回リクエストの先頭に付くメッセージ（requestPrefixMessages）も
  // しきい値判定に含めることを確認する（10 万文字の prefix で圧縮が発火する）。
  it('counts ephemeral request prefixes toward the auto-compact threshold', async () => {
    vi.stubEnv(ENV_AUTOCOMPACT_WINDOW, '50000');
    const config = {
      ...testRequestConfig(),
      ...testCompressionConfig(),
      getModelProviderManager: requestModelSource.getModelProviderManager,
      getCompressionConfig: () => ({
        ...DEFAULT_COMPRESSION_CONFIG,
        autoCompact: {
          maxConsecutiveFailures: 3,
        },
      }),
      getSessionId: () => 'session-main',
      getActiveSessionTranscriptPath: () => '/tmp/session-main.jsonl',
      getWorkspaceContext: () => ({ getDirectories: () => [] }),
    } as unknown as CompressOptions['config'];
    const history: Message[] = [
      makeUser('Earlier prompt'),
      makeAssistant([{ type: 'text', text: 'Earlier answer' }]),
    ];
    const stateStore = {
      getState: vi.fn(() => createEmptyCompressionPipelineState()),
      saveState: vi.fn(),
    } as unknown as CompressionStateStore;
    const pipeline = new CompressionPipeline(
      { modelProviderManager: testModelProviderManager(), target: 'main' },
      stateStore,
    );

    const result = await pipeline.compress(history, {
      modelResolution: testProviderModelResolution('test-model', {}),
      promptId: 'prompt-request-prefix-threshold',
      force: false,
      config,
      requestPrefixMessages: [makeUser('x'.repeat(100_000))],
    });

    expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
  });

  // 【補足】SessionStart フック（セッション開始時に追加コンテキストを注入するフック）の出力が、圧縮時に
  // 'compact' イベントとして再実行され、最新の出力に置き換わることを検証する（各行: 起動時の出力,
  // 圧縮時の出力, 起動時の出力が compaction prefix として永続化済みか）。確認すること:
  // - 起動時の古い出力（'startup-only'、'startup-stdout'）は圧縮後のリクエストに残らない
  // - 圧縮時の出力（'shared-rule'、'compact-stdout'）はちょうど 1 回だけ含まれる（重複しない）
  // - 圧縮時に出力が無ければ（undefined）どちらも含まれない
  it.each([
    ['startup-only shared-rule', 'shared-rule', false],
    ['shared-rule', 'shared-rule', false],
    ['startup-only shared-rule', 'shared-rule', true],
    ['startup-only shared-rule', undefined, true],
  ] as const)(
    'refreshes SessionStart context from %s to %s (persisted prefix: %s)',
    async (startupOutput, compactOutput, persistedPrefix) => {
      forceLowAutoCompactThreshold();
      const hook = createAttachmentMessage(
        new HookOutputAttachment({
          type: 'hook_output',
          hookEventName: HookEventName.SessionStart,
          output: startupOutput,
        }),
      );
      const stdout = createAttachmentMessage(
        new HookSuccessAttachment({
          type: 'hook_success',
          hookEvent: HookEventName.SessionStart,
          hookName: 'SessionStart',
          toolUseID: '',
          content: 'startup-stdout',
        }),
      );
      const history: Message[] = [
        makeUser('long conversation '.repeat(100)),
        { ...hook, isCompactionPrefix: persistedPrefix },
        { ...stdout, isCompactionPrefix: persistedPrefix },
        makeAssistant([{ type: 'text', text: 'old answer '.repeat(100) }]),
        makeAssistant([{ type: 'text', text: 'latest response' }]),
      ];
      const state = createEmptyCompressionPipelineState();
      const config = {
        ...testRequestConfig(),
        ...testCompressionConfig(),
        getSessionId: () => 'session-hook-prefix',
        getActiveSessionTranscriptPath: () => '/tmp/session-hook-prefix.jsonl',
        getWorkspaceContext: () => ({ getDirectories: () => [] }),
        getTargetDir: () => '/tmp/project',
        getHookSystem: () => ({
          firePreCompactEvent: vi.fn().mockResolvedValue(undefined),
          firePostCompactEvent: vi.fn().mockResolvedValue(undefined),
          fireSessionStartEvent: vi.fn().mockResolvedValue({
            getAdditionalContext: () => compactOutput,
            getStdoutForModel: () => compactOutput && 'compact-stdout',
            shouldStopExecution: () => false,
          }),
        }),
      } as unknown as CompressOptions['config'];
      const pipeline = new CompressionPipeline(
        { modelProviderManager: testModelProviderManager(), target: 'main' },
        {
          getState: () => state,
          saveState: vi.fn(),
        } as unknown as CompressionStateStore,
      );
      const result = await pipeline.compress(history, {
        promptId: 'hook-prefix',
        force: false,
        modelResolution: testProviderModelResolution('test-model'),
        config,
      });
      expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
      const request = convertMessages(
        normalizeMessagesForAPI(result.newHistory!),
      );
      const wire = JSON.stringify(request);
      expect(wire).not.toContain('startup-only');
      expect(wire).not.toContain('startup-stdout');
      const expectedCount = compactOutput ? 1 : 0;
      expect(wire.match(/shared-rule/g) ?? []).toHaveLength(expectedCount);
      expect(wire.match(/compact-stdout/g) ?? []).toHaveLength(expectedCount);
    },
  );

  it('routes the compact model through hooks and the compact request', async () => {
    // Regression: stages receive shallow copies of the pipeline input, so
    // the resolver's write-back never reached the outer input.
    // 回帰テスト: 各ステージはパイプライン入力の浅いコピーを受け取るため、モデル解決処理が書き戻した値が
    // 外側の入力に届いていなかった。
    // 【補足】確認内容: 要約用モデルの選択は 1 回だけ行われ、選ばれたモデル（'routed-compact-model'）が
    // PreCompact / PostCompact フックに渡される。一方 SessionStart フック（'compact'）には
    // セッション本来のモデル（'session-model'）が渡される。
    forceLowAutoCompactThreshold();
    const originalHistory: Message[] = [
      makeUser([
        { type: 'text' as const, text: 'long conversation '.repeat(50) },
      ]),
      makeAssistant([
        {
          type: 'text' as const,
          text: 'long answer '.repeat(50),
        },
      ]),
    ];

    const state = createEmptyCompressionPipelineState();
    const stateStore = {
      getState: vi.fn(() => state),
      saveState: vi.fn(),
    };
    const firePreCompactEvent = vi.fn().mockResolvedValue(undefined);
    const firePostCompactEvent = vi.fn().mockResolvedValue(undefined);
    const fireSessionStartEvent = vi.fn().mockResolvedValue(undefined);
    const config = {
      ...testRequestConfig(),
      ...testCompressionConfig(),
      getModelProviderManager: requestModelSource.getModelProviderManager,
      getCompressionConfig: () => ({
        ...DEFAULT_COMPRESSION_CONFIG,
        autoCompact: {
          maxConsecutiveFailures: 3,
        },
      }),
      getSessionId: () => 'session-main',
      getActiveSessionTranscriptPath: () => '/tmp/session-main.jsonl',
      getWorkspaceContext: () => ({ getDirectories: () => [] }),
      getTargetDir: () => '/tmp/project',
      getHookSystem: () => ({
        firePreCompactEvent,
        firePostCompactEvent,
        fireSessionStartEvent,
      }),
    } as unknown as CompressOptions['config'];

    const manager = testModelProviderManager();
    const selectCompactModel = vi
      .mocked(manager.select)
      .mockResolvedValue(testProviderModelResolution('routed-compact-model'));
    const abortSignal = new AbortController().signal;
    const pipeline = new CompressionPipeline(
      { modelProviderManager: manager, target: 'main' },
      stateStore as unknown as CompressionStateStore,
    );

    const result = await pipeline.compress([...originalHistory], {
      modelResolution: testProviderModelResolution('session-model', {}),
      promptId: 'prompt-compact-model-stats',
      force: false,
      config,
      abortSignal,
    });

    expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
    expect(selectCompactModel).toHaveBeenCalledTimes(1);
    expect(firePreCompactEvent).toHaveBeenCalledWith(
      'auto',
      '',
      undefined,
      'routed-compact-model',
    );
    expect(firePostCompactEvent).toHaveBeenCalledWith(
      'auto',
      expect.stringContaining('compact snapshot'),
      undefined,
      'routed-compact-model',
    );
    expect(fireSessionStartEvent).toHaveBeenCalledWith(
      'compact',
      'session-model',
    );
  });

  // 【補足】compress() 自体は読み込んだファイルの復元メッセージ（<restored_files> やファイル本文）を追加しない。
  // 要約メッセージは 'Summary:\ncompact snapshot' を含む（<summary> タグの中身が取り出される）。
  it('does not append synthetic restore messages after a successful compact (file restoration disabled)', async () => {
    forceLowAutoCompactThreshold();
    const originalHistory: Message[] = [
      makeAssistant([
        {
          type: 'tool_use' as const,
          id: 'read-1',
          name: READ_FILE_TOOL_NAME,
          input: { file_path: 'src/alpha.ts' },
        },
      ]),
      makeUser([
        {
          type: 'tool_result' as const,
          tool_use_id: 'read-1',
          content: 'alpha content',
          is_error: false,
        },
      ]),
      makeUser([
        {
          type: 'text' as const,
          text: 'continue from here',
        },
      ]),
    ];

    const state = createEmptyCompressionPipelineState();
    const stateStore = {
      getState: vi.fn(() => state),
      saveState: vi.fn(),
    };
    const config = {
      ...testRequestConfig(),
      ...testCompressionConfig(),
      getModelProviderManager: requestModelSource.getModelProviderManager,
      getCompressionConfig: () => ({
        ...DEFAULT_COMPRESSION_CONFIG,
        autoCompact: {
          maxConsecutiveFailures: 3,
        },
      }),
      getSessionId: () => 'session-main',
      getActiveSessionTranscriptPath: () => '/tmp/session-main.jsonl',
      getWorkspaceContext: () => ({ getDirectories: () => [] }),
      getTargetDir: () => '/tmp/project',
    } as unknown as CompressOptions['config'];

    const pipeline = new CompressionPipeline(
      { modelProviderManager: testModelProviderManager(), target: 'main' },
      stateStore as unknown as CompressionStateStore,
    );

    const result = await pipeline.compress([...originalHistory], {
      modelResolution: testProviderModelResolution('test-model', {}),
      promptId: 'prompt-restore',
      force: false,
      config,
    });

    expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
    expect(result.newHistory).not.toBeNull();
    expect(
      (getContentBlocks(result.newHistory![1])[0] as TextBlock)?.text,
    ).toContain('Summary:\ncompact snapshot');
    // File restoration is intentionally disabled — see the TODO at the top
    // of post-compact-finalize.ts. No <restored_files> message should be
    // appended, and the compact tail must not include replayed read_file
    // bodies.
    //
    // 日本語
    // ファイル復元は意図的に無効化されている — post-compact-finalize.ts 冒頭の TODO を参照。
    // <restored_files> メッセージは追加されず、圧縮後の末尾に read_file の本文を再生したものも含まれない。
    // 【注意: 実装との差異】現在の post-compact-finalize.ts 冒頭に該当する TODO は無い。ファイル復元は
    // 無効化されておらず、compress() の外側（apply-post-compact.ts → finalizePostCompact()）で
    // 添付として行われる（pipeline.ts の「Post-compact restore is a no-op pass-through」のコメント参照）。
    // このテストは compress() の戻り値に復元メッセージが含まれないことだけを確認している。
    expect(
      result.newHistory?.some((msg) =>
        (getContentBlocks(msg)[0] as TextBlock)?.text?.includes(
          '<restored_files>',
        ),
      ),
    ).toBe(false);
    expect(
      result.newHistory?.some((msg) =>
        (getContentBlocks(msg)[0] as TextBlock)?.text?.includes(
          '/tmp/project/src/alpha.ts',
        ),
      ),
    ).toBe(false);
  });

  it('preserves a trailing unpaired model(tool_use) in newHistory when compaction fires at a turn boundary', async () => {
    // Regression: session-2026-04-11T05-18-6c43633e.json. Compaction fired
    // while the model had emitted a tool_use but the matching tool_result
    // was still pending as the next turn's user message. Without the
    // trailing-tool_use guard in fork-compact.ts, the tool_use is only
    // referenced narratively in the snapshot — the next turn's
    // sendMessageStream appends the pending tool_result onto [snapshot]
    // and the API rejects with:
    //   messages.0.content.N: unexpected tool_use_id found in tool_result
    //   blocks: toolu_vrtx_...
    //
    // 日本語
    // 回帰テスト: session-2026-04-11T05-18-6c43633e.json。モデルが tool_use を出力したが、対応する
    // tool_result はまだ次のターンの user メッセージとして保留中、というタイミングで圧縮が発火した。
    // fork-compact.ts の「末尾の tool_use を守るガード」が無いと、その tool_use は要約（snapshot）の中で
    // 文章として言及されるだけになる — 次のターンの sendMessageStream は保留中の tool_result を
    // [snapshot] の後ろに追加し、API は次のエラーで拒否する:
    //   messages.0.content.N: unexpected tool_use_id found in tool_result blocks: toolu_vrtx_...
    //   （tool_result に対応する tool_use が見つからない）
    forceLowAutoCompactThreshold();
    const pendingToolUse: Message = makeAssistant([
      {
        type: 'tool_use' as const,
        id: 'pending-tool-use-1',
        name: SHELL_TOOL_NAME,
        input: { command: 'sed -n 60,100p extensionLoader.ts' },
      },
    ]);
    const originalHistory: Message[] = [
      makeUser([
        {
          type: 'text' as const,
          text: 'investigate MCP injection. '.repeat(50),
        },
      ]),
      makeAssistant([
        {
          type: 'text' as const,
          text: 'sure, let me look at the codebase for injection vectors. '.repeat(
            50,
          ),
        },
      ]),
      pendingToolUse,
    ];

    const state = createEmptyCompressionPipelineState();
    const stateStore = {
      getState: vi.fn(() => state),
      saveState: vi.fn(),
    };
    const config = {
      ...testRequestConfig(),
      ...testCompressionConfig(),
      getModelProviderManager: requestModelSource.getModelProviderManager,
      getCompressionConfig: () => ({
        ...DEFAULT_COMPRESSION_CONFIG,
        autoCompact: {
          maxConsecutiveFailures: 3,
        },
      }),
      getSessionId: () => 'session-main',
      getActiveSessionTranscriptPath: () => '/tmp/session-main.jsonl',
      getWorkspaceContext: () => ({ getDirectories: () => [] }),
      getTargetDir: () => '/tmp/project',
    } as unknown as CompressOptions['config'];

    const pipeline = new CompressionPipeline(
      { modelProviderManager: testModelProviderManager(), target: 'main' },
      stateStore as unknown as CompressionStateStore,
    );

    const result = await pipeline.compress([...originalHistory], {
      modelResolution: testProviderModelResolution('test-model', {}),
      promptId: 'prompt-pending-tooluse',
      force: false,
      config,
    });

    expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
    expect(result.newHistory).not.toBeNull();
    // First message is the snapshot; last message must still be the
    // original trailing assistant(tool_use) so the pending tool_result can
    // pair with it on the next turn.
    // 先頭側のメッセージは要約で、最後のメッセージは元の末尾の assistant(tool_use) のままでなければならない。
    // そうすれば次のターンで保留中の tool_result がそれと対になれる。
    // 【補足】newHistory[0] は境界マーカー、[1] が要約メッセージ。
    expect(
      (getContentBlocks(result.newHistory![1])[0] as TextBlock)?.text,
    ).toContain('Summary:');
    const last = result.newHistory?.at(-1);
    expect(last?.type).toBe('assistant');
    expect(
      getContentBlocks(last!).some(
        (block) =>
          block.type === 'tool_use' && block.id === 'pending-tool-use-1',
      ),
    ).toBe(true);
  });

  it('does not preserve a trailing model(tool_use) whose response was already seen in a prior compression round', async () => {
    // Regression: session-2026-04-11T06-58-a0c83a3d.json. Idx 59's
    // auto-compact produced `[snapshot, model(tool_use=…9xNr)]` even
    // though …9xNr's functionResponse had already been processed in a
    // prior compression round (its id was in `seenFunctionResponseIds`).
    // On the next user turn the API rejected the request with
    //   `tool_use ids were found without tool_result blocks:
    //    toolu_bdrk_01MoQYkfhHuUDp3ZBeUH9xNr`.
    // Fork-compact must skip the trailing-tool_use preservation when the
    // id has already been seen — preserving it would reintroduce the
    // exact orphan the upstream rejects.
    //
    // 日本語
    // 回帰テスト: session-2026-04-11T06-58-a0c83a3d.json。インデックス 59 の自動圧縮が
    // `[snapshot, model(tool_use=…9xNr)]` を生成したが、…9xNr の結果（functionResponse）は以前の圧縮ラウンドで
    // 既に処理済みだった（ID が `seenFunctionResponseIds` に入っていた）。次のユーザーターンで API は
    //   `tool_use ids were found without tool_result blocks: toolu_bdrk_01MoQYkfhHuUDp3ZBeUH9xNr`
    // （結果ブロックの無い tool_use がある）というエラーでリクエストを拒否した。
    // fork-compact は、ID が既に見られている場合は末尾 tool_use の保持をスキップしなければならない —
    // 保持すると、上流が拒否するのとまったく同じ孤立呼び出し（orphan）を再び作ってしまう。
    forceLowAutoCompactThreshold();
    const staleToolUse: Message = makeAssistant([
      {
        type: 'tool_use' as const,
        id: 'toolu_bdrk_01MoQYkfhHuUDp3ZBeUH9xNr',
        name: SHELL_TOOL_NAME,
        input: { command: 'git status' },
      },
    ]);
    const originalHistory: Message[] = [
      makeUser([
        {
          type: 'text' as const,
          text: '刚刚干了啥',
        },
      ]),
      makeAssistant([
        {
          type: 'text' as const,
          text: '让我查看一下仓库状态',
        },
      ]),
      staleToolUse,
    ];

    // Seed seenFunctionResponseIds with the tool_use id — as if a prior
    // compression round had already paired & recorded its functionResponse.
    // seenFunctionResponseIds に tool_use の ID を事前に入れておく — 以前の圧縮ラウンドで
    // 既に結果と対にして記録済みであるかのように見せる。
    const state = createEmptyCompressionPipelineState();
    state.seenFunctionResponseIds.push('toolu_bdrk_01MoQYkfhHuUDp3ZBeUH9xNr');
    const stateStore = {
      getState: vi.fn(() => state),
      saveState: vi.fn(),
    };
    const config = {
      ...testRequestConfig(),
      ...testCompressionConfig(),
      getModelProviderManager: requestModelSource.getModelProviderManager,
      getCompressionConfig: () => ({
        ...DEFAULT_COMPRESSION_CONFIG,
        autoCompact: {
          maxConsecutiveFailures: 3,
        },
      }),
      getSessionId: () => 'session-main',
      getActiveSessionTranscriptPath: () => '/tmp/session-main.jsonl',
      getWorkspaceContext: () => ({ getDirectories: () => [] }),
      getTargetDir: () => '/tmp/project',
    } as unknown as CompressOptions['config'];

    const pipeline = new CompressionPipeline(
      { modelProviderManager: testModelProviderManager(), target: 'main' },
      stateStore as unknown as CompressionStateStore,
    );

    const result = await pipeline.compress([...originalHistory], {
      modelResolution: testProviderModelResolution('test-model', {}),
      promptId: 'prompt-stale-tooluse',
      force: false,
      config,
    });

    expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
    expect(result.newHistory).not.toBeNull();
    // Only the snapshot should be in newHistory — the stale tool_use
    // must NOT be preserved, otherwise the next turn rebuilds the orphan.
    // newHistory shape after refactor: [boundaryMarker, snapshotUser]. The
    // stale tool_use must NOT appear past the snapshot.
    //
    // 日本語
    // newHistory には要約だけが入るべき — 古い tool_use を保持してはならない。保持すると次のターンで孤立呼び出しが再現する。
    // リファクタリング後の newHistory の形は [境界マーカー, 要約ユーザーメッセージ]。古い tool_use は要約の後ろに現れてはならない。
    expect(result.newHistory).toHaveLength(2);
    expect(result.newHistory?.[0]?.type).toBe('system');
    expect((result.newHistory![0] as { subtype?: string })?.subtype).toBe(
      'compact_boundary',
    );
    expect(result.newHistory?.[1]?.type).toBe('user');
    expect(
      (getContentBlocks(result.newHistory![1])[0] as TextBlock)?.text,
    ).toContain('Summary:');
    // Safety-belt: the stale functionCall id must not appear anywhere in
    // the compressed output.
    // 念のための確認: 古い呼び出し ID が圧縮後の出力のどこにも現れてはならない。
    const serialized = JSON.stringify(result.newHistory);
    expect(serialized).not.toContain('toolu_bdrk_01MoQYkfhHuUDp3ZBeUH9xNr');
  });

  it('preserves a trailing parallel model(tool_use) batch when all ids are genuinely pending', async () => {
    // Parallel tool_use variant of the pending-preservation test: a single
    // model message emits three functionCalls at once, none of which have
    // been seen before. All three ids must still be preserved so the
    // pending functionResponse batch can pair on the next turn.
    //
    // 日本語
    // 「保留中の呼び出しを保持する」テストの並列 tool_use 版: 1 つのモデルメッセージが一度に 3 つの
    // ツール呼び出しを出し、どれもまだ見られていない。保留中の結果のまとまりが次のターンで対になれるよう、
    // 3 つの ID すべてを保持しなければならない。
    forceLowAutoCompactThreshold();
    const parallelToolUse: Message = makeAssistant([
      {
        type: 'tool_use' as const,
        id: 'parallel-tool-A',
        name: SHELL_TOOL_NAME,
        input: { command: 'git status' },
      },
      {
        type: 'tool_use' as const,
        id: 'parallel-tool-B',
        name: SHELL_TOOL_NAME,
        input: { command: 'git diff' },
      },
      {
        type: 'tool_use' as const,
        id: 'parallel-tool-C',
        name: SHELL_TOOL_NAME,
        input: { command: 'git log -3' },
      },
    ]);
    const originalHistory: Message[] = [
      makeUser([
        {
          type: 'text' as const,
          text: 'investigate repo state',
        },
      ]),
      makeAssistant([
        {
          type: 'text' as const,
          // Keep enough summarized text to reduce tokens while retaining all
          // three pending calls verbatim after compaction.
          // 要約対象となるテキストを十分な量にして圧縮でトークンが減るようにしつつ、
          // 3 つの保留中の呼び出しは圧縮後もそのまま残るようにする。
          text: 'kicking off a few parallel checks '.repeat(30),
        },
      ]),
      parallelToolUse,
    ];

    const state = createEmptyCompressionPipelineState();
    const stateStore = {
      getState: vi.fn(() => state),
      saveState: vi.fn(),
    };
    const config = {
      ...testRequestConfig(),
      ...testCompressionConfig(),
      getModelProviderManager: requestModelSource.getModelProviderManager,
      getCompressionConfig: () => ({
        ...DEFAULT_COMPRESSION_CONFIG,
        autoCompact: {
          maxConsecutiveFailures: 3,
        },
      }),
      getSessionId: () => 'session-main',
      getActiveSessionTranscriptPath: () => '/tmp/session-main.jsonl',
      getWorkspaceContext: () => ({ getDirectories: () => [] }),
      getTargetDir: () => '/tmp/project',
    } as unknown as CompressOptions['config'];

    const pipeline = new CompressionPipeline(
      { modelProviderManager: testModelProviderManager(), target: 'main' },
      stateStore as unknown as CompressionStateStore,
    );

    const result = await pipeline.compress([...originalHistory], {
      modelResolution: testProviderModelResolution('test-model', {}),
      promptId: 'prompt-parallel-pending',
      force: false,
      config,
    });

    expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
    // Shape after refactor: [boundaryMarker, snapshotUser, parallelToolUse].
    // リファクタリング後の形: [境界マーカー, 要約ユーザーメッセージ, 並列 tool_use]。
    expect(result.newHistory).toHaveLength(3);
    expect(result.newHistory?.[0]?.type).toBe('system');
    expect((result.newHistory![0] as { subtype?: string })?.subtype).toBe(
      'compact_boundary',
    );
    const last = result.newHistory?.at(-1);
    expect(last?.type).toBe('assistant');
    const preservedIds = (last ? getContentBlocks(last) : [])
      .filter(
        (block): block is typeof block & { type: 'tool_use' } =>
          block.type === 'tool_use',
      )
      .map((block) => block.id);
    expect(preservedIds).toEqual([
      'parallel-tool-A',
      'parallel-tool-B',
      'parallel-tool-C',
    ]);
  });

  it('drops a trailing parallel model(tool_use) batch when any id is already in seenFunctionResponseIds', async () => {
    // Parallel tool_use variant of the stale-drop test: since parallel
    // functionCalls are emitted and paired atomically, a hit on any one
    // of their ids means the entire batch was already resolved in a prior
    // compression round. Preserving only "unseen" ids would split the
    // model message and still orphan the stale one, so the whole batch
    // must be dropped.
    //
    // 日本語
    // 「古い呼び出しを破棄する」テストの並列 tool_use 版: 並列のツール呼び出しはまとめて出力され、まとめて
    // 結果と対になるので、どれか 1 つの ID が見られていれば、まとまり全体が以前の圧縮ラウンドで解決済みだと分かる。
    // 「見られていない」ID だけを残すとモデルメッセージを分割することになり、しかも古い方は孤立したままなので、
    // まとまり全体を破棄しなければならない。
    forceLowAutoCompactThreshold();
    const parallelToolUse: Message = makeAssistant([
      {
        type: 'tool_use' as const,
        id: 'parallel-stale-A',
        name: SHELL_TOOL_NAME,
        input: { command: 'git status' },
      },
      {
        type: 'tool_use' as const,
        id: 'parallel-stale-B',
        name: SHELL_TOOL_NAME,
        input: { command: 'git diff' },
      },
    ]);
    const originalHistory: Message[] = [
      makeUser([
        {
          type: 'text' as const,
          text: 'investigate repo state',
        },
      ]),
      makeAssistant([
        {
          type: 'text' as const,
          text: 'kicking off a few parallel checks',
        },
      ]),
      parallelToolUse,
    ];

    const state = createEmptyCompressionPipelineState();
    // Seed both ids — models always pair the whole batch together, so
    // either all or none will be in seenFunctionResponseIds in practice.
    // 両方の ID を事前に入れる — モデルは常にまとまり全体を一緒に対にするので、実際には
    // seenFunctionResponseIds に全部入っているか、1 つも入っていないかのどちらかになる。
    state.seenFunctionResponseIds.push('parallel-stale-A');
    state.seenFunctionResponseIds.push('parallel-stale-B');
    const stateStore = {
      getState: vi.fn(() => state),
      saveState: vi.fn(),
    };
    const config = {
      ...testRequestConfig(),
      ...testCompressionConfig(),
      getModelProviderManager: requestModelSource.getModelProviderManager,
      getCompressionConfig: () => ({
        ...DEFAULT_COMPRESSION_CONFIG,
        autoCompact: {
          maxConsecutiveFailures: 3,
        },
      }),
      getSessionId: () => 'session-main',
      getActiveSessionTranscriptPath: () => '/tmp/session-main.jsonl',
      getWorkspaceContext: () => ({ getDirectories: () => [] }),
      getTargetDir: () => '/tmp/project',
    } as unknown as CompressOptions['config'];

    const pipeline = new CompressionPipeline(
      { modelProviderManager: testModelProviderManager(), target: 'main' },
      stateStore as unknown as CompressionStateStore,
    );

    const result = await pipeline.compress([...originalHistory], {
      modelResolution: testProviderModelResolution('test-model', {}),
      promptId: 'prompt-parallel-stale',
      force: false,
      config,
    });

    expect(result.info.compressionStatus).toBe(CompressionStatus.COMPRESSED);
    // Shape after refactor: [boundaryMarker, snapshotUser]; the stale
    // tool_use must NOT be preserved.
    // リファクタリング後の形: [境界マーカー, 要約ユーザーメッセージ]。古い tool_use は保持してはならない。
    expect(result.newHistory).toHaveLength(2);
    expect(result.newHistory?.[0]?.type).toBe('system');
    expect((result.newHistory![0] as { subtype?: string })?.subtype).toBe(
      'compact_boundary',
    );
    const serialized = JSON.stringify(result.newHistory);
    expect(serialized).not.toContain('parallel-stale-A');
    expect(serialized).not.toContain('parallel-stale-B');
  });
  // 【補足】要約は発火しない（NOOP）が、ツール結果の容量制限による置換は行われたケース。確認すること:
  // 1. 置換後の履歴が newHistory として返る（NOOP でも null にならない）
  // 2. 入力の履歴オブジェクトは変更されない（元の 25 万文字のまま）
  // 3. 置換後の内容に内部用のタグ（'[id:'）やリクエスト専用の上書き（requestHistoryOverride）を付けない
  // 4. 要約モデルは選択されず、置換判断は state に記録・保存（saveState）される
  it('keeps budget replacements on NOOP without mutating input or adding request tags', async () => {
    vi.stubEnv(ENV_AUTOCOMPACT_WINDOW, '200000');
    const tempDir = fs.mkdtempSync(
      path.join(os.tmpdir(), 'compact-budget-pipeline-'),
    );
    const manager = testModelProviderManager();
    const selectCompactModel = vi.mocked(manager.select);
    try {
      const state = createEmptyCompressionPipelineState();
      const saveState = vi.fn();
      const pipeline = new CompressionPipeline(
        { modelProviderManager: manager, target: 'main' },
        {
          getState: () => state,
          saveState,
        } as unknown as CompressionStateStore,
      );
      const originalText = 'x'.repeat(250_000);
      const history = [
        makeAssistant([
          { type: 'tool_use', id: 'large-tool', name: 'shell', input: {} },
        ]),
        makeUser([
          {
            type: 'tool_result',
            tool_use_id: 'large-tool',
            content: originalText,
            is_error: false,
          },
        ]),
      ];
      const result = await pipeline.compress(history, {
        modelResolution: testProviderModelResolution('test-model', {}),
        promptId: 'budget-only',
        force: false,
        config: {
          ...testRequestConfig(),
          ...testCompressionConfig(),
          getModelProviderManager: requestModelSource.getModelProviderManager,
          getCompressionConfig: () => DEFAULT_COMPRESSION_CONFIG,
          getSessionId: () => 'budget-only',
          getActiveSessionTranscriptPath: () =>
            path.join(tempDir, 'budget-only.jsonl'),
          getNextCompressionTruncationId: () => 1,
          getTruncateToolOutputThreshold: () => 120,
          storage: {
            getProjectTempDir: () => tempDir,
            getProjectRoot: () => tempDir,
          },
        } as unknown as CompressOptions['config'],
      });
      expect(result.info.compressionStatus).toBe(CompressionStatus.NOOP);
      expect(result.newHistory).not.toBeNull();
      const original = getContentBlocks(history[1])[0];
      const replaced = getContentBlocks(result.newHistory![1])[0];
      expect(original).toMatchObject({ content: originalText });
      expect(replaced).toMatchObject({
        content: expect.stringContaining('For full output see:'),
      });
      expect(JSON.stringify(result.newHistory)).not.toContain('[id:');
      expect(result).not.toHaveProperty('requestHistoryOverride');
      expect(selectCompactModel).not.toHaveBeenCalled();
      expect(saveState).toHaveBeenCalled();
      expect(state.replacementDecisions['large-tool']).toBeDefined();
    } finally {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  });

  // 【補足】既に 1 回圧縮済みのセッション（先頭が境界マーカー＋前回の要約）で、ツール結果の置換によって
  // 実際のリクエストが小さくなった後にトークン数を数え直すことを検証する。
  // 直前の応答の usage（10 万トークン）は置換前のものなので、そのまま使うと誤って圧縮が発火する。
  // - 'none': 置換後は小さいので NOOP。境界マーカーはそのまま残る
  // - それ以外: 置換後の履歴に加えて、prefix / 送信予定のターン / 添付 / システムプロンプト / ツール定義の
  //   どれか 1 つが 10 万文字あれば、それを数えに含めてしきい値を超え、圧縮が発火する
  // どの場合も入力の履歴は変更されず、置換判断は state に記録される。
  it.each([
    'none',
    'prefix',
    'pending',
    'attachment',
    'system',
    'tools',
  ] as const)(
    'recounts %s tokens after tool replacement in an already compacted session',
    async (source) => {
      vi.stubEnv(ENV_AUTOCOMPACT_WINDOW, '50000');
      const tempDir = fs.mkdtempSync(
        path.join(os.tmpdir(), 'compact-budget-count-'),
      );
      try {
        const boundary = createCompactBoundaryMessage({
          trigger: 'auto',
          preTokens: 100_000,
        });
        const toolCall = makeAssistant([
          {
            type: 'tool_use',
            id: 'large-tool',
            name: SHELL_TOOL_NAME,
            input: {},
          },
        ]);
        // This server usage predates tool replacement and must not force
        // compaction when the reduced request is below the threshold.
        // このサーバー報告の usage はツール結果の置換より前のものであり、縮小後のリクエストが
        // しきい値未満なら、これを理由に圧縮を強制してはならない。
        toolCall.message.usage = {
          ...cloneUsage(),
          input_tokens: 100_000,
          output_tokens: 10,
        };
        const history: Message[] = [
          boundary,
          makeUser('Previous compact summary', { isCompactSummary: true }),
          toolCall,
          makeUser([
            {
              type: 'tool_result',
              tool_use_id: 'large-tool',
              content: 'x'.repeat(250_000),
              is_error: false,
            },
          ]),
        ];
        const originalMessages = JSON.stringify(history.slice(1));
        const largeText = 'x'.repeat(100_000);
        const extraOptions: Partial<CompressOptions> = {};
        if (source === 'prefix')
          extraOptions.requestPrefixMessages = [makeUser(largeText)];
        if (source === 'pending')
          extraOptions.pendingTurnForThreshold = [makeUser(largeText)];
        if (source === 'system')
          extraOptions.systemPrompt = systemPromptFromText(largeText);
        if (source === 'tools')
          extraOptions.tools = [
            { name: 'large_schema', description: largeText },
          ];
        if (source === 'attachment') {
          extraOptions.pendingTurnForThreshold = [
            {
              type: 'attachment',
              uuid: 'pending-reminder',
              timestamp: boundary.timestamp,
              attachment: {
                type: 'task_reminder',
                content: [
                  {
                    id: '1',
                    subject: largeText,
                    description: '',
                    status: 'pending',
                    blocks: [],
                    blockedBy: [],
                  },
                ],
                itemCount: 1,
              },
            },
          ];
        }
        const state = createEmptyCompressionPipelineState();
        const pipeline = new CompressionPipeline(
          { modelProviderManager: testModelProviderManager(), target: 'main' },
          {
            getState: () => state,
            saveState: vi.fn(),
          } as unknown as CompressionStateStore,
        );
        vi.mocked(runForkedAgent).mockClear();
        const result = await pipeline.compress(history, {
          modelResolution: testProviderModelResolution('test-model', {
            context: { contextWindow: 50_000 },
          }),
          promptId: 'budget-count',
          force: false,
          config: {
            ...testRequestConfig(),
            ...testCompressionConfig(),
            getModelProviderManager: requestModelSource.getModelProviderManager,
            getCompressionConfig: () => DEFAULT_COMPRESSION_CONFIG,
            getSessionId: () => 'budget-count',
            getActiveSessionTranscriptPath: () =>
              path.join(tempDir, 'budget-count.jsonl'),
            getNextCompressionTruncationId: () => 1,
            getTruncateToolOutputThreshold: () => 120,
            getWorkspaceContext: () => ({ getDirectories: () => [] }),
            storage: {
              getProjectTempDir: () => tempDir,
              getProjectRoot: () => tempDir,
            },
          } as unknown as CompressOptions['config'],
          ...extraOptions,
        });
        expect(JSON.stringify(history.slice(1))).toBe(originalMessages);
        expect(state.replacementDecisions['large-tool']).toBeDefined();
        expect(result.info.compressionStatus).toBe(
          source === 'none'
            ? CompressionStatus.NOOP
            : CompressionStatus.COMPRESSED,
        );
        expect(runForkedAgent).toHaveBeenCalledTimes(source === 'none' ? 0 : 1);
        if (source === 'none') {
          expect(result.newHistory?.[0]).toEqual(boundary);
          expect(result.info.originalTokenCount).toBeLessThan(1_000);
        }
      } finally {
        fs.rmSync(tempDir, { recursive: true, force: true });
      }
    },
  );
});

// 【補足】リモート設定（getConfigValue）で配信される自動圧縮ポリシー（モデルごとのしきい値上限
// model_threshold_caps）が、パイプライン全体で一貫して使われることを検証する。
// qfmodel の上限は 600,000 トークン: 599,999 では NOOP、600,000 ちょうどで圧縮、force=true なら 10 トークンでも圧縮。
// 要約の実行中にリモート設定が 500,000 に更新されても、発火時点のポリシーを書き換えないことも確認する。
describe('automatic policy across pipeline stages', () => {
  afterEach(() => vi.mocked(getConfigValue).mockReset());
  it.each([
    [599999, false],
    [600000, false],
    [10, true],
  ] as const)(
    'applies the auto-compact threshold at %i tokens (force=%s)',
    async (tokens, force) => {
      vi.mocked(getConfigValue).mockReturnValue({
        enabled: true,
        model_threshold_caps: { qfmodel: 600000 },
      });
      const stateStore = {
        getState: () => createEmptyCompressionPipelineState(),
        saveState: vi.fn(),
      };
      const config = {
        ...testRequestConfig(),
        ...testCompressionConfig(),
        getModelProviderManager: requestModelSource.getModelProviderManager,
        getCompressionConfig: () => DEFAULT_COMPRESSION_CONFIG,
        getSessionId: () => 'policy-stats-session',
        getActiveSessionTranscriptPath: () =>
          '/tmp/policy-stats-session.jsonl',
        getWorkspaceContext: () => ({ getDirectories: () => [] }),
      } as unknown as CompressOptions['config'];
      const assistant = makeAssistant([
        { type: 'text', text: 'previous response' },
      ]);
      assistant.message = { ...assistant.message, model: 'qfmodel' };
      assistant.message.usage = {
        ...cloneUsage(),
        input_tokens: tokens,
        output_tokens: 0,
      };
      const pipeline = new CompressionPipeline(
        { modelProviderManager: testModelProviderManager(), target: 'main' },
        stateStore as unknown as CompressionStateStore,
      );
      if (force || tokens >= 600000) {
        vi.mocked(runForkedAgent).mockImplementationOnce(async () => {
          // A remote update while summarizing must not rewrite the trigger's policy.
          // 要約中のリモート更新が、発火時点のポリシーを書き換えてはならない。
          vi.mocked(getConfigValue).mockReturnValue({
            enabled: true,
            model_threshold_caps: { qfmodel: 500000 },
          });
          return {
            messages: [],
            totalUsage: cloneUsage(),
            textContent: '<summary>compact snapshot</summary>',
          };
        });
      }
      const priorInput = makeUser('hello');
      assistant.requestTokenAnchor = createRequestTokenAnchor({
        model: 'qfmodel',
        messages: [priorInput],
      })(assistant.message.content);
      const result = await pipeline.compress([priorInput, assistant], {
        modelResolution: testProviderModelResolution('qfmodel', {
          context: { contextWindow: 1000000 },
        }),
        promptId: 'policy-test',
        trigger: 'auto',
        force,
        config,
      });
      if (force || tokens >= 600000) {
        expect(result.info.compressionStatus).toBe(
          CompressionStatus.COMPRESSED,
        );
      } else {
        expect(result.info.compressionStatus).toBe(CompressionStatus.NOOP);
      }
    },
  );
});
