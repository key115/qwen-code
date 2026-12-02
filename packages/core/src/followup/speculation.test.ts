/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, it, expect, vi } from 'vitest';
import {
  abortSpeculation,
  acceptSpeculation,
  ensureToolResultPairing,
  startSpeculation,
  type SpeculationState,
} from './speculation.js';
import type { Content, Part } from '@google/genai';
import { ApprovalMode, type Config } from '../config/config.js';
import * as agentLoop from '../core/agent-loop.js';
import * as agentLoopRollout from '../config/agent-loop-rollout.js';
import type { ToolInvocationGuard } from '../core/tool-invocation-guard.js';
import type { CacheSafeParams } from '../agents/forkedAgent.js';
import type { LlmClient } from '../core/client.js';
import type { ToolResultBoundaryObservation } from '../tools/tool-result-boundary-diagnostics.js';
import { getToolOutputProvenance } from '../tools/tool-output-size.js';
import {
  content,
  fnCall,
  fnResponse,
  modelText,
} from '../test-utils/model-fixtures.js';
import { OverlayFs } from './overlayFs.js';

// 【補足】このファイルの役割: packages/core/src/followup/speculation.ts（先行実行エンジン）の単体テスト。
// 先行実行（speculation）とは、画面に出した「次の入力候補」をユーザーが確定する前に、フォークした LlmChat で
// バックグラウンド実行しておく仕組み。書き込みは OverlayFs（コピーオンライト）に隔離され、ユーザーが Tab/Enter で
// 採用すると acceptSpeculation() で実ファイルとメイン会話履歴に反映、別の入力をすると abortSpeculation() で破棄される。
// 主な呼び出し元: packages/cli 側の followup/提案 UI（【推測】useFollowupSuggestions 系のフック）から startSpeculation 等が呼ばれる。
// テストの主な観点:
//   - 開始条件（サンドボックス時・CacheSafeParams なし・親シグナル中断済みでは開始しない）
//   - ツール実行の境界（boundary）: 権限確認が必要なツール、ホストのガード拒否、書き込み不可などで停止する
//   - ツール結果の整形（ID の保持、サイズ上限、画像の除去、診断用 observe 呼び出し）
//   - unifiedAgentLoop 設定のオン/オフ両方（共有 Turn ベースのラウンド / 従来の生チャンク解析）で挙動が一致すること
//   - ensureToolResultPairing / acceptSpeculation の履歴整形

// 【補足】forkedAgent.js のモック群。vi.mock のファクトリはファイル先頭へ巻き上げられるので、そこで参照する
// モック関数は vi.hoisted() で先に作る。getCacheSafeParams の既定値は「キャッシュ済みパラメーターあり（model: qwen-fast）」。
// createForkedChat が返す偽チャットの sendMessageStream を各テストで差し替え、LLM の応答ストリームを再現する。
// runForkedAgent は次の候補（pipelined suggestion）生成に使われる。
const forkedAgentMocks = vi.hoisted(() => ({
  getCacheSafeParams: vi.fn<
    (expectedSessionId?: string) => CacheSafeParams | null
  >(() => ({
    generationConfig: {},
    history: [],
    model: 'qwen-fast',
    version: 1,
  })),
  createForkedChat: vi.fn(),
  runForkedAgent: vi.fn(),
  sendMessageStream: vi.fn(),
}));
// 【補足】ツール結果の境界診断（observeToolResultBoundary）だけを差し替えるモック。
// 先行実行がツール結果を「生成（producer）」した時点の観測が正しく報告されるかを検証するために使う。
const boundaryMocks = vi.hoisted(() => ({
  observe: vi.fn((_observation: ToolResultBoundaryObservation) => false),
}));

vi.mock(
  '../tools/tool-result-boundary-diagnostics.js',
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import('../tools/tool-result-boundary-diagnostics.js')
    >()),
    observeToolResultBoundary: boundaryMocks.observe,
  }),
);

vi.mock('../agents/forkedAgent.js', () => ({
  getCacheSafeParams: forkedAgentMocks.getCacheSafeParams,
  createForkedChat: forkedAgentMocks.createForkedChat.mockImplementation(
    () => ({
      sendMessageStream: forkedAgentMocks.sendMessageStream,
      // The Turn's error path calls this before yielding an Error event; a
      // real LlmChat has it. Without it the error path throws a TypeError and
      // masks whether throwErrors is set.
      //
      // 日本語
      // ターンは Error イベントを返す前に、このメソッドをエラー経路で呼び出します。
      // 実際の LlmChat はメソッドを持ちます。モックにないとエラー経路が TypeError になり、
      // throwErrors が設定されているかどうかを判別できません。
      maybeIncludeSchemaDepthContext: async () => {},
    }),
  ),
  runForkedAgent: forkedAgentMocks.runForkedAgent,
  // 【補足】モデル選択のラッパーは、受け取ったモデル名でそのままコールバックを呼ぶだけの素通し実装にしている。
  runWithForkedChatModel: vi.fn(
    async (
      _config: Config,
      model: string,
      callback: (model: string) => Promise<unknown>,
    ) => callback(model),
  ),
}));

afterEach(() => {
  vi.clearAllMocks();
});

// A response chunk as a real GenerateContentResponse exposes it: the
// functionCalls getter is derived from the candidate parts, so a fixture
// cannot disagree with itself. The Turn reads functionCalls; the raw-chunk
// round reads the parts.
//
// 日本語
// 実際の GenerateContentResponse が公開する応答チャンクと同じ形です。
// functionCalls のゲッターは candidate の parts から値を作るため、
// フィクスチャ内でデータが食い違うことはありません。ターンは functionCalls を読み取り、
// 生のチャンクを扱うラウンドは parts を読み取ります。
function responseChunk(parts: Part[]) {
  const functionCalls = parts
    .filter((p) => p.functionCall)
    .map((p) => p.functionCall!);
  return {
    type: 'chunk',
    value: {
      candidates: [{ content: { parts } }],
      ...(functionCalls.length > 0 ? { functionCalls } : {}),
    },
  };
}

