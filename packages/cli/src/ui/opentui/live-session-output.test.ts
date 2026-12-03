/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: OpenTUI 版の対話セッション（./live-session.ts の
// livePromptEvents()）が、デュアル出力（dual output）ブリッジ経由で書き出す stream-json の
// 内容を検証するテスト。
// - DualOutputBridge（../../dualOutput/DualOutputBridge.ts）は本物を使い、一時ディレクトリの
//   events.jsonl に実際に書かせてから、1 行 1 JSON（JSON Lines）として読み戻して中身を確かめる。
// - 一方、モデル（client.sendMessageStream）、ツールスケジューラ、@path 展開、vision ブリッジ、
//   Mod の最終化処理はモックにして、テストごとに挙動を差し替えられるようにしている。
// 検証の観点は大きく 3 つ:
//   1. モデル出力（thought/text の差分、最終メッセージ）が順序どおり・重複なく出ること
//   2. ツール呼び出しと権限確認（control_request / control_response）が正しく対になること
//   3. ステアリング（ターン途中の追加入力）が core に受理されたときだけ出力されること
// どのケースでも「古いターン（stale）の遅れたコールバックが、後続ターンの出力を汚さない」ことを
// 重視している。外部の読み手（IDE 連携など）がこの JSON を信頼して状態を組み立てるため。

import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Part } from '@google/genai';
import { SendMessageType } from '@qwen-code/qwen-code-core/core/client.js';
import { LlmEventType } from '@qwen-code/qwen-code-core/core/turn.js';
import { MockTool } from '@qwen-code/qwen-code-core/test-utils/mock-tool.js';
import { makeFakeConfig } from '@qwen-code/qwen-code-core/test-utils/config.js';
import { ToolRegistry } from '@qwen-code/qwen-code-core/tools/tool-registry.js';
import { ToolErrorType } from '@qwen-code/qwen-code-core/utils/tool-error-type.js';
import type {
  Config,
  ServerLlmStreamEvent,
  SendMessageOptions,
  ToolCallRequestInfo,
} from '@qwen-code/qwen-code-core';
import type {
  InteractiveModToolScheduler,
  InteractiveToolCall,
  InteractiveCompletedToolCall,
} from '../../services/interactive-mod-tool-scheduler.js';
import { DualOutputBridge } from '../../dualOutput/DualOutputBridge.js';
import type {
  CLIMessage,
  CLIAssistantMessage,
  CLIUserMessage,
  CLIPartialAssistantMessage,
  ControlMessage,
} from '../../nonInteractive/types.js';
import {
  livePromptEvents,
  type LivePromptOptions,
  type PreparedLiveRequest,
} from './live-session.js';

// 【補足】スケジューラのコンストラクタ第 1 引数（onToolCallsUpdate / onAllToolCallsComplete
// などのコールバックを含む）の型。ConstructorParameters<typeof X>[0] は「クラス X の
// コンストラクタ引数タプルの 0 番目」を取り出す TypeScript のユーティリティ型。
type SchedulerOptions = ConstructorParameters<
  typeof InteractiveModToolScheduler
>[0];
// 【補足】モック関数の置き場。vi.mock() のファクトリはファイル先頭へ巻き上げ（hoist）られ、
// 通常の const より先に実行されるため、ファクトリ内から参照する値は vi.hoisted() で作る必要がある。
// - schedule: ツールスケジューラの schedule()。テストごとに「どの状態遷移を通知するか」を差し替える
// - expand: @path 展開（handleAtCommand）
// - vision: 画像をテキストへ変換する vision ブリッジ（runVisionBridge）
// - finalize: Mod 経由のツール応答を確定する finalizeToolResponses
const control = vi.hoisted(() => ({
  schedule: vi.fn(),
  expand: vi.fn(),
  vision: vi.fn(),
  finalize: vi.fn(),
}));
// 【補足】Mod セッションは無し（null）として扱い、Mod 固有の分岐は各テストが
// nativeAttemptsObserved フラグ付きの呼び出しを渡すことで個別に再現する。
vi.mock('../../services/interactive-mod-session.js', () => ({
  getInteractiveModSession: () => null,
}));
// 【補足】スケジューラを薄い偽物に差し替え、schedule() の処理を control.schedule へ委譲する。
// コンストラクタで受け取った options（コールバック群）も渡すので、テスト側から
// onToolCallsUpdate（途中経過）や onAllToolCallsComplete（完了）を任意の順で呼べる。
vi.mock('../../services/interactive-mod-tool-scheduler.js', () => ({
  InteractiveModToolScheduler: class {
    constructor(private readonly options: SchedulerOptions) {}
    schedule(requests: ToolCallRequestInfo[], signal: AbortSignal) {
      return control.schedule(this.options, requests, signal);
    }
  },
}));
vi.mock('../hooks/atCommandProcessor.js', () => ({
  handleAtCommand: (options: unknown) => control.expand(options),
}));
// 【補足】core パッケージは本物を読み込んだ上で（importOriginal）、runVisionBridge と
// finalizeToolResponses の 2 つだけをモックへ置き換える部分モック。
vi.mock('@qwen-code/qwen-code-core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@qwen-code/qwen-code-core')>()),
  runVisionBridge: (options: unknown) => control.vision(options),
  finalizeToolResponses: (...args: unknown[]) => control.finalize(...args),
}));

