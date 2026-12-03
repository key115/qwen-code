/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: managed-tool-runtime.ts の ManagedToolRuntime（マネージドランタイム側で
// ツール呼び出しを段階的に処理する状態機械）のテスト。親プロセス（Harness）から
//   beginTurn → prepare → confirmation/confirm → preflight → execute → status/cancel
// の順に呼ばれる各 API について、次の性質を検証する:
//  - 準備（prepare）は冪等（idempotent）で、同じ identity の再送で二重にインボケーションを作らない
//  - 実行（execute）は最大 1 回。再送・並行配送・応答喪失後のリトライでも副作用は 1 回だけ
//  - 引数・ポリシー改訂・セッション・能力（capability）が準備時から変わったら実行しない
//  - PreToolUse/PostToolUse フックの実行順序と所有者（hook execution owner）の引き継ぎ
//  - キャンセル・解放（releasePrepared）・破棄（dispose）時に実行中の処理を取りこぼさない
// 実ツールの代わりに下の FixtureTool（書き込み系の偽ツール）を使い、必要なテストだけ実際の
// ReadFileTool 等を import して組み込みツール用ファクトリ createBuiltinManagedToolRuntime() も確認する。
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import sharp from 'sharp';
import type { Config } from '../config/config.js';
import { ApprovalMode } from '../config/config.js';
import { StandardFileSystemService } from '../services/fileSystemService.js';
import {
  getHookExecutionOwner,
  runWithHookExecutionOwner,
} from '../hooks/hook-execution-context.js';
import { getInvocationContext } from '../utils/invocation-context.js';
import { promptIdContext } from '../utils/promptIdContext.js';
import {
  BaseDeclarativeTool,
  BaseToolInvocation,
  Kind,
  ToolConfirmationOutcome,
  type ToolCallConfirmationDetails,
  type ToolResult,
  type ToolResultDisplay,
} from './tools.js';
import { ToolErrorType } from './tool-error.js';
import {
  ManagedToolRuntime,
  ManagedToolPreparationError,
  createBuiltinManagedToolRuntime,
  type ManagedToolExecutionResult,
  type ManagedToolRuntimeFileHistory,
} from './managed-tool-runtime.js';
import { managedToolDigest } from './managed-tool-protocol.js';
import type {
  ManagedToolCallIdentity,
  ManagedToolInvocationReference,
  ManagedToolPrepareResponse,
} from './managed-tool-protocol.js';

// 【補足】フック発火関数のモック。vi.mock() のファクトリはファイル先頭へ巻き上げ（hoisting）られて
// import より先に実行されるため、そこから参照する変数は vi.hoisted() で作っておく必要がある。
// これにより実際のフックシステムを動かさずに、preflight/post/failure フックの呼び出し有無と順序を観測できる。
const hooks = vi.hoisted(() => ({
  pre: vi.fn(),
  post: vi.fn(),
  failure: vi.fn(),
}));
vi.mock('../core/toolHookTriggers.js', () => ({
  generateToolUseId: () => 'test-tool-use-id',
  firePreToolUseHook: hooks.pre,
  firePostToolUseHook: hooks.post,
  firePostToolUseFailureHook: hooks.failure,
}));

// 【補足】外から resolve/reject できる Promise を作るヘルパー（Java の CompletableFuture に近い）。
// 「処理を途中で止めておき、その間の状態を検査してから再開する」ために多用する。
// `let resolve!:` の `!` は「後で必ず代入される」とコンパイラに伝える確定代入アサーション。
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

// 【補足】テスト全体で共通に使うセッション ID・ツール結果・引数。
const sessionId = 'c911c54f-ad76-420f-8c76-fb124c0ce623';
const rawResult: ToolResult = { llmContent: 'done', returnDisplay: 'Done' };
const input = { value: 'original' };

// 【補足】テスト用の偽インボケーション。主要メソッドを vi.fn() にしてあり、
// 「execute が呼ばれたか（=副作用が起きたか）」「確認ダイアログ詳細が何回取られたか」などを検査できる。
// 既定権限は 'ask'（ユーザー確認が必要）、確認種別は 'info'。
class FixtureInvocation extends BaseToolInvocation<
  { value: string },
  ToolResult
> {
  getDescription() {
    return `write ${this.params.value}`;
  }
  override toolLocations() {
    return [{ path: '/scratch/output' }];
  }
  override getDefaultPermission = vi.fn(async () => 'ask' as const);
  onConfirm = vi.fn(async () => {});
  override getConfirmationDetails = vi.fn(
    async (_signal: AbortSignal): Promise<ToolCallConfirmationDetails> => ({
      type: 'info',
      title: 'Write',
      prompt: this.getDescription(),
      onConfirm: this.onConfirm,
    }),
  );
  execute = vi.fn(
    async (
      _signal: AbortSignal,
      _update?: (output: ToolResultDisplay) => void,
    ): Promise<ToolResult> => structuredClone(rawResult),
  );
}

// 【補足】テスト用の偽ツール（名前 fixture_write、Kind.Edit、引数 { value: string } が必須）。
// build() で作られたインボケーションを invocations 配列に記録するので、何回準備されたかを数えられる。
// setup はインボケーション生成直後に呼ばれるフックで、テストごとに振る舞いを差し替えるのに使う。
class FixtureTool extends BaseDeclarativeTool<{ value: string }, ToolResult> {
  invocations: FixtureInvocation[] = [];
  setup = (_invocation: FixtureInvocation) => {};
  constructor() {
    super('fixture_write', 'Write', 'Write fixture', Kind.Edit, {
      type: 'object',
      properties: { value: { type: 'string' } },
      required: ['value'],
    });
  }
  protected createInvocation(params: { value: string }) {
    const invocation = new FixtureInvocation(params);
    this.setup(invocation);
    this.invocations.push(invocation);
    return invocation;
  }
}

// 【補足】prepare() の応答から、以降の confirm/preflight/execute/status に渡す「参照（reference）」
// 部分だけを取り出す。ランタイムはこの 7 項目で準備済みインボケーションを特定・照合する。
function reference(
  value: ManagedToolPrepareResponse,
): ManagedToolInvocationReference {
  const {
    sessionId,
    promptId,
    callId,
    capabilityDigest,
    policyRevision,
    invocationId,
    argsDigest,
  } = value;
  return {
    sessionId,
    promptId,
    callId,
    capabilityDigest,
    policyRevision,
    invocationId,
    argsDigest,
  };
}