// 【補足】startSpeculation() の開始条件と、先行実行ループ内でのツール実行の可否・結果整形を検証する。
// 多くのテストは次の共通パターン:
//   1. Config を必要なメソッドだけ持つ偽オブジェクトとして作る（`as unknown as Config` で型を合わせる）。
//   2. sendMessageStream を async generator（`async function* () { yield ... }`）で差し替え、1 回目の呼び出しでだけ
//      functionCall を含むチャンクを返す（2 回目以降は何も返さない＝テキストなしでループ終了）。
//   3. startSpeculation はループをバックグラウンドで走らせてすぐ state を返すため、vi.waitFor で
//      state.status が 'boundary' や 'completed' になるまで待つ。
//   4. 最後に abortSpeculation でオーバーレイを後片付けする。
describe('startSpeculation', () => {
  // 【補足】ツール実行サンドボックス（tools.executionSandbox）が有効なセッションでは、ホスト上で直接ツールを実行する
  // 先行実行は安全でないため、CacheSafeParams の取得すらせずに即座に例外を投げること。
  it('rejects tool sandbox sessions before starting host speculation', async () => {
    const config = {
      getShellExecutionSandbox: () => ({}),
    } as unknown as Config;
    await expect(startSpeculation(config, 'write a.ts')).rejects.toThrow(
      'unavailable with tools.executionSandbox',
    );
    expect(forkedAgentMocks.getCacheSafeParams).not.toHaveBeenCalled();
    expect(forkedAgentMocks.runForkedAgent).not.toHaveBeenCalled();
  });
  // 【補足】セッション ID 付きで CacheSafeParams を引いた結果が null（未保存、または別セッションの値）なら開始しないこと。
  // 別セッションの会話履歴を元に先行実行してしまう情報漏えいを防ぐため（forkedAgent.ts の #9233 参照）。
  it('does not start when the session-scoped lookup returns null', async () => {
    const config = {
      getSessionId: vi.fn().mockReturnValue('spec-session'),
    } as unknown as Config;
    forkedAgentMocks.getCacheSafeParams.mockReturnValueOnce(null);

    await expect(startSpeculation(config, 'read a.ts')).rejects.toThrow(
      'CacheSafeParams not available for speculation',
    );

    expect(forkedAgentMocks.createForkedChat).not.toHaveBeenCalled();
    expect(forkedAgentMocks.runForkedAgent).not.toHaveBeenCalled();
  });

  // 【補足】3 種類の早期リターン（サンドボックス、CacheSafeParams なし、親シグナル中断済み）のどれでも、
  // エージェントループ開始のログマーカー（logAgentLoopEntry）が出力されないこと。
  // AbortSignal.abort() は最初から中断済みのシグナルを作る静的メソッド。
  it('does not log the entry marker when the speculation never starts', async () => {
    // The marker must sit after the early returns: a sandboxed, cache-less or
    // pre-aborted speculation never runs a round, so it must not log a path.
    //
    // 日本語
    // ログのマーカーは早期リターンより後に置きます。サンドボックス内、キャッシュがない場合、
    // 事前に中断済みの場合にはラウンドを実行しないので、経路をログに残しません。
    const entrySpy = vi.spyOn(agentLoopRollout, 'logAgentLoopEntry');
    const sandboxed = {
      getShellExecutionSandbox: () => ({}),
    } as unknown as Config;
    await expect(startSpeculation(sandboxed, 'write a.ts')).rejects.toThrow(
      'unavailable with tools.executionSandbox',
    );
    const cacheless = {
      getSessionId: vi.fn().mockReturnValue('spec-session'),
    } as unknown as Config;
    forkedAgentMocks.getCacheSafeParams.mockReturnValueOnce(null);
    await expect(startSpeculation(cacheless, 'read a.ts')).rejects.toThrow(
      'CacheSafeParams not available for speculation',
    );
    // The third early return: a parent signal already aborted at entry resolves
    // to an aborted state without running a round, so it must not log either.
    //
    // 日本語
    // 3つ目の早期リターンです。処理開始時点で親のシグナルが中断済みなら、
    // ラウンドを実行せずに中断状態で解決するため、ログには残しません。
    forkedAgentMocks.getCacheSafeParams.mockReturnValueOnce(
      {} as CacheSafeParams,
    );
    await expect(
      startSpeculation(cacheless, 'read a.ts', AbortSignal.abort()),
    ).resolves.toMatchObject({ status: 'aborted' });
    expect(entrySpy).not.toHaveBeenCalled();
    entrySpy.mockRestore();
  });

  // 【補足】実際に開始した場合は logAgentLoopEntry(config, 'speculation') が呼ばれること。
  // isPermissionDeferred が true を返すので、ツールを実行する前に 'boundary' で停止する（ログ確認には十分）。
  it('logs the speculation loop entry marker', async () => {
    const entrySpy = vi.spyOn(agentLoopRollout, 'logAgentLoopEntry');
    const toolRegistry = {
      isPermissionDeferred: vi.fn().mockReturnValue(true),
      ensureTool: vi.fn(),
    };
    const config = {
      getApprovalMode: vi.fn().mockReturnValue(ApprovalMode.DEFAULT),
      getCwd: vi.fn().mockReturnValue(process.cwd()),
      getFastModel: vi.fn().mockReturnValue(undefined),
      getSessionId: vi.fn().mockReturnValue('spec-session'),
      getTargetDir: vi.fn().mockReturnValue('/spec/cwd'),
      getToolRegistry: vi.fn().mockReturnValue(toolRegistry),
    } as unknown as Config;
    forkedAgentMocks.runForkedAgent.mockResolvedValue({
      jsonResult: { suggestion: '' },
    });
    forkedAgentMocks.sendMessageStream.mockImplementation(async function* () {
      yield {
        type: 'chunk',
        value: {
          candidates: [
            {
              content: {
                parts: [fnCall('read_file', { path: '.env' }, 'call-marker')],
              },
            },
          ],
        },
      };
    });

    const state = await startSpeculation(config, 'read .env');
    await vi.waitFor(() => expect(state.status).toBe('boundary'));

    expect(entrySpy).toHaveBeenCalledWith(config, 'speculation');
    entrySpy.mockRestore();
    await abortSpeculation(state);
  });

  // 【補足】権限確認が後回し（permission-deferred）のツールは通常のスケジューラーで承認を経るべきなので、
  // 先行実行では ensureTool（ツール取得）すら行わずに 'boundary' で止まること。
  it('stops before executing a permission-deferred tool', async () => {
    const ensureTool = vi.fn();
    const toolRegistry = {
      isPermissionDeferred: vi.fn().mockReturnValue(true),
      ensureTool,
    };
    const config = {
      getApprovalMode: vi.fn().mockReturnValue(ApprovalMode.DEFAULT),
      getCwd: vi.fn().mockReturnValue(process.cwd()),
      getFastModel: vi.fn().mockReturnValue(undefined),
      getSessionId: vi.fn().mockReturnValue('spec-session'),
      getTargetDir: vi.fn().mockReturnValue('/spec/cwd'),
      getToolRegistry: vi.fn().mockReturnValue(toolRegistry),
    } as unknown as Config;

    forkedAgentMocks.runForkedAgent.mockResolvedValue({
      jsonResult: { suggestion: '' },
    });
    forkedAgentMocks.sendMessageStream.mockImplementation(async function* () {
      if (forkedAgentMocks.sendMessageStream.mock.calls.length === 1) {
        yield {
          type: 'chunk',
          value: {
            candidates: [
              {
                content: {
                  parts: [
                    fnCall(
                      'read_file',
                      { path: '.env' },
                      'call-permission-deferred',
                    ),
                  ],
                },
              },
            ],
          },
        };
      }
    });

    const state = await startSpeculation(config, 'read .env');
    await vi.waitFor(() => expect(state.status).toBe('boundary'));

    expect(toolRegistry.isPermissionDeferred).toHaveBeenCalledWith('read_file');
    expect(ensureTool).not.toHaveBeenCalled();

    await abortSpeculation(state);
  });

  // 【補足】ホスト側のツール呼び出しガード（ToolInvocationGuard）が拒否した場合、execute を呼ばずに 'boundary' で止まること。
  // ガードには build() 後の正規化済み引数（/normalized/a.ts）、呼び出し ID、中断シグナル、セッション ID、cwd が渡ることも確認する。
  it('stops at a boundary when the host guard denies a speculative invocation', async () => {
    const execute = vi.fn();
    const guard = vi.fn().mockResolvedValue({
      allowed: false,
      reason: 'host policy denied',
    });
    const toolRegistry = {
      ensureTool: vi.fn().mockResolvedValue({
        build: vi.fn().mockReturnValue({
          params: { path: '/normalized/a.ts' },
          execute,
        }),
      }),
    };
    const config = {
      getApprovalMode: vi.fn().mockReturnValue(ApprovalMode.DEFAULT),
      getCwd: vi.fn().mockReturnValue(process.cwd()),
      getFastModel: vi.fn().mockReturnValue(undefined),
      getSessionId: vi.fn().mockReturnValue('spec-session'),
      getTargetDir: vi.fn().mockReturnValue('/spec/cwd'),
      getToolRegistry: vi.fn().mockReturnValue(toolRegistry),
      getToolInvocationGuard: vi.fn().mockReturnValue(guard),
    } as unknown as Config;

    forkedAgentMocks.runForkedAgent.mockResolvedValue({
      jsonResult: { suggestion: '' },
    });
    forkedAgentMocks.sendMessageStream.mockImplementation(async function* () {
      if (forkedAgentMocks.sendMessageStream.mock.calls.length === 1) {
        yield {
          type: 'chunk',
          value: {
            candidates: [
              {
                content: {
                  parts: [
                    fnCall(
                      'read_file',
                      { path: 'a.ts' },
                      'call-speculation-guard',
                    ),
                  ],
                },
              },
            ],
          },
        };
      }
    });

    const state = await startSpeculation(config, 'read a.ts');
    await vi.waitFor(() => expect(state.status).toBe('boundary'));

    expect(forkedAgentMocks.getCacheSafeParams).toHaveBeenCalledWith(
      'spec-session',
    );
    expect(guard).toHaveBeenCalledWith({
      callId: 'call-speculation-guard',
      toolName: 'read_file',
      args: { path: '/normalized/a.ts' },
      signal: expect.any(AbortSignal),
      sessionId: 'spec-session',
      cwd: '/spec/cwd',
    });
    expect(execute).not.toHaveBeenCalled();

    await abortSpeculation(state);
  });

  // 【補足】ガードが許可した場合はツールが 1 回実行され、'completed' になること。
  // getCacheSafeParams が 2 回目にも同じセッション ID で呼ばれるのは、完了後の次候補（pipelined suggestion）生成のため。
  // また、ツール結果の生成時に境界診断（stage: 'producer'）が報告されることも確認する。
  it('proceeds to execution when the host guard allows a speculative invocation', async () => {
    const execute = vi.fn().mockResolvedValue({
      llmContent: 'file contents',
      returnDisplay: 'file contents',
    });
    const guard = vi.fn().mockResolvedValue({ allowed: true });
    const toolRegistry = {
      ensureTool: vi.fn().mockResolvedValue({
        build: vi.fn().mockReturnValue({
          params: { path: '/normalized/a.ts' },
          execute,
        }),
      }),
    };
    const config = {
      getApprovalMode: vi.fn().mockReturnValue(ApprovalMode.DEFAULT),
      getCwd: vi.fn().mockReturnValue(process.cwd()),
      getFastModel: vi.fn().mockReturnValue(undefined),
      getSessionId: vi.fn().mockReturnValue('spec-session'),
      getTargetDir: vi.fn().mockReturnValue('/spec/cwd'),
      getToolRegistry: vi.fn().mockReturnValue(toolRegistry),
      getToolInvocationGuard: vi.fn().mockReturnValue(guard),
    } as unknown as Config;

    forkedAgentMocks.runForkedAgent.mockResolvedValue({
      jsonResult: { suggestion: '' },
    });
    forkedAgentMocks.sendMessageStream.mockImplementation(async function* () {
      if (forkedAgentMocks.sendMessageStream.mock.calls.length === 1) {
        yield {
          type: 'chunk',
          value: {
            candidates: [
              {
                content: {
                  parts: [
                    fnCall(
                      'read_file',
                      { path: 'a.ts' },
                      'call-speculation-guard-allow',
                    ),
                  ],
                },
              },
            ],
          },
        };
      }
    });

    const state = await startSpeculation(config, 'read a.ts');
    await vi.waitFor(() => expect(state.status).toBe('completed'));
    await vi.waitFor(() =>
      expect(forkedAgentMocks.getCacheSafeParams).toHaveBeenCalledTimes(2),
    );

    expect(forkedAgentMocks.getCacheSafeParams).toHaveBeenNthCalledWith(
      2,
      'spec-session',
    );
    expect(guard).toHaveBeenCalledWith({
      callId: 'call-speculation-guard-allow',
      toolName: 'read_file',
      args: { path: '/normalized/a.ts' },
      signal: expect.any(AbortSignal),
      sessionId: 'spec-session',
      cwd: '/spec/cwd',
    });
    expect(execute).toHaveBeenCalledOnce();
    expect(boundaryMocks.observe).toHaveBeenCalledWith(
      expect.objectContaining({
        stage: 'producer',
        toolCallId: 'call-speculation-guard-allow',
        toolName: 'read_file',
        values: expect.any(Function),
      }),
    );

    await abortSpeculation(state);
  });

  // 【補足】ツールの execute が reject（例外）した場合も、producer 観測がちょうど 1 回だけ「成果物なし
  // （state: 'none'）」として報告され、エラー内容は functionResponse の error として履歴（messages[2]）に入ること。
  // messages は [0]=ユーザーの候補文, [1]=モデルの functionCall, [2]=ツール結果 の順。
  it('observes rejected speculative executions as terminal producers', async () => {
    const execute = vi.fn().mockRejectedValue(new Error('execution failed'));
    const toolRegistry = {
      ensureTool: vi.fn().mockResolvedValue({
        build: vi.fn().mockReturnValue({ execute }),
      }),
    };
    const config = {
      getApprovalMode: vi.fn().mockReturnValue(ApprovalMode.DEFAULT),
      getCwd: vi.fn().mockReturnValue(process.cwd()),
      getFastModel: vi.fn().mockReturnValue(undefined),
      getSessionId: vi.fn().mockReturnValue('spec-session'),
      getToolRegistry: vi.fn().mockReturnValue(toolRegistry),
    } as unknown as Config;

    forkedAgentMocks.runForkedAgent.mockResolvedValue({
      jsonResult: { suggestion: '' },
    });
    forkedAgentMocks.sendMessageStream.mockImplementation(async function* () {
      if (forkedAgentMocks.sendMessageStream.mock.calls.length === 1) {
        yield {
          type: 'chunk',
          value: {
            candidates: [
              {
                content: {
                  parts: [
                    fnCall(
                      'read_file',
                      { path: 'a.ts' },
                      'call-speculation-reject',
                    ),
                  ],
                },
              },
            ],
          },
        };
      }
    });

    const state = await startSpeculation(config, 'read a.ts');
    await vi.waitFor(() => expect(state.status).toBe('completed'));

    const producerObservations = boundaryMocks.observe.mock.calls
      .map(([observation]) => observation)
      .filter(
        (observation) =>
          observation.stage === 'producer' &&
          observation.toolCallId === 'call-speculation-reject',
      );
    expect(producerObservations).toHaveLength(1);
    expect(producerObservations[0]).toEqual(
      expect.objectContaining({
        artifacts: [{ state: 'none', kinds: [] }],
      }),
    );
    expect(state.messages[2].parts?.[0].functionResponse?.response).toEqual({
      error: 'execution failed',
    });

    await abortSpeculation(state);
  });

  // 【補足】ツール結果の任意メタデータ（artifacts / persistedOutputFiles）の getter が例外を投げても、
  // 先行実行は止まらず、本体の出力（output）は正常に履歴へ入ること。Object.defineProperties で
  // 読み取るだけで例外になるプロパティを作っている。メタデータが読めないので成果物の状態は 'undecided'（未確定）として報告される。
  it('ignores throwing optional metadata on a speculative result', async () => {
    const result = { llmContent: 'file contents' } as {
      llmContent: string;
      artifacts?: never;
      persistedOutputFiles?: never;
    };
    Object.defineProperties(result, {
      artifacts: {
        get: () => {
          throw new Error('artifacts unavailable');
        },
      },
      persistedOutputFiles: {
        get: () => {
          throw new Error('persisted output unavailable');
        },
      },
    });
    const toolRegistry = {
      ensureTool: vi.fn().mockResolvedValue({
        build: vi.fn().mockReturnValue({
          execute: vi.fn().mockResolvedValue(result),
        }),
      }),
    };
    const config = {
      getApprovalMode: vi.fn().mockReturnValue(ApprovalMode.DEFAULT),
      getCwd: vi.fn().mockReturnValue(process.cwd()),
      getFastModel: vi.fn().mockReturnValue(undefined),
      getSessionId: vi.fn().mockReturnValue('spec-session'),
      getToolRegistry: vi.fn().mockReturnValue(toolRegistry),
    } as unknown as Config;

    forkedAgentMocks.runForkedAgent.mockResolvedValue({
      jsonResult: { suggestion: '' },
    });
    forkedAgentMocks.sendMessageStream.mockImplementation(async function* () {
      if (forkedAgentMocks.sendMessageStream.mock.calls.length === 1) {
        yield {
          type: 'chunk',
          value: {
            candidates: [
              {
                content: {
                  parts: [
                    fnCall(
                      'read_file',
                      { path: 'a.ts' },
                      'call-speculation-metadata',
                    ),
                  ],
                },
              },
            ],
          },
        };
      }
    });

    const state = await startSpeculation(config, 'read a.ts');
    await vi.waitFor(() => expect(state.status).toBe('completed'));

    expect(state.messages[2].parts?.[0].functionResponse?.response).toEqual({
      output: 'file contents',
    });
    expect(boundaryMocks.observe).toHaveBeenCalledWith(
      expect.objectContaining({
        stage: 'producer',
        toolCallId: 'call-speculation-metadata',
        artifacts: [{ state: 'undecided', kinds: [] }],
      }),
    );

    await abortSpeculation(state);
  });

  // 【補足】モデルが付けたツール呼び出し ID（call_123）が、functionCall と対応する functionResponse の両方に
  // 保持されること。ID が一致しないと、採用後にメイン会話へ履歴を挿入したとき呼び出しと結果の対応が崩れる。
  it('preserves generated tool call ids in paired responses', async () => {
    const execute = vi.fn().mockResolvedValue({
      llmContent: 'file contents',
      returnDisplay: 'file contents',
    });
    const toolRegistry = {
      ensureTool: vi.fn().mockResolvedValue({
        build: vi.fn().mockReturnValue({ execute }),
      }),
    };
    const config = {
      getApprovalMode: vi.fn().mockReturnValue(ApprovalMode.DEFAULT),
      getCwd: vi.fn().mockReturnValue(process.cwd()),
      getFastModel: vi.fn().mockReturnValue(undefined),
      getSessionId: vi.fn().mockReturnValue('spec-session'),
      getToolRegistry: vi.fn().mockReturnValue(toolRegistry),
    } as unknown as Config;

    forkedAgentMocks.runForkedAgent.mockResolvedValue({
      jsonResult: { suggestion: '' },
    });
    forkedAgentMocks.sendMessageStream.mockImplementation(async function* () {
      if (forkedAgentMocks.sendMessageStream.mock.calls.length === 1) {
        yield {
          type: 'chunk',
          value: {
            candidates: [
              {
                content: {
                  parts: [fnCall('read_file', { path: 'a.ts' }, 'call_123')],
                },
              },
            ],
          },
        };
      }
    });

    const state = await startSpeculation(config, 'read a.ts');
    await vi.waitFor(() => {
      expect(state.status).toBe('completed');
    });

    expect(execute).toHaveBeenCalledOnce();
    expect(state.messages[1].parts?.[0].functionCall?.id).toBe('call_123');
    expect(state.messages[2].parts?.[0].functionResponse?.id).toBe('call_123');

    await abortSpeculation(state);
  });

  // 【補足】例外ではなく result.error として返される「ソフトな失敗」（タイムアウト等）は、functionResponse の
  // response に error として（output ではなく）エンコードされること。呼び出し ID がある場合は ID を引き継ぎ、
  // 無い場合は id プロパティ自体を付けない（空文字の ID を付けない）ことを、ID あり/なしの 2 パターンで検証する。
  it.each([
    { callId: 'call_timeout', description: 'with an id' },
    { callId: undefined, description: 'without an id' },
  ])('encodes soft tool failures $description', async ({ callId }) => {
    const execute = vi.fn().mockResolvedValue({
      llmContent: 'Command timed out.\npartial output',
      returnDisplay: 'partial output',
      error: { message: 'Command timed out.', type: 'execution_timeout' },
    });
    const toolRegistry = {
      ensureTool: vi.fn().mockResolvedValue({
        build: vi.fn().mockReturnValue({ execute }),
      }),
    };
    const config = {
      getApprovalMode: vi.fn().mockReturnValue(ApprovalMode.DEFAULT),
      getCwd: vi.fn().mockReturnValue(process.cwd()),
      getFastModel: vi.fn().mockReturnValue(undefined),
      getSessionId: vi.fn().mockReturnValue('spec-session'),
      getToolRegistry: vi.fn().mockReturnValue(toolRegistry),
    } as unknown as Config;

    forkedAgentMocks.runForkedAgent.mockResolvedValue({
      jsonResult: { suggestion: '' },
    });
    forkedAgentMocks.sendMessageStream.mockImplementation(async function* () {
      if (forkedAgentMocks.sendMessageStream.mock.calls.length === 1) {
        yield {
          type: 'chunk',
          value: {
            candidates: [
              {
                content: {
                  parts: [
                    {
                      functionCall: {
                        ...(callId ? { id: callId } : {}),
                        name: 'read_file',
                        args: { path: 'a.ts' },
                      },
                    },
                  ],
                },
              },
            ],
          },
        };
      }
    });

    const state = await startSpeculation(config, 'run command');
    await vi.waitFor(() => expect(state.status).toBe('completed'));

    const response = state.messages[2].parts?.[0].functionResponse;
    if (callId) {
      expect(response?.id).toBe(callId);
    } else {
      expect(response).not.toHaveProperty('id');
    }
    expect(response?.response).toEqual({
      error: 'Command timed out.\npartial output',
    });
    expect(response?.response).not.toHaveProperty('output');

    await abortSpeculation(state);
  });

  it('reports no raw size for the error body it replaces', async () => {
    // A producer that declares a size and then fails: the converter drops the
    // measured body and submits `error` instead, so the parts must not carry a
    // raw size or a truncation verdict about that body (#13652 R4-1).
    //
    // 日本語
    // サイズを宣言した後に失敗する出力の生成元です。変換側はサイズ計測済みの本文を破棄し、
    // 代わりに error を送ります。その本文についての実サイズや
    // 切り詰め判定を parts に含めないことを確認します（#13652 R4-1）。
    // 【補足】getToolOutputProvenance は part に付与された「出力の由来情報」（元サイズ・切り詰め有無など）を取り出す関数。
    const execute = vi.fn().mockResolvedValue({
      llmContent: [{ inlineData: { mimeType: 'image/png', data: 'BASE64' } }],
      returnDisplay: 'image',
      error: { message: 'image read failed', type: 'execution_failed' },
      rawOutputSize: { chars: 0, estimatedTokens: 800 },
    });
    const toolRegistry = {
      ensureTool: vi.fn().mockResolvedValue({
        build: vi.fn().mockReturnValue({ execute }),
      }),
    };
    const config = {
      getApprovalMode: vi.fn().mockReturnValue(ApprovalMode.DEFAULT),
      getCwd: vi.fn().mockReturnValue(process.cwd()),
      getFastModel: vi.fn().mockReturnValue(undefined),
      getSessionId: vi.fn().mockReturnValue('spec-session'),
      getToolRegistry: vi.fn().mockReturnValue(toolRegistry),
    } as unknown as Config;

    forkedAgentMocks.runForkedAgent.mockResolvedValue({
      jsonResult: { suggestion: '' },
    });
    forkedAgentMocks.sendMessageStream.mockImplementation(async function* () {
      if (forkedAgentMocks.sendMessageStream.mock.calls.length === 1) {
        yield {
          type: 'chunk',
          value: {
            candidates: [
              {
                content: {
                  parts: [
                    fnCall('read_file', { path: 'a.ts' }, 'call_error_raw'),
                  ],
                },
              },
            ],
          },
        };
      }
    });

    const state = await startSpeculation(config, 'read a.ts');
    await vi.waitFor(() => expect(state.status).toBe('completed'));

    const part = state.messages[2].parts?.[0];
    expect(part?.functionResponse?.response).toMatchObject({
      error: expect.stringContaining('image read failed'),
    });
    const provenance = getToolOutputProvenance(part!);
    expect(provenance).toBeDefined();
    expect(provenance?.rawSize).toBeUndefined();
    expect(provenance?.truncated).toBeUndefined();

    await abortSpeculation(state);
  });

  // 【補足】1 ターン内の複数ツール結果の合計サイズが、ツール出力のバッチ予算（getToolOutputBatchBudget = 10,000 文字）
  // 以下に強制的に切り詰められること（各 7,000 文字超 × 2 件）。コンテキストウィンドウの浪費を防ぐための上限で、
  // 切り詰め後も結果の順序と ID（one, two）は保たれる。
  it('hard-caps an aggregate speculative tool response', async () => {
    const execute = vi.fn().mockImplementation(async () => ({
      llmContent: `Tool output was too large and has been truncated${'x'.repeat(7000)}`,
      returnDisplay: 'full display',
      persistedOutputFiles: [],
    }));
    const toolRegistry = {
      ensureTool: vi.fn().mockResolvedValue({
        build: vi.fn().mockReturnValue({ execute }),
      }),
    };
    const config = {
      getApprovalMode: vi.fn().mockReturnValue(ApprovalMode.DEFAULT),
      getCwd: vi.fn().mockReturnValue(process.cwd()),
      getFastModel: vi.fn().mockReturnValue(undefined),
      getSessionId: vi.fn().mockReturnValue('spec-session'),
      getToolRegistry: vi.fn().mockReturnValue(toolRegistry),
      getToolOutputBatchBudget: vi.fn().mockReturnValue(10_000),
    } as unknown as Config;

    forkedAgentMocks.runForkedAgent.mockResolvedValue({
      jsonResult: { suggestion: '' },
    });
    forkedAgentMocks.sendMessageStream.mockImplementation(async function* () {
      if (forkedAgentMocks.sendMessageStream.mock.calls.length === 1) {
        yield {
          type: 'chunk',
          value: {
            candidates: [
              {
                content: {
                  parts: ['one', 'two'].map((id) => ({
                    functionCall: {
                      id,
                      name: 'read_file',
                      args: { path: `${id}.ts` },
                    },
                  })),
                },
              },
            ],
          },
        };
      }
    });

    const state = await startSpeculation(config, 'read files');
    await vi.waitFor(() => expect(state.status).toBe('completed'));

    const parts = state.messages[2].parts ?? [];
    const total = parts.reduce((sum, part) => {
      const output = part.functionResponse?.response?.['output'];
      return sum + (typeof output === 'string' ? output.length : 0);
    }, 0);
    expect(total).toBeLessThanOrEqual(10_000);
    expect(parts.map((part) => part.functionResponse?.id)).toEqual([
      'one',
      'two',
    ]);

    await abortSpeculation(state);
  });

  // 【補足】ツール結果に画像（inlineData）が含まれる場合、先行実行では画像解析用の追加問い合わせ（vision side query）を
  // せずに画像を取り除き、「先行実行中は省略した」旨のテキストに置き換えること（functionResponse に parts を残さない）。
  it('strips speculative tool images without a vision side query', async () => {
    const execute = vi.fn().mockResolvedValue({
      llmContent: {
        inlineData: { mimeType: 'image/png', data: 'aW1hZ2U=' },
      },
      returnDisplay: 'captured screen',
    });
    const toolRegistry = {
      ensureTool: vi.fn().mockResolvedValue({
        build: vi.fn().mockReturnValue({ execute }),
      }),
    };
    const config = {
      getApprovalMode: vi.fn().mockReturnValue(ApprovalMode.DEFAULT),
      getCwd: vi.fn().mockReturnValue(process.cwd()),
      getFastModel: vi.fn().mockReturnValue(undefined),
      getSessionId: vi.fn().mockReturnValue('spec-session'),
      getToolRegistry: vi.fn().mockReturnValue(toolRegistry),
    } as unknown as Config;
    forkedAgentMocks.runForkedAgent.mockResolvedValue({
      jsonResult: { suggestion: '' },
    });
    forkedAgentMocks.sendMessageStream.mockImplementation(async function* () {
      if (forkedAgentMocks.sendMessageStream.mock.calls.length === 1) {
        yield {
          type: 'chunk',
          value: {
            candidates: [
              {
                content: {
                  parts: [
                    fnCall('read_file', { path: 'image.png' }, 'call-image'),
                  ],
                },
              },
            ],
          },
        };
      }
    });

    const state = await startSpeculation(config, 'inspect image.png');
    await vi.waitFor(() => expect(state.status).toBe('completed'));

    const speculativeResponse = state.messages[2].parts?.[0].functionResponse;
    expect(speculativeResponse?.response?.['output']).toMatch(
      /omitted during speculative execution/i,
    );
    expect(speculativeResponse).not.toHaveProperty('parts');

    await abortSpeculation(state);
  });

  // 【補足】先行実行の完了後に「次の候補」（pipelined suggestion）を生成する段階でも、CacheSafeParams を
  // セッション ID 付きで引き直す。その 2 回目の取得が null なら runForkedAgent を呼ばず、候補も設定しないこと。
  // mockReturnValueOnce を連鎖させ、1 回目（開始時）は値あり、2 回目（候補生成時）は null を返している。
  it('does not generate a pipelined suggestion when its scoped lookup returns null', async () => {
    const config = {
      getApprovalMode: vi.fn().mockReturnValue(ApprovalMode.DEFAULT),
      getCwd: vi.fn().mockReturnValue(process.cwd()),
      getFastModel: vi.fn().mockReturnValue(undefined),
      getSessionId: vi.fn().mockReturnValue('spec-session'),
    } as unknown as Config;
    forkedAgentMocks.getCacheSafeParams
      .mockReturnValueOnce({
        generationConfig: {},
        history: [],
        model: 'qwen-fast',
        version: 1,
      })
      .mockReturnValueOnce(null);
    forkedAgentMocks.sendMessageStream.mockImplementation(async function* () {
      yield {
        type: 'chunk',
        value: {
          candidates: [{ content: { parts: [{ text: 'done' }] } }],
        },
      };
    });

    const state = await startSpeculation(config, 'do something');
    await vi.waitFor(() => expect(state.status).toBe('completed'));
    await vi.waitFor(() =>
      expect(forkedAgentMocks.getCacheSafeParams).toHaveBeenCalledTimes(2),
    );

    expect(forkedAgentMocks.runForkedAgent).not.toHaveBeenCalled();
    expect(state.pipelinedSuggestion).toBeUndefined();

    await abortSpeculation(state);
  });
});

