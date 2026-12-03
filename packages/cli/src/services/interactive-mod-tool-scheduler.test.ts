/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */
import { AsyncResource } from 'node:async_hooks';
import {
  runWithHookExecutionOwner,
  getHookExecutionOwner,
} from '@qwen-code/qwen-code-core/hooks/hook-execution-context.js';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { MockTool } from '@qwen-code/qwen-code-core';
import type {
  Config,
  CompletedToolCall,
  ToolCallRequestInfo,
} from '@qwen-code/qwen-code-core';
import type { ModToolCall } from '@qwen-code/qwen-code-core/mods/tool-events.js';
import {
  InteractiveModToolScheduler,
  type InteractiveCompletedToolCall,
} from './interactive-mod-tool-scheduler.js';

// 【補足】このファイルの役割: InteractiveModToolScheduler（./interactive-mod-tool-scheduler.ts）の単体テスト。
// このスケジューラは core の CoreToolScheduler（ツールの実行・承認・キャンセルを管理）を包み、Mod の
// tool.call ミドルウェアがあるときだけ、LLM が要求したツール呼び出し（論理的な呼び出し）を Mod に通す。
// Mod は next() を呼ぶたびに本物のツールを 1 回実行（native attempt＝実試行）でき、結果を書き換えたり、
// 実行せずに拒否（deny）・合成結果（synthetic result）を返したりできる。
// 呼び出し元: packages/cli/src/ui/hooks/useReactToolScheduler.ts、ui/opentui/live-session.ts など。
//
// 【補足】モックの方針:
// - getInteractiveModSession を差し替え、Mod セッション（起動完了 ready、ミドルウェア toolCall、
//   セッション世代の AbortSignal）を自由に設定できるようにする
// - CoreToolScheduler を偽クラスに置き換え、schedule() の呼び出しを mocks.schedule に流す。
//   第 1 引数 options は「どの CoreToolScheduler インスタンス（の設定）か」を見分けるのに使う
//   （実試行ごとに使い捨てのインスタンスが作られることの検証に使う）
// importOriginal で本物のモジュールを読み、CoreToolScheduler 以外はそのまま使う（部分モック）。

const mocks = vi.hoisted(() => ({ session: vi.fn(), schedule: vi.fn() }));
vi.mock('./interactive-mod-session.js', () => ({
  getInteractiveModSession: mocks.session,
}));
vi.mock(
  '@qwen-code/qwen-code-core/core/coreToolScheduler.js',
  async (importOriginal) => {
    const actual =
      await importOriginal<
        typeof import('@qwen-code/qwen-code-core/core/coreToolScheduler.js')
      >();
    return {
      ...actual,
      CoreToolScheduler: class {
        constructor(private readonly options: Record<string, unknown>) {}
        schedule(
          request: ToolCallRequestInfo,
          signal: AbortSignal,
          view: unknown,
        ) {
          return mocks.schedule(this.options, request, signal, view);
        }
      },
    };
  },
);

// 【補足】外から resolve/reject できる Promise を作るヘルパー（Java の CompletableFuture に近い）。
// 「起動完了」「実ツールの完了」「Mod の後処理完了」などのタイミングをテスト側で制御するのに使う。
function deferred() {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<void>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}

