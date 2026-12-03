/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Config } from '@qwen-code/qwen-code-core/config/config.js';
import type { ModToolCall } from '@qwen-code/qwen-code-core/mods/tool-events.js';
import { convertClaudePluginPackage } from '@qwen-code/qwen-code-core/extension/claude-converter.js';
import { OutputFormat } from '@qwen-code/qwen-code-core/output/types.js';
import {
  MOD_END_TIMEOUT_MS,
  MOD_MAX_BYTES,
  type ModCommand,
  type ModLog,
  type ModHostReads,
  type ModModelHost,
  type ModPromptSubmit,
  type ModPromptSubmitted,
  type ModQueuedPrompt,
  type ModSessionFacts,
  type ModTurnComplete,
  type ModTurnStart,
} from '@qwen-code/qwen-code-core/mods/types.js';
import {
  EVENT_API_RESPONSE,
  uiTelemetryService,
  type UiEvent,
} from '@qwen-code/qwen-code-core/telemetry/uiTelemetry.js';
import { setGenAiUsageProvenance } from '@qwen-code/qwen-code-core/telemetry/gen-ai-usage.js';
import { validateResult } from '@qwen-code/qwen-code-core/mods/dispatch.js';
import {
  LlmEventType,
  type ServerLlmStreamEvent,
} from '@qwen-code/qwen-code-core/core/turn.js';
import { LlmChat } from '@qwen-code/qwen-code-core/core/llm-chat.js';
import { getAutoMemorySnapshot } from '@qwen-code/qwen-code-core/memory/request-context.js';
import type { GenerateContentResponseUsageMetadata } from '@google/genai';
import {
  getRuntimeContentGenerator,
  runWithRuntimeContentGenerator,
  type RuntimeContentGeneratorView,
} from '@qwen-code/qwen-code-core/agents/runtime/agent-context.js';
import type { LoadedSettings } from '../config/settings.js';
import type { JsonOutputAdapterInterface } from '../nonInteractive/io/BaseJsonOutputAdapter.js';
import {
  MOD_PROMPT_TURN_LIMIT,
  ModSession,
  type ModAcpHost,
  type ModTerminalHost,
} from './mod-session.js';
import { CommandService } from '../services/CommandService.js';
import { CommandKind, type CommandContext } from '../ui/commands/types.js';
import { registerCleanup, runExitCleanup } from '../utils/cleanup.js';

// 【補足】このファイルの役割: ./mod-session.ts の ModSession（CLI セッションと Mods＝拡張機能同梱の JS プラグインを
// 橋渡しするクラス）の主要な単体テスト。描画は mod-session-render.test.ts、表示翻訳は mod-session-translation.test.ts が担当し、
// ここではそれ以外を広く検証する:
//   - 読み込みの許可条件（opt-in、信頼フォルダ、ベアモード等の安全ゲート、ACP/ターミナル/ヘッドレスの区別）
//   - スラッシュコマンド（loadCommands）とツール呼び出しミドルウェア（toolCall）の直列実行・取り消し
//   - セッション切替（syncSession）時の session.end と、$.session が返すセッション情報（facts）の引き継ぎ
//   - Mod が投入するプロンプト（$.prompt.submit）のキューと回数制限、prompt.submit フック
//   - ターン開始/完了フック（turn.start / turn.complete）に渡す回答・トークン使用量の集計
//   - 終了処理（close）、ログの無害化（sanitize）、オプション/依存関係の検証
// Mod の読み込み（discovery）と実行環境（ModRuntime.createGroup）はモックに差し替え、runtime は偽物を返す。
// 【補足】ModRuntime.createGroup に渡される引数の位置（mocks.create.mock.calls[0][n] で参照される）:
//   [0] Mod 一覧, [2] ログ出力関数, [5] surface（'terminal' / 'desktop' / null）, [7] facts（$.session の情報）,
//   [8] abortTurn（$.turn.abort）, [9] 描画ホスト, [10] prompt.submit フックを読み込むか,
//   [11] queuePrompt（$.prompt.submit の受け口）, [12] モデル呼び出し関数, [14] ツールイベントを出すか。

// 【補足】vi.mock より前に評価される必要があるモック関数は vi.hoisted() の中で作る（vi.mock はファイル先頭へ巻き上げられる）。
const mocks = vi.hoisted(() => ({
  load: vi.fn(),
  dependencies: vi.fn(),
  create: vi.fn(),
}));
vi.mock('@qwen-code/qwen-code-core/mods/discovery.js', () => ({
  loadModSource: mocks.load,
  loadModDependencies: mocks.dependencies,
}));
vi.mock('@qwen-code/qwen-code-core/mods/runtime.js', () => ({
  ModRuntime: { createGroup: mocks.create },
}));