// 【補足】共通セットアップ: 各テストの前にモックを初期化し、フックは成功・継続を返すように、
// ファイル履歴の makeSnapshot は events に 'snapshot' を記録するようにする。events 配列は
// 「snapshot → preflight → post」のような処理順の検証に使う。revision はポリシー改訂番号で、
// テスト中に書き換えると「ポリシーが変わった」状況を再現できる。
describe('ManagedToolRuntime', () => {
  let tool: FixtureTool;
  let runtime: ManagedToolRuntime;
  let snapshot: ReturnType<typeof vi.fn>;
  let revision: string;
  let identity: ManagedToolCallIdentity;
  let events: string[];
  let config: Config;

  beforeEach(() => {
    vi.resetAllMocks();
    events = [];
    hooks.pre.mockImplementation(async () => {
      events.push('preflight');
      return { shouldProceed: true };
    });
    hooks.post.mockImplementation(async () => {
      events.push('post');
      return { shouldStop: false };
    });
    hooks.failure.mockResolvedValue({});
    snapshot = vi.fn(async () => {
      events.push('snapshot');
    });
    config = {
      getSessionId: () => sessionId,
      getDisableAllHooks: () => false,
      getMessageBus: () => undefined,
      getApprovalMode: () => ApprovalMode.DEFAULT,
      getFileHistoryService: () => ({ makeSnapshot: snapshot }),
      getShellExecutionConfig: () => ({
        terminalWidth: 80,
        terminalHeight: 24,
        showColor: false,
      }),
    } as unknown as Config;
    revision = 'workspace-generation-1';
    tool = new FixtureTool();
    runtime = new ManagedToolRuntime(
      config,
      () => [tool],
      () => revision,
    );
    identity = {
      sessionId,
      promptId: 'prompt-1',
      callId: 'call-1',
      capabilityDigest: runtime.manifest().capabilityDigest,
      policyRevision: revision,
    };
  });
  afterEach(async () => {
    await runtime.dispose();
  });

  // 【補足】ターンを開始してから prepare し、参照部分を返す共通ヘルパー。
  async function prepare(args = input, call = identity) {
    await runtime.beginTurn(call);
    return reference(await runtime.prepare(call, tool.name, args));
  }

  // 【補足】ファイル履歴を「親と共有するクライアント」（ManagedToolRuntimeFileHistory）に差し替えて
  // ランタイムを作り直す。共有履歴では、ターン準備（prepareTurn）と実行（execute）を親側の履歴サービスが
  // 仲介し、子ランタイム自身はスナップショットを作らない。
  function useSharedHistory(history: ManagedToolRuntimeFileHistory) {
    runtime = new ManagedToolRuntime(
      config,
      () => [tool],
      () => revision,
      history,
    );
  }

  // 【補足】存在しないツール名や不正な引数での prepare は ManagedToolPreparationError で拒否され、
  // その失敗が記録として残って（poisoning）同じ callId の正しい再準備を妨げないことを確認。
  it('classifies unknown tools and invalid input without poisoning a corrected prepare', async () => {
    await runtime.beginTurn(identity);
    await expect(
      runtime.prepare(identity, 'missing', input),
    ).rejects.toBeInstanceOf(ManagedToolPreparationError);
    await expect(
      runtime.prepare(identity, tool.name, {}),
    ).rejects.toBeInstanceOf(ManagedToolPreparationError);
    expect(tool.invocations).toHaveLength(0);
    await expect(
      runtime.prepare(identity, tool.name, input),
    ).resolves.toMatchObject({
      params: input,
    });
    expect(tool.invocations).toHaveLength(1);
  });

  // 【補足】共有履歴モードでは、親の prepareTurn が完了するまで prepare が待たされること、
  // および子ランタイム側で makeSnapshot（独自スナップショット）を作らないことを確認。
  // deferred で親の準備を止めておき、その間にインボケーションが作られていないことを見る。
  it('waits for the shared parent history without creating child snapshots', async () => {
    const ready = deferred<void>();
    const prepareTurn = vi.fn(() => ready.promise);
    useSharedHistory({ prepareTurn, execute: (operation) => operation() });
    const beginning = runtime.beginTurn(identity);
    const preparing = runtime.prepare(identity, tool.name, input);
    await Promise.resolve();
    expect(prepareTurn).toHaveBeenCalledExactlyOnceWith(identity);
    expect(tool.invocations).toHaveLength(0);
    expect(snapshot).not.toHaveBeenCalled();
    ready.resolve();
    await beginning;
    const ref = reference(await preparing);
    await runtime.preflight(ref);
    await runtime.execute(ref);
    await runtime.beginTurn({ ...identity, promptId: 'child-prompt-2' });
    expect(prepareTurn).toHaveBeenCalledTimes(2);
    expect(snapshot).not.toHaveBeenCalled();
  });

  // 【補足】共有履歴の実行キューで待っている間に、キャンセル / ポリシー改訂の変更 / セッション ID の変更
  // が起きたケース。キューから出た時点で無効化を検知し、ツール本体を実際には実行せず
  // executionStatus 'not_started' で決着（settled）すること、フックも呼ばれないことを確認する。
  it.each(['cancel', 'policy', 'session'] as const)(
    'settles queued %s invalidation without physically executing the tool',
    async (change) => {
      const gate = deferred<void>();
      const execute = vi.fn(
        async (operation: () => Promise<ManagedToolExecutionResult>) => {
          await gate.promise;
          return operation();
        },
      );
      useSharedHistory({ prepareTurn: async () => {}, execute });
      const ref = await prepare();
      await runtime.preflight(ref);
      const pending = runtime.execute(ref);
      expect(tool.invocations[0].execute).not.toHaveBeenCalled();
      if (change === 'cancel') runtime.cancel(ref);
      if (change === 'policy') revision = 'replaced-policy';
      if (change === 'session') {
        vi.spyOn(config, 'getSessionId').mockReturnValue(
          '4f17902c-bb4c-4ae8-bb5e-a3f25753a6ab',
        );
      }
      expect(runtime.status(ref).state).not.toBe('settled');
      gate.resolve();
      expect(await pending).toMatchObject({
        executionStatus: 'not_started',
        error: { message: expect.any(String) },
      });
      expect(runtime.status(ref)).toMatchObject({
        state: 'settled',
        result: { executionStatus: 'not_started' },
      });
      expect(tool.invocations[0].execute).not.toHaveBeenCalled();
      expect(hooks.post).not.toHaveBeenCalled();
      expect(hooks.failure).not.toHaveBeenCalled();
    },
  );

  // 【補足】共有履歴の execute がエラーを投げた場合。物理実行の前（before）なら 'not_started'、
  // 実行後（after）なら実際に成功した事実を 'success' として記録しつつ、呼び出し元には拒否理由を返す。
  // その後の cancel/execute 再送/releasePrepared/dispose も矛盾なく振る舞うことを確認する。
  it.each(['before', 'after'] as const)(
    'settles a shared history rejection %s physical execution',
    async (phase) => {
      const gate = deferred<void>();
      const refusal = new Error('Shared history refused execution.');
      useSharedHistory({
        prepareTurn: async () => {},
        execute: async (operation) => {
          await gate.promise;
          if (phase === 'after') await operation();
          throw refusal;
        },
      });
      const ref = await prepare();
      await runtime.preflight(ref);
      const pending = runtime.execute(ref);
      const outcome = pending.catch((error: unknown) => error);
      expect(runtime.status(ref).state).toBe('executing');
      expect(runtime.hasActiveWork()).toBe(true);
      gate.resolve();
      expect(await outcome).toBe(refusal);
      expect(runtime.status(ref)).toMatchObject({
        state: 'settled',
        result: {
          executionStatus: phase === 'before' ? 'not_started' : 'success',
        },
      });
      expect(tool.invocations[0].execute).toHaveBeenCalledTimes(
        phase === 'before' ? 0 : 1,
      );
      expect(runtime.hasActiveWork()).toBe(false);
      expect(runtime.cancel(ref).state).toBe('settled');
      await expect(runtime.execute(ref)).rejects.toBe(refusal);
      await expect(runtime.releasePrepared()).resolves.toBeUndefined();
      await expect(runtime.dispose()).resolves.toBeUndefined();
    },
  );

  // 【補足】実行キュー待ちのインボケーションがある状態で dispose() を呼ぶと、そのキャンセル処理が
  // 終わるまで dispose の Promise が解決しないことを確認（破棄後に処理が走り出すのを防ぐ）。
  it('waits for queued execution cancellation before Runtime disposal finishes', async () => {
    const gate = deferred<void>();
    useSharedHistory({
      prepareTurn: async () => {},
      execute: async (operation) => {
        await gate.promise;
        return operation();
      },
    });
    const ref = await prepare();
    await runtime.preflight(ref);
    const pending = runtime.execute(ref);
    let disposed = false;
    const disposal = runtime.dispose().then(() => {
      disposed = true;
    });
    await Promise.resolve();
    expect(disposed).toBe(false);
    gate.resolve();
    expect((await pending).executionStatus).toBe('not_started');
    await disposal;
    expect(disposed).toBe(true);
    expect(tool.invocations[0].execute).not.toHaveBeenCalled();
  });

  // 【補足】createBuiltinManagedToolRuntime() の検証。親の ToolRegistry にある組み込みツールのうち
  // 許可されたもの（ここでは ReadFile）だけを、子用の Config（childConfig）に結び付けた別インスタンスとして
  // 1 回だけ生成し、以後の prepare で使い回すこと。親インスタンスの build は呼ばれないこと。
  // また、親の登録ツールが変わると manifest が変わり、古い能力ダイジェストの preflight は
  // 'capability changed' で拒否されることも確認する。
  it('binds admitted builtins once to the child tool Config and forwards shared history', async () => {
    const { ReadFileTool } = await import('./read-file.js');
    const parentRead = new ReadFileTool(config);
    const parentBuild = vi.spyOn(parentRead, 'build');
    const getTool = vi.fn((name: string) =>
      name === ReadFileTool.Name ? parentRead : tool,
    );
    config.getToolRegistry = () =>
      ({
        getTool,
        ensureTool: vi.fn(async () => undefined),
      }) as unknown as ReturnType<Config['getToolRegistry']>;
    config.isLsToolEnabled = () => false;
    const childConfig = Object.assign(Object.create(config) as Config, {
      getTargetDir: () => '/managed-child',
      getFileSystemService: () => new StandardFileSystemService(),
      getFileService: () => ({ shouldQwenIgnoreFile: () => false }),
      getWorkspaceContext: () => ({ isPathWithinWorkspace: () => true }),
      getPlansDir: () => '/managed-child/plans',
      storage: {
        getProjectTempDir: () => '/managed-child/tmp',
        getProjectDir: () => '/managed-child',
        getUserSkillsDirs: () => [],
        getWorkflowRunsDir: () => '/managed-child/workflow-runs',
      },
    });
    const prepareTurn = vi.fn(async () => {});
    const build = vi.spyOn(ReadFileTool.prototype, 'build');
    try {
      runtime = await createBuiltinManagedToolRuntime(
        config,
        {
          prepareTurn,
          execute: (operation) => operation(),
        },
        childConfig,
      );
      const manifest = runtime.manifest();
      expect(manifest.tools.map(({ name }) => name)).toEqual([
        ReadFileTool.Name,
      ]);
      expect(runtime.manifest()).toEqual(manifest);
      const call = {
        ...identity,
        policyRevision: manifest.policyRevision,
        capabilityDigest: manifest.capabilityDigest,
      };
      await runtime.beginTurn(call);
      const first = await runtime.prepare(call, ReadFileTool.Name, {
        file_path: '/managed-child/a.txt',
      });
      await runtime.prepare({ ...call, callId: 'call-2' }, ReadFileTool.Name, {
        file_path: '/managed-child/b.txt',
      });
      expect(first.params).toEqual({ file_path: '/managed-child/a.txt' });
      expect(first.argsDigest).toBe(managedToolDigest(first.params));
      expect(first.description).toBe('a.txt');
      expect(first.defaultPermission).toBe('allow');
      expect(first.sessionId).toBe(sessionId);
      expect(prepareTurn).toHaveBeenCalledExactlyOnceWith(call);
      expect(snapshot).not.toHaveBeenCalled();
      expect(parentBuild).not.toHaveBeenCalled();
      expect(build).toHaveBeenCalledTimes(2);
      expect(build.mock.instances[0]).toBe(build.mock.instances[1]);
      expect(build.mock.instances[0]).not.toBe(parentRead);
      getTool.mockReturnValue(tool);
      expect(runtime.manifest().tools).toEqual([]);
      await expect(runtime.preflight(reference(first))).rejects.toThrow(
        'capability changed',
      );
    } finally {
      build.mockRestore();
      parentBuild.mockRestore();
    }
  });

  // 【補足】Shell と Grep（GrepTool / RipGrepTool の両実装）は、登録されていてもマネージドランタイムの
  // 提供ツール一覧（manifest）から除外されることを確認（ここでは ReadFile だけが残る）。
  it('excludes Shell and both Grep implementations even when registered', async () => {
    const { ReadFileTool } = await import('./read-file.js');
    const { ShellTool } = await import('./shell.js');
    const { GrepTool } = await import('./grep.js');
    const { RipGrepTool } = await import('./ripGrep.js');
    config.isLsToolEnabled = () => false;
    config.isTruncateToolOutputThresholdExplicit = () => false;
    for (const Grep of [GrepTool, RipGrepTool]) {
      const admitted = [
        new ReadFileTool(config),
        new ShellTool(config),
        new Grep(config),
      ];
      config.getToolRegistry = () =>
        ({
          getTool: (name: string) =>
            admitted.find((candidate) => candidate.name === name),
          ensureTool: vi.fn(async () => undefined),
        }) as unknown as ReturnType<Config['getToolRegistry']>;
      const builtin = await createBuiltinManagedToolRuntime(config);
      try {
        expect(builtin.manifest().tools.map(({ name }) => name)).toEqual([
          ReadFileTool.Name,
        ]);
      } finally {
        await builtin.dispose();
      }
    }
  });

  // 【補足】実ファイル（GIF 画像と PDF）を一時ディレクトリに作り、ReadFile を実際に動かすテスト。
  // prepare 時に渡す入力モダリティ（inputModalities。モデルが画像/PDF などを受け取れるか）が
  // インボケーションごとに固定されることを確認する:
  //  - image 有効 → 画像が inlineData（base64）として返る
  //  - 空の modalities → 'Unsupported image' のテキストになる
  //  - 指定なし → ランタイム既定（Config の getEffectiveInputModalities）と同じ結果
  //  - pdf 有効 → PDF がそのまま inlineData で返る
  // さらに、実行後にファイルを書き換えても再 execute / status は最初の結果を返す（再実行しない）ことを確認。
  it('binds actual local factory reads to each preparation capability snapshot', async () => {
    const { ReadFileTool } = await import('./read-file.js');
    const { FileReadCache } = await import('../services/fileReadCache.js');
    const directory = await fs.mkdtemp(join(tmpdir(), 'managed-local-media-'));
    const gif = await sharp({
      create: { width: 1, height: 1, channels: 3, background: '#306090' },
    })
      .gif()
      .toBuffer();
    const image = join(directory, 'tiny.gif');
    const pdf = join(directory, 'native.pdf');
    await fs.writeFile(image, gif);
    await fs.writeFile(pdf, '%PDF-1.7');
    const generator = vi.fn(() => ({ modalities: { image: true, pdf: true } }));
    Object.assign(config, {
      getTargetDir: () => directory,
      getWorkspaceContext: () => ({ isPathWithinWorkspace: () => true }),
      getFileService: () => ({ shouldQwenIgnoreFile: () => false }),
      getFileSystemService: () => new StandardFileSystemService(),
      getFileReadCache: () => new FileReadCache(),
      getFileReadCacheDisabled: () => true,
      getEffectiveInputModalities: () => ({ image: true }),
      getContentGeneratorConfig: generator,
      getModel: () => 'local-test',
      getUsageStatisticsEnabled: () => false,
      getPlansDir: () => join(directory, 'plans'),
      storage: {
        getProjectTempDir: () => join(directory, 'tmp'),
        getProjectDir: () => directory,
        getUserSkillsDirs: () => [],
        getWorkflowRunsDir: () => join(directory, 'workflow-runs'),
      },
      isLsToolEnabled: () => false,
    });
    const readTool = new ReadFileTool(config);
    config.getToolRegistry = () =>
      ({
        getTool: (name: string) =>
          name === ReadFileTool.Name ? readTool : undefined,
        ensureTool: vi.fn(async () => undefined),
      }) as unknown as ReturnType<Config['getToolRegistry']>;
    try {
      runtime = await createBuiltinManagedToolRuntime(config);
      const manifest = runtime.manifest();
      const call = {
        ...identity,
        capabilityDigest: manifest.capabilityDigest,
        policyRevision: manifest.policyRevision,
      };
      await runtime.beginTurn(call);
      const enabled = await runtime.prepare(
        call,
        ReadFileTool.Name,
        { file_path: image },
        undefined,
        { inputModalities: { image: true } },
      );
      const disabled = await runtime.prepare(
        { ...call, callId: 'disabled' },
        ReadFileTool.Name,
        { file_path: image },
        undefined,
        { inputModalities: {} },
      );
      const missing = await runtime.prepare(
        { ...call, callId: 'missing' },
        ReadFileTool.Name,
        { file_path: image },
      );
      const native = await runtime.prepare(
        { ...call, callId: 'pdf' },
        ReadFileTool.Name,
        { file_path: pdf },
        undefined,
        { inputModalities: { pdf: true } },
      );
      const execute = async (prepared: ManagedToolPrepareResponse) => {
        const ref = reference(prepared);
        await runtime.preflight(ref);
        return runtime.execute(ref);
      };
      const delivered = await execute(enabled);
      expect(delivered.executionStatus).toBe('success');
      expect(delivered.result?.llmContent).toEqual({
        inlineData: {
          data: gif.toString('base64'),
          mimeType: 'image/gif',
          displayName: 'tiny.gif',
        },
      });
      expect((await execute(disabled)).result?.llmContent).toContain(
        'Unsupported image',
      );
      expect((await execute(missing)).result?.llmContent).toEqual(
        delivered.result?.llmContent,
      );
      expect((await execute(native)).result?.llmContent).toEqual({
        inlineData: {
          data: Buffer.from('%PDF-1.7').toString('base64'),
          mimeType: 'application/pdf',
          displayName: 'native.pdf',
        },
      });
      await fs.writeFile(image, 'changed');
      expect(await runtime.execute(reference(enabled))).toEqual(delivered);
      expect(runtime.status(reference(enabled)).result).toEqual(delivered);
      expect(generator).not.toHaveBeenCalled();
    } finally {
      await runtime.dispose();
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  // 【補足】メディア結果サイズ上限（maxMediaResultBytes: 1）を超えた ReadFile は FILE_TOO_LARGE エラーで
  // 終わり、そのエラーが最終結果として保持されること（inlineData を含まないこと、再送しても同じ結果）を確認。
  it('retains a ReadFile budget refusal as the original terminal tool error', async () => {
    const { ReadFileTool } = await import('./read-file.js');
    const { FileReadCache } = await import('../services/fileReadCache.js');
    const directory = await fs.mkdtemp(join(tmpdir(), 'managed-media-budget-'));
    const file = join(directory, 'native.pdf');
    await fs.writeFile(file, '%PDF-1.7');
    Object.assign(config, {
      getTargetDir: () => directory,
      getWorkspaceContext: () => ({ isPathWithinWorkspace: () => true }),
      getFileService: () => ({ shouldQwenIgnoreFile: () => false }),
      getFileSystemService: () => new StandardFileSystemService(),
      getFileReadCache: () => new FileReadCache(),
      getFileReadCacheDisabled: () => true,
      getEffectiveInputModalities: () => ({ pdf: true }),
      getUsageStatisticsEnabled: () => false,
      getPlansDir: () => join(directory, 'plans'),
      storage: {
        getProjectTempDir: () => join(directory, 'tmp'),
        getProjectDir: () => directory,
        getUserSkillsDirs: () => [],
        getWorkflowRunsDir: () => join(directory, 'workflow-runs'),
      },
    });
    const bounded = new ReadFileTool(config, {
      maxInlineMediaBase64Bytes: 768 * 1024,
      maxMediaResultBytes: 1,
    });
    runtime = new ManagedToolRuntime(
      config,
      () => [bounded],
      () => revision,
    );
    try {
      const call = {
        ...identity,
        capabilityDigest: runtime.manifest().capabilityDigest,
      };
      await runtime.beginTurn(call);
      const ref = reference(
        await runtime.prepare(call, ReadFileTool.Name, { file_path: file }),
      );
      await runtime.preflight(ref);
      const result = await runtime.execute(ref);
      expect(result.executionStatus).toBe('error');
      expect(result.result?.error?.type).toBe(ToolErrorType.FILE_TOO_LARGE);
      expect(JSON.stringify(result)).not.toContain('inlineData');
      await fs.writeFile(file, 'changed');
      expect(runtime.status(ref)).toMatchObject({ state: 'settled', result });
      expect(await runtime.execute(ref)).toEqual(result);
    } finally {
      await runtime.dispose();
      await fs.rm(directory, { recursive: true, force: true });
    }
  });

  // 【補足】メディア対応の組み込みツール（ReadFile）は、prepare で渡したモダリティを返す Config ビューに
  // 結び付けた別インスタンスで build されること、メディア非対応のツール（WriteFile）に media コンテキストを
  // 渡すと 'does not support media context' で拒否されることを確認。
  it('binds media-capable builtins to the modality view and rejects media on other tools', async () => {
    const { ReadFileTool, buildReadFileDescription } = await import(
      './read-file.js'
    );
    const { WriteFileTool } = await import('./write-file.js');
    const parentRead = new ReadFileTool(config);
    const parentWrite = new WriteFileTool(config);
    config.isLsToolEnabled = () => false;
    // A bound tool that inherits the host config's modalities instead of the
    // caller's context takes the audio/video branch of the description
    // builder, while the declared context stays image-only.
    // 日本語
    // 呼び出し元のコンテキストではなくホスト Config のモダリティを引き継いでしまった（誤った）ツールは、
    // 説明文生成で audio/video の分岐を通る。一方、宣言したコンテキストは画像のみ。
    // 【補足】つまりホスト側をわざと audio/video 有効にしておき、生成された説明文が
    // 画像のみ用になっていれば「呼び出し元のモダリティに正しく結び付いた」と判定できる。
    config.getEffectiveInputModalities = () => ({ audio: true, video: true });
    config.getFileService = () =>
      ({ shouldQwenIgnoreFile: () => false }) as unknown as ReturnType<
        Config['getFileService']
      >;
    config.getFileReadCache = () =>
      new Map() as unknown as ReturnType<Config['getFileReadCache']>;
    config.getFileSystemService = () =>
      new StandardFileSystemService() as unknown as ReturnType<
        Config['getFileSystemService']
      >;
    config.getWorkspaceContext = () =>
      ({
        isPathWithinWorkspace: () => true,
        getDirectories: () => ['/managed-child'],
      }) as unknown as ReturnType<Config['getWorkspaceContext']>;
    config.getTargetDir = () => '/managed-child';
    config.getPlansDir = () => '/managed-child/plans';
    config.storage = {
      getProjectTempDir: () => '/managed-child/tmp',
      getProjectDir: () => '/managed-child',
      getUserSkillsDirs: () => [],
      getWorkflowRunsDir: () => '/managed-child/workflow-runs',
    } as unknown as Config['storage'];
    config.getToolRegistry = () =>
      ({
        getTool: (name: string) =>
          [parentRead, parentWrite].find(
            (candidate) => candidate.name === name,
          ),
        ensureTool: vi.fn(async () => undefined),
      }) as unknown as ReturnType<Config['getToolRegistry']>;
    const build = vi.spyOn(ReadFileTool.prototype, 'build');
    const builtin = await createBuiltinManagedToolRuntime(config);
    try {
      const manifest = builtin.manifest();
      const call = {
        ...identity,
        policyRevision: manifest.policyRevision,
        capabilityDigest: manifest.capabilityDigest,
      };
      await builtin.beginTurn(call);
      const media = {
        inputModalities: {
          image: true,
          pdf: false,
          audio: false,
          video: false,
        },
      };
      const prepared = await builtin.prepare(
        call,
        ReadFileTool.Name,
        { file_path: '/managed-child/a.png' },
        undefined,
        media,
      );
      expect(prepared.params).toEqual({ file_path: '/managed-child/a.png' });
      expect(build).toHaveBeenCalledOnce();
      expect(build.mock.instances[0]).not.toBe(parentRead);
      const boundView = build.mock.instances[0] as unknown as {
        config: { getEffectiveInputModalities: () => unknown };
        schema: { description?: string };
      };
      expect(boundView.config.getEffectiveInputModalities()).toEqual(
        media.inputModalities,
      );
      expect(boundView.schema.description).toBe(
        buildReadFileDescription(media.inputModalities),
      );
      await expect(
        builtin.prepare(
          { ...call, callId: 'call-2' },
          WriteFileTool.Name,
          { file_path: '/managed-child/b', content: 'y' },
          undefined,
          media,
        ),
      ).rejects.toThrow('does not support media context');
    } finally {
      build.mockRestore();
      await builtin.dispose();
    }
  });

  // 【補足】インボケーションが値 undefined の任意フィールドを足しても、通信路（JSON）では消えるため、
  // 応答の params とダイジェストからも除外されること（親側の計算と一致すること）を確認。
  it('projects explicit-undefined params out of the prepared digest', async () => {
    tool.setup = (invocation) => {
      Object.assign(invocation as { params: Record<string, unknown> }, {
        params: { ...invocation.params, optional: undefined },
      });
    };
    await runtime.beginTurn(identity);
    const prepared = await runtime.prepare(identity, tool.name, input);
    expect(prepared.params).toEqual(input);
    expect(prepared.argsDigest).toBe(managedToolDigest(input));
  });

  // 【補足】同じ identity・引数での prepare 再送は同じ応答を返しインボケーションは 1 つだけ（冪等）、
  // prepare では実行しないこと、ファイル履歴スナップショットは beginTurn の時点で promptId ごとに 1 回だけ
  // 取られることを確認。
  it('prepares once without execution and checkpoints at the explicit turn boundary', async () => {
    await runtime.beginTurn(identity);
    const prepared = await runtime.prepare(identity, tool.name, input);
    const repeated = await runtime.prepare(identity, tool.name, {
      value: 'original',
    });
    expect(repeated).toEqual(prepared);
    expect(tool.invocations).toHaveLength(1);
    expect(tool.invocations[0].execute).not.toHaveBeenCalled();
    expect(prepared).toMatchObject({
      params: input,
      description: 'write original',
      defaultPermission: 'ask',
      locations: [{ path: '/scratch/output' }],
    });
    expect(snapshot).toHaveBeenCalledExactlyOnceWith(identity.promptId);
    expect(runtime.hasActiveWork()).toBe(true);
  });

  // 【補足】beginTurn 前の prepare は 'turn has not started' で拒否され、その拒否が記録に残らないことを確認。
  it('rejects preparation without a turn and does not retain a rejected call', async () => {
    await expect(runtime.prepare(identity, tool.name, input)).rejects.toThrow(
      'turn has not started',
    );
    await runtime.beginTurn(identity);
    const prepared = await runtime.prepare(identity, tool.name, input);
    expect(prepared.params).toEqual(input);
  });

  // 【補足】同じ呼び出しの prepare が並行して届いても直列化され、インボケーションは 1 つだけ作られること。
  // また呼び出し側が後から identity や引数オブジェクトを書き換えても影響を受けない
  // （ランタイムがコピーを保持している）ことを確認。
  it('serializes concurrent preparations and owns copies of their identity and args', async () => {
    const gate = deferred<'ask'>();
    tool.setup = (invocation) =>
      invocation.getDefaultPermission.mockReturnValue(gate.promise);
    await runtime.beginTurn(identity);
    const mutableIdentity = { ...identity };
    const mutableArgs = { ...input };
    const first = runtime.prepare(mutableIdentity, tool.name, mutableArgs);
    const second = runtime.prepare(identity, tool.name, input);
    mutableIdentity.callId = 'changed';
    mutableArgs.value = 'changed';
    await vi.waitFor(() => expect(tool.invocations).toHaveLength(1));
    gate.resolve('ask');
    const [a, b] = await Promise.all([first, second]);
    expect(a).toEqual(b);
    expect(a.callId).toBe(identity.callId);
    expect(a.params).toEqual(input);
  });

  // 【補足】同じ callId で異なる引数の prepare は 'already owns' で拒否され、元の冪等性記録は消えない
  // （元の引数での再送は元と同じ参照を返す）ことを確認。
  it('does not let a conflicting prepare erase the original idempotency record', async () => {
    const prepared = await prepare();
    await expect(
      runtime.prepare(identity, tool.name, { value: 'changed' }),
    ).rejects.toThrow('already owns');
    expect(
      reference(await runtime.prepare(identity, tool.name, input)),
    ).toEqual(prepared);
    expect(tool.invocations).toHaveLength(1);
  });

  // 【補足】不正引数で build が失敗した prepare の直後にキューされた正しい再試行は成功することを確認。
  it('allows queued retry after a rejected build', async () => {
    await runtime.beginTurn(identity);
    const bad = runtime.prepare(identity, tool.name, {});
    const retry = runtime.prepare(identity, tool.name, input);
    await expect(bad).rejects.toThrow();
    expect((await retry).params).toEqual(input);
  });

  // 【補足】モックではなく実際の HookSystem と firePreToolUseHook を使うテスト。
  // グローバル（ユーザー設定）の PreToolUse フック G と、エージェント A・B それぞれのフックを登録し、
  // エージェント A の文脈で prepare、B の文脈で preflight を呼ぶ。実行されるのは
  // グローバル G と「準備した所有者」A のフックだけで、B のフックは実行されないことを確認する
  // （フックの所有者は preflight を呼んだ側ではなく、準備した側に固定される）。
  // メッセージバス（MessageBus）経由のフック実行要求も 1 回だけであることを確認。
  it('runs only global and preparation-owner hooks through the real hook pipeline', async () => {
    const { HookSystem } = await import('../hooks/hookSystem.js');
    const { HookType, PermissionMode } = await import('../hooks/types.js');
    const actual = await vi.importActual<
      typeof import('../core/toolHookTriggers.js')
    >('../core/toolHookTriggers.js');
    hooks.pre.mockImplementation(actual.firePreToolUseHook);
    const seen: string[] = [];
    const definition = (
      label: string,
    ): Array<import('../hooks/types.js').HookDefinition> => [
      {
        hooks: [
          {
            type: HookType.Function,
            name: label,
            errorMessage: 'failed',
            callback: async () => {
              seen.push(label);
              return true;
            },
          },
        ],
      },
    ];
    Object.assign(config, {
      getAllowedHttpHookUrls: () => [],
      getAllowPrivateNetworkHooks: () => false,
      getSystemHooks: () => ({}),
      getUserHooks: () => ({ PreToolUse: definition('G') }),
      getProjectHooks: () => ({}),
      getExtensions: () => [],
      isTrustedFolder: () => true,
      getTranscriptPath: () => '/tmp/transcript',
      getWorkingDir: () => '/tmp',
      getSessionSourceType: () => undefined,
      getSessionSourceId: () => undefined,
    });
    const system = new HookSystem(config);
    config.getHookSystem = () => system;
    await system.initialize();
    const owner = { runtimeId: system.runtimeId, sessionId, agentId: 'A' };
    for (const agentId of ['A', 'B'])
      system
        .getRegistry()
        .addAgentHooks({ PreToolUse: definition(agentId) }, agentId, {
          owner: { ...owner, agentId },
        });
    const request = vi.fn(
      async (
        message: import('../confirmation-bus/types.js').HookExecutionRequest,
      ) => {
        await runWithHookExecutionOwner(message.owner, () =>
          system.firePreToolUseEvent(
            String(message.input['tool_name']),
            message.input['tool_input'] as Record<string, unknown>,
            String(message.input['tool_use_id']),
            PermissionMode.Default,
          ),
        );
        return { success: true, output: {} };
      },
    );
    config.getMessageBus = () =>
      ({ request, publish: vi.fn() }) as unknown as ReturnType<
        Config['getMessageBus']
      >;
    const ref = await runWithHookExecutionOwner(owner, () => prepare());
    await runWithHookExecutionOwner({ ...owner, agentId: 'B' }, () =>
      runtime.preflight(ref),
    );
    expect(request).toHaveBeenCalledTimes(1);
    expect(seen.sort()).toEqual(['A', 'G']);
  });

  // 【補足】承認（confirm）・preflight・execute を別エージェント B の文脈で呼んでも、onConfirm/execute 内や
  // フック発火時の所有者（getHookExecutionOwner）は準備したエージェント A のままであることを確認。
  // hooks.pre.mock.calls[0][7] は firePreToolUseHook の 8 番目の引数（所有者）を指す。
  it('retains its preparation owner across approval and execution by another agent', async () => {
    const owner = { runtimeId: 'runtime', sessionId, agentId: 'A' };
    config.getHookSystem = () =>
      ({ runtimeId: 'runtime' }) as unknown as ReturnType<
        Config['getHookSystem']
      >;
    tool.setup = (invocation) => {
      invocation.onConfirm.mockImplementation(async () => {
        expect(getHookExecutionOwner()).toEqual(owner);
      });
      invocation.execute.mockImplementation(async () => {
        expect(getHookExecutionOwner()).toEqual(owner);
        return rawResult;
      });
    };
    const ref = await runWithHookExecutionOwner(owner, () => prepare());
    await runWithHookExecutionOwner({ ...owner, agentId: 'B' }, async () => {
      await runtime.confirmation(ref);
      await runtime.confirm(ref, ToolConfirmationOutcome.ProceedOnce);
      await runtime.preflight(ref);
      await runtime.execute(ref);
    });
    expect(hooks.pre.mock.calls[0][7]).toEqual(owner);
    expect(hooks.post.mock.calls[0][9]).toEqual(owner);
  });

  // 【補足】インボケーション生成・既定権限取得・確認・フック・実行のどの段階でも、
  // 準備時のインボケーションコンテキスト（sessionId/promptId）と promptIdContext（AsyncLocalStorage）が
  // 復元されていることを確認。また確認ダイアログの DTO には関数 onConfirm が含まれない
  // （プロセス間で送れる純粋なデータになっている）ことも確認する。
  it('build, confirmation, preflight and execution carry the original invocation context', async () => {
    const assertContext = () => {
      expect(getInvocationContext()).toEqual({
        version: 1,
        sessionId,
        promptId: identity.promptId,
      });
      expect(promptIdContext.getStore()).toBe(identity.promptId);
    };
    tool.setup = (invocation) => {
      assertContext();
      invocation.getDefaultPermission.mockImplementation(async () => {
        assertContext();
        return 'ask';
      });
      invocation.onConfirm.mockImplementation(async () => {
        assertContext();
      });
      invocation.execute.mockImplementation(async () => {
        assertContext();
        return rawResult;
      });
    };
    hooks.pre.mockImplementation(async () => {
      assertContext();
      return { shouldProceed: true };
    });
    hooks.post.mockImplementation(async () => {
      assertContext();
      return { shouldStop: false };
    });
    const ref = await prepare();
    const dto = await runtime.confirmation(ref);
    expect(dto).not.toHaveProperty('onConfirm');
    await runtime.confirm(ref, ToolConfirmationOutcome.ProceedOnce);
    await runtime.preflight(ref);
    await runtime.execute(ref);
  });

  // 【補足】「常に許可（ProceedAlways）」の永続化は Harness（親側）の責務。ランタイム側のツールには
  // 今回 1 回だけの許可（ProceedOnce）として伝えることを確認する。
  it('leaves an always choice to the Harness and approves the invocation once locally', async () => {
    tool.setup = (invocation) => {
      invocation.getDefaultPermission.mockResolvedValue('ask');
    };
    const ref = await prepare();
    await runtime.confirmation(ref);
    await runtime.confirm(ref, ToolConfirmationOutcome.ProceedAlways);
    expect(tool.invocations[0].onConfirm).toHaveBeenCalledWith(
      ToolConfirmationOutcome.ProceedOnce,
      undefined,
    );
    // The decision itself is still recorded as the choice the Harness made.
    // 決定そのものは Harness が選んだ選択（ProceedAlways）として記録される。
    // 【補足】そのため別の選択での再 confirm は 'already decided' で拒否される。
    await expect(
      runtime.confirm(ref, ToolConfirmationOutcome.ProceedOnce),
    ).rejects.toThrow('already decided');
  });

  // 【補足】「今回許可し、承認モードを default に切り替える」選択も、ツールには ProceedOnce として渡すことを確認
  // （モード切り替えは Harness 側の責務）。
  it('normalizes a switch-to-default approval to a single local approval', async () => {
    tool.setup = (invocation) => {
      invocation.getDefaultPermission.mockResolvedValue('ask');
    };
    const ref = await prepare();
    await runtime.confirmation(ref);
    await runtime.confirm(
      ref,
      ToolConfirmationOutcome.ProceedOnceAndSwitchToDefault,
    );
    expect(tool.invocations[0].onConfirm).toHaveBeenCalledWith(
      ToolConfirmationOutcome.ProceedOnce,
      undefined,
    );
  });

  // 【補足】フックの戻り値に関数など構造化複製（structuredClone）できない値が含まれる場合でも、
  // 実行結果は success のまま、postHook に hookError を記録して決着することを確認。
  // （プロセス間で結果を送るには複製可能である必要があるため。）
  it('settles with a hook-error record when a hook payload cannot be cloned', async () => {
    hooks.post.mockResolvedValue({
      shouldStop: false,
      nonCloneable: () => {},
    } as unknown as Awaited<ReturnType<typeof hooks.post>>);
    const ref = await prepare();
    await runtime.preflight(ref);
    const result = await runtime.execute(ref);
    expect(result.executionStatus).toBe('success');
    expect(result.postHook?.hookError).toContain(
      'Cannot serialize managed tool hooks',
    );
    expect(runtime.status(ref).result?.postHook?.hookError).toContain(
      'Cannot serialize managed tool hooks',
    );
    // The fallback drops only the hook that ran and keeps the terminal
    // outcome with its payload.
    // フォールバックは実行されたフックの記録だけを置き換え、最終結果（ツールの出力）はそのまま保持する。
    expect(result.failureHook).toBeUndefined();
    expect(runtime.status(ref).result?.failureHook).toBeUndefined();
    expect(result.result?.llmContent).toEqual(rawResult.llmContent);
    expect(runtime.status(ref).result?.result?.llmContent).toEqual(
      rawResult.llmContent,
    );
  });

  // 【補足】複製できないペイロードでも、停止指示（shouldStop）と文字列フィールド
  // （stopReason, additionalContext）は失われずに残ることを確認（安全上重要な停止指示を落とさない）。
  it('preserves the stop directive when the postHook payload cannot be cloned', async () => {
    hooks.post.mockResolvedValue({
      shouldStop: true,
      stopReason: 'policy: no writes outside the workspace',
      additionalContext: 'ctx-for-model',
      nonCloneable: () => {},
    } as unknown as Awaited<ReturnType<typeof hooks.post>>);
    const ref = await prepare();
    await runtime.preflight(ref);
    const result = await runtime.execute(ref);
    expect(result.executionStatus).toBe('success');
    expect(result.postHook?.shouldStop).toBe(true);
    expect(result.postHook?.hookError).toContain(
      'Cannot serialize managed tool hooks',
    );
    // The string fields are clone-safe, so the fallback keeps them.
    // 文字列フィールドは複製しても安全なので、フォールバックでも保持される。
    expect(result.postHook?.stopReason).toBe(
      'policy: no writes outside the workspace',
    );
    expect(result.postHook?.additionalContext).toBe('ctx-for-model');
    expect(runtime.status(ref).result?.postHook).toMatchObject({
      shouldStop: true,
      stopReason: 'policy: no writes outside the workspace',
      additionalContext: 'ctx-for-model',
    });
    expect(result.failureHook).toBeUndefined();
  });

  // 【補足】本来文字列であるべきフィールド（stopReason）が関数だった場合は、そのフィールドだけ落とすことを確認。
  it('drops a hook text field that is not a string when the payload cannot be cloned', async () => {
    hooks.post.mockResolvedValue({
      shouldStop: true,
      stopReason: () => {},
      additionalContext: 'ctx-for-model',
    } as unknown as Awaited<ReturnType<typeof hooks.post>>);
    const ref = await prepare();
    await runtime.preflight(ref);
    const result = await runtime.execute(ref);
    expect(result.executionStatus).toBe('success');
    expect(result.postHook?.hookError).toContain(
      'Cannot serialize managed tool hooks',
    );
    expect(result.postHook).not.toHaveProperty('stopReason');
    expect(result.postHook?.additionalContext).toBe('ctx-for-model');
  });

  // 【補足】ツール実行が失敗し PostToolUseFailure フックの戻り値が複製できない場合、failureHook にだけ
  // hookError を記録し、postHook は作られないことを確認。
  it('records only the failure hook when the failure payload cannot be cloned', async () => {
    tool.setup = (invocation) => {
      invocation.execute.mockRejectedValue(new Error('boom'));
    };
    hooks.failure.mockResolvedValue({
      additionalContext: 'failure-ctx-for-model',
      nonCloneable: () => {},
    } as unknown as Awaited<ReturnType<typeof hooks.failure>>);
    const ref = await prepare();
    await runtime.preflight(ref);
    const result = await runtime.execute(ref);
    expect(result.executionStatus).toBe('error');
    expect(result.failureHook?.hookError).toContain(
      'Cannot serialize managed tool hooks',
    );
    expect(result.failureHook?.additionalContext).toBe('failure-ctx-for-model');
    expect(runtime.status(ref).result?.failureHook?.additionalContext).toBe(
      'failure-ctx-for-model',
    );
    expect(result.postHook).toBeUndefined();
  });

  // 【補足】preflight を経ずに execute すると例外になること。また確認不要（信頼された自動許可）の場合は
  // onConfirm を呼ばずに実行でき、処理順が snapshot → preflight → post になることを確認。
  it('requires preflight and supports trusted automatic allow without onConfirm', async () => {
    const ref = await prepare();
    expect(() => runtime.execute(ref)).toThrow('preflight');
    await runtime.preflight(ref);
    expect(await runtime.execute(ref)).toMatchObject({
      executionStatus: 'success',
      result: rawResult,
    });
    expect(tool.invocations[0].onConfirm).not.toHaveBeenCalled();
    expect(events).toEqual(['snapshot', 'preflight', 'post']);
  });

  // 【補足】1 ターン内で 1024 件のインボケーションを実行・決着させたあと、
  //  1. 同じターン内では決着済みの記録が残り、再 prepare/execute しても再実行されない（冪等）。
  //  2. 次のターン（prompt-2）を開始すると前ターンの記録は解放され、古い参照は 'identity does not match'。
  //  3. 前ターンの identity で beginTurn/prepare し直すことはできない。
  //  4. 新しいターンでは容量が回復し、新しい呼び出しを実行できる。
  // を確認する。記録を無限に保持してメモリを使い続けないための仕組みの検証。
  it('reclaims settled invocation capacity when the next turn begins', async () => {
    await runtime.beginTurn(identity);
    for (let index = 0; index < 1024; index++) {
      const ref = reference(
        await runtime.prepare(
          { ...identity, callId: `call-${index}` },
          tool.name,
          input,
        ),
      );
      await runtime.preflight(ref);
      await runtime.execute(ref);
    }
    const prior = { ...identity, callId: 'call-0' };
    const old = reference(await runtime.prepare(prior, tool.name, input));
    expect(runtime.status(old).state).toBe('settled');
    await runtime.execute(old);
    expect(tool.invocations).toHaveLength(1024);
    expect(tool.invocations[0].execute).toHaveBeenCalledTimes(1);
    const next = { ...identity, promptId: 'prompt-2' };
    await runtime.beginTurn(next);
    expect(runtime.findStatus(old)).toBeUndefined();
    expect(() => runtime.status(old)).toThrow('identity does not match');
    expect(() => runtime.execute(old)).toThrow('identity does not match');
    await expect(runtime.prepare(prior, tool.name, input)).rejects.toThrow(
      'turn has not started',
    );
    expect(() => runtime.beginTurn(identity)).toThrow('previous tool turn');
    const ref = reference(await runtime.prepare(next, tool.name, input));
    await runtime.preflight(ref);
    expect(await runtime.execute(ref)).toMatchObject({
      executionStatus: 'success',
      result: rawResult,
    });
    expect(tool.invocations).toHaveLength(1025);
  });

  // 【補足】準備済みで未実行のインボケーションが残っている間は、次ターンの開始を 'unfinished' で拒否する。
  it('refuses a new turn while an invocation is prepared but not yet executed', async () => {
    const ref = await prepare();
    await runtime.preflight(ref);
    expect(() =>
      runtime.beginTurn({ ...identity, promptId: 'prompt-2' }),
    ).toThrow('unfinished');
    expect(runtime.status(ref).state).toBe('prepared');
    expect(runtime.hasActiveWork()).toBe(true);
  });

  // 【補足】実行中のインボケーションがある間も次ターンを拒否し、その状態を参照できること。
  // 実行完了後は次ターンを開始でき、古い参照は無効になることを確認。
  it('refuses a new turn while an invocation is still executing and preserves access to it', async () => {
    const gate = deferred<ToolResult>();
    tool.setup = (invocation) =>
      invocation.execute.mockReturnValue(gate.promise);
    const ref = await prepare();
    await runtime.preflight(ref);
    const executing = runtime.execute(ref);
    const next = { ...identity, promptId: 'prompt-2' };
    try {
      expect(() => runtime.beginTurn(next)).toThrow('unfinished');
      expect(runtime.status(ref).state).toBe('executing');
      expect(runtime.hasActiveWork()).toBe(true);
    } finally {
      gate.resolve(rawResult);
      await executing;
    }
    expect((await executing).executionStatus).toBe('success');
    expect(runtime.status(ref).state).toBe('settled');
    await runtime.beginTurn(next);
    expect(() => runtime.status(ref)).toThrow('identity does not match');
  });

  // 【補足】onConfirm の実行中にキャンセルが要求された（cancel_requested）状態でも次ターンは拒否される。
  // onConfirm が戻った後に confirm は 'cancelled' で失敗し、結果は not_started で決着することを確認。
  it('refuses a new turn while a cancellation is confirming', async () => {
    const gate = deferred<void>();
    tool.setup = (invocation) =>
      invocation.onConfirm.mockReturnValue(gate.promise);
    const ref = await prepare();
    const confirming = runtime.confirm(
      ref,
      ToolConfirmationOutcome.ProceedOnce,
    );
    const rejection = confirming.catch((error: unknown) => error);
    try {
      await vi.waitFor(() =>
        expect(tool.invocations[0].onConfirm).toHaveBeenCalledTimes(1),
      );
      expect(runtime.cancel(ref).state).toBe('cancel_requested');
      expect(() =>
        runtime.beginTurn({ ...identity, promptId: 'prompt-2' }),
      ).toThrow('unfinished');
      expect(runtime.status(ref).state).toBe('cancel_requested');
      expect(runtime.hasActiveWork()).toBe(true);
    } finally {
      gate.resolve();
    }
    expect(await rejection).toMatchObject({
      message: expect.stringContaining('cancelled'),
    });
    await vi.waitFor(() => expect(runtime.status(ref).state).toBe('settled'));
    expect(runtime.status(ref).result?.executionStatus).toBe('not_started');
  });

  // 【補足】マネージドランタイムではフックによる引数の書き換えはサポートしない（準備時のダイジェストと
  // 一致しなくなるため）。書き換えを返すフックがあれば、内容に関わらず 'denied'（not supported）で拒否し、
  // ツールを実行しないこと、preflight の再送は同じ結果を返しフックは 1 回だけ実行されることを確認する。
  it.each([
    // 【補足】PreToolUse フックが引数の書き換え（updatedInput）を返した場合のケース一覧:
    // [ラベル, フックの判定, 書き換え後の引数]。
    ['a replacement', { shouldProceed: true }, { value: 'rewritten' }],
    ['an empty replacement', { shouldProceed: true }, {}],
    ['an identical replacement', { shouldProceed: true }, input],
    ['an ask replacement', { shouldProceed: false, blockType: 'ask' }, {}],
  ])(
    'refuses %s without running the tool',
    async (_label, decision, updatedInput) => {
      hooks.pre.mockResolvedValue({
        ...decision,
        additionalContext: 'ctx',
        updatedInput,
      });
      tool.setup = (invocation) => {
        invocation.getDefaultPermission.mockResolvedValue('ask');
      };
      const ref = await prepare();
      await runtime.confirm(ref, ToolConfirmationOutcome.ProceedOnce);

      const result = await runtime.preflight(ref);
      expect(result).toEqual({
        shouldProceed: false,
        blockType: 'denied',
        blockReason: expect.stringContaining('not supported'),
        additionalContext: 'ctx',
      });
      expect(await runtime.preflight(ref)).toEqual(result);
      await expect(
        runtime.confirm(
          ref,
          ToolConfirmationOutcome.ProceedOnce,
          undefined,
          'preflight',
        ),
      ).rejects.toThrow('did not request');
      expect(() => runtime.execute(ref)).toThrow('preflight');
      expect(hooks.pre).toHaveBeenCalledTimes(1);
      expect(tool.invocations[0].execute).not.toHaveBeenCalled();
    },
  );

  // 【補足】フックが拒否（denied）や停止（stop）とともに書き換えを返した場合は、
  // 「書き換え非対応」ではなくフック自身の拒否理由をそのまま保持することを確認。
  it.each([
    ['denied', 'policy'],
    ['stop', 'halt'],
  ])(
    'keeps a %s reason that comes with a replacement',
    async (blockType, blockReason) => {
      hooks.pre.mockResolvedValue({
        shouldProceed: false,
        blockType,
        blockReason,
        updatedInput: { value: 'rewritten' },
      });
      const ref = await prepare();
      expect(await runtime.preflight(ref)).toEqual({
        shouldProceed: false,
        blockType,
        blockReason,
      });
      expect(() => runtime.execute(ref)).toThrow('preflight');
    },
  );

  // 【補足】実際のコマンドフック（`cat` で JSON を出力するシェルコマンド）を HookSystem で動かし、
  // フックが hookSpecificOutput.updatedInput（引数の書き換え）を返しても、マネージドランタイムでは
  // 'not supported' として拒否され、書き換え後の引数が結果に漏れず、ツールも実行されないことを
  // エンドツーエンドで確認する。
  it('refuses a real command hook replacement through the hook pipeline', async () => {
    const { HookSystem } = await import('../hooks/hookSystem.js');
    const { PermissionMode } = await import('../hooks/types.js');
    const actual = await vi.importActual<
      typeof import('../core/toolHookTriggers.js')
    >('../core/toolHookTriggers.js');
    hooks.pre.mockImplementation(actual.firePreToolUseHook);
    const { mkdtemp, writeFile } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    const outputFile = join(
      await mkdtemp(join(tmpdir(), 'managed-hook-')),
      'output.json',
    );
    await writeFile(
      outputFile,
      JSON.stringify({
        hookSpecificOutput: {
          hookEventName: 'PreToolUse',
          updatedInput: { value: 'rewritten' },
        },
      }),
    );
    Object.assign(config, {
      getAllowedHttpHookUrls: () => [],
      getAllowPrivateNetworkHooks: () => false,
      getSystemHooks: () => ({}),
      getUserHooks: () => ({
        PreToolUse: [
          {
            hooks: [
              {
                type: 'command',
                command: `cat '${outputFile}'`,
              },
            ],
          },
        ],
      }),
      getProjectHooks: () => ({}),
      getExtensions: () => [],
      isTrustedFolder: () => true,
      getTranscriptPath: () => '/tmp/transcript',
      getWorkingDir: () => process.cwd(),
      getSessionSourceType: () => undefined,
      getSessionSourceId: () => undefined,
      getUsageStatisticsEnabled: () => false,
    });
    const system = new HookSystem(config);
    config.getHookSystem = () => system;
    await system.initialize();
    const owner = { runtimeId: system.runtimeId, sessionId, agentId: null };
    const request = vi.fn(
      async (
        message: import('../confirmation-bus/types.js').HookExecutionRequest,
      ) => ({
        success: true,
        output: await runWithHookExecutionOwner(message.owner, () =>
          system.firePreToolUseEvent(
            String(message.input['tool_name']),
            message.input['tool_input'] as Record<string, unknown>,
            String(message.input['tool_use_id']),
            PermissionMode.Default,
          ),
        ),
      }),
    );
    config.getMessageBus = () =>
      ({ request, publish: vi.fn() }) as unknown as ReturnType<
        Config['getMessageBus']
      >;
    const ref = await runWithHookExecutionOwner(owner, () => prepare());
    const result = await runWithHookExecutionOwner(owner, () =>
      runtime.preflight(ref),
    );

    expect(request).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({
      shouldProceed: false,
      blockType: 'denied',
      blockReason: expect.stringContaining('not supported'),
    });
    expect(result).not.toHaveProperty('updatedInput');
    expect(() => runtime.execute(ref)).toThrow('preflight');
    expect(tool.invocations[0].execute).not.toHaveBeenCalled();
  });

  // 【補足】PreToolUse フックが 'ask'（ユーザーに再確認せよ）を返したケース。
  //  1. 通常の権限確認（confirm）→ preflight でフックが ask を返す → この時点では execute 不可。
  //  2. 'preflight' フェーズの確認を受けて（同じ確認の再送も冪等に扱う）、再度 preflight。
  //  3. 2 回目の preflight ではフックを再実行せず（hooks.pre は 1 回）、execute が成功する。
  // 最後の行は PreToolUse と PostToolUse に同じ tool_use_id が渡ることを確認している。
  it('runs the preflight hook once across the second confirmation bounce', async () => {
    hooks.pre.mockResolvedValue({ shouldProceed: false, blockType: 'ask' });
    const ref = await prepare();
    await runtime.confirm(ref, ToolConfirmationOutcome.ProceedOnce);
    await runtime.preflight(ref);
    expect(() => runtime.execute(ref)).toThrow('preflight');
    await runtime.confirm(
      ref,
      ToolConfirmationOutcome.ProceedOnce,
      undefined,
      'preflight',
    );
    await runtime.confirm(
      ref,
      ToolConfirmationOutcome.ProceedOnce,
      undefined,
      'preflight',
    );
    await runtime.preflight(ref);
    expect((await runtime.execute(ref)).executionStatus).toBe('success');
    expect(tool.invocations[0].onConfirm).toHaveBeenCalledTimes(2);
    expect(hooks.pre).toHaveBeenCalledTimes(1);
    expect(hooks.pre.mock.calls[0][3]).toBe(hooks.post.mock.calls[0][4]);
  });

  // 【補足】フックの拒否（denied）や停止（stop）は、ユーザー確認で上書きできない（'did not request'）ことを確認。
  it.each(['denied', 'stop'])(
    'cannot confirm away a preflight %s',
    async (blockType) => {
      hooks.pre.mockResolvedValue({ shouldProceed: false, blockType });
      const ref = await prepare();
      await runtime.preflight(ref);
      await expect(
        runtime.confirm(
          ref,
          ToolConfirmationOutcome.ProceedOnce,
          undefined,
          'preflight',
        ),
      ).rejects.toThrow('did not request');
      expect(() => runtime.execute(ref)).toThrow('preflight');
      expect(tool.invocations[0].execute).not.toHaveBeenCalled();
    },
  );

  // 【補足】confirm の onConfirm コールバックが完了するまで preflight（フック実行）は待たされること、
  // その間に矛盾する確認（ProceedAlways）が来ても 'already decided' で拒否されることを確認。
  it('waits for permission callback before preflight and rejects contradictory confirmation', async () => {
    const gate = deferred<void>();
    tool.setup = (invocation) =>
      invocation.onConfirm.mockReturnValue(gate.promise);
    const ref = await prepare();
    const confirming = runtime.confirm(
      ref,
      ToolConfirmationOutcome.ProceedOnce,
    );
    const flight = runtime.preflight(ref);
    await vi.waitFor(() =>
      expect(tool.invocations[0].onConfirm).toHaveBeenCalledTimes(1),
    );
    expect(hooks.pre).not.toHaveBeenCalled();
    await expect(
      runtime.confirm(ref, ToolConfirmationOutcome.ProceedAlways),
    ).rejects.toThrow('already decided');
    gate.resolve();
    await confirming;
    await flight;
    await runtime.execute(ref);
  });

  // 【補足】確認時にユーザーが引数を編集（updatedInput）した場合、そのインボケーションは使えなくなり
  // （'new preparation' が必要）、新しい引数での prepare が並行で 2 回来ても置き換え用のインボケーションは
  // 1 つだけ作られることを確認。古い参照の execute は 'cancelled'、新しい参照で実行できる。
  it('invalidates modified arguments and permits exactly one replacement build', async () => {
    const ref = await prepare();
    await expect(
      runtime.confirm(ref, ToolConfirmationOutcome.ProceedOnce, {
        updatedInput: { value: 'changed' },
      }),
    ).rejects.toThrow('new preparation');
    const [a, b] = await Promise.all([
      runtime.prepare(identity, tool.name, { value: 'changed' }),
      runtime.prepare(identity, tool.name, { value: 'changed' }),
    ]);
    expect(a.invocationId).not.toBe(ref.invocationId);
    expect(a).toEqual(b);
    expect(() => runtime.execute(ref)).toThrow('cancelled');
    expect(tool.invocations[0].onConfirm).not.toHaveBeenCalled();
    expect(tool.invocations[0].execute).not.toHaveBeenCalled();
    await runtime.preflight(reference(a));
    await runtime.execute(reference(a));
    expect(tool.invocations[1].execute).toHaveBeenCalledTimes(1);
  });

  // 【補足】準備後にインボケーションの params が（何らかの理由で）書き換えられたら、ダイジェスト不一致として
  // 'parameters changed' で実行を拒否し、副作用を起こさないことを確認。
  it('rejects parameters mutated after prepare before any side effect', async () => {
    const ref = await prepare();
    await runtime.preflight(ref);
    tool.invocations[0].params.value = 'modified';
    expect(() => runtime.execute(ref)).toThrow('parameters changed');
    expect(tool.invocations[0].execute).not.toHaveBeenCalled();
  });

  it.each([
    // 【補足】参照の 7 項目それぞれを偽造した場合に、cancel/status/execute/findStatus がすべて拒否すること、
    // 正規のインボケーションには影響しない（キャンセル要求が立たない）ことを確認。
    // invocationId だけは「該当なし」（undefined）として扱われ、それ以外は identity 不一致の例外になる。
    'sessionId',
    'promptId',
    'callId',
    'invocationId',
    'capabilityDigest',
    'policyRevision',
    'argsDigest',
  ] as const)(
    'rejects a forged %s for cancel/status/execute',
    async (field) => {
      const ref = await prepare();
      const forged = { ...ref, [field]: 'forged' };
      expect(() => runtime.cancel(forged)).toThrow('identity');
      expect(() => runtime.status(forged)).toThrow('identity');
      expect(() => runtime.execute(forged)).toThrow('identity');
      if (field === 'invocationId') {
        expect(runtime.findStatus(forged)).toBeUndefined();
      } else {
        expect(() => runtime.findStatus(forged)).toThrow('identity');
      }
      expect(runtime.status(ref).cancelRequested).toBe(false);
    },
  );

  // 【補足】ポリシー改訂（revision）が変わったら未実行のインボケーションは 'capability changed' で拒否するが、
  // すでに完了した結果の再取得は引き続き成功することを確認。
  it('rejects stale policy for new execution but preserves a completed result', async () => {
    const first = await prepare();
    await runtime.preflight(first);
    await runtime.execute(first);
    const second = reference(
      await runtime.prepare(
        { ...identity, callId: 'call-2' },
        tool.name,
        input,
      ),
    );
    await runtime.preflight(second);
    revision = 'generation-2';
    expect(() => runtime.execute(second)).toThrow('capability changed');
    expect((await runtime.execute(first)).executionStatus).toBe('success');
    expect(runtime.status(first).result?.executionStatus).toBe('success');
  });

  // 【補足】同じ execute 要求が並行して 2 回届いても（ネットワーク再送など）、また応答を失った後のリトライでも、
  // ツール本体の実行は 1 回だけで、全員が同じ結果を受け取ることを確認。さらに呼び出し側が受け取った結果を
  // 書き換えても、ランタイム内部の保存値は変わらない（コピーを返している）ことも確認する。
  it('executes at most once across concurrent delivery and a retry after a lost response', async () => {
    const gate = deferred<ToolResult>();
    tool.setup = (invocation) =>
      invocation.execute.mockReturnValue(gate.promise);
    const ref = await prepare();
    await runtime.preflight(ref);
    const first = runtime.execute(ref);
    const duplicate = runtime.execute(ref);
    expect(tool.invocations[0].execute).toHaveBeenCalledTimes(1);
    expect(runtime.status(ref).state).toBe('executing');
    gate.resolve(rawResult);
    const [a, b] = await Promise.all([first, duplicate]);
    expect(a).toEqual(b);
    a.result!.llmContent = 'modified client copy';
    expect((await runtime.execute(ref)).result?.llmContent).toBe('done');
    expect(runtime.status(ref).result?.result?.llmContent).toBe('done');
    expect(tool.invocations[0].execute).toHaveBeenCalledTimes(1);
  });

  // 【補足】ツール実行自体は成功したのに PostToolUse フックが停止を返したり例外を投げたりした場合でも、
  // 結果は success のまま（副作用は実際に起きているので失敗扱いにしない）で、postHook に情報を記録し、
  // 失敗フックは呼ばないことを確認。
  it('does not turn a successful side effect into a failure when a post hook stops or fails', async () => {
    hooks.post
      .mockResolvedValueOnce({ shouldStop: true, stopReason: 'policy stop' })
      .mockRejectedValueOnce(new Error('hook failed'));
    const first = await prepare();
    await runtime.preflight(first);
    expect(await runtime.execute(first)).toMatchObject({
      executionStatus: 'success',
      postHook: { shouldStop: true },
    });
    const second = reference(
      await runtime.prepare(
        { ...identity, callId: 'call-2' },
        tool.name,
        input,
      ),
    );
    await runtime.preflight(second);
    expect(await runtime.execute(second)).toMatchObject({
      executionStatus: 'success',
      postHook: { hookError: 'hook failed' },
    });
    expect(hooks.failure).not.toHaveBeenCalled();
  });

  // 【補足】ツール結果に error がある場合は 'error' として 1 回だけ失敗フックを呼ぶこと、
  // 結果からモデル制御用フィールド（modelOverride, terminateTurn）を取り除くことを確認。
  // ランタイム側のツールが親（Harness）のモデル選択やターン終了を勝手に操作できないようにするため。
  it('records failure once and drops model control fields from workspace output', async () => {
    tool.setup = (invocation) =>
      invocation.execute.mockResolvedValue({
        ...rawResult,
        modelOverride: 'foreign-model',
        terminateTurn: true,
        persistedOutputFiles: [],
        resultFilePaths: ['/scratch/output'],
        error: { message: 'write failed' },
      });
    const ref = await prepare();
    await runtime.preflight(ref);
    const result = await runtime.execute(ref);
    expect(result.executionStatus).toBe('error');
    expect(result.result).toMatchObject({
      persistedOutputFiles: [],
      resultFilePaths: ['/scratch/output'],
    });
    expect(result.result).not.toHaveProperty('modelOverride');
    expect(result.result).not.toHaveProperty('terminateTurn');
    await runtime.execute(ref);
    expect(hooks.failure).toHaveBeenCalledTimes(1);
    expect(hooks.post).not.toHaveBeenCalled();
  });

  // 【補足】進捗（progress）更新の扱い。大きすぎる進捗（1MiB）は破棄され、取得できない範囲があることを
  // progressGap: true で知らせること、最終結果は保持されることを確認。status の第 2 引数は
  // 「どの seq まで受け取ったか」のカーソルで、負の値は 'cursor' エラーになる。
  it('reports progress gaps and keeps the final result after dropping oversized progress', async () => {
    tool.setup = (invocation) =>
      invocation.execute.mockImplementation(async (_signal, update) => {
        update!('first');
        update!('x'.repeat(1024 * 1024));
        update!('last');
        return rawResult;
      });
    const ref = await prepare();
    await runtime.preflight(ref);
    await runtime.execute(ref);
    expect(runtime.status(ref)).toMatchObject({
      state: 'settled',
      lastSeq: 3,
      firstAvailableSeq: 3,
      progressGap: true,
      progress: [{ seq: 3, output: 'last' }],
    });
    expect(runtime.status(ref, 2).progressGap).toBe(false);
    expect(() => runtime.status(ref, -1)).toThrow('cursor');
  });

  // 【補足】cancel() は「キャンセル要求を受け付けた」（cancel_requested）という応答をすぐ返すが、
  // 実行自体の決着とは別物であることを確認。AbortSignal は中断状態になるが、ツールが実際に戻るまで
  // dispose() は完了しない。戻った結果は 'cancelled' となり、失敗フックが 1 回呼ばれる。
  it('separates a cancel acknowledgment from underlying execution settlement and shutdown', async () => {
    const gate = deferred<ToolResult>();
    tool.setup = (invocation) =>
      invocation.execute.mockReturnValue(gate.promise);
    const ref = await prepare();
    await runtime.preflight(ref);
    const executing = runtime.execute(ref);
    expect(runtime.cancel(ref)).toMatchObject({
      state: 'cancel_requested',
      cancelRequested: true,
    });
    expect(runtime.hasActiveWork()).toBe(true);
    let disposed = false;
    const disposal = runtime.dispose().then(() => {
      disposed = true;
    });
    await Promise.resolve();
    expect(disposed).toBe(false);
    expect(tool.invocations[0].execute.mock.calls[0][0].aborted).toBe(true);
    gate.resolve({ ...rawResult, error: { message: 'cancelled' } });
    expect((await executing).executionStatus).toBe('cancelled');
    await disposal;
    expect(disposed).toBe(true);
    expect(hooks.failure).toHaveBeenCalledTimes(1);
  });

  // 【補足】キャンセル要求後でも、実行中の書き込みが実際に成功したなら結果は 'success'。
  // 起きた副作用を「キャンセルされた」と偽らないことを確認（cancelRequested フラグは立つ）。
  it('does not fabricate cancellation when an already running write actually succeeds', async () => {
    const gate = deferred<ToolResult>();
    tool.setup = (invocation) =>
      invocation.execute.mockReturnValue(gate.promise);
    const ref = await prepare();
    await runtime.preflight(ref);
    const executing = runtime.execute(ref);
    runtime.cancel(ref);
    gate.resolve(rawResult);
    expect((await executing).executionStatus).toBe('success');
    expect(runtime.status(ref)).toMatchObject({
      state: 'settled',
      cancelRequested: true,
    });
  });

  // 【補足】以下 3 つは Shell ツールの結果表示（returnDisplay が type: 'shell_result'）を使った分類テスト。
  // Shell の outcome が 'cancelled' なら、error が無くても cancelled として扱い、失敗フックを呼ぶことを確認。
  it('preserves an explicit Shell cancellation even when the tool has no error', async () => {
    const gate = deferred<ToolResult>();
    tool.setup = (invocation) =>
      invocation.execute.mockReturnValue(gate.promise);
    const ref = await prepare();
    await runtime.preflight(ref);
    const executing = runtime.execute(ref);
    runtime.cancel(ref);
    gate.resolve({
      llmContent: 'Command cancelled by user.',
      returnDisplay: {
        type: 'shell_result',
        version: 1,
        text: 'Command cancelled by user.',
        output: '',
        directory: '/scratch',
        exitCode: null,
        signal: 15,
        pid: 123,
        error: null,
        outcome: 'cancelled',
        notices: [],
        truncated: false,
        outputFiles: [],
      },
    });
    expect((await executing).executionStatus).toBe('cancelled');
    expect(hooks.failure).toHaveBeenCalledTimes(1);
    expect(hooks.post).not.toHaveBeenCalled();
  });

  // 【補足】キャンセル要求を出していなくても、Shell 結果自身が outcome: 'cancelled'（シグナル 15 で終了など）なら
  // error より cancelled を優先する。失敗フックの第 6 引数（中断されたか）が true になることも確認。
  it('preserves an explicit Shell cancellation when the tool also has an error', async () => {
    const gate = deferred<ToolResult>();
    tool.setup = (invocation) =>
      invocation.execute.mockReturnValue(gate.promise);
    const ref = await prepare();
    await runtime.preflight(ref);
    const executing = runtime.execute(ref);
    gate.resolve({
      llmContent: 'Command failed and was cancelled.',
      error: {
        message: 'process terminated with signal',
        type: ToolErrorType.EXECUTION_FAILED,
      },
      returnDisplay: {
        type: 'shell_result',
        version: 1,
        text: 'Command failed and was cancelled.',
        output: '',
        directory: '/scratch',
        exitCode: null,
        signal: 15,
        pid: 123,
        error: 'signal 15 (SIGTERM) received',
        outcome: 'cancelled',
        notices: [],
        truncated: false,
        outputFiles: [],
      },
    });
    const settled = await executing;
    expect(runtime.status(ref)).toMatchObject({
      state: 'settled',
      cancelRequested: false,
    });
    expect(settled.executionStatus).toBe('cancelled');
    expect(hooks.failure).toHaveBeenCalledTimes(1);
    expect(hooks.failure).toHaveBeenCalledWith(
      undefined,
      'test-tool-use-id',
      'fixture_write',
      { value: 'original' },
      'process terminated with signal',
      true,
      'default',
      undefined,
      'call-1',
      undefined,
      undefined,
    );
    expect(hooks.post).not.toHaveBeenCalled();
  });

  // 【補足】タイムアウト（outcome: 'timed_out'）はキャンセルではなく error として分類し、
  // 失敗フックの中断フラグは false になることを確認。
  it('classifies a timed-out Shell result carrying an error as error, not cancelled', async () => {
    const gate = deferred<ToolResult>();
    tool.setup = (invocation) =>
      invocation.execute.mockReturnValue(gate.promise);
    const ref = await prepare();
    await runtime.preflight(ref);
    const executing = runtime.execute(ref);
    gate.resolve({
      llmContent: 'Command timed out.',
      error: {
        message: 'command exceeded its timeout',
        type: ToolErrorType.EXECUTION_TIMEOUT,
      },
      returnDisplay: {
        type: 'shell_result',
        version: 1,
        text: 'Command timed out.',
        output: '',
        directory: '/scratch',
        exitCode: null,
        signal: null,
        pid: 123,
        error: 'command exceeded its timeout',
        outcome: 'timed_out',
        notices: [],
        truncated: false,
        outputFiles: [],
      },
    });
    const settled = await executing;
    expect(runtime.status(ref)).toMatchObject({
      state: 'settled',
      cancelRequested: false,
    });
    expect(settled.executionStatus).toBe('error');
    expect(hooks.failure).toHaveBeenCalledTimes(1);
    expect(hooks.failure).toHaveBeenCalledWith(
      undefined,
      'test-tool-use-id',
      'fixture_write',
      { value: 'original' },
      'command exceeded its timeout',
      false,
      'default',
      undefined,
      'call-1',
      undefined,
      undefined,
    );
    expect(hooks.post).not.toHaveBeenCalled();
  });

  // 【補足】releasePrepared() は未実行の準備済みインボケーションをキャンセル扱い（not_started）で決着させるが、
  // 完了済みの結果（証跡）は変えないことを確認。
  it('releases prepared work without changing completed invocation evidence', async () => {
    const completed = await prepare();
    await runtime.preflight(completed);
    await runtime.execute(completed);
    const prepared = await prepare(input, { ...identity, callId: 'prepared' });
    await runtime.releasePrepared();
    expect(runtime.hasActiveWork()).toBe(false);
    expect(runtime.status(completed)).toMatchObject({
      state: 'settled',
      cancelRequested: false,
      result: { executionStatus: 'success' },
    });
    expect(runtime.status(prepared)).toMatchObject({
      state: 'settled',
      cancelRequested: true,
      result: { executionStatus: 'not_started' },
    });
    expect(tool.invocations[1].execute).not.toHaveBeenCalled();
  });

  // 【補足】以下 3 つは releasePrepared() が「まだ終わっていない処理」を勝手に打ち切らないことの確認。
  // 実行中のインボケーションがあれば 'unfinished execution' で拒否し、実行中の状態も変えない。
  it('refuses to release an executing invocation without cancelling it', async () => {
    const gate = deferred<ToolResult>();
    tool.setup = (invocation) =>
      invocation.execute.mockReturnValue(gate.promise);
    const ref = await prepare();
    await runtime.preflight(ref);
    const executing = runtime.execute(ref);
    await expect(runtime.releasePrepared()).rejects.toThrow(
      'unfinished execution',
    );
    expect(runtime.status(ref)).toMatchObject({
      state: 'executing',
      cancelRequested: false,
    });
    gate.resolve(rawResult);
    await executing;
    await runtime.releasePrepared();
  });

  // 【補足】ターン開始時のスナップショット（共有履歴の prepareTurn）待ちの間も解放を拒否する。
  // `begin.catch(() => {})` は未処理の Promise 拒否（unhandled rejection）警告を防ぐためのもの。
  it('refuses to release while a turn snapshot is pending', async () => {
    const gate = deferred<void>();
    useSharedHistory({
      prepareTurn: () => gate.promise,
      execute: (operation) => operation(),
    });
    const begin = runtime.beginTurn(identity);
    begin.catch(() => {});
    await vi.waitFor(() => expect(runtime.hasActiveWork()).toBe(true));
    await expect(runtime.releasePrepared()).rejects.toThrow(
      'unfinished execution',
    );
    gate.resolve();
    await begin;
    await runtime.releasePrepared();
  });

  // 【補足】prepare の処理中（既定権限の取得待ち）も解放を拒否する。
  it('refuses to release while a preparation is in flight', async () => {
    const gate = deferred<'ask'>();
    tool.setup = (invocation) =>
      invocation.getDefaultPermission.mockReturnValue(gate.promise);
    await runtime.beginTurn(identity);
    const preparing = runtime.prepare(identity, tool.name, input);
    preparing.catch(() => {});
    await vi.waitFor(() => expect(tool.invocations).toHaveLength(1));
    await expect(runtime.releasePrepared()).rejects.toThrow(
      'unfinished execution',
    );
    gate.resolve('ask');
    await preparing;
    await runtime.releasePrepared();
  });

  // 【補足】onConfirm 実行中にキャンセルされた場合、onConfirm が戻るまで決着させない（hasActiveWork が true）。
  // 戻った後に not_started で決着し、ツールは実行されないことを確認。
  it('keeps a prepared cancellation un-settled until its confirmation callback returns', async () => {
    const gate = deferred<void>();
    tool.setup = (invocation) =>
      invocation.onConfirm.mockReturnValue(gate.promise);
    const ref = await prepare();
    const confirming = runtime.confirm(
      ref,
      ToolConfirmationOutcome.ProceedOnce,
    );
    const rejection = confirming.catch((error: unknown) => error);
    await vi.waitFor(() =>
      expect(tool.invocations[0].onConfirm).toHaveBeenCalledTimes(1),
    );
    expect(runtime.cancel(ref).state).toBe('cancel_requested');
    expect(runtime.hasActiveWork()).toBe(true);
    gate.resolve();
    expect(await rejection).toMatchObject({
      message: expect.stringContaining('cancelled'),
    });
    await vi.waitFor(() => expect(runtime.status(ref).state).toBe('settled'));
    expect(runtime.status(ref).result?.executionStatus).toBe('not_started');
    expect(tool.invocations[0].execute).not.toHaveBeenCalled();
  });

  // 【補足】ユーザーが「キャンセル」を選んだ確認が再送されても onConfirm は 1 回だけで、ツールは実行されない。
  it('replays cancel confirmation idempotently and never runs the tool', async () => {
    const ref = await prepare();
    await runtime.confirm(ref, ToolConfirmationOutcome.Cancel);
    await runtime.confirm(ref, ToolConfirmationOutcome.Cancel);
    await vi.waitFor(() => expect(runtime.status(ref).state).toBe('settled'));
    expect(tool.invocations[0].onConfirm).toHaveBeenCalledTimes(1);
    expect(tool.invocations[0].execute).not.toHaveBeenCalled();
  });

  // 【補足】スナップショット作成中やキュー中の prepare がある間は、別のターンへ切り替えられないことを確認。
  it('does not switch turns around queued preparations or pending snapshots', async () => {
    const gate = deferred<void>();
    snapshot.mockReturnValue(gate.promise);
    const starting = runtime.beginTurn(identity);
    expect(() => runtime.beginTurn({ ...identity, promptId: 'other' })).toThrow(
      'unfinished',
    );
    expect(runtime.hasActiveWork()).toBe(true);
    gate.resolve();
    await starting;
    const pending = runtime.prepare(identity, tool.name, input);
    expect(() => runtime.beginTurn({ ...identity, promptId: 'other' })).toThrow(
      'unfinished',
    );
    await pending;
  });

  // 【補足】seal() は新規受付を即座に締め切る（以後の beginTurn は 'closed'）。まだ ID を返していない
  // 進行中の build があれば、dispose() はその完了を待ってから終わり、その prepare は 'closed' で拒否されて
  // ツールは実行されないことを確認。
  it('seals admission immediately and waits for a build that has not yet returned an id', async () => {
    const gate = deferred<'ask'>();
    tool.setup = (invocation) =>
      invocation.getDefaultPermission.mockReturnValue(gate.promise);
    await runtime.beginTurn(identity);
    const preparing = runtime.prepare(identity, tool.name, input);
    const rejection = preparing.catch((error: unknown) => error);
    await vi.waitFor(() => expect(tool.invocations).toHaveLength(1));
    runtime.seal();
    expect(() => runtime.beginTurn(identity)).toThrow('closed');
    let disposed = false;
    const disposal = runtime.dispose().then(() => {
      disposed = true;
    });
    await Promise.resolve();
    expect(disposed).toBe(false);
    gate.resolve('ask');
    expect(await rejection).toMatchObject({
      message: expect.stringContaining('closed'),
    });
    await disposal;
    expect(tool.invocations[0].execute).not.toHaveBeenCalled();
  });
});
