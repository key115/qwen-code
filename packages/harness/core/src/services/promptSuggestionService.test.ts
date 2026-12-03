/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cloneUsage } from '../protocol/provider/empty-usage.js';
import type { Message } from '../protocol/transcript/message.js';
import type { Config } from '../config/config.js';
import type { ModelProviderManager } from '../provider/impl/modelProviderManager.js';
import type { ModelMessage } from '../provider/event/modelCompleteEvent.js';
import type { ModelStreamRequest } from '../provider/modelStreamRequest.js';
import type { ModelStreamResponse } from '../provider/modelStreamResponse.js';
import type { ModelSelection } from '../provider/model/modelSelection.js';
import type { ModelSelectContext } from '../provider/model/modelSelectContext.js';
import { resolveSelectedModelConfig } from '../provider/model/modelConfig.js';
import {
  testProviderModel,
  testRequestConfig,
} from '../test-utils/model-resolution.js';
import type { CacheSafeQuerySnapshot } from '../core/cache-safe-query-snapshot.js';
import { capturePromptSuggestionForkSource } from './promptSuggestionFork.js';
import { runForkedAgent } from '../core/forkedAgent.js';
import {
  PREDICTION_FORK_REQUEST,
  onModelRequestScopeEnd,
} from '../model-request/request-scope.js';
import {
  clearSessionCredits,
  getSessionCreditsSnapshot,
  recordCompletedRequest,
} from './session-state-usage.js';

import {
  installConfigService,
  stopConfigService,
} from '../config-service/index.js';
import type {
  ConfigService,
  ConfigValueListener,
} from '../config-service/config-service.js';
import { PROMPT_SUGGESTION_FEATURE_GATE } from '../config-service/features/promptSuggestion.js';
import type { GetModelPolicyCallback } from '../core/model-policy.js';
import {
  PromptSuggestionService,
  shouldFilterSuggestion,
  tryGeneratePromptSuggestion,
} from './promptSuggestionService.js';
import {
  getSessionIdFromContext,
  customContextContext,
  getCustomContextFromContext,
  businessInfoContext,
  requestSetIdContext,
} from '../utils/sessionIdContext.js';

// 【補足】このファイルの役割: promptSuggestionService.ts の PromptSuggestionService /
// tryGeneratePromptSuggestion() / shouldFilterSuggestion() の単体テスト。
// 「プロンプト提案（prompt suggestion）」とは、AI の応答が終わった直後に
// 「ユーザーが次に入力しそうな 1 文」（例: 'run the tests'）を軽量モデルで予測し、入力欄に薄く表示する機能。
// CLI では packages/harness/cli/src/ui/hooks/useLocalTuiSessionOrchestrator.ts や
// cli/src/thread-manager/thread-session/query/sessionQueryRunner.ts から呼ばれる。
// 生成方式は 2 通りある:
// 1. 通常方式: 直近の会話を要約したテキスト（最大 4,000 文字）を作り、小さな「ユーティリティ」リクエストで予測する。
// 2. fork 方式（forkEnabled）: 完了した親ターンのシステムプロンプト・会話・ツール定義をそのまま再利用
//    （プロンプトキャッシュが効く完全一致の接頭辞）し、末尾に予測指示を足した 1 回だけのリクエストを送る。
// さらに機能ゲート（リモート設定サービス、QCS: 設定配信サービス【推測】）で
// enabled / mode（'legacy' = 旧ルール、'shared' = 統一ルール）/ forkEnabled が切り替わり、
// 実行中に設定が変わったら予測を中断・破棄する。
// テストの大半はモデル呼び出し（select / inference）をモックし、送信されたリクエストの中身と、
// 中断・タイムアウト・重複呼び出し時の振る舞いを検証する。
//
// 【補足】以下はテスト用の会話メッセージ（transcript の Message 型）を組み立てるファクトリー関数群。
// assistantMessage: テキスト 1 ブロックだけのアシスタント応答（stop_reason は end_turn）。
function assistantMessage(uuid: string, text = 'done'): Message {
  return {
    type: 'assistant',
    uuid,
    timestamp: '2026-01-01T00:00:00.000Z',
    message: {
      type: 'message',
      role: 'assistant',
      stop_sequence: null,
      container: null,
      context_management: null,
      id: uuid,

      model: 'test-model',
      stop_reason: 'end_turn',

      usage: cloneUsage(),
      content: [{ type: 'text', text }],
    },
  };
}

// 【補足】1 つの応答（同じ responseId）が複数メッセージに分割されて保存された状態を作る。
// 最後のブロック以外は stop_reason が null で usage を持たない（ストリーミング途中の保存形式を再現）。
function splitAssistantTextMessage(
  uuid: string,
  responseId: string,
  text: string,
  isLastBlock: boolean,
): Message {
  const message = assistantMessage(uuid, text);
  if (message.type === 'assistant') {
    message.message = { ...message.message, id: responseId };
    message.message = {
      ...message.message,
      stop_reason: isLastBlock ? 'end_turn' : null,
      usage: isLastBlock ? message.message.usage : undefined,
    };
    if (!isLastBlock) {
      delete message.message.usage;
    }
  }
  return message;
}

// 【補足】ツール呼び出し（tool_use）を 1 つ含むアシスタントメッセージ。
function assistantToolUseMessage(
  uuid: string,
  toolUse: { id: string; name: string; input: Record<string, unknown> },
): Message {
  return {
    type: 'assistant',
    uuid,
    timestamp: '2026-01-01T00:00:00.000Z',
    message: {
      type: 'message',
      role: 'assistant',
      stop_sequence: null,
      container: null,
      context_management: null,
      id: uuid,

      model: 'test-model',
      stop_reason: 'tool_use',

      usage: cloneUsage(),
      content: [{ type: 'tool_use', ...toolUse }],
    },
  };
}

// 【補足】1 つのアシスタントメッセージに複数のツール呼び出し（並列ツール呼び出し）を含める。
function assistantToolUseBatchMessage(
  uuid: string,
  toolUses: Array<{
    id: string;
    name: string;
    input: Record<string, unknown>;
  }>,
): Message {
  const message = assistantToolUseMessage(
    uuid,
    toolUses[0] ?? { id: `${uuid}-empty`, name: 'Unknown', input: {} },
  );
  if (message.type === 'assistant') {
    message.message = {
      ...message.message,
      content: toolUses.map((toolUse) => ({
        type: 'tool_use',
        ...toolUse,
      })),
    };
  }
  return message;
}

// 【補足】ユーザー発言。originKind が 'bridge' のものは外部連携（IDE 拡張など）経由の入力を表す。
function userMessage(
  uuid: string,
  text: string,
  originKind: 'human' | 'bridge' = 'human',
): Message {
  return {
    type: 'user',
    uuid,
    timestamp: '2026-01-01T00:00:00.000Z',
    origin: { kind: originKind },
    message: {
      role: 'user',
      content: text,
    },
  };
}

// 【補足】ツール実行結果（tool_result）を 1 つ含むユーザーメッセージ。
// LLM の API 仕様では、ツール結果は「user ロールのメッセージ」として返す。
function toolResultMessage(
  uuid: string,
  toolUseId: string,
  content: string,
  isError = false,
): Message {
  return {
    type: 'user',
    uuid,
    timestamp: '2026-01-01T00:00:00.000Z',
    message: {
      role: 'user',
      content: [
        {
          type: 'tool_result',
          tool_use_id: toolUseId,
          content,
          is_error: isError,
        },
      ],
    },
  };
}

// 【補足】複数のツール結果を 1 メッセージにまとめたもの（順序は呼び出し順と異なってもよい）。
function toolResultBatchMessage(
  uuid: string,
  results: Array<{ toolUseId: string; content: string; isError?: boolean }>,
): Message {
  return {
    type: 'user',
    uuid,
    timestamp: '2026-01-01T00:00:00.000Z',
    message: {
      role: 'user',
      content: results.map((result) => ({
        type: 'tool_result',
        tool_use_id: result.toolUseId,
        content: result.content,
        is_error: result.isError === true,
      })),
    },
  };
}