// 【補足】次の候補生成（generatePipelinedSuggestion）が runForkedAgent に渡す preserveTools の値を検証する。
// 使うモデルがメイン会話（CacheSafeParams.model）と同じなら true（ツール定義を含めたまま送り、プロンプトキャッシュを
// 再利用できるようにする）、高速モデル（getFastModel）が別モデルなら false。describe.each で 2 シナリオを回し、
// `$scenario` はテスト名に各ケースの scenario 値を埋め込む書式。
describe.each([
  {
    scenario: 'same model (undefined)',
    fastModel: undefined,
    expectedPreserveTools: true,
  },
  {
    scenario: 'different model',
    fastModel: 'different-fast-model',
    expectedPreserveTools: false,
  },
])(
  'generatePipelinedSuggestion preserveTools — $scenario',
  ({ fastModel, expectedPreserveTools }) => {
    it(`passes preserveTools: ${String(expectedPreserveTools)} to runForkedAgent`, async () => {
      const config = {
        getApprovalMode: vi.fn().mockReturnValue(ApprovalMode.DEFAULT),
        getCwd: vi.fn().mockReturnValue(process.cwd()),
        getFastModel: vi.fn().mockReturnValue(fastModel),
        getSessionId: vi.fn().mockReturnValue('spec-session'),
        getToolRegistry: vi.fn().mockReturnValue({
          ensureTool: vi.fn().mockResolvedValue({
            build: vi.fn().mockReturnValue({
              execute: vi.fn().mockResolvedValue({
                llmContent: '',
                returnDisplay: '',
              }),
            }),
          }),
        }),
      } as unknown as Config;

      forkedAgentMocks.runForkedAgent.mockResolvedValue({
        jsonResult: { suggestion: 'next step' },
      });

      forkedAgentMocks.sendMessageStream.mockImplementation(async function* () {
        yield {
          type: 'chunk',
          value: {
            candidates: [
              {
                content: {
                  parts: [{ text: 'done' }],
                },
              },
            ],
          },
        };
      });

      const state = await startSpeculation(config, 'do something');
      await vi.waitFor(() => {
        expect(state.status).toBe('completed');
      });

      expect(forkedAgentMocks.runForkedAgent).toHaveBeenCalledWith(
        expect.objectContaining({ preserveTools: expectedPreserveTools }),
      );

      await abortSpeculation(state);
    });
  },
);

