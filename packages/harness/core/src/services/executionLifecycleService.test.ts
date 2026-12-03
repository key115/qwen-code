/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import {
  ExecutionLifecycleService,
  type ExecutionHandle,
  type ExecutionResult,
} from './executionLifecycleService.js';
import {
  getCommandQueueSnapshot,
  getCommandQueueLength,
  _resetQueueForTest,
} from './messageQueueManager.js';

// 【補足】このファイルの役割: executionLifecycleService.ts の ExecutionLifecycleService の単体テスト。
// ExecutionLifecycleService は、シェルコマンドやサブエージェント等の「実行（execution）」を
// 実行 ID（pid）単位で一元管理する static クラス（Java の static メソッドだけのユーティリティに近い）。
// 主な責務:
//   - 実行の登録（createExecution = 自前管理 / attachExecution = 外部プロセスを登録）と完了・中断（kill）
//   - フォアグラウンド実行のバックグラウンド化（background）: handle.result はその時点で解決し、
//     実行自体は裏で続く。完了時に messageQueueManager へ <task-notification> を積み、
//     次のターンでモデルに「バックグラウンドの処理が終わった」と知らせる
//   - 出力のストリーミング購読（subscribe）・終了通知（onExit）・バックグラウンド開始/完了リスナー
// 完了時の挙動（CompletionBehavior）: 'inject'＝出力全体を会話へ注入、'notify'＝短い案内のみ注入、
// 'silent'＝何も注入しない（内部タスク用）。
// 呼び出し元は services/shellExecutionService.ts、agents/subagent-tool.ts、tasks/task-registry.ts など。

// 【補足】テスト用の ExecutionResult（実行結果）を作るヘルパー。既定は正常終了（exitCode 0）で、
// overrides に渡したプロパティだけ上書きする（Partial<T> は全プロパティを省略可能にする型）。
function createResult(
  overrides: Partial<ExecutionResult> = {},
): ExecutionResult {
  return {
    rawOutput: Buffer.from(''),
    output: '',
    exitCode: 0,
    signal: null,
    error: null,
    aborted: false,
    pid: 123,
    executionMethod: 'child_process',
    ...overrides,
  };
}

