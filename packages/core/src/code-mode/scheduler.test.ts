/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: CodeModeOnly モードでの CoreToolScheduler（packages/core/src/core/coreToolScheduler.ts）の
// 「入れ子ツール呼び出し」の扱いを検証する結合テスト。exec のゲストコードが tools.xxx() を呼ぶと、
// スケジューラーは dispatchCodeModeTool() で入れ子の呼び出し（callId は `<親の callId>:code:<連番>`、source 'code_mode'）を作り、
// 通常のツール呼び出しと同じ経路（引数検証・権限確認・承認待ち・フック・中断）を通して実行する。
// 主な検証観点:
//   - 遅延ツールの検索と実行、画像/音声出力のモデルへの返却
//   - 自分自身のキューを待ってデッドロックしないこと、並列呼び出しが 1 バッチで動くこと
//   - 親のキャンセルと入れ子ツールの決着（settlement）、PostToolBatch フック待ち中の中断伝播
//   - 権限拒否・承認・フック（PreToolUse / PostToolUse / PostToolUseFailure）が実ツール名で動くこと
//   - CodeModeOnly 面での直接呼び出し拒否、サブエージェントの許可リストの強制

import { describe, expect, it, vi } from 'vitest';
import { ApprovalMode } from '../config/approval-mode.js';
import type { Config, ConfigParameters } from '../config/config.js';
import {
  CoreToolScheduler,
  type ToolCall,
  type WaitingToolCall,
} from '../core/coreToolScheduler.js';
import type { ToolCallRequestInfo } from '../core/turn.js';
import type { ChatRecordingService } from '../services/chatRecordingService.js';
import { makeFakeConfig } from '../test-utils/config.js';
import { MockTool } from '../test-utils/mock-tool.js';
import { ExecTool } from '../tools/exec.js';
import { ToolSearchTool } from '../tools/tool-search.js';
import {
  getCurrentToolCallSource,
  getToolCallRuntime,
} from './tool-call-runtime.js';
import {
  Kind,
  ToolConfirmationOutcome,
  type AnyDeclarativeTool,
} from '../tools/tools.js';
import { ToolNames } from '../tools/tool-names.js';
import { ToolRegistry } from '../tools/tool-registry.js';
import { UpdateGoalTool } from '../goals/goal-tools.js';
import type { GoalRuntime } from '../goals/goal-runtime.js';
import { MessageBusType } from '../confirmation-bus/types.js';
import type { MessageBus } from '../confirmation-bus/message-bus.js';

// 【補足】1x1 ピクセルの正しい PNG を base64 化したもの。画像出力のテストで使う最小の有効な画像データ。
const TINY_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/iZk9HQAAAABJRU5ErkJggg==';
const pngPart = () => ({
  inlineData: { mimeType: 'image/png', data: TINY_PNG_BASE64 },
});

// 【補足】外から resolve() を呼べる Promise を作るヘルパー（いわゆる Deferred パターン）。
// 「子ツールが開始した」「ゲストを終わらせてよい」といったタイミングをテストから明示的に制御するために使う。
// `let resolve!:` の `!` は「代入前に使わない」ことを型チェッカーに保証する明確な代入アサーション。
function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

// A CodeModeOnly scheduler whose registry holds ExecTool (unless `exec` is
// false) followed by `tools`; `configure` runs before the registry is built.
//
// 日本語
// CodeModeOnly 設定のスケジューラーを作る。レジストリには ExecTool（`exec` が false の場合を除く）を登録し、
// 続けて `tools` を登録する。`configure` はレジストリを作る前に実行される。
// 【補足】戻り値の run は exec 呼び出しをスケジュールする関数、call / fnResponse は
// onAllToolCallsComplete に渡された最初の呼び出しとその functionResponse を取り出すアクセサ。
// exec: false にすると、テスト側が名前 'exec' の MockTool を差し込み、ゲストを介さずに
// getToolCallRuntime().dispatch() で入れ子呼び出しを直接起こせる（タイミング制御が必要なテストで使う）。
function setup(
  tools: AnyDeclarativeTool[] = [],
  opts: {
    params?: Partial<ConfigParameters>;
    configure?: (config: Config) => void;
    exec?: boolean;
    waitForNestedToolSettlement?: boolean;
    onToolCallsUpdate?: (calls: ToolCall[]) => void;
  } = {},
) {
  const config = makeFakeConfig({
    codeModeOnly: true,
    approvalMode: ApprovalMode.DEFAULT,
    chatRecording: false,
    targetDir: '/tmp',
    cwd: '/tmp',
    ...opts.params,
  });
  opts.configure?.(config);
  const registry = new ToolRegistry(config);
  vi.spyOn(config, 'getToolRegistry').mockReturnValue(registry);
  if (opts.exec !== false) registry.registerTool(new ExecTool(config));
  for (const tool of tools) registry.registerTool(tool);
  const completed = vi.fn();
  const scheduler = new CoreToolScheduler({
    config,
    waitForNestedToolSettlement: opts.waitForNestedToolSettlement,
    onAllToolCallsComplete: async (calls) => completed(calls),
    onToolCallsUpdate: opts.onToolCallsUpdate ?? vi.fn(),
    getPreferredEditor: () => undefined,
    onEditorClose: vi.fn(),
  });
  // Schedules an `exec` call (args `{ source }`, or `{}` without a source).
  // `exec` の呼び出しをスケジュールする（引数は `{ source }`。source がなければ `{}`）。
  const run = (
    callId: string,
    prompt_id: string,
    source?: string,
    extra: Partial<ToolCallRequestInfo> = {},
    signal = new AbortController().signal,
  ) =>
    scheduler.schedule(
      {
        callId,
        name: 'exec',
        args: source === undefined ? {} : { source },
        isClientInitiated: false,
        prompt_id,
        ...extra,
      },
      signal,
    );
  const call = () => completed.mock.calls[0]?.[0][0];
  const fnResponse = () => call().response.responseParts[0].functionResponse;
  return { scheduler, completed, run, call, fnResponse };
}