// 【補足】テスト全体で共有する変数:
// - generateContent: モデルの出力テキストを決めるモック（既定 'run the tests'）。
// - inference / select: ModelProviderManager の推論・モデル選択のモック。
// - gateValue / gateListeners: 機能ゲートの現在値と、変更を購読しているリスナー。
//   テスト終了時に gateListeners.size が 0 であることを多くのテストで確認しており、
//   これは「購読を必ず解除している（リークしない）」ことの検証になっている。
describe('promptSuggestionService', () => {
  let generateContent: ReturnType<
    typeof vi.fn<(request: ModelStreamRequest) => Promise<string>>
  >;
  let inference: ReturnType<typeof vi.fn<ModelProviderManager['inference']>>;
  let service: PromptSuggestionService;
  let config: Pick<Config, 'getModelProviderManager' | 'getModel'>;
  let select: ReturnType<typeof vi.fn<ModelProviderManager['select']>>;
  let baseSelection: ModelSelection;
  let gateValue: unknown;
  let gateListeners: Set<ConfigValueListener>;

  // 【補足】機能ゲートの値を変更し、購読中のリスナーへ通知する（リモート設定のホット変更を再現）。
  function updateGate(value: unknown): void {
    gateValue = value;
    for (const listener of gateListeners) listener(value);
  }

  // 【補足】モデルのストリーミング応答（ModelStreamResponse）の偽物を作る。
  // events は空のストリーム、completed は最終メッセージ（thinking ブロック + テキスト）、
  // partial は途中結果。思考ブロック（thinking）が提案に混ざらないことも暗に検証している。
  // `async *[Symbol.asyncIterator]() {}` は for await で回せる空の非同期イテレーターの定義。
  const response = (
    text: string,
    usage?: ModelMessage['usage'],
  ): ModelStreamResponse => {
    const message: ModelMessage = {
      messageId: 'suggestion-response',
      usage,
      model: 'lite',
      stopReason: 'end_turn',
      blocks: [
        { type: 'thinking', thinking: 'private' },
        { type: 'text', text },
      ],
    };
    return {
      events: { async *[Symbol.asyncIterator]() {} },
      completed: Promise.resolve(message),
      partial: Promise.resolve({ ...message, openBlocks: new Map() }),
    };
  };

  // 【補足】最初の推論リクエストから、user ロールのメッセージ（= 提案用に組み立てた会話コンテキスト）を
  // 取り出すヘルパー。見つからなければ「標準リクエストで提案コンテキストを送るべき」というエラーにする。
  function suggestionContext(): string {
    const request = generateContent.mock.calls[0]?.[0];
    const message = request?.prompt.messages.find(
      (message) => message.role === 'user',
    );
    if (!message || typeof message.content !== 'string') {
      throw new Error('应通过标准请求发送建议上下文');
    }
    return message.content;
  }

  // 【補足】各テストの前に、モック一式と偽の設定サービスを用意する。
  // 1. inference は generateContent の結果を response() で包んで返す。
  // 2. select は overrideSelection があればそれを、無ければ baseSelection（lite モデル）を返す。
  // 3. installConfigService() で、機能ゲート 'prompt_suggestion' だけに応答する偽の ConfigService を登録する。
  //    gateValue が undefined（未設定）のときは「有効・legacy・fork なし」として扱われる。
  beforeEach(() => {
    generateContent = vi.fn().mockResolvedValue('run the tests');
    inference = vi.fn(async (request: ModelStreamRequest) =>
      response(await generateContent(request)),
    );
    baseSelection = {
      model: {
        ...testProviderModel('lite'),
        limits: { maxContextTokens: 200_000, maxOutputTokens: 4096 },
      },
      config: { reasoning: { effort: 'none' } },
    };
    select = vi.fn(
      async (
        input: ModelSelectContext & { overrideSelection?: ModelSelection },
      ) => {
        const selection = input.overrideSelection ?? baseSelection;
        return {
          model: selection.model,
          config: resolveSelectedModelConfig(selection.model, selection.config),
        };
      },
    );
    config = {
      getModelProviderManager: () =>
        ({ select, inference }) as unknown as ModelProviderManager,
      getModel: () => 'auto',
    };
    service = new PromptSuggestionService(config);
    gateValue = undefined;
    gateListeners = new Set();
    const source: ConfigService = {
      start: async () => {},
      stop: async () => gateListeners.clear(),
      getValue: <T>(key: string) =>
        (key === PROMPT_SUGGESTION_FEATURE_GATE ? gateValue : undefined) as
          | T
          | undefined,
      onValueChange: (key, listener) => {
        if (key === PROMPT_SUGGESTION_FEATURE_GATE) gateListeners.add(listener);
        return () => {
          gateListeners.delete(listener);
        };
      },
      onError: () => () => {},
    };
    installConfigService(source);
  });

  // 【補足】設定サービスを停止し（リスナーも消える）、偽タイマーを使ったテストのために実タイマーへ戻す。
  afterEach(async () => {
    await stopConfigService();
    vi.useRealTimers();
  });

  // 【補足】fork 方式（完了した親ターンを再利用して予測する方式）のテスト群。
  describe('completed-turn prediction forks', () => {
    // 【補足】fork 方式のテスト前提を作るヘルパー。
    // - ゲートを有効化し、mode に応じて統一ルール（shared）か旧ルール（legacy）を選ぶ。
    // - 親ターン完了時点のスナップショット（CacheSafeQuerySnapshot）を作る。これは
    //   「キャッシュが効くよう完全に同じ形で再送できる」親リクエストの情報
    //   （システムプロンプト、会話、ツール定義、使用量、モデル解決結果など）。
    // - getCronManager を呼ぶと例外を投げるようにし、予測処理が定期実行機能に触れないことを確認できるようにする。
    // - capture() は capturePromptSuggestionForkSource() でスナップショットを取得し直す関数。
    function setupFork(mode: 'shared' | 'legacy' = 'shared') {
      updateGate({
        enabled: true,
        unifiedRulesEnabled: mode === 'shared',
        forkEnabled: true,
      });
      const sessionId = 'fork-session';
      const promptId = 'source-prompt';
      const requestSetId = 'source-request-set';
      const snapshot: CacheSafeQuerySnapshot = {
        completedTurn: {
          sessionId,
          promptId,
          requestSetId,
          sourceSessionId: 'resumed-from',
          requestIdentity: {
            model: 'auto',
            identity: 'test-account',
            permission: 'default',
          },
        },
        modelResolution: baseSelection,
        model: baseSelection.model.key,
        systemPrompt: [{ type: 'text', text: 'exact parent system prompt' }],
        forkContextMessages: [
          { role: 'user', content: 'Edit only app.ts and verify the change.' },
          {
            role: 'assistant',
            content: '',
            toolCalls: [{ id: 'read', name: 'Read', arguments: '{}' }],
          },
          { role: 'tool', toolCallId: 'read', content: 'prior tool evidence' },
          {
            role: 'assistant',
            content: 'The change is ready for verification.',
          },
        ],
        lastAssistantUsage: cloneUsage(),
        toolSchemas: [{ name: 'Read' }, { name: 'Edit' }],
      };
      const cron = vi.fn(() => {
        throw new Error('prediction accessed Cron');
      });
      const currentSnapshot = vi.fn<() => CacheSafeQuerySnapshot | null>(
        () => snapshot,
      );
      const forkConfig = {
        ...config,
        ...testRequestConfig(),
        hasModelProviderManager: () => true,
        getCacheSafeQuerySnapshot: currentSnapshot,
        getSessionId: () => sessionId,
        getPermissionMode: () => 'default',
        getCronManager: cron,
      } as unknown as Config;
      const capture = () =>
        capturePromptSuggestionForkSource(forkConfig, promptId, requestSetId, {
          host: 'sdk',
        });
      const request = {
        messages: [],
        businessInfo: Object.freeze({ version: '1', id: 'parent-business' }),
        sessionId,
        promptId,
        forkSource: capture(),
      };
      return {
        snapshot,
        currentSnapshot,
        capture,
        request,
        cron,
        forkConfig,
      };
    }

    // 【補足】スナップショットの作業ディレクトリ（workdirs）がモデル選択に渡され、
    // 選択が拒否された場合（例: 利用制限 C4）は推論せず null を返すことを、許可・拒否の両方で確認する。
    it.each([false, true])(
      'passes snapshot workdirs to fork selection and honors its rejection (blocked=%s)',
      async (blocked) => {
        const s = setupFork();
        const workdirs = ['/repo-a', '/repo-b'];
        s.snapshot.completedTurn!.workdirs = workdirs;
        if (blocked) {
          select.mockRejectedValueOnce(new Error('Model restricted by C4'));
        }
        const result = await service.tryGenerate(s.request);
        expect(select).toHaveBeenCalledExactlyOnceWith(
          expect.objectContaining({ purpose: 'suggestion', workdirs }),
        );
        if (blocked) {
          expect(result).toBeNull();
          expect(inference).not.toHaveBeenCalled();
        } else {
          expect(result?.suggestion).toBe('run the tests');
          expect(inference).toHaveBeenCalledOnce();
          expect(inference.mock.calls[0][0]).toMatchObject({
            qoder: { workdirs },
          });
        }
      },
    );

    // 【補足】fork 予測は「1 回だけのリクエスト（singleRequest）」として実行される。
    // その安全策（タイムアウト、キャンセル、ツール実行の禁止、後片付け）を検証するテスト群。
    describe('fork single-request safeguards', () => {
      // 【補足】fork 用の設定でサービスを作り直すヘルパー。
      function setupRequest() {
        const s = setupFork();
        service = new PromptSuggestionService(s.forkConfig);
        return s;
      }

      // 【補足】タスクルーティング（課金・ルーティング用のタスク ID）は、提案用のポリシーがあっても
      // 親ターンのものをそのまま使い、モデルも親のモデル解決結果を使うことを 3 パターンで確認する。
      // キャッシュを効かせるには親と同じルート・モデルでなければならないため。
      // $name は it.each のオブジェクトのプロパティを名前に埋め込む書式。
      it.each([
        { name: 'default', taskRouting: {} },
        { name: 'SDK policy', taskRouting: { policyTaskId: 'parent-task' } },
        {
          name: 'explicit task',
          taskRouting: { taskId: 'sec_scan', policyTaskId: 'parent-task' },
        },
      ])(
        'uses the completed parent route ($name) even with a suggestion policy',
        async ({ taskRouting }) => {
          const s = setupFork();
          const parent = s.snapshot.completedTurn!;
          parent.taskRouting = taskRouting;
          const policyService = new PromptSuggestionService(
            config,
            async () => ({
              labels: { taskId: 'agent_summary' },
            }),
          );
          inference.mockImplementationOnce(async () =>
            response('run the tests'),
          );
          expect((await policyService.tryGenerate(s.request))?.suggestion).toBe(
            'run the tests',
          );
          const [request] = inference.mock.calls[0];
          expect(request.resolution.model).toEqual(
            s.snapshot.modelResolution.model,
          );
          expect(request).toHaveProperty('qoder.taskRouting', taskRouting);
        },
      );

      // 【補足】推論強度（reasoning effort）や思考設定（thinking）は、提案ポリシーの指定に関係なく親の設定を継承し、
      // 変えるのは最大出力トークン（256）だけであることを確認する。
      // 親と設定が違うとプロンプトキャッシュが効かず、コストが増えるため。
      it.each([
        { effort: 'xhigh', policyEffort: undefined, thinking: undefined },
        {
          effort: 'xhigh',
          policyEffort: 'none',
          thinking: { type: 'adaptive' },
        },
        {
          effort: 'none',
          policyEffort: 'high',
          thinking: { type: 'disabled' },
        },
        {
          effort: 'high',
          policyEffort: 'none',
          thinking: { type: 'enabled', budgetTokens: 128 },
        },
      ] as const)(
        'inherits parent reasoning $effort with suggestion policy $policyEffort',
        async ({ effort, policyEffort, thinking }) => {
          const model = testProviderModel('ultimate');
          baseSelection = {
            model: {
              ...model,
              capabilities: {
                ...model.capabilities,
                reasoning: {
                  supported: true,
                  supportedEfforts: ['xhigh', 'high'],
                },
              },
            },
            config: {
              reasoning: {
                effort,
                ...(thinking && { thinking }),
                preserve: true,
              },
              context: { contextWindow: 64_000, maxOutputTokens: 32_000 },
              sampling: {
                temperature: 0.4,
                topP: 0.8,
                topK: 20,
                stop: ['END'],
              },
            },
          };
          const s = setupFork();
          const policyService = new PromptSuggestionService(
            config,
            async () => ({
              parameters: {
                reasoningEffort: policyEffort,
                contextWindow: 8192,
              },
            }),
          );
          await policyService.tryGenerate(s.request);
          expect(inference).toHaveBeenCalledOnce();
          const [request] = inference.mock.calls[0];
          expect(request.resolution.config).toEqual({
            ...baseSelection.config,
            context: { contextWindow: 64_000, maxOutputTokens: 256 },
          });
        },
      );

      // 【補足】予測実行時に周囲の AsyncLocalStorage の customContext（tenant: 'unrelated'）が変わっていても、
      // リクエストにはスナップショット取得時点の customContext（ここでは空）を使い、
      // 周囲のコンテキストも書き換えないことを確認する。
      it('uses the parent context snapshot even when the ambient context changes', async () => {
        const s = setupRequest();
        const forkSource = capturePromptSuggestionForkSource(
          s.forkConfig,
          s.request.promptId,
          'source-request-set',
        );
        inference.mockImplementationOnce(async (request) => {
          expect(getCustomContextFromContext()).toEqual({});
          expect(request).toMatchObject({ qoder: { customContext: {} } });
          return response('run the tests');
        });
        await customContextContext.run({ tenant: 'unrelated' }, async () => {
          expect(
            (await service.tryGenerate({ ...s.request, forkSource }))
              ?.suggestion,
          ).toBe('run the tests');
          expect(getCustomContextFromContext()).toEqual({
            tenant: 'unrelated',
          });
        });
        expect(inference).toHaveBeenCalledOnce();
      });

      // 【補足】runForkedAgent() を呼び出し側の中断シグナルなしで直接呼んでも、独自の締め切りがあること。
      // 偽タイマー（vi.useFakeTimers）で時間を進め、30 秒時点ではまだ中断されず、
      // さらに 30 秒（計 60 秒）経過すると TimeoutError で失敗し、タイマーが残らないことを確認する。
      it('has a local deadline even when directly invoked without a caller signal', async () => {
        vi.useFakeTimers();
        const s = setupRequest();
        inference.mockImplementationOnce(() => new Promise<never>(() => {}));
        const pending = runForkedAgent({
          mode: 'singleRequest',
          querySource: 'prompt_suggestion',
          config: s.forkConfig,
          selection: baseSelection,
          parent: {
            ...s.snapshot,
            completedTurn: {
              ...s.snapshot.completedTurn!,
              businessInfo: s.request.businessInfo,
            },
          },
          prompt: 'Predict the next user message',
        });
        const failed = pending.catch((error: unknown) => error);
        await vi.waitFor(() => expect(inference).toHaveBeenCalledOnce());
        await vi.advanceTimersByTimeAsync(30_000);
        expect(inference.mock.calls[0][0].control?.signal?.aborted).toBe(false);
        await vi.advanceTimersByTimeAsync(30_000);
        expect(await failed).toMatchObject({ name: 'TimeoutError' });
        expect(vi.getTimerCount()).toBe(0);
      });

      // 【補足】fork の仕組みはタイトル生成など他の用途でも使われる。提案機能が無効でも、
      // querySource が 'generate_session_title' のリクエストは実行され、業務種別（title_generation）や
      // ポリシーのタスク ID、リクエスト ID がその用途のものになり、完了通知（onCompleted）も 1 回呼ばれることを確認する。
      it('attributes another single-request fork to its own source with suggestions disabled', async () => {
        const s = setupRequest();
        updateGate({ enabled: false, forkEnabled: false });
        const onCompleted = vi.fn();
        const result = await runForkedAgent({
          mode: 'singleRequest',
          querySource: 'generate_session_title',
          policyLabels: { taskId: 'title-policy' },
          config: s.forkConfig,
          selection: baseSelection,
          parent: {
            ...s.snapshot,
            completedTurn: {
              ...s.snapshot.completedTurn!,
              businessInfo: s.request.businessInfo,
            },
          },
          prompt: 'Summarize the completed turn in a title',
          onCompleted,
        });
        expect(inference).toHaveBeenCalledOnce();
        const [request] = inference.mock.calls[0];
        expect(request).toMatchObject({
          qoder: {
            business: { sub_task: 'title_generation' },
            identity: { requestId: expect.any(String) },
            taskRouting: { policyTaskId: 'title-policy' },
          },
        });
        expect(result.textContent).toBe('run the tests');
        expect(onCompleted).toHaveBeenCalledOnce();
        const completion = onCompleted.mock.calls[0][0];
        expect(completion.success).toBe(true);
        expect(completion.modelRequestIds).toEqual([completion.requestId]);
        expect(request).toMatchObject({
          qoder: { identity: { requestId: completion.requestId } },
        });
      });

      // 【補足】予測リクエストは通常のエージェント実行機構（タスク登録、フック、スキル、メモリ、Cron）を
      // 一切通らないこと。アクセスされたら例外を投げる getter を仕込み、呼ばれていないことを確認する。
      // toolChoice: 'none' でツールを使わせず、PREDICTION_FORK_REQUEST という目印が付いていることも確認する。
      it('bypasses agent model defaults, Skill matching, hooks, memory and Cron', async () => {
        const s = setupRequest();
        const external = vi.fn(() => {
          throw new Error('Prediction accessed execution machinery');
        });
        Object.defineProperties(s.forkConfig, {
          taskRegistry: { get: external },
          turnHookFactories: { get: external },
        });
        Object.assign(s.forkConfig, {
          getSkillManager: external,
          getHookSystem: external,
          getUserMemory: external,
        });
        expect((await service.tryGenerate(s.request))?.suggestion).toBe(
          'run the tests',
        );
        expect(external).not.toHaveBeenCalled();
        expect(s.cron).not.toHaveBeenCalled();
        expect(inference).toHaveBeenCalledOnce();
        expect(inference.mock.calls[0][0].prompt.toolChoice).toBe('none');
        expect(PREDICTION_FORK_REQUEST in inference.mock.calls[0][0]).toBe(
          true,
        );
      });

      // 【補足】推論の開始（acquisition）がいつまでも応答しない場合でも、60 秒のタイムアウトで打ち切られ、
      // null を返し、中断シグナルが発火し、ゲートの購読とタイマーが残らないこと。
      // `using` は TypeScript 5.2 の明示的リソース管理構文で、スコープを抜けると spy が自動で元に戻る
      // （Java の try-with-resources に近い）。
      it('bounds an inference acquisition that never responds to cancellation', async () => {
        vi.useFakeTimers();
        using timeout = vi.spyOn(AbortSignal, 'timeout');
        const s = setupRequest();
        inference.mockImplementationOnce(() => new Promise<never>(() => {}));
        const pending = service.tryGenerate(s.request);
        await vi.waitFor(() => expect(inference).toHaveBeenCalledOnce());
        expect(timeout).toHaveBeenCalledWith(60_000);
        await vi.advanceTimersByTimeAsync(60_000);
        expect(await pending).toBeNull();
        expect(inference.mock.calls[0][0].control?.signal?.aborted).toBe(true);
        expect(gateListeners.size).toBe(0);
        expect(vi.getTimerCount()).toBe(0);
      });

      // 【補足】呼び出し側が先に中断して null を受け取った後で、遅れて応答が届いた場合、
      // その応答を cancel() して捨て、失敗する completed / partial も未処理の Promise 拒否にならないよう
      // きちんと受け止める（observe する）ことを確認する。
      it('cancels and observes a late response after the caller has already left', async () => {
        const s = setupRequest();
        let finish!: (result: ModelStreamResponse) => void;
        inference.mockImplementationOnce(
          () =>
            new Promise((resolve) => {
              finish = resolve;
            }),
        );
        const controller = new AbortController();
        const pending = service.tryGenerate({
          ...s.request,
          signal: controller.signal,
        });
        await vi.waitFor(() => expect(inference).toHaveBeenCalledOnce());
        controller.abort();
        expect(await pending).toBeNull();
        const cancel = vi.fn(() => new Promise<never>(() => {}));
        finish({
          ...response('late candidate'),
          completed: Promise.reject(new Error('late completion failure')),
          partial: Promise.reject(new Error('late partial failure')),
          cancel,
        });
        await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce());
        expect(inference).toHaveBeenCalledOnce();
        expect(gateListeners.size).toBe(0);
      });

      // 【補足】応答オブジェクトの受け渡し直後（マイクロタスク）に中断が起きた競合状態でも、
      // 受け取った応答を cancel() して null を返すこと。
      it('cancels a response when abort wins during acquisition handoff', async () => {
        const s = setupRequest();
        const controller = new AbortController();
        const cancel = vi.fn(() => new Promise<never>(() => {}));
        inference.mockImplementationOnce(() => {
          const acquisition = Promise.resolve({
            ...response('run tests'),
            cancel,
          });
          void acquisition.then(() => queueMicrotask(() => controller.abort()));
          return acquisition;
        });
        expect(
          await service.tryGenerate({
            ...s.request,
            signal: controller.signal,
          }),
        ).toBeNull();
        expect(cancel).toHaveBeenCalledOnce();
        expect(inference).toHaveBeenCalledOnce();
      });

      // 【補足】ストリームの next() も cancel() もイテレーターの return() も永遠に終わらない最悪の場合でも、
      // 60 秒で打ち切り、cancel と close をそれぞれ 1 回呼んで処理が戻ってくることを確認する。
      it('bounds a stuck stream even when cancel and iterator return never settle', async () => {
        vi.useFakeTimers();
        const s = setupRequest();
        const cancel = vi.fn(() => new Promise<never>(() => {}));
        const next = vi.fn(() => new Promise<never>(() => {}));
        const close = vi.fn(() => new Promise<never>(() => {}));
        inference.mockResolvedValueOnce({
          events: { [Symbol.asyncIterator]: () => ({ next, return: close }) },
          completed: new Promise<never>(() => {}),
          partial: new Promise<never>(() => {}),
          cancel,
        });
        const pending = service.tryGenerate(s.request);
        await vi.waitFor(() => expect(next).toHaveBeenCalledOnce());
        await vi.advanceTimersByTimeAsync(60_000);
        expect(await pending).toBeNull();
        expect(cancel).toHaveBeenCalledOnce();
        expect(close).toHaveBeenCalledOnce();
        expect(inference).toHaveBeenCalledOnce();
        expect(gateListeners.size).toBe(0);
        expect(vi.getTimerCount()).toBe(0);
      });

      // 【補足】ストリームの最初のイベントで Skill ツールの呼び出しが始まったら、残りを読まずに即座に打ち切る。
      // 予測リクエストでツールを実行させないための防御。
      it('rejects a streamed Skill call before consuming the rest of the stream', async () => {
        const s = setupRequest();
        const cancel = vi.fn(() => new Promise<never>(() => {}));
        const close = vi.fn(() => new Promise<never>(() => {}));
        const next = vi.fn(async () => ({
          done: false as const,
          value: {
            type: 'content_block_start' as const,
            index: 0,
            contentBlock: {
              type: 'tool_use' as const,
              id: 'skill',
              name: 'Skill',
              input: {},
            },
          },
        }));
        inference.mockResolvedValueOnce({
          events: { [Symbol.asyncIterator]: () => ({ next, return: close }) },
          completed: new Promise<never>(() => {}),
          partial: new Promise<never>(() => {}),
          cancel,
        });
        expect(await service.tryGenerate(s.request)).toBeNull();
        expect(next).toHaveBeenCalledOnce();
        expect(cancel).toHaveBeenCalledOnce();
        expect(close).toHaveBeenCalledOnce();
        expect(inference).toHaveBeenCalledOnce();
        expect(s.cron).not.toHaveBeenCalled();
      });

      // 【補足】テキストの一部を受信した後に通信エラーが起きても、途中結果（partial）の救出を待たずに null を返す。
      it('does not wait for partial salvage after text delivery and a transport failure', async () => {
        const s = setupRequest();
        const cancel = vi.fn(() => new Promise<never>(() => {}));
        inference.mockResolvedValueOnce({
          ...response(''),
          events: {
            async *[Symbol.asyncIterator]() {
              yield {
                type: 'content_block_start',
                index: 0,
                contentBlock: { type: 'text', text: '' },
              };
              yield {
                type: 'content_block_delta',
                index: 0,
                delta: { type: 'text_delta', text: 'run tests' },
              };
              throw new Error('stream failed after committed text');
            },
          },
          completed: new Promise<never>(() => {}),
          partial: new Promise<never>(() => {}),
          cancel,
        });
        expect(await service.tryGenerate(s.request)).toBeNull();
        expect(cancel).toHaveBeenCalledOnce();
        expect(inference).toHaveBeenCalledOnce();
      });

      // 【補足】max_tokens（出力上限で打ち切り）、refusal（拒否）、tool_use、テキストとツールの混在といった
      // 「完全な提案文と言えない」終了理由の応答は破棄し、再推論もしないこと。
      it.each(['max_tokens', 'refusal', 'tool_use', 'mixed_tool'] as const)(
        'discards %s without a second inference',
        async (kind) => {
          const s = setupRequest();
          const result = response('run the tests');
          const message = await result.completed;
          inference.mockResolvedValueOnce({
            ...result,
            completed: Promise.resolve({
              ...message,
              stopReason: kind === 'mixed_tool' ? 'end_turn' : kind,
              blocks:
                kind === 'mixed_tool'
                  ? [
                      ...message.blocks,
                      { type: 'tool_use', id: 'tool', name: 'Edit', input: {} },
                    ]
                  : message.blocks,
            }),
          });
          expect(await service.tryGenerate(s.request)).toBeNull();
          expect(inference).toHaveBeenCalledOnce();
        },
      );

      // 【補足】リクエストスコープ終了時の後片付け（onModelRequestScopeEnd のリスナー）が終わらなくても
      // 60 秒で打ち切られること、そして後片付けの対象が親の requestSetId（'source-request-set'）ではなく
      // 予測用に新しく発行した ID であること（親の処理を誤って片付けないこと）を確認する。
      it('bounds scope cleanup and never cleans up the parent request domain', async () => {
        vi.useFakeTimers();
        const s = setupRequest();
        const cleanup = vi.fn(() => new Promise<never>(() => {}));
        const unbind = onModelRequestScopeEnd(cleanup);
        try {
          const pending = requestSetIdContext.run('source-request-set', () =>
            service.tryGenerate(s.request),
          );
          await vi.waitFor(() => expect(cleanup).toHaveBeenCalled());
          await vi.advanceTimersByTimeAsync(60_000);
          expect(await pending).toBeNull();
          expect(cleanup).toHaveBeenCalledExactlyOnceWith(
            'fork-session',
            expect.not.stringMatching(/^source-request-set$/),
          );
          expect(inference).toHaveBeenCalledOnce();
          expect(gateListeners.size).toBe(0);
          expect(vi.getTimerCount()).toBe(0);
        } finally {
          unbind();
        }
      });
    });

    // 【補足】業務情報（business）の種別は、親ターン由来・リクエスト引数由来のどちらでも
    // 'prompt_suggestion' に固定され、その他の項目と親のタスクルーティングは引き継ぐ。
    // 元のオブジェクト（スナップショットや business）は変更しない。
    it.each([
      ['agent', 'turn'],
      ['code_review', 'turn'],
      ['agent', 'request'],
      ['code_review', 'request'],
    ])(
      'uses fixed fork suggestion business type with %s from %s',
      async (type, source) => {
        const s = setupFork();
        const business = {
          version: '1',
          product: 'app',
          id: 'parent-business',
          type,
          model_key: 'parent-model',
        };
        const turn = s.snapshot.completedTurn!;
        turn.taskRouting = {
          taskId: 'parent-route',
          policyTaskId: 'parent-policy',
        };
        if (source === 'turn') turn.businessInfo = business;
        const snapshot = structuredClone(s.snapshot);

        const result = await service.tryGenerate({
          ...s.request,
          businessInfo: business,
        });

        expect(result?.suggestion).toBe('run the tests');
        expect(inference).toHaveBeenCalledOnce();
        expect(inference.mock.calls[0][0]).toMatchObject({
          qoder: {
            business: {
              ...business,
              type: 'prompt_suggestion',
              sub_task: 'prompt_suggestion',
            },
            taskRouting: turn.taskRouting,
          },
        });
        expect(s.snapshot).toEqual(snapshot);
        expect(business.type).toBe(type);
        expect(business).not.toHaveProperty('sub_task');
      },
    );

    // 【補足】fork 予測の中心となる検証:
    // 1. 同じリクエストの同時呼び出し・再呼び出しは同じ結果オブジェクトを共有し、推論は 1 回だけ。
    // 2. 新しいスナップショット（同じターンの差し替えチェックポイント）では結果が無効になり null。
    // 3. リクエストは親と完全に同じ接頭辞（システムプロンプト → 親の会話 → 最後に予測指示の user メッセージ）
    //    と同じツール定義を持ち、toolChoice: 'none'、出力上限 256 になっている。
    // 4. 識別情報は親セッション・再開元セッションを引き継ぎつつ、requestSetId は新規発行。
    // 5. 親のスナップショットは変更されない。
    it('reuses the exact prefix through the prediction fork, shares one candidate, and leaves the parent untouched', async () => {
      const s = setupFork();
      const parent = structuredClone(s.snapshot);
      const [first, duplicate] = await Promise.all([
        service.tryGenerate(s.request),
        service.tryGenerate(s.request),
      ]);
      expect(first?.suggestion).toBe('run the tests');
      expect(duplicate).toBe(first);
      expect(await service.tryGenerate(s.request)).toBe(first);
      s.currentSnapshot.mockReturnValue({ ...s.snapshot });
      expect(
        await service.tryGenerate({ ...s.request, forkSource: s.capture() }),
      ).toBeNull();
      expect(inference).toHaveBeenCalledOnce();
      expect(s.cron).not.toHaveBeenCalled();
      expect(s.snapshot).toEqual(parent);
      const req = inference.mock.calls[0][0];
      expect(PREDICTION_FORK_REQUEST in req).toBe(true);
      expect(req).toMatchObject({
        prompt: { tools: parent.toolSchemas, toolChoice: 'none' },
        qoder: {
          identity: {
            sessionId: s.request.sessionId,
            sourceSessionId: 'resumed-from',
            requestSetId: expect.not.stringMatching(/^source-request-set$/),
            requestId: expect.any(String),
          },
          business: { id: 'parent-business', sub_task: 'prompt_suggestion' },
          taskRouting: undefined,
          customContext: { host: 'sdk' },
        },
        resolution: {
          model: baseSelection.model,
          config: { context: { maxOutputTokens: 256 } },
        },
      });
      expect(req.prompt.messages[0].role).toBe('system');
      expect(JSON.stringify(req.prompt.messages[0])).toContain(
        'exact parent system prompt',
      );
      expect(req.prompt.messages.slice(1, -1)).toEqual(
        parent.forkContextMessages,
      );
      expect(req.prompt.messages.at(-1)).toMatchObject({
        role: 'user',
        content: expect.stringContaining(
          'Predict the single message this user is most likely to type next',
        ),
      });
    });

    // 【補足】同じ fork 応答（疑問文）でも、shared ルールでは受け入れ、legacy ルールでは除外されることを確認する。
    // legacy ルールは疑問文を提案として認めないため。
    it.each(['shared', 'legacy'] as const)(
      'filters the same fork response using %s rules',
      async (mode) => {
        const { request } = setupFork(mode);
        const question = 'Which regression test covers the adapter?';
        generateContent.mockResolvedValueOnce(question);
        const result = await service.tryGenerate(request);
        expect(result?.suggestion).toBe(
          mode === 'shared' ? question : undefined,
        );
        expect(inference).toHaveBeenCalledOnce();
        expect(PREDICTION_FORK_REQUEST in inference.mock.calls[0][0]).toBe(
          true,
        );
      },
    );

    // 【補足】legacy モードではホスト（呼び出し側）が渡した独自プロンプト（systemPromptOverride）を
    // 予測指示として末尾に使い、出力上限は 64。その後 shared に切り替えると、同じターンの結果は
    // 再配信されず（キャッシュ済みの結果も方針が変わったため使わず）null になる。
    it('uses the legacy host prompt on fork and does not redeliver it after switching to shared rules', async () => {
      const s = setupFork('legacy');
      const request = {
        ...s.request,
        systemPromptOverride: 'Legacy host rules',
      };
      expect((await service.tryGenerate(request))?.suggestion).toBe(
        'run the tests',
      );
      const req = inference.mock.calls[0][0];
      expect(PREDICTION_FORK_REQUEST in req).toBe(true);
      expect(req.prompt.messages.at(-1)).toMatchObject({
        role: 'user',
        content: 'Legacy host rules',
      });
      expect(req.resolution.config.context?.maxOutputTokens).toBe(64);
      updateGate({ enabled: true, mode: 'shared', forkEnabled: true });
      expect(await service.tryGenerate(request)).toBeNull();
      expect(inference).toHaveBeenCalledOnce();
    });

    // 【補足】使えない結果（各種終了理由、通信エラー、NO_SUGGESTION、複数行）は破棄し、
    // その「空の結果」も共有・キャッシュされるので、2 回目の呼び出しでも再推論しないこと。
    // 同じターンで何度も有料リクエストを送らないため。
    it.each([
      'max_tokens',
      'refusal',
      'tool_use',
      'mixed_text_and_tool',
      'transport_error',
      'NO_SUGGESTION',
      'multiple_lines',
    ])(
      'discards %s and shares the empty result without a second inference',
      async (kind) => {
        const s = setupFork();
        inference.mockImplementationOnce(async () => {
          if (kind === 'transport_error') throw new Error('stream failed');
          const result = response(
            kind === 'NO_SUGGESTION'
              ? kind
              : kind === 'multiple_lines'
                ? 'first candidate\nsecond candidate'
                : 'run the tests',
          );
          const message = await result.completed;
          const final: ModelMessage = {
            ...message,
            stopReason:
              kind === 'refusal' || kind === 'max_tokens' || kind === 'tool_use'
                ? kind
                : ('end_turn' as const),
            blocks:
              kind === 'mixed_text_and_tool'
                ? [
                    ...message.blocks,
                    {
                      type: 'tool_use' as const,
                      name: 'Edit',
                      id: 'tool',
                      input: {},
                    },
                  ]
                : message.blocks,
          };
          return { ...result, completed: Promise.resolve<ModelMessage>(final) };
        });
        expect(await service.tryGenerate(s.request)).toBeNull();
        expect(await service.tryGenerate(s.request)).toBeNull();
        expect(inference).toHaveBeenCalledOnce();
        expect(s.cron).not.toHaveBeenCalled();
      },
    );

    // 【補足】fork 予測を行わない条件:
    // - forkSource（スナップショット）が無い。
    // - promptId や sessionId がスナップショットと一致しない（別ターン・別セッション）。
    // - スナップショットに完了ターン情報が無い（capture 自体が undefined）。
    // - ツール結果が欠けた不完全な会話履歴（tool_calls に対応する tool メッセージが無い）。
    it('skips missing or mismatched checkpoints and incomplete tool history', async () => {
      const s = setupFork();
      expect(
        await service.tryGenerate({ ...s.request, forkSource: undefined }),
      ).toBeNull();
      expect(select).not.toHaveBeenCalled();
      expect(inference).not.toHaveBeenCalled();
      expect(
        await service.tryGenerate({ ...s.request, promptId: 'another-prompt' }),
      ).toBeNull();
      expect(
        await service.tryGenerate({
          ...s.request,
          sessionId: 'another-session',
        }),
      ).toBeNull();
      s.currentSnapshot.mockReturnValue({
        ...s.snapshot,
        completedTurn: undefined,
      });
      expect(s.capture()).toBeUndefined();
      s.currentSnapshot.mockReturnValue({
        ...s.snapshot,
        forkContextMessages: s.snapshot.forkContextMessages.filter(
          (message) => message.role !== 'tool',
        ),
      });
      expect(
        await service.tryGenerate({ ...s.request, forkSource: s.capture() }),
      ).toBeNull();
      expect(inference).not.toHaveBeenCalled();
    });

    // 【補足】バックグラウンドの更新でライブのスナップショットが消えても（生成前・モデル選択中・推論中のどの時点でも）、
    // 取得済み（captured）の接頭辞を使って予測を完了できることを確認する。
    it.each(['before_generation', 'during_selection', 'during_inference'])(
      'uses the captured prefix when background refresh clears the live snapshot %s',
      async (stage) => {
        const s = setupFork();
        const candidate =
          '按这个方案实现吧，把名称放在起点选择面板顶部，保留现有目录布局，留空自动生成，重名追加数字后缀。';
        const clearSnapshot = () => s.currentSnapshot.mockReturnValue(null);
        if (stage === 'before_generation') clearSnapshot();
        if (stage === 'during_selection') {
          const selectModel = select.getMockImplementation()!;
          select.mockImplementationOnce(async (input) => {
            clearSnapshot();
            return selectModel(input);
          });
        }
        inference.mockImplementationOnce(async () => {
          if (stage === 'during_inference') clearSnapshot();
          return response(candidate);
        });

        expect((await service.tryGenerate(s.request))?.suggestion).toBe(
          candidate,
        );
        expect(s.currentSnapshot()).toBeNull();
        expect(inference).toHaveBeenCalledOnce();
        const request = inference.mock.calls[0][0];
        expect(request.prompt.messages[0]).toMatchObject({
          role: 'system',
          content: s.snapshot.systemPrompt,
        });
        expect(request.prompt.messages.slice(1, -1)).toEqual(
          s.snapshot.forkContextMessages,
        );
        expect(request.prompt.tools).toEqual(s.snapshot.toolSchemas);
      },
    );

    // 【補足】予測リクエストのクレジット（課金）は、結果が NO_SUGGESTION で除外されても親セッションに 1 回だけ計上される。
    // 同時呼び出しや再呼び出しでも二重計上しない。
    it('attributes provider credits to the parent session exactly once, even for a filtered result', async () => {
      const s = setupFork();
      try {
        clearSessionCredits(s.request.sessionId);
        inference.mockImplementationOnce(async (request) => {
          const { qoder } = request as ModelStreamRequest & {
            qoder: { identity: { requestId: string; sessionId: string } };
          };
          recordCompletedRequest({
            ...qoder.identity,
            model: request.resolution.model.key,
            usage: { credits: 1.25, billable: true },
          });
          return response('NO_SUGGESTION', {
            inputTokens: 24,
            outputTokens: 3,
            cacheReadInputTokens: 16,
            cacheCreationInputTokens: 4,
          });
        });
        const pending = service.tryGenerate(s.request);
        const duplicate = service.tryGenerate(s.request);
        expect(await Promise.all([pending, duplicate])).toEqual([null, null]);
        expect(await service.tryGenerate(s.request)).toBeNull();
        expect(
          getSessionCreditsSnapshot(s.request.sessionId).totalCredits,
        ).toBe(1.25);
        expect(inference).toHaveBeenCalledOnce();
      } finally {
        clearSessionCredits(s.request.sessionId);
      }
    });

    // 【補足】失敗・キャンセルした予測試行も同時呼び出しの間で共有され、その後の呼び出しでも再試行しない。
    it.each(['failed', 'cancelled'] as const)(
      'shares one %s prediction attempt between concurrent callers',
      async (status) => {
        const s = setupFork();
        const controller = new AbortController();
        inference.mockImplementationOnce(async () => {
          if (status === 'cancelled') controller.abort();
          throw new Error('Transport interrupted');
        });
        const request = { ...s.request, signal: controller.signal };
        expect(
          await Promise.all([
            service.tryGenerate(request),
            service.tryGenerate(request),
          ]),
        ).toEqual([null, null]);
        // A caller can stop waiting before the shared attempt finishes its cleanup.
        // 呼び出し側は、共有中の試行が後片付けを終える前に待つのをやめることがある。
        await vi.waitFor(() => expect(inference).toHaveBeenCalledOnce());
        expect(await service.tryGenerate(s.request)).toBeNull();
        expect(inference).toHaveBeenCalledOnce();
      },
    );

    // 【補足】推論中に機能ゲートで fork が無効化（ロールバック）されたら、実行中の予測を中断して null を返す。
    // その後再び有効にしても、同じターンについては空の結果がキャッシュされていて再推論しない。
    it('cancels an active fork on rollout rollback and caches the empty result', async () => {
      const s = setupFork();
      let ready!: () => void;
      const started = new Promise<void>((resolve) => {
        ready = resolve;
      });
      inference.mockImplementationOnce(async (request) => {
        ready();
        const result = response('run the tests');
        return {
          ...result,
          completed: new Promise<ModelMessage>((_resolve, reject) => {
            request.control!.signal!.addEventListener(
              'abort',
              () => reject(new Error('cancelled')),
              { once: true },
            );
          }),
        };
      });
      const pending = service.tryGenerate(s.request);
      await started;
      updateGate({ enabled: true, mode: 'shared' });
      expect(await pending).toBeNull();
      expect(inference.mock.calls[0][0].control?.signal?.aborted).toBe(true);
      updateGate({ enabled: true, mode: 'shared', forkEnabled: true });
      expect(await service.tryGenerate(s.request)).toBeNull();
      expect(inference).toHaveBeenCalledOnce();
    });

    // 【補足】共有中の予測から 2 人目の呼び出し側だけが中断して抜けても、1 人目は結果を受け取り続けられる
    // （1 人の中断で共有リクエスト全体を止めない）。
    it('lets a second consumer leave while the first continues receiving the shared result', async () => {
      const s = setupFork();
      let finish!: (text: string) => void;
      generateContent.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      );
      const first = service.tryGenerate(s.request);
      const controller = new AbortController();
      const second = service.tryGenerate({
        ...s.request,
        signal: controller.signal,
      });
      controller.abort();
      expect(await second).toBeNull();
      await vi.waitFor(() => expect(generateContent).toHaveBeenCalledOnce());
      finish('run the tests');
      expect((await first)?.suggestion).toBe('run the tests');
      expect(inference).toHaveBeenCalledOnce();
    });

    // 【補足】モデルポリシーが別モデルを要求した場合（親と同じモデルを使えない）や、
    // 親のコンテキスト長（260 トークン）に収まらない場合は、推論前に予測をあきらめる。
    it('honors model policy and skips over-budget prompts before inference', async () => {
      const s = setupFork();
      const policyService = new PromptSuggestionService(config, async () => ({
        model: 'different',
      }));
      expect(await policyService.tryGenerate(s.request)).toBeNull();
      expect(select).not.toHaveBeenCalled();
      const other = setupFork();
      other.snapshot.modelResolution = {
        ...baseSelection,
        config: { context: { contextWindow: 260 } },
      };
      expect(await service.tryGenerate(other.request)).toBeNull();
      expect(inference).not.toHaveBeenCalled();
    });
  });

  // 【補足】ここからは通常方式（fork なし）のテスト。
  // 会話から作ったテキスト（'User: ...' / 'Assistant: ...' 形式、system-reminder は除去）を
  // 1 つの user メッセージとして送り、lite モデル・推論なし・出力上限 64・temperature 0.3・
  // タスク agent_summary・業務種別 prompt_suggestion・中断シグナル付きでリクエストすることを確認する。
  it('uses a small utility request for prompt suggestions', async () => {
    const suggestion = await service.tryGenerate({
      messages: [
        userMessage('u1', 'fix the bug and run tests'),
        assistantMessage('a1', 'I fixed the bug.'),
        userMessage(
          'u2',
          'please continue\n\n<system-reminder>internal hint</system-reminder>',
        ),
        assistantMessage('a2', 'The next obvious step is running tests.'),
      ],
      sessionId: 'session-1',
      promptId: 'prompt-1',
    });

    expect(suggestion).toMatchObject({
      type: 'prompt_suggestion',
      suggestion: 'run the tests',
      session_id: 'session-1',
    });

    expect(generateContent).toHaveBeenCalledTimes(1);
    expect(generateContent).toHaveBeenCalledWith(
      expect.objectContaining({
        resolution: {
          model: expect.objectContaining({ key: 'lite' }),
          config: {
            reasoning: { effort: 'none' },
            context: { contextWindow: 200_000, maxOutputTokens: 64 },
            sampling: { temperature: 0.3 },
          },
        },
        prompt: {
          messages: [
            { role: 'system', content: expect.any(String) },
            {
              role: 'user',
              content: expect.stringContaining(
                'User: fix the bug and run tests',
              ),
            },
          ],
        },
        qoder: expect.objectContaining({
          identity: expect.objectContaining({ sessionId: 'session-1' }),
          taskRouting: expect.objectContaining({ taskId: 'agent_summary' }),
          business: expect.objectContaining({
            type: 'prompt_suggestion',
            sub_task: 'prompt_suggestion',
          }),
        }),
        control: { signal: expect.any(AbortSignal) },
      }),
    );

    const content = suggestionContext();
    expect(content).toContain('Assistant: I fixed the bug.');
    expect(content).toContain('User: please continue');
    expect(content).not.toContain('system-reminder');
    expect(content).not.toContain('internal hint');
  });

  // 【補足】テスト名の意味: 「まず用途でモデルを選び、次に select で提案用の設定を確定させてから推論を始める」。
  // select は 2 回呼ばれ、2 回目は提案用の設定（出力上限 64 等）を overrideSelection として渡す。
  // 推論はその 2 回目の結果（resolution）をそのまま使い、select より後に実行される。
  it('先按用途选模，再经 select 确定建议配置后开始推理', async () => {
    await service.tryGenerate({
      messages: [assistantMessage('a1')],
      sessionId: 'session-1',
      promptId: 'prompt-1',
    });
    expect(select).toHaveBeenCalledTimes(2);
    expect(select).toHaveBeenNthCalledWith(1, { purpose: 'suggestion' });
    expect(select).toHaveBeenNthCalledWith(2, {
      purpose: 'suggestion',
      overrideSelection: {
        model: baseSelection.model,
        config: {
          reasoning: { effort: 'none' },
          context: { contextWindow: 200_000, maxOutputTokens: 64 },
          sampling: { temperature: 0.3 },
        },
      },
    });
    expect(select.mock.invocationCallOrder[1]).toBeLessThan(
      inference.mock.invocationCallOrder[0],
    );
    expect(inference.mock.calls[0][0].resolution).toBe(
      await select.mock.results[1].value,
    );
  });

  // 【補足】SDK のポリシーが未対応のモデル（'sdk-suggestion'）を要求した場合、
  // 勝手にプラットフォームの既定モデルで代用せず、推論しない。
  it.each([{ model: 'sdk-suggestion' }])(
    'does not infer with a platform model when SDK requests an unsupported override: %j',
    async (policy) => {
      service = new PromptSuggestionService(
        config,
        vi.fn().mockResolvedValue(policy),
      );
      expect(
        await service.tryGenerate({
          messages: [assistantMessage('a1')],
          sessionId: 'session-1',
          promptId: 'prompt-1',
        }),
      ).toBeNull();
      expect(inference).not.toHaveBeenCalled();
    },
  );

  // 【補足】提案用の設定（出力上限はモデル上限 16 に合わせる等）を使うが、
  // 元の選択結果オブジェクト（baseSelection）には何も書き足さない。
  it('uses suggestion generation settings without adding fields to the selection result', async () => {
    baseSelection = {
      model: {
        ...testProviderModel('lite'),
        limits: { maxContextTokens: 200_000, maxOutputTokens: 16 },
      },
      config: { reasoning: { effort: 'none' } },
    };
    const before = structuredClone(baseSelection);
    await service.tryGenerate({
      messages: [assistantMessage('a1')],
      sessionId: 'session-1',
      promptId: 'prompt-1',
    });
    expect(inference).toHaveBeenCalledWith(
      expect.objectContaining({
        resolution: {
          model: baseSelection.model,
          config: {
            reasoning: { effort: 'none' },
            context: { contextWindow: 200_000, maxOutputTokens: 16 },
            sampling: { temperature: 0.3 },
          },
        },
      }),
    );
    expect(baseSelection).toEqual(before);
  });

  // 【補足】SDK のポリシー取得が失敗したら、モデル選択も推論もしない。
  it('skips suggestion inference when SDK policy fails', async () => {
    service = new PromptSuggestionService(
      config,
      vi.fn().mockRejectedValue(new Error('DIRECT_EXECUTION_UNSUPPORTED')),
    );

    const suggestion = await service.tryGenerate({
      messages: [
        userMessage('u1', 'fix the bug'),
        assistantMessage('a1', 'The fix is ready.'),
      ],
      sessionId: 'session-policy',
      promptId: 'prompt-policy',
    });

    expect(suggestion).toBeNull();
    expect(generateContent).not.toHaveBeenCalled();
    expect(select).not.toHaveBeenCalled();
  });

  // 【補足】外部連携（bridge）経由のユーザー入力も人間の発言として会話コンテキストに含める。
  it('keeps bridge-origin user text in the recent conversation', async () => {
    await service.tryGenerate({
      messages: [
        userMessage('u1', 'what is on my desktop?', 'bridge'),
        assistantMessage('a1', 'There is test.c on the desktop.'),
        userMessage('u2', 'open it', 'bridge'),
        assistantMessage('a2', 'It is a Hello World C program.'),
      ],
      sessionId: 'session-1',
      promptId: 'prompt-1',
    });

    const content = suggestionContext();
    expect(content).toContain('User: what is on my desktop?');
    expect(content).toContain('User: open it');
    expect(content).toContain('Assistant: It is a Hello World C program.');
  });

  // 【補足】上書き指定が無いときは旧来の GUI 用システムプロンプト（最大 3 件の提案）を使う。
  it('preserves the legacy GUI prompt when no override is provided', async () => {
    await service.tryGenerate({
      messages: [
        userMessage('u1', 'finish the feature'),
        assistantMessage('a1'),
      ],
      sessionId: 'session-1',
      promptId: 'prompt-1',
    });

    const defaultRequest = generateContent.mock.calls[0]?.[0];
    const systemPrompt = defaultRequest?.prompt.messages[0];
    expect(systemPrompt?.role).toBe('system');
    expect(systemPrompt?.content).toContain(
      "You are the suggestion engine for an AI assistant's input box",
    );
    expect(systemPrompt?.content).toContain('Output: up to 3 suggestions');
    expect(systemPrompt?.content).not.toContain('exactly one suggestion');
  });

  // 【補足】systemPromptOverride を指定すると、既定のプロンプトに追記するのではなく完全に置き換える
  // （前後の空白・改行は除去される）。
  it('fully replaces the default suggestion prompt when an override is provided', async () => {
    const override = 'CUSTOM TUI PROMPT ONLY';

    await service.tryGenerate({
      messages: [
        userMessage('u1', 'finish the feature'),
        assistantMessage('a1'),
      ],
      sessionId: 'session-1',
      promptId: 'prompt-1',
      systemPromptOverride: `\n${override}\n`,
    });

    const overrideRequest = generateContent.mock.calls[0]?.[0];
    const systemPrompt = overrideRequest?.prompt.messages[0];
    expect(systemPrompt).toEqual({ role: 'system', content: override });
    expect(systemPrompt?.content).not.toContain(
      "You are the suggestion engine for an AI assistant's input box",
    );
  });

  // 【補足】ツール呼び出しと結果を ID で対応付け、'Tool Read: {入力} -> ok' の形で、
  // 読み取り結果の内容も上限付きでコンテキストに含める。
  it('pairs tool calls and keeps a bounded successful read result', async () => {
    await service.tryGenerate({
      messages: [
        userMessage('u1', '看看这两个文件内容'),
        assistantToolUseMessage('a1', {
          id: 'toolu-read-c',
          name: 'Read',
          input: { file_path: '/tmp/test.c' },
        }),
        toolResultMessage(
          'u2',
          'toolu-read-c',
          '#include <stdio.h>\nint main() { printf("Hello"); }',
        ),
        assistantMessage('a2', 'test.c is a simple Hello World program.'),
      ],
      sessionId: 'session-1',
      promptId: 'prompt-1',
    });

    const content = suggestionContext();
    expect(content).toContain('Tool Read: {"file_path":"/tmp/test.c"} -> ok');
    expect(content).toContain('#include <stdio.h>');
  });

  // 【補足】長い会話でもコンテキストは 4,000 文字以内に収める。そのとき
  // 最新のユーザー依頼と、最後のアシスタント応答の先頭・末尾（選択肢や「番号で答えて」などの結び）を残し、
  // 中間を '[...middle truncated...]' で省略する。次の入力の予測には応答の結びが特に重要なため。
  it('keeps the latest user request and both ends of the final assistant reply', async () => {
    const messages: Message[] = [
      userMessage('u-current', '迁移这个项目，但先让我选择执行方式'),
    ];
    for (let index = 0; index < 6; index++) {
      const toolUseId = `toolu-read-${index}`;
      messages.push(
        assistantToolUseMessage(`a-tool-${index}`, {
          id: toolUseId,
          name: 'Read',
          input: { file_path: `/tmp/file-${index}.md` },
        }),
        toolResultMessage(
          `u-tool-${index}`,
          toolUseId,
          `raw file ${index} ${'content '.repeat(200)}`,
        ),
      );
    }
    messages.push(
      assistantMessage(
        'a-final',
        `已了解当前项目部署形态。${'中间部署分析。'.repeat(
          300,
        )}下一步选项：1. 直接迁移 2. 先写 Runbook 3. 继续讨论。请回复编号（1-3）。`,
      ),
    );

    await service.tryGenerate({
      messages,
      sessionId: 'session-1',
      promptId: 'prompt-1',
    });

    const content = suggestionContext();
    expect(content.length).toBeLessThanOrEqual(4_000);
    expect(content).toContain('User: 迁移这个项目，但先让我选择执行方式');
    expect(content).toContain('Assistant: 已了解当前项目部署形态。');
    expect(content).toContain('[...middle truncated...]');
    expect(content).toContain('请回复编号（1-3）。');
    expect(content).not.toMatch(/^\[truncated\]/);
  });

  // 【補足】同じ応答 ID を持つ分割メッセージは 1 つの「Assistant:」応答としてまとめる。
  it('treats split text blocks with the same response id as one assistant reply', async () => {
    await service.tryGenerate({
      messages: [
        userMessage('u1', '给我迁移选项'),
        splitAssistantTextMessage(
          'a1',
          'response-final',
          `FINAL_RESPONSE_HEAD ${'first block '.repeat(120)}`,
          false,
        ),
        splitAssistantTextMessage(
          'a2',
          'response-final',
          `${'second block '.repeat(120)}请回复编号（1-3）。`,
          true,
        ),
      ],
      sessionId: 'session-1',
      promptId: 'prompt-1',
    });

    const content = suggestionContext();
    expect(content.match(/Assistant: /g)).toHaveLength(1);
    expect(content).toContain('FINAL_RESPONSE_HEAD');
    expect(content).toContain('请回复编号（1-3）。');
  });

  // 【補足】応答 ID が無いメッセージ同士はまとめず、別々の応答として扱う。
  it('keeps assistant messages without response ids separate', async () => {
    const firstAssistant = assistantMessage('a1', '第一条独立响应');
    const secondAssistant = assistantMessage('a2', '第二条独立响应');
    if (firstAssistant.type === 'assistant') {
      delete (firstAssistant.message as { id?: string }).id;
    }
    if (secondAssistant.type === 'assistant') {
      delete (secondAssistant.message as { id?: string }).id;
    }

    await service.tryGenerate({
      messages: [
        userMessage('u1', '继续处理'),
        firstAssistant,
        secondAssistant,
      ],
      sessionId: 'session-1',
      promptId: 'prompt-1',
    });

    const content = suggestionContext();
    expect(content.match(/Assistant: /g)).toHaveLength(2);
    expect(content).toContain('第一条独立响应');
    expect(content).toContain('第二条独立响应');
  });

  // 【補足】並列ツール呼び出しが別々のメッセージに分かれていても、tool_use_id で正しく結果と対応付け、
  // 各結果の先頭と末尾を残す。内部 ID（toolu-a）自体はコンテキストに出さない。
  it('pairs split parallel tool messages by tool use id', async () => {
    await service.tryGenerate({
      messages: [
        userMessage('u1', '检查三个文件'),
        assistantToolUseMessage('a1', {
          id: 'toolu-a',
          name: 'Read',
          input: { file_path: '/tmp/a.md' },
        }),
        assistantToolUseMessage('a2', {
          id: 'toolu-b',
          name: 'Read',
          input: { file_path: '/tmp/b.md' },
        }),
        assistantToolUseMessage('a3', {
          id: 'toolu-c',
          name: 'Read',
          input: { file_path: '/tmp/c.md' },
        }),
        toolResultMessage(
          'r1',
          'toolu-a',
          `RESULT_A_HEAD ${'content-a '.repeat(100)} RESULT_A_TAIL`,
        ),
        toolResultMessage(
          'r2',
          'toolu-b',
          `RESULT_B_HEAD ${'content-b '.repeat(100)} RESULT_B_TAIL`,
        ),
        toolResultMessage(
          'r3',
          'toolu-c',
          `RESULT_C_HEAD ${'content-c '.repeat(100)} RESULT_C_TAIL`,
        ),
        assistantMessage('a4', '三个文件都已检查。'),
      ],
      sessionId: 'session-1',
      promptId: 'prompt-1',
    });

    const content = suggestionContext();
    expect(content).toContain('Tool Read: {"file_path":"/tmp/a.md"} -> ok');
    expect(content).toContain('Tool Read: {"file_path":"/tmp/b.md"} -> ok');
    expect(content).toContain('Tool Read: {"file_path":"/tmp/c.md"} -> ok');
    expect(content).toContain('RESULT_A_HEAD');
    expect(content).toContain('RESULT_A_TAIL');
    expect(content).toContain('RESULT_B_HEAD');
    expect(content).toContain('RESULT_B_TAIL');
    expect(content).toContain('RESULT_C_HEAD');
    expect(content).toContain('RESULT_C_TAIL');
    expect(content).not.toContain('toolu-a');
  });

  // 【補足】1 メッセージにまとめられ、順序も入れ替わったツール結果でも ID で対応付け、
  // エラー（is_error）は '-> error' と表示する。
  it('pairs grouped and reordered tool result blocks by id', async () => {
    await service.tryGenerate({
      messages: [
        userMessage('u1', '检查并更新配置'),
        assistantToolUseBatchMessage('a1', [
          {
            id: 'toolu-read',
            name: 'Read',
            input: { file_path: '/tmp/config.ts' },
          },
          {
            id: 'toolu-edit',
            name: 'Edit',
            input: { file_path: '/tmp/config.ts' },
          },
        ]),
        toolResultBatchMessage('r1', [
          {
            toolUseId: 'toolu-edit',
            content: 'old_string was not found',
            isError: true,
          },
          { toolUseId: 'toolu-read', content: 'raw config content' },
        ]),
        assistantMessage('a2', '读取成功，但编辑失败了。'),
      ],
      sessionId: 'session-1',
      promptId: 'prompt-1',
    });

    const content = suggestionContext();
    expect(content).toContain(
      'Tool Read: {"file_path":"/tmp/config.ts"} -> ok',
    );
    expect(content).toContain(
      'Tool Edit: {"file_path":"/tmp/config.ts"} -> error',
    );
    expect(content).toContain('old_string was not found');
    expect(content).toContain('raw config content');
  });

  // 【補足】Bash のツール結果はプロトコル上は正常終了でも、コマンド自体が失敗している可能性があるので
  // 'ok' ではなく 'completed' と表示し、終了コードなど末尾の詳細を残す。
  it('keeps shell exit details without treating protocol completion as success', async () => {
    await service.tryGenerate({
      messages: [
        userMessage('u1', '运行测试并检查配置'),
        assistantToolUseMessage('a1', {
          id: 'toolu-bash',
          name: 'Bash',
          input: { command: 'npm test' },
        }),
        toolResultMessage(
          'r1',
          'toolu-bash',
          `Output: ${'old output '.repeat(100)}2 tests failed\nExit Code: 1`,
        ),
        assistantToolUseMessage('a2', {
          id: 'toolu-edit',
          name: 'Edit',
          input: { file_path: '/tmp/config.ts' },
        }),
        toolResultMessage(
          'r2',
          'toolu-edit',
          `${'old error '.repeat(100)}old_string was not found`,
          true,
        ),
        assistantMessage('a3', '测试和编辑都失败了。'),
      ],
      sessionId: 'session-1',
      promptId: 'prompt-1',
    });

    const content = suggestionContext();
    expect(content).toContain('Tool Bash: {"command":"npm test"} -> completed');
    expect(content).toContain('2 tests failed Exit Code: 1');
    expect(content).toContain(
      'Tool Edit: {"file_path":"/tmp/config.ts"} -> error',
    );
    expect(content).toContain('old_string was not found');
  });

  // 【補足】Read 以外のツール（AskUserQuestion 等）は '-> ok; result:' の後に短い結果を付ける。
  it('keeps a compact successful result for non-Read tools', async () => {
    await service.tryGenerate({
      messages: [
        userMessage('u1', '帮我选择部署区域'),
        assistantToolUseMessage('a1', {
          id: 'toolu-ask',
          name: 'AskUserQuestion',
          input: { questions: [{ question: '部署到哪里？' }] },
        }),
        toolResultMessage(
          'r1',
          'toolu-ask',
          'Your questions have been answered: "部署到哪里？"="新加坡".',
        ),
        assistantMessage('a2', '我会按你的选择继续。'),
      ],
      sessionId: 'session-1',
      promptId: 'prompt-1',
    });

    const content = suggestionContext();
    expect(content).toContain('Tool AskUserQuestion:');
    expect(content).toContain('-> ok; result:');
    expect(content).toContain('部署到哪里？"="新加坡');
  });

  // 【補足】読み取り結果がツール用の文字数予算を超えたら、先頭と末尾を残して中間を省略する。
  it('keeps both ends when a read result exceeds its tool budget', async () => {
    await service.tryGenerate({
      messages: [
        userMessage('u1', '看看配置文件'),
        assistantToolUseMessage('a1', {
          id: 'toolu-read',
          name: 'Read',
          input: { file_path: '/tmp/config.ts' },
        }),
        toolResultMessage(
          'r1',
          'toolu-read',
          `READ_RESULT_HEAD ${'middle content '.repeat(100)} READ_RESULT_TAIL`,
        ),
        assistantMessage('a2', '配置文件已经读取。'),
      ],
      sessionId: 'session-1',
      promptId: 'prompt-1',
    });

    const content = suggestionContext();
    expect(content).toContain('READ_RESULT_HEAD');
    expect(content).toContain('[...middle truncated...]');
    expect(content).toContain('READ_RESULT_TAIL');
  });

  // 【補足】対応するツール呼び出しが見つからない結果（例: 再開で前半が欠けた履歴）も捨てずに
  // 'Tool result <ID> -> ok' として残す。
  it('keeps an unmatched tool result as a graceful fallback', async () => {
    await service.tryGenerate({
      messages: [
        userMessage('u1', '继续处理刚才恢复的任务'),
        toolResultMessage(
          'r1',
          'toolu-missing-call',
          'restored tool output tail',
        ),
        assistantMessage('a1', '任务状态已经恢复。'),
      ],
      sessionId: 'session-1',
      promptId: 'prompt-1',
    });

    const content = suggestionContext();
    expect(content).toContain('Tool result toolu-missing-call -> ok');
    expect(content).toContain('restored tool output tail');
  });

  // 【補足】最初のアシスタント応答の直後から提案を生成できる。
  it('generates after the first assistant turn', async () => {
    const suggestion = await service.tryGenerate({
      messages: [
        userMessage('u1', '看看这两个文件内容'),
        assistantMessage('a1', 'test.c and test.py are both simple examples.'),
      ],
      sessionId: 'session-1',
      promptId: 'prompt-1',
    });

    expect(suggestion).toMatchObject({
      type: 'prompt_suggestion',
      suggestion: 'run the tests',
      session_id: 'session-1',
    });
    expect(generateContent).toHaveBeenCalledTimes(1);
  });

  // 【補足】会話が空なら推論しない。
  it('does not generate without recent conversation content', async () => {
    const suggestion = await service.tryGenerate({
      messages: [],
      sessionId: 'session-1',
      promptId: 'prompt-1',
    });

    expect(suggestion).toBeNull();
    expect(generateContent).not.toHaveBeenCalled();
  });

  // 【補足】モデル出力が除外対象（'looks good' のような感想）なら null。
  it('returns null when the utility response is filtered', async () => {
    generateContent.mockResolvedValueOnce('looks good');

    const suggestion = await service.tryGenerate({
      messages: [assistantMessage('a1'), assistantMessage('a2')],
      sessionId: 'session-1',
      promptId: 'prompt-1',
    });

    expect(suggestion).toBeNull();
  });

  // 【補足】公開関数 tryGeneratePromptSuggestion() は config から ModelProviderManager を取得して使う。
  it('uses the model provider from config in the public wrapper', async () => {
    const getModelProviderManager = vi.fn(config.getModelProviderManager);

    await tryGeneratePromptSuggestion({
      config: { ...config, getModelProviderManager },
      messages: [assistantMessage('a1'), assistantMessage('a2')],
      sessionId: 'session-1',
      promptId: 'prompt-1',
    });

    expect(getModelProviderManager).toHaveBeenCalledTimes(1);
    expect(generateContent).toHaveBeenCalledTimes(1);
  });

  // 【補足】推論は AsyncLocalStorage のセッション ID 文脈を提案対象のセッション ID にして実行される
  // （ログや課金の帰属を正しくするため）。
  it('runs provider inference with the prompt suggestion session id', async () => {
    let requestSessionId: string | undefined;
    generateContent.mockImplementationOnce(async () => {
      requestSessionId = getSessionIdFromContext();
      return 'run the tests';
    });

    await service.tryGenerate({
      messages: [assistantMessage('a1'), assistantMessage('a2')],
      sessionId: 'session-1',
      promptId: 'prompt-1',
    });

    expect(requestSessionId).toBe('session-1');
  });

  // 【補足】プロバイダーが未準備で例外を投げても、提案はおまけ機能なので例外を伝播させず null を返す（fail open）。
  it('fails open when the model provider is unavailable', async () => {
    const suggestion = await tryGeneratePromptSuggestion({
      config: {
        ...config,
        getModelProviderManager: vi.fn(() => {
          throw new Error('not ready');
        }),
      },
      messages: [assistantMessage('a1'), assistantMessage('a2')],
      sessionId: 'session-1',
      promptId: 'prompt-1',
    });

    expect(suggestion).toBeNull();
    expect(generateContent).not.toHaveBeenCalled();
  });

  // 【補足】通常方式でも業務種別は 'prompt_suggestion' に固定し、requestSetId は親（周囲の文脈）のものを使う。
  // 業務情報は周囲の文脈（ambient）由来・引数（explicit）由来のどちらでも同じ扱いで、元オブジェクトは変更しない。
  it.each([
    ['agent', 'ambient'],
    ['code_review', 'ambient'],
    ['agent', 'explicit'],
    ['code_review', 'explicit'],
  ])(
    'uses fixed suggestion business type with %s from %s',
    async (type, source) => {
      const business = {
        version: '1',
        id: 'parent-turn',
        product: 'app',
        type,
        model_key: 'auto',
      };
      await requestSetIdContext.run('parent-set', () =>
        businessInfoContext.run(business, () =>
          service.tryGenerate({
            messages: [assistantMessage('a1')],
            sessionId: 'session-1',
            promptId: 'prompt-1',
            ...(source === 'explicit' ? { businessInfo: business } : {}),
          }),
        ),
      );
      expect(generateContent).toHaveBeenCalledWith(
        expect.objectContaining({
          qoder: expect.objectContaining({
            identity: { sessionId: 'session-1', requestSetId: 'parent-set' },
            taskRouting: expect.objectContaining({ taskId: 'agent_summary' }),
            business: {
              ...business,
              type: 'prompt_suggestion',
              sub_task: 'prompt_suggestion',
            },
          }),
        }),
      );
      expect(business).not.toHaveProperty('sub_task');
      expect(business.type).toBe(type);
    },
  );

  // 【補足】呼び出し側が中断したら、推論リクエストの中断シグナルも発火し、理由（reason）も同じものが伝わる。
  // throw の中国語メッセージは「標準リクエストでキャンセルシグナルを渡すべき」という意味。
  it('cancels a pending provider response when the caller aborts', async () => {
    const controller = new AbortController();
    let requestSignal: AbortSignal | undefined;
    inference.mockImplementationOnce(async (request) => {
      const signal = request.control?.signal;
      requestSignal = signal;
      if (!signal) {
        throw new Error('应通过标准请求传递取消信号');
      }
      const completed = new Promise<ModelMessage>((_, reject) =>
        signal.addEventListener('abort', () => reject(signal.reason), {
          once: true,
        }),
      );
      controller.abort();
      return { ...response(''), completed };
    });
    expect(
      await service.tryGenerate({
        messages: [assistantMessage('a1')],
        sessionId: 'session-1',
        promptId: 'prompt-1',
        signal: controller.signal,
      }),
    ).toBeNull();
    expect(inference).toHaveBeenCalledTimes(1);
    expect(requestSignal?.aborted).toBe(true);
    expect(requestSignal?.reason).toBe(controller.signal.reason);
  });

  // 【補足】機能ゲートで無効化されていれば、ポリシー取得・モデル選択・推論のいずれも行わない。
  it('skips policy lookup and inference when QCS disables suggestions', async () => {
    updateGate({ enabled: false });
    const getModelPolicy = vi.fn();
    service = new PromptSuggestionService(config, getModelPolicy);

    expect(
      await service.tryGenerate({
        messages: [assistantMessage('a1')],
        sessionId: 'session-1',
        promptId: 'prompt-1',
      }),
    ).toBeNull();
    expect(getModelPolicy).not.toHaveBeenCalled();
    expect(select).not.toHaveBeenCalled();
    expect(inference).not.toHaveBeenCalled();
    expect(gateListeners.size).toBe(0);
  });

  // 【補足】無効時のリクエストは null のまま、有効化した後の新しいリクエストからだけ提案が生成される。
  it('enables only subsequent requests after a rollout change', async () => {
    updateGate(false);
    const params = {
      messages: [assistantMessage('a1')],
      sessionId: 'session-1',
      promptId: 'prompt-1',
    };
    expect(await service.tryGenerate(params)).toBeNull();
    updateGate({ enabled: true });
    expect(await service.tryGenerate(params)).toMatchObject({
      type: 'prompt_suggestion',
      suggestion: 'run the tests',
    });
    expect(inference).toHaveBeenCalledOnce();
    expect(gateListeners.size).toBe(0);
  });

  // 【補足】ポリシー取得中（ホスト側が応答しない）に機能が無効化されたら、待たずに中断して null を返す。
  // getModelPolicy の 5 番目の引数が中断シグナル。
  it('cancels a pending policy lookup on hot disable without waiting for the host', async () => {
    const getModelPolicy = vi.fn<GetModelPolicyCallback>(
      () => new Promise<never>(() => {}),
    );
    service = new PromptSuggestionService(config, getModelPolicy);
    const pending = service.tryGenerate({
      messages: [assistantMessage('a1')],
      sessionId: 'session-1',
      promptId: 'prompt-1',
    });
    expect(getModelPolicy).toHaveBeenCalledOnce();
    const policySignal = getModelPolicy.mock.calls[0]?.[4] as AbortSignal;
    updateGate({ enabled: false });

    expect(await pending).toBeNull();
    expect(policySignal.aborted).toBe(true);
    expect(select).not.toHaveBeenCalled();
    expect(inference).not.toHaveBeenCalled();
    expect(gateListeners.size).toBe(0);
  });

  // 【補足】モデル選択中に無効化されたら、推論を始めずに終了する。
  it('cancels pending selection on hot disable before starting inference', async () => {
    let started!: () => void;
    const selectionStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    select.mockImplementationOnce(() => {
      started();
      return new Promise<never>(() => {});
    });
    const pending = service.tryGenerate({
      messages: [assistantMessage('a1')],
      sessionId: 'session-1',
      promptId: 'prompt-1',
    });
    await selectionStarted;
    updateGate({ enabled: false });

    expect(await pending).toBeNull();
    expect(select).toHaveBeenCalledOnce();
    expect(inference).not.toHaveBeenCalled();
    expect(gateListeners.size).toBe(0);
  });

  // 【補足】推論中に無効化→再有効化しても、中断した予測は復活しない。後から応答が届いても使われない。
  it('cancels a pending completion and never revives it after re-enabling', async () => {
    let finish!: (message: ModelMessage) => void;
    let started!: () => void;
    let requestSignal: AbortSignal | undefined;
    const inferenceStarted = new Promise<void>((resolve) => {
      started = resolve;
    });
    inference.mockImplementationOnce(async (request) => {
      requestSignal = request.control?.signal;
      const completed = new Promise<ModelMessage>((resolve) => {
        finish = resolve;
      });
      started();
      return { ...response(''), completed };
    });
    const pending = service.tryGenerate({
      messages: [assistantMessage('a1')],
      sessionId: 'session-1',
      promptId: 'prompt-1',
    });
    await inferenceStarted;
    updateGate({ enabled: false });
    updateGate({ enabled: true });

    expect(await pending).toBeNull();
    expect(requestSignal?.aborted).toBe(true);
    expect(gateListeners.size).toBe(0);
    finish({
      messageId: 'late-suggestion',
      model: 'lite',
      stopReason: 'end_turn',
      blocks: [{ type: 'text', text: 'run the tests' }],
    });
    expect(inference).toHaveBeenCalledOnce();
  });

  // 【補足】変更通知が届かないまま設定値が変わっていた場合でも、完了時に設定を再確認して結果を破棄する。
  it('discards completed output when the source changes without a notification', async () => {
    generateContent.mockImplementationOnce(async () => {
      gateValue = { enabled: false };
      return 'run the tests';
    });
    expect(
      await service.tryGenerate({
        messages: [assistantMessage('a1')],
        sessionId: 'session-1',
        promptId: 'prompt-1',
      }),
    ).toBeNull();
    expect(inference).toHaveBeenCalledOnce();
    expect(gateListeners.size).toBe(0);
  });

  // 【補足】成功時も失敗時も、機能ゲートの購読を必ず解除する。
  it('releases the rollout listener on success and failure', async () => {
    const params = {
      messages: [assistantMessage('a1')],
      sessionId: 'session-1',
      promptId: 'prompt-1',
    };
    expect(await service.tryGenerate(params)).not.toBeNull();
    expect(gateListeners.size).toBe(0);
    inference.mockRejectedValueOnce(new Error('provider failed'));
    expect(await service.tryGenerate(params)).toBeNull();
    expect(gateListeners.size).toBe(0);
  });

  // 【補足】統一ルール（mode: 'shared'）のテスト群。SDK でも TUI でも同じシステムプロンプトを使い、
  // 出力上限 256、1 行・最大 240 文字の提案を 1 件だけ返す。
  describe('shared recommendation rules', () => {
    const params = {
      messages: [
        userMessage('u1', '分析推荐配置的灰度方案，先不要修改代码'),
        assistantMessage('a1', '配置分析已完成，尚未比较两种灰度方案。'),
      ],
      sessionId: 'session-1',
      promptId: 'prompt-1',
    };

    beforeEach(() => updateGate({ enabled: true, mode: 'shared' }));

    // 【補足】shared モードでは systemPromptOverride を無視し、SDK と TUI で同一のプロンプトを使うこと、
    // そしてプロンプトに含まれるべき主要な規則（新しい根拠を優先、分析のみの依頼は編集しない、
    // 1 行の自然な発言を 1 つ、該当なしなら NO_SUGGESTION 等）と、legacy 由来の文言を含まないことを確認する。
    it('uses identical shared rules for SDK and TUI without accepting legacy overrides', async () => {
      await service.tryGenerate(params);
      await service.tryGenerate({
        ...params,
        systemPromptOverride: 'CUSTOM TUI PROMPT WITH SECURITY SCAN GUIDANCE',
      });
      const sdkPrompt = generateContent.mock.calls[0][0].prompt.messages[0];
      const tuiPrompt = generateContent.mock.calls[1][0].prompt.messages[0];
      expect(sdkPrompt).toEqual(tuiPrompt);
      expect(sdkPrompt.content).toContain(
        'Newer evidence overrides older plans',
      );
      expect(sdkPrompt.content).toContain(
        'specific action or question, its object',
      );
      expect(sdkPrompt.content).toContain('analysis only, no edits');
      expect(sdkPrompt.content).toContain('already completed successfully');
      expect(sdkPrompt.content).toContain(
        'only a background completion notification',
      );
      expect(sdkPrompt.content).toContain('Do not duplicate its options');
      expect(sdkPrompt.content).toContain('do not force a coding workflow');
      expect(sdkPrompt.content).toContain(
        'follow-up question is a valid next user message',
      );
      expect(sdkPrompt.content).toContain('without contextual support');
      expect(sdkPrompt.content).toContain('Predict the single message');
      expect(sdkPrompt.content).toContain('most likely to type next');
      expect(sdkPrompt.content).toContain(
        'The user did not write this request',
      );
      expect(sdkPrompt.content).toContain("user's empty message composer");
      expect(sdkPrompt.content).toContain('accept it, edit it, or ignore it');
      expect(sdkPrompt.content).toContain('will not be sent automatically');
      expect(sdkPrompt.content).toContain(
        'Use the whole available conversation',
      );
      expect(sdkPrompt.content).toContain(
        'requirements needed to retain its meaning',
      );
      expect(sdkPrompt.content).toContain('Choose the strongest grounded move');
      expect(sdkPrompt.content).toContain('Uncertainty about exact wording');
      expect(sdkPrompt.content).toContain('at most 240 Unicode characters');
      expect(sdkPrompt.content).toContain(
        'exactly one natural user message on one line',
      );
      expect(sdkPrompt.content).not.toContain('up to 3');
      expect(sdkPrompt.content).toContain('output exactly NO_SUGGESTION');
      expect(sdkPrompt.content).not.toContain('CUSTOM TUI PROMPT');
      expect(sdkPrompt.content).not.toContain(
        'pick the one this particular user',
      );
      expect(sdkPrompt.content).not.toContain('- Questions');
    });

    // 【補足】shared モードで変わるのは出力上限（256）だけで、モデル・会話要約・課金の帰属は legacy と同じ。
    it('changes only the recommendation output budget, not model, summary or attribution', async () => {
      const business = {
        version: '1',
        id: 'parent-turn',
        product: 'app',
        type: 'analysis',
        model_key: 'auto',
      };
      await requestSetIdContext.run('parent-set', () =>
        service.tryGenerate({ ...params, businessInfo: business }),
      );
      expect(select).toHaveBeenNthCalledWith(1, { purpose: 'suggestion' });
      expect(generateContent).toHaveBeenCalledWith(
        expect.objectContaining({
          resolution: {
            model: baseSelection.model,
            config: {
              reasoning: { effort: 'none' },
              context: { contextWindow: 200_000, maxOutputTokens: 256 },
              sampling: { temperature: 0.3 },
            },
          },
          qoder: expect.objectContaining({
            identity: { sessionId: 'session-1', requestSetId: 'parent-set' },
            taskRouting: expect.objectContaining({ taskId: 'agent_summary' }),
            business: {
              ...business,
              type: 'prompt_suggestion',
              sub_task: 'prompt_suggestion',
            },
          }),
        }),
      );
      expect(suggestionContext()).toContain('先不要修改代码');
      expect(suggestionContext().length).toBeLessThanOrEqual(4_000);
      expect(business).not.toHaveProperty('sub_task');
    });

    // 【補足】モデルが複数行を返しても、番号・箇条書き記号・引用符を取り除き、
    // NO_SUGGESTION 行を飛ばして、最初の有効な 1 件だけを返す。
    it('cleans candidates and returns only the first valid message', async () => {
      generateContent.mockResolvedValueOnce(
        [
          'NO_SUGGESTION',
          '1. "比较两种灰度方案的风险，但先不要修改代码"',
          '- 比较两种灰度方案的风险，但先不要修改代码',
          'NO_SUGGESTION',
          '2. 哪种方案更容易回滚？',
          '哪种方案更容易回滚？',
          '3. 列出客户端和云端各自的验证范围',
          '4. 检查现有配置解析逻辑',
        ].join('\n'),
      );
      expect(await service.tryGenerate(params)).toMatchObject({
        type: 'prompt_suggestion',
        session_id: 'session-1',
        suggestion: '比较两种灰度方案的风险，但先不要修改代码',
        uuid: expect.any(String),
      });
    });

    // 【補足】NO_SUGGESTION、空白のみ、除外対象の行しかない出力では候補なし（null）。
    it.each(['NO_SUGGESTION', '\n  \n', 'looks good\nLet me check the config'])(
      'returns no candidate for unusable output: %j',
      async (text) => {
        generateContent.mockResolvedValueOnce(text);
        expect(await service.tryGenerate(params)).toBeNull();
      },
    );

    // 【補足】長すぎて除外される行（242 文字）は切り詰めて使うのではなく捨て、次の有効な疑問文を採用する。
    it('keeps a single valid question without padding or truncating rejected lines', async () => {
      const question = '哪种方案更容易回滚？';
      generateContent.mockResolvedValueOnce(
        `${'检查'.repeat(121)}\n${question}`,
      );
      expect(await service.tryGenerate(params)).toMatchObject({
        suggestion: question,
      });
    });

    // 【補足】legacy・shared どちらのモードでも、結果は 1 件だけで改行を含まない。
    it.each(['legacy', 'shared'] as const)(
      'returns at most one cleaned suggestion in %s mode even when the model produces alternatives',
      async (mode) => {
        updateGate({ enabled: true, mode });
        generateContent.mockResolvedValueOnce(
          [
            'looks good',
            '1. "compare rollout risks without changing code"',
            '- compare rollout risks without changing code',
            '2. run the tests',
            '3. check the configuration',
          ].join('\n'),
        );
        const result = await service.tryGenerate(params);
        expect(result).toMatchObject({
          suggestion: 'compare rollout risks without changing code',
        });
        expect(result?.suggestion).not.toContain('\n');
      },
    );

    // 【補足】legacy に戻すと、旧プロンプト（Questions 節・最大 3 件）・出力上限 64・旧フィルター
    // （疑問文は除外）が復活し、systemPromptOverride も再び有効になる。ただし返すのは 1 件だけ。
    it('restores legacy prompt, budget and filters while retaining single-message output on rollback', async () => {
      updateGate({ enabled: true, mode: 'legacy' });
      generateContent.mockResolvedValueOnce(
        'what about tests?\nrun the tests\nrun the tests',
      );
      expect(await service.tryGenerate(params)).toMatchObject({
        suggestion: 'run the tests',
      });
      const request = generateContent.mock.calls[0][0];
      expect(request.resolution.config.context?.maxOutputTokens).toBe(64);
      expect(request.prompt.messages[0].content).toContain('- Questions');
      expect(request.prompt.messages[0].content).toContain(
        'Output: up to 3 suggestions',
      );
      await service.tryGenerate({
        ...params,
        systemPromptOverride: 'LEGACY TUI PROMPT',
      });
      expect(generateContent.mock.calls[1][0].prompt.messages[0].content).toBe(
        'LEGACY TUI PROMPT',
      );
    });

    // 【補足】shared でも enabled: false ならリクエストを開始しない。
    it('does not start a shared request when the feature is disabled', async () => {
      updateGate({ enabled: false, mode: 'shared' });
      expect(await service.tryGenerate(params)).toBeNull();
      expect(select).not.toHaveBeenCalled();
      expect(inference).not.toHaveBeenCalled();
    });

    // 【補足】推論中にモードを切り替えて元に戻しても、開始時と方針が変わった予測は中断され、復活しない。
    it.each(['legacy', 'shared'] as const)(
      'cancels a pending request when switching away from %s and does not revive it',
      async (mode) => {
        updateGate({ enabled: true, mode });
        let started!: () => void;
        const inferenceStarted = new Promise<void>((resolve) => {
          started = resolve;
        });
        let requestSignal: AbortSignal | undefined;
        let finish!: (message: ModelMessage) => void;
        inference.mockImplementationOnce(async (request) => {
          requestSignal = request.control?.signal;
          const completed = new Promise<ModelMessage>((resolve) => {
            finish = resolve;
          });
          started();
          return { ...response(''), completed };
        });
        const pending = service.tryGenerate(params);
        await inferenceStarted;
        updateGate({
          enabled: true,
          mode: mode === 'legacy' ? 'shared' : 'legacy',
        });
        updateGate({ enabled: true, mode });
        expect(await pending).toBeNull();
        expect(requestSignal?.aborted).toBe(true);
        expect(gateListeners.size).toBe(0);
        finish({
          messageId: 'late',
          model: 'lite',
          stopReason: 'end_turn',
          blocks: [{ type: 'text', text: 'run the tests' }],
        });
        expect(inference).toHaveBeenCalledOnce();
      },
    );

    // 【補足】通知なしにモードが変わっていた場合も完了時に検知して結果を破棄する。
    it('discards a completed result when mode changes without notification', async () => {
      generateContent.mockImplementationOnce(async () => {
        gateValue = { enabled: true, mode: 'legacy' };
        return 'run the tests';
      });
      expect(await service.tryGenerate(params)).toBeNull();
      expect(gateListeners.size).toBe(0);
    });

    // 【補足】shared ルールで「受け入れられる」例: 根拠のある長めの依頼、疑問文、単語数の多い文、
    // CJK 文字 240 文字以内（サロゲートペアの文字 \u{20000} でも 1 文字として数える）。
    // shared ルールは単語数ではなく文字数で長さを判定する。
    it.each([
      '比较客户端热更新和云端灰度的行为，但先不要修改推荐链路的任何代码',
      'check a b c d e f g h i j k l m n o p q r s t',
      'what caused the configuration mismatch?',
      '为什么热更新后旧请求仍然返回了推荐？',
      '检查'.repeat(120),
      '\u{20000}'.repeat(161),
      '\u{20000}'.repeat(240),
    ])(
      'accepts grounded-length requests and questions without word counting: %j',
      (text) => {
        expect(shouldFilterSuggestion(text, 'shared')).toBe(false);
      },
    );

    // 【補足】shared ルールでも維持される安全・出力形式のフィルター（除外される例）:
    // null、NO_SUGGESTION 系、「沈黙」系のメタ発言、API エラー、'Suggestion:' のようなラベル付き、
    // 複数文、Markdown 装飾、感想（looks good）、アシスタント口調（Let me ...）、
    // 個人的な行動（我先吃饭去 = 先にご飯に行く）、感嘆符付き、241 文字以上。
    it.each([
      null,
      'NO_SUGGESTION',
      'NO_SUGGESTION (nothing more to do)',
      'silence is the best response',
      'API Error: invalid request',
      'Suggestion: check the configuration',
      'run tests. then commit.',
      '检查配置。然后修改代码。',
      '**check the configuration**',
      'looks good',
      'Let me check the configuration',
      '我先吃饭去',
      '检查配置!',
      '检查配置！',
      '检'.repeat(241),
      '\u{20000}'.repeat(241),
    ])('keeps shared safety and output-shape filters: %j', (text) => {
      expect(shouldFilterSuggestion(text, 'shared')).toBe(true);
    });
  });

  // 【補足】legacy（既定）ルールの shouldFilterSuggestion() の判定例。
  // 除外: 感想、提案なし表明、疑問文、複数文、アシスタント口調、ラベル付き、単語 1 つの挨拶（hello）、
  // NO_SUGGESTION 系、個人的な予定（那我就不出门了 = じゃあ外出しない）、相づち（好的 = 了解）。
  // 許可: 短い作業依頼（提交一下 = コミットして、跑一下 test.py = test.py を実行して、run test.py）。
  it('filters unusable suggestion text', () => {
    expect(shouldFilterSuggestion('looks good')).toBe(true);
    expect(shouldFilterSuggestion('No suggestion')).toBe(true);
    expect(shouldFilterSuggestion('what about tests?')).toBe(true);
    expect(shouldFilterSuggestion('run tests. then commit.')).toBe(true);
    expect(shouldFilterSuggestion('Let me run the tests')).toBe(true);
    expect(shouldFilterSuggestion('Suggestion: run tests')).toBe(true);
    expect(shouldFilterSuggestion('hello')).toBe(true);
    expect(shouldFilterSuggestion('NO_SUGGESTION')).toBe(true);
    expect(shouldFilterSuggestion('no_suggestion')).toBe(true);
    expect(shouldFilterSuggestion('NO_SUGGESTION (nothing more to do)')).toBe(
      true,
    );
    expect(shouldFilterSuggestion('no_suggestion - conversation ended')).toBe(
      true,
    );
    expect(shouldFilterSuggestion('那我就不出门了')).toBe(true);
    expect(shouldFilterSuggestion('我先吃饭去')).toBe(true);
    expect(shouldFilterSuggestion('好的')).toBe(true);
    expect(shouldFilterSuggestion('提交一下')).toBe(false);
    expect(shouldFilterSuggestion('跑一下 test.py')).toBe(false);
    expect(shouldFilterSuggestion('run test.py')).toBe(false);
  });
});