// 【補足】ensureToolResultPairing() の検証。先行実行の履歴をメイン会話に挿入する前に、最後のモデルメッセージに残った
// 「対応する functionResponse の無い functionCall」を取り除く関数。LLM API は応答の無いツール呼び出しを含む
// 履歴を拒否するため必要。content / fnCall / fnResponse は test-utils/model-fixtures.ts のメッセージ生成ヘルパー。
// 対象は「最後のメッセージがモデルの場合」だけで、それ以外のケースでは入力をそのまま返すことも確認する。
describe('ensureToolResultPairing', () => {
  it('returns empty array unchanged', () => {
    expect(ensureToolResultPairing([])).toEqual([]);
  });

  it('preserves complete messages (no function calls)', () => {
    const messages: Content[] = [
      { role: 'user', parts: [{ text: 'hello' }] },
      { role: 'model', parts: [{ text: 'hi there' }] },
    ];
    const result = ensureToolResultPairing(messages);
    expect(result).toEqual(messages);
  });

  it('preserves paired functionCall + functionResponse', () => {
    const messages: Content[] = [
      { role: 'user', parts: [{ text: 'edit file' }] },
      content(
        'model',
        { text: 'editing...' },
        fnCall('edit', { file: 'a.ts' }),
      ),
      content('user', fnResponse('edit', { output: 'done' })),
      { role: 'model', parts: [{ text: 'file edited' }] },
    ];
    const result = ensureToolResultPairing(messages);
    expect(result).toEqual(messages);
  });

  // 【補足】以下 2 つが本題: 孤立した functionCall はテキストを残して除去し、functionCall しか無ければメッセージごと削除する。
  it('strips unpaired functionCalls from last model message (keeps text)', () => {
    const messages: Content[] = [
      { role: 'user', parts: [{ text: 'do something' }] },
      content('model', { text: 'I will edit the file' }, fnCall('edit', {})),
      // No functionResponse follows — boundary truncation
      //
      // 日本語
      // 境界で切り詰めたため、後続の functionResponse はありません。
    ];
    const result = ensureToolResultPairing(messages);
    expect(result).toHaveLength(2);
    expect(result[1].parts).toEqual([{ text: 'I will edit the file' }]);
  });

  it('removes last model message entirely if only functionCalls', () => {
    const messages: Content[] = [
      { role: 'user', parts: [{ text: 'do something' }] },
      content('model', fnCall('edit', {}), fnCall('shell', {})),
    ];
    const result = ensureToolResultPairing(messages);
    expect(result).toHaveLength(1);
    expect(result[0].role).toBe('user');
  });

  it('does not modify messages when last message is user role', () => {
    const messages: Content[] = [
      { role: 'user', parts: [{ text: 'hello' }] },
      { role: 'model', parts: [{ text: 'response' }] },
      content('user', fnResponse('tool', { output: 'result' })),
    ];
    const result = ensureToolResultPairing(messages);
    expect(result).toEqual(messages);
  });

  it('handles model message with no parts', () => {
    const messages: Content[] = [
      { role: 'user', parts: [{ text: 'hello' }] },
      { role: 'model', parts: [] },
    ];
    const result = ensureToolResultPairing(messages);
    expect(result).toEqual(messages);
  });
});