describe('ExecutionLifecycleService', () => {
  // 【補足】サービスもメッセージキューもプロセス全体で共有される static 状態なので、毎回リセットする。
  beforeEach(() => {
    ExecutionLifecycleService.resetForTest();
    _resetQueueForTest();
  });

  // 【補足】stopShellsForAgent(session, agent) が、指定セッションかつ指定エージェントが所有する
  // 実行中シェルだけを止めることを確認する。兄弟エージェント・別セッション・メイン（所有者なし）・
  // 完了済みのものには kill が呼ばれてはいけない（サブエージェント終了時に他の処理を巻き込まないため）。
  it('stops registered shells only for the requested session and agent', async () => {
    function attach(id: number, sessionId: string, ownerAgentId?: string) {
      const kill = vi.fn(async () => {});
      ExecutionLifecycleService.attachExecution(id, {
        executionMethod: 'child_process',
        sessionId,
        ownerAgentId,
        kill,
      });
      return kill;
    }
    const own = attach(231, 'session', 'a');
    const sibling = attach(232, 'session', 'b');
    const otherSession = attach(233, 'other', 'a');
    const main = attach(234, 'session');
    const completed = attach(235, 'session', 'a');
    ExecutionLifecycleService.completeWithResult(235, createResult());

    expect(
      await ExecutionLifecycleService.stopShellsForAgent('session', 'a'),
    ).toBe(true);
    expect(own).toHaveBeenCalledOnce();
    for (const untouched of [sibling, otherSession, main, completed]) {
      expect(untouched).not.toHaveBeenCalled();
    }
  });

  // 【補足】基本形: 出力を追記して完了すると handle.result が結合済み出力で解決し、
  // onExit 購読者に終了コードが通知される。フォアグラウンド完了なので backgrounded は付かない。
  // handle.pid が undefined の可能性があるため（型上 optional）、先に例外で絞り込んでいる（型ガード）。
  it('completes managed executions in the foreground and notifies exit subscribers', async () => {
    const handle = ExecutionLifecycleService.createExecution();
    if (handle.pid === undefined) {
      throw new Error('Expected execution ID.');
    }

    const onExit = vi.fn();
    const unsubscribe = ExecutionLifecycleService.onExit(handle.pid, onExit);

    ExecutionLifecycleService.appendOutput(handle.pid, 'Hello');
    ExecutionLifecycleService.appendOutput(handle.pid, ' World');
    ExecutionLifecycleService.completeExecution(handle.pid, {
      exitCode: 0,
    });

    const result = await handle.result;
    expect(result.output).toBe('Hello World');
    expect(result.executionMethod).toBe('none');
    expect(result.backgrounded).toBeUndefined();

    await vi.waitFor(() => {
      expect(onExit).toHaveBeenCalledWith(0, undefined);
    });

    unsubscribe();
  });

  it('supports explicit execution methods for managed executions', async () => {
    const handle = ExecutionLifecycleService.createExecution(
      '',
      undefined,
      'none',
    );
    if (handle.pid === undefined) {
      throw new Error('Expected execution ID.');
    }

    ExecutionLifecycleService.completeExecution(handle.pid, {
      exitCode: 0,
    });
    const result = await handle.result;
    expect(result.executionMethod).toBe('none');
  });

  // 【補足】hasActiveNotifiableExecutions(): 完了時に通知が来る（notify/inject）実行がまだ動いているか。
  // 【推測】非対話モードなどで「通知待ちの処理があるうちは終了しない」判断に使われる。
  it('reports active notifiable executions until they complete', async () => {
    expect(ExecutionLifecycleService.hasActiveNotifiableExecutions()).toBe(
      false,
    );

    const handle = ExecutionLifecycleService.createExecution(
      '',
      undefined,
      'none',
      undefined,
      'background workflow',
      'notify',
    );
    if (handle.pid === undefined) {
      throw new Error('Expected execution ID.');
    }

    expect(ExecutionLifecycleService.hasActiveNotifiableExecutions()).toBe(
      true,
    );

    ExecutionLifecycleService.completeExecution(handle.pid, { exitCode: 0 });
    await handle.result;

    expect(ExecutionLifecycleService.hasActiveNotifiableExecutions()).toBe(
      false,
    );
  });

  // 【補足】inject も通知対象としてカウントされ、silent はカウントされない（待つ必要がない）ことを確認。
  it('treats inject executions as notifiable and silent executions as non-blocking', async () => {
    const injectHandle = ExecutionLifecycleService.createExecution(
      '',
      undefined,
      'none',
      () => 'done',
      'inject task',
      'inject',
    );
    const silentHandle = ExecutionLifecycleService.createExecution(
      '',
      undefined,
      'none',
      undefined,
      'silent task',
      'silent',
    );
    if (injectHandle.pid === undefined || silentHandle.pid === undefined) {
      throw new Error('Expected execution IDs.');
    }

    expect(ExecutionLifecycleService.hasActiveNotifiableExecutions()).toBe(
      true,
    );

    ExecutionLifecycleService.completeExecution(injectHandle.pid, {
      exitCode: 0,
    });
    await injectHandle.result;

    expect(ExecutionLifecycleService.hasActiveNotifiableExecutions()).toBe(
      false,
    );

    ExecutionLifecycleService.completeExecution(silentHandle.pid, {
      exitCode: 0,
    });
    await silentHandle.result;
  });

  // 【補足】background() した時点で handle.result は「途中までの出力 + backgrounded: true」で解決するが、
  // 実行は続き、その後の出力もストリーム購読者に届き、最終的に onExit も呼ばれることを確認する。
  // vi.waitFor は条件が満たされるまで繰り返し待つ（非同期に届く通知の検証用）。
  it('supports backgrounding managed executions and continues streaming updates', async () => {
    const handle = ExecutionLifecycleService.createExecution();
    if (handle.pid === undefined) {
      throw new Error('Expected execution ID.');
    }

    const chunks: string[] = [];
    const onExit = vi.fn();

    const unsubscribeStream = ExecutionLifecycleService.subscribe(
      handle.pid,
      (event) => {
        if (event.type === 'data' && typeof event.chunk === 'string') {
          chunks.push(event.chunk);
        }
      },
    );
    const unsubscribeExit = ExecutionLifecycleService.onExit(
      handle.pid,
      onExit,
    );

    ExecutionLifecycleService.appendOutput(handle.pid, 'Chunk 1');
    ExecutionLifecycleService.background(handle.pid, 'user');

    const backgroundResult = await handle.result;
    expect(backgroundResult.backgrounded).toBe(true);
    expect(backgroundResult.backgroundReason).toBe('user');
    expect(backgroundResult.output).toBe('Chunk 1');

    ExecutionLifecycleService.appendOutput(handle.pid, '\nChunk 2');
    ExecutionLifecycleService.completeExecution(handle.pid, {
      exitCode: 0,
    });

    await vi.waitFor(() => {
      expect(chunks.join('')).toContain('Chunk 2');
      expect(onExit).toHaveBeenCalledWith(0, undefined);
    });

    unsubscribeStream();
    unsubscribeExit();
  });

  // 【補足】kill すると onKill コールバックが 1 回呼ばれ、結果は aborted・終了コード 130
  // （Ctrl+C の SIGINT に相当する慣習的な値 128+2）・「ユーザーによるキャンセル」エラーになる。
  it('kills managed executions and resolves with aborted result', async () => {
    const onKill = vi.fn();
    const handle = ExecutionLifecycleService.createExecution('', onKill);
    if (handle.pid === undefined) {
      throw new Error('Expected execution ID.');
    }

    ExecutionLifecycleService.appendOutput(handle.pid, 'work');
    await ExecutionLifecycleService.kill(handle.pid);

    const result = await handle.result;
    expect(onKill).toHaveBeenCalledTimes(1);
    expect(result.aborted).toBe(true);
    expect(result.exitCode).toBe(130);
    expect(result.error?.message).toContain('Operation cancelled by user');
  });

  // 【補足】'none'（OS プロセスを持たない）実行の ID は本物の PID ではないので、isActive 判定で
  // process.kill(pid, 0) のような OS 問い合わせをしてはいけない（無関係なプロセスに当たる恐れ）。
  it('does not probe OS process state for completed non-process execution IDs', async () => {
    const handle = ExecutionLifecycleService.createExecution();
    if (handle.pid === undefined) {
      throw new Error('Expected execution ID.');
    }

    ExecutionLifecycleService.completeExecution(handle.pid, { exitCode: 0 });
    await handle.result;

    const processKillSpy = vi.spyOn(process, 'kill');
    expect(ExecutionLifecycleService.isActive(handle.pid)).toBe(false);
    expect(processKillSpy).not.toHaveBeenCalled();
    processKillSpy.mockRestore();
  });

  // 【補足】attachExecution: 外部で起動したプロセス（PID 4321）を、出力取得・入力書き込み・生存確認の
  // フック関数付きで登録する。writeInput / isActive / emitEvent / background / completeWithResult が
  // フック経由で正しく動くこと、完了後に登録した onExit にも即座に終了コードが渡ることを確認する。
  it('manages external executions through registration hooks', async () => {
    const writeInput = vi.fn();
    const isActive = vi.fn().mockReturnValue(true);
    const exitListener = vi.fn();
    const chunks: string[] = [];

    let output = 'seed';
    const handle: ExecutionHandle = ExecutionLifecycleService.attachExecution(
      4321,
      {
        executionMethod: 'child_process',
        getBackgroundOutput: () => output,
        getSubscriptionSnapshot: () => output,
        writeInput,
        isActive,
      },
    );

    const unsubscribe = ExecutionLifecycleService.subscribe(4321, (event) => {
      if (event.type === 'data' && typeof event.chunk === 'string') {
        chunks.push(event.chunk);
      }
    });
    ExecutionLifecycleService.onExit(4321, exitListener);

    ExecutionLifecycleService.writeInput(4321, 'stdin');
    expect(writeInput).toHaveBeenCalledWith('stdin');
    expect(ExecutionLifecycleService.isActive(4321)).toBe(true);

    const firstChunk = { type: 'data', chunk: ' +delta' } as const;
    ExecutionLifecycleService.emitEvent(4321, firstChunk);
    output += firstChunk.chunk;

    ExecutionLifecycleService.background(4321);
    const backgroundResult = await handle.result;
    expect(backgroundResult.backgrounded).toBe(true);
    expect(backgroundResult.output).toBe('seed +delta');
    expect(backgroundResult.executionMethod).toBe('child_process');

    ExecutionLifecycleService.completeWithResult(
      4321,
      createResult({
        pid: 4321,
        output: 'seed +delta done',
        rawOutput: Buffer.from('seed +delta done'),
        executionMethod: 'child_process',
      }),
    );

    await vi.waitFor(() => {
      expect(exitListener).toHaveBeenCalledWith(0, undefined);
    });

    const lateExit = vi.fn();
    ExecutionLifecycleService.onExit(4321, lateExit);
    expect(lateExit).toHaveBeenCalledWith(0, undefined);

    unsubscribe();
  });

  // 【補足】途中から購読した場合、最初の通知で「それまでの出力全体（スナップショット）」を受け取り、
  // 以降は差分（' +live'）だけを受け取ることを確認する（UI を後から開いたときの追いつき表示用）。
  it('supports late subscription catch-up after backgrounding an external execution', async () => {
    let output = 'seed';
    const onExit = vi.fn();
    const handle = ExecutionLifecycleService.attachExecution(4322, {
      executionMethod: 'child_process',
      getBackgroundOutput: () => output,
      getSubscriptionSnapshot: () => output,
    });

    ExecutionLifecycleService.onExit(4322, onExit);
    ExecutionLifecycleService.background(4322);

    const backgroundResult = await handle.result;
    expect(backgroundResult.backgrounded).toBe(true);
    expect(backgroundResult.output).toBe('seed');

    output += ' +late';
    ExecutionLifecycleService.emitEvent(4322, {
      type: 'data',
      chunk: ' +late',
    });

    const chunks: string[] = [];
    const unsubscribe = ExecutionLifecycleService.subscribe(4322, (event) => {
      if (event.type === 'data' && typeof event.chunk === 'string') {
        chunks.push(event.chunk);
      }
    });
    expect(chunks[0]).toBe('seed +late');

    output += ' +live';
    ExecutionLifecycleService.emitEvent(4322, {
      type: 'data',
      chunk: ' +live',
    });
    expect(chunks[chunks.length - 1]).toBe(' +live');

    ExecutionLifecycleService.completeWithResult(
      4322,
      createResult({
        pid: 4322,
        output,
        rawOutput: Buffer.from(output),
        executionMethod: 'child_process',
      }),
    );

    await vi.waitFor(() => {
      expect(onExit).toHaveBeenCalledWith(0, undefined);
    });
    unsubscribe();
  });

  // 【補足】外部実行の kill: 渡した kill フックが呼ばれ、result と onExit（130）の両方が確定することを確認。
  it('kills external executions and settles pending promises', async () => {
    const terminate = vi.fn();
    const onExit = vi.fn();
    const handle = ExecutionLifecycleService.attachExecution(4323, {
      executionMethod: 'child_process',
      initialOutput: 'running',
      kill: terminate,
    });
    ExecutionLifecycleService.onExit(4323, onExit);
    await ExecutionLifecycleService.kill(4323);

    const result = await handle.result;
    expect(terminate).toHaveBeenCalledTimes(1);
    expect(result.aborted).toBe(true);
    expect(result.exitCode).toBe(130);
    expect(result.output).toBe('running');
    expect(result.error?.message).toContain('Operation cancelled by user');
    expect(onExit).toHaveBeenCalledWith(130, undefined);
  });

  // 【補足】onKill が Promise を返す（非同期に終了処理する）場合、それが完了するまでは isActive=true のまま。
  // finishKill!: の「!」は確定代入アサーション（後で必ず代入されるとコンパイラに伝える）。
  // await Promise.resolve() でマイクロタスクを 1 回進め、kill 処理が始まった状態を作っている。
  it('waits for an asynchronous kill callback before settling', async () => {
    let finishKill!: () => void;
    const onKill = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finishKill = resolve;
        }),
    );
    const handle = ExecutionLifecycleService.createExecution('', onKill);
    const executionId = handle.pid!;

    const killPromise = ExecutionLifecycleService.kill(executionId);
    await Promise.resolve();

    expect(onKill).toHaveBeenCalledTimes(1);
    expect(ExecutionLifecycleService.isActive(executionId)).toBe(true);

    finishKill();
    await killPromise;
    const result = await handle.result;

    expect(result.aborted).toBe(true);
    expect(ExecutionLifecycleService.isActive(executionId)).toBe(false);
  });

  // 【補足】停止に失敗（Windows の 'Access is denied' 等）したら、実行を管理対象から外さず残しておき、
  // セッション終了時の terminateAll() で再度停止を試みることを確認する（プロセスの取り残し防止）。
  it('retains external executions after a failed stop and retries at shutdown', async () => {
    const terminate = vi
      .fn()
      .mockRejectedValueOnce(new Error('Access is denied'))
      .mockResolvedValueOnce(undefined);
    const onExit = vi.fn();
    const handle = ExecutionLifecycleService.attachExecution(4323, {
      executionMethod: 'child_process',
      kill: terminate,
      isActive: () => true,
    });
    ExecutionLifecycleService.onExit(4323, onExit);
    await expect(ExecutionLifecycleService.kill(4323)).rejects.toThrow(
      'Access is denied',
    );
    expect(ExecutionLifecycleService.isActive(4323)).toBe(true);
    expect(onExit).not.toHaveBeenCalled();
    await ExecutionLifecycleService.terminateAll();
    expect(terminate).toHaveBeenCalledTimes(2);
    expect((await handle.result).aborted).toBe(true);
    expect(onExit).toHaveBeenCalledTimes(1);
  });

  // 【補足】同時に 2 回 kill されても同じ Promise を返し、onKill は最初の理由（'user_stop'）で 1 回だけ呼ばれる。
  it('deduplicates concurrent kill requests', async () => {
    let finishKill!: () => void;
    const onKill = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finishKill = resolve;
        }),
    );
    const handle = ExecutionLifecycleService.createExecution('', onKill);
    const executionId = handle.pid!;

    const firstKill = ExecutionLifecycleService.kill(executionId, 'user_stop');
    const secondKill = ExecutionLifecycleService.kill(
      executionId,
      'session_shutdown',
    );

    expect(secondKill).toBe(firstKill);
    expect(onKill).toHaveBeenCalledTimes(1);
    expect(onKill).toHaveBeenCalledWith('user_stop');

    finishKill();
    await Promise.all([firstKill, secondKill, handle.result]);
  });

  // 【補足】terminateAll()（セッション終了時）はフォアグラウンドもバックグラウンドも全部止め、
  // 理由として 'session_shutdown' を渡すことを確認する。
  it('terminates both foreground and background executions', async () => {
    const foregroundKill = vi.fn();
    const backgroundKill = vi.fn();
    const foreground = ExecutionLifecycleService.createExecution(
      '',
      foregroundKill,
    );
    const background = ExecutionLifecycleService.createExecution(
      '',
      backgroundKill,
    );
    const foregroundId = foreground.pid!;
    const backgroundId = background.pid!;

    ExecutionLifecycleService.background(backgroundId, 'user');
    await background.result;

    await ExecutionLifecycleService.terminateAll();

    expect(foregroundKill).toHaveBeenCalledTimes(1);
    expect(backgroundKill).toHaveBeenCalledTimes(1);
    expect(foregroundKill).toHaveBeenCalledWith('session_shutdown');
    expect(backgroundKill).toHaveBeenCalledWith('session_shutdown');
    expect((await foreground.result).aborted).toBe(true);
    expect(ExecutionLifecycleService.isActive(foregroundId)).toBe(false);
    expect(ExecutionLifecycleService.isActive(backgroundId)).toBe(false);
  });

  // 【補足】実行中の ID を二重登録すると例外になる（状態の上書きによる追跡漏れを防ぐ）。
  it('rejects duplicate execution registration for active execution IDs', () => {
    ExecutionLifecycleService.attachExecution(4324, {
      executionMethod: 'child_process',
    });

    expect(() => {
      ExecutionLifecycleService.attachExecution(4324, {
        executionMethod: 'child_process',
      });
    }).toThrow('Execution 4324 is already attached.');
  });

  // 【補足】バックグラウンド開始リスナー（onBackground / offBackground）の検証。
  // 【推測】UI がバックグラウンドタスク一覧に項目を追加するために購読する。
  describe('Background Start Listeners', () => {
    it('fires onBackground when an execution is backgrounded', async () => {
      const listener = vi.fn();
      ExecutionLifecycleService.onBackground(listener);

      const handle = ExecutionLifecycleService.createExecution(
        '',
        undefined,
        'none',
        undefined,
        'My Managed Task',
      );
      const executionId = handle.pid!;

      ExecutionLifecycleService.appendOutput(executionId, 'some output');
      ExecutionLifecycleService.background(executionId, 'user');
      await handle.result;

      expect(listener).toHaveBeenCalledTimes(1);
      const info = listener.mock.calls[0][0];
      expect(info.executionId).toBe(executionId);
      expect(info.executionMethod).toBe('none');
      expect(info.label).toBe('My Managed Task');
      expect(info.output).toBe('some output');
      expect(info.reason).toBe('user');

      ExecutionLifecycleService.offBackground(listener);
    });

    // 【補足】ラベル未指定時は実行方式と ID を含む既定ラベルが使われる。
    it('uses fallback label when none is provided', async () => {
      const listener = vi.fn();
      ExecutionLifecycleService.onBackground(listener);

      const handle = ExecutionLifecycleService.createExecution(
        '',
        undefined,
        'none',
      );
      const executionId = handle.pid!;

      ExecutionLifecycleService.background(executionId);
      await handle.result;

      const info = listener.mock.calls[0][0];
      expect(info.label).toContain('none');
      expect(info.label).toContain(String(executionId));

      ExecutionLifecycleService.offBackground(listener);
    });

    it('does not fire onBackground for non-backgrounded completions', async () => {
      const listener = vi.fn();
      ExecutionLifecycleService.onBackground(listener);

      const handle = ExecutionLifecycleService.createExecution();
      ExecutionLifecycleService.completeExecution(handle.pid!);
      await handle.result;

      expect(listener).not.toHaveBeenCalled();

      ExecutionLifecycleService.offBackground(listener);
    });

    it('offBackground removes the listener', async () => {
      const listener = vi.fn();
      ExecutionLifecycleService.onBackground(listener);
      ExecutionLifecycleService.offBackground(listener);

      const handle = ExecutionLifecycleService.createExecution();
      ExecutionLifecycleService.background(handle.pid!);
      await handle.result;

      expect(listener).not.toHaveBeenCalled();
    });

    // 【補足】backgroundTasks(): toolUseId 指定ならそのツール呼び出しの実行だけ、無指定ならセッション内の全実行を
    // バックグラウンド化する。ただし backgroundControlType: 'local_agent' が付いたもの（バックグラウンド化を
    // 許可されたもの）だけが対象で、別セッション・許可なし（unrelated / monitor）は対象外。
    // 該当がなければ false を返す。
    it('backgrounds one tool use or all foreground executions in a session', async () => {
      const first = ExecutionLifecycleService.createExecution(
        '',
        undefined,
        'none',
        undefined,
        'first',
        'silent',
        {
          sessionId: 'session-1',
          toolUseId: 'tool-1',
          backgroundControlType: 'local_agent',
        },
      );
      const second = ExecutionLifecycleService.createExecution(
        '',
        undefined,
        'none',
        undefined,
        'second',
        'silent',
        {
          sessionId: 'session-1',
          toolUseId: 'tool-2',
          backgroundControlType: 'local_agent',
        },
      );
      const otherSession = ExecutionLifecycleService.createExecution(
        '',
        undefined,
        'none',
        undefined,
        'other',
        'silent',
        {
          sessionId: 'session-2',
          toolUseId: 'tool-1',
          backgroundControlType: 'local_agent',
        },
      );
      const unrelated = ExecutionLifecycleService.createExecution(
        '',
        undefined,
        'none',
        undefined,
        'unrelated',
        'silent',
        { sessionId: 'session-1', toolUseId: 'tool-1' },
      );
      const monitor = ExecutionLifecycleService.createExecution(
        '',
        undefined,
        'none',
        undefined,
        'monitor',
        'silent',
        { sessionId: 'session-1', toolUseId: 'tool-monitor' },
      );

      expect(
        ExecutionLifecycleService.backgroundTasks({
          sessionId: 'session-1',
          toolUseId: 'tool-1',
        }),
      ).toBe(true);
      expect((await first.result).backgrounded).toBe(true);
      expect(
        ExecutionLifecycleService.backgroundTasks({
          sessionId: 'session-1',
          toolUseId: 'missing',
        }),
      ).toBe(false);

      expect(
        ExecutionLifecycleService.backgroundTasks({ sessionId: 'session-1' }),
      ).toBe(true);
      expect((await second.result).backgrounded).toBe(true);

      ExecutionLifecycleService.completeExecution(first.pid!);
      ExecutionLifecycleService.completeExecution(second.pid!);
      ExecutionLifecycleService.completeExecution(otherSession.pid!);
      ExecutionLifecycleService.completeExecution(unrelated.pid!);
      ExecutionLifecycleService.completeExecution(monitor.pid!);
      expect((await otherSession.result).backgrounded).toBeUndefined();
      expect((await unrelated.result).backgrounded).toBeUndefined();
      expect((await monitor.result).backgrounded).toBeUndefined();
    });
  });

  // 【補足】バックグラウンド完了リスナー（onBackgroundComplete）の検証。
  // 完了情報には出力・エラー・会話へ注入するテキスト（injectionText、<output> タグで包まれる）・
  // 完了時挙動（completionBehavior）が入る。formatInjection があれば既定は 'inject'、無ければ 'notify'。
  describe('Background Completion Listeners', () => {
    it('fires onBackgroundComplete with formatInjection text when backgrounded execution settles', async () => {
      const listener = vi.fn();
      ExecutionLifecycleService.onBackgroundComplete(listener);

      const handle = ExecutionLifecycleService.createExecution(
        '',
        undefined,
        'none',
        (output, error) => {
          const header = error
            ? `[Agent error: ${error.message}]`
            : '[Agent completed]';
          return output ? `${header}\n${output}` : header;
        },
      );
      const executionId = handle.pid!;

      ExecutionLifecycleService.appendOutput(executionId, 'agent output');
      ExecutionLifecycleService.background(executionId);
      await handle.result;

      ExecutionLifecycleService.completeExecution(executionId);

      expect(listener).toHaveBeenCalledTimes(1);
      const info = listener.mock.calls[0][0];
      expect(info.executionId).toBe(executionId);
      expect(info.executionMethod).toBe('none');
      expect(info.output).toBe('agent output');
      expect(info.error).toBeNull();
      expect(info.injectionText).toBe(
        '<output>\n[Agent completed]\nagent output\n</output>',
      );
      expect(info.completionBehavior).toBe('inject');

      ExecutionLifecycleService.offBackgroundComplete(listener);
    });

    it('passes error to formatInjection when backgrounded execution fails', async () => {
      const listener = vi.fn();
      ExecutionLifecycleService.onBackgroundComplete(listener);

      const handle = ExecutionLifecycleService.createExecution(
        '',
        undefined,
        'none',
        (output, error) => (error ? `Error: ${error.message}` : output),
      );
      const executionId = handle.pid!;

      ExecutionLifecycleService.background(executionId);
      await handle.result;

      ExecutionLifecycleService.completeExecution(executionId, {
        error: new Error('something broke'),
      });

      expect(listener).toHaveBeenCalledTimes(1);
      const info = listener.mock.calls[0][0];
      expect(info.error?.message).toBe('something broke');
      expect(info.injectionText).toBe(
        '<output>\nError: something broke\n</output>',
      );

      ExecutionLifecycleService.offBackgroundComplete(listener);
    });

    it('sets injectionText to null and completionBehavior to notify when no formatInjection is provided', async () => {
      const listener = vi.fn();
      ExecutionLifecycleService.onBackgroundComplete(listener);

      const handle = ExecutionLifecycleService.createExecution(
        '',
        undefined,
        'none',
      );
      const executionId = handle.pid!;

      ExecutionLifecycleService.appendOutput(executionId, 'output');
      ExecutionLifecycleService.background(executionId);
      await handle.result;

      ExecutionLifecycleService.completeExecution(executionId);

      expect(listener).toHaveBeenCalledTimes(1);
      expect(listener.mock.calls[0][0].injectionText).toBeNull();
      expect(listener.mock.calls[0][0].completionBehavior).toBe('notify');

      ExecutionLifecycleService.offBackgroundComplete(listener);
    });

    it('does not fire onBackgroundComplete for non-backgrounded executions', async () => {
      const listener = vi.fn();
      ExecutionLifecycleService.onBackgroundComplete(listener);

      const handle = ExecutionLifecycleService.createExecution(
        '',
        undefined,
        'none',
        () => 'text',
      );
      const executionId = handle.pid!;

      ExecutionLifecycleService.completeExecution(executionId);
      await handle.result;

      expect(listener).not.toHaveBeenCalled();

      ExecutionLifecycleService.offBackgroundComplete(listener);
    });

    // 【補足】kill による中断は「完了」ではないので完了リスナーは呼ばれない。
    it('does not fire onBackgroundComplete when execution is killed (aborted)', async () => {
      const listener = vi.fn();
      ExecutionLifecycleService.onBackgroundComplete(listener);

      const handle = ExecutionLifecycleService.createExecution(
        '',
        undefined,
        'none',
        () => 'text',
      );
      const executionId = handle.pid!;

      ExecutionLifecycleService.background(executionId);
      await handle.result;

      await ExecutionLifecycleService.kill(executionId);

      expect(listener).not.toHaveBeenCalled();

      ExecutionLifecycleService.offBackgroundComplete(listener);
    });

    it('offBackgroundComplete removes the listener', async () => {
      const listener = vi.fn();
      ExecutionLifecycleService.onBackgroundComplete(listener);
      ExecutionLifecycleService.offBackgroundComplete(listener);

      const handle = ExecutionLifecycleService.createExecution(
        '',
        undefined,
        'none',
        () => 'text',
      );
      const executionId = handle.pid!;

      ExecutionLifecycleService.background(executionId);
      await handle.result;

      ExecutionLifecycleService.completeExecution(executionId);

      expect(listener).not.toHaveBeenCalled();
    });

    it('explicit notify behavior includes injectionText and auto-dismiss signal', async () => {
      const listener = vi.fn();
      ExecutionLifecycleService.onBackgroundComplete(listener);

      const handle = ExecutionLifecycleService.createExecution(
        '',
        undefined,
        'child_process',
        () => '[Command completed. Output saved to /tmp/bg.log]',
        undefined,
        'notify',
      );
      const executionId = handle.pid!;

      ExecutionLifecycleService.background(executionId);
      await handle.result;

      ExecutionLifecycleService.completeExecution(executionId);

      expect(listener).toHaveBeenCalledTimes(1);
      const info = listener.mock.calls[0][0];
      expect(info.completionBehavior).toBe('notify');
      expect(info.injectionText).toBe(
        '<output>\n[Command completed. Output saved to /tmp/bg.log]\n</output>',
      );

      ExecutionLifecycleService.offBackgroundComplete(listener);
    });

    // 【補足】'silent' 指定時は formatInjection 自体を呼ばず、injectionText は null になる。
    it('explicit silent behavior skips injection even when formatInjection is provided', async () => {
      const formatFn = vi.fn().mockReturnValue('should not appear');
      const listener = vi.fn();
      ExecutionLifecycleService.onBackgroundComplete(listener);

      const handle = ExecutionLifecycleService.createExecution(
        '',
        undefined,
        'none',
        formatFn,
        undefined,
        'silent',
      );
      const executionId = handle.pid!;

      ExecutionLifecycleService.background(executionId);
      await handle.result;

      ExecutionLifecycleService.completeExecution(executionId);

      expect(listener).toHaveBeenCalledTimes(1);
      const info = listener.mock.calls[0][0];
      expect(info.completionBehavior).toBe('silent');
      expect(info.injectionText).toBeNull();
      expect(formatFn).not.toHaveBeenCalled();

      ExecutionLifecycleService.offBackgroundComplete(listener);
    });

    it('includes completionBehavior in BackgroundStartInfo', async () => {
      const bgStartListener = vi.fn();
      ExecutionLifecycleService.onBackground(bgStartListener);

      const handle = ExecutionLifecycleService.createExecution(
        '',
        undefined,
        'none',
        () => 'text',
        'test-label',
        'inject',
      );

      ExecutionLifecycleService.background(handle.pid!);
      await handle.result;

      expect(bgStartListener).toHaveBeenCalledTimes(1);
      expect(bgStartListener.mock.calls[0][0].completionBehavior).toBe(
        'inject',
      );

      ExecutionLifecycleService.offBackground(bgStartListener);
    });

    // 【補足】createExecution だけでなく attachExecution で渡した completionBehavior も同様に反映されること。
    it('completionBehavior flows through attachExecution', async () => {
      const listener = vi.fn();
      ExecutionLifecycleService.onBackgroundComplete(listener);

      const handle = ExecutionLifecycleService.attachExecution(9999, {
        executionMethod: 'child_process',
        formatInjection: () => '[notify message]',
        completionBehavior: 'notify',
      });

      ExecutionLifecycleService.background(9999);
      await handle.result;

      ExecutionLifecycleService.completeWithResult(
        9999,
        createResult({ pid: 9999, executionMethod: 'child_process' }),
      );

      expect(listener).toHaveBeenCalledTimes(1);
      const info = listener.mock.calls[0][0];
      expect(info.completionBehavior).toBe('notify');
      expect(info.injectionText).toBe('<output>\n[notify message]\n</output>');

      ExecutionLifecycleService.offBackgroundComplete(listener);
    });

    it('does not inject into InjectionService (background_completion removed)', async () => {
      // Notifications now go through messageQueueManager, not InjectionService.
      // Verify that a backgrounded execution with inject behavior enqueues to the
      // message queue instead.
      //
      // 日本語
      // 通知は現在 InjectionService ではなく messageQueueManager を経由する。
      // inject 挙動のバックグラウンド実行が、代わりにメッセージキューへ積まれることを確認する。
      const handle = ExecutionLifecycleService.createExecution(
        '',
        undefined,
        'none',
        (output) => `[Completed] ${output}`,
        'test cmd',
        'inject',
      );
      const executionId = handle.pid!;

      ExecutionLifecycleService.appendOutput(executionId, 'agent output');
      ExecutionLifecycleService.background(executionId);
      await handle.result;

      ExecutionLifecycleService.completeExecution(executionId);

      // Notification should be in messageQueueManager instead
      // （訳）通知は代わりに messageQueueManager に入っているはず。
      expect(getCommandQueueLength()).toBe(1);
      expect(getCommandQueueSnapshot()[0]?.commandMode).toBe(
        'task-notification',
      );
    });
  });

  // 【補足】キュー経由のタスク完了通知の中身を検証する。通知は XML 形式の <task-notification> で、
  // <task-id> / <status>（completed / failed 等）/ 要約文 / <output-file> を含む。
  // 優先度は通常 'later'（ユーザー入力を優先）だが、bash の失敗・出力上限超過・Monitor 終了など
  // すぐ知らせるべきものは 'next' になる。
  describe('Queue-based task notifications', () => {
    it('enqueues XML task-notification when backgrounded execution completes', async () => {
      const handle = ExecutionLifecycleService.createExecution(
        'test output',
        undefined,
        'child_process',
        () => 'injection text',
        'npm test',
        'inject',
      );
      const executionId = handle.pid!;

      ExecutionLifecycleService.background(executionId);
      await handle.result;

      ExecutionLifecycleService.completeExecution(executionId);

      // Queue should have one notification
      // （訳）キューには通知が 1 件あるはず。
      expect(getCommandQueueLength()).toBe(1);
      const snapshot = getCommandQueueSnapshot();
      expect(snapshot[0]?.commandMode).toBe('task-notification');
      expect(snapshot[0]?.priority).toBe('later');
      expect(snapshot[0]?.prompt).toContain('<task-notification>');
      expect(snapshot[0]?.prompt).toContain(
        `<task-id>${executionId}</task-id>`,
      );
      expect(snapshot[0]?.prompt).toContain('<status>completed</status>');
      expect(snapshot[0]?.prompt).toContain(
        'Background command "npm test" completed (exit code 0)',
      );
    });

    // 【補足】実行登録時の customContext（呼び出し元固有の付加情報、例: テナント）が通知にそのまま引き継がれること。
    // 【推測】SDK 利用者が通知をどの文脈のものか識別するため。
    it('carries the originating customContext on the completion notification', async () => {
      const customContext = Object.freeze({ tenant: 'alpha' });
      const handle = ExecutionLifecycleService.attachExecution(9998, {
        executionMethod: 'child_process',
        taskId: 'task-1',
        sessionId: 'session-1',
        taskKind: 'bash',
        label: 'context test',
        outputPath: '/tmp/out.txt',
        completionBehavior: 'notify',
        customContext,
      });

      ExecutionLifecycleService.background(9998);
      await handle.result;
      ExecutionLifecycleService.completeWithResult(
        9998,
        createResult({ pid: 9998 }),
      );

      const notification = getCommandQueueSnapshot().find(
        (command) => command.commandMode === 'task-notification',
      );
      expect(notification?.customContext).toEqual(customContext);
    });

    it('enqueues failed status when execution has error', async () => {
      const handle = ExecutionLifecycleService.createExecution(
        '',
        undefined,
        'child_process',
        () => 'error text',
        'bad cmd',
        'inject',
      );
      const executionId = handle.pid!;

      ExecutionLifecycleService.background(executionId);
      await handle.result;

      ExecutionLifecycleService.completeExecution(executionId, {
        error: new Error('boom'),
        exitCode: 1,
      });

      const snapshot = getCommandQueueSnapshot();
      expect(snapshot[0]?.prompt).toContain('<status>failed</status>');
      expect(snapshot[0]?.prompt).toContain(
        'Background command "bad cmd" failed with exit code 1',
      );
    });

    // 【補足】出力ファイルが上限（5GB）を超えてシグナルで止められた場合、その理由を通知文に含める。
    it('reports the output cap when a background command is killed', async () => {
      const handle = ExecutionLifecycleService.createExecution(
        '',
        undefined,
        'child_process',
        () => 'output cap text',
        'verbose cmd',
        'notify',
        { taskId: 'b12345678', taskKind: 'bash' },
      );
      const executionId = handle.pid!;

      ExecutionLifecycleService.background(executionId);
      await handle.result;

      ExecutionLifecycleService.completeWithResult(
        executionId,
        createResult({
          pid: executionId,
          signal: 15,
          outputLimitExceeded: true,
        }),
      );

      expect(getCommandQueueSnapshot()[0]).toMatchObject({
        priority: 'next',
        prompt: expect.stringContaining(
          'Background command "verbose cmd" was stopped: output file exceeded 5GB',
        ),
      });
    });

    // 【補足】error が null でも終了コードが 0 以外なら failed 扱いになる（シェルコマンドの慣習どおり）。
    it('classifies a non-zero shell exit as failed without requiring an Error', async () => {
      const handle = ExecutionLifecycleService.createExecution(
        '',
        undefined,
        'child_process',
        () => 'error text',
        'false',
        'notify',
        { taskId: 'b12345678', taskKind: 'bash' },
      );
      const executionId = handle.pid!;
      ExecutionLifecycleService.background(executionId);
      await handle.result;

      ExecutionLifecycleService.completeWithResult(
        executionId,
        createResult({
          pid: executionId,
          exitCode: 1,
          error: null,
        }),
      );

      expect(getCommandQueueSnapshot()[0]).toMatchObject({
        priority: 'next',
        prompt: expect.stringContaining(
          'Background command "false" failed with exit code 1',
        ),
      });
    });

    // 【補足】taskKind が 'monitor'（Monitor ツール）の場合は「stream ended」という専用の要約文になる。
    it('uses Monitor terminal summaries and next priority', async () => {
      const handle = ExecutionLifecycleService.createExecution(
        '',
        undefined,
        'child_process',
        () => 'monitor ended',
        'service readiness',
        'notify',
        { taskId: 'b87654321', taskKind: 'monitor' },
      );
      const executionId = handle.pid!;
      ExecutionLifecycleService.background(executionId);
      await handle.result;

      ExecutionLifecycleService.completeWithResult(
        executionId,
        createResult({ pid: executionId, exitCode: 0 }),
      );

      expect(getCommandQueueSnapshot()[0]).toMatchObject({
        priority: 'next',
        prompt: expect.stringContaining(
          'Monitor "service readiness" stream ended',
        ),
      });
    });

    it('deduplicates: only enqueues one notification per execution', async () => {
      const handle = ExecutionLifecycleService.attachExecution(9999, {
        executionMethod: 'child_process',
        label: 'dup test',
        outputPath: '/tmp/out.txt',
        formatInjection: () => 'text',
        completionBehavior: 'inject',
      });

      ExecutionLifecycleService.background(9999);
      await handle.result;

      // Complete twice (shouldn't happen in practice, but tests dedup)
      // （訳）2 回完了させる（実際には起きないが、重複排除を確認するため）。
      // 【注意: 実装との差異】コメントでは「2 回完了させる」とあるが、実際の呼び出しは
      // completeWithResult の 1 回だけで、2 回目の完了は行っていない。
      ExecutionLifecycleService.completeWithResult(
        9999,
        createResult({ pid: 9999 }),
      );

      // Only 1 notification should be in the queue
      // （訳）キュー内の通知は 1 件だけのはず。
      expect(getCommandQueueLength()).toBe(1);
    });

    // 【補足】markNotified() で「通知済み」にすると、その後に完了しても通知を積まない。
    // 【推測】TaskOutput 等で既に結果をモデルに渡した場合の二重通知防止。
    it('markNotified suppresses future notification', async () => {
      const handle = ExecutionLifecycleService.attachExecution(8888, {
        executionMethod: 'child_process',
        label: 'mark test',
        outputPath: '/tmp/out.txt',
        formatInjection: () => 'text',
        completionBehavior: 'inject',
      });

      ExecutionLifecycleService.background(8888);
      await handle.result;

      // Mark as notified before completion
      // （訳）完了前に通知済みとしてマークする。
      ExecutionLifecycleService.markNotified(8888);

      ExecutionLifecycleService.completeWithResult(
        8888,
        createResult({ pid: 8888 }),
      );

      // Queue should be empty — notification was suppressed
      // （訳）キューは空のはず（通知が抑止された）。
      expect(getCommandQueueLength()).toBe(0);
    });

    it('does not enqueue notification for silent behavior', async () => {
      const handle = ExecutionLifecycleService.createExecution(
        '',
        undefined,
        'child_process',
        () => 'text',
        'silent cmd',
        'silent',
      );
      const executionId = handle.pid!;

      ExecutionLifecycleService.background(executionId);
      await handle.result;

      ExecutionLifecycleService.completeExecution(executionId);

      expect(getCommandQueueLength()).toBe(0);
    });

    it('does not enqueue notification for non-backgrounded execution', async () => {
      const handle = ExecutionLifecycleService.createExecution(
        '',
        undefined,
        'child_process',
        () => 'text',
        'fg cmd',
        'inject',
      );
      const executionId = handle.pid!;

      // Complete without backgrounding
      // （訳）バックグラウンド化せずに完了させる。
      // 【補足】フォアグラウンド完了の結果はツール結果としてそのまま返るので、別途の通知は不要。
      ExecutionLifecycleService.completeExecution(executionId);
      await handle.result;

      expect(getCommandQueueLength()).toBe(0);
    });

    it('includes outputPath in XML when provided via attachExecution', async () => {
      const handle = ExecutionLifecycleService.attachExecution(7777, {
        executionMethod: 'child_process',
        label: 'with path',
        outputPath: '/tmp/tasks/task-7777.output',
        formatInjection: () => 'text',
        completionBehavior: 'inject',
      });

      ExecutionLifecycleService.background(7777);
      await handle.result;

      ExecutionLifecycleService.completeWithResult(
        7777,
        createResult({ pid: 7777 }),
      );

      const snapshot = getCommandQueueSnapshot();
      expect(snapshot[0]?.prompt).toContain(
        '<output-file>/tmp/tasks/task-7777.output</output-file>',
      );
    });
  });
});
