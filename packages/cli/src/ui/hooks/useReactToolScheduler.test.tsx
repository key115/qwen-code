/**
 * @license
 * Copyright 2025 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

import * as interactiveMods from '../../services/interactive-mod-session.js';
import { InteractiveModToolScheduler } from '../../services/interactive-mod-tool-scheduler.js';
import { getToolCallRuntime } from '@qwen-code/qwen-code-core/code-mode/tool-call-runtime.js';
import { getHookExecutionOwner } from '@qwen-code/qwen-code-core/hooks/hook-execution-context.js';
import * as loggers from '@qwen-code/qwen-code-core/telemetry/loggers.js';
import { ToolRegistry } from '@qwen-code/qwen-code-core/tools/tool-registry.js';
import { act, renderHook, waitFor } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';
import type { InteractiveToolCall } from '../../services/interactive-mod-tool-scheduler.js';
import type { Part } from '@google/genai';
import type { Config, ToolResult } from '@qwen-code/qwen-code-core';
import {
  ApprovalMode,
  CoreToolScheduler,
  makeFakeConfig,
  MockTool,
} from '@qwen-code/qwen-code-core';
import {
  mapToDisplay,
  type TrackedToolCall,
  useReactToolScheduler,
} from './useReactToolScheduler.js';
import { MAX_INLINE_IMAGES_PER_ITEM } from '../utils/inline-image-parts.js';

// 【補足】このファイルの役割: ./useReactToolScheduler.ts のテスト。対象は 2 つ。
//   - mapToDisplay(): ツール呼び出しの内部状態（TrackedToolCall）を、履歴に表示する
//     HistoryItemToolGroup に変換する純粋関数。表示名・説明・引数・詳細表示・画像の扱いを検証する。
//   - useReactToolScheduler(): core の CoreToolScheduler を React の state に結び付けるフック
//     （呼び出し元は ./use-llm-stream.ts）。キュー内キャンセル、バッチの直列実行、
//     セッション切り替え後に遅れて届く結果の扱い、ツールレジストリの遅延取得などを検証する。
// 【補足】フックの戻り値はタプルで、result.current[0] が表示用ツール呼び出し一覧、
// result.current[1] が schedule 関数（ツール呼び出しを実行キューに積む）。
// schedule の引数は (request, signal, modelOverride, onBatchComplete, abandoned) の順。

// Build a minimal successful tracked tool call with the fields mapToDisplay's
// success branch reads. `displayName` drives the collapsible gate.
// mapToDisplay の成功分岐が読むフィールドだけを持つ、最小限の完了済みツール呼び出しを組み立てる。
// `displayName` によって「折りたたみ可能なツールか」の判定が決まる。
// 【補足】responseMedia を渡すと functionResponse.parts に画像などのメディアを入れる（画像抽出テスト用）。
const makeCompleted = (
  status: 'success' | 'error' | 'cancelled',
  displayName: string,
  responseMedia: Part[] = [],
): TrackedToolCall =>
  ({
    status,
    request: { callId: 'call-1', name: 'read_file', args: {} },
    tool: { displayName, isOutputMarkdown: false },
    invocation: { getDescription: () => 'reading' },
    response: {
      resultDisplay: 'Read 1 file',
      responseParts: [
        {
          functionResponse: {
            id: 'call-1',
            name: 'read_file',
            response: { output: 'FULL FILE CONTENT' },
            ...(responseMedia.length > 0 ? { parts: responseMedia } : {}),
          },
        },
      ],
    },
  }) as unknown as TrackedToolCall;

const makeSuccess = (
  displayName: string,
  responseMedia: Part[] = [],
): TrackedToolCall => makeCompleted('success', displayName, responseMedia);

// 【補足】Advisor ツールが利用上限などでエラーになっても、表示に「どのモデルだったか（description）」と
// 失敗メッセージ（resultDisplay）が残ることを確認する。比較として、通常ツールのエラー時は
// description が引数の JSON 文字列（ここでは '{}'）になることも検証している。
describe('mapToDisplay — Advisor errors', () => {
  it('retains the advisor model and failure result after the usage limit', () => {
    const call = {
      status: 'error',
      request: { callId: 'advisor-1', name: 'advisor', args: {} },
      tool: { displayName: 'Advisor', isOutputMarkdown: true },
      invocation: { getDescription: () => 'advisor-model' },
      response: {
        resultDisplay: 'Advisor usage limit reached',
        responseParts: [],
      },
    } as unknown as TrackedToolCall;

    expect(mapToDisplay(call).tools[0]).toMatchObject({
      name: 'Advisor',
      description: 'advisor-model',
      resultDisplay: 'Advisor usage limit reached',
    });
    expect(
      mapToDisplay(makeCompleted('error', 'Read File')).tools[0].description,
    ).toBe('{}');
  });
});

// 【補足】設定 ui.showToolCallArgs が有効なとき UI は生の引数を表示するので、
// mapToDisplay が成功・エラーどちらの分岐でも args をそのまま表示オブジェクトに渡すことを確認する。
describe('mapToDisplay — raw args (ui.showToolCallArgs)', () => {
  it('carries the request args through to the display object', () => {
    const call = {
      status: 'success',
      request: {
        callId: 'call-1',
        name: 'edit',
        args: { file_path: 'a.ts', old_string: 'x', new_string: 'y' },
      },
      tool: { displayName: 'Edit', isOutputMarkdown: false },
      invocation: { getDescription: () => 'a.ts' },
      response: { resultDisplay: 'ok', responseParts: [] },
    } as unknown as TrackedToolCall;

    // `description` summarizes the args away (Edit shows only the filename);
    // the raw args are what the setting renders instead.
    // `description` は引数を要約してしまう（Edit ならファイル名だけ）。この設定では代わりに生の引数を表示する。
    expect(mapToDisplay(call).tools[0].args).toEqual({
      file_path: 'a.ts',
      old_string: 'x',
      new_string: 'y',
    });
  });

  it('carries args through the error branch too', () => {
    const call = {
      status: 'error',
      request: { callId: 'call-2', name: 'broken', args: { a: 1 } },
      response: { resultDisplay: 'boom', responseParts: [] },
    } as unknown as TrackedToolCall;

    expect(mapToDisplay(call).tools[0].args).toEqual({ a: 1 });
  });
});

// 【補足】detailedDisplay は Ctrl+O で開くトランスクリプト表示用の「全文」。
// 読み取り・検索・一覧系ツールのように結果を折りたたんで表示するツールにだけ用意する。
// あわせて、ツール結果に含まれるインライン画像の抽出と、表示枚数の上限も検証する。
describe('mapToDisplay — detailedDisplay (§4.9 live path)', () => {
  it('extracts detailedDisplay for a collapsible (read/search/list) tool', () => {
    const group = mapToDisplay(makeSuccess('Read File'));
    const tool = group.tools[0];
    // Summary stays the compact resultDisplay; full detail is derived from the
    // persisted functionResponse for the Ctrl+O transcript.
    // 要約表示はコンパクトな resultDisplay のまま。全文は、Ctrl+O のトランスクリプト用に
    // 保存済みの functionResponse から取り出す。
    expect(tool.resultDisplay).toBe('Read 1 file');
    expect(tool.detailedDisplay).toBe('FULL FILE CONTENT');
  });

  it('leaves detailedDisplay undefined for a non-collapsible tool', () => {
    // 'Edit' → 'edit' category → not collapsible, so the extraction is skipped
    // (the transcript never reads it for edit/write/command/agent tools).
    // 'Edit' → 'edit' カテゴリ → 折りたたみ対象外なので、抽出はスキップされる
    // （edit/write/command/agent 系ツールではトランスクリプトがこの値を読まないため）。
    const group = mapToDisplay(makeSuccess('Edit'));
    expect(group.tools[0].detailedDisplay).toBeUndefined();
  });

  // 【補足】it.each は同じテストを引数を変えて繰り返す（JUnit の @ParameterizedTest に相当）。
  // 完了状態がどれでも、functionResponse.parts 内のインライン画像が images に取り出されることを確認する。
  // `as const` で配列要素をリテラル型（'success' など）に固定し、status の型に合わせている。
  it.each(['success', 'error', 'cancelled'] as const)(
    'extracts nested inline images from %s tool response parts',
    (status) => {
      const group = mapToDisplay(
        makeCompleted(status, 'Read File', [
          {
            inlineData: {
              data: 'dG9vbC1pbWFnZQ==',
              mimeType: 'image/png',
              displayName: 'result.png',
            },
          },
        ]),
      );

      expect(group.tools[0].images).toEqual([
        {
          data: 'dG9vbC1pbWFnZQ==',
          mimeType: 'image/png',
        },
      ]);
    },
  );

  // 【補足】画像が上限（MAX_INLINE_IMAGES_PER_ITEM）を超えたら先頭から上限枚数だけ残し、
  // 省略した枚数を omittedImageCount に入れる。端末表示が画像で埋まるのを防ぐための仕様。
  it('caps tool images and reports the overflow count', () => {
    const images = Array.from(
      { length: MAX_INLINE_IMAGES_PER_ITEM + 2 },
      (_, index) => ({
        inlineData: {
          data: Buffer.from(`tool-image-${index}`).toString('base64'),
          mimeType: 'image/png',
        },
      }),
    );

    const tool = mapToDisplay(makeCompleted('success', 'Read File', images))
      .tools[0];

    expect(tool.images).toEqual(
      images
        .slice(0, MAX_INLINE_IMAGES_PER_ITEM)
        .map((part) => part.inlineData),
    );
    expect(tool.omittedImageCount).toBe(2);
  });
});

describe('useReactToolScheduler', () => {
  // 【補足】schedule() は呼び出し側が await しない「投げっぱなし（fire-and-forget）」の呼び出し。
  // CoreToolScheduler.schedule がキュー待ち中のキャンセルで reject しても、未処理の Promise 拒否にせず、
  // そのツールを「cancelled / not_started（未実行）」として onComplete に報告することを確認する。
  // 報告しないと、LLM 側がツール結果を待ち続けて会話が止まってしまう。
  it('handles a queued tool cancellation at the fire-and-forget boundary', async () => {
    const scheduleSpy = vi
      .spyOn(CoreToolScheduler.prototype, 'schedule')
      .mockRejectedValueOnce(new Error('Tool call cancelled while in queue.'));
    const abortController = new AbortController();
    abortController.abort();
    const onComplete = vi.fn();

    const { result } = renderHook(() =>
      useReactToolScheduler(
        onComplete,
        { getToolRegistry: () => ({}) } as unknown as Config,
        () => undefined,
        vi.fn(),
      ),
    );

    act(() => {
      result.current[1](
        {
          callId: 'queued-call',
          name: 'read_file',
          args: {},
          isClientInitiated: false,
          prompt_id: 'queued-prompt',
        },
        abortController.signal,
      );
    });
    // 【補足】reject の後処理はマイクロタスクで走るので、1 回分待ってから検証する。
    await act(async () => {
      await Promise.resolve();
    });

    expect(scheduleSpy).toHaveBeenCalledOnce();
    expect(onComplete).toHaveBeenCalledOnce();
    expect(onComplete).toHaveBeenCalledWith([
      expect.objectContaining({
        status: 'cancelled',
        request: expect.objectContaining({ callId: 'queued-call' }),
        response: expect.objectContaining({
          error: undefined,
          errorType: undefined,
          executionStatus: 'not_started',
        }),
      }),
    ]);
    scheduleSpy.mockRestore();
  });

  it.each([
    { abandon: false, outcome: 'settles' },
    { abandon: true, outcome: 'is abandoned' },
  ])('drains queued tools when a batch $outcome', async ({ abandon }) => {
    // 【補足】同時に 1 バッチずつしか実行しない前提で、後から積まれたツールがキューで待ち、
    // 先のバッチが「正常に終わった」または「放棄された（abandon）」ときに続けて実行されることを検証する。
    // 手順:
    //   1. call-1（first）を実行し、resolveFirst を呼ぶまで終わらないようにしておく。
    //   2. rerender でコールバック（onComplete）を新しい関数に差し替える
    //      （use-llm-stream はレンダーごとに新しいコールバックを渡すため、その状況を再現）。
    //   3. call-2（second）を積む。まだ first 実行中なので execute は 1 回のまま（並行実行されない）。
    //   4. first を完了させる、または中断して放棄する。
    //   5. call-2 が実行され、最新の onComplete だけに結果が届くことを確認する
    //      （古い firstOnComplete には何も届かない）。放棄した場合 call-1 の結果は報告されない。
    let resolveFirst: ((result: ToolResult) => void) | undefined;
    const execute = vi.fn(
      (params: { [key: string]: unknown }): Promise<ToolResult> => {
        if (params['which'] === 'first') {
          return new Promise<ToolResult>((resolve) => {
            resolveFirst = resolve;
          });
        }
        return Promise.resolve({
          llmContent: 'second',
          returnDisplay: 'second',
        });
      },
    );
    const mockTool = new MockTool({
      name: 'mockTool',
      displayName: 'Mock Tool',
      execute,
    });
    const mockToolRegistry = {
      getTool: vi.fn(() => mockTool),
      ensureTool: vi.fn(async () => mockTool),
      getAllToolNames: vi.fn(() => ['mockTool']),
    };
    const mockConfig = {
      getToolRegistry: () => mockToolRegistry,
      getApprovalMode: () => ApprovalMode.YOLO,
      getSessionId: () => 'test-session-id',
      getUsageStatisticsEnabled: () => true,
      getDebugMode: () => false,
      storage: { getProjectTempDir: () => '/tmp' },
      getTruncateToolOutputThreshold: () => 4_000_000,
      getTruncateToolOutputLines: () => 1000,
      getPermissionsAllow: () => [],
      getContentGeneratorConfig: () => ({
        model: 'test-model',
        authType: 'gemini',
      }),
      getBaseLlmClient: vi.fn(),
      getUseModelRouter: () => false,
      getLlmClient: () => null,
      getShellExecutionConfig: () => ({
        terminalWidth: 80,
        terminalHeight: 24,
      }),
      getChatRecordingService: () => undefined,
      getMessageBus: () => undefined,
      getDisableAllHooks: () => true,
      getHookSystem: () => undefined,
      getDebugLogger: () => ({
        debug: vi.fn(),
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
      }),
    } as unknown as Config;

    type SchedulerProps = {
      onComplete: (tools: InteractiveToolCall[]) => Promise<void>;
      onEditorClose: () => void;
      onToolResultFullTurnModel?: (model: string) => boolean;
    };

    // 【補足】renderHook の第 2 型引数（SchedulerProps）は rerender に渡す props の型。
    const firstOnComplete = vi.fn(async (_tools: InteractiveToolCall[]) => {});
    const { result, rerender } = renderHook<
      ReturnType<typeof useReactToolScheduler>,
      SchedulerProps
    >(
      ({ onComplete, onEditorClose, onToolResultFullTurnModel }) =>
        useReactToolScheduler(
          onComplete,
          mockConfig,
          () => undefined,
          onEditorClose,
          onToolResultFullTurnModel,
        ),
      {
        initialProps: {
          onComplete: firstOnComplete,
          onEditorClose: vi.fn(),
        },
      },
    );

    const firstBatch = new AbortController();
    const abandonment = new AbortController();
    // 【補足】onAbandoned は schedule の第 4 引数 onBatchComplete として渡す。
    // バッチが完了せずに放棄されたときは、空配列でこのコールバックが呼ばれる仕様。
    const onAbandoned = vi.fn(async (_tools: InteractiveToolCall[]) => {});
    act(() => {
      result.current[1](
        {
          callId: 'call-1',
          name: 'mockTool',
          args: { which: 'first' },
          isClientInitiated: false,
          prompt_id: 'prompt-1',
        },
        firstBatch.signal,
        undefined,
        abandon ? onAbandoned : undefined,
        abandon ? abandonment.signal : undefined,
      );
    });

    await waitFor(() => {
      expect(execute).toHaveBeenCalledTimes(1);
    });
    expect(resolveFirst).toBeDefined();

    const latestOnComplete = vi.fn(async (_tools: InteractiveToolCall[]) => {});
    rerender({
      onComplete: latestOnComplete,
      onEditorClose: vi.fn(),
      onToolResultFullTurnModel: vi.fn(() => false),
    });

    act(() => {
      result.current[1](
        {
          callId: 'call-2',
          name: 'mockTool',
          args: { which: 'second' },
          isClientInitiated: false,
          prompt_id: 'prompt-2',
        },
        new AbortController().signal,
      );
    });
    await act(async () => {
      await Promise.resolve();
      await Promise.resolve();
    });

    // 【補足】first がまだ終わっていないので second は実行されていない（直列実行の確認）。
    expect(execute).toHaveBeenCalledTimes(1);

    const releaseFirst = () =>
      act(async () => {
        resolveFirst!({ llmContent: 'first', returnDisplay: 'first' });
      });
    if (abandon) {
      await act(async () => {
        firstBatch.abort();
        abandonment.abort();
      });
      expect(onAbandoned).toHaveBeenCalledExactlyOnceWith([]);
    } else {
      await releaseFirst();
    }

    await waitFor(() => {
      expect(execute).toHaveBeenCalledTimes(2);
    });
    await waitFor(() => {
      expect(latestOnComplete).toHaveBeenCalledTimes(abandon ? 1 : 2);
    });
    if (abandon) await releaseFirst();
    const reportedCallIds = latestOnComplete.mock.calls
      .flat(2)
      .map((call) => call.request.callId);
    expect(reportedCallIds).toEqual(
      abandon ? ['call-2'] : ['call-1', 'call-2'],
    );
    expect(result.current[0]).toEqual([]);
    expect(firstOnComplete).not.toHaveBeenCalled();
  });

  // 【補足】ネストしたツール呼び出し（exec ツールの中から getToolCallRuntime().dispatch で read_file を呼ぶ）
  // がある状態でターンを中断・放棄し、その後セッションを切り替えたケース。検証すること:
  //   1. 放棄した時点で表示一覧（result.current[0]）が空になり、onBatchComplete が空配列で呼ばれる。
  //   2. セッション ID が 'new' に変わった後に新しいツール（fresh）を実行できる。
  //   3. 古いネスト呼び出しが後から完了しても、そのテレメトリ（logToolCall）は記録されず、
  //      記録されるのは 'fresh' だけ（前のセッションの記録が新しいセッションに混ざらない）。
  // 【補足】ここでは makeFakeConfig と本物の ToolRegistry / CoreToolScheduler を使い、実際に近い経路で検証する。
  it('clears abandoned nested tools and excludes their late telemetry after a session switch', async () => {
    const config = makeFakeConfig({
      approvalMode: ApprovalMode.YOLO,
      interactive: true,
      targetDir: '/tmp',
      cwd: '/tmp',
    });
    const registry = new ToolRegistry(config);
    const sessionId = vi.spyOn(config, 'getSessionId').mockReturnValue('old');
    vi.spyOn(config, 'getToolRegistry').mockReturnValue(registry);
    const turn = new AbortController();
    const abandonment = new AbortController();
    let releaseNested!: () => void;
    // 【補足】releaseNested() を呼ぶまで、ネストした read_file の完了を保留させるための Promise。
    const held = new Promise<void>((resolve) => {
      releaseNested = resolve;
    });
    registry.registerTool(
      new MockTool({
        name: 'exec',
        execute: async () => {
          await getToolCallRuntime()!.dispatch('read_file', {}, turn.signal);
          return { llmContent: 'old', returnDisplay: 'old' };
        },
      }),
    );
    registry.registerTool(
      new MockTool({
        name: 'read_file',
        execute: async (args) => {
          if (!args['fresh']) await held;
          return { llmContent: 'read', returnDisplay: 'read' };
        },
      }),
    );
    const completed = vi.fn(async (_calls: InteractiveToolCall[]) => {});
    const onAbandoned = vi.fn(async (_calls: InteractiveToolCall[]) => {});
    const schedule = vi.spyOn(CoreToolScheduler.prototype, 'schedule');
    const logToolCall = vi.spyOn(loggers, 'logToolCall');
    const { result } = renderHook(() =>
      useReactToolScheduler(completed, config, () => undefined, vi.fn()),
    );

    try {
      act(() => {
        result.current[1](
          {
            callId: 'outer',
            name: 'exec',
            args: {},
            prompt_id: 'old-prompt',
            isClientInitiated: false,
          },
          turn.signal,
          undefined,
          onAbandoned,
          abandonment.signal,
        );
      });
      await waitFor(() => {
        expect(result.current[0]).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              status: 'executing',
              request: expect.objectContaining({ parentCallId: 'outer' }),
            }),
          ]),
        );
      });
      await act(async () => {
        turn.abort();
        abandonment.abort();
      });
      expect(result.current[0]).toEqual([]);
      expect(onAbandoned).toHaveBeenCalledExactlyOnceWith([]);

      sessionId.mockReturnValue('new');
      act(() => {
        result.current[1](
          {
            callId: 'fresh',
            name: 'read_file',
            args: { fresh: true },
            prompt_id: 'new-prompt',
            isClientInitiated: false,
          },
          new AbortController().signal,
        );
      });
      await waitFor(() => expect(completed).toHaveBeenCalledOnce());
      await act(async () => {
        releaseNested();
        await Promise.all(schedule.mock.results.map(({ value }) => value));
      });
      expect(logToolCall.mock.calls.map(([, event]) => event.call_id)).toEqual([
        'fresh',
      ]);
    } finally {
      releaseNested();
      logToolCall.mockRestore();
      schedule.mockRestore();
    }
  });

  // 【補足】modelOverride の末尾が '\0' のとき（ターン全体用モデル指定）は、モデル解決を非同期で待ってから
  // schedule する。その待ち時間の間にセッションが切り替わっても、次の値は schedule() 呼び出し時点の
  // ものが使われることを確認する:
  //   - セッションの中断シグナル（generation）: 待っている間に abort されたら、渡される signal も中断済み。
  //   - フック実行の所有者（hook owner）のセッション ID: 'new' ではなく元の 'old'。
  // これがないと、古いターンのツールが新しいセッションの権限・フック設定で実行されてしまう。
  it('captures session and hook owner before asynchronous full-turn model resolution', async () => {
    let sessionId = 'old';
    const generation = new AbortController();
    let resolveModel!: (value: unknown) => void;
    const resolution = new Promise((resolve) => {
      resolveModel = resolve;
    });
    const config = {
      getSessionId: () => sessionId,
      getHookSystem: () => ({ runtimeId: 'runtime' }),
      getBaseLlmClient: () => ({ resolveForModel: () => resolution }),
    } as unknown as Config;
    const session = vi
      .spyOn(interactiveMods, 'getInteractiveModSession')
      .mockReturnValue({
        captureToolSignal: () => generation.signal,
      } as unknown as interactiveMods.InteractiveModSession);
    const schedule = vi
      .spyOn(InteractiveModToolScheduler.prototype, 'schedule')
      .mockImplementation(async (_request, active) => {
        expect(active.aborted).toBe(true);
        expect(getHookExecutionOwner()?.sessionId).toBe('old');
      });
    try {
      const { result } = renderHook(() =>
        useReactToolScheduler(
          async () => {},
          config,
          () => undefined,
          () => {},
        ),
      );
      act(() => {
        result.current[1](
          {
            callId: 'call',
            name: 'read_file',
            args: {},
            isClientInitiated: false,
            prompt_id: 'turn',
          },
          new AbortController().signal,
          'vision\0',
        );
      });
      // 【補足】モデル解決（resolution）が未完了なので、まだ schedule されていない。
      // ここでセッションを中断・切り替えしてからモデル解決を完了させる。
      expect(schedule).not.toHaveBeenCalled();
      generation.abort();
      sessionId = 'new';
      resolveModel({});
      await waitFor(() => expect(schedule).toHaveBeenCalledOnce());
    } finally {
      session.mockRestore();
      schedule.mockRestore();
    }
  });

  // 【補足】CLI 起動直後は Config の初期化前で getToolRegistry() が undefined を返すことがある。
  // その時点で作られたスケジューラーでも、実行時にレジストリを取り直せば（遅延取得）ツールを実行できることを確認する。
  // レジストリを作成時に固定してしまうと、初期化後もツールが見つからず失敗し続ける。
  it('resolves the tool registry lazily so a scheduler created before initialize still runs tools', async () => {
    const execute = vi.fn(
      (): Promise<ToolResult> =>
        Promise.resolve({
          llmContent: 'ok',
          returnDisplay: 'ok',
        }),
    );
    const mockTool = new MockTool({
      name: 'mockTool',
      displayName: 'Mock Tool',
      execute,
    });
    const mockToolRegistry = {
      getTool: vi.fn(() => mockTool),
      ensureTool: vi.fn(async () => mockTool),
      getAllToolNames: vi.fn(() => ['mockTool']),
    };
    const getToolRegistry = vi.fn(
      (): typeof mockToolRegistry | undefined => undefined,
    );
    const mockConfig = {
      getToolRegistry,
      getApprovalMode: () => ApprovalMode.YOLO,
      getSessionId: () => 'test-session-id',
      getUsageStatisticsEnabled: () => true,
      getDebugMode: () => false,
      storage: { getProjectTempDir: () => '/tmp' },
      getTruncateToolOutputThreshold: () => 4_000_000,
      getTruncateToolOutputLines: () => 1000,
      getPermissionsAllow: () => [],
      getContentGeneratorConfig: () => ({
        model: 'test-model',
        authType: 'gemini',
      }),
      getBaseLlmClient: vi.fn(),
      getUseModelRouter: () => false,
      getLlmClient: () => null,
      getShellExecutionConfig: () => ({
        terminalWidth: 80,
        terminalHeight: 24,
      }),
      getChatRecordingService: () => undefined,
      getMessageBus: () => undefined,
      getDisableAllHooks: () => true,
      getHookSystem: () => undefined,
      getDebugLogger: () => ({
        debug: vi.fn(),
        info: vi.fn(),
        warn: vi.fn(),
        error: vi.fn(),
      }),
    } as unknown as Config;

    const onComplete = vi.fn(async (_tools: InteractiveToolCall[]) => {});
    const { result, rerender } = renderHook(() =>
      useReactToolScheduler(onComplete, mockConfig, () => undefined, vi.fn()),
    );

    // 【補足】ここで「初期化が終わった」状態にして、レジストリを返すように切り替える。
    getToolRegistry.mockReturnValue(mockToolRegistry);
    rerender();

    act(() => {
      result.current[1](
        {
          callId: 'call-late-registry',
          name: 'mockTool',
          args: {},
          isClientInitiated: false,
          prompt_id: 'prompt-late-registry',
        },
        new AbortController().signal,
      );
    });

    await waitFor(() => {
      expect(execute).toHaveBeenCalledTimes(1);
    });
    await waitFor(() => {
      expect(onComplete).toHaveBeenCalled();
    });
    const completedCalls = onComplete.mock.calls[0]?.[0];
    expect(completedCalls?.[0]?.status).toBe('success');
  });
});