// 【補足】events.jsonl の 1 行分（1 フレーム）。通常メッセージか、権限確認などの制御メッセージ。
type Frame = CLIMessage | ControlMessage;
// 【補足】以下はテスト用のヘルパー群。
// content(): モデルがテキストを返したことを表すストリームイベントを作る。
// request / tool: 共通で使う read_file ツール呼び出し要求とモックツール。
// completed(): 完了済みツール呼び出し（success/error/cancelled）を作る。
// waiting(): ユーザーの承認待ち（awaiting_approval）状態のツール呼び出しを作る。
const content = (value: string): ServerLlmStreamEvent => ({
  type: LlmEventType.Content,
  value,
});
const request: ToolCallRequestInfo = {
  callId: 'call-one',
  name: 'read_file',
  args: { file_path: '/owned/input' },
  isClientInitiated: false,
  prompt_id: 'prompt-one',
};
const tool = new MockTool({ name: request.name });
function completed(
  status: 'success' | 'error' | 'cancelled' = 'success',
  id = request.callId,
): InteractiveCompletedToolCall {
  return {
    request: { ...request, callId: id },
    status,
    tool,
    invocation: tool.build(request.args),
    response: {
      callId: id,
      resultDisplay: 'tool-result',
      responseParts: [
        {
          functionResponse: {
            id,
            name: request.name,
            response: { output: 'tool-result' },
          },
        },
      ],
      error: status === 'error' ? new Error('tool-failure') : undefined,
      errorType:
        status === 'error' ? ToolErrorType.EXECUTION_FAILED : undefined,
    },
  };
}
function waiting(id = request.callId): InteractiveToolCall {
  return {
    status: 'awaiting_approval',
    request: { ...request, callId: id },
    tool,
    invocation: tool.build(request.args),
    confirmationDetails: {
      type: 'info',
      title: 'Read?',
      prompt: 'Read?',
      onConfirm: async () => {},
    },
  };
}
// 【補足】フレーム抽出用ヘルパー。filter の `(frame): frame is X => ...` は型ガード（type guard）で、
// 戻り値の配列要素の型を X に絞り込める（Java のキャスト不要な instanceof 絞り込みに近い）。
// assistants: モデル応答、users: ユーザー入力/ツール結果、userBlocks: user のコンテンツブロックを平坦化、
// streamEvents: 部分出力（stream_event）の中身のイベントだけを取り出す。
function assistants(frames: Frame[]) {
  return frames.filter(
    (frame): frame is CLIAssistantMessage => frame.type === 'assistant',
  );
}
function users(frames: Frame[]) {
  return frames.filter(
    (frame): frame is CLIUserMessage => frame.type === 'user',
  );
}
function userBlocks(frames: Frame[]) {
  return users(frames).flatMap((frame) => {
    if (typeof frame.message.content === 'string')
      throw new Error('expected structured user content');
    return frame.message.content;
  });
}
function streamEvents(frames: Frame[]) {
  return frames
    .filter(
      (frame): frame is CLIPartialAssistantMessage =>
        frame.type === 'stream_event',
    )
    .map((frame) => frame.event);
}
// 【補足】非同期ジェネレーター（AsyncGenerator）を最後まで回し切る。livePromptEvents() は
// 呼び出し側が取り出さない限り処理が進まない（pull 型）ため、テストでは中身を捨てつつ全部読む。
async function drain(generator: AsyncGenerator<unknown>) {
  for await (const _event of generator) {
    /* drain the actual producer */
    // （実際の生成側を最後まで取り出す）
  }
}

// 【補足】afterEach で後始末するため、作った一時ディレクトリとブリッジを記録しておく。
const roots: string[] = [];
const bridges: DualOutputBridge[] = [];
// 【補足】テスト環境（ハーネス）を組み立てる。
// 引数 send: モデル呼び出し（client.sendMessageStream）の偽実装。ジェネレーター関数を渡し、
//   yield したものがモデルからのストリームイベントになる。
// 引数 visionModel: 既定の vision ブリッジ用モデル（指定時のみ画像変換経路が有効になる）。
// 戻り値:
//   - run(): livePromptEvents() を実際の DualOutputBridge 付きで実行して最後まで流す
//   - frames(): ブリッジを閉じて events.jsonl を読み戻し、共通の不変条件
//     （末尾改行あり・ANSI エスケープ無し・session_start と session_end がちょうど 1 回ずつ
//     先頭/末尾にある）を確認したうえでフレーム配列を返す
//   - client / recorder: 呼び出し回数などを検証するためのモック
function setup(
  send: (...args: unknown[]) => unknown,
  visionModel?: { id: string },
) {
  const root = mkdtempSync(join(tmpdir(), 'opentui-output-'));
  roots.push(root);
  const path = join(root, 'events.jsonl');
  const recorder = {
    recordMidTurnUserMessage: vi.fn(),
    recordToolResult: vi.fn(),
  };
  const client = {
    sendMessageStream: vi.fn(send),
    isInitialized: () => true,
    getChat: () => ({ getGenerationConfig: () => ({ tools: [] }) }),
    addHistory: vi.fn(async () => {}),
    getHistoryToolCallFingerprints: () => [],
    recordCompletedToolCall: vi.fn(),
  };
  const config = {
    initialize: vi.fn(async () => {}),
    getGeminiClient: () => client,
    getSessionId: () => 'session-output',
    getModel: () => 'test-model',
    getMaxSessionTurns: () => 10,
    getContentGeneratorConfig: () => ({ authType: 'openai' }),
    getDefaultVisionBridgeModel: () => visionModel,
    getChatRecordingService: () => recorder,
    getDebugLogger: () => ({
      debug: () => {},
      warn: () => {},
      error: () => {},
    }),
  } as unknown as Config;
  // 【補足】ブリッジは本物。JSON 化・書き出しの実装（StreamJsonOutputAdapter）まで含めて検証する。
  const bridge = new DualOutputBridge(config, { filePath: path });
  bridges.push(bridge);
  return {
    config,
    client,
    bridge,
    recorder,
    run: (
      prompt: string | Part[] = 'hello',
      options: LivePromptOptions = {},
      signal?: AbortSignal,
    ) =>
      drain(
        livePromptEvents(config, prompt, signal, {
          ...options,
          dualOutput: bridge,
        }),
      ),
    async frames(): Promise<Frame[]> {
      await bridge.shutdown();
      const raw = readFileSync(path, 'utf8');
      expect(raw.endsWith('\n')).toBe(true);
      expect(raw).not.toContain('\x1b');
      const frames: Frame[] = raw
        .trimEnd()
        .split('\n')
        .map((line) => JSON.parse(line));
      expect(frames[0]).toMatchObject({
        type: 'system',
        subtype: 'session_start',
      });
      expect(frames.at(-1)).toMatchObject({
        type: 'system',
        subtype: 'session_end',
      });
      expect(
        frames.filter(
          (frame) =>
            frame.type === 'system' && frame.subtype === 'session_start',
        ),
      ).toHaveLength(1);
      expect(
        frames.filter(
          (frame) => frame.type === 'system' && frame.subtype === 'session_end',
        ),
      ).toHaveLength(1);
      return frames;
    },
  };
}