// 【補足】acceptSpeculation() の検証。ユーザーが候補を採用したとき、先行実行の履歴を順に llmClient.addHistory() で
// メイン会話へ追加し、さらに markToolResultsInjected() で「このツール結果は既に通知済み」と印を付けること。
// LlmClient は必要な 2 メソッドだけを持つ偽オブジェクトで代用している（overlayFs: null なのでファイル反映は無し）。
describe('acceptSpeculation', () => {
  it('marks the replayed messages as already injected', async () => {
    const messages: Content[] = [
      content('model', fnCall('read_file', {}, 'call-1')),
      content('user', fnResponse('read_file', { output: 'x' }, 'call-1')),
      modelText('done'),
    ];
    const state = {
      id: 'spec-1',
      status: 'running',
      suggestion: '',
      overlayFs: null,
      abortController: null,
      messages,
      startTime: Date.now(),
      toolUseCount: 1,
    } as SpeculationState;
    const addHistory = vi.fn<(entry: Content) => Promise<void>>(async () => {});
    const markToolResultsInjected =
      vi.fn<(entries: readonly Content[]) => void>();

    const result = await acceptSpeculation(state, {
      addHistory,
      markToolResultsInjected,
    } as unknown as LlmClient);

    expect(result.messages).toEqual(messages);
    expect(addHistory.mock.calls.map(([entry]) => entry)).toEqual(messages);
    // The forked chat already reported these results, so the main chat must
    // not emit their injection events a second time.
    //
    // 日本語
    // 分岐したチャットがすでに結果を通知したので、メインのチャットから
    // 結果を挿入するイベントを重ねて送信しないことを確認します。
    expect(markToolResultsInjected).toHaveBeenCalledWith(result.messages);
  });
});