// The first tool-call update entry for `name` (optionally in `status`).
// `name` に一致するツール呼び出し更新のうち最初の項目を返す（`status` を指定すればその状態のものに限る）。
// 【補足】onToolCallsUpdate で受け取った更新履歴（UI に表示される状態遷移）から、入れ子呼び出しを探すために使う。
const findUpdate = (updates: ToolCall[][], name: string, status?: string) =>
  updates
    .flat()
    .find(
      (call) =>
        call.request.name === name &&
        (status === undefined || call.status === status),
    );

describe('CodeModeOnly scheduler dispatch', () => {
  // 【補足】許可リスト（codeModeAllowedToolNames）を持つ呼び出しで、
  //   1. tool_search が許可済みの遅延ツールだけを exec 用シグネチャ（tools.deferred_read）として返し、許可外の secret_read は返さない
  //   2. 検索後に exec 内から遅延ツールを呼べる
  //   3. 必須引数が欠けた呼び出しはスキーマ検証で拒否され、execute は呼ばれない
  //   4. 検索してもモデルへのツール宣言は変化しない（プロンプトキャッシュを壊さない）
  // を順に確認する。
  it('searches a scoped deferred tool, executes it, and still validates arguments', async () => {
    const config = makeFakeConfig({
      codeModeOnly: true,
      targetDir: '/tmp',
      cwd: '/tmp',
    });
    const registry = new ToolRegistry(config);
    vi.spyOn(config, 'getToolRegistry').mockReturnValue(registry);
    const execute = vi.fn(async () => ({
      llmContent: 'DEFERRED_RESULT',
      returnDisplay: 'read',
    }));
    registry.registerTool(new ExecTool(config));
    registry.registerTool(new ToolSearchTool(config));
    registry.registerTool(
      new MockTool({
        name: 'deferred-read',
        shouldDefer: true,
        kind: Kind.Read,
        params: {
          type: 'object',
          properties: { path: { type: 'string' } },
          required: ['path'],
        },
        execute,
      }),
    );
    registry.registerTool(
      new MockTool({ name: 'secret_read', shouldDefer: true }),
    );
    const completed = vi.fn();
    const scheduler = new CoreToolScheduler({
      config,
      onAllToolCallsComplete: async (calls) => completed(calls),
      onToolCallsUpdate: vi.fn(),
      getPreferredEditor: () => undefined,
      onEditorClose: vi.fn(),
    });
    const declarations = registry.getFunctionDeclarationsFiltered([
      'tool_search',
      'deferred-read',
    ]);
    const run = async (name: string, args: Record<string, unknown>) => {
      await scheduler.schedule(
        {
          callId: `${name}-${completed.mock.calls.length}`,
          name,
          args,
          isClientInitiated: false,
          prompt_id: 'lazy-code',
          codeModeAllowedToolNames: ['deferred-read'],
        },
        new AbortController().signal,
      );
      return completed.mock.calls.at(-1)![0][0];
    };
    const search = await run('tool_search', {
      query: 'select:deferred-read,secret_read',
    });
    expect(search.status).toBe('success');
    const content = JSON.stringify(search.response.responseParts);
    expect(content).toContain('tools.deferred_read(args:');
    expect(content).not.toContain('tools.secret_read(args:');
    const valid = await run('exec', {
      source: 'text(await tools.deferred_read({path: "/tmp/test"}));',
    });
    expect(valid.status).toBe('success');
    expect(JSON.stringify(valid.response.responseParts)).toContain(
      'DEFERRED_RESULT',
    );
    expect(execute).toHaveBeenCalledOnce();
    const invalid = await run('exec', {
      source: 'text(await tools.deferred_read({}));',
    });
    expect(invalid.status).toBe('error');
    expect(JSON.stringify(invalid.response.responseParts)).toContain(
      "required property 'path'",
    );
    expect(execute).toHaveBeenCalledOnce();
    expect(
      registry.getFunctionDeclarationsFiltered([
        'tool_search',
        'deferred-read',
      ]),
    ).toEqual(declarations);
  }, 15_000);

  // 【補足】exec 内から update_goal（ゴール完了の提案）を呼んだとき、外側の呼び出しの goalContext（permit）が
  // 入れ子呼び出しへ引き継がれ、ゴールランタイムに渡ること、さらに onResult に terminateTurn: true
  // （このターンを終了させる指示）が届くことを確認する。ゴールランタイムはモックの最小実装。
  it('keeps the Goal permit and termination metadata for a nested proposal', async () => {
    const permit = {
      goalId: 'goal-nested',
      revision: 2,
      turnId: 'turn-nested',
    };
    const recordTerminalProposal = vi.fn().mockReturnValue({
      recorded: true,
      readyForVerification: true,
    });
    const getGoalForWorker = vi.fn().mockResolvedValue({
      goalId: permit.goalId,
      revision: permit.revision,
      objective: 'Verified output',
      evidenceCursor: { recordId: 'goal-created' },
    });
    const getSnapshotForPermit = vi.fn().mockReturnValue({
      goal: { status: 'active' },
    });
    const goalTool = new UpdateGoalTool({
      getGoalRuntime: () =>
        ({
          getGoalForWorker,
          getSnapshotForPermit,
          recordTerminalProposal,
        }) as unknown as GoalRuntime,
    });
    const onResult = vi.fn();
    const proposal = {
      status: 'complete' as const,
      reason: 'Verified output',
    };
    const exec = new MockTool({
      name: 'exec',
      execute: async (_params, signal) => {
        const value = await getToolCallRuntime()!.dispatch(
          'update_goal',
          proposal,
          signal ?? new AbortController().signal,
          onResult,
        );
        return { llmContent: JSON.stringify(value), returnDisplay: '' };
      },
    });
    const { run, completed } = setup([exec, goalTool], { exec: false });

    await run('exec-goal', 'prompt-nested-goal', undefined, {
      goalContext: permit,
    });

    const last = () => completed.mock.calls.at(-1)?.[0]?.[0];
    expect(last()?.response.error).toBeUndefined();
    expect(getGoalForWorker).toHaveBeenCalledWith(permit);
    expect(recordTerminalProposal).toHaveBeenCalledWith(permit, proposal);
    expect(onResult).toHaveBeenCalledWith(
      expect.objectContaining({
        terminateTurn: true,
        executionStatus: 'success',
      }),
    );
    expect(last()).toMatchObject({ status: 'success' });
  });

  // 【補足】image() の出力が functionResponse.parts に inlineData としてそのまま入り、
  // 'Media output:' のような説明テキストに置き換えられないことを確認する。
  it('returns image() output to the model as inline media', async () => {
    const { run, completed, call, fnResponse } = setup();

    await run(
      'exec-image',
      'prompt-image',
      `text('caption'); image('data:image/png;base64,${TINY_PNG_BASE64}');`,
    );

    expect(completed).toHaveBeenCalledOnce();
    expect(fnResponse()?.response?.['output']).toBe('caption');
    expect(fnResponse()?.parts).toEqual([pngPart()]);
    expect(call().response.resultDisplay).toBe('caption');
    expect(JSON.stringify(fnResponse())).not.toContain('Media output:');
  }, 10_000);

  // 【補足】exec が失敗（status 'error'）しても、それまでに出した画像/音声とテキストがエラー応答に残ること。
  // getEffectiveInputModalities をモックしてモデルの入力モダリティを差し替えている。
  it.each(['image', 'audio'] as const)(
    'preserves emitted %s and text when exec fails',
    async (kind) => {
      const { run, call, fnResponse } = setup([], {
        params: { approvalMode: undefined },
        configure: (config) =>
          vi
            .spyOn(config, 'getEffectiveInputModalities')
            .mockReturnValue({ image: true }),
      });
      const mimeType = kind === 'image' ? 'image/png' : 'audio/wav';
      const data = kind === 'image' ? TINY_PNG_BASE64 : 'QUJD';
      await run(
        'exec-failure-media',
        'media-failure',
        `text('DONE'); ${kind}('data:${mimeType};base64,${data}'); throw new Error('LATER');`,
      );
      expect(call().status).toBe('error');
      const response = fnResponse();
      expect(response.response.error).toContain('DONE');
      expect(response.response.error).toContain('LATER');
      expect(response.parts).toEqual([{ inlineData: { mimeType, data } }]);
    },
    10_000,
  );

  // 【補足】MCP ツールが Gemini 形式の inlineData パートで返した画像が、ゲスト側では result.content[] の
  // ImageContent 形式に正規化され、image() にそのまま渡せることを確認する。
  it('normalizes a nested MCP image for image(result.content[0])', async () => {
    const { run, fnResponse } = setup([
      new MockTool({
        name: 'mcp_screenshot',
        kind: Kind.Read,
        params: { type: 'object', additionalProperties: false },
        execute: async () => ({
          llmContent: [{ text: 'MCP screenshot' }, pngPart()],
          returnDisplay: 'MCP screenshot',
        }),
      }),
    ]);

    await run(
      'exec-mcp-image',
      'prompt-mcp-image',
      `const result = await tools.mcp_screenshot({});
            image(result.content[0]);`,
    );

    expect(fnResponse()?.parts).toEqual([pngPart()]);
  }, 10_000);

  // 【補足】画像生成モデル（imageModel）を設定した構成で、image_gen の結果を generatedImage() に渡すと
  // 保存先メッセージが output に、画像が parts に入ることを確認する。baseUrl はダミーで実際の通信はしない。
  it('passes the Qwen image_gen result to generatedImage()', async () => {
    const saved = 'Generated image saved to /tmp/generated.png.';
    const { run, fnResponse } = setup(
      [
        new MockTool({
          name: 'image_gen',
          kind: Kind.Read,
          params: {
            type: 'object',
            properties: { prompt: { type: 'string' } },
            required: ['prompt'],
          },
          execute: async () => ({
            llmContent: [{ text: saved }, pngPart()],
            returnDisplay: saved,
          }),
        }),
      ],
      {
        params: {
          imageModel: 'openai:qwen-image-2.0',
          modelProvidersConfig: {
            openai: [
              {
                id: 'qwen-image-2.0',
                baseUrl: 'https://images.example/v1',
                envKey: 'TEST_IMAGE_API_KEY',
                imageOnly: true,
              },
            ],
          },
        },
      },
    );

    await run(
      'exec-generated-image',
      'prompt-generated-image',
      `const result = await tools.image_gen({ prompt: 'poster' });
            generatedImage(result);`,
    );

    expect(fnResponse()?.response?.['output']).toBe(saved);
    expect(fnResponse()?.parts).toEqual([pngPart()]);
  }, 10_000);

  // 【補足】exec（親）の実行中に入れ子呼び出しが同じスケジューラーのキューに入っても、親の完了待ちで
  // 詰まる（デッドロックする）ことなく実行されること。また UI 更新には 'exec' ではなく実ツール名 read_probe で、
  // callId 'exec-parent:code:1'・parentCallId・source 'code_mode' 付きで現れること。
  // 入れ子ツールの実行中は getToolCallRuntime() が undefined（外側の exec のランタイムを引き継がない）であることも確認する。
  it('awaits a nested tool without self-queue deadlock and reports the real name', async () => {
    const nestedExecute = vi.fn().mockImplementation(async () => {
      expect(getToolCallRuntime()).toBeUndefined();
      return {
        llmContent: 'nested output',
        returnDisplay: 'nested output',
      };
    });
    const updates: ToolCall[][] = [];
    const { run, completed, fnResponse } = setup(
      [
        new MockTool({
          name: 'read_probe',
          kind: Kind.Read,
          params: { type: 'object', additionalProperties: false },
          execute: nestedExecute,
        }),
      ],
      { onToolCallsUpdate: (calls) => updates.push(calls) },
    );

    await run(
      'exec-parent',
      'prompt-1',
      'const result = await tools.read_probe({}); text(result.output);',
    );

    expect(nestedExecute).toHaveBeenCalledOnce();
    expect(findUpdate(updates, 'read_probe')?.request).toMatchObject({
      callId: 'exec-parent:code:1',
      parentCallId: 'exec-parent',
      source: 'code_mode',
    });
    expect(completed).toHaveBeenCalledOnce();
    expect(fnResponse()?.response?.['output']).toContain('nested output');
  }, 10_000);

  // 【補足】ゴールのターン外（goalContext なし）では、入れ子の結果をトランスクリプトに個別記録しない
  // （code_mode_tool_result の記録はゴール検証の証拠のためだけに行う。goal-evidence.test.ts と対になるテスト）。
  it('records no nested code_mode result when the call is outside a Goal turn', async () => {
    const recordToolResult = vi.fn();
    const { run, fnResponse } = setup(
      [
        new MockTool({
          name: 'read_probe',
          kind: Kind.Read,
          params: { type: 'object', additionalProperties: false },
          execute: async () => ({
            llmContent: 'nested output',
            returnDisplay: 'nested output',
          }),
        }),
      ],
      {
        configure: (config) =>
          vi.spyOn(config, 'getChatRecordingService').mockReturnValue({
            recordToolResult,
          } as unknown as ChatRecordingService),
      },
    );

    await run(
      'exec-nogoal',
      'prompt-nogoal',
      'const result = await tools.read_probe({}); text(result.output);',
    );

    // Positive control: without it the negative below also passes when the
    // nested call never dispatches.
    // 陽性対照（positive control）。これがないと、入れ子呼び出しが一度も実行されなかった場合にも
    // 下の否定の検証が通ってしまう。
    expect(fnResponse()?.response?.['output']).toContain('nested output');
    expect(recordToolResult).not.toHaveBeenCalled();
  }, 10_000);

  // 【補足】Promise.all で同時に出した 2 つの読み取りツールが、1 つずつ直列ではなく同じバッチで並行に開始されること。
  // gate で両方を待たせ、started が 2 になる（= 2 つとも開始済み）まで待ってから解放する。
  // 直列実行だと 1 つ目が gate で止まり started が 1 のままタイムアウトする。
  it('runs Promise.all reads in one scheduler batch', async () => {
    let started = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const { run } = setup([
      new MockTool({
        name: 'parallel_read',
        kind: Kind.Read,
        params: { type: 'object' },
        execute: async () => {
          started++;
          await gate;
          return { llmContent: 'ok', returnDisplay: 'ok' };
        },
      }),
    ]);

    const scheduled = run(
      'exec-parallel',
      'prompt-parallel',
      'await Promise.all([tools.parallel_read({ id: 1 }), tools.parallel_read({ id: 2 })])',
    );
    try {
      await vi.waitFor(() => expect(started).toBe(2), { timeout: 30_000 });
    } finally {
      release();
    }
    await scheduled;
  }, 40_000);

  // 【補足】上と同じ観点を、書き込み系（Kind.Execute）のシェルツールで確認する。
  // 【推測】通常は直列化されやすい種類のツールでも、ゲストが Promise.allSettled で並行に呼べば並行実行される、という仕様の確認。
  it('runs Code Mode Bash calls in one Promise.allSettled batch', async () => {
    const config = makeFakeConfig({
      codeModeOnly: true,
      approvalMode: ApprovalMode.DEFAULT,
      targetDir: '/tmp',
      cwd: '/tmp',
    });
    const registry = new ToolRegistry(config);
    vi.spyOn(config, 'getToolRegistry').mockReturnValue(registry);
    registry.registerTool(new ExecTool(config));

    let started = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    registry.registerTool(
      new MockTool({
        name: ToolNames.SHELL,
        kind: Kind.Execute,
        params: { type: 'object' },
        execute: async () => {
          started++;
          await gate;
          return { llmContent: 'ok', returnDisplay: 'ok' };
        },
      }),
    );
    const scheduler = new CoreToolScheduler({
      config,
      onAllToolCallsComplete: vi.fn(),
      onToolCallsUpdate: vi.fn(),
      getPreferredEditor: () => undefined,
      onEditorClose: vi.fn(),
    });

    const scheduled = scheduler.schedule(
      {
        callId: 'exec-parallel-shell',
        name: ToolNames.EXEC,
        args: {
          source:
            "await Promise.allSettled([tools.run_shell_command({ command: 'first' }), tools.run_shell_command({ command: 'second' })]);",
        },
        isClientInitiated: false,
        prompt_id: 'prompt-parallel-shell',
      },
      new AbortController().signal,
    );
    try {
      await vi.waitFor(() => expect(started).toBe(2), { timeout: 30_000 });
    } finally {
      release();
    }
    await scheduled;
  }, 40_000);

  // 【補足】親 exec と、親が待たずに残した入れ子ツール（pending_child）の決着の仕方を 3 パターンで検証する。
  // waitForNestedToolSettlement はスケジューラーのオプションで「キャンセルされたコードモードのバッチも、
  // 入れ子ツールが決着するまで閉じずに待つ」指定。
  //   - wait=true, cancel=true : ターンを中断しても、子が終わるまで完了通知（completed）は出ない。子の解放後に cancelled で完了
  //   - wait=true, cancel=false: 通常完了。子の結果は onOldChildResult に 1 回届く
  //   - wait=false, cancel=true: 子を待たずに cancelled で完了通知が出る
  // `$waitForNestedToolSettlement` はオブジェクトのプロパティ値をテスト名に埋め込む it.each の書式。
  it.each([
    { waitForNestedToolSettlement: true, cancel: true },
    { waitForNestedToolSettlement: true, cancel: false },
    { waitForNestedToolSettlement: false, cancel: true },
  ])(
    'settles the parent and its nested tools (wait=$waitForNestedToolSettlement, cancel=$cancel)',
    async ({ waitForNestedToolSettlement, cancel }) => {
      const turn = new AbortController();
      const child = new AbortController();
      let exitGuest!: () => void;
      const guestExit = new Promise<void>((resolve) => {
        exitGuest = resolve;
      });
      let releaseChild!: () => void;
      const childExit = new Promise<void>((resolve) => {
        releaseChild = resolve;
      });
      const executeChild = vi.fn(async () => {
        await childExit;
        return { llmContent: 'child', returnDisplay: 'child' };
      });
      let oldChild: Promise<unknown> | undefined;
      const onOldChildResult = vi.fn();
      const { run, completed, call } = setup(
        [
          new MockTool({
            name: ToolNames.EXEC,
            execute: async () => {
              oldChild = getToolCallRuntime()!
                .dispatch('pending_child', {}, child.signal, onOldChildResult)
                .catch(() => {});
              await guestExit;
              child.abort();
              turn.signal.throwIfAborted();
              return { llmContent: 'parent', returnDisplay: 'parent' };
            },
          }),
          new MockTool({ name: 'pending_child', execute: executeChild }),
        ],
        { exec: false, waitForNestedToolSettlement },
      );
      const scheduled = run('parent', 'prompt', '', {}, turn.signal);
      try {
        await vi.waitFor(() => expect(executeChild).toHaveBeenCalledOnce());
        if (cancel) turn.abort();
        exitGuest();
        await scheduled;
        if (cancel && waitForNestedToolSettlement) {
          expect(completed).not.toHaveBeenCalled();
        } else {
          await vi.waitFor(() => expect(completed).toHaveBeenCalledOnce());
        }
      } finally {
        exitGuest();
        releaseChild();
        await oldChild;
      }

      await vi.waitFor(() => expect(completed).toHaveBeenCalledOnce());
      expect(call().status).toBe(cancel ? 'cancelled' : 'success');
      if (!cancel) expect(onOldChildResult).toHaveBeenCalledOnce();
    },
  );

  // 【補足】3 つの exec を順に実行する複合シナリオ:
  //   1. 'first' が old_child を投げっぱなしで終わる（old_child は実行中のまま残る）
  //   2. 2 件のバッチ（'success' と 'cancel me'）を実行中にバッチを中断 → 'success' は success、'cancel me' は cancelled
  //      （前の子がまだ動いていても、成功済みの結果は捨てられない）
  //   3. 次の 'next' の入れ子呼び出しが、残った old_child に邪魔されず正常に動く
  // 最後に、中断された old_child の結果が onOldChildResult に届かないことを確認する。
  // finally で全ての deferred を解放するのは、テスト失敗時にも Promise を宙ぶらりんにせず後続テストへ影響させないため。
  it('keeps a cancelled batch’s successful results when an earlier child is still running', async () => {
    const oldChildStarted = deferred();
    const oldChildExit = deferred();
    const firstGuestExit = deferred();
    const secondGuestStarted = deferred();
    const secondGuestExit = deferred();
    const oldChildController = new AbortController();
    const secondBatch = new AbortController();
    const onOldChildResult = vi.fn();
    let oldChild: Promise<unknown> | undefined;
    const { run, scheduler, completed } = setup(
      [
        new MockTool({
          name: ToolNames.EXEC,
          execute: async ({ source }) => {
            const runtime = getToolCallRuntime()!;
            if (source === 'first') {
              oldChild = runtime
                .dispatch(
                  'old_child',
                  {},
                  oldChildController.signal,
                  onOldChildResult,
                )
                .catch(() => {});
              await firstGuestExit.promise;
              oldChildController.abort();
            }
            if (source === 'cancel me') {
              secondGuestStarted.resolve();
              await secondGuestExit.promise;
              secondBatch.signal.throwIfAborted();
            }
            const output =
              source === 'next'
                ? (
                    await runtime.dispatch(
                      'next_child',
                      {},
                      new AbortController().signal,
                    )
                  ).output
                : String(source);
            return { llmContent: output, returnDisplay: output };
          },
        }),
        new MockTool({
          name: 'old_child',
          execute: async () => {
            oldChildStarted.resolve();
            await oldChildExit.promise;
            return { llmContent: 'old child', returnDisplay: 'old child' };
          },
        }),
        new MockTool({
          name: 'next_child',
          execute: async () => ({
            llmContent: 'next child',
            returnDisplay: 'next child',
          }),
        }),
      ],
      { exec: false, waitForNestedToolSettlement: true },
    );
    try {
      const first = run('first', 'prompt', 'first');
      await oldChildStarted.promise;
      firstGuestExit.resolve();
      await first;
      await vi.waitFor(() => expect(completed).toHaveBeenCalledOnce());

      const second = scheduler.schedule(
        ['success', 'cancel me'].map((source) => ({
          callId: source,
          name: ToolNames.EXEC,
          args: { source },
          isClientInitiated: false,
          prompt_id: 'prompt',
        })),
        secondBatch.signal,
      );
      await secondGuestStarted.promise;
      secondBatch.abort();
      secondGuestExit.resolve();
      await second;
      await vi.waitFor(() =>
        expect(completed).toHaveBeenNthCalledWith(2, [
          expect.objectContaining({
            status: 'success',
            response: expect.objectContaining({ resultDisplay: 'success' }),
          }),
          expect.objectContaining({ status: 'cancelled' }),
        ]),
      );

      await run('next', 'next prompt', 'next');
      await vi.waitFor(() =>
        expect(completed).toHaveBeenNthCalledWith(3, [
          expect.objectContaining({
            status: 'success',
            response: expect.objectContaining({ resultDisplay: 'next child' }),
          }),
        ]),
      );
    } finally {
      firstGuestExit.resolve();
      secondGuestExit.resolve();
      oldChildExit.resolve();
      await oldChild;
    }
    expect(onOldChildResult).not.toHaveBeenCalled();
  });

  // 【補足】入れ子ツールの実行後に PostToolBatch フック（ツールのバッチ完了時に走るユーザー定義フック）を待っている間に
  // ゲストが子の AbortController を中断した場合、その中断が入れ子呼び出しの signal（getCurrentToolCallSource().signal）
  // まで伝わることを確認する。メッセージバス（MessageBus）はフック実行要求を受ける偽物で、hook_child の
  // PostToolBatch だけ hookExit まで応答を保留する。setImmediate を 1 回待つのは、保留状態に入りきるまでイベントループを進めるため。
  it('forwards guest cancellation while a nested PostToolBatch hook is pending', async () => {
    const guestExit = deferred();
    const hookStarted = deferred();
    const hookExit = deferred();
    const childController = new AbortController();
    let childSignal: AbortSignal | undefined;
    let child: Promise<unknown> | undefined;
    const bus = {
      request: async (request: {
        eventName: string;
        input?: { tool_calls?: Array<{ tool_name: string }> };
      }) => {
        if (
          request.eventName === 'PostToolBatch' &&
          request.input?.tool_calls?.[0]?.tool_name === 'hook_child'
        ) {
          hookStarted.resolve();
          await hookExit.promise;
        }
        return {
          type: MessageBusType.HOOK_EXECUTION_RESPONSE,
          correlationId: 'nested-batch-hook',
          success: true,
          output: {},
        };
      },
    };
    const { run, completed } = setup(
      [
        new MockTool({
          name: ToolNames.EXEC,
          execute: async () => {
            child = getToolCallRuntime()!
              .dispatch('hook_child', {}, childController.signal)
              .catch(() => {});
            await guestExit.promise;
            childController.abort();
            return { llmContent: 'parent', returnDisplay: 'parent' };
          },
        }),
        new MockTool({
          name: 'hook_child',
          execute: async () => {
            childSignal = getCurrentToolCallSource()?.signal;
            return { llmContent: 'child', returnDisplay: 'child' };
          },
        }),
      ],
      {
        exec: false,
        configure: (config) => {
          config.setMessageBus(bus as unknown as MessageBus);
          vi.spyOn(config, 'hasHooksForEvent').mockReturnValue(true);
        },
      },
    );
    const scheduled = run('parent', 'prompt', '');
    try {
      await hookStarted.promise;
      await new Promise<void>((resolve) => setImmediate(resolve));
      guestExit.resolve();
      await scheduled;
      await vi.waitFor(() => expect(completed).toHaveBeenCalledOnce());
      expect(childSignal?.aborted).toBe(true);
    } finally {
      guestExit.resolve();
      hookExit.resolve();
      await child;
    }
  });

  // 【補足】入れ子ツールの既定権限が 'deny' なら、実行前に拒否され、exec 全体がエラーになる。
  // exec 経由が権限チェックの抜け道にならないことの確認。
  it('applies nested tool permission denial before execution', async () => {
    const nestedExecute = vi.fn();
    const { run, call, fnResponse } = setup([
      new MockTool({
        name: 'denied_probe',
        kind: Kind.Read,
        params: { type: 'object' },
        getDefaultPermission: async () => 'deny',
        execute: nestedExecute,
      }),
    ]);

    await run('exec-denied', 'prompt-denied', 'await tools.denied_probe({})');

    expect(nestedExecute).not.toHaveBeenCalled();
    expect(call().status).toBe('error');
    expect(fnResponse()?.response?.['error']).toContain('denied');
  }, 10_000);

  // 【補足】入れ子ツールの権限が 'ask'（ユーザー確認が必要）の場合、対話モードでは入れ子呼び出しが
  // UI から見える 'awaiting_approval' 状態になり、handleConfirmationResponse（ユーザーの「今回だけ許可」）で
  // 実行が進むことを確認する。ユーザーが承認ダイアログを通常と同じように操作できることが目的。
  it('routes nested permission approval through the visible scheduler', async () => {
    const execute = vi.fn().mockResolvedValue({
      llmContent: 'approved',
      returnDisplay: 'approved',
    });
    const updates: ToolCall[][] = [];
    const { scheduler, run, completed, call } = setup(
      [
        new MockTool({
          name: 'approval_probe',
          kind: Kind.Other,
          params: { type: 'object' },
          getDefaultPermission: async () => 'ask',
          getConfirmationDetails: async () => ({
            type: 'info',
            title: 'Approve nested tool',
            prompt: 'Continue?',
            onConfirm: vi.fn().mockResolvedValue(undefined),
          }),
          execute,
        }),
      ],
      {
        params: { interactive: true },
        onToolCallsUpdate: (calls) => updates.push(calls),
      },
    );

    const controller = new AbortController();
    const scheduled = run(
      'exec-approval',
      'prompt-approval',
      'await tools.approval_probe({})',
      {},
      controller.signal,
    );
    const waiting = () =>
      findUpdate(updates, 'approval_probe', 'awaiting_approval');
    await vi.waitFor(() => expect(waiting() !== undefined).toBe(true), {
      timeout: 30_000,
    });
    const { request, confirmationDetails } = waiting() as WaitingToolCall;
    await scheduler.handleConfirmationResponse(
      request.callId,
      confirmationDetails.onConfirm,
      ToolConfirmationOutcome.ProceedOnce,
      controller.signal,
    );

    await scheduled;
    await vi.waitFor(() => expect(completed).toHaveBeenCalledOnce());
    expect(execute).toHaveBeenCalledOnce();
    expect(call().status).toBe('success');
  }, 40_000);

  // 【補足】入れ子呼び出しでも PreToolUse / PostToolUse フックが 'exec' ではなく実ツール名 hook_probe で実行されること。
  // ユーザーのフック設定（ツール名でのマッチ）が exec 経由でもすり抜けられないようにするため。
  it('runs nested hooks with the real tool name', async () => {
    const messageBus = {
      request: vi
        .fn()
        .mockImplementation(async (request: { eventName: string }) => ({
          type: MessageBusType.HOOK_EXECUTION_RESPONSE,
          correlationId: `${request.eventName}-code-mode-test`,
          success: true,
          output: { decision: 'allow' },
        })),
    };
    const { run, completed } = setup(
      [
        new MockTool({
          name: 'hook_probe',
          kind: Kind.Read,
          params: { type: 'object' },
        }),
      ],
      {
        configure: (config) =>
          config.setMessageBus(messageBus as unknown as MessageBus),
      },
    );

    await run('exec-hooks', 'prompt-hooks', 'await tools.hook_probe({})');
    await vi.waitFor(() => expect(completed).toHaveBeenCalledOnce());

    for (const eventName of ['PreToolUse', 'PostToolUse']) {
      expect(messageBus.request).toHaveBeenCalledWith(
        expect.objectContaining({
          eventName,
          input: expect.objectContaining({ tool_name: 'hook_probe' }),
        }),
        MessageBusType.HOOK_EXECUTION_RESPONSE,
      );
    }
  }, 10_000);

  // 【補足】PreToolUse フックが返す additionalContext（モデルへ追加で伝える文脈）は、ゲストスクリプトが受け取る
  // 入れ子ツールの結果には混ぜず（スクリプトから見ると 'raw'）、外側の exec の結果に 1 回だけ付けてモデルへ届けることを確認する。
  // スクリプトが結果を加工・無視しても、フックの文脈がモデルに確実に届くようにする設計。
  it('delivers nested PreToolUse context with the exec result, not the script value', async () => {
    const config = makeFakeConfig({
      codeModeOnly: true,
      approvalMode: ApprovalMode.DEFAULT,
      targetDir: '/tmp',
      cwd: '/tmp',
    });
    const messageBus = {
      request: vi
        .fn()
        .mockImplementation(
          async (request: {
            eventName: string;
            input?: { tool_name?: string; tool_call_id?: string };
          }) => ({
            type: MessageBusType.HOOK_EXECUTION_RESPONSE,
            correlationId: `${request.eventName}-code-mode-test`,
            success: true,
            output:
              request.eventName === 'PreToolUse' &&
              request.input?.tool_name === 'hook_probe'
                ? {
                    hookSpecificOutput: {
                      hookEventName: 'PreToolUse',
                      additionalContext: `NESTED_CTX_${request.input.tool_call_id}`,
                    },
                  }
                : {},
          }),
        ),
    };
    config.setMessageBus(messageBus as unknown as MessageBus);
    const registry = new ToolRegistry(config);
    vi.spyOn(config, 'getToolRegistry').mockReturnValue(registry);
    registry.registerTool(new ExecTool(config));
    registry.registerTool(
      new MockTool({
        name: 'hook_probe',
        kind: Kind.Read,
        params: { type: 'object' },
        execute: vi.fn(async () => ({
          llmContent: 'PROBE_RAW',
          returnDisplay: 'probe',
        })),
      }),
    );
    const completed = vi.fn();
    const scheduler = new CoreToolScheduler({
      config,
      onAllToolCallsComplete: async (calls) => completed(calls),
      onToolCallsUpdate: vi.fn(),
      getPreferredEditor: () => undefined,
      onEditorClose: vi.fn(),
    });

    await scheduler.schedule(
      {
        callId: 'exec-ctx',
        name: 'exec',
        // Consumes the nested result without printing it.
        // 入れ子の結果を使うが、出力はしない。
        args: {
          source:
            'const r = JSON.stringify(await tools.hook_probe({})); text(r.includes("PROBE_RAW") && !r.includes("NESTED_CTX") ? "raw" : "changed")',
        },
        isClientInitiated: false,
        prompt_id: 'prompt-ctx',
      },
      new AbortController().signal,
    );
    await vi.waitFor(() => expect(completed).toHaveBeenCalledOnce());

    const [execCall] = completed.mock.calls[0][0] as ToolCall[];
    expect(execCall.status).toBe('success');
    const text = JSON.stringify(
      (execCall as { response: { responseParts: unknown } }).response
        .responseParts,
    );
    expect(text).toContain('raw');
    expect(text).not.toContain('changed');
    expect(text.split('NESTED_CTX_exec-ctx:code:1').length - 1).toBe(1);
  }, 10_000);

  // 【補足】上の失敗版。入れ子ツールが失敗したときの PostToolUseFailure フックの文脈は、
  // ゲストが catch するエラーメッセージには混ぜず、外側の exec の結果に 1 回だけ付く。
  it('delivers nested PostToolUseFailure context with the exec result, not the script error', async () => {
    const config = makeFakeConfig({
      codeModeOnly: true,
      approvalMode: ApprovalMode.DEFAULT,
      targetDir: '/tmp',
      cwd: '/tmp',
    });
    const messageBus = {
      request: vi
        .fn()
        .mockImplementation(
          async (request: {
            eventName: string;
            input?: { tool_name?: string; tool_call_id?: string };
          }) => ({
            type: MessageBusType.HOOK_EXECUTION_RESPONSE,
            correlationId: `${request.eventName}-code-mode-test`,
            success: true,
            output:
              request.eventName === 'PostToolUseFailure' &&
              request.input?.tool_name === 'hook_probe'
                ? {
                    hookSpecificOutput: {
                      hookEventName: 'PostToolUseFailure',
                      additionalContext: `NESTED_FAIL_${request.input.tool_call_id}`,
                    },
                  }
                : {},
          }),
        ),
    };
    config.setMessageBus(messageBus as unknown as MessageBus);
    const registry = new ToolRegistry(config);
    vi.spyOn(config, 'getToolRegistry').mockReturnValue(registry);
    registry.registerTool(new ExecTool(config));
    registry.registerTool(
      new MockTool({
        name: 'hook_probe',
        kind: Kind.Read,
        params: { type: 'object' },
        execute: vi.fn(async () => ({
          llmContent: 'probe failed',
          returnDisplay: 'probe failed',
          error: { message: 'probe failed' },
        })),
      }),
    );
    const completed = vi.fn();
    const scheduler = new CoreToolScheduler({
      config,
      onAllToolCallsComplete: async (calls) => completed(calls),
      onToolCallsUpdate: vi.fn(),
      getPreferredEditor: () => undefined,
      onEditorClose: vi.fn(),
    });

    await scheduler.schedule(
      {
        callId: 'exec-fail',
        name: 'exec',
        // Swallows the nested error without printing it.
        // 入れ子のエラーを握りつぶし、出力はしない。
        args: {
          source:
            'let seen = ""; try { await tools.hook_probe({}); } catch (error) { seen = String(error && error.message); } text(seen.includes("NESTED_FAIL") ? "changed" : seen ? "raw" : "no error")',
        },
        isClientInitiated: false,
        prompt_id: 'prompt-fail',
      },
      new AbortController().signal,
    );
    await vi.waitFor(() => expect(completed).toHaveBeenCalledOnce());

    const [execCall] = completed.mock.calls[0][0] as ToolCall[];
    expect(execCall.status).toBe('success');
    const text = JSON.stringify(
      (execCall as { response: { responseParts: unknown } }).response
        .responseParts,
    );
    expect(text).toContain('raw');
    expect(text).not.toContain('changed');
    expect(text.split('NESTED_FAIL_exec-fail:code:1').length - 1).toBe(1);
  }, 10_000);

  // 【補足】入れ子呼び出しの引数も JSON Schema で検証され、必須の value が無ければ execute 前に拒否される。
  it('validates nested arguments before execution', async () => {
    const execute = vi.fn();
    const { run, call } = setup([
      new MockTool({
        name: 'validated_probe',
        kind: Kind.Read,
        params: {
          type: 'object',
          properties: { value: { type: 'string' } },
          required: ['value'],
          additionalProperties: false,
        },
        execute,
      }),
    ]);

    await run(
      'exec-invalid',
      'prompt-invalid',
      'await tools.validated_probe({})',
    );

    expect(execute).not.toHaveBeenCalled();
    expect(call().status).toBe('error');
    expect(JSON.stringify(call().response)).toContain('value');
  }, 10_000);

  // 【補足】スケジューラー経由でも、親（ターン）の AbortSignal を中断すると実行中の入れ子ツールの signal に伝わること。
  it('propagates parent cancellation to a running nested tool', async () => {
    let nestedStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      nestedStarted = resolve;
    });
    let nestedAborted = false;
    const { run } = setup([
      new MockTool({
        name: 'wait_probe',
        kind: Kind.Read,
        canUpdateOutput: true,
        execute: (_params, signal) =>
          new Promise((_resolve, reject) => {
            nestedStarted();
            signal?.addEventListener(
              'abort',
              () => {
                nestedAborted = true;
                reject(signal.reason);
              },
              { once: true },
            );
          }),
      }),
    ]);
    const controller = new AbortController();
    const scheduled = run(
      'exec-cancel',
      'prompt-cancel',
      'await tools.wait_probe({})',
      {},
      controller.signal,
    );

    await started;
    controller.abort(new Error('cancelled by test'));
    await scheduled;
    expect(nestedAborted).toBe(true);
  }, 10_000);

  // 【補足】CodeModeOnly では通常ツール（read_probe）をモデルが直接呼んでも拒否され、実行されない
  // （exec 経由でのみ使える。isCodeModeToolCallAllowed の 'model' 判定）。
  it('rejects an ordinary direct call on the CodeModeOnly surface', async () => {
    const execute = vi.fn();
    const { run, completed, call } = setup(
      [new MockTool({ name: 'read_probe', kind: Kind.Read, execute })],
      { exec: false },
    );

    await run('direct-read', 'prompt-direct-read', undefined, {
      name: 'read_probe',
    });

    expect(execute).not.toHaveBeenCalled();
    await vi.waitFor(() => expect(completed).toHaveBeenCalledOnce());
    expect(call()?.status).toBe('error');
    expect(JSON.stringify(call()?.response.responseParts)).toContain(
      'unavailable on this CodeModeOnly call surface',
    );
  });

  // 【補足】サブエージェント等で codeModeAllowedToolNames が read_probe のみに制限されている場合:
  //   1. private メソッド dispatchCodeModeTool を（型を外して）直接呼んでも write_probe は 'not callable from exec' で拒否
  //   2. ゲストから tools.write_probe を呼ぶと「未知のツール」扱いになり、read_probe だけが実行される
  // 二重の防御（束縛計画からの除外とスケジューラー側の検査）が両方効いていることを確認する。
  it('enforces a restricted agent allowlist inside exec', async () => {
    const read = vi.fn().mockResolvedValue({
      llmContent: 'read ok',
      returnDisplay: 'read ok',
    });
    const write = vi.fn();
    const { scheduler, run, call, fnResponse } = setup([
      new MockTool({ name: 'read_probe', kind: Kind.Read, execute: read }),
      new MockTool({ name: 'write_probe', kind: Kind.Edit, execute: write }),
    ]);
    const restricted = { codeModeAllowedToolNames: ['read_probe'] };

    await expect(
      (
        scheduler as unknown as {
          dispatchCodeModeTool: (...args: unknown[]) => Promise<unknown>;
        }
      ).dispatchCodeModeTool(
        'write_probe',
        {},
        {
          callId: 'exec-restricted-dispatch',
          name: 'exec',
          args: {},
          isClientInitiated: false,
          prompt_id: 'prompt-restricted',
          ...restricted,
        },
        new AbortController().signal,
      ),
    ).rejects.toThrow('not callable from exec');

    await run(
      'exec-restricted',
      'prompt-restricted',
      `
            try { await tools.write_probe({}); }
            catch (error) { text(error.message); }
            return (await tools.read_probe({})).output;
          `,
      restricted,
    );

    expect(read).toHaveBeenCalledOnce();
    expect(write).not.toHaveBeenCalled();
    expect(call().status).toBe('success');
    expect(fnResponse()?.response?.['output']).toContain(
      'Unknown or unavailable code mode tool: write_probe',
    );
  }, 10_000);
});