// 【補足】各テストの既定挙動:
// - @path 展開は常に 'expanded-file' に置き換えて続行
// - スケジューラは即座に read_file を success で完了させる
// - finalize は受け取った呼び出しをそのまま返す（Mod による変換なし）
// afterEach ではブリッジを閉じ、一時ディレクトリを削除する。
beforeEach(() => {
  vi.clearAllMocks();
  control.expand.mockResolvedValue({
    processedQuery: [{ text: 'expanded-file' }],
    shouldProceed: true,
  });
  control.schedule.mockImplementation(async (options: SchedulerOptions) => {
    await options.onAllToolCallsComplete([completed()]);
  });
  control.finalize.mockImplementation(
    async (_config: unknown, calls: unknown[]) => calls,
  );
});
afterEach(async () => {
  await Promise.all(bridges.splice(0).map((bridge) => bridge.shutdown()));
  for (const root of roots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

// 【補足】モデル出力とユーザー入力が、本物の JSON 書き出し器を通して正しく出力されるかの検証。
describe('OpenTUI live output through the real JSON writer', () => {
  // 【補足】思考（thought）とテキストの差分が順序どおり stream_event に出て、最終的な assistant
  // メッセージでは連結されて 1 回だけ出ること。message_start/stop も 1 回ずつ。
  // result フレームはセッション単位の終端なので、ターン単位のこの経路では出ないことも確認する。
  it('preserves ordered thought/text deltas and final content exactly once', async () => {
    const h = setup(function* () {
      yield { type: 'thought', value: { subject: '', description: 'think-' } };
      yield { type: 'thought', value: { subject: '', description: 'once' } };
      yield content('answer-');
      yield content('once');
    });
    await h.run();
    const frames = await h.frames();
    expect(users(frames).map((frame) => frame.message.content)).toEqual([
      [{ type: 'text', text: 'hello' }],
    ]);
    expect(
      assistants(frames).flatMap((frame) => frame.message.content),
    ).toEqual([
      { type: 'thinking', thinking: 'think-once', signature: '' },
      { type: 'text', text: 'answer-once' },
    ]);
    const events = streamEvents(frames);
    expect(
      events
        .filter((event) => event.type === 'content_block_delta')
        .map((event) => event.delta),
    ).toEqual([
      { type: 'thinking_delta', thinking: 'think-' },
      { type: 'thinking_delta', thinking: 'once' },
      { type: 'text_delta', text: 'answer-' },
      { type: 'text_delta', text: 'once' },
    ]);
    expect(
      events.filter((event) => event.type === 'message_start'),
    ).toHaveLength(1);
    expect(
      events.filter((event) => event.type === 'message_stop'),
    ).toHaveLength(1);
    expect(frames.filter((frame) => frame.type === 'result')).toEqual([]);
  });

  // 【補足】ユーザーが打った "@owned" という別名ではなく、@path 展開後の内容と添付画像
  // （実際にモデルへ送ったもの）が user フレームに出ること。外部の読み手がモデル入力を正確に再現できるように。
  it('emits the prepared @ expansion and attached bytes, not the typed alias', async () => {
    const h = setup(function* () {});
    const image = { inlineData: { mimeType: 'image/png', data: 'aW1hZ2U=' } };
    await h.run([{ text: '@owned' }, image], { submittedPrompt: '@owned' });
    expect(h.client.sendMessageStream.mock.calls[0][0]).toEqual([
      { text: 'expanded-file' },
      image,
    ]);
    expect(users(await h.frames())[0].message.content).toEqual([
      { type: 'text', text: 'expanded-file' + JSON.stringify(image) },
    ]);
  });

  // 【補足】submittedPrompt が無い（= 人が入力したものではなく生成されたプロンプト）場合は
  // "@generated" を @path として展開せず、そのまま 1 件の user として出すこと。
  it('does not re-expand generated @ content or invent an extra user from its UI echo', async () => {
    const h = setup(function* () {
      yield content('done');
    });
    await h.run('@generated');
    expect(control.expand).not.toHaveBeenCalled();
    expect(
      users(await h.frames()).map((frame) => frame.message.content),
    ).toEqual([[{ type: 'text', text: '@generated' }]]);
  });

  // 【補足】@path 展開が shouldProceed: false（続行しない）を返したら、モデルを呼ばず、
  // user も出さないこと。フレームは session_start / session_end の 2 つだけになる。
  it('does not emit an explicitly declined @ submission', async () => {
    control.expand.mockResolvedValue({
      processedQuery: null,
      shouldProceed: false,
    });
    const h = setup(function* () {
      yield content('must-not-run');
    });
    await h.run('@missing', { submittedPrompt: '@missing' });
    expect(h.client.sendMessageStream).not.toHaveBeenCalled();
    expect(await h.frames()).toHaveLength(2);
  });

  // 【補足】vision ブリッジ（画像を別の vision モデルでテキスト化する仕組み）が適用された場合、
  // 変換後のパーツがモデルに送られ、user フレームにも同じ変換後テキストが（既存アダプターの
  // 規則どおりテキスト連結で）出ること。
  it('mirrors the prepared vision description using the existing adapter projection', async () => {
    control.vision.mockResolvedValue({
      applied: true,
      status: 'ok',
      parts: [{ text: 'look' }, { text: 'converted-image' }],
      convertedCount: 1,
      omittedCount: 0,
      modelId: 'vision',
      egressOccurred: true,
    });
    const h = setup(function* () {}, { id: 'vision' });
    await h.run([
      { text: 'look' },
      { inlineData: { mimeType: 'image/png', data: 'aW1hZ2U=' } },
    ]);
    expect(control.vision).toHaveBeenCalledOnce();
    expect(h.client.sendMessageStream.mock.calls[0][0]).toEqual([
      { text: 'look' },
      { text: 'converted-image' },
    ]);
    expect(userBlocks(await h.frames())).toEqual([
      { type: 'text', text: 'lookconverted-image' },
    ]);
  });

  // 【補足】開始前に中断（abort）済みなら例外で終わり、モデル呼び出しも user 出力もしないこと。
  it('does not emit a user if cancellation wins before preparation', async () => {
    const abort = new AbortController();
    abort.abort();
    const h = setup(function* () {});
    await expect(h.run('cancelled', {}, abort.signal)).rejects.toBeDefined();
    expect(h.client.sendMessageStream).not.toHaveBeenCalled();
    expect(await h.frames()).toHaveLength(2);
  });

  // 【補足】it.each は同じテストを引数違いで繰り返す（JUnit の @ParameterizedTest に相当）。
  // 応答が空、ターン上限、トークン上限超過、ループ検出でモデル出力が無いまま終わったとき、
  // 中身の無い assistant を捏造して出さないこと。
  it.each([
    'empty',
    'max_session_turns',
    'session_token_limit_exceeded',
    'loop_detected',
  ])('does not fabricate an assistant for a %s early exit', async (kind) => {
    const h = setup(function* () {
      if (kind !== 'empty')
        yield {
          type: kind,
          value:
            kind === 'session_token_limit_exceeded'
              ? { currentTokens: 200, limit: 100 }
              : {},
        };
    });
    await h.run();
    const frames = await h.frames();
    expect(users(frames)).toHaveLength(1);
    expect(assistants(frames)).toEqual([]);
    expect(streamEvents(frames)).toEqual([]);
  });

  // 【補足】プロバイダー（モデル API）が途中で失敗しても、それまでの部分出力を assistant として
  // 確定し message_stop で閉じてから例外を伝えること。閉じないと読み手側でメッセージが開きっぱなしになる。
  it('finalizes partial output before propagating a provider failure', async () => {
    const failure = new Error('provider-failure');
    const h = setup(function* () {
      yield content('partial');
      throw failure;
    });
    await expect(h.run()).rejects.toBe(failure);
    const frames = await h.frames();
    expect(
      assistants(frames).flatMap((frame) => frame.message.content),
    ).toEqual([{ type: 'text', text: 'partial' }]);
    expect(streamEvents(frames).at(-1)).toEqual({ type: 'message_stop' });
  });

  // 【補足】ストリーム途中で中断されたら部分出力で閉じ、中断後に遅れて届いたチャンク
  // （'late-tail'）は出力に一切含めないこと。
  it('closes a partial on same-generation abort and rejects a late provider chunk', async () => {
    const abort = new AbortController();
    const h = setup(function* () {
      yield content('partial');
      abort.abort();
      yield content('late-tail');
    });
    await h.run('hello', {}, abort.signal);
    const frames = await h.frames();
    expect(
      assistants(frames).flatMap((frame) => frame.message.content),
    ).toEqual([{ type: 'text', text: 'partial' }]);
    expect(JSON.stringify(frames)).not.toContain('late-tail');
    expect(streamEvents(frames).at(-1)).toEqual({ type: 'message_stop' });
  });

  // 【補足】古いターンが無効化された（isCurrentTurn が false になった）後、ジェネレーター内で
  // 後続ターンの出力を始めてから古いターンのチャンク 'stale-tail' を流す。古いターンの処理が
  // 後続ターンの assistant に追記したり、勝手に確定（message_stop）したりしないことを確認する。
  // 期待値: 'old-partial' と 'new-partial-complete' の 2 メッセージで、message_stop も 2 回だけ。
  it('stale callbacks cannot append to or finalize the successor adapter', async () => {
    let current = true;
    const h = setup(function* () {
      yield content('old-partial');
      h.bridge.finalizeAssistantMessage();
      current = false;
      h.bridge.emitUserMessage([{ text: 'successor' }]);
      h.bridge.startAssistantMessage();
      h.bridge.processEvent(content('new-partial'));
      yield content('stale-tail');
    });
    await h.run('old', { isCurrentTurn: () => current });
    h.bridge.processEvent(content('-complete'));
    h.bridge.finalizeAssistantMessage();
    const frames = await h.frames();
    expect(
      assistants(frames).flatMap((frame) => frame.message.content),
    ).toEqual([
      { type: 'text', text: 'old-partial' },
      { type: 'text', text: 'new-partial-complete' },
    ]);
    expect(
      streamEvents(frames).filter((event) => event.type === 'message_stop'),
    ).toHaveLength(2);
  });

  // 【補足】準備段階で既に古いターンなら、モデル呼び出しも user 出力もしないこと。
  it('stale preparation cannot start a stream or publish a user', async () => {
    const h = setup(function* () {});
    await h.run('old', { isCurrentTurn: () => false });
    expect(h.client.sendMessageStream).not.toHaveBeenCalled();
    expect(await h.frames()).toHaveLength(2);
  });
});

// 【補足】ツールを 1 回挟む「2 往復」のモデル偽実装を作る。
// 1 回目の呼び出し: read_file のツール呼び出し要求（tool_call_request）を返して終了。
// 2 回目（ツール結果を送り返す継続呼び出し）: onContinuation に SendMessageOptions（第 4 引数）を
//   渡してから 'after-tool' を返す。ステアリングのテストではこのフックで steerInput を操作する。
function toolHop(onContinuation?: (options: SendMessageOptions) => void) {
  let hop = 0;
  return function* (...args: unknown[]) {
    if (++hop === 1) {
      yield { type: 'tool_call_request', value: request };
      return;
    }
    onContinuation?.(args[3] as SendMessageOptions);
    yield content('after-tool');
  };
}

// 【補足】ツール呼び出しの「論理的な結果」と、権限確認の「実際の状態遷移」が正しく出力されるかの検証。
// 権限確認は control_request（can_use_tool: 承認を求める）と control_response（allowed: 許可/拒否）の
// 対で出る。どんな遷移順でも 1 リクエストにつき 1 レスポンスであり、承認の証拠なしに allowed: true を
// 出さないことが重要（外部の読み手が誤って「許可された」と判断しないため）。
describe('logical tools and actual permission transitions', () => {
  // 【補足】ツール実行後の継続呼び出し（ツール結果をモデルへ返す送信）が失敗した場合、
  // onPreparedRequest で受け取った準備済みリクエストを retry に渡して再送すると、
  // ツールは再実行されず（execute 1 回のまま）、同じ内容が SendMessageType.Retry で送られること。
  // ここでは本物のスケジューラ（vi.importActual）と ToolRegistry を使って実行経路全体を通す。
  // 期待される sendMessageStream の 3 回: UserQuery（初回）→ ToolResult（失敗）→ Retry（成功）。
  it('retries a failed model-tool continuation without executing the tool again', async () => {
    const { InteractiveModToolScheduler: RealScheduler } =
      await vi.importActual<
        typeof import('../../services/interactive-mod-tool-scheduler.js')
      >('../../services/interactive-mod-tool-scheduler.js');
    control.schedule.mockImplementation(
      (
        options: SchedulerOptions,
        requests: ToolCallRequestInfo[],
        signal: AbortSignal,
      ) => new RealScheduler(options).schedule(requests, signal),
    );
    let attempt = 0;
    const h = setup(function* () {
      if (++attempt === 1) {
        yield {
          type: LlmEventType.ToolCallRequest,
          value: {
            callId: 'ordinary-tool-call',
            name: 'owned_restore',
            args: { owned: true },
            isClientInitiated: false,
            prompt_id: 'ordinary-tool',
          },
        };
        return;
      }
      if (attempt === 2) throw new Error('continuation failed');
      yield content('retried answer');
    });
    // 【補足】本物のスケジューラが必要とする機能を備えた Config を makeFakeConfig で作り、
    // Object.assign で setup() の偽メソッド（getGeminiClient 等）を上書きして合成する。
    // ツールレジストリには owned_restore というモックツールだけを登録する。
    const config = makeFakeConfig({
      targetDir: roots.at(-1)!,
      cwd: roots.at(-1)!,
      disableAllHooks: true,
      usageStatisticsEnabled: false,
    });
    Object.assign(config, h.config);
    const execute = vi.fn(async () => ({
      llmContent: 'restored-result',
      returnDisplay: 'restored-result',
    }));
    const registry = new ToolRegistry(config);
    registry.registerTool(new MockTool({ name: 'owned_restore', execute }));
    vi.spyOn(config, 'getToolRegistry').mockReturnValue(registry);
    const emitUser = vi.spyOn(h.bridge, 'emitUserMessage');
    const emitResult = vi.spyOn(h.bridge, 'emitToolResult');
    let prepared: PreparedLiveRequest | undefined;
    const options: LivePromptOptions = {
      promptId: 'ordinary-tool',
      dualOutput: h.bridge,
      onPreparedRequest: (request) => {
        prepared = request;
      },
    };
    try {
      await expect(
        drain(
          livePromptEvents(config, 'ordinary model prompt', undefined, options),
        ),
      ).rejects.toThrow('continuation failed');
      expect(execute).toHaveBeenCalledExactlyOnceWith({ owned: true });
      expect(emitUser).toHaveBeenCalledExactlyOnceWith([
        { text: 'ordinary model prompt' },
      ]);
      expect(emitResult).toHaveBeenCalledOnce();
      expect(prepared).toBeDefined();
      const failed = prepared!;
      expect(failed.content).toEqual([
        expect.objectContaining({
          functionResponse: expect.objectContaining({
            name: 'owned_restore',
            response: { output: 'restored-result' },
          }),
        }),
      ]);
      await drain(
        livePromptEvents(config, failed.content, undefined, {
          ...options,
          retry: failed,
        }),
      );
      expect(control.schedule).toHaveBeenCalledOnce();
      expect(execute).toHaveBeenCalledOnce();
      expect(emitResult).toHaveBeenCalledOnce();
      expect(emitUser).toHaveBeenCalledTimes(2);
      expect(emitUser).toHaveBeenLastCalledWith(failed.content);
      expect(h.client.sendMessageStream).toHaveBeenCalledTimes(3);
      expect(h.client.sendMessageStream.mock.calls[0][0]).toBe(
        'ordinary model prompt',
      );
      expect(h.client.sendMessageStream.mock.calls[0][3]).toEqual({
        type: SendMessageType.UserQuery,
      });
      for (const [index, type] of [
        SendMessageType.ToolResult,
        SendMessageType.Retry,
      ].entries()) {
        const call = h.client.sendMessageStream.mock.calls[index + 1];
        expect(call[0]).toBe(failed.content);
        expect(call[2]).toBe('ordinary-tool');
        expect(call[3]).toEqual({ type });
      }
      // 【補足】出力上の user は 3 件: 最初のプロンプト、ツール結果（tool_result）、
      // そしてリトライで再送したツール結果のテキスト表現。
      const frames = await h.frames();
      expect(users(frames)).toHaveLength(3);
      expect(users(frames)[0].message.content).toEqual([
        { type: 'text', text: 'ordinary model prompt' },
      ]);
      expect(users(frames)[1].message.content).toEqual([
        expect.objectContaining({
          type: 'tool_result',
          content: 'restored-result',
        }),
      ]);
      expect(users(frames)[2].message.content).toEqual([
        { type: 'text', text: 'restored-result' },
      ]);
    } finally {
      await config.shutdown({ strictResourceCleanup: true });
    }
  });

  // 【補足】options.toolCall（クライアント側から直接指定されたツール実行。例: 復元操作）は
  // ローカルで実行して結果を出力するだけで、モデルへは送らないこと（sendMessageStream 0 回、
  // onPreparedRequest も呼ばれない）。その後ユーザーが明示的に送った追質問だけが UserQuery として
  // モデルへ送られ、ツールが再実行されないことも確認する。
  it('finishes a client-restored tool locally and sends only an explicit follow-up', async () => {
    const { InteractiveModToolScheduler: RealScheduler } =
      await vi.importActual<
        typeof import('../../services/interactive-mod-tool-scheduler.js')
      >('../../services/interactive-mod-tool-scheduler.js');
    control.schedule.mockImplementation(
      (
        options: SchedulerOptions,
        requests: ToolCallRequestInfo[],
        signal: AbortSignal,
      ) => new RealScheduler(options).schedule(requests, signal),
    );
    const h = setup(function* () {
      yield content('explicit answer');
    });
    const config = makeFakeConfig({
      targetDir: roots.at(-1)!,
      cwd: roots.at(-1)!,
      disableAllHooks: true,
      usageStatisticsEnabled: false,
    });
    Object.assign(config, h.config);
    const execute = vi.fn(async () => ({
      llmContent: 'restored-result',
      returnDisplay: 'restored-result',
    }));
    const registry = new ToolRegistry(config);
    registry.registerTool(new MockTool({ name: 'owned_restore', execute }));
    vi.spyOn(config, 'getToolRegistry').mockReturnValue(registry);
    const emitUser = vi.spyOn(h.bridge, 'emitUserMessage');
    const emitResult = vi.spyOn(h.bridge, 'emitToolResult');
    const prepared = vi.fn();
    try {
      await drain(
        livePromptEvents(config, [], undefined, {
          promptId: 'restored-tool',
          toolCall: { name: 'owned_restore', args: { owned: true } },
          dualOutput: h.bridge,
          onPreparedRequest: prepared,
        }),
      );
      expect(execute).toHaveBeenCalledExactlyOnceWith({ owned: true });
      expect(control.schedule).toHaveBeenCalledOnce();
      expect(h.client.sendMessageStream).not.toHaveBeenCalled();
      expect(prepared).not.toHaveBeenCalled();
      expect(emitUser).not.toHaveBeenCalled();
      expect(emitResult).toHaveBeenCalledOnce();
      await drain(
        livePromptEvents(config, 'explain restored result', undefined, {
          promptId: 'explicit-followup',
          dualOutput: h.bridge,
        }),
      );
      expect(h.client.sendMessageStream).toHaveBeenCalledOnce();
      expect(h.client.sendMessageStream.mock.calls[0][0]).toBe(
        'explain restored result',
      );
      expect(h.client.sendMessageStream.mock.calls[0][3]).toEqual({
        type: SendMessageType.UserQuery,
      });
      expect(execute).toHaveBeenCalledOnce();
      expect(control.schedule).toHaveBeenCalledOnce();
      expect(emitResult).toHaveBeenCalledOnce();
      expect(emitUser).toHaveBeenCalledExactlyOnceWith([
        { text: 'explain restored result' },
      ]);
      const frames = await h.frames();
      expect(users(frames)).toHaveLength(2);
      expect(users(frames)[0].message.content).toEqual([
        expect.objectContaining({
          type: 'tool_result',
          content: 'restored-result',
        }),
      ]);
      expect(users(frames)[1].message.content).toEqual([
        { type: 'text', text: 'explain restored result' },
      ]);
      expect(
        assistants(frames).flatMap((frame) => frame.message.content),
      ).toEqual([{ type: 'text', text: 'explicit answer' }]);
    } finally {
      await config.shutdown({ strictResourceCleanup: true });
    }
  });

  // 【補足】ツール結果（tool_result を含む user）が 1 回だけ、ツール呼び出しを含む assistant と
  // 次の assistant の間に挟まって出ること。順序が崩れると読み手が会話を再構成できない。
  it('emits one logical result between tool-use and the next model message', async () => {
    const h = setup(toolHop());
    await h.run();
    const frames = await h.frames();
    expect(users(frames)).toHaveLength(2);
    expect(users(frames)[1].message.content).toEqual([
      expect.objectContaining({
        type: 'tool_result',
        tool_use_id: request.callId,
        is_error: false,
      }),
    ]);
    const toolResultIndex = frames.indexOf(users(frames)[1]);
    expect(toolResultIndex).toBeGreaterThan(
      frames.indexOf(assistants(frames)[0]),
    );
    expect(toolResultIndex).toBeLessThan(
      frames.indexOf(assistants(frames).at(-1)!),
    );
    expect(h.client.sendMessageStream).toHaveBeenCalledTimes(2);
  });

  // 【補足】承認待ちが重複通知され、完了直後に呼び出し一覧が空になる、という乱れた順の通知でも
  // control_request / control_response がちょうど 1 対だけ出ること。allowed は success のときだけ true。
  // cancelled のときはモデルへの継続送信を行わず（呼び出し 1 回）、代わりに履歴へ追加（addHistory）する。
  it.each(['success', 'error', 'cancelled'] as const)(
    'pairs the actual %s transition once even when the call list immediately disappears',
    async (status) => {
      control.schedule.mockImplementation(async (options: SchedulerOptions) => {
        options.onToolCallsUpdate?.([waiting()]);
        options.onToolCallsUpdate?.([waiting()]);
        options.onToolCallsUpdate?.([completed(status)]);
        options.onToolCallsUpdate?.([]);
        await options.onAllToolCallsComplete([completed(status)]);
      });
      const h = setup(toolHop());
      await h.run();
      const frames = await h.frames();
      const requests = frames.filter(
        (frame) => frame.type === 'control_request',
      );
      const responses = frames.filter(
        (frame) => frame.type === 'control_response',
      );
      expect(requests).toHaveLength(1);
      expect(responses).toHaveLength(1);
      expect(requests[0]).toMatchObject({
        request: {
          subtype: 'can_use_tool',
          tool_use_id: request.callId,
          tool_name: request.name,
          input: request.args,
        },
      });
      expect(responses[0]).toMatchObject({
        response: {
          request_id: requests[0].request_id,
          response: { allowed: status === 'success' },
        },
      });
      if (status === 'cancelled') {
        expect(h.client.sendMessageStream).toHaveBeenCalledTimes(1);
        expect(users(frames)).toHaveLength(1);
        expect(h.client.addHistory).toHaveBeenCalledOnce();
      }
    },
  );

  // 【補足】終端状態の更新通知が来ないまま一覧が空になっても、onAllToolCallsComplete で渡された
  // 完了結果（ここでは cancelled）を根拠に allowed: false のレスポンスを 1 件出すこと。
  it('uses completed-call evidence when the pending list clears without a terminal update', async () => {
    control.schedule.mockImplementation(async (options: SchedulerOptions) => {
      options.onToolCallsUpdate?.([waiting()]);
      options.onToolCallsUpdate?.([]);
      await options.onAllToolCallsComplete([completed('cancelled')]);
    });
    const h = setup(toolHop());
    await h.run();
    const responses = (await h.frames()).filter(
      (frame) => frame.type === 'control_response',
    );
    expect(responses).toHaveLength(1);
    expect(responses[0]).toMatchObject({
      response: { response: { allowed: false } },
    });
  });

  // 【補足】MOD（Mod ミドルウェア経由のツール実行）では、完了したネイティブ試行がミドルウェア確定まで
  // 'scheduled' のプレースホルダーに隠される。中断後にこのプレースホルダーが来ても「承認された」と
  // 誤解して allowed: true を出さず、最終的なキャンセルを待って allowed: false を 1 件だけ出すこと。
  it('does not approve a MOD scheduled placeholder after abort while final cancellation is pending', async () => {
    const abort = new AbortController();
    const h = setup(toolHop());
    const response = vi.spyOn(h.bridge, 'emitControlResponse');
    control.schedule.mockImplementation(async (options: SchedulerOptions) => {
      options.onToolCallsUpdate?.([waiting()]);
      abort.abort();
      options.onToolCallsUpdate?.([
        { status: 'scheduled', request, nativeAttemptsObserved: true },
      ]);
      expect(response).not.toHaveBeenCalled();
      await options.onAllToolCallsComplete([completed('cancelled')]);
    });
    await h.run('initial', {}, abort.signal);
    const frames = await h.frames();
    const responses = frames.filter(
      (frame) => frame.type === 'control_response',
    );
    expect(responses).toHaveLength(1);
    expect(responses[0]).toMatchObject({
      response: { response: { allowed: false } },
    });
    expect(h.client.sendMessageStream).toHaveBeenCalledOnce();
  });

  // 【補足】ターンを中断していなくても、MOD のプレースホルダー段階ではレスポンスを出さず、
  // 実際の結果（cancelled / error）が確定してから allowed: false を出すこと。
  it.each(['cancelled', 'error'] as const)(
    'waits for the actual MOD %s decision without requiring a turn abort',
    async (status) => {
      const h = setup(toolHop());
      const response = vi.spyOn(h.bridge, 'emitControlResponse');
      control.schedule.mockImplementation(async (options: SchedulerOptions) => {
        options.onToolCallsUpdate?.([
          { ...waiting(), nativeAttemptsObserved: true },
        ]);
        options.onToolCallsUpdate?.([
          { status: 'scheduled', request, nativeAttemptsObserved: true },
        ]);
        expect(response).not.toHaveBeenCalled();
        const result = { ...completed(status), nativeAttemptsObserved: true };
        options.onToolCallsUpdate?.([result]);
        await options.onAllToolCallsComplete([result]);
      });
      await h.run();
      const frames = await h.frames();
      const requests = frames.filter(
        (frame) => frame.type === 'control_request',
      );
      const responses = frames.filter(
        (frame) => frame.type === 'control_response',
      );
      expect(requests).toHaveLength(1);
      expect(responses).toHaveLength(1);
      expect(responses[0]).toMatchObject({
        response: {
          request_id: requests[0].request_id,
          response: { allowed: false },
        },
      });
    },
  );

  // 【補足】呼び出しが一覧から消え、完了結果にも含まれない場合、それを承認とみなして
  // レスポンスを出してはいけない（リクエスト 1・レスポンス 0 のまま）。
  it('never interprets a vanished call as approval', async () => {
    control.schedule.mockImplementation(async (options: SchedulerOptions) => {
      options.onToolCallsUpdate?.([waiting()]);
      options.onToolCallsUpdate?.([]);
      await options.onAllToolCallsComplete([]);
    });
    const h = setup(toolHop());
    await h.run();
    const frames = await h.frames();
    expect(
      frames.filter((frame) => frame.type === 'control_request'),
    ).toHaveLength(1);
    expect(
      frames.filter((frame) => frame.type === 'control_response'),
    ).toHaveLength(0);
  });

  // 【補足】一度承認された後（invocation 付きの scheduled = 実際に実行へ進んだ）、フックが再度
  // 承認を求めた場合、それぞれ別の request_id で 2 対出ること。1 回目は allowed: true、
  // 2 回目は最終的にキャンセルされたので allowed: false。MOD の有無どちらでも同じ挙動。
  it.each([false, true])(
    'pairs each native hook re-ask, including MOD=%s',
    async (nativeAttemptsObserved) => {
      control.schedule.mockImplementation(async (options: SchedulerOptions) => {
        options.onToolCallsUpdate?.([waiting()]);
        options.onToolCallsUpdate?.([
          {
            status: 'scheduled',
            request,
            nativeAttemptsObserved,
            tool,
            invocation: tool.build(request.args),
          },
        ]);
        options.onToolCallsUpdate?.([waiting()]);
        options.onToolCallsUpdate?.([completed('cancelled')]);
        await options.onAllToolCallsComplete([completed('cancelled')]);
      });
      const h = setup(toolHop());
      await h.run();
      const frames = await h.frames();
      const requests = frames.filter(
        (frame) => frame.type === 'control_request',
      );
      const responses = frames.filter(
        (frame) => frame.type === 'control_response',
      );
      expect(requests).toHaveLength(2);
      expect(responses).toHaveLength(2);
      expect(requests[0].request_id).not.toBe(requests[1].request_id);
      expect(responses).toMatchObject([
        {
          response: {
            request_id: requests[0].request_id,
            response: { allowed: true },
          },
        },
        {
          response: {
            request_id: requests[1].request_id,
            response: { allowed: false },
          },
        },
      ]);
    },
  );

  // 【補足】成功とキャンセルが混在する場合は両方の tool_result を 1 回ずつ出すこと
  // （全件キャンセル時だけ結果送信を省く既存の規則は維持する）。
  it('emits mixed results once, while preserving the all-cancelled omission', async () => {
    control.schedule.mockImplementation(async (options: SchedulerOptions) => {
      await options.onAllToolCallsComplete([
        completed(),
        completed('cancelled', 'call-two'),
      ]);
    });
    const h = setup(toolHop());
    await h.run();
    const results = userBlocks(await h.frames()).filter(
      (block) => block.type === 'tool_result',
    );
    expect(results.map((block) => block.tool_use_id)).toEqual([
      'call-one',
      'call-two',
    ]);
  });

  // 【補足】MOD 経由の呼び出しでは finalizeToolResponses() が確定した最終パーツ（finalParts）を、
  // モデルへの継続送信・チャット記録（recordToolResult）・dual output の tool_result の
  // すべてで同じく使うこと。tool_result の content は表示用テキスト（resultDisplay）が
  // 空でなければそれを、空なら最終パーツの output を使う（$label で 2 パターン検証）。
  it.each([
    {
      label: 'nonempty',
      resultDisplay: 'tool-result',
      expectedContent: 'tool-result',
    },
    {
      label: 'empty',
      resultDisplay: '',
      expectedContent: 'final-logical-output',
    },
  ])(
    'keeps finalized MOD parts and projects the $label display once',
    async ({ resultDisplay, expectedContent }) => {
      const finalParts: Part[] = [
        {
          functionResponse: {
            id: request.callId,
            name: request.name,
            response: { output: 'final-logical-output' },
          },
        },
      ];
      const call = { ...completed(), nativeAttemptsObserved: true };
      call.response.resultDisplay = resultDisplay;
      control.finalize.mockResolvedValue([{ responseParts: finalParts }]);
      control.schedule.mockImplementation(async (options: SchedulerOptions) => {
        await options.onAllToolCallsComplete([call]);
      });
      const h = setup(toolHop());
      const emitToolResult = vi.spyOn(h.bridge, 'emitToolResult');
      await h.run();

      expect(control.finalize).toHaveBeenCalledOnce();
      expect(control.finalize).toHaveBeenCalledWith(h.config, [
        {
          callId: request.callId,
          toolName: request.name,
          responseParts: call.response.responseParts,
          persistedOutputFiles: undefined,
          artifacts: undefined,
        },
      ]);
      expect(emitToolResult).toHaveBeenCalledOnce();
      expect(emitToolResult).toHaveBeenCalledWith(
        request,
        expect.objectContaining({ responseParts: finalParts, resultDisplay }),
      );
      expect(h.client.sendMessageStream).toHaveBeenCalledTimes(2);
      expect(h.client.sendMessageStream.mock.calls[1][0]).toEqual(finalParts);
      expect(h.client.sendMessageStream.mock.calls[1][3]).toEqual({
        type: SendMessageType.ToolResult,
      });
      expect(h.recorder.recordToolResult).toHaveBeenCalledOnce();
      expect(h.recorder.recordToolResult).toHaveBeenCalledWith(
        finalParts,
        expect.objectContaining({ callId: request.callId, resultDisplay }),
        undefined,
      );

      const frames = await h.frames();
      const results = userBlocks(frames).filter(
        (block) => block.type === 'tool_result',
      );
      expect(results).toEqual([
        {
          type: 'tool_result',
          tool_use_id: request.callId,
          is_error: false,
          content: expectedContent,
        },
      ]);
      const toolResultIndex = frames.indexOf(users(frames)[1]);
      expect(toolResultIndex).toBeGreaterThan(
        frames.indexOf(assistants(frames)[0]),
      );
      expect(toolResultIndex).toBeLessThan(
        frames.indexOf(assistants(frames).at(-1)!),
      );
    },
  );

  // 【補足】ツール実行中にターンが古くなった場合、その後のツール完了や権限更新は
  // 何も出力せず（control_* 0 件、ツール結果の user 無し）、継続送信も行わないこと。
  it('does not let stale tool completion or permission updates touch a successor', async () => {
    let current = true;
    control.schedule.mockImplementation(async (options: SchedulerOptions) => {
      current = false;
      options.onToolCallsUpdate?.([waiting()]);
      await options.onAllToolCallsComplete([completed()]);
    });
    const h = setup(toolHop());
    await h.run('old', { isCurrentTurn: () => current });
    const frames = await h.frames();
    expect(frames.filter((frame) => frame.type.startsWith('control_'))).toEqual(
      [],
    );
    expect(users(frames)).toHaveLength(1);
    expect(h.client.sendMessageStream).toHaveBeenCalledOnce();
  });
});

// 【補足】ステアリング（ターン途中にユーザーが追加で送る入力）の出力タイミングの検証。
// drainSteering で取り出したテキストは、ツール結果と一緒にモデルへ送られる。core がそれを履歴に
// 受け入れたとき（steerInput.accept）に初めて user として出力・記録し、送れなかったとき
// （steerInput.restore）はキューへ戻す（restoreSteering）。取り出しただけでは出力しない。
describe('SteerInput history acceptance', () => {
  // 【補足】accept / restore をわざと 2 回ずつ呼んでも処理は 1 回だけであること（冪等性）。
  it.each(['accept', 'restore'] as const)(
    'only publishes steering after core %s, never on drain',
    async (decision) => {
      const restore = vi.fn();
      const h = setup(
        toolHop((options) => {
          options.steerInput?.[decision]();
          options.steerInput?.[decision]();
        }),
      );
      await h.run('initial', {
        drainSteering: () => [{ text: 'steered', content: 'steered' }],
        restoreSteering: restore,
      });
      const text = userBlocks(await h.frames())
        .filter((block) => block.type === 'text')
        .map((block) => block.text);
      expect(text).toEqual(
        decision === 'accept' ? ['initial', 'steered'] : ['initial'],
      );
      expect(h.recorder.recordMidTurnUserMessage).toHaveBeenCalledTimes(
        decision === 'accept' ? 1 : 0,
      );
      expect(restore).toHaveBeenCalledTimes(decision === 'restore' ? 1 : 0);
    },
  );

  // 【補足】ターンが古くなった後に accept が届いても、後続ターンの記録に混ぜないこと。
  it('rejects a late accepted steer after reset without recording into a successor', async () => {
    let current = true;
    const h = setup(
      toolHop((options) => {
        current = false;
        options.steerInput?.accept();
        options.steerInput?.accept();
      }),
    );
    await h.run('initial', {
      isCurrentTurn: () => current,
      drainSteering: () => [{ text: 'late-steer', content: 'late-steer' }],
    });
    expect(h.recorder.recordMidTurnUserMessage).not.toHaveBeenCalled();
    expect(
      userBlocks(await h.frames()).filter((block) => block.type === 'text'),
    ).toEqual([{ type: 'text', text: 'initial' }]);
  });

  // 【補足】継続送信が履歴追加の前に同期的に失敗した場合、取り出したステアリングは
  // restoreSteering でキューへ戻され、出力には現れないこと（入力が失われも二重送信もされない）。
  it('does not publish restored steering after a synchronous continuation failure', async () => {
    let hop = 0;
    const restore = vi.fn();
    const h = setup(function* () {
      if (++hop === 1) {
        yield { type: 'tool_call_request', value: request };
        return;
      }
      throw new Error('before-history');
    });
    await expect(
      h.run('initial', {
        drainSteering: () => [{ text: 'pending', content: 'pending' }],
        restoreSteering: restore,
      }),
    ).rejects.toThrow('before-history');
    expect(restore).toHaveBeenCalledOnce();
    expect(
      userBlocks(await h.frames()).filter((block) => block.type === 'text'),
    ).toEqual([{ type: 'text', text: 'initial' }]);
  });
});