// 【補足】テストの共通準備。middleware は Mod の tool.call ミドルウェア（無ければ Mod を通さない）、
// ready は Mod セッションの起動完了を表す Promise。戻り値の各モック:
// - complete: 論理的な呼び出しがすべて完了したときのコールバック（モデルへ結果を返す続きの処理）
// - update: 表示用のツール呼び出し一覧の更新コールバック
// - observe: 実試行 1 回ごとの観察コールバック（interactive-mod-tool-observer.ts の役割）
// - finish: 偽の CoreToolScheduler で、渡されたリクエストを「成功（output = file_path）」として完了させる関数
function setup(middleware?: ModToolCall, ready = Promise.resolve()) {
  const generation = new AbortController();
  mocks.session.mockReturnValue({
    ready,
    toolCall: () => middleware,
    captureToolSignal: () => generation.signal,
  });
  const config = {
    getHookSystem: () => undefined,
    getSessionId: () => 'session',
    getToolRegistry: () => ({
      getTool: () => ({}),
      getAllToolNames: () => ['read_file'],
    }),
  } as unknown as Config;
  const complete = vi.fn(async (_calls: InteractiveCompletedToolCall[]) => {});
  const update = vi.fn();
  const observe = vi.fn(async (_call: CompletedToolCall) => {});
  const scheduler = new InteractiveModToolScheduler({
    config,
    getPreferredEditor: () => undefined,
    onEditorClose: () => {},
    onAllToolCallsComplete: complete,
    onToolCallsUpdate: update,
    onNativeAttempt: observe,
  });
  const request: ToolCallRequestInfo = {
    callId: 'call',
    name: 'read_file',
    args: { file_path: 'A' },
    isClientInitiated: false,
    prompt_id: 'turn',
  };
  const tool = new MockTool({
    name: 'read_file',
    execute: async () => ({ llmContent: 'native', returnDisplay: 'native' }),
  });
  const finish = (
    options: {
      onAllToolCallsComplete: (calls: CompletedToolCall[]) => Promise<void>;
    },
    native: ToolCallRequestInfo,
  ) =>
    options.onAllToolCallsComplete([
      {
        status: 'success',
        tool,
        invocation: tool.build(native.args),
        request: native,
        response: {
          callId: native.callId,
          responseParts: [
            {
              functionResponse: {
                id: native.callId,
                name: native.name,
                response: { output: native.args['file_path'] },
              },
            },
          ],
          resultDisplay: undefined,
          error: undefined,
          errorType: undefined,
          executionStatus: 'success',
        },
      },
    ]);
  mocks.schedule.mockImplementation(async (options, native) =>
    finish(options, native),
  );
  return {
    config,
    scheduler,
    complete,
    update,
    observe,
    request,
    generation,
    finish,
  };
}
const signal = () => new AbortController().signal;
// 【補足】next() の第 3 引数として渡す検査関数。実試行の判定（verdict）をそのまま通すだけのもの。
// 型は「ModToolCall の第 2 引数（next）の第 3 引数」を Parameters<> で取り出している（型の再利用）。
const check: Parameters<Parameters<ModToolCall>[1]>[2] = async (
  _input,
  verdict,
) => verdict;
beforeEach(() => vi.resetAllMocks());