// 【補足】unifiedAgentLoop 設定のオン/オフで、1 回のモデルラウンドの結果が一致することを検証する（パリティテスト）。
//   - オフ: speculation.ts 内で生のストリームチャンクを直接解析する従来経路
//   - オン: 共有エージェントループ（core/agent-loop.ts の runModelRound + Turn）を使う経路
// runScenario() は同じラウンド列を両経路で実行し、履歴・ツール実行回数などのスナップショットを返すヘルパー。
// 新しい共有ループへ移行しても先行実行の挙動が変わらないことを保証するためのテスト群。
describe('speculation model round on the shared agent loop', () => {
  // Each scenario is the model's rounds as raw chunk parts; the mock exposes
  // them as a real response does (functionCalls derived from the parts).
  //
  // 日本語
  // 各ケースは、モデルのラウンドを生のチャンクの parts で表しています。
  // モックも実際の応答と同様に parts から functionCalls を取り出します。
  async function runScenario(
    unified: boolean,
    rounds: Array<{ parts: Part[] }>,
  ) {
    forkedAgentMocks.sendMessageStream.mockReset();
    forkedAgentMocks.runForkedAgent.mockResolvedValue({
      jsonResult: { suggestion: '' },
    });
    const execute = vi.fn().mockResolvedValue({
      llmContent: 'file contents',
      returnDisplay: 'file contents',
    });
    const toolRegistry = {
      isPermissionDeferred: vi.fn().mockReturnValue(false),
      ensureTool: vi.fn().mockResolvedValue({
        build: vi.fn().mockReturnValue({
          params: { path: 'a.ts' },
          execute,
        }),
      }),
    };
    const config = {
      getApprovalMode: vi.fn().mockReturnValue(ApprovalMode.DEFAULT),
      getCwd: vi.fn().mockReturnValue(process.cwd()),
      getFastModel: vi.fn().mockReturnValue(undefined),
      getSessionId: vi.fn().mockReturnValue('spec-session'),
      getTargetDir: vi.fn().mockReturnValue('/spec/cwd'),
      getToolRegistry: vi.fn().mockReturnValue(toolRegistry),
      isUnifiedAgentLoopEnabled: vi.fn().mockReturnValue(unified),
    } as unknown as Config;
    forkedAgentMocks.sendMessageStream.mockImplementation(async function* () {
      const round = forkedAgentMocks.sendMessageStream.mock.calls.length;
      const chunk = rounds[round - 1];
      if (!chunk) return;
      yield responseChunk(chunk.parts);
    });

    const state = await startSpeculation(config, 'read a.ts');
    await vi.waitFor(() => expect(state.status).toBe('completed'));
    const snapshot = {
      messages: state.messages,
      status: state.status,
      toolUseCount: state.toolUseCount,
      executeCalls: execute.mock.calls.length,
    };
    await abortSpeculation(state);
    return snapshot;
  }

  const call = (id: string) => ({
    parts: [fnCall('read_file', { path: 'a.ts' }, id)],
  });
  const text = (value: string) => ({ parts: [{ text: value }] });

  // 【補足】4 つの典型シナリオ（テキストのみ、ツール 1 回、ツール 2 回の順序維持、思考 part の除外）で、
  // オフ経路の結果を絶対値で確認したうえで、オン経路の結果がオフ経路と完全一致することを確認する。
  it.each([
    {
      name: 'text-only completion',
      rounds: [text('done')],
      expectedExecuteCalls: 0,
    },
    {
      name: 'one tool call then completion',
      rounds: [call('call-parity'), text('done')],
      expectedExecuteCalls: 1,
    },
    {
      name: 'two tool calls keep their order',
      rounds: [
        {
          parts: [
            fnCall('read_file', { path: 'a.ts' }, 'call-1'),
            fnCall('read_file', { path: 'b.ts' }, 'call-2'),
          ],
        },
        text('done'),
      ],
      expectedExecuteCalls: 2,
    },
    {
      name: 'a thought part is dropped',
      rounds: [
        { parts: [{ text: 'reasoning', thought: true }, { text: 'done' }] },
      ],
      expectedExecuteCalls: 0,
    },
  ])(
    'matches the raw-chunk round: $name',
    async ({ rounds, expectedExecuteCalls }) => {
      const off = await runScenario(false, rounds);
      const on = await runScenario(true, rounds);
      expect(off.status).toBe('completed');
      // Absolute anchors: parity alone would also pass if both arms ran nothing.
      //
      // 日本語
      // 絶対的な期待値を置きます。両経路で何も実行されなくても、一致を確認するだけのテストなら通ってしまいます。
      expect(off.executeCalls).toBe(expectedExecuteCalls);
      expect(off.toolUseCount).toBe(expectedExecuteCalls);
      expect(on.executeCalls).toBe(off.executeCalls);
      expect(on.toolUseCount).toBe(off.toolUseCount);
      expect(on.messages).toEqual(off.messages);
    },
  );

  // 【補足】パリティテストが「両方とも旧経路を通っていた」せいで偶然通る、という事態を防ぐための確認。
  // 設定オンのときだけ agentLoop.runModelRound が呼ばれる（＝本当に分岐している）ことを spyOn で確かめる。
  it('runs the shared round only with the setting on (branch marker)', async () => {
    const spy = vi.spyOn(agentLoop, 'runModelRound');
    try {
      await runScenario(true, [text('done')]);
      expect(spy).toHaveBeenCalled();
      spy.mockClear();
      await runScenario(false, [text('done')]);
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });
});

describe('speculation partial-batch boundary hand-back', () => {
  // A batch that bails mid-way keeps the executed responses and strips the
  // unexecuted calls from the model message by order, not by name. Both arms
  // must hand back the same partial history (the coverage item #17324 names).
  //
  // 日本語
  // 途中で中断したバッチは、実行済みの応答を保持し、
  // 未実行の呼び出しを、名前ではなく順序に基づいてモデルメッセージから除きます。
  // 両方の経路が同じ部分履歴を返す必要があります。#17324 で指定された検証項目です。
  // 【補足】runPartialBatch() は 1 回目のラウンドで複数のツール呼び出しを返し、2 件目で境界（boundary）に
  // 当たる状況を作るヘルパー。expectPartialHandBack() は次の「部分的な引き渡し」の形を検証する:
  //   messages = [ユーザーの候補文, 実行済み 1 件だけ残したモデルメッセージ（テキストは保持）, その 1 件の結果]
  type Scenario = {
    parts: Part[];
    isPermissionDeferred?: (name: string) => boolean;
    guard?: ToolInvocationGuard;
  };

  async function runPartialBatch(unified: boolean, scenario: Scenario) {
    forkedAgentMocks.sendMessageStream.mockReset();
    forkedAgentMocks.runForkedAgent.mockResolvedValue({
      jsonResult: { suggestion: '' },
    });
    const execute = vi.fn().mockResolvedValue({
      llmContent: 'file contents',
      returnDisplay: 'file contents',
    });
    const toolRegistry = {
      isPermissionDeferred: vi.fn(
        scenario.isPermissionDeferred ?? (() => false),
      ),
      ensureTool: vi.fn().mockResolvedValue({
        build: vi.fn().mockReturnValue({ params: { path: 'a.ts' }, execute }),
      }),
    };
    const config = {
      getApprovalMode: vi.fn().mockReturnValue(ApprovalMode.DEFAULT),
      getCwd: vi.fn().mockReturnValue(process.cwd()),
      getFastModel: vi.fn().mockReturnValue(undefined),
      getSessionId: vi.fn().mockReturnValue('spec-session'),
      getTargetDir: vi.fn().mockReturnValue('/spec/cwd'),
      getToolRegistry: vi.fn().mockReturnValue(toolRegistry),
      isUnifiedAgentLoopEnabled: vi.fn().mockReturnValue(unified),
      getToolInvocationGuard: vi.fn().mockReturnValue(scenario.guard),
    } as unknown as Config;
    forkedAgentMocks.sendMessageStream.mockImplementation(async function* () {
      if (forkedAgentMocks.sendMessageStream.mock.calls.length === 1) {
        yield responseChunk(scenario.parts);
      }
    });

    const sharedRound = vi.spyOn(agentLoop, 'runModelRound');
    const state = await startSpeculation(config, 'read a.ts');
    await vi.waitFor(() => expect(state.status).toBe('boundary'));
    const snapshot = {
      messages: state.messages,
      boundaryDetail: state.boundary?.detail,
      executeCalls: execute.mock.calls.length,
      sharedRoundCalls: sharedRound.mock.calls.length,
    };
    sharedRound.mockRestore();
    await abortSpeculation(state);
    return snapshot;
  }

  function expectPartialHandBack(
    snapshot: Awaited<ReturnType<typeof runPartialBatch>>,
    kept: { callId: string; text?: string },
  ) {
    expect(snapshot.boundaryDetail).toBe('speculation_boundary');
    expect(snapshot.executeCalls).toBe(1);
    expect(snapshot.messages).toHaveLength(3);
    const modelMessage = snapshot.messages[1];
    expect(modelMessage.role).toBe('model');
    const keptCalls = (modelMessage.parts ?? []).filter((p) => p.functionCall);
    expect(keptCalls).toHaveLength(1);
    expect(keptCalls[0].functionCall?.id).toBe(kept.callId);
    const keptTexts = (modelMessage.parts ?? [])
      .filter((p) => p.text !== undefined)
      .map((p) => p.text);
    expect(keptTexts).toEqual(kept.text === undefined ? [] : [kept.text]);
    const resultMessage = snapshot.messages[2];
    expect(resultMessage.role).toBe('user');
    expect(resultMessage.parts).toHaveLength(1);
    expect(resultMessage.parts?.[0].functionResponse).toMatchObject({
      id: kept.callId,
      name: 'read_file',
    });
  }

  // 【補足】2 つのシナリオ:
  //   1. 2 件目（write_file）が権限確認待ち（permission-deferred）→ 1 件目だけ実行して停止。
  //   2. 同名ツール（read_file）2 件のうち 2 件目をガードが拒否 → 名前ではなく「順序」で 1 件目を残すこと
  //      （名前で照合すると同名の 2 件を区別できないため）。
  // `make` を関数にしているのは、オン/オフ各回で新しいモック（ガードの呼び出し回数など）を使うため。
  const scenarios: Array<{
    name: string;
    make: () => Scenario;
    kept: { callId: string; text?: string };
  }> = [
    {
      name: 'a permission-deferred second call bails after the first executes',
      make: () => ({
        parts: [
          { text: 'Reading both files.' },
          fnCall('read_file', { path: 'a.ts' }, 'call-kept'),
          fnCall('write_file', { path: 'b.ts' }, 'call-stripped'),
        ],
        isPermissionDeferred: (name) => name === 'write_file',
      }),
      kept: { callId: 'call-kept', text: 'Reading both files.' },
    },
    {
      name: 'a guard denial on the second same-named call keeps the first by order',
      make: () => ({
        parts: [
          fnCall('read_file', { path: 'a.ts' }, 'call-dup-1'),
          fnCall('read_file', { path: 'b.ts' }, 'call-dup-2'),
        ],
        guard: vi
          .fn<ToolInvocationGuard>()
          .mockResolvedValueOnce({ allowed: true })
          .mockResolvedValue({
            allowed: false,
            reason: 'host policy denied',
          }),
      }),
      kept: { callId: 'call-dup-1' },
    },
  ];

  it.each(scenarios)(
    'hands back the partial batch: $name',
    async ({ make, kept }) => {
      const off = await runPartialBatch(false, make());
      expect(off.sharedRoundCalls).toBe(0);
      expectPartialHandBack(off, kept);

      const on = await runPartialBatch(true, make());
      expect(on.sharedRoundCalls).toBeGreaterThan(0);
      expectPartialHandBack(on, kept);
      expect(on.messages).toEqual(off.messages);
    },
  );
});

// 【補足】共有ラウンド（unifiedAgentLoop オン）と生チャンクのラウンド（オフ）で、意図的に挙動が「異なる」点も含めた
// イベント処理の意味論を検証する。runEventRound() は、1 回目の sendMessageStream で任意のイベント列（チャンク、
// retry、model_fallback 等）を流す、または例外を投げるヘルパー。送信されたリクエスト（message・abortSignal・
// promptId）とオーバーレイの cleanup 回数もスナップショットとして返す。
// 主な違い: 共有ラウンドは retry/fallback で途中までの出力を破棄し、ID の無い呼び出しに ID を補い、
// 同一チャンク内のテキストを連結する。生チャンクのラウンドはチャンク以外のイベントを無視する。
describe('speculation shared-round event semantics', () => {
  const chunk = responseChunk;

  async function runEventRound(
    unified: boolean,
    events: Array<Record<string, unknown>>,
    throws?: Error,
  ) {
    forkedAgentMocks.sendMessageStream.mockReset();
    forkedAgentMocks.runForkedAgent.mockResolvedValue({
      jsonResult: { suggestion: '' },
    });
    const execute = vi.fn().mockResolvedValue({
      llmContent: 'file contents',
      returnDisplay: 'file contents',
    });
    const toolRegistry = {
      isPermissionDeferred: vi.fn().mockReturnValue(false),
      ensureTool: vi.fn().mockResolvedValue({
        build: vi.fn().mockReturnValue({ params: { path: 'a.ts' }, execute }),
      }),
    };
    const config = {
      getApprovalMode: vi.fn().mockReturnValue(ApprovalMode.DEFAULT),
      getCwd: vi.fn().mockReturnValue(process.cwd()),
      getFastModel: vi.fn().mockReturnValue(undefined),
      getSessionId: vi.fn().mockReturnValue('spec-session'),
      getTargetDir: vi.fn().mockReturnValue('/spec/cwd'),
      getToolRegistry: vi.fn().mockReturnValue(toolRegistry),
      isUnifiedAgentLoopEnabled: vi.fn().mockReturnValue(unified),
    } as unknown as Config;
    forkedAgentMocks.sendMessageStream.mockImplementation(async function* () {
      if (forkedAgentMocks.sendMessageStream.mock.calls.length !== 1) return;
      if (throws) throw throws;
      for (const event of events) yield event;
    });

    const cleanupSpy = vi.spyOn(OverlayFs.prototype, 'cleanup');
    const state = await startSpeculation(config, 'read a.ts');
    await vi.waitFor(() =>
      expect(['completed', 'aborted', 'boundary']).toContain(state.status),
    );
    const snapshot = {
      messages: state.messages,
      status: state.status,
      toolUseCount: state.toolUseCount,
      requests: forkedAgentMocks.sendMessageStream.mock.calls.map((call) => ({
        message: call[1]?.message as Part[] | undefined,
        abortSignal: call[1]?.config?.abortSignal as AbortSignal | undefined,
        promptId: call[2] as string | undefined,
      })),
      stateSignal: state.abortController?.signal,
      // Captured before abortSpeculation, which cleans up unconditionally.
      //
      // 日本語
      // abortSpeculation は無条件で後片付けするため、実行前に値を取得します。
      overlayCleanups: cleanupSpy.mock.calls.length,
    };
    cleanupSpy.mockRestore();
    await abortSpeculation(state);
    return snapshot;
  }

  const modelTexts = (messages: Content[]) =>
    (messages.find((m) => m.role === 'model')?.parts ?? [])
      .filter((p) => p.text !== undefined)
      .map((p) => p.text);

  // 【補足】「続きから」の再試行（isContinuation: true）では、それまでに届いたテキストを捨てずに追記すること。
  it('a continuation retry keeps the text it appends to', async () => {
    const on = await runEventRound(true, [
      chunk([{ text: 'The answer is ' }]),
      { type: 'retry', isContinuation: true },
      chunk([{ text: '42.' }]),
    ]);
    expect(on.status).toBe('completed');
    expect(modelTexts(on.messages)).toEqual(['The answer is ', '42.']);
  });

  // 【補足】最初からやり直す再試行・フラグ無しの再試行・モデルのフォールバックでは、共有ラウンドは打ち切った試行の
  // テキスト（'abandoned'）を破棄するが、生チャンクのラウンドは両方残す（既知の差異として固定している）。
  it.each([
    { name: 'a fresh retry', event: { type: 'retry', isContinuation: false } },
    { name: 'an un-flagged retry', event: { type: 'retry' } },
    {
      name: 'a model fallback',
      event: {
        type: 'model_fallback',
        info: {
          fromModel: 'm1',
          toModel: 'm2',
          statusCode: 429,
          fallbackIndex: 1,
        },
      },
    },
  ])(
    '$name drops the abandoned text on the shared round, keeps it on the raw round',
    async ({ event }) => {
      const events = [
        chunk([{ text: 'abandoned' }]),
        event,
        chunk([{ text: 'kept' }]),
      ];
      const on = await runEventRound(true, events);
      expect(on.status).toBe('completed');
      expect(modelTexts(on.messages)).toEqual(['kept']);
      // The raw round skips non-chunk events, so it keeps both halves.
      //
      // 日本語
      // 生のチャンクを扱うラウンドはチャンク以外のイベントを飛ばすので、両方の断片が残ります。
      const off = await runEventRound(false, events);
      expect(off.status).toBe('completed');
      expect(modelTexts(off.messages)).toEqual(['abandoned', 'kept']);
    },
  );

  // 【補足】リクエスト自体が失敗（例: 429 クォータ超過）した場合、どちらの経路でも status が 'aborted' になり、
  // startSpeculation の catch でオーバーレイが後片付けされること。共有ラウンドでは throwErrors: true により
  // 失敗が reject として伝わるため、「空のラウンド＝completed」と誤判定されない。
  it('a failed request aborts and cleans the overlay on both paths', async () => {
    const off = await runEventRound(
      false,
      [],
      new Error('429 quota exhausted'),
    );
    const on = await runEventRound(true, [], new Error('429 quota exhausted'));
    expect(off.status).toBe('aborted');
    expect(on.status).toBe('aborted');
    // The catch's cleanup ran before abortSpeculation's unconditional one.
    //
    // 日本語
    // catch 内の後片付けは、abortSpeculation の無条件の後片付けより先に実行されました。
    expect(off.overlayCleanups).toBeGreaterThanOrEqual(1);
    expect(on.overlayCleanups).toBeGreaterThanOrEqual(1);
  });

  // 【補足】名前の無い functionCall は捨てられ、ツールゲートにも渡らない（toolUseCount が 0）こと。
  // 共有ラウンドの Turn は名前の欠落を 'undefined_tool_name' で補うため、本体側で生の名前を確認して除外している。
  it('a name-less function call is dropped, not sent to the gate', async () => {
    const off = await runEventRound(false, [
      chunk([{ functionCall: { args: { path: 'a.ts' } } }]),
    ]);
    const on = await runEventRound(true, [
      chunk([{ functionCall: { args: { path: 'a.ts' } } }]),
    ]);
    expect(off.status).toBe('completed');
    expect(on.status).toBe('completed');
    expect(on.toolUseCount).toBe(0);
  });

  const modelCalls = (messages: Content[]) =>
    (messages.find((m) => m.role === 'model')?.parts ?? [])
      .filter((p) => p.functionCall)
      .map((p) => p.functionCall!);
  const responseIds = (messages: Content[]) =>
    messages
      .filter((m) => m.role === 'user')
      .flatMap((m) => m.parts ?? [])
      .filter((p) => p.functionResponse)
      .map((p) => p.functionResponse!.id);

  // 【補足】両経路とも、1 回目のリクエストで候補文（'read a.ts'）を、2 回目でツール結果（functionResponse）を送り、
  // どちらも promptId 'speculation' であること。2 回目に元の候補文を再送していないことも確認する。
  it('the rounds send the suggestion then the tool results, under the speculation prompt id', async () => {
    const off = await runEventRound(false, [
      chunk([fnCall('read_file', { path: 'a.ts' }, 'call-req')]),
    ]);
    const on = await runEventRound(true, [
      chunk([fnCall('read_file', { path: 'a.ts' }, 'call-req')]),
    ]);
    for (const arm of [off, on]) {
      expect(arm.requests.length).toBeGreaterThanOrEqual(2);
      expect(arm.requests[0].promptId).toBe('speculation');
      expect(arm.requests[1].promptId).toBe('speculation');
      // Round 1 carries the suggestion's parts.
      //
      // 日本語
      // ラウンド1には候補の parts が入ります。
      expect(arm.requests[0].message?.some((p) => p.text === 'read a.ts')).toBe(
        true,
      );
      // Round 2 carries the call's functionResponse, not the original prompt.
      //
      // 日本語
      // ラウンド2には元のプロンプトではなく、呼び出しの functionResponse が入ります。
      expect(arm.requests[1].message?.some((p) => p.functionResponse)).toBe(
        true,
      );
      expect(arm.requests[1].message?.some((p) => p.text === 'read a.ts')).toBe(
        false,
      );
    }
  });

  // 【補足】共有ラウンドではリクエストの config.abortSignal に先行実行全体の中断シグナル（state.abortController.signal）
  // そのものが渡り、abortSpeculation でリクエストも中断できること。生チャンクのラウンドはシグナルを渡さない。
  it('the shared round sends the run abort signal in the request', async () => {
    const on = await runEventRound(true, [chunk([{ text: 'done' }])]);
    expect(on.requests[0].abortSignal).toBe(on.stateSignal);
    // abortSpeculation ran, so the very signal the request carries is aborted.
    //
    // 日本語
    // abortSpeculation が実行されたので、リクエストに渡されたシグナルそのものが中断済みです。
    expect(on.requests[0].abortSignal?.aborted).toBe(true);
    const off = await runEventRound(false, [chunk([{ text: 'done' }])]);
    expect(off.requests[0].abortSignal).toBeUndefined();
  });

  // 【補足】ID の無いツール呼び出しは、共有ラウンドでは生成された ID が付き、その ID が結果にも引き継がれる。
  // 生チャンクのラウンドでは呼び出しにも結果にも ID が付かない（既知の差異）。
  it('an id-less named call gains a generated id on the shared round, none on the raw round', async () => {
    const events = [
      chunk([{ functionCall: { name: 'read_file', args: { path: 'a.ts' } } }]),
    ];
    const on = await runEventRound(true, events);
    expect(on.status).toBe('completed');
    const calls = modelCalls(on.messages);
    expect(calls).toHaveLength(1);
    expect(calls[0].id).toBeTruthy();
    expect(responseIds(on.messages)).toEqual([calls[0].id]);
    // The raw round keeps no id on the call or its response.
    //
    // 日本語
    // 生のチャンクを扱うラウンドは、呼び出しにも応答にも id を保持しません。
    const off = await runEventRound(false, events);
    expect(off.status).toBe('completed');
    expect(modelCalls(off.messages)[0].id).toBeUndefined();
    expect(responseIds(off.messages)).toEqual([undefined]);
  });

  // 【補足】1 つのチャンク内の複数テキスト part は、共有ラウンドでは 1 つに連結され、生チャンクのラウンドでは別々に残る。
  it('a chunk with two text parts becomes one text part on the shared round', async () => {
    const on = await runEventRound(true, [
      chunk([{ text: 'a' }, { text: 'b' }]),
    ]);
    expect(on.status).toBe('completed');
    expect(modelTexts(on.messages)).toEqual(['ab']);
    // The raw round keeps one part per streamed text part.
    //
    // 日本語
    // 生のチャンクを扱うラウンドは、ストリームで届くテキストの断片ごとに1つの part を保持します。
    const off = await runEventRound(false, [
      chunk([{ text: 'a' }, { text: 'b' }]),
    ]);
    expect(modelTexts(off.messages)).toEqual(['a', 'b']);
  });

  // 【補足】モデルの思考（thought: true）の part は、どちらの経路でもモデルメッセージ（＝後でメイン会話に入る履歴）に入らないこと。
  it('a thought part never reaches the model message on either round', async () => {
    const events = [
      chunk([{ text: 'reasoning', thought: true }, { text: 'done' }]),
    ];
    const on = await runEventRound(true, events);
    expect(on.status).toBe('completed');
    expect(modelTexts(on.messages)).toEqual(['done']);
    const off = await runEventRound(false, events);
    expect(modelTexts(off.messages)).toEqual(['done']);
  });

  // 【補足】やり直し系のイベントでは、テキストだけでなく打ち切った試行のツール呼び出しも破棄されること（共有ラウンド）。
  // 破棄された呼び出しは実行もされない（toolUseCount が 1）。生チャンクのラウンドは両方を実行する（toolUseCount が 2）。
  it.each([
    { name: 'a fresh retry', event: { type: 'retry', isContinuation: false } },
    { name: 'an un-flagged retry', event: { type: 'retry' } },
    {
      name: 'a model fallback',
      event: {
        type: 'model_fallback',
        info: {
          fromModel: 'm1',
          toModel: 'm2',
          statusCode: 429,
          fallbackIndex: 1,
        },
      },
    },
  ])('$name drops an abandoned call, not only text', async ({ event }) => {
    const events = [
      chunk([fnCall('read_file', { path: 'a.ts' }, 'call-abandoned')]),
      event,
      chunk([fnCall('read_file', { path: 'b.ts' }, 'call-kept')]),
    ];
    const on = await runEventRound(true, events);
    expect(on.status).toBe('completed');
    expect(modelCalls(on.messages).map((c) => c.id)).toEqual(['call-kept']);
    expect(on.toolUseCount).toBe(1);
    expect(responseIds(on.messages)).toEqual(['call-kept']);
    // The raw round skips non-chunk events, so it keeps both calls.
    //
    // 日本語
    // 生のチャンクを扱うラウンドはチャンク以外のイベントを飛ばすので、両方の呼び出しが残ります。
    const off = await runEventRound(false, events);
    expect(off.status).toBe('completed');
    expect(modelCalls(off.messages).map((c) => c.id)).toEqual([
      'call-abandoned',
      'call-kept',
    ]);
    expect(off.toolUseCount).toBe(2);
  });
});