describe('Mod session ownership', () => {
  const sessions: ModSession[] = [];
  const tempDirs: string[] = [];
  // 【補足】テスト用 ModSession を組み立てるヘルパー。
  //   overrides: Config の偽物のメソッドを上書きする（例: { isTrustedFolder: () => false }）。
  //   terminal: 出力先ホスト。省略時はヘッドレス（JSON 出力）用アダプター（emitSystemMessage を持つ）になる。
  // config の既定値は「ヘッドレス・信頼済み・すべての安全ゲートが通る」状態。
  // runtime は ModRuntime の偽物で、runTool はそのまま本物のツール実行（next）を呼び、runCommand は 'answer' を返す。
  // createGroup のモックは起動時に 'startup log' というログを 1 件出してから runtime を返す（ログのバッファリング確認用）。
  const setup = (
    overrides: Record<string, unknown> = {},
    terminal?: ModTerminalHost | ModAcpHost,
  ) => {
    const extension = {
      id: 'id',
      name: 'hello-mod',
      version: '1.0.0',
      path: '/mod',
      isActive: true,
    };
    const config = {
      getSessionId: vi.fn(() => 'session-1'),
      getTargetDir: () => '/workspace',
      getCliVersion: () => '1.2.3',
      getOutputFormat: () => OutputFormat.JSON,
      getExtensions: () => [extension],
      isInteractive: () => false,
      getExperimentalZedIntegration: () => false,
      isTrustedFolder: () => true,
      getDisableAllHooks: () => false,
      getBareMode: () => false,
      isSafeMode: () => false,
      getExecutionEnvironment: () => undefined,
      getExecutionEnvironmentFactory: () => undefined,
      getHookSystem: () => undefined,
      getSandbox: () => undefined,
      isSessionAgentSession: () => false,
      getChatRecordingService: () => undefined,
      getContentGeneratorConfig: () => undefined,
      getResumedSessionData: () => undefined,
      ...overrides,
    };
    const adapter = { emitSystemMessage: vi.fn() };
    const runtime = {
      hasToolHooks: false,
      runTool: vi.fn<ModToolCall>(async (input, next, signal) =>
        next(input, signal, async (_input, verdict) => verdict),
      ),
      getCommands: vi.fn<() => ModCommand[]>(() => [
        { name: 'hello', description: 'Hello' },
      ]),
      runCommand: vi.fn().mockResolvedValue('answer'),
      end: vi.fn().mockResolvedValue(undefined),
      dispose: vi.fn().mockResolvedValue(undefined),
      turnHooks: { start: false, complete: [] as string[] },
      promptHooks: [] as string[],
      submitPrompt:
        vi.fn<
          (
            input: ModPromptSubmit,
            signal: AbortSignal,
          ) => Promise<ModPromptSubmitted>
        >(),
      startTurn:
        vi.fn<(input: ModTurnStart, signal: AbortSignal) => Promise<void>>(),
      completeTurn:
        vi.fn<
          (input: ModTurnComplete, signal: AbortSignal) => Promise<string>
        >(),
    };
    mocks.load.mockResolvedValue({
      root: '/mod',
      entry: '/mod/entry.js',
      source: 'export function register() {}',
      dependencies: [],
    });
    mocks.dependencies.mockResolvedValue([]);
    mocks.create.mockImplementation(
      async (_plugins, _cwd, log: (entry: ModLog, plugin: string) => void) => {
        log({ to: 'transcript', text: 'startup log' }, 'hello-mod');
        return runtime;
      },
    );
    const session = new ModSession(
      config as unknown as Config,
      terminal ?? adapter,
    );
    sessions.push(session);
    return { config, adapter, runtime, session, extension };
  };
  // 【補足】各テスト後にセッションを閉じ、一時ディレクトリを削除し、プロセス共通のテレメトリ値（直近のプロンプトトークン数）と
  // モックをリセットする。uiTelemetryService はシングルトンなので戻さないと次のテストに影響する。
  afterEach(async () => {
    await Promise.all(sessions.splice(0).map((session) => session.close()));
    await Promise.all(
      tempDirs
        .splice(0)
        .map((dir) => fs.rm(dir, { recursive: true, force: true })),
    );
    uiTelemetryService.setLastPromptTokenCount(0);
    vi.resetAllMocks();
  });

  // 【補足】設定 experimental.mods が無い（既定）なら ModSession を作らず、拡張機能のコードを読みも実行もしない。
  it('is opt-in without reading or executing extensions by default', () => {
    expect(
      ModSession.create(
        {} as Config,
        { merged: {} } as LoadedSettings,
        {} as JsonOutputAdapterInterface,
      ),
    ).toBeUndefined();
    expect(mocks.load).not.toHaveBeenCalled();
  });

  // 【補足】toolCall() は Mod を読み込み済みで、かつツールフックを持つ場合だけミドルウェアを返す。
  // Mod が本物のツール実行（next）を 2 回呼んだら、2 回目以降ごとに onRepeat（repeat）が呼ばれる
  // （ツールの二重実行を呼び出し元に知らせて記録・課金させるため）。
  it('exposes tool middleware only for a loaded tool hook and charges every repeated next', async () => {
    const { session, runtime } = setup();
    const signal = new AbortController().signal;
    const repeat = vi.fn();
    expect(session.toolCall(repeat)).toBeUndefined();
    await session.initialize(signal);
    expect(session.toolCall(repeat)).toBeUndefined();
    runtime.hasToolHooks = true;
    runtime.runTool.mockImplementation(async (e, next, active) => {
      await next(e, active, async (_e, v) => v);
      return next(e, active, async (_e, v) => v);
    });
    const next = vi.fn().mockResolvedValue({ result: {} });
    await session.toolCall(repeat)!({ tool: 'write_file' }, next, signal);
    expect(next).toHaveBeenCalledTimes(2);
    expect(repeat).toHaveBeenCalledTimes(1);
  });

  // 【補足】セッション切替中に古いセッションの session.end から Mod が LLM（$.model）を呼んでも、中断扱い
  // （isAnswered: false, reason: 'aborted'）になり実際の LLM は呼ばれない。切替後の新しいセッションからは普通に呼べる。
  // createGroup の 13 番目の引数（index 12）が Mod 用のモデル呼び出し関数。
  it('aborts old session.end model calls during a session switch', async () => {
    const generateText = vi.fn().mockResolvedValue({ text: 'current answer' });
    const { session, runtime, config } = setup({
      getModel: () => 'current-model',
      getContentGeneratorConfig: () => ({ authType: 'openai' }),
      getAllConfiguredModels: () => [],
      getBaseLlmClient: () => ({ generateText }),
    });
    const signal = new AbortController().signal;
    await session.initialize(signal);
    const runModel = mocks.create.mock.calls[0][12] as ModModelHost;
    const input = { model: 'sonnet', prompt: 'test request' };
    let ending: Awaited<ReturnType<ModModelHost>> | undefined;
    runtime.end.mockImplementationOnce(async () => {
      ending = await runModel(input, signal);
    });

    config.getSessionId.mockReturnValue('session-2');
    await session.syncSession('clear');
    expect(ending).toMatchObject({ isAnswered: false, reason: 'aborted' });
    expect(generateText).not.toHaveBeenCalled();

    await expect(runModel(input, signal)).resolves.toMatchObject({
      isAnswered: true,
      text: 'current answer',
    });
    expect(generateText).toHaveBeenCalledOnce();
  });

  // 【補足】ツール呼び出しは 1 つずつ直列に実行される。1 件目の実行中に拡張機能が無効化されると、待機中だった
  // 2 件目は「Mod のチェーンが変わった（chain changed）」として拒否され、ツールは実行されない。
  it('serializes roots and refuses a queued call after group invalidation', async () => {
    const { session, runtime, extension } = setup();
    const signal = new AbortController().signal;
    await session.initialize(signal);
    runtime.hasToolHooks = true;
    let release: () => void = () => {};
    const pending = new Promise<void>((resolve) => {
      release = resolve;
    });
    const next = vi.fn(async () => {
      await pending;
      return { result: {} };
    });
    const middleware = session.toolCall(() => {})!;
    const first = middleware({ tool: 'write_file' }, next, signal);
    const second = middleware({ tool: 'write_file' }, next, signal);
    const rejected = second.catch((error: unknown) => error);
    await vi.waitFor(() => expect(next).toHaveBeenCalledTimes(1));
    extension.isActive = false;
    release();
    await first;
    expect(await rejected).toEqual(
      expect.objectContaining({
        message: expect.stringMatching(/chain changed/),
      }),
    );
    expect(next).toHaveBeenCalledTimes(1);
  });

  // 【補足】invalidateTools()（/clear・/resume などで設定が変わる直前に呼ばれる）でツールの世代を無効化すると、
  // 以後のツール呼び出しは拒否される。syncSession() でセッション切替が確定すると新しい世代で再開する。
  // ただし Config のセッション ID が変わったのに syncSession がまだなら、やはり拒否される。
  it('revokes queued tools before configuration changes and reopens only on session commit', async () => {
    const { session, runtime, config } = setup();
    await session.initialize(new AbortController().signal);
    runtime.hasToolHooks = true;
    const old = session.captureToolSignal();
    session.invalidateTools();
    expect(old.aborted).toBe(true);
    expect(session.captureToolSignal().aborted).toBe(true);
    const next = vi.fn(async () => ({ result: {} }));
    await expect(
      session.toolCall(() => {})!(
        { tool: 'write_file' },
        next,
        new AbortController().signal,
      ),
    ).rejects.toThrow();
    expect(next).not.toHaveBeenCalled();
    // Reinitializing the same session must still create a new generation.
    // 同じセッションを再初期化する場合でも、新しい世代を作らなければならない。
    await session.syncSession('resume');
    expect(session.captureToolSignal()).not.toBe(old);
    expect(session.captureToolSignal().aborted).toBe(false);
    config.getSessionId.mockReturnValue('session-2');
    await expect(
      session.toolCall(() => {})!(
        { tool: 'write_file' },
        next,
        new AbortController().signal,
      ),
    ).rejects.toThrow();
    expect(next).not.toHaveBeenCalled();
    await session.syncSession('resume');
    await session.toolCall(() => {})!(
      { tool: 'write_file' },
      next,
      new AbortController().signal,
    );
    expect(next).toHaveBeenCalledOnce();
  });

  // 【補足】close() は実行中のツールを中断し、その処理が終わってから session.end を Mod に送る
  // （end の時点で settled が true であることを確認）。
  it('cancels and settles tool work before ending a session', async () => {
    const { session, runtime } = setup();
    const signal = new AbortController().signal;
    await session.initialize(signal);
    runtime.hasToolHooks = true;
    let settled = false;
    const next = vi.fn(async (_e, active: AbortSignal) => {
      await new Promise<void>((resolve) =>
        active.addEventListener('abort', () => resolve(), { once: true }),
      );
      settled = true;
      return { result: {} };
    });
    const running = session.toolCall(() => {})!(
      { tool: 'write_file' },
      next,
      signal,
    );
    await vi.waitFor(() => expect(next).toHaveBeenCalledTimes(1));
    runtime.end.mockImplementation(async () => {
      expect(settled).toBe(true);
    });
    await session.close();
    await running;
    expect(settled).toBe(true);
  });

  it.each([
    ['isInteractive', true],
    ['getExperimentalZedIntegration', true],
    ['isTrustedFolder', false],
    ['getDisableAllHooks', true],
    ['getBareMode', true],
    ['isSafeMode', true],
    ['getExecutionEnvironment', {}],
    ['getExecutionEnvironmentFactory', () => {}],
    ['getHookSystem', { isManaged: () => true }],
    ['getSandbox', {}],
    ['isSessionAgentSession', true],
    // 【補足】Mods を読み込まない条件の一覧（どれか 1 つでも当てはまれば Mod のソースすら読まない）:
    // ヘッドレス用ホストなのに対話モード / Zed（ACP）統合なのに ACP ホストでない / 未信頼フォルダ / 全フック無効 /
    // ベアモード / セーフモード / リモート実行環境 / 管理されたフック / サンドボックス / セッションエージェント。
  ])('does not read modules behind %s admission', async (name, value) => {
    const { session } = setup({ [name]: () => value });
    await session.initialize(new AbortController().signal);
    expect(await session.loadCommands(new AbortController().signal)).toEqual(
      [],
    );
    expect(mocks.load).not.toHaveBeenCalled();
    expect(mocks.create).not.toHaveBeenCalled();
  });

  // 【補足】ACP（Zed 統合）セッションでは ACP ホスト（surface: null）向けにだけ読み込み、プロンプト投入・ツールイベントは無効。
  // Mod のログはホストの log() に渡され、ヘッドレス用の emitSystemMessage や stderr には出ない。
  // ACP モードでないのに ACP ホストで作った場合は何も読み込まない。
  it('loads in an ACP session for the ACP host only, raising no prompts or tool events', async () => {
    const stderr = vi.spyOn(process.stderr, 'write');
    const log = vi.fn();
    const acp = { getExperimentalZedIntegration: () => true };
    const { session, adapter } = setup(acp, { surface: null, log });
    await session.initialize(new AbortController().signal);
    session.flushLogs();
    const args = mocks.create.mock.calls[0]!;
    // surface, prompts, queuePrompt and tools.
    // 順に surface・prompts・queuePrompt・tools の引数。
    expect([args[5], args[10], args[11], args[14]]).toEqual([
      null,
      false,
      undefined,
      false,
    ]);
    expect(log).toHaveBeenCalledWith(
      expect.objectContaining({ to: 'transcript', text: 'startup log' }),
      'hello-mod',
      'session-1',
    );
    expect(adapter.emitSystemMessage).not.toHaveBeenCalled();
    expect(stderr).not.toHaveBeenCalled();
    stderr.mockRestore();

    // The ACP host outside ACP mode loads nothing.
    // ACP モード外の ACP ホストは何も読み込まない。
    mocks.create.mockClear();
    const outside = setup({}, { surface: null, log }).session;
    await outside.initialize(new AbortController().signal);
    expect(mocks.create).not.toHaveBeenCalled();
  });

  // 【補足】ModSession はテレメトリ（uiTelemetryService、EventEmitter）を購読する。セッションが増えるたびに
  // Node.js の「リスナー数上限超過（MaxListenersExceededWarning）」警告が出ないよう上限を 1 つずつ増やし、close で戻す。
  it('lets each open Mod session listen to telemetry without a leak warning', async () => {
    const before = uiTelemetryService.getMaxListeners();
    const { session } = setup();
    expect(uiTelemetryService.getMaxListeners()).toBe(before + 1);
    await session.close();
    expect(uiTelemetryService.getMaxListeners()).toBe(before);
  });

  // 【補足】ACP セッションでは、プロセス共通のテレメトリ値（別セッションが最後に更新した 900 トークン）ではなく、
  // 自分のチャット（LlmChat）のトークン数（250）からコンテキスト使用率を計算する。読み取りでテレメトリ値を変えないことも確認。
  it("reads an ACP session's context without changing telemetry", async () => {
    let catalog = '';
    const chat = new LlmChat(
      { getAutoMemoryContext: () => catalog } as Config,
      {},
      [{ role: 'user', parts: [getAutoMemorySnapshot([], 'catalog')!] }],
      undefined,
      uiTelemetryService,
    );
    chat.seedResumeTokenCounts(250, 0);
    const { session } = setup(
      {
        getExperimentalZedIntegration: () => true,
        getContentGeneratorConfig: () => ({ contextWindowSize: 1000 }),
        getProjectRoot: () => '/workspace',
        getModel: () => 'fixture',
        getLlmClient: () => ({
          isInitialized: () => true,
          getChat: () => chat,
        }),
      },
      { surface: null, log: vi.fn() },
    );
    // Another session in the process answered last.
    // 同じプロセス内の別のセッションが最後に応答した。
    uiTelemetryService.setLastPromptTokenCount(900);
    await session.initialize(new AbortController().signal);
    const facts = mocks.create.mock.calls[0]![7] as () => ModSessionFacts;
    expect(facts().usage.context).toEqual({
      tokens: 250,
      window: 1000,
      percent: 25,
    });

    // Reading the newly visible catalog from the telemetry listener used to
    // invalidate the counts and synchronously enter the same listener again.
    // 以前は、テレメトリのリスナー内で新たに見えるようになったカタログ（自動メモリ）を読むと、
    // カウントが無効化され、同じリスナーに同期的に再入してしまっていた（その回帰テスト）。
    catalog = 'catalog';
    uiTelemetryService.setLastPromptTokenCount(900);
    expect(facts().usage.context).toEqual({
      tokens: 0,
      window: 1000,
      percent: 0,
    });
    expect(uiTelemetryService.getLastPromptTokenCount()).toBe(900);
  });

  // 【補足】初期化は 1 回だけ（createGroup は 1 回）。起動中に出たログはすぐ出さずバッファし、flushLogs() で
  // 'ui_log' システムメッセージとして出す。コマンドは Mod の runCommand を呼び、結果を info メッセージとして返す。
  // Mod のコマンドはモデル（LLM）からは呼べない（modelInvocable: false）。
  it('initializes once, buffers logs behind init, and uses the command signal', async () => {
    const { session, adapter, runtime } = setup();
    const signal = new AbortController().signal;
    await session.initialize(signal);
    expect(adapter.emitSystemMessage).not.toHaveBeenCalled();
    session.flushLogs();
    expect(adapter.emitSystemMessage).toHaveBeenCalledWith('ui_log', {
      plugin: 'hello-mod',
      text: 'startup log',
    });
    const commands = await session.loadCommands(signal);
    expect(mocks.create).toHaveBeenCalledTimes(1);
    expect(mocks.create.mock.calls[0][10]).toBe(true);
    expect(await commands[0].action!({} as CommandContext, 'hello')).toEqual({
      type: 'message',
      messageType: 'info',
      content: 'answer',
    });
    expect(runtime.getCommands).toHaveBeenCalledWith('id');
    expect(runtime.runCommand).toHaveBeenCalledWith(
      'hello',
      'hello',
      expect.any(AbortSignal),
      undefined,
    );
    expect(commands[0].modelInvocable).toBe(false);
  });

  // 【補足】ターミナルでは:
  // - コマンド読み込み時のシグナル（loader）が中断されても、後のコマンド実行には影響しない（保持しない）。
  // - コマンド実行の中断（invocation.abort()）は Mod の runCommand に伝わり、エラーで終わる。
  // - runCommand には画面情報（presentation: 全画面か・列数）が渡される。
  // - prompts() を宣言しないターミナルでは prompt.submit フックを読み込まない（index 10 が false）。
  it('uses terminal presentation and invocation cancellation without retaining a loader signal', async () => {
    const log = vi.fn();
    const presentation = { isFullscreen: true, columns: 112 };
    const { session, runtime } = setup(
      { isInteractive: () => true },
      {
        surface: 'terminal',
        log,
        presentation: () => presentation,
      },
    );
    const loader = new AbortController();
    const [command] = await session.loadCommands(loader.signal);
    loader.abort();
    const invocation = new AbortController();
    runtime.runCommand.mockImplementation(
      async (_name, _args, signal: AbortSignal) => {
        expect(signal.aborted).toBe(false);
        await new Promise<void>((resolve) =>
          signal.addEventListener('abort', () => resolve(), { once: true }),
        );
        signal.throwIfAborted();
      },
    );
    const running = command.action!(
      { abortSignal: invocation.signal } as CommandContext,
      'test',
    );
    const rejected = Promise.resolve(running).catch((error: unknown) => error);
    await vi.waitFor(() => expect(runtime.runCommand).toHaveBeenCalledOnce());
    invocation.abort();
    expect(await rejected).toBeInstanceOf(Error);
    expect(command.supportedModes).toEqual(['interactive']);
    expect(runtime.runCommand).toHaveBeenCalledWith(
      'hello',
      'test',
      expect.any(AbortSignal),
      presentation,
    );
    expect(mocks.create.mock.calls[0][5]).toBe('terminal');
    // A terminal that does not say it raises prompt.submit skips its hooks.
    // prompt.submit イベントを発行すると宣言しないターミナルでは、そのフックを読み込まない。
    expect(mocks.create.mock.calls[0][10]).toBe(false);
  });

  // 【補足】prompts: () => true を宣言したターミナルでは prompt.submit フックを読み込む。
  it('loads prompt.submit hooks for a terminal that raises the event', async () => {
    const { session } = setup(
      { isInteractive: () => true },
      {
        surface: 'terminal',
        log: vi.fn(),
        presentation: () => ({ isFullscreen: false, columns: 80 }),
        prompts: () => true,
      },
    );
    await session.initialize(new AbortController().signal);
    expect(mocks.create.mock.calls[0][10]).toBe(true);
  });

  // 【補足】コマンドの説明・引数ヒント・拡張機能名に含まれる制御文字（ESC によるハイパーリンク OSC 8 や色指定、
  // BEL、タブ、改行、文字の向きを変える U+202E/U+2066 など）は、ターミナルでは除去・空白化して 1 行にする
  // （Mod が画面表示を偽装できないように）。ヘッドレス（JSON 出力）では値をそのまま保つ。
  it.each([false, true])(
    'preserves headless metadata and sanitizes terminal metadata: terminal=%s',
    async (terminal) => {
      const { session, runtime, extension } = setup(
        { isInteractive: () => terminal },
        terminal
          ? {
              surface: 'terminal',
              log: vi.fn(),
              presentation: () => ({ isFullscreen: false, columns: 80 }),
            }
          : undefined,
      );
      const link = '\u001b]8;;https://invalid.example/mod-description\u0007';
      const description = `${link}Description\u001b]8;;\u0007\nline\u202e`;
      const argumentHint = '\u001b[31m<argument>\u001b[0m\u0007\tvalue\u2066';
      extension.name = 'hello\nmod\u202e';
      runtime.getCommands.mockReturnValue([
        { name: 'hello', description, argumentHint },
      ]);
      const [command] = await session.loadCommands(
        new AbortController().signal,
      );
      expect(command.description).toBe(
        terminal ? 'Description line' : description,
      );
      expect(command.argumentHint).toBe(
        terminal ? '<argument> value' : argumentHint,
      );
      expect(command.extensionName).toBe(
        terminal ? 'hello mod' : extension.name,
      );
    },
  );

  // 【補足】コマンドの別名（aliases → altNames）は保たれる。ターミナル専用コマンド（isTerminalOnly）は
  // ヘッドレスでも 'interactive' 専用として登録され、入力されたら「このモードでは使えない」と拒否される。
  it.each([false, true])(
    'keeps aliases and offers a terminal-only command in the terminal alone (terminal: %s)',
    async (terminal) => {
      const { session, runtime } = setup(
        terminal ? { isInteractive: () => true } : {},
        terminal
          ? {
              surface: 'terminal',
              log: vi.fn(),
              presentation: () => ({ isFullscreen: false, columns: 80 }),
            }
          : undefined,
      );
      runtime.getCommands.mockReturnValue([
        { name: 'hello', description: 'Hello', aliases: ['hi'] },
        { name: 'pane', description: 'Pane', isTerminalOnly: true },
      ]);
      const [hello, pane] = await session.loadCommands(
        new AbortController().signal,
      );
      expect(hello.altNames).toEqual(['hi']);
      expect(pane).not.toHaveProperty('altNames');
      const mode = terminal ? 'interactive' : 'non_interactive';
      expect(hello.supportedModes).toEqual([mode]);
      // A headless run still knows it, so typing it is refused, not prompted.
      // ヘッドレス実行でもこのコマンドを認識しているので、入力されると（プロンプトとして送られず）拒否される。
      expect(pane.supportedModes).toEqual(['interactive']);
    },
  );

  // 【補足】1 つ目のコマンドを中断しても、Mod 側の処理が実際に終わる（settle）までは 2 つ目を Mod に送らない。
  // ワーカー内で 2 つの処理が重ならないようにするため。
  it('waits for cancellation to settle before dispatching the next command', async () => {
    const { session, runtime } = setup();
    const [command] = await session.loadCommands(new AbortController().signal);
    let settle!: () => void;
    runtime.runCommand.mockImplementationOnce(async () => {
      await new Promise<void>((resolve) => {
        settle = resolve;
      });
      return 'late result';
    });
    const invocation = new AbortController();
    const first = command.action!(
      { abortSignal: invocation.signal } as CommandContext,
      'first',
    );
    const rejected = Promise.resolve(first).catch((error: unknown) => error);
    await vi.waitFor(() => expect(runtime.runCommand).toHaveBeenCalledOnce());
    invocation.abort();
    const second = command.action!({} as CommandContext, 'second');
    await Promise.resolve();
    expect(runtime.runCommand).toHaveBeenCalledOnce();
    settle();
    expect(await rejected).toBeInstanceOf(Error);
    await expect(second).resolves.toMatchObject({ content: 'answer' });
    expect(runtime.runCommand).toHaveBeenCalledTimes(2);
  });

  // 【補足】セッション切替（syncSession('resume')）時の順序: 実行中のコマンドを中断・完了させてから、古いセッション
  // （session-1）に session.end を送る。ランタイムは作り直さず使い続け（createGroup は 1 回）、ID が変わらない 2 回目の
  // syncSession では何もしない（end は 1 回）。
  it('ends the old session after cancelling work, preserves the runtime, and ignores same-id switches', async () => {
    const { session, runtime, config } = setup();
    const [command] = await session.loadCommands(new AbortController().signal);
    const order: string[] = [];
    runtime.runCommand.mockImplementationOnce(
      async (_name, _args, signal: AbortSignal) => {
        await new Promise<void>((resolve) =>
          signal.addEventListener('abort', () => resolve(), { once: true }),
        );
        order.push('cancelled');
        return 'late';
      },
    );
    runtime.end.mockImplementation(async () => {
      order.push('end');
    });
    const running = command.action!({} as CommandContext, '');
    const rejected = Promise.resolve(running).catch((error: unknown) => error);
    await vi.waitFor(() => expect(runtime.runCommand).toHaveBeenCalledOnce());
    config.getSessionId.mockReturnValue('session-2');
    await session.syncSession('resume');
    expect(await rejected).toBeInstanceOf(Error);
    await session.syncSession('resume');
    expect(order).toEqual(['cancelled', 'end']);
    expect(runtime.end).toHaveBeenCalledWith(
      'session-1',
      'resume',
      expect.any(AbortSignal),
    );
    await expect(
      command.action!({} as CommandContext, 'new'),
    ).resolves.toMatchObject({ content: 'answer' });
    expect(mocks.create).toHaveBeenCalledOnce();
  });

  // 【補足】Mod が $.session で読めるセッション情報（facts: ID、作業ディレクトリ、モデル、ターン数、開始時刻、
  // コンテキスト使用量）の検証。セッション切替時、Config は先に新しいセッションへ移るが、古いセッションの session.end では
  // 古いセッションの値（ターン数 2、最後の 612 トークン）を返す必要がある。新しいセッションの開始時刻は切替時刻になる。
  it('reports the facts $.session answers and keeps them for the ending session', async () => {
    const recorder = vi.fn<() => unknown>(() => ({
      getUserTurnCount: () => 2,
    }));
    const resumed = vi.fn<() => unknown>(() => ({
      conversation: {
        sessionId: 'session-1',
        startTime: '2026-10-20T08:00:00.000Z',
      },
    }));
    const { session, runtime, config } = setup({
      getProjectRoot: () => '/project',
      getModel: () => 'qwen-max',
      getChatRecordingService: recorder,
      getContentGeneratorConfig: () => ({ contextWindowSize: 1_000 }),
      getResumedSessionData: resumed,
    });
    await session.loadCommands(new AbortController().signal);
    const facts = mocks.create.mock.calls[0][7] as () => ModSessionFacts;
    uiTelemetryService.setLastPromptTokenCount(304);
    expect(facts()).toEqual({
      id: 'session-1',
      cwd: '/workspace',
      root: '/project',
      model: 'qwen-max',
      turns: 2,
      usage: {
        startedAt: Date.parse('2026-10-20T08:00:00.000Z'),
        context: { tokens: 304, window: 1_000, percent: 30 },
        rateLimits: [],
      },
    });

    // The last response can arrive after the last dispatch: only the
    // telemetry listener sees it before the config moves on.
    // 最後の応答は最後のディスパッチの後に届くことがある。Config が次へ進む前にそれを見られるのはテレメトリのリスナーだけ。
    uiTelemetryService.setLastPromptTokenCount(612);
    // The config moves to the next session before the old one ends.
    // Config は古いセッションが終わる前に次のセッションへ移る。
    config.getSessionId.mockReturnValue('session-2');
    recorder.mockReturnValue({ getUserTurnCount: () => 0 });
    resumed.mockReturnValue(undefined);
    uiTelemetryService.setLastPromptTokenCount(0);
    let ending: ModSessionFacts | undefined;
    runtime.end.mockImplementation(async () => {
      ending = facts();
    });
    const switched = Date.now();
    await session.syncSession('clear');
    expect(ending).toMatchObject({
      id: 'session-1',
      turns: 2,
      usage: {
        startedAt: Date.parse('2026-10-20T08:00:00.000Z'),
        context: { tokens: 612, window: 1_000, percent: 61 },
      },
    });
    const next = facts();
    expect(next).toMatchObject({
      id: 'session-2',
      turns: 0,
      usage: { context: { tokens: 0, window: 1_000, percent: 0 } },
    });
    expect(next.usage.startedAt).toBeGreaterThanOrEqual(switched);
    expect(next.usage.startedAt).toBeLessThanOrEqual(Date.now());
  });

  // 【補足】/resume で再開したセッションが、誰にも facts を読まれないうちに /clear で終わる場合でも、
  // session.end には再開したセッション（session-2）の値（ターン数 5、開始時刻、812 トークン）を渡す。
  it('keeps the facts of a resumed session that ends before anything reads it', async () => {
    const recorder = vi.fn<() => unknown>(() => ({
      getUserTurnCount: () => 2,
    }));
    const resumed = vi.fn<() => unknown>(() => undefined);
    const { session, runtime, config } = setup({
      getProjectRoot: () => '/project',
      getModel: () => 'qwen-max',
      getChatRecordingService: recorder,
      getContentGeneratorConfig: () => ({ contextWindowSize: 1_000 }),
      getResumedSessionData: resumed,
    });
    await session.loadCommands(new AbortController().signal);
    const facts = mocks.create.mock.calls[0][7] as () => ModSessionFacts;

    // /resume replays the resumed session's figures before the Mod adopts it.
    // /resume は、Mod がセッションを採用する前に、再開したセッションの数値を再生する。
    config.getSessionId.mockReturnValue('session-2');
    recorder.mockReturnValue({ getUserTurnCount: () => 5 });
    resumed.mockReturnValue({
      conversation: {
        sessionId: 'session-2',
        startTime: '2026-10-21T09:00:00.000Z',
      },
    });
    uiTelemetryService.setLastPromptTokenCount(812);
    await session.syncSession('resume');

    // /clear switches the config again with no dispatch or API response.
    // /clear は、ディスパッチも API 応答も無いまま、もう一度 Config を切り替える。
    config.getSessionId.mockReturnValue('session-3');
    recorder.mockReturnValue({ getUserTurnCount: () => 0 });
    resumed.mockReturnValue(undefined);
    uiTelemetryService.setLastPromptTokenCount(0);
    let ending: ModSessionFacts | undefined;
    runtime.end.mockImplementation(async () => {
      ending = facts();
    });
    await session.syncSession('clear');
    expect(ending).toMatchObject({
      id: 'session-2',
      turns: 5,
      usage: {
        startedAt: Date.parse('2026-10-21T09:00:00.000Z'),
        context: { tokens: 812, window: 1_000, percent: 81 },
      },
    });
  });

  // 【補足】サブエージェント（別モデルで動く子エージェント）の実行中にテレメトリ更新が起きても、$.session は
  // メインセッションのモデル（qwen-max）とコンテキスト使用量を返す（サブエージェントの値に置き換わらない）。
  // runWithRuntimeContentGenerator は「この非同期処理の間だけ別モデルの設定を有効にする」コンテキスト切り替え。
  it('reads the main session through a subagent model frame', async () => {
    // The real Config resolves these through the current agent frame.
    // 本物の Config は、これらを現在のエージェントフレーム経由で解決する。
    const { session, runtime, config } = setup({
      getProjectRoot: () => '/workspace',
      getModel: () =>
        getRuntimeContentGenerator()?.contentGeneratorConfig.model ??
        'qwen-max',
      getChatRecordingService: () => ({ getUserTurnCount: () => 2 }),
      getContentGeneratorConfig: () =>
        getRuntimeContentGenerator()?.contentGeneratorConfig ?? {
          contextWindowSize: 1_000,
        },
      getResumedSessionData: () => undefined,
    });
    await session.loadCommands(new AbortController().signal);
    const facts = mocks.create.mock.calls[0][7] as () => ModSessionFacts;
    const subagent = {
      contentGenerator: {},
      contentGeneratorConfig: { model: 'qwen-turbo', contextWindowSize: 8_000 },
    } as unknown as RuntimeContentGeneratorView;
    const main = { tokens: 304, window: 1_000, percent: 30 };
    uiTelemetryService.setLastPromptTokenCount(304);
    // A subagent's API response emits the update from inside its frame.
    // サブエージェントの API 応答は、そのフレームの中から更新イベントを発行する。
    await runWithRuntimeContentGenerator(subagent, async () => {
      uiTelemetryService.setLastPromptTokenCount(304);
      expect(facts()).toMatchObject({
        model: 'qwen-max',
        usage: { context: main },
      });
    });
    expect(facts().usage.context).toEqual(main);

    await runWithRuntimeContentGenerator(subagent, async () => {
      uiTelemetryService.setLastPromptTokenCount(304);
    });
    let ending: ModSessionFacts | undefined;
    runtime.end.mockImplementation(async () => {
      ending = facts();
    });
    config.getSessionId.mockReturnValue('session-2');
    await session.syncSession('clear');
    expect(ending?.usage.context).toEqual(main);
  });

  // 【補足】コンテキスト使用率は四捨五入（306/1000 → 31%）し、100% を上限にする。
  it('rounds the context percent and caps it at 100', async () => {
    const { session } = setup({
      getProjectRoot: () => '/workspace',
      getModel: () => 'qwen-max',
      getChatRecordingService: () => undefined,
      getContentGeneratorConfig: () => ({ contextWindowSize: 1_000 }),
      getResumedSessionData: () => undefined,
    });
    await session.loadCommands(new AbortController().signal);
    const facts = mocks.create.mock.calls[0][7] as () => ModSessionFacts;
    uiTelemetryService.setLastPromptTokenCount(306);
    expect(facts().usage.context.percent).toBe(31);
    // After a switch to a smaller model the last prompt can exceed its window.
    // より小さいモデルへ切り替えた後は、直前のプロンプトがそのウィンドウを超えることがある。
    uiTelemetryService.setLastPromptTokenCount(1_200);
    expect(facts().usage.context.percent).toBe(100);
  });

  // 【補足】ここから下はターン関連テストの共通ヘルパー:
  //   content / finished: LLM ストリームのイベント（本文の断片 / 応答完了＋トークン使用量）を作る。
  //   apiResponse: テレメトリの API 応答イベント（トークン数などを上書き可能）を作る。
  //   loadTurns: turn.start / turn.complete フックを持つ Mod を読み込み、completeTurn は回答をそのまま返すようにする。
  //              abortTurn は Mod が $.turn.abort で呼ぶ関数（createGroup の index 8）、ended() は直近の completeTurn の入力。
  //   loadPrompts: prompt.submit フックを持つ Mod を読み込む。
  const content = (value: string): ServerLlmStreamEvent => ({
    type: LlmEventType.Content,
    value,
  });
  const finished = (
    usageMetadata?: GenerateContentResponseUsageMetadata,
  ): ServerLlmStreamEvent => ({
    type: LlmEventType.Finished,
    value: { reason: undefined, usageMetadata },
  });
  const apiResponse = (changes: Record<string, unknown> = {}) =>
    ({
      'event.name': EVENT_API_RESPONSE,
      'event.timestamp': '2026-10-24T00:00:00.000Z',
      response_id: 'response',
      model: 'qwen-max',
      duration_ms: 1,
      input_token_count: 0,
      output_token_count: 0,
      cached_content_token_count: 0,
      thoughts_token_count: 0,
      total_token_count: 0,
      prompt_id: 'prompt-1',
      ...changes,
    }) as unknown as UiEvent;
  const turnSignal = new AbortController().signal;
  // A host that cancels the turn it is asked to.
  // 頼まれたターンを取り消す（成功を返す）ホスト。
  const abortHost = () => true;
  const loadTurns = async (
    complete = ['hello-mod'],
    overrides: Record<string, unknown> = {},
  ) => {
    const loaded = setup({ getModel: () => 'qwen-max', ...overrides });
    loaded.runtime.turnHooks = { start: true, complete };
    loaded.runtime.startTurn.mockResolvedValue(undefined);
    loaded.runtime.completeTurn.mockImplementation(
      async (input) => input.answer,
    );
    await loaded.session.initialize(new AbortController().signal);
    const abortTurn = mocks.create.mock.calls[0][8] as (turnId: string) => void;
    const ended = () =>
      loaded.runtime.completeTurn.mock.calls.at(-1)?.[0] as ModTurnComplete;
    return { ...loaded, abortTurn, ended };
  };

  const loadPrompts = async () => {
    const loaded = setup();
    loaded.runtime.promptHooks = ['hello-mod'];
    await loaded.session.initialize(new AbortController().signal);
    return loaded;
  };

  // 【補足】Mod が $.prompt.submit で投入するプロンプトのキュー（queuePrompt / takeSubmittedPrompt など）のテスト群。
  // 投入されたプロンプトはすぐには実行されず、セッションがアイドルになってからホスト側が取り出して実行する。
  // 暴走（Mod 同士がプロンプトを投げ合って無限にターンを回す）を防ぐため、人がプロンプトを送るまでに Mod が始められる
  // ターン数には上限（MOD_PROMPT_TURN_LIMIT = 8）がある。
  describe('prompts a Mod submits', () => {
    // 【補足】createGroup に渡された queuePrompt（index 11）を取り出す。戻り値は undefined なら受理、文字列なら拒否理由。
    const queueOf = (index = 0) =>
      mocks.create.mock.calls[index][11] as
        | ((prompt: ModQueuedPrompt) => string | undefined)
        | undefined;
    const prompt = (text: string): ModQueuedPrompt => ({
      plugin: 'lint',
      text,
    });

    // 【補足】投入されたプロンプトは順番どおりにキューへ入り、takeSubmittedPrompt() で 1 件ずつ取り出せる。
    // context（追加の文脈）や asUser（ユーザー本人の発言として扱う）もそのまま保たれる。
    it('queues them for the session to run once idle, in order', async () => {
      const { session } = setup();
      await session.initialize(new AbortController().signal);
      const queue = queueOf()!;
      expect(session.hasSubmittedPrompts).toBe(false);
      expect(queue(prompt('one'))).toBeUndefined();
      expect(queue({ ...prompt('two'), context: ['c'], asUser: true })).toBe(
        undefined,
      );
      expect(session.hasSubmittedPrompts).toBe(true);
      expect(session.takeSubmittedPrompt()).toEqual(prompt('one'));
      expect(session.takeSubmittedPrompt()).toEqual({
        ...prompt('two'),
        context: ['c'],
        asUser: true,
      });
      expect(session.takeSubmittedPrompt()).toBeUndefined();
      expect(session.hasSubmittedPrompts).toBe(false);
    });

    // 【補足】キュー待ちと開始済みの合計が 8 件に達すると、9 件目は拒否理由の文字列が返り、'ui_log' に拒否が記録される。
    // キューを空にしても上限は解除されず、人がプロンプトを送った（notePersonPrompt()）ときに初めてリセットされる。
    it(`refuses past ${MOD_PROMPT_TURN_LIMIT} turns until the person sends a prompt`, async () => {
      const { session, adapter } = setup();
      await session.initialize(new AbortController().signal);
      const queue = queueOf()!;
      // Queued and started prompts count alike.
      // キュー待ちのプロンプトも開始済みのプロンプトも同じく数える。
      for (let i = 0; i < MOD_PROMPT_TURN_LIMIT; i++) {
        expect(queue(prompt(`p${i}`))).toBeUndefined();
        if (i % 2) session.takeSubmittedPrompt();
      }
      const refused = queue(prompt('one more'));
      // The guide and the design doc promise 8.
      // ガイドと設計ドキュメントは 8 を約束している。
      expect(MOD_PROMPT_TURN_LIMIT).toBe(8);
      expect(refused).toBe(
        'the Mods have started 8 turns since the last prompt from the person',
      );
      expect(adapter.emitSystemMessage).toHaveBeenCalledWith(
        'ui_log',
        expect.objectContaining({
          plugin: 'lint',
          text: `$.prompt.submit refused: ${refused}`,
        }),
      );
      while (session.takeSubmittedPrompt());
      expect(queue(prompt('still'))).toBe(refused);
      session.notePersonPrompt();
      expect(queue(prompt('again'))).toBeUndefined();
    });

    // 【補足】終わったセッション向けにキューされたプロンプトは取り出せない（別セッションで実行されないように）。
    // close() 後は投入も 'the session is ending' で拒否される。
    it('drops a prompt queued for a session that has ended, or once it closes', async () => {
      const { session, config } = setup();
      await session.initialize(new AbortController().signal);
      const queue = queueOf()!;
      queue(prompt('old'));
      config.getSessionId.mockReturnValue('session-2');
      expect(session.hasSubmittedPrompts).toBe(false);
      expect(session.takeSubmittedPrompt()).toBeUndefined();
      config.getSessionId.mockReturnValue('session-1');
      expect(queue(prompt('new'))).toBeUndefined();
      await session.close();
      expect(session.takeSubmittedPrompt()).toBeUndefined();
      expect(queue(prompt('late'))).toBe('the session is ending');
    });

    // 【補足】/clear で古いセッションを終了させている最中（session.end の中）に投入されたプロンプトは拒否される。
    // 新しいセッションは古いセッションのキューも回数も引き継がず、まっさらな状態（8 件まで受理）で始まる。
    it('refuses a prompt while /clear ends the session, and starts the next one clean', async () => {
      const { session, config, runtime } = setup();
      await session.initialize(new AbortController().signal);
      const queue = queueOf()!;
      for (let index = 0; index < MOD_PROMPT_TURN_LIMIT; index++)
        expect(queue(prompt(`p${index}`))).toBeUndefined();
      session.takeSubmittedPrompt();
      // The config moves to the next session before the old one ends.
      // Config は古いセッションが終わる前に次のセッションへ移る。
      config.getSessionId.mockReturnValue('session-2');
      let atEnd: string | undefined;
      runtime.end.mockImplementation(async () => {
        atEnd = queue(prompt('at end'));
      });
      await session.syncSession('clear');
      expect(runtime.end).toHaveBeenCalled();
      expect(atEnd).toBe('the session is ending');
      expect(session.takeSubmittedPrompt()).toBeUndefined();
      // Neither the old session's queue nor its turns count against this one.
      // 古いセッションのキューもターン数も、このセッションの上限には数えない。
      for (let index = 0; index < MOD_PROMPT_TURN_LIMIT; index++)
        expect(queue(prompt(`n${index}`))).toBeUndefined();
      expect(session.takeSubmittedPrompt()?.text).toBe('n0');
    });

    // 【補足】discardSubmittedPrompts()（実行側がキューを破棄する）で、まだ始まっていないプロンプトは捨てられ、
    // その分の上限枠も空く。
    it('drops what has not started when a run discards it, freeing the limit', async () => {
      const { session } = setup();
      await session.initialize(new AbortController().signal);
      const queue = queueOf()!;
      for (let index = 0; index < MOD_PROMPT_TURN_LIMIT; index++)
        expect(queue(prompt(`p${index}`))).toBeUndefined();
      session.discardSubmittedPrompts();
      expect(session.takeSubmittedPrompt()).toBeUndefined();
      expect(queue(prompt('after'))).toBeUndefined();
      expect(session.takeSubmittedPrompt()?.text).toBe('after');
    });

    // 【補足】人がターンを止めた（Esc などで中断 → stopSubmittedPrompts()）後は、キューを空にし、人が次のプロンプトを
    // 送るまで Mod の投入を拒否する（止めたのに Mod が勝手に次のターンを始めないように）。
    // その間に戻されたプロンプト（returnSubmittedPrompt）も捨てる。新しいセッションでは停止状態は解除される。
    it('refuses the Mods’ prompts after the person stops a turn, until they send one', async () => {
      const { session, config } = setup();
      await session.initialize(new AbortController().signal);
      const queue = queueOf()!;
      expect(queue(prompt('queued'))).toBeUndefined();
      const taken = session.takeSubmittedPrompt()!;
      expect(queue(prompt('waiting'))).toBeUndefined();
      session.stopSubmittedPrompts();
      expect(session.hasSubmittedPrompts).toBe(false);
      // What a stopped turn's hooks submit, awaited or not, does not run.
      // 止められたターンのフックが投入したもの（await したかどうかに関係なく）は実行されない。
      expect(queue(prompt('from turn.complete'))).toBe(
        'the person stopped a turn and has not sent a prompt since',
      );
      session.returnSubmittedPrompt(taken);
      expect(session.takeSubmittedPrompt()).toBeUndefined();
      session.notePersonPrompt();
      expect(queue(prompt('after'))).toBeUndefined();
      expect(session.takeSubmittedPrompt()?.text).toBe('after');
      // A new session starts unstopped.
      // 新しいセッションは停止されていない状態で始まる。
      session.stopSubmittedPrompts();
      config.getSessionId.mockReturnValue('session-2');
      await session.syncSession('clear');
      expect(queue(prompt('fresh'))).toBeUndefined();
    });

    // 【補足】ターミナルホストを作るヘルパー。runsPrompts は「Mod のプロンプトを実行できる」と宣言するか、
    // promptQueued はプロンプトがキューに入ったときの通知（アイドル時に実行するため）。
    const terminal = (runsPrompts?: boolean, promptQueued = vi.fn()) =>
      setup(
        { isInteractive: () => true },
        {
          surface: 'terminal',
          log: vi.fn(),
          presentation: () => ({ isFullscreen: false, columns: 80 }),
          prompts: () => true,
          ...(runsPrompts === undefined
            ? {}
            : { runsPrompts: () => runsPrompts }),
          promptQueued,
        },
      );

    // 【補足】runsPrompts を宣言しない/false のターミナルには queuePrompt を渡さない（Mod は $.prompt.submit を使えない）。
    // true のときだけ渡し、投入のたびに promptQueued でターミナルへ知らせる。
    it('offers a terminal a queue only once it runs the prompts', async () => {
      for (const runs of [undefined, false]) {
        mocks.create.mockClear();
        const { session } = terminal(runs);
        await session.initialize(new AbortController().signal);
        expect(queueOf()).toBeUndefined();
      }
      mocks.create.mockClear();
      const promptQueued = vi.fn();
      const { session } = terminal(true, promptQueued);
      await session.initialize(new AbortController().signal);
      expect(queueOf()!(prompt('one'))).toBeUndefined();
      // The terminal hears each prompt queued, to run it once idle.
      // ターミナルはキューに入った各プロンプトの通知を受け、アイドルになったら実行する。
      expect(promptQueued).toHaveBeenCalledTimes(1);
      expect(session.takeSubmittedPrompt()).toEqual(prompt('one'));
    });

    // 【補足】returnSubmittedPrompt(): 取り出したがターンを開始できなかったプロンプトをキューの先頭に戻す。
    // - 戻したプロンプトは「開始済み」としては数えない（キュー待ちとしてだけ数える）。
    // - 同じプロンプトを 2 回戻しても 1 回分しか戻らない。
    // - 取り出した後にセッションが変わっていたら戻さない。
    it('puts back a prompt whose turn could not start, uncounted', async () => {
      const { session, config } = setup();
      await session.initialize(new AbortController().signal);
      const queue = queueOf()!;
      for (let index = 0; index < MOD_PROMPT_TURN_LIMIT - 1; index++)
        queue(prompt(`p${index}`));
      const first = session.takeSubmittedPrompt()!;
      queue(prompt('last'));
      expect(queue(prompt('over'))).toBeDefined();
      session.returnSubmittedPrompt(first);
      // A prompt is put back once.
      // プロンプトが戻されるのは 1 回だけ。
      session.returnSubmittedPrompt(first);
      expect(queue(prompt('over'))).toBeDefined();
      expect(session.takeSubmittedPrompt()).toEqual(prompt('p0'));
      expect(session.takeSubmittedPrompt()).toEqual(prompt('p1'));
      // A session that ended since takes nothing back.
      // その後に終わったセッションは何も受け戻さない。
      const taken = session.takeSubmittedPrompt()!;
      config.getSessionId.mockReturnValue('session-2');
      session.returnSubmittedPrompt(taken);
      config.getSessionId.mockReturnValue('session-1');
      expect(session.takeSubmittedPrompt()).toEqual(prompt('p3'));
      // Put back, it counts as queued, not as started too.
      // 戻されたプロンプトはキュー待ちとして数え、開始済みとしては二重に数えない。
      session.discardSubmittedPrompts();
      session.notePersonPrompt();
      queue(prompt('again'));
      session.returnSubmittedPrompt(session.takeSubmittedPrompt()!);
      session.discardSubmittedPrompts();
      for (let index = 0; index < MOD_PROMPT_TURN_LIMIT; index++)
        expect(queue(prompt(`n${index}`))).toBeUndefined();
    });
  });

  // 【補足】ここからは人が入力したプロンプトに対する prompt.submit フック（submitPrompt()）のテスト。
  // hearsPrompts は「prompt.submit をフックする Mod が読み込まれているか」。close 後は false。
  it('says whether a loaded Mod hooks prompt.submit', async () => {
    const quiet = setup();
    await quiet.session.initialize(new AbortController().signal);
    expect(quiet.session.hearsPrompts).toBe(false);
    const { session } = await loadPrompts();
    expect(session.hearsPrompts).toBe(true);
    await session.close();
    expect(session.hearsPrompts).toBe(false);
  });

  // 【補足】フックが無ければ Mod を呼ばず、プロンプトをそのまま返す。
  it('passes a prompt through when no hook hears prompt.submit', async () => {
    const { session, runtime } = setup();
    await session.initialize(new AbortController().signal);
    expect(await session.submitPrompt('hi', turnSignal)).toEqual({
      text: 'hi',
    });
    expect(runtime.submitPrompt).not.toHaveBeenCalled();
  });

  // 【補足】フックが書き換えたテキストと追加の context を、そのまま送信内容として返す。
  // Mod には { text, wait: false, origin: { kind: 'sdk' } } が渡される。
  it('enters the prompt and context the hooks passed on', async () => {
    const { session, runtime } = await loadPrompts();
    runtime.submitPrompt.mockResolvedValue({ text: 'HI', context: ['note'] });
    expect(await session.submitPrompt('hi', turnSignal)).toEqual({
      text: 'HI',
      context: ['note'],
    });
    expect(runtime.submitPrompt).toHaveBeenCalledWith(
      { text: 'hi', wait: false, origin: { kind: 'sdk' } },
      expect.any(AbortSignal),
    );
  });

  // 【補足】フックがプロンプトを空文字や空白だけに書き換えた場合は、送信せず drop（理由付き）にする。
  it('drops a prompt the hooks rewrote to nothing', async () => {
    const { session, runtime } = await loadPrompts();
    for (const text of ['', ' \n ']) {
      runtime.submitPrompt.mockResolvedValueOnce({ text, context: ['note'] });
      expect(await session.submitPrompt('hi', turnSignal)).toEqual({
        drop: 'Prompt dropped by a hook: it left the prompt empty',
      });
    }
  });

  // 【補足】フックがプロンプトを止めた理由は、制御文字を除いた 1 行・最大 4,096 文字（超えたら '…' で切る）で表示する。
  // byHook: true は「フックが明示的に止めた」、false は「フックが次へ渡さずに応答した」で、前置きの文言が変わる。
  it('says why a prompt was dropped, in one line of 4,096 characters', async () => {
    const { session, runtime } = await loadPrompts();
    runtime.submitPrompt.mockResolvedValueOnce({
      drop: 'it holds\na secret\u001b[31m',
      byHook: true,
    });
    expect(await session.submitPrompt('hi', turnSignal)).toEqual({
      drop: 'Prompt dropped by a hook: it holds a secret',
    });
    runtime.submitPrompt.mockResolvedValueOnce({
      drop: 'x'.repeat(5000),
      byHook: true,
    });
    expect(await session.submitPrompt('hi', turnSignal)).toEqual({
      drop: `Prompt dropped by a hook: ${'x'.repeat(4096)}…`,
    });
    runtime.submitPrompt.mockResolvedValueOnce({
      drop: 'a hook answered without passing the prompt on',
      byHook: false,
    });
    expect(await session.submitPrompt('hi', turnSignal)).toEqual({
      drop: 'Prompt not submitted: a hook answered without passing the prompt on',
    });
  });

  // 【補足】フック（ワーカー）が失敗してもユーザーのプロンプトは失わずにそのまま通す（フェイルオープン）。
  // ただしユーザー自身が中断した場合は例外にして送信しない。
  it('lets a prompt through when the hooks fail, but not when it is cancelled', async () => {
    const { session, runtime } = await loadPrompts();
    runtime.submitPrompt.mockRejectedValueOnce(new Error('worker failed'));
    expect(await session.submitPrompt('hi', turnSignal)).toEqual({
      text: 'hi',
    });
    const cancel = new AbortController();
    runtime.submitPrompt.mockImplementationOnce(async (_input, signal) => {
      cancel.abort();
      signal.throwIfAborted();
      return { text: 'unreached' };
    });
    await expect(session.submitPrompt('hi', cancel.signal)).rejects.toThrow();
  });

  // 【補足】Mod に渡せるサイズ（MOD_MAX_BYTES）を超えるプロンプトはフックを通さずそのまま送り、スキップした旨をログに出す。
  it('runs no hook on a prompt too long for a Mod payload, and says so', async () => {
    const { session, runtime, adapter } = await loadPrompts();
    const long = 'x'.repeat(MOD_MAX_BYTES);
    expect(await session.submitPrompt(long, turnSignal)).toEqual({
      text: long,
    });
    expect(runtime.submitPrompt).not.toHaveBeenCalled();
    expect(adapter.emitSystemMessage).toHaveBeenLastCalledWith('ui_log', {
      plugin: 'hello-mod',
      text: 'prompt.submit hook skipped: the prompt is too long for a Mod payload',
    });
  });

  // 【補足】ここからはターンフック（turn.start / turn.complete）のテスト。startTurn() はエージェントの 1 ターン
  // （ユーザーのプロンプト → モデル応答 → ツール実行…）の開始時に呼ばれ、戻り値の turn に対して saw(イベント) で
  // ストリームを見せ、complete(理由) で終了を知らせる。
  // このテスト: どちらのフックも無ければ startTurn は undefined（何もしない）。turn.complete だけあれば turn を返し、
  // turn.start は呼ばずに completeTurn だけを 1 回呼ぶ。
  it('starts no turn when no hook hears the turn events', async () => {
    const { session, runtime } = setup();
    await session.initialize(new AbortController().signal);
    expect(session.startTurn('hi', turnSignal, abortHost)).toBeUndefined();
    runtime.turnHooks = { start: false, complete: ['hello-mod'] };
    const turn = session.startTurn('hi', turnSignal, abortHost);
    expect(turn).toBeDefined();
    // A turn.start would have queued ahead of the turn's end.
    // turn.start があれば、ターン終了より先にキューに積まれていたはず。
    await turn!.complete();
    expect(runtime.completeTurn).toHaveBeenCalledOnce();
    expect(runtime.startTurn).not.toHaveBeenCalled();
  });

  // 【補足】turn.start はモデルへのリクエストと並行して非同期に走り、モデル呼び出しを待たせない。
  // turn.complete はそのターンのツール呼び出しフックが終わった後に走る（order が ['tool', 'complete']）。
  // 回答はストリームされた本文の連結（'Do' + 'ne. ' → 'Done.'、末尾空白は除去）。終了通知は 1 回だけで、
  // その後のイベントや 2 回目の complete() は無視され、同じ Promise が返る。
  it('runs turn.start beside the turn and its end after the turn tools', async () => {
    const { session, runtime, ended } = await loadTurns();
    runtime.hasToolHooks = true;
    let release: () => void = () => {};
    runtime.startTurn.mockImplementation(
      () => new Promise<void>((resolve) => (release = resolve)),
    );
    const order: string[] = [];
    runtime.runTool.mockImplementation(async () => {
      order.push('tool');
      return { result: {} };
    });
    runtime.completeTurn.mockImplementation(async (input) => {
      order.push('complete');
      return input.answer;
    });
    const turn = session.startTurn('Fix it', turnSignal, abortHost)!;
    // The model request does not wait for the hooks.
    // モデルへのリクエストはフックを待たない。
    expect(runtime.startTurn).not.toHaveBeenCalled();
    await vi.waitFor(() =>
      expect(runtime.startTurn).toHaveBeenCalledWith(
        { text: 'Fix it', turnId: turn.id },
        expect.any(AbortSignal),
      ),
    );
    const tool = session.toolCall(() => {})!(
      { tool: 'read_file' },
      vi.fn(),
      new AbortController().signal,
    );
    turn.saw(content('Do'));
    turn.saw(content('ne. '));
    turn.saw(finished());
    const done = turn.complete();
    expect(order).toEqual([]);
    release();
    await Promise.all([tool, done]);
    expect(order).toEqual(['tool', 'complete']);
    expect(ended()).toEqual({
      answer: 'Done.',
      durationMs: expect.any(Number),
      isAborted: false,
      turnId: turn.id,
      reason: 'answer',
    });
    // The end is reported once, and later events change nothing.
    // 終了は 1 回だけ報告され、その後のイベントは何も変えない。
    turn.saw(content('later'));
    expect(turn.complete('error')).toBe(done);
    expect(runtime.completeTurn).toHaveBeenCalledOnce();
  });

  // 【補足】turn.complete に渡す「回答（answer）」の決め方を、ストリームのさまざまなパターンで確認する:
  // - 再試行（Retry）: 失敗した試行の途中テキストは捨て、新しい試行の内容に置き換える。
  // - モデルのフォールバック（ModelFallback）: 切り替え後のモデルの出力が回答。
  // - 継続（Retry + isContinuation）: 出力上限で途切れた続きを生成する場合は、前の部分に連結する。
  // - ツール実行中に中断: 最後に完了した応答（'Reading the file.'）が回答。思考（Thought）は回答に含めない。
  it('answers with the last response the turn streamed', async () => {
    const { session, ended } = await loadTurns();
    const retried = session.startTurn('', turnSignal, abortHost)!;
    retried.saw(content('Checking.'));
    retried.saw(finished());
    retried.saw(content('Half'));
    // A fresh attempt replaces what the failed one streamed.
    // 新しい試行は、失敗した試行がストリームした内容を置き換える。
    retried.saw({ type: LlmEventType.Retry });
    retried.saw(content('Done.'));
    retried.saw(finished());
    await retried.complete();
    expect(ended().answer).toBe('Done.');

    const fellBack = session.startTurn('', turnSignal, abortHost)!;
    fellBack.saw(content('Overloaded'));
    fellBack.saw({
      type: LlmEventType.ModelFallback,
      fromModel: 'qwen-max',
      toModel: 'qwen-plus',
      fallbackIndex: 1,
    });
    fellBack.saw(content('Done on the fallback.'));
    await fellBack.complete('aborted');
    expect(ended().answer).toBe('Done on the fallback.');

    const continued = session.startTurn('', turnSignal, abortHost)!;
    continued.saw(content('Part one, '));
    continued.saw({ type: LlmEventType.Retry, isContinuation: true });
    continued.saw(content('part two.'));
    await continued.complete('aborted');
    expect(ended()).toMatchObject({
      answer: 'Part one, part two.',
      isAborted: true,
      reason: 'aborted',
    });

    // MAX_TOKENS finished the first part before the model went on.
    // モデルが続きを生成する前に、最初の部分は MAX_TOKENS（出力トークン上限）で終わっていた。
    const recovered = session.startTurn('', turnSignal, abortHost)!;
    recovered.saw(content('Part one, '));
    recovered.saw(finished());
    recovered.saw({ type: LlmEventType.Retry, isContinuation: true });
    recovered.saw(content('part two.'));
    recovered.saw(finished());
    await recovered.complete();
    expect(ended().answer).toBe('Part one, part two.');

    // Cancelled while its tools ran: the last finished response stands.
    // ツール実行中に取り消された場合は、最後に完了した応答がそのまま回答になる。
    const cancelled = session.startTurn('', turnSignal, abortHost)!;
    cancelled.saw({
      type: LlmEventType.Thought,
      value: { subject: 'x', description: 'thinking' },
    });
    cancelled.saw(content('Reading the file.'));
    cancelled.saw(finished());
    await cancelled.complete('aborted');
    expect(ended().answer).toBe('Reading the file.');
  });

  // 【補足】終了理由（reason）の判定: エラー・ループ検出・最大ターン数超過・トークン上限超過のイベントを見たターンや、
  // complete('error') で終わったターンは 'error'。エラーの後でも最終的にユーザーが中断したなら 'aborted' を優先する。
  it('tells an error from an answer and an abort', async () => {
    const { session, ended } = await loadTurns();
    for (const event of [
      { type: LlmEventType.Error, value: { error: { message: 'boom' } } },
      { type: LlmEventType.LoopDetected },
      { type: LlmEventType.MaxSessionTurns },
      {
        type: LlmEventType.SessionTokenLimitExceeded,
        value: { currentTokens: 2, limit: 1, message: 'limit' },
      },
    ] as ServerLlmStreamEvent[]) {
      const turn = session.startTurn('', turnSignal, abortHost)!;
      turn.saw(event);
      await turn.complete();
      expect(ended()).toMatchObject({ reason: 'error', isAborted: false });
    }
    const thrown = session.startTurn('', turnSignal, abortHost)!;
    await thrown.complete('error');
    expect(ended().reason).toBe('error');
    const failedThenCancelled = session.startTurn('', turnSignal, abortHost)!;
    failedThenCancelled.saw({
      type: LlmEventType.LoopDetected,
    } as ServerLlmStreamEvent);
    await failedThenCancelled.complete('aborted');
    expect(ended().reason).toBe('aborted');
  });

  // 【補足】ターン内の各応答のトークン使用量を合計して turn.complete の usage に入れる（Claude Code 互換の形式）。
  // 計算（Gemini の場合、思考トークンは出力とは別に数えられるので出力に足す）:
  //   1 件目: 入力 100 − キャッシュ読み 60 = 40、出力 10 + 思考 5 = 15
  //   2 件目: 入力 50 − キャッシュ読み 20 − キャッシュ書き込み 25 = 5、出力 3
  //   合計: input 45、output 18、cache_read 80、cache_creation 25
  // モデル名は、このセッションのメインのやり取りで最後に応答したモデル（qwen-plus）。ターン開始前の応答、
  // サブエージェント（reviewer）の応答、プロンプト候補生成（prompt_suggestion）の応答は無視する。
  // 応答が 1 つも無いターンには usage を付けない。
  it('sums the API counts of the turn responses and names the last model', async () => {
    const { session, ended } = await loadTurns(['hello-mod'], {
      getContentGeneratorConfig: () => ({ authType: 'gemini-api-key' }),
    });
    uiTelemetryService.addEvent(apiResponse({ model: 'before' }), 'session-1');
    const turn = session.startTurn('', turnSignal, abortHost)!;
    turn.saw(
      finished({
        promptTokenCount: 100,
        cachedContentTokenCount: 60,
        candidatesTokenCount: 10,
        thoughtsTokenCount: 5,
      }),
    );
    // A fallback: the model that answered last names the turn.
    // フォールバックの場合: 最後に応答したモデルがそのターンのモデル名になる。
    uiTelemetryService.addEvent(
      apiResponse({ model: 'qwen-max' }),
      'session-1',
    );
    uiTelemetryService.addEvent(
      apiResponse({ model: 'qwen-plus' }),
      'session-1',
    );
    uiTelemetryService.addEvent(
      apiResponse({ model: 'reviewer-model', subagent_name: 'reviewer' }),
      'session-1',
    );
    uiTelemetryService.addEvent(
      apiResponse({
        model: 'suggestion-model',
        prompt_id: 'prompt_suggestion',
      }),
      'session-1',
    );
    // An Anthropic response reports its cache writes apart.
    // Anthropic の応答は、キャッシュへの書き込みを別に報告する。
    const written = {
      promptTokenCount: 50,
      cachedContentTokenCount: 20,
      candidatesTokenCount: 3,
    };
    setGenAiUsageProvenance(written, { cacheCreationInputTokens: 25 });
    turn.saw(finished(written));
    turn.saw(finished(undefined));
    await turn.complete();
    expect(ended().usage).toEqual({
      input_tokens: 45,
      output_tokens: 18,
      cache_read_input_tokens: 80,
      cache_creation_input_tokens: 25,
      model: 'qwen-plus',
    });

    const quiet = session.startTurn('', turnSignal, abortHost)!;
    await quiet.complete('aborted');
    expect(ended()).not.toHaveProperty('usage');
  });

  // 【補足】OpenAI 互換や Qwen OAuth のプロバイダーは、思考（reasoning）トークンを出力トークンに含めて報告するため、
  // 思考トークンを足さない（二重計上しない）。出力は 8 のまま。
  it.each(['openai', 'openai-responses', 'qwen-oauth'])(
    'counts reasoning once where the provider includes it in the output (%s)',
    async (authType) => {
      const { session, ended } = await loadTurns(['hello-mod'], {
        getContentGeneratorConfig: () => ({ authType }),
      });
      const turn = session.startTurn('', turnSignal, abortHost)!;
      turn.saw(
        finished({
          promptTokenCount: 10,
          candidatesTokenCount: 8,
          thoughtsTokenCount: 6,
        }),
      );
      await turn.complete();
      expect(ended().usage).toMatchObject({
        input_tokens: 10,
        output_tokens: 8,
        model: 'qwen-max',
      });
    },
  );

  // 【補足】プロバイダーが壊れた値（NaN、負数、小数、Infinity、文字列）を返しても、Mod に渡せる値（0 以上の整数）に直す。
  // 不正な値は 0、小数は切り捨て。Mod エンジン側の検証（validateResult）を通ることも確認する。
  it('takes a count that is not one as the Mods can carry it', async () => {
    const { session, ended } = await loadTurns();
    const turn = session.startTurn('', turnSignal, abortHost)!;
    turn.saw(
      finished({
        promptTokenCount: NaN,
        cachedContentTokenCount: -3,
        candidatesTokenCount: 7.6,
        thoughtsTokenCount: Infinity,
        totalTokenCount: '9' as unknown as number,
      }),
    );
    await turn.complete();
    const usage = ended().usage!;
    expect(usage).toEqual({
      input_tokens: 0,
      output_tokens: 7,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
      model: expect.any(String),
    });
    // The engine hands the usage back, and its own check must pass it.
    // エンジンは usage を返してくるので、エンジン自身の検証にも通らなければならない。
    expect(() =>
      validateResult('turn.complete', { text: '', usage }),
    ).not.toThrow();
  });

  // 【補足】ターンのモデル名は、そのターン自身のプロンプト ID（prompt-1）の応答から決める。並行して動いた
  // /btw（横からの質問）など、別のプロンプト ID の応答のモデルは使わない。
  it('names the model of the turn’s own prompt, not a concurrent one', async () => {
    const { session, ended } = await loadTurns();
    const turn = session.startTurn('', turnSignal, abortHost, 'prompt-1')!;
    uiTelemetryService.addEvent(
      apiResponse({ model: 'qwen-plus', prompt_id: 'prompt-1' }),
      'session-1',
    );
    // A /btw side question answers under its own prompt id.
    // /btw の横からの質問は、自分専用のプロンプト ID で応答する。
    uiTelemetryService.addEvent(
      apiResponse({ model: 'btw-model', prompt_id: 'session-1########9' }),
      'session-1',
    );
    turn.saw(finished({ promptTokenCount: 1, candidatesTokenCount: 1 }));
    await turn.complete();
    expect(ended().usage?.model).toBe('qwen-plus');
  });

  // 【補足】合計トークン数（totalTokenCount）が整合している場合は、それで「思考が出力に含まれるか」を判定する（認証種別より優先）。
  // 1 件目: 10 + 8 = 18 なので思考は出力 8 に含まれている → 出力 8。2 件目: 10 + 8 + 6 = 24 なので別枠 → 8 + 6 = 14。
  it('lets a consistent total decide whether reasoning is in the output', async () => {
    const { session, ended } = await loadTurns(['hello-mod'], {
      getContentGeneratorConfig: () => ({ authType: 'gemini-api-key' }),
    });
    const turn = session.startTurn('', turnSignal, abortHost)!;
    // The total shows the reasoning inside the output, whatever the auth.
    // 合計値から、認証種別に関係なく思考が出力の中に含まれていることが分かる。
    turn.saw(
      finished({
        promptTokenCount: 10,
        candidatesTokenCount: 8,
        thoughtsTokenCount: 6,
        totalTokenCount: 18,
      }),
    );
    // And here beside it.
    // こちらでは出力とは別枠になっている。
    turn.saw(
      finished({
        promptTokenCount: 10,
        candidatesTokenCount: 8,
        thoughtsTokenCount: 6,
        totalTokenCount: 24,
      }),
    );
    await turn.complete();
    expect(ended().usage).toMatchObject({ output_tokens: 8 + 14 });
  });

  // 【補足】ターンが中断されると実行中の turn.start も中断されるが、turn.complete は中断済みシグナルでは呼ばれない
  // （中断されたターンでも Mod は終了通知を受け取れる）。
  it('ends a running turn.start with its turn, but not turn.complete', async () => {
    const { session, runtime } = await loadTurns();
    const host = new AbortController();
    const turn = session.startTurn('Fix it', host.signal, abortHost)!;
    await vi.waitFor(() => expect(runtime.startTurn).toHaveBeenCalledOnce());
    const started = runtime.startTurn.mock.calls[0][1];
    expect(started.aborted).toBe(false);
    host.abort();
    expect(started.aborted).toBe(true);
    await turn.complete('aborted');
    expect(runtime.completeTurn.mock.calls[0][1].aborted).toBe(false);
  });

  // 【補足】Mod に渡すには長すぎるプロンプトや回答は、先頭と末尾を残して中央を '[... truncated for Mods ...]' で省略し、
  // 128 KiB（131,072 バイト）以内に収める。省略したことは isTextTruncated / isAnswerTruncated で知らせる。
  it('keeps the head and tail of a prompt or answer too long for a Mod payload', async () => {
    const { session, runtime, adapter, ended } = await loadTurns(['long-mod']);
    const long = 'a'.repeat(200_000) + 'z'.repeat(200_000);
    const turn = session.startTurn(long, turnSignal, abortHost)!;
    turn.saw(content(long));
    turn.saw(finished());
    await turn.complete();
    const started = runtime.startTurn.mock.calls[0][0];
    expect(started).toEqual({
      text: expect.stringMatching(
        /^a+\n\[\.\.\. truncated for Mods \.\.\.\]\nz+$/,
      ),
      turnId: turn.id,
      isTextTruncated: true,
    });
    expect(Buffer.byteLength(JSON.stringify(started.text))).toBeLessThanOrEqual(
      131_072,
    );
    expect(ended()).toMatchObject({
      answer: started.text,
      isAnswerTruncated: true,
    });
    // The hooks returned the answer they heard, so no note goes beneath it.
    // フックは受け取った回答をそのまま返したので、回答の下には注記を出さない。
    expect(
      adapter.emitSystemMessage.mock.calls.filter(
        ([, data]) => data.plugin === 'long-mod',
      ),
    ).toEqual([]);
  });

  // 【補足】turn.complete フックが回答と異なるテキスト（例: 要約 'TL;DR'）を返した場合だけ、回答の下に 'ui_log' として表示する。
  // 回答と同じ（'Done.'）や空白だけ（'  '）なら表示しない。複数の Mod の場合は 'hello-mod+other-mod' と連名にする。
  // 4,096 文字を超えたら '…' で切るが、サロゲートペア（絵文字 U+1F600 など 2 単位で 1 文字）を途中で割らない。
  it('shows a different turn.complete text beneath the answer', async () => {
    const { session, runtime, adapter } = await loadTurns([
      'hello-mod',
      'other-mod',
    ]);
    for (const text of [
      'Done.',
      '  ',
      'TL;DR',
      'x'.repeat(5000),
      `${'x'.repeat(4095)}\u{1F600}tail`,
    ]) {
      runtime.completeTurn.mockResolvedValueOnce(text);
      const turn = session.startTurn('', turnSignal, abortHost)!;
      turn.saw(content('Done.'));
      turn.saw(finished());
      await turn.complete();
    }
    expect(
      adapter.emitSystemMessage.mock.calls.filter(
        ([, data]) => data.plugin === 'hello-mod+other-mod',
      ),
    ).toEqual([
      ['ui_log', { plugin: 'hello-mod+other-mod', text: 'TL;DR' }],
      [
        'ui_log',
        { plugin: 'hello-mod+other-mod', text: `${'x'.repeat(4096)}…` },
      ],
      [
        'ui_log',
        {
          plugin: 'hello-mod+other-mod',
          text: `${'x'.repeat(4095)}\u{1F600}…`,
        },
      ],
    ]);
  });

  // 【補足】ターミナルでは turn.complete のテキストに独自の上限 4,096 文字を使う（3,000 文字はそのまま表示される）。
  it('keeps a turn.complete text to its own 4,096 in a terminal', async () => {
    const log = vi.fn();
    const { session, runtime } = setup(
      { isInteractive: () => true },
      {
        surface: 'terminal',
        log,
        presentation: () => ({ isFullscreen: false, columns: 80 }),
      },
    );
    runtime.turnHooks = { start: false, complete: ['hello-mod'] };
    await session.initialize(new AbortController().signal);
    runtime.completeTurn.mockResolvedValueOnce('x'.repeat(3000));
    await session.startTurn('', turnSignal, abortHost)!.complete();
    // Unlike a $.ui.log line, which a terminal cuts at 2,000.
    // ターミナルが 2,000 文字で切る $.ui.log の行とは異なる。
    expect(log).toHaveBeenLastCalledWith(
      {
        text: 'x'.repeat(3000),
        to: 'transcript',
        plugin: 'hello-mod',
        sessionId: 'session-1',
      },
      'hello-mod',
      'session-1',
    );
  });

  // 【補足】ヘッドレスのテキスト出力モードでは、turn.complete の注記を stderr に '[Mod <名前>] <テキスト>' として書く。
  // 回答は実行終了時に stdout へ書かれるので、注記はそれを待ってから（close 後の flushOutput() で）、stdout の書き込みが
  // 完了（drain）した後に出す。注記の制御文字（ESC による色指定）は除去される。
  it('writes a text-mode note beneath the answer', async () => {
    const order: string[] = [];
    // Each write answers its callback, as a drained stream does.
    // 各 write は、書き込みが完了（drain）したストリームと同じように、コールバックを呼び返す。
    // 【補足】stdout/stderr の write をスパイして書き込み順を order に記録する。onTestFinished で必ず元に戻す。
    const spyWrite = (stream: NodeJS.WriteStream, name: string) => {
      const spy = vi.spyOn(stream, 'write').mockImplementation(((
        chunk: unknown,
        encoding?: unknown,
        callback?: unknown,
      ) => {
        order.push(String(chunk).includes('TL;DR') ? 'note' : name);
        const done = typeof encoding === 'function' ? encoding : callback;
        if (typeof done === 'function') done();
        return true;
      }) as typeof stream.write);
      onTestFinished(() => spy.mockRestore());
      return spy;
    };
    const stderr = spyWrite(process.stderr, 'stderr');
    spyWrite(process.stdout, 'stdout');
    const { session, runtime } = await loadTurns(['hello-mod'], {
      getOutputFormat: () => OutputFormat.TEXT,
    });
    runtime.completeTurn.mockResolvedValueOnce('TL;DR\u001b[31m');
    await session.startTurn('', turnSignal, abortHost)!.complete();
    const notes = () =>
      stderr.mock.calls.filter(([text]) => String(text).includes('TL;DR'));
    // The answer is written when the run ends; the note waits for it.
    // 回答は実行の終了時に書かれるので、注記はそれを待つ。
    expect(notes()).toEqual([]);
    await session.close();
    expect(notes()).toEqual([]);
    order.length = 0;
    await session.flushOutput();
    expect(notes()).toEqual([['[Mod hello-mod] TL;DR\n']]);
    // stdout, which holds the answer, drains before the note is written.
    // 回答を持つ stdout は、注記が書かれる前に書き出し（drain）を終える。
    expect(order.slice(0, 2)).toEqual(['stdout', 'note']);
  });

  // 【補足】プロセス終了（runExitCleanup()、Ctrl+C などで登録済みの後始末を実行）でターンが終わった場合も、
  // その turn.complete の注記を stderr に書き出す（終了後には結果が出ないため、ここで出す必要がある）。
  it('writes the note of a turn an exit ended', async () => {
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(((
      _chunk: unknown,
      encoding?: unknown,
      callback?: unknown,
    ) => {
      const done = typeof encoding === 'function' ? encoding : callback;
      if (typeof done === 'function') done();
      return true;
    }) as typeof process.stderr.write);
    onTestFinished(() => stderr.mockRestore());
    const { session, runtime } = await loadTurns(['hello-mod'], {
      getOutputFormat: () => OutputFormat.TEXT,
    });
    runtime.completeTurn.mockResolvedValueOnce('TL;DR');
    session.startTurn('', turnSignal, abortHost)!.saw(content('Halfway'));
    await runExitCleanup();
    expect(
      stderr.mock.calls.filter(([text]) => String(text).includes('TL;DR')),
    ).toEqual([['[Mod hello-mod] TL;DR\n']]);
  });

  // 【補足】close() が実行中のターンを打ち切る場合、session.end より先にそのターンの turn.complete を
  // reason 'aborted'（それまでの回答 'Halfway' 付き）で送る。turn.complete に渡すシグナルは中断されていない。
  // close 中・close 後にホストが complete() を呼んでも 2 回目の終了通知は出ない。
  it('ends the turn a close cuts short before session.end', async () => {
    const { session, runtime, ended } = await loadTurns();
    const order: string[] = [];
    runtime.completeTurn.mockImplementation(async (input, signal) => {
      order.push(`complete ${input.reason} ${signal.aborted}`);
      return input.answer;
    });
    runtime.end.mockImplementation(async () => {
      order.push('end');
    });
    const turn = session.startTurn('Fix it', turnSignal, abortHost)!;
    turn.saw(content('Halfway'));
    const closed = session.close();
    // The host's own end arrives while the close runs.
    // close の実行中に、ホスト自身からの終了通知が届く。
    void turn.complete();
    await closed;
    expect(order).toEqual(['complete aborted false', 'end']);
    expect(ended()).toMatchObject({
      answer: 'Halfway',
      isAborted: true,
      turnId: turn.id,
    });
    // A host that ends it afterwards adds no second end.
    // 後からホストが終了させても、2 回目の終了通知は追加されない。
    await turn.complete();
    expect(order).toEqual(['complete aborted false', 'end']);
  });

  // 【補足】close() の時点ですでに実行中の turn.complete は中断せず最後まで走らせ（signal.aborted は false）、
  // その結果（'Summary'）を表示してから session.end を送る。
  it('lets an end that is running finish when the session closes', async () => {
    const { session, runtime, adapter } = await loadTurns();
    const order: string[] = [];
    let release: () => void = () => {};
    runtime.completeTurn.mockImplementation(async (input, signal) => {
      order.push('complete');
      await new Promise<void>((resolve) => (release = resolve));
      order.push(`finished ${signal.aborted}`);
      return 'Summary';
    });
    runtime.end.mockImplementation(async () => {
      order.push('end');
    });
    const turn = session.startTurn('Fix it', turnSignal, abortHost)!;
    turn.saw(content('Done.'));
    turn.saw(finished());
    void turn.complete();
    await vi.waitFor(() => expect(order).toEqual(['complete']));
    const closed = session.close();
    await new Promise((resolve) => setTimeout(resolve, 20));
    release();
    await closed;
    expect(order).toEqual(['complete', 'finished false', 'end']);
    expect(adapter.emitSystemMessage).toHaveBeenCalledWith('ui_log', {
      plugin: 'hello-mod',
      text: 'Summary',
    });
  });

  // 【補足】close() の時点でキューに溜まっている終了処理は、順番どおりにすべて実行してから session.end を送る。
  // 1 つ目のターンは完了済み（answer）、2 つ目は途中で打ち切られた（aborted）として通知される。
  it('runs every end the close finds queued, in order', async () => {
    const { session, runtime } = await loadTurns();
    const order: string[] = [];
    // A turn.start that holds the queue until the close cancels it.
    // close がキャンセルするまでキューを塞ぎ続ける turn.start。
    runtime.startTurn.mockImplementation(
      (_input, signal) =>
        new Promise<void>((_, reject) =>
          signal.addEventListener('abort', () => reject(signal.reason)),
        ),
    );
    runtime.completeTurn.mockImplementation(async (input) => {
      order.push(`complete ${input.answer} ${input.reason}`);
      return input.answer;
    });
    runtime.end.mockImplementation(async () => {
      order.push('end');
    });
    const first = session.startTurn('First', turnSignal, abortHost)!;
    first.saw(content('One'));
    first.saw(finished());
    void first.complete();
    // In a terminal the next prompt starts before the last turn's end runs.
    // ターミナルでは、前のターンの終了処理が走る前に次のプロンプトが始まる。
    const second = session.startTurn('Second', turnSignal, abortHost)!;
    second.saw(content('Two'));
    await session.close();
    expect(order).toEqual([
      'complete One answer',
      'complete Two aborted',
      'end',
    ]);
  });

  // 【補足】turn.complete が終わらない場合でも、終了用の時間枠（MOD_END_TIMEOUT_MS）が過ぎたら中断し、
  // その後で session.end を必ず送る（Mod が CLI の終了をいつまでも引き延ばせないように）。
  // このテストは実時間で MOD_END_TIMEOUT_MS 近く待つ。
  it('cuts the ends short at their budget, then runs session.end', async () => {
    const { session, runtime } = await loadTurns();
    let cancelled: boolean | undefined;
    runtime.completeTurn.mockImplementation(
      (_input, signal) =>
        new Promise<string>((_, reject) =>
          signal.addEventListener('abort', () => {
            cancelled = true;
            reject(signal.reason);
          }),
        ),
    );
    session.startTurn('Fix it', turnSignal, abortHost);
    const started = Date.now();
    await session.close();
    expect(cancelled).toBe(true);
    expect(Date.now() - started).toBeGreaterThanOrEqual(
      MOD_END_TIMEOUT_MS - 50,
    );
    expect(runtime.end).toHaveBeenCalledOnce();
  });

  // 【補足】すでに終了通知を送ったターンについて、close() が turn.complete を再度送ることはない。
  it('runs no end again at close once it ran', async () => {
    const { session, runtime } = await loadTurns();
    await session.startTurn('Fix it', turnSignal, abortHost)!.complete();
    await session.close();
    expect(runtime.completeTurn).toHaveBeenCalledOnce();
  });

  // 【補足】complete() 済みだが turn.complete がまだ実行されていないターンを close() が追い越した場合も、
  // aborted に変えずターン自身の理由（answer）で 1 回だけ通知する。
  it('runs an end the close overtook, with its own reason', async () => {
    const { session, runtime, ended } = await loadTurns();
    const turn = session.startTurn('Fix it', turnSignal, abortHost)!;
    turn.saw(content('Done.'));
    turn.saw(finished());
    void turn.complete();
    await session.close();
    expect(runtime.completeTurn).toHaveBeenCalledOnce();
    expect(ended()).toMatchObject({ answer: 'Done.', reason: 'answer' });
  });

  // 【補足】Mod から $.turn.abort(turnId) でターンを中断する機能の検証:
  // - 実行中のターンが無い / ID が違う / すでに終了中 の場合は理由付きのエラー。
  // - 正しい ID ならホストの中断関数（abort）を 1 回だけ呼ぶ。終了理由は 'aborted' になる。
  it('ends only the running turn from $.turn.abort', async () => {
    const { session, abortTurn, ended } = await loadTurns();
    expect(() => abortTurn('turn-0')).toThrow(
      '$.turn.abort: no turn is running (asked for turn-0)',
    );
    const abort = vi.fn(() => true);
    const turn = session.startTurn('', turnSignal, abort)!;
    expect(() => abortTurn('turn-0')).toThrow(
      `$.turn.abort: turn-0 is not the running turn (${turn.id})`,
    );
    abortTurn(turn.id);
    expect(abort).toHaveBeenCalledOnce();
    expect(() => abortTurn(turn.id)).toThrow(
      `$.turn.abort: ${turn.id} is already ending`,
    );
    // The host ends the turn without knowing who asked: still an abort.
    // ホストは誰が頼んだか知らずにターンを終わらせるが、それでも中断（abort）として扱う。
    await turn.complete();
    expect(ended()).toMatchObject({ reason: 'aborted', isAborted: true });
    expect(() => abortTurn(turn.id)).toThrow('no turn is running');
    expect(abort).toHaveBeenCalledOnce();
  });

  // 【補足】ホストの中断関数が false（取り消すものが無かった）を返した場合は「すでに終了中」としてエラーにし、
  // ターンは通常の回答（answer）として終わる。
  it('rejects $.turn.abort when the host finds nothing to cancel', async () => {
    const { session, abortTurn, ended } = await loadTurns();
    // The stream already went idle, but the turn has not completed yet.
    // ストリームはすでにアイドルになったが、ターンはまだ完了していない。
    const turn = session.startTurn('', turnSignal, () => false)!;
    turn.saw({ type: LlmEventType.Content, value: 'Done.' });
    expect(() => abortTurn(turn.id)).toThrow(
      `$.turn.abort: ${turn.id} is already ending`,
    );
    await turn.complete();
    expect(ended()).toMatchObject({ reason: 'answer', isAborted: false });
  });

  // 【補足】ホストの中断関数が例外を投げた場合、その例外を Mod に返し、再試行を許す（「終了中」扱いにしない）。
  // 一度も中断に成功しなかったターンは、ストリームされた内容どおり 'answer' で終わる。
  it('lets $.turn.abort try again after the host failed to cancel', async () => {
    const { session, abortTurn, ended } = await loadTurns();
    const abort = vi
      .fn<() => boolean>()
      .mockImplementationOnce(() => {
        throw new Error('cancel failed');
      })
      .mockReturnValue(true);
    const turn = session.startTurn('', turnSignal, abort)!;
    expect(() => abortTurn(turn.id)).toThrow('cancel failed');
    abortTurn(turn.id);
    expect(abort).toHaveBeenCalledTimes(2);
    await turn.complete();
    expect(ended()).toMatchObject({ reason: 'aborted' });

    // One the host never cancelled ends as what it streamed.
    // ホストが一度も取り消さなかったターンは、ストリームした内容のとおりに終わる。
    const failing = session.startTurn('', turnSignal, () => {
      throw new Error('cancel failed');
    })!;
    expect(() => abortTurn(failing.id)).toThrow('cancel failed');
    await failing.complete();
    expect(ended()).toMatchObject({ reason: 'answer', isAborted: false });
  });

  // 【補足】turn.start フックが失敗してもキューは止まらず turn.complete は実行される。
  // 一方、/clear で終わったセッションのターンについては turn.complete を送らない（新しいセッションの Mod に混ざらないように）。
  it('keeps the queue running after a failed turn hook and drops a turn of an ended session', async () => {
    const { session, runtime, config } = await loadTurns();
    runtime.startTurn.mockRejectedValueOnce(new Error('hook failed'));
    const failed = session.startTurn('', turnSignal, abortHost)!;
    await failed.complete('error');
    expect(runtime.completeTurn).toHaveBeenCalledOnce();

    const old = session.startTurn('', turnSignal, abortHost)!;
    config.getSessionId.mockReturnValue('session-2');
    await session.syncSession('clear');
    await old.complete();
    expect(runtime.startTurn).toHaveBeenCalledTimes(2);
    expect(runtime.completeTurn).toHaveBeenCalledOnce();
  });

  // 【補足】close() でテレメトリの 'update' リスナーを外す（外さないとメモリリークになる）。
  it('stops listening to telemetry once closed', async () => {
    const before = uiTelemetryService.listenerCount('update');
    const { session } = setup();
    expect(uiTelemetryService.listenerCount('update')).toBe(before + 1);
    await session.close();
    expect(uiTelemetryService.listenerCount('update')).toBe(before);
  });

  // 【補足】会話記録（ChatRecordingService）が無ければターン数は 0、コンテキストウィンドウの大きさが不明なら
  // 使用率（percent）は付けない（0 で割らない）。
  it('answers no turns without chat recording and no percent without a window', async () => {
    const { session } = setup({
      getProjectRoot: () => '/workspace',
      getModel: () => 'qwen-max',
      getChatRecordingService: () => undefined,
      getContentGeneratorConfig: () => ({}),
      getResumedSessionData: () => undefined,
    });
    await session.loadCommands(new AbortController().signal);
    const facts = mocks.create.mock.calls[0][7] as () => ModSessionFacts;
    uiTelemetryService.setLastPromptTokenCount(12);
    expect(facts()).toMatchObject({
      turns: 0,
      usage: { context: { tokens: 12, window: 0 } },
    });
    expect(facts().usage.context).not.toHaveProperty('percent');
  });

  // 【補足】ターミナルでの Mod ログ・コマンド出力の扱い:
  // - to: 'debug' のログはデバッグログ専用で、画面（log）には出さない。
  // - to: 'transcript' のログは制御文字を除去し 2,000 文字で切る（絵文字のサロゲートペアは割らない）。改行とタブは残す。
  // - コマンドの結果も同様に無害化する。
  // - 中断されたコマンドが中断後に出したログは捨てる。
  it('sanitizes terminal output, keeps debug logs private and discards cancelled output', async () => {
    const log = vi.fn();
    const { session, runtime } = setup(
      { isInteractive: () => true },
      {
        surface: 'terminal',
        log,
        presentation: () => ({ isFullscreen: false, columns: 80 }),
      },
    );
    const [command] = await session.loadCommands(new AbortController().signal);
    session.flushLogs();
    log.mockClear();
    const emit = mocks.create.mock.calls[0][2] as (
      entry: ModLog,
      plugin: string,
    ) => void;
    emit({ to: 'debug', text: 'private' }, 'hello-mod');
    emit(
      { to: 'transcript', text: '\u001b[31m' + 'x'.repeat(2500) },
      'hello-mod',
    );
    expect(log).toHaveBeenCalledExactlyOnceWith(
      {
        to: 'transcript',
        text: 'x'.repeat(2000),
        plugin: 'hello-mod',
        sessionId: 'session-1',
      },
      'hello-mod',
      'session-1',
    );
    log.mockClear();
    emit(
      { to: 'transcript', text: `${'x'.repeat(1999)}\u{1F600}tail` },
      'hello-mod',
    );
    expect(log.mock.calls[0][0].text).toBe(`${'x'.repeat(1999)}\u{1F600}`);
    log.mockClear();
    emit(
      {
        to: 'transcript',
        text: '\u001b[31mline one\u001b[0m\nline two\tvalue\u0007\u202e\u2066',
      },
      'hello-mod',
    );
    expect(log).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ text: 'line one\nline two\tvalue' }),
      'hello-mod',
      'session-1',
    );
    runtime.runCommand.mockResolvedValueOnce(
      '\u001b[31msafe\u001b[0m\nline two\tvalue\u0007\u007f\u202e',
    );
    await expect(
      command.action!({} as CommandContext, ''),
    ).resolves.toMatchObject({ content: 'safe\nline two\tvalue' });
    log.mockClear();
    const invocation = new AbortController();
    runtime.runCommand.mockImplementationOnce(async () => {
      invocation.abort();
      emit({ to: 'transcript', text: 'late' }, 'hello-mod');
      return 'late result';
    });
    await expect(
      command.action!({ abortSignal: invocation.signal } as CommandContext, ''),
    ).rejects.toThrow();
    expect(log).not.toHaveBeenCalled();
  });

  // 【補足】Mod のオプション（pluginConfigs.<名前>.options）は「運用者（operator）」のスコープ＝システム既定・ユーザー・
  // システム設定からだけ読み、ワークスペース（リポジトリ内の設定。第三者が書き換えうる）の値は使わない。
  // ここではユーザー（'hello-mod@inline' のキー）よりシステムの値が優先され 'system' になる。
  // また Mod が読める環境変数（createGroup の index 15 = ModHostReads）がセッションの環境を反映することも確認する。
  it('uses operator scopes and validates options before starting any runtime', async () => {
    const { config, adapter } = setup();
    mocks.load.mockResolvedValue({
      root: '/mod',
      entry: '/mod/entry.ts',
      source: 'export function register() {}',
      dependencies: [],
      userConfig: {
        value: {
          type: 'string',
          title: 'Value',
          description: 'Value',
          required: true,
        },
      },
    });
    const settings = {
      merged: {
        experimental: { mods: true },
        pluginConfigs: { 'hello-mod': { options: { value: 'workspace' } } },
      },
      systemDefaults: { settings: {}, originalSettings: {} },
      user: {
        settings: {
          pluginConfigs: { 'hello-mod@inline': { options: { value: 'user' } } },
        },
        originalSettings: {},
      },
      workspace: { settings: {}, originalSettings: {} },
      system: {
        settings: {
          pluginConfigs: { 'hello-mod': { options: { value: 'system' } } },
        },
        originalSettings: {},
      },
    } as unknown as LoadedSettings;
    const session = ModSession.create(
      config as unknown as Config,
      settings,
      adapter as unknown as JsonOutputAdapterInterface,
    )!;
    sessions.push(session);
    await session.initialize(new AbortController().signal);
    expect(mocks.create.mock.calls[0][0][0].options).toEqual({
      value: 'system',
    });
    // Mods read the session's environment and settings.
    // Mods はセッションの環境変数と設定を読む。
    const reads = mocks.create.mock.calls[0][15] as ModHostReads;
    expect(reads.env('PATH')).toBe(process.env['PATH']);
  });

  // 【補足】ツール呼び出しの方言（toolDialect: 'native' = Qwen Code 形式 / 'claude' = Claude Code 互換形式）は
  // 運用者の設定（ユーザー → システムの順で上書き）だけで決め、ワークスペース設定や拡張機能の出自（originSource: 'claude'）
  // からは決めない。表の各行は [ユーザー設定, システム設定, 期待値]。
  it.each([
    [undefined, undefined, 'native'],
    ['claude', undefined, 'claude'],
    ['claude', 'native', 'native'],
  ] as const)(
    'selects dialect from operator settings, not workspace or plugin origin (%s, %s)',
    async (user, system, expected) => {
      const { config, adapter, extension } = setup();
      Object.assign(extension, { originSource: 'claude' });
      const settings = {
        merged: {
          experimental: { mods: true },
          pluginConfigs: { 'hello-mod': { toolDialect: 'claude' } },
        },
        systemDefaults: { settings: {} },
        user: {
          settings: {
            pluginConfigs: { 'hello-mod@inline': { toolDialect: user } },
          },
        },
        system: {
          settings: { pluginConfigs: { 'hello-mod': { toolDialect: system } } },
        },
      } as unknown as LoadedSettings;
      const session = ModSession.create(
        config as unknown as Config,
        settings,
        adapter as unknown as JsonOutputAdapterInterface,
      )!;
      sessions.push(session);
      await session.initialize(new AbortController().signal);
      expect(mocks.create.mock.calls[0][0][0]).toMatchObject({
        toolDialect: expected,
        options: {},
      });
    },
  );

  // 【補足】Mod が未対応のイベントを購読しようとしたときの方針（unsupportedEvents: 'skip' = 無視 / 'reject' = 読み込み失敗）も
  // 同様に運用者の設定だけで決める（既定は 'skip'）。CLI のバージョン（index 6）が渡ることも確認している。
  it.each([
    [undefined, undefined, 'skip'],
    ['reject', undefined, 'reject'],
    ['reject', 'skip', 'skip'],
  ] as const)(
    'selects the unsupported-event policy from operator settings (%s, %s)',
    async (user, system, expected) => {
      const { config, adapter } = setup();
      const settings = {
        merged: {
          experimental: { mods: true },
          pluginConfigs: { 'hello-mod': { unsupportedEvents: 'reject' } },
        },
        systemDefaults: { settings: {} },
        user: {
          settings: {
            pluginConfigs: { 'hello-mod': { unsupportedEvents: user } },
          },
        },
        system: {
          settings: {
            pluginConfigs: { 'hello-mod': { unsupportedEvents: system } },
          },
        },
      } as unknown as LoadedSettings;
      const session = ModSession.create(
        config as unknown as Config,
        settings,
        adapter as unknown as JsonOutputAdapterInterface,
      )!;
      sessions.push(session);
      await session.initialize(new AbortController().signal);
      expect(mocks.create.mock.calls[0][0][0]).toMatchObject({
        unsupportedEvents: expected,
      });
      expect(mocks.create.mock.calls[0][6]).toBe('1.2.3');
    },
  );

  // 【補足】不正な値（'warn'）の方針はワーカーを 1 つも起動する前にエラーにする（中途半端に一部の Mod だけ起動しない）。
  it('rejects an invalid unsupported-event policy before any worker starts', async () => {
    const { config, adapter } = setup();
    const session = new ModSession(
      config as unknown as Config,
      adapter as unknown as JsonOutputAdapterInterface,
      [{ 'hello-mod': { unsupportedEvents: 'warn' } }],
    );
    sessions.push(session);
    await expect(
      session.initialize(new AbortController().signal),
    ).rejects.toThrow('Mod hello-mod: Invalid Mod unsupportedEvents');
    expect(mocks.create).not.toHaveBeenCalled();
  });

  // 【補足】2 番目の Mod（b）の方言が不正でも、1 番目の Mod（a）を含めワーカーを 1 つも起動しない。
  // b が userConfig（オプション定義）を持たなくても方言の検証は行われる。
  it('rejects an invalid dialect on a later plugin before any worker starts without userConfig', async () => {
    const extensions = [
      { id: 'a', name: 'a', path: '/a', version: '1.0.0', isActive: true },
      { id: 'b', name: 'b', path: '/b', version: '1.0.0', isActive: true },
    ];
    const { config, adapter } = setup({ getExtensions: () => extensions });
    const session = new ModSession(
      config as unknown as Config,
      adapter as unknown as JsonOutputAdapterInterface,
      [{ b: { toolDialect: 'unsupported' } }],
    );
    sessions.push(session);
    await expect(
      session.initialize(new AbortController().signal),
    ).rejects.toThrow('Mod b: Invalid Mod toolDialect');
    expect(mocks.create).not.toHaveBeenCalled();
  });

  // 【補足】後ろの Mod に問題（依存先が無い / 依存が循環している / 必須オプションが未設定）があれば、
  // 全体の起動前にエラーにし、ワーカーを 1 つも起動しない。
  it.each(['missing', 'cycle', 'options'])(
    'starts no workers when a later plugin has invalid %s',
    async (kind) => {
      const extensions = [
        { id: 'a', name: 'a', path: '/a', version: '1.0.0', isActive: true },
        { id: 'b', name: 'b', path: '/b', version: '1.0.0', isActive: true },
      ];
      const { session } = setup({ getExtensions: () => extensions });
      mocks.load.mockImplementation(async (path: string) => ({
        root: path,
        entry: path + '/entry.js',
        source: '',
        dependencies:
          kind === 'cycle'
            ? [{ name: path === '/a' ? 'b' : 'a' }]
            : kind === 'missing' && path === '/b'
              ? [{ name: 'absent' }]
              : [],
        userConfig:
          kind === 'options' && path === '/b'
            ? {
                needed: {
                  type: 'string',
                  title: '',
                  description: '',
                  required: true,
                },
              }
            : undefined,
      }));
      await expect(
        session.initialize(new AbortController().signal),
      ).rejects.toThrow(
        kind === 'cycle'
          ? /cycle/
          : kind === 'missing'
            ? /installed, enabled/
            : /required/,
      );
      expect(mocks.create).not.toHaveBeenCalled();
    },
  );

  // 【補足】Mod 間の依存関係: 依存する側（consumer）を依存される側（base）より前に並べて createGroup に渡す。
  // 依存先が Mod を持たない普通の拡張機能（ordinary: loadModSource が undefined）でも、インストール済みなら依存として受け入れる。
  // ordinary 自体は Mod ではないので createGroup には渡さない。
  it('orders Mod consumers before providers and accepts an ordinary extension dependency', async () => {
    const extensions = ['base', 'ordinary', 'consumer'].map((name) => ({
      id: name + '-id',
      name,
      path: '/' + name,
      version: '1.0.0',
      isActive: true,
    }));
    const { session } = setup({ getExtensions: () => extensions });
    mocks.load.mockImplementation(async (path: string) =>
      path === '/ordinary'
        ? undefined
        : {
            root: path,
            entry: path + '/entry.js',
            source: '',
            dependencies:
              path === '/consumer'
                ? [{ name: 'base' }, { name: 'ordinary' }]
                : [],
          },
    );
    await session.initialize(new AbortController().signal);
    expect(
      mocks.create.mock.calls[0][0].map(
        (plugin: { source: { root: string } }) => plugin.source.root,
      ),
    ).toEqual(['/consumer', '/base']);
  });

  // 【補足】Mod が依存する普通の拡張機能（ordinary）の、さらにその依存（推移的依存）も確認する。ordinary が存在しない
  // 'missing' に依存していればエラー。一方、どの Mod からも依存されていない拡張機能（unrelated）の依存宣言は調べない。
  it('checks transitive ordinary dependencies but ignores unrelated declarations', async () => {
    const extensions = ['consumer', 'ordinary', 'unrelated'].map((name) => ({
      id: name,
      name,
      path: '/' + name,
      version: '1.0.0',
      isActive: true,
    }));
    const { session } = setup({ getExtensions: () => extensions });
    mocks.load.mockImplementation(async (path: string) =>
      path !== '/consumer'
        ? undefined
        : {
            root: path,
            entry: path + '/entry.js',
            source: '',
            dependencies: [{ name: 'ordinary' }],
          },
    );
    mocks.dependencies.mockResolvedValue([{ name: 'missing' }]);
    await expect(
      session.initialize(new AbortController().signal),
    ).rejects.toThrow(/ordinary.*missing.*installed/);
    expect(mocks.dependencies).toHaveBeenCalledExactlyOnceWith('/ordinary');
    expect(mocks.create).not.toHaveBeenCalled();
  });

  // 【補足】consumer → ordinary → base という依存があっても、普通の拡張機能（ordinary）を経由した順序付けはしない。
  // Mod の並び順は直接の Mod 間依存だけで決まり、ここでは元の順（base, consumer）のまま。
  it('does not turn an ordinary provider into a Mod ordering node', async () => {
    const extensions = ['base', 'ordinary', 'consumer'].map((name) => ({
      id: name,
      name,
      path: '/' + name,
      version: '1.0.0',
      isActive: true,
    }));
    const { session } = setup({ getExtensions: () => extensions });
    mocks.load.mockImplementation(async (path: string) =>
      path === '/ordinary'
        ? undefined
        : {
            root: path,
            entry: path + '/entry.js',
            source: '',
            dependencies: path === '/consumer' ? [{ name: 'ordinary' }] : [],
          },
    );
    mocks.dependencies.mockResolvedValue([{ name: 'base' }]);
    await session.initialize(new AbortController().signal);
    expect(
      mocks.create.mock.calls[0][0].map(
        (plugin: { source: { root: string } }) => plugin.source.root,
      ),
    ).toEqual(['/base', '/consumer']);
  });

  // 【補足】Claude Code のマーケットプレイス形式のプラグインを実際に一時ディレクトリへ作り、Qwen Code の拡張機能形式に
  // 変換（convertClaudePluginPackage）してから、本物の discovery（loadModSource / loadModDependencies）で読み込む結合テスト。
  //   via: 'direct' = consumer が base に直接依存 / 'ordinary' = consumer → ordinary（普通の拡張機能）→ base と間接依存。
  //   state: 'missing' = base が無い / 'incompatible' = base のバージョンが ^2.0.0 を満たさない /
  //          'satisfied' = 正常 / 'invalid' = 依存宣言の形式が不正（false）。
  // 期待: satisfied だけ起動してコマンドが読める。それ以外はワーカー起動前に理由付きのエラー。
  describe.each(['direct', 'ordinary'] as const)(
    'converted marketplace %s dependencies',
    (via) => {
      it.each(['missing', 'incompatible', 'satisfied', 'invalid'])(
        'validates %s dependencies before starting a worker',
        async (state) => {
          const root = await fs.mkdtemp(
            path.join(os.tmpdir(), 'mod-marketplace-'),
          );
          tempDirs.push(root);
          const names = [
            'consumer',
            ...(via === 'ordinary' ? ['ordinary'] : []),
          ];
          if (state !== 'missing') names.push('base');
          const entries = [];
          for (const name of names) {
            const version =
              name === 'base' && state === 'incompatible' ? '1.0.0' : '2.0.0';
            const declaresDependency =
              name === (via === 'direct' ? 'consumer' : 'ordinary');
            entries.push({
              name,
              version,
              source: `./${name}`,
              ...(declaresDependency
                ? {
                    dependencies:
                      state === 'invalid'
                        ? false
                        : [{ name: 'base', version: '^2.0.0' }],
                  }
                : {}),
            });
            await fs.mkdir(path.join(root, name, '.claude-plugin'), {
              recursive: true,
            });
            await fs.writeFile(
              path.join(root, name, '.claude-plugin/plugin.json'),
              JSON.stringify({
                name,
                version,
                ...(name === 'consumer' && via === 'ordinary'
                  ? { dependencies: ['ordinary'] }
                  : {}),
              }),
            );
          }
          await fs.mkdir(path.join(root, '.claude-plugin'));
          await fs.writeFile(
            path.join(root, '.claude-plugin/marketplace.json'),
            JSON.stringify({
              name: 'fixture',
              owner: { name: 'Fixture' },
              plugins: entries,
            }),
          );
          await fs.mkdir(path.join(root, 'consumer/hooks'));
          await fs.writeFile(
            path.join(root, 'consumer/hooks/hooks.json'),
            JSON.stringify({ modules: ['./entry.js'] }),
          );
          await fs.writeFile(
            path.join(root, 'consumer/hooks/entry.js'),
            'export function register() {}',
          );
          const extensions = await Promise.all(
            names.map(async (name) => {
              const { convertedDir, config } = await convertClaudePluginPackage(
                root,
                name,
              );
              tempDirs.push(convertedDir);
              return {
                ...config,
                id: name,
                path: convertedDir,
                isActive: true,
                installMetadata: { marketplaceConfig: { name: 'fixture' } },
              };
            }),
          );
          const { session } = setup({ getExtensions: () => extensions });
          const discovery = await vi.importActual<
            typeof import('@qwen-code/qwen-code-core/mods/discovery.js')
          >('@qwen-code/qwen-code-core/mods/discovery.js');
          mocks.load.mockImplementation(discovery.loadModSource);
          mocks.dependencies.mockImplementation(discovery.loadModDependencies);

          const initialization = session.initialize(
            new AbortController().signal,
          );
          if (state === 'satisfied') {
            await initialization;
            expect(mocks.create).toHaveBeenCalledTimes(1);
            expect(
              (await session.loadCommands(new AbortController().signal)).map(
                ({ name }) => name,
              ),
            ).toEqual(['hello']);
          } else {
            await expect(initialization).rejects.toThrow(
              state === 'missing'
                ? /dependency base.*installed, enabled/
                : state === 'incompatible'
                  ? /dependency base.*incompatible installed version/
                  : /Invalid Mod dependencies declaration/,
            );
            expect(mocks.create).not.toHaveBeenCalled();
          }
        },
      );
    },
  );

  // 【補足】Agent Plugins v1 形式の拡張機能のフックは Mod として扱わない（読み込みもしない）。
  it('keeps Agent Plugins v1 hooks ignored', async () => {
    const { session } = setup({
      getExtensions: () => [{ isActive: true, format: 'agent-plugins-v1' }],
    });
    await session.initialize(new AbortController().signal);
    expect(mocks.load).not.toHaveBeenCalled();
    expect(mocks.create).not.toHaveBeenCalled();
  });

  // 【補足】ModSession が登録したプロセス終了時の後始末（registerCleanup）が、後から登録された他の後始末の実行を
  // 妨げない（飛ばさない）ことを確認する。runtime の dispose も 1 回呼ばれる。
  it('does not skip the next registered exit cleanup', async () => {
    const { session, runtime } = setup();
    await session.initialize(new AbortController().signal);
    const following = vi.fn();
    const last = vi.fn();
    registerCleanup(following);
    registerCleanup(last);
    await runExitCleanup();
    expect(runtime.dispose).toHaveBeenCalledOnce();
    expect(following).toHaveBeenCalledOnce();
    expect(last).toHaveBeenCalledOnce();
  });

  // 【補足】セッション切替をまたいでランタイム（ワーカー）は 1 つのまま再利用する。切替時は古いセッションに
  // session.end（理由 'clear'）、close 時は現在のセッションに session.end（理由 'other'）を送る。
  // close() を同時に 2 回呼んでも dispose は 1 回だけ。
  it('retains the same runtime across session changes and closes once', async () => {
    const { session, runtime, config } = setup();
    await session.initialize(new AbortController().signal);
    config.getSessionId.mockReturnValue('session-2');
    await session.syncSession('clear');
    await session.initialize(new AbortController().signal);
    expect(mocks.create).toHaveBeenCalledTimes(1);
    expect(runtime.end).toHaveBeenNthCalledWith(
      1,
      'session-1',
      'clear',
      expect.any(AbortSignal),
    );
    await Promise.all([session.close(), session.close()]);
    expect(runtime.end).toHaveBeenNthCalledWith(
      2,
      'session-2',
      'other',
      expect.any(AbortSignal),
    );
    expect(runtime.dispose).toHaveBeenCalledTimes(1);
  });

  // 【補足】コマンド一覧を読み込んだ後に拡張機能が無効化された場合、実際にコマンドを実行する時点で再確認して拒否し、
  // ランタイムを破棄（dispose）する（読み込み時点の判定だけを信用しない）。
  it('checks activation again at the actual command invocation', async () => {
    const { session, runtime, extension } = setup();
    const [command] = await session.loadCommands(new AbortController().signal);
    extension.isActive = false;
    await expect(command.action!({} as CommandContext, '')).rejects.toThrow(
      /disabled/,
    );
    expect(runtime.runCommand).not.toHaveBeenCalled();
    expect(runtime.dispose).toHaveBeenCalled();
  });

  // 【補足】一緒に読み込まれた別の Mod（wrapper）が無効化されると、Mod のチェーン全体が変わったとみなし、
  // 残った Mod（provider）のコマンドも 'chain changed' で拒否する。この状態で close しても session.end は送らない。
  it('invalidates the whole chain when another participating plugin is disabled', async () => {
    const extensions = ['wrapper', 'provider'].map((name) => ({
      id: name,
      name,
      path: '/' + name,
      version: '1.0.0',
      isActive: true,
    }));
    const { session, runtime } = setup({ getExtensions: () => extensions });
    const commands = await session.loadCommands(new AbortController().signal);
    extensions[0].isActive = false;
    await expect(commands[1].action!({} as CommandContext, '')).rejects.toThrow(
      /chain changed/,
    );
    expect(runtime.runCommand).not.toHaveBeenCalled();
    await session.close();
    expect(runtime.end).not.toHaveBeenCalled();
  });

  // 【補足】本物の CommandService（スラッシュコマンドの集約）と組み合わせた確認。組み込みコマンドと同名の Mod コマンドは
  // '<拡張機能名>.<コマンド名>'（hello-mod.hello）に名前空間化され、拒否リスト（第 3 引数）に入れたコマンドは除外される。
  it('keeps real CommandService namespacing and denylist behavior', async () => {
    const { session } = setup();
    const builtin = {
      loadCommands: async () => [
        { name: 'hello', description: 'builtin', kind: CommandKind.BUILT_IN },
      ],
    };
    const service = await CommandService.create(
      [builtin, session],
      new AbortController().signal,
    );
    expect(service.getCommands().map((command) => command.name)).toEqual([
      'hello',
      'hello-mod.hello',
    ]);
    const filtered = await CommandService.create(
      [builtin, session],
      new AbortController().signal,
      new Set(['hello-mod.hello']),
    );
    expect(filtered.getCommands().map((command) => command.name)).toEqual([
      'hello',
    ]);
  });
});