describe('interactive Mod logical scheduler', () => {
  // 【補足】Mod が実ツールを呼ばずに拒否（deny）または合成結果を返した場合、本物のスケジューラは呼ばれず、
  // 観察も行われない。完了通知は 1 回で、実行されていないので executionStatus は 'not_started'、
  // tool / invocation（実ツールの実体）を勝手に作らないこと。
  it.each([false, true])(
    'settles synthetic/deny without inventing invocation (deny=%s)',
    async (deny) => {
      const test = setup(async () =>
        deny ? { deny: 'blocked' } : { result: { output: 'synthetic' } },
      );
      await test.scheduler.schedule(test.request, signal());
      expect(mocks.schedule).not.toHaveBeenCalled();
      expect(test.observe).not.toHaveBeenCalled();
      expect(test.complete).toHaveBeenCalledOnce();
      const [call] = test.complete.mock.calls[0][0];
      expect(call.status).toBe(deny ? 'error' : 'success');
      expect(call.response.executionStatus).toBe('not_started');
      expect(call.tool).toBeUndefined();
      expect(call.invocation).toBeUndefined();
    },
  );
  // 【補足】完了通知（complete）が出るまでに、次の 3 段階をすべて待つこと:
  // 1. Mod セッションの起動完了（ready）まで実ツールを始めない
  // 2. 実ツールが完了したら観察（observe）するが、まだ complete しない（表示は 'scheduled' のまま）
  // 3. Mod のミドルウェアが next() の後の処理を終えて戻った（unwind）ところで、初めて complete する
  it('waits for ready, real completion and Mod unwind', async () => {
    const startup = deferred();
    const native = deferred();
    const unwind = deferred();
    const test = setup(async (input, next, active) => {
      const result = await next(input, active, check);
      await unwind.promise;
      return result;
    }, startup.promise);
    mocks.schedule.mockImplementation(async (options, request) => {
      void native.promise.then(() => test.finish(options, request));
    });
    const run = test.scheduler.schedule(test.request, signal());
    await Promise.resolve();
    expect(mocks.schedule).not.toHaveBeenCalled();
    startup.resolve();
    await vi.waitFor(() => expect(mocks.schedule).toHaveBeenCalledOnce());
    expect(test.complete).not.toHaveBeenCalled();
    native.resolve();
    await vi.waitFor(() => expect(test.observe).toHaveBeenCalledOnce());
    expect(test.complete).not.toHaveBeenCalled();
    expect(test.update.mock.lastCall?.[0][0].status).toBe('scheduled');
    unwind.resolve();
    await run;
    expect(test.complete).toHaveBeenCalledOnce();
  });
  // 【補足】Mod が next() を 2 回呼んで（A と B）1 回目の結果を採用した場合でも、実試行は 2 回とも観察する
  // （B のファイル書き込み等の副作用は実際に起きているため）。実試行ごとに別の CoreToolScheduler を使い、
  // モデルに返す結果は Mod が選んだ A になる。
  it('observes every attempt even when selecting an earlier result', async () => {
    const test = setup(async (input, next, active) => {
      const first = await next(input, active, check);
      await next({ ...input, file_path: 'B' }, active, check);
      return first;
    });
    await test.scheduler.schedule(test.request, signal());
    expect(mocks.schedule).toHaveBeenCalledTimes(2);
    expect(mocks.schedule.mock.calls[0][0]).not.toBe(
      mocks.schedule.mock.calls[1][0],
    );
    expect(
      test.observe.mock.calls.map(([call]) => call.request.args['file_path']),
    ).toEqual(['A', 'B']);
    expect(test.complete).toHaveBeenCalledOnce();
    expect(
      test.complete.mock.calls[0][0][0].response.responseParts[0]
        .functionResponse?.response,
    ).toEqual({ output: 'A' });
  });
  // 【補足】Mod セッションの起動待ちの間にターンが中断（abort）されるか、起動に失敗（reject）した場合、
  // 実ツールは呼ばずに、それぞれ 'cancelled' / 'error' として完了させる（UI が待ちっぱなしにならないように）。
  it.each(['abort', 'reject'])(
    'settles pending startup on %s',
    async (kind) => {
      const startup = deferred();
      const test = setup(async () => ({ result: {} }), startup.promise);
      const controller = new AbortController();
      const run = test.scheduler.schedule(test.request, controller.signal);
      await Promise.resolve();
      if (kind === 'abort') controller.abort();
      else startup.reject(new Error('startup failed'));
      await run;
      expect(mocks.schedule).not.toHaveBeenCalled();
      expect(test.complete).toHaveBeenCalledOnce();
      expect(test.complete.mock.calls[0][0][0].status).toBe(
        kind === 'abort' ? 'cancelled' : 'error',
      );
    },
  );
  // 【補足】Mod のミドルウェアは 1 件ずつ順番に処理される。1 件目の処理中に待ち行列に入った 2 件目が
  // キャンセルされたら、2 件目のミドルウェアは起動せずに 'cancelled' として片付けること。
  it('drains a queued cancellation without starting its middleware', async () => {
    const unwind = deferred();
    let count = 0;
    const test = setup(async () => {
      if (++count === 1) await unwind.promise;
      return { result: {} };
    });
    const first = test.scheduler.schedule(test.request, signal());
    await vi.waitFor(() => expect(count).toBe(1));
    const controller = new AbortController();
    const second = test.scheduler.schedule(
      { ...test.request, callId: 'second' },
      controller.signal,
    );
    controller.abort();
    unwind.resolve();
    await Promise.all([first, second]);
    expect(count).toBe(1);
    expect(test.complete).toHaveBeenCalledTimes(2);
    expect(test.complete.mock.calls[1][0][0].status).toBe('cancelled');
  });

  // 【補足】ミドルウェア側で順番待ちの行列（toolQueue）を作っている Mod の場合。1 件目の実試行がいつまでも
  // 終わらないまま、そのターンが中断され、実試行も放棄（abandoned シグナル）されたとき:
  // - 放棄された実試行の完了を待たずに行列を解放し、2 件目（callId: 'second'）が先に完了できること
  // - 放棄された 1 件目が後から終わっても、完了通知や観察は行わないこと
  // - 最終的に表示一覧は空になること
  // これが無いと、止まった 1 件目のせいで後続のツール呼び出しがすべて詰まってしまう。
  it('releases the middleware queue before an abandoned native attempt returns', async () => {
    const unwind = deferred();
    const started = deferred();
    const firstTurn = new AbortController();
    const abandoned = new AbortController();
    let toolQueue = Promise.resolve();
    const test = setup((input, next, active) => {
      const task = toolQueue.then(() => next(input, active, check));
      toolQueue = task.then(
        () => {},
        () => {},
      );
      return task;
    });
    let lateCompletion: Promise<void> | undefined;
    mocks.schedule.mockImplementation(async (options, request) => {
      if (request.callId === 'call') {
        lateCompletion = unwind.promise.then(() =>
          test.finish(options, request),
        );
        started.resolve();
        return;
      }
      await test.finish(options, request);
    });
    const first = test.scheduler.schedule(
      test.request,
      firstTurn.signal,
      undefined,
      abandoned.signal,
    );
    await started.promise;
    const second = test.scheduler.schedule(
      { ...test.request, callId: 'second', args: { file_path: 'B' } },
      signal(),
    );
    try {
      firstTurn.abort();
      abandoned.abort();
      await vi.waitFor(() =>
        expect(test.complete).toHaveBeenCalledExactlyOnceWith([
          expect.objectContaining({
            status: 'success',
            request: expect.objectContaining({ callId: 'second' }),
          }),
        ]),
      );
      await Promise.all([first, second]);
    } finally {
      unwind.resolve();
    }
    await lateCompletion;
    expect(test.complete).toHaveBeenCalledOnce();
    expect(test.observe).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        request: expect.objectContaining({ callId: 'second' }),
      }),
    );
    expect(test.update.mock.lastCall?.[0]).toEqual([]);
  });

  // 【補足】Mod セッションの世代（generation）が中断された場合（例: Mod の再読み込みでセッションが置き換わる）:
  // - 表示一覧はすぐに空にする
  // - ただし実行中の実ツールの後始末（drained）が終わるまでは schedule() を終わらせない
  // - 終わったら世代の中断理由で reject し、新しいセッションには完了通知も観察も届けない
  it('waits for old native cleanup but never delivers to a replacement session', async () => {
    const drained = deferred();
    const test = setup(async (input, next, active) =>
      next(input, active, check),
    );
    mocks.schedule.mockImplementation(async (options, request, active) => {
      active.addEventListener(
        'abort',
        () => {
          void drained.promise.then(() => test.finish(options, request));
        },
        { once: true },
      );
    });
    const run = test.scheduler.schedule(test.request, signal());
    await vi.waitFor(() => expect(mocks.schedule).toHaveBeenCalledOnce());
    test.generation.abort();
    expect(test.update.mock.lastCall?.[0]).toEqual([]);
    let finished = false;
    const rejected = run.catch((error: unknown) => {
      finished = true;
      return error;
    });
    await Promise.resolve();
    expect(finished).toBe(false);
    drained.resolve();
    expect(await rejected).toBe(test.generation.signal.reason);
    expect(test.complete).not.toHaveBeenCalled();
    expect(test.observe).not.toHaveBeenCalled();
  });
  // 【補足】フックの実行主体（hook execution owner。どのランタイム/セッション/エージェントのフックか）は
  // AsyncLocalStorage のような非同期コンテキストで受け渡される。Mod のミドルウェアがワーカー側の
  // AsyncResource のスコープ（別の非同期コンテキスト）に移ってから next() を呼んでも、実ツールを動かす
  // 境界では、schedule() 呼び出し時に捕捉した owner に入り直していること（フックが正しい主体で動くため）。
  it('re-enters the captured hook owner at the native boundary after a worker-context hop', async () => {
    const hostOperation = new AsyncResource('Mod worker host operation');
    const owner = Object.freeze({
      runtimeId: 'runtime',
      sessionId: 'session',
      agentId: null,
    });
    const test = setup((input, next, active) =>
      hostOperation.runInAsyncScope(() => next(input, active, check)),
    );
    vi.spyOn(test.config, 'getHookSystem').mockReturnValue({
      runtimeId: 'runtime',
    } as ReturnType<Config['getHookSystem']>);
    const seen: unknown[] = [];
    mocks.schedule.mockImplementation(async (options, request) => {
      seen.push(getHookExecutionOwner());
      await test.finish(options, request);
    });
    try {
      await runWithHookExecutionOwner(owner, () =>
        test.scheduler.schedule(test.request, signal()),
      );
      expect(seen).toHaveLength(1);
      expect(seen[0]).toBe(owner);
    } finally {
      hostOperation.emitDestroy();
    }
  });

  // 【補足】観察コールバック（メモリ再読込など）が失敗しても、実ツールが成功したという事実
  // （executionStatus: 'success'）は失わずにモデルへ返すこと。
  it('retains real execution facts if a physical observer fails', async () => {
    const test = setup(async (input, next, active) =>
      next(input, active, check),
    );
    test.observe.mockRejectedValue(new Error('refresh failed'));
    await test.scheduler.schedule(test.request, signal());
    expect(mocks.schedule).toHaveBeenCalledOnce();
    expect(test.complete.mock.calls[0][0][0].response.executionStatus).toBe(
      'success',
    );
  });

  // 【補足】完了通知（モデルへの続きの送信）を待つ前に表示一覧を空にすること。
  // 先に空にしないと、モデルの応答が終わるまで完了済みのツールが「実行中」のように表示され続ける。
  it('clears the display before awaiting the model continuation callback', async () => {
    const continuation = deferred();
    const test = setup(async () => ({ result: { output: 'synthetic' } }));
    test.complete.mockImplementation(async () => {
      await continuation.promise;
    });
    const run = test.scheduler.schedule(test.request, signal());
    await vi.waitFor(() => expect(test.complete).toHaveBeenCalledOnce());
    expect(test.update.mock.lastCall?.[0]).toEqual([]);
    continuation.resolve();
    await run;
  });

  // 【補足】Mod を通さない経路（ミドルウェアが無い＝コマンドだけの Mod、クライアント起点の呼び出し、
  // Mods が無効）では、従来どおり 1 つの CoreToolScheduler を共有して直接実行し、観察も行わないこと
  // （観察は通常の完了処理側で行われるため、ここで行うと二重になる）。
  it('preserves one native scheduler for command-only, client and disabled paths', async () => {
    const test = setup();
    await test.scheduler.schedule(test.request, signal());
    await test.scheduler.schedule(
      { ...test.request, isClientInitiated: true },
      signal(),
    );
    mocks.session.mockReturnValue(undefined);
    await test.scheduler.schedule(test.request, signal());
    expect(mocks.schedule).toHaveBeenCalledTimes(3);
    expect(mocks.schedule.mock.calls[0][0]).toBe(
      mocks.schedule.mock.calls[1][0],
    );
    expect(mocks.schedule.mock.calls[1][0]).toBe(
      mocks.schedule.mock.calls[2][0],
    );
    expect(test.observe).not.toHaveBeenCalled();
  });
});
