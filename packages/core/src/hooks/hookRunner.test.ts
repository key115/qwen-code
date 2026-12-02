/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: hookRunner.ts の HookRunner（フックの実行エンジン）のユニットテスト。
// HookRunner は hookSystem.ts で生成され、hookEventHandler.ts から executeHooksParallel() /
// executeHooksSequential() が呼ばれる。ここでは主に command フック（子プロセスでシェルコマンドを実行）を
// 対象に、次を検証する:
//   1. 終了コードの契約（0=成功、2=ブロック＝stderr を理由にする、その他=非ブロッキングエラー）と
//      stdout/stderr の JSON・プレーンテキスト解釈
//   2. 子プロセスの環境変数（秘密値の除去、QWEN_PROJECT_DIR 等）、シェル選択、変数展開
//   3. タイムアウト・中断（AbortSignal）時のプロセス終了処理（cgroup 隔離ユニットとの順序を含む）
//   4. 並列/逐次実行、コールバック、逐次実行時の入力の受け渡し
//   5. 非同期（async）フック、ターン単位のスキルスナップショットの保持、出力サイズの上限など
// node:child_process の spawn/execFile は vi.mock でモックし、偽の子プロセスオブジェクトで
// stdout/stderr のデータや close イベントを模擬する。一部のテストは実プロセスを使う。
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runInNewContext } from 'node:vm';
import {
  hasTurnResourceWork,
  runWithTurnSkillSnapshot,
  type TurnSkillSnapshot,
} from '../skills/turn-skill-snapshot.js';
import { HookRunner } from './hookRunner.js';
import { HookCommandCgroup } from './hook-command-cgroup.js';
import {
  HookEventName,
  HookType,
  HooksConfigSource,
  MAX_USER_PROMPT_EXPANSION_ADDITIONAL_CONTEXT_LENGTH,
} from './types.js';
import type {
  CommandHookConfig,
  HookConfig,
  HookInput,
  PreToolUseInput,
  UserPromptExpansionInput,
  UserPromptSubmitInput,
} from './types.js';

// 【補足】vi.mock() のファクトリはファイル先頭へ巻き上げられるため、そこで使うモック関数は
// vi.hoisted() で先に作っておく。spawn/execFile は子プロセス起動、mockDebugLogger はログ出力の検証用。
const mockSpawn = vi.hoisted(() => vi.fn());
const mockExecFile = vi.hoisted(() => vi.fn());
const mockDebugLogger = vi.hoisted(() => ({
  isEnabled: () => false,
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));

// 【補足】node:child_process は本物を読み込んだ上で spawn と execFile だけを差し替える（部分モック）。
vi.mock('node:child_process', async () => {
  const actual = await vi.importActual('node:child_process');
  return {
    ...actual,
    spawn: mockSpawn,
    execFile: mockExecFile,
  };
});

vi.mock('../utils/debugLogger.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../utils/debugLogger.js')>()),
  createDebugLogger: () => mockDebugLogger,
}));

// Lets a test pin the platform shell (e.g. cmd.exe) that a hook without its
// own `shell` resolves to; unset, the real platform configuration is used.
//
// 日本語
// 独自の `shell` を指定していないフックが使うプラットフォームのシェル（例: cmd.exe）を、
// テストから固定できるようにする。未設定なら実際のプラットフォーム設定が使われる。
const shellConfigOverride = vi.hoisted(() => ({
  current: undefined as
    | import('../utils/shell-utils.js').ShellConfiguration
    | undefined,
}));

vi.mock('../utils/shell-utils.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../utils/shell-utils.js')>();
  return {
    ...actual,
    getShellConfiguration: () =>
      shellConfigOverride.current ?? actual.getShellConfiguration(),
  };
});

describe('HookRunner', () => {
  let hookRunner: HookRunner;

  beforeEach(() => {
    hookRunner = new HookRunner();
    vi.clearAllMocks();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  // 【補足】フックに stdin で渡す入力 JSON（HookInput）の最小限のダミー。
  const createMockInput = (overrides: Partial<HookInput> = {}): HookInput => ({
    session_id: 'test-session',
    transcript_path: '/test/transcript',
    cwd: '/test',
    hook_event_name: 'test-event',
    timestamp: '2024-01-01T00:00:00Z',
    ...overrides,
  });

  // Each stream emits its text, and the process closes, on a later tick.
  // 各ストリームは自分のテキストを、プロセスは close を、後のティック（setTimeout 0）で発行する。
  // 【補足】偽の子プロセス。HookRunner が on('data') / on('close') を登録した後にイベントが届くよう、
  // setTimeout で非同期に発火させる（同期で呼ぶとリスナー登録前に発火してしまうため）。
  const createMockProcess = (exitCode = 0, stdout = '', stderr = '') => {
    const stream = (text: string) => ({
      on: vi.fn((event: string, callback: (data: Buffer) => void) => {
        if (event === 'data' && text) {
          setTimeout(() => callback(Buffer.from(text)), 0);
        }
      }),
    });
    return {
      stdin: { on: vi.fn(), write: vi.fn(), end: vi.fn() },
      stdout: stream(stdout),
      stderr: stream(stderr),
      on: vi.fn((event: string, callback: (code: number) => void) => {
        if (event === 'close') {
          setTimeout(() => callback(exitCode), 0);
        }
      }),
      kill: vi.fn(),
      unref: vi.fn(),
    };
  };

  // 【補足】テスト側から任意のタイミングでイベント（emit）やデータ（emitData）を送れる偽の子プロセス。
  // 中断・タイムアウト中の状態など、時間順序が重要なケースで使う。
  const createControllableMockProcess = (pid = 4321) => {
    type Listener = (...args: unknown[]) => void;
    const listeners = new Map<string, Listener[]>();
    const createStream = () => {
      const dataListeners: Listener[] = [];
      return {
        on: vi.fn((event: string, callback: Listener) => {
          if (event === 'data') dataListeners.push(callback);
        }),
        destroy: vi.fn(),
        emitData: (data: Buffer) => {
          for (const listener of dataListeners) listener(data);
        },
      };
    };
    const mockProcess = {
      pid,
      stdin: { ...createStream(), write: vi.fn(), end: vi.fn() },
      stdout: createStream(),
      stderr: createStream(),
      killed: true,
      exitCode: null,
      signalCode: null,
      kill: vi.fn(),
      unref: vi.fn(),
      on: vi.fn((event: string, callback: Listener) => {
        const eventListeners = listeners.get(event) ?? [];
        eventListeners.push(callback);
        listeners.set(event, eventListeners);
        return mockProcess;
      }),
      emit: (event: string, ...args: unknown[]) => {
        for (const listener of listeners.get(event) ?? []) listener(...args);
      },
    };
    return mockProcess;
  };

  const cmd = (
    command: string,
    extra: Partial<CommandHookConfig> = {},
  ): CommandHookConfig => ({
    type: HookType.Command,
    command,
    source: HooksConfigSource.Project,
    ...extra,
  });

  // Scripts every spawn to return one createMockProcess() child.
  // すべての spawn 呼び出しが、createMockProcess() で作った同じ子プロセスを返すように設定する。
  const scriptSpawn = (...args: Parameters<typeof createMockProcess>) => {
    const mockProcess = createMockProcess(...args);
    mockSpawn.mockImplementation(() => mockProcess);
    return mockProcess;
  };

  const spawnControllable = (pid?: number) => {
    const mockProcess = createControllableMockProcess(pid);
    mockSpawn.mockReturnValue(mockProcess);
    return mockProcess;
  };

  // Runs `hook` (a command or a config) for `eventName`, PreToolUse by
  // default; a given event is also the input's hook_event_name.
  //
  // 日本語
  // `hook`（コマンド文字列または設定）を `eventName`（既定は PreToolUse）で実行する。
  // イベントを指定した場合は入力の hook_event_name にもそれを設定する。
  const execute = (
    hook: string | HookConfig,
    eventName?: HookEventName,
    signal?: AbortSignal,
  ) =>
    hookRunner.executeHook(
      typeof hook === 'string' ? cmd(hook) : hook,
      eventName ?? HookEventName.PreToolUse,
      createMockInput(eventName ? { hook_event_name: eventName } : {}),
      signal,
    );

  // 【補足】偽プロセスの終了コード・stdout・stderr を決めてからフックを実行する、最も多用するヘルパー。
  const runHook = (
    hook: string | HookConfig,
    exitCode = 0,
    stdout = '',
    stderr = '',
    eventName?: HookEventName,
  ) => {
    scriptSpawn(exitCode, stdout, stderr);
    return execute(hook, eventName);
  };

  // Runs one hook via `method`; each callback fires once, end with `success`.
  // `method` でフックを 1 つ実行する。各コールバック（開始・終了）は 1 回ずつ呼ばれ、終了時は `success` を伴う。
  const expectCallbacks = async (
    method: 'executeHooksParallel' | 'executeHooksSequential',
    hook: HookConfig,
    success: boolean,
  ) => {
    const onHookStart = vi.fn();
    const onHookEnd = vi.fn();
    const results = await hookRunner[method](
      [hook],
      HookEventName.PreToolUse,
      createMockInput(),
      onHookStart,
      onHookEnd,
    );
    expect(onHookStart).toHaveBeenCalledTimes(1);
    expect(onHookEnd).toHaveBeenCalledTimes(1);
    expect(onHookEnd).toHaveBeenCalledWith(
      hook,
      expect.objectContaining({ success }),
      0,
    );
    return results;
  };

  // 【補足】単一フックの実行 executeHook() を検証する中心のグループ。
  describe('executeHook', () => {
    // 【補足】waitForProcessTree（Linux の cgroup でフックの子孫プロセスまで待つ隔離モード）では、
    // cgroup ユニットの launch() に reapOnParentExit: true（親プロセスが死んだら子も回収する）を渡すこと。
    // HookCommandCgroup.create を spyOn で差し替え、実際の cgroup には触れない。
    it('opts the waitForProcessTree launcher into parent-death reaping', async () => {
      const launch = vi.fn().mockReturnValue({
        executable: process.execPath,
        args: ['--eval', 'process.exit(0)'],
        env: {},
      });
      const unit = {
        launch,
        waitForEmpty: vi.fn().mockResolvedValue(true),
        terminate: vi.fn().mockResolvedValue(undefined),
        remove: vi.fn(),
      } as unknown as HookCommandCgroup;
      vi.spyOn(HookCommandCgroup, 'create').mockReturnValue(unit);
      const mockProcess = scriptSpawn(0);
      // The cgroup path reads the launcher's joined marker from fd 3.
      // cgroup 経路では、ランチャーが cgroup に参加したことを示すマーカーをファイルディスクリプタ 3 から読む。
      (mockProcess as unknown as { stdio: unknown[] }).stdio = [
        null,
        null,
        null,
        { on: vi.fn() },
      ];

      const result = await hookRunner.executeHook(
        cmd('echo hi'),
        HookEventName.PreToolUse,
        createMockInput(),
        undefined,
        { waitForProcessTree: true, cgroupRoot: '/fake-root' },
      );

      expect(result.success).toBe(true);
      expect(launch).toHaveBeenCalledTimes(1);
      expect(launch.mock.calls[0][3]).toEqual({ reapOnParentExit: true });
    });

    // 【補足】cgroup ユニット付きでフックを起動し、実行中に AbortController で中断して、
    // kill（ランチャープロセスへのシグナル）と terminate（cgroup 全体の終了）の呼ばれた順序を記録するヘルパー。
    // covered = ランチャー自身がユニットの管理下にあるか（covers() の戻り値）。
    const cancelWithUnit = async (covered: boolean) => {
      const events: string[] = [];
      const removeReaper = vi.fn();
      const unit = {
        launch: vi.fn().mockReturnValue({
          executable: process.execPath,
          args: ['--eval', 'process.exit(0)'],
          env: {},
        }),
        covers: vi.fn().mockReturnValue(covered),
        terminate: vi.fn(async () => {
          events.push('terminate');
        }),
        waitForEmpty: vi.fn().mockResolvedValue(true),
        remove: vi.fn(),
        removeReaper,
      } as unknown as HookCommandCgroup;
      vi.spyOn(HookCommandCgroup, 'create').mockReturnValue(unit);
      const mockProcess = spawnControllable(4321);
      mockProcess.kill.mockImplementation(() => {
        events.push('kill');
        return true;
      });
      (mockProcess as unknown as { stdio: unknown[] }).stdio = [
        null,
        null,
        null,
        { on: vi.fn() },
      ];
      const controller = new AbortController();
      const resultPromise = hookRunner.executeHook(
        cmd('echo hi'),
        HookEventName.PreToolUse,
        createMockInput(),
        controller.signal,
        { waitForProcessTree: true, cgroupRoot: '/fake-root' },
      );
      await vi.waitFor(() => expect(mockSpawn).toHaveBeenCalled(), {
        timeout: 5_000,
      });
      controller.abort();
      mockProcess.emit('close', null);
      await resultPromise;
      return { events, removeReaper };
    };

    // 【補足】ランチャーがユニット管理下なら、先にユニットを terminate して中身を空にし、最後に kill する。
    // 回収用の登録（removeReaper）も解除されること。
    it('drains a covered launcher before the final kill on cancellation', async () => {
      const { events, removeReaper } = await cancelWithUnit(true);

      expect(events[0]).toBe('terminate');
      expect(events.at(-1)).toBe('kill');
      expect(removeReaper).toHaveBeenCalledWith(4321);
    });

    // 【補足】管理下にないランチャーは、先に kill で止めてからユニットを terminate する（逆順）。
    it('stops an uncovered launcher before terminating the unit', async () => {
      const { events } = await cancelWithUnit(false);

      expect(events[0]).toBe('kill');
      expect(events.indexOf('terminate')).toBeGreaterThan(0);
    });

    it('should return error when hook command is missing', async () => {
      const result = await execute('');

      expect(result.success).toBe(false);
      expect(result.error?.message).toBe('Command hook missing command');
    });

    it('should execute hook and return success for exit code 0', async () => {
      const result = await runHook('echo hello', 0, 'hello');

      expect(result.success).toBe(true);
      expect(result.stdout).toBe('hello');
      expect(mockSpawn).toHaveBeenCalled();
    });

    // 【補足】セキュリティのテスト。vi.stubEnv で一時的に環境変数を設定し、spawn に渡された env
    // （mockSpawn の第 3 引数 options.env）にデーモン用トークンが含まれないことを確認する。
    it('strips Qwen-internal daemon secrets from the hook child env (#6601)', async () => {
      vi.stubEnv('QWEN_SERVER_TOKEN', 'serve-secret');
      vi.stubEnv('QWEN_DAEMON_TOKEN', 'daemon-secret');
      try {
        await runHook('echo hello', 0, 'hello');

        const spawnOptions = mockSpawn.mock.calls[0][2];
        // A user-authored hook command is a child process launched on the
        // agent's behalf; internal daemon secrets must not leak into it.
        //
        // 日本語
        // ユーザーが書いたフックコマンドは、エージェントに代わって起動される子プロセスである。
        // 内部デーモンの秘密値がそこへ漏れてはならない。
        expect(spawnOptions.env['QWEN_SERVER_TOKEN']).toBeUndefined();
        expect(spawnOptions.env['QWEN_DAEMON_TOKEN']).toBeUndefined();
        // Benign inherited env and the hook's own vars are still present.
        // 無害な継承環境変数と、フック用の変数（QWEN_PROJECT_DIR 等）は残っていること。
        expect(spawnOptions.env['PATH']).toBeDefined();
        expect(spawnOptions.env['QWEN_PROJECT_DIR']).toBe('/test');
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it('should return failure for non-zero exit code', async () => {
      const result = await runHook('exit 1', 1, '', 'error');

      expect(result.success).toBe(false);
      expect(result.exitCode).toBe(1);
    });

    it('should parse JSON output from stdout', async () => {
      const output = JSON.stringify({
        decision: 'allow',
        systemMessage: 'test',
      });
      const result = await runHook('echo json', 0, output);

      expect(result.success).toBe(true);
      expect(result.output?.decision).toBe('allow');
      expect(result.output?.systemMessage).toBe('test');
    });

    // Exit code 2 ignores stdout, JSON included, and uses stderr as the reason.
    // 終了コード 2 では stdout（JSON であっても）を無視し、stderr を理由として使う。
    // 【補足】終了コード 2 は「ブロッキングエラー」の契約（Claude Code 互換）で、decision は 'deny' になる。
    it.each([
      [
        'should convert plain text to deny output on exit code 2',
        '',
        'error message',
      ],
      [
        'should ignore stdout on exit code 2 and use stderr only',
        'stdout should be ignored',
        'stderr error message',
      ],
      [
        'should not parse JSON on exit code 2',
        '{"decision":"allow"}',
        'blocking error',
      ],
    ])('%s', async (_title, stdout, stderr) => {
      const result = await runHook('exit 2', 2, stdout, stderr);

      expect(result.success).toBe(false);
      expect(result.output?.decision).toBe('deny');
      expect(result.output?.reason).toBe(stderr);
    });

    // 【補足】終了コード 2 でも stderr が JSON なら構造化出力として解釈し、additionalContext を保持すること。
    it('should parse JSON from stderr on exit code 2 to preserve additionalContext', async () => {
      const hookSpecificOutput = {
        hookEventName: 'PostToolUse',
        additionalContext: '[Hook] Tool execution blocked with context',
      };
      const stderr = JSON.stringify({
        decision: 'deny',
        reason: 'blocked by policy',
        hookSpecificOutput,
      });
      const result = await runHook('exit 2', 2, 'stdout ignored', stderr);

      expect(result.success).toBe(false);
      expect(result.output?.decision).toBe('deny');
      expect(result.output?.reason).toBe('blocked by policy');
      expect(result.output?.hookSpecificOutput).toEqual(hookSpecificOutput);
    });

    // 【補足】終了コード 2 で stderr が JSON でなければ、そのテキストを理由とするプレーンな deny にすること。
    it('should fall back to plain text when stderr JSON is invalid on exit code 2', async () => {
      const result = await runHook('exit 2', 2, '', 'plain blocking error');

      expect(result.success).toBe(false);
      expect(result.output?.decision).toBe('deny');
      expect(result.output?.reason).toBe('plain blocking error');
      expect(result.output?.hookSpecificOutput).toBeUndefined();
    });

    describe.each([
      HookEventName.Stop,
      HookEventName.SubagentStop,
      HookEventName.PreCompact,
    ])('%s command hook exits', (eventName) => {
      // 【補足】停止系イベント（Stop/SubagentStop/PreCompact）での終了コードの扱い。
      // 終了コード 2 なら stderr の JSON（continue/stopReason）を保ちつつ decision: 'deny' を付ける。
      // 終了コード 0 で continue: false を返すのは「正常な停止要求」であり、deny（ブロック）にはしない。
      it('preserves the exit code 2 block and structured stderr feedback', async () => {
        const feedback = { continue: false, stopReason: 'Run checks again' };
        const result = await runHook(
          'exit 2',
          2,
          '',
          JSON.stringify(feedback),
          eventName,
        );

        expect(result.output).toEqual({ ...feedback, decision: 'deny' });
      });

      it('blocks on exit code 2 with empty stderr', async () => {
        const result = await runHook('exit 2', 2, '', '', eventName);

        expect(result.output).toEqual({ decision: 'deny' });
      });

      it('leaves a successful stop request non-blocking', async () => {
        const feedback = { continue: false, stopReason: 'Done' };
        const result = await runHook(
          'echo json',
          0,
          JSON.stringify(feedback),
          '',
          eventName,
        );

        expect(result.output).toEqual(feedback);
      });
    });

    it.each([
      { level: 'error', msg: 'archive pending' },
      { decision: 'block', reason: '  ', msg: 'archive pending' },
    ])(
      'uses JSON stderr when a PreCompact exit code 2 provides no reason',
      async (feedback) => {
        // 【補足】PreCompact で終了コード 2 の stderr JSON に有効な reason が無い（未指定や空白のみ）場合、
        // stderr の JSON 文字列全体を理由として使い、ユーザーに何らかの説明が出るようにする。
        const stderr = JSON.stringify(feedback);
        const result = await runHook(
          'exit 2',
          2,
          '',
          stderr,
          HookEventName.PreCompact,
        );

        expect(result.output?.decision).toBe(feedback.decision ?? 'deny');
        expect(result.output?.reason).toBe(stderr);
      },
    );

    // 【補足】終了コード 1（0・2 以外）は非ブロッキングエラー: 処理は許可（allow）し、stderr を警告として表示する。
    it('should handle exit code 1 as non-blocking warning', async () => {
      const result = await runHook('exit 1', 1, '', 'warning');

      expect(result.success).toBe(false);
      expect(result.output?.decision).toBe('allow');
      expect(result.output?.systemMessage).toBe('Warning: warning');
    });

    it('should include duration in result', async () => {
      const result = await runHook('echo test', 0, 'test');

      expect(result.duration).toBeGreaterThanOrEqual(0);
    });

    // 【補足】子プロセスの 'error' イベント（起動失敗など）が来たら、例外を投げずに失敗結果を返すこと。
    it('should handle process error', async () => {
      mockSpawn.mockImplementation(() => ({
        stdin: { on: vi.fn(), write: vi.fn(), end: vi.fn() },
        stdout: { on: vi.fn() },
        stderr: { on: vi.fn() },
        on: vi.fn((event: string, callback: (error: Error) => void) => {
          if (event === 'error') callback(new Error('spawn error'));
        }),
        kill: vi.fn(),
      }));

      const result = await execute('echo test');

      expect(result.success).toBe(false);
      expect(result.error).toBeDefined();
    });

    it('should throw error for prompt hook without config', async () => {
      // hookRunner has no Config, so it cannot execute prompt hooks
      // この hookRunner は Config 無しで生成しているので、prompt フック（LLM 呼び出しが必要）は実行できない。
      const result = await execute({
        type: HookType.Prompt,
        prompt: 'Test prompt: $ARGUMENTS',
        source: HooksConfigSource.Project,
      });

      expect(result.success).toBe(false);
      expect(result.error?.message).toContain('Prompt hook requires Config');
    });
  });

  // 【補足】結果の outcome（success / non_blocking_error / blocking）の分類を検証する。
  // outcome は UI 表示や集約（hookAggregator.ts）でフック結果の種別を判断するのに使われる【推測】。
  describe('execution outcome', () => {
    it.each([
      ['reports success for exit code 0', 0, 'ok', '', 'success'],
      [
        'reports a non-blocking error for exit code 1',
        1,
        '',
        'oops',
        'non_blocking_error',
      ],
      ['reports blocking for exit code 2', 2, '', 'no', 'blocking'],
    ])('%s', async (_title, exitCode, stdout, stderr, outcome) => {
      const result = await runHook('run-hook', exitCode, stdout, stderr);

      expect(result.outcome).toBe(outcome);
    });

    it('reports a missing command as a non-blocking error with its exit code', async () => {
      const result = await runHook(
        'qwen-no-such-cmd-2f9a',
        127,
        '',
        'bash: qwen-no-such-cmd-2f9a: command not found',
      );

      expect(result.exitCode).toBe(127);
      expect(result.outcome).toBe('non_blocking_error');
      expect(result.output?.systemMessage).toMatch(/^Warning: /);
    });

    it('reports a spawn error as a non-blocking error', async () => {
      const mockProcess = spawnControllable();

      const resultPromise = execute('run-hook');
      mockProcess.emit('error', new Error('spawn failed'));
      const result = await resultPromise;

      expect(result.outcome).toBe('non_blocking_error');
    });

    // 【補足】HookRunner 自身が送っていないシグナルでプロセスが終了した（close の終了コードが null）場合は、
    // 「Hook killed by signal」の非ブロッキングエラーとして扱うこと。
    it('reports a signal it did not send as a non-blocking error', async () => {
      const mockProcess = spawnControllable();

      const resultPromise = execute('run-hook');
      mockProcess.emit('close', null);
      const result = await resultPromise;

      expect(result.error?.message).toBe('Hook killed by signal');
      expect(result.outcome).toBe('non_blocking_error');
    });
  });

  // 【補足】複数フックの並列実行 executeHooksParallel() と、入力の連鎖（chaining）を検証するグループ。
  describe('executeHooksParallel', () => {
    // 【補足】async フックを非同期レジストリへ引き渡す処理が例外を投げても、バッチ全体（Promise.all 相当）を
    // reject させず、そのフックだけを失敗結果として終了コールバックまで通すこと。
    it('ends an async hook whose hand-off throws instead of rejecting the batch', async () => {
      vi.spyOn(
        hookRunner.getAsyncRegistry(),
        'canAcceptMore',
      ).mockImplementation(() => {
        throw new Error('registry unavailable');
      });

      const results = await expectCallbacks(
        'executeHooksParallel',
        cmd('echo background', { async: true }),
        false,
      );

      expect(results).toHaveLength(1);
      expect(results[0].error?.message).toContain('registry unavailable');
    });

    it('should execute multiple hooks in parallel', async () => {
      scriptSpawn(0, 'result');

      const results = await hookRunner.executeHooksParallel(
        [cmd('echo hook1'), cmd('echo hook2')],
        HookEventName.PreToolUse,
        createMockInput(),
      );

      expect(results).toHaveLength(2);
      expect(results[0].success).toBe(true);
      expect(results[1].success).toBe(true);
    });

    it('should call onHookStart and onHookEnd callbacks', async () => {
      scriptSpawn(0, 'result');
      await expectCallbacks('executeHooksParallel', cmd('echo test'), true);
    });

    // Runs two hooks in sequence, the first printing `firstStdout`, and
    // returns the input the second one read from stdin.
    //
    // 日本語
    // 2 つのフックを順に実行し（1 つ目は `firstStdout` を出力する）、2 つ目が stdin から読んだ入力を返す。
    // 【補足】この describe は executeHooksParallel の名前だが、連鎖のテストは executeHooksSequential を使う
    // （入力の連鎖は逐次実行でしか起きないため）。2 つ目のプロセスの stdin.write の第 1 引数を JSON として読む。
    const chainedInput = async (
      firstStdout: string,
      input: UserPromptExpansionInput | UserPromptSubmitInput,
    ) => {
      const firstProcess = createMockProcess(0, firstStdout);
      const secondProcess = createMockProcess(0, 'result');
      mockSpawn
        .mockImplementationOnce(() => firstProcess)
        .mockImplementationOnce(() => secondProcess);

      await hookRunner.executeHooksSequential(
        [cmd('echo first'), cmd('echo second')],
        input.hook_event_name as HookEventName,
        input,
      );

      const secondInputJson = secondProcess.stdin.write.mock.calls[0]?.[0];
      expect(typeof secondInputJson).toBe('string');
      return JSON.parse(secondInputJson as string) as {
        prompt?: string;
        submitted_prompt?: string;
      };
    };
    const contextOutput = (hookEventName: string, additionalContext: string) =>
      JSON.stringify({
        hookSpecificOutput: { hookEventName, additionalContext },
      });
    const expansionInput = (): UserPromptExpansionInput => ({
      ...createMockInput({
        hook_event_name: HookEventName.UserPromptExpansion,
      }),
      command_name: 'custom',
      command_args: 'with args',
      prompt: 'Base prompt',
    });
    const submitInput = (): UserPromptSubmitInput => ({
      ...createMockInput({ hook_event_name: HookEventName.UserPromptSubmit }),
      prompt: 'Base prompt',
    });

    // 【補足】前のフックの additionalContext が、次のフックに渡る prompt の末尾に空行区切りで追加されること。
    it('should chain UserPromptExpansion additional context into the next hook input', async () => {
      const secondInput = await chainedInput(
        contextOutput('UserPromptExpansion', 'Hook context'),
        expansionInput(),
      );
      expect(secondInput.prompt).toBe('Base prompt\n\nHook context');
    });

    // 【補足】UserPromptSubmit では、フック出力に submitted_prompt（ユーザーが実際に送信したプロンプト）を
    // 偽装する値が含まれていても無視し、元の submitted_prompt を保つこと（改ざん防止）。
    // また UserPromptSubmit の文脈は XML をエスケープせずにそのまま連鎖される。
    it('should preserve submitted prompt while chaining UserPromptSubmit context', async () => {
      const secondInput = await chainedInput(
        JSON.stringify({
          hookSpecificOutput: {
            hookEventName: 'UserPromptSubmit',
            additionalContext: '<xml><item>raw</item></xml>',
            submitted_prompt: 'forged prompt',
          },
          submitted_prompt: 'another forged prompt',
        }),
        { ...submitInput(), submitted_prompt: 'Submitted prompt' },
      );
      expect(secondInput.prompt).toBe(
        'Base prompt\n\n<xml><item>raw</item></xml>',
      );
      expect(secondInput.submitted_prompt).toBe('Submitted prompt');
    });

    it('should chain plain-text UserPromptSubmit stdout into the next hook input', async () => {
      const secondInput = await chainedInput(
        'Plain hook context\n',
        submitInput(),
      );
      expect(secondInput.prompt).toBe('Base prompt\n\nPlain hook context');
    });

    it('should not append empty UserPromptSubmit additional context', async () => {
      const secondInput = await chainedInput(
        contextOutput('UserPromptSubmit', ''),
        submitInput(),
      );
      expect(secondInput.prompt).toBe('Base prompt');
    });

    // 【補足】UserPromptExpansion の文脈は、まず上限長で切り詰めてから HTML エスケープすること
    // （'<tag>' → '&lt;tag&gt;' で 5 文字が 11 文字に増えるため、最終的な長さは上限ちょうどになり、
    // 'x' は 10000 - 11 = 9989 文字残る）。順序が逆だとエスケープ後に途中で切れて壊れた実体参照が残り得る。
    it('should truncate UserPromptExpansion context before sanitizing it for chaining', async () => {
      const unsafeContext =
        '<tag>' +
        'x'.repeat(MAX_USER_PROMPT_EXPANSION_ADDITIONAL_CONTEXT_LENGTH);
      const secondInput = await chainedInput(
        contextOutput('UserPromptExpansion', unsafeContext),
        expansionInput(),
      );
      const chainedContext = secondInput.prompt?.replace('Base prompt\n\n', '');
      expect(chainedContext?.startsWith('&lt;tag&gt;')).toBe(true);
      expect(chainedContext).toContain('x'.repeat(9_989));
      expect(chainedContext).not.toContain('<tag>');
      expect(chainedContext).toHaveLength(
        MAX_USER_PROMPT_EXPANSION_ADDITIONAL_CONTEXT_LENGTH,
      );
    });
  });

  // 【補足】逐次実行 executeHooksSequential() と、前のフックの出力による次の入力の書き換えを検証する。
  describe('executeHooksSequential', () => {
    it('should execute hooks sequentially', async () => {
      scriptSpawn(0, 'result');

      const results = await hookRunner.executeHooksSequential(
        [cmd('echo first'), cmd('echo second')],
        HookEventName.PreToolUse,
        createMockInput(),
      );

      expect(results).toHaveLength(2);
      expect(results[0].success).toBe(true);
      expect(results[1].success).toBe(true);
    });

    it('should call onHookStart and onHookEnd callbacks', async () => {
      scriptSpawn(0, 'result');
      await expectCallbacks('executeHooksSequential', cmd('echo test'), true);
    });

    // The tool_input the second of two PreToolUse hooks reads from stdin.
    // 2 つの PreToolUse フックのうち、2 つ目が stdin から読む tool_input を返す。
    const nextToolInput = async (firstOutput: Record<string, unknown>) => {
      const secondProcess = createMockProcess(0, '{}');
      mockSpawn
        .mockImplementationOnce(() =>
          createMockProcess(0, JSON.stringify(firstOutput)),
        )
        .mockImplementationOnce(() => secondProcess);
      await hookRunner.executeHooksSequential(
        [cmd('echo first'), cmd('echo second')],
        HookEventName.PreToolUse,
        createMockInput({
          hook_event_name: HookEventName.PreToolUse,
          tool_input: { path: 'a', keep: true },
        } as Partial<HookInput>),
      );
      return JSON.parse(secondProcess.stdin.write.mock.calls[0]?.[0] as string)
        .tool_input;
    };

    // 【補足】updatedInput（Claude Code 互換の新形式）はツール入力全体の置き換え、旧形式の tool_input は
    // 既存入力へのマージとして扱う。両方あれば updatedInput が優先。updatedInput がオブジェクトでなければ
    // （配列など）無効として入力を変えない。以下 3 テストでこの規則を確認する。
    it('passes a PreToolUse updatedInput to the next hook as the whole input', async () => {
      expect(
        await nextToolInput({
          hookSpecificOutput: {
            updatedInput: { path: 'b' },
            tool_input: { legacy: true },
          },
        }),
      ).toEqual({ path: 'b' });
    });

    it('still merges the legacy tool_input into the next hook input', async () => {
      expect(
        await nextToolInput({
          hookSpecificOutput: { tool_input: { path: 'b' } },
        }),
      ).toEqual({ path: 'b', keep: true });
    });

    it('leaves the next hook input unchanged for an invalid updatedInput', async () => {
      expect(
        await nextToolInput({
          hookSpecificOutput: { updatedInput: ['b'], tool_input: { x: 1 } },
        }),
      ).toEqual({ path: 'a', keep: true });
    });

    // 【補足】関数フックは同一プロセス内で入力オブジェクトを直接受け取るため、前のフックが入力を書き換えても
    // 次のフックや呼び出し元の入力に影響しないよう、フックごとにコピーを渡すこと。
    it('gives each PreToolUse function hook its own input copy', async () => {
      const seen: unknown[] = [];
      const input = createMockInput({
        hook_event_name: HookEventName.PreToolUse,
        tool_input: { path: 'a' },
      } as Partial<HookInput>);
      const fn = (callback: (input: HookInput) => void): HookConfig => ({
        type: HookType.Function,
        errorMessage: 'failed',
        callback: async (hookInput) => {
          callback(hookInput);
          return true;
        },
      });
      await hookRunner.executeHooksSequential(
        [
          fn((hookInput) => {
            (hookInput as PreToolUseInput).tool_input['path'] = 'mutated';
          }),
          fn((hookInput) =>
            seen.push((hookInput as PreToolUseInput).tool_input),
          ),
        ],
        HookEventName.PreToolUse,
        input,
      );
      expect(seen).toEqual([{ path: 'a' }]);
      expect(input).toMatchObject({ tool_input: { path: 'a' } });
    });
  });

  // 【補足】フックの stdout/stderr を上限（1MB）で切り詰め、巨大出力でメモリを使い果たさないことを検証する。
  describe('output truncation', () => {
    // MAX_OUTPUT_LENGTH is 1MB; the large outputs are 2MB.
    // MAX_OUTPUT_LENGTH は 1MB。テストで流す大きな出力は 2MB。
    it('should truncate stdout when exceeding MAX_OUTPUT_LENGTH', async () => {
      const result = await runHook(
        'echo large',
        0,
        'x'.repeat(2 * 1024 * 1024),
      );

      expect(result.stdout?.length).toBeLessThanOrEqual(1024 * 1024);
    });

    it('should truncate stderr when exceeding MAX_OUTPUT_LENGTH', async () => {
      const largeOutput = 'x'.repeat(2 * 1024 * 1024);
      const result = await runHook('echo large', 0, '', largeOutput);

      expect(result.stderr?.length).toBeLessThanOrEqual(1024 * 1024);
    });

    it('should handle partial truncation gracefully', async () => {
      // Output exactly at the limit
      // 上限ちょうどの出力（切り詰められずにそのまま残る）。
      const result = await runHook('echo exact', 0, 'x'.repeat(1024 * 1024));

      expect(result.stdout?.length).toBe(1024 * 1024);
    });
  });

  // 【補足】expandCommand(): コマンド文字列中の $QWEN_PROJECT_DIR / $CLAUDE_PROJECT_DIR / $GEMINI_PROJECT_DIR
  // （プロジェクトディレクトリ）の扱いをシェル別に検証する。bash は環境変数として読めるので文字列を変えず、
  // PowerShell・cmd は $VAR 記法を解さないため、引用符付きのパスへ置換する。
  // runAndGetSpawn は spawn に渡された実行ファイル・最後の引数（コマンド本体）・環境変数を取り出すヘルパー。
  describe('expandCommand', () => {
    const runAndGetSpawn = async (
      hookConfig: HookConfig,
      cwd: string,
    ): Promise<{
      executable: string;
      command: string;
      env: NodeJS.ProcessEnv;
    }> => {
      scriptSpawn(0, 'result');

      await hookRunner.executeHook(
        hookConfig,
        HookEventName.PreToolUse,
        createMockInput({ cwd }),
      );

      const [executable, args, options] = mockSpawn.mock.calls[0];
      return {
        executable,
        command: args[args.length - 1], // Last arg is the command （最後の引数がコマンド本体）
        env: options.env,
      };
    };
    const powershell = (command: string) =>
      cmd(command, { shell: 'powershell' });

    it.each([
      'echo $CLAUDE_PROJECT_DIR',
      '"$QWEN_PROJECT_DIR/x.sh"',
      "'$GEMINI_PROJECT_DIR'",
    ])(
      'passes bash command %s through verbatim for bash to read the environment',
      async (hookCommand) => {
        const cwd = '/home/u/my proj';
        const { command, env } = await runAndGetSpawn(
          cmd(hookCommand, { shell: 'bash' }),
          cwd,
        );

        expect(command).toBe(hookCommand);
        expect(env['QWEN_PROJECT_DIR']).toBe(cwd);
        expect(env['CLAUDE_PROJECT_DIR']).toBe(cwd);
        expect(env['GEMINI_PROJECT_DIR']).toBe(cwd);
      },
    );

    it.each(['QWEN_PROJECT_DIR', 'CLAUDE_PROJECT_DIR', 'GEMINI_PROJECT_DIR'])(
      'replaces a bare $%s with the quoted project directory for PowerShell',
      async (variable) => {
        const { command } = await runAndGetSpawn(
          powershell(`& $${variable}/hook.ps1`),
          'C:\\Users\\u\\my proj',
        );

        expect(command).toBe("& 'C:\\Users\\u\\my proj'/hook.ps1");
      },
    );

    // 【補足】PowerShell の単一引用符文字列ではアポストロフィを '' と二重にしてエスケープする。
    // パスに ' を含んでもコマンドが壊れない（コマンド注入にもならない）ことの確認。
    it('doubles an apostrophe in the project directory for PowerShell', async () => {
      const { command } = await runAndGetSpawn(
        powershell('Write-Output $QWEN_PROJECT_DIR'),
        "C:\\Users\\o'brien\\proj",
      );

      expect(command).toBe("Write-Output 'C:\\Users\\o''brien\\proj'");
    });

    it('leaves $env:QWEN_PROJECT_DIR for PowerShell to read', async () => {
      const { command } = await runAndGetSpawn(
        powershell('Write-Output $env:QWEN_PROJECT_DIR'),
        'C:\\Users\\u\\proj',
      );

      expect(command).toBe('Write-Output $env:QWEN_PROJECT_DIR');
    });

    it.each([
      'QWEN_PROJECT_DIRS',
      'CLAUDE_PROJECT_DIRS',
      'GEMINI_PROJECT_DIRS',
    ])(
      'does not rewrite a longer variable name $%s for PowerShell',
      async (variable) => {
        // 【補足】$QWEN_PROJECT_DIRS のように前方一致するだけの別名は置換しないこと（単語境界の確認）。
        const { command } = await runAndGetSpawn(
          powershell(`Write-Output $${variable}`),
          'C:\\Users\\u\\proj',
        );

        expect(command).toBe(`Write-Output $${variable}`);
      },
    );

    // 【補足】shellConfigOverride でプラットフォームシェルを cmd.exe に固定し、3 つの変数すべてが
    // 二重引用符付きのパスに置換されることを確認する（finally で上書きを必ず元に戻す）。
    it('replaces all three variables with the quoted project directory for cmd', async () => {
      shellConfigOverride.current = {
        executable: 'cmd.exe',
        argsPrefix: ['/d', '/s', '/c'],
        shell: 'cmd',
      };
      try {
        const { executable, command } = await runAndGetSpawn(
          cmd(
            '$QWEN_PROJECT_DIR\\hooks\\check.cmd && echo $CLAUDE_PROJECT_DIR $GEMINI_PROJECT_DIR',
          ),
          'C:\\Users\\u\\my proj',
        );

        expect(executable).toBe('cmd.exe');
        expect(command).toBe(
          '"C:\\Users\\u\\my proj"\\hooks\\check.cmd && echo "C:\\Users\\u\\my proj" "C:\\Users\\u\\my proj"',
        );
      } finally {
        shellConfigOverride.current = undefined;
      }
    });

    it('should not modify command without placeholders', async () => {
      const { command } = await runAndGetSpawn(
        cmd('echo hello'),
        '/test/project',
      );

      expect(command).toBe('echo hello');
    });
  });

  // 【補足】convertPlainTextToHookOutput(): stdout が JSON オブジェクトでない場合の解釈規則を検証する。
  //   - SessionStart / UserPromptSubmit / UserPromptExpansion / PreCompact: プレーンテキストは
  //     additionalContext（モデルへ渡す追加文脈）として扱う。
  //   - その他のイベント: systemMessage（ユーザー向け表示）として扱う。
  //   - '{' で始まるのに JSON として壊れている出力は、文脈に昇格させずエラーにする（誤注入防止）。
  //   - stderr のフォールバックや失敗時の stdout は文脈に昇格させず警告として扱う。
  describe('convertPlainTextToHookOutput', () => {
    it('should convert plain text to allow output on success', async () => {
      const result = await runHook('echo text', 0, 'plain text response');

      expect(result.success).toBe(true);
      expect(result.output?.decision).toBe('allow');
      expect(result.output?.systemMessage).toBe('plain text response');
    });

    it.each([
      HookEventName.SessionStart,
      HookEventName.UserPromptSubmit,
      HookEventName.UserPromptExpansion,
      HookEventName.PreCompact,
    ])(
      'should route plain-text stdout to additionalContext on %s',
      async (eventName) => {
        const result = await runHook(
          'echo context',
          0,
          'context from hook\n',
          '',
          eventName,
        );

        expect(result.success).toBe(true);
        expect(result.output?.decision).toBe('allow');
        expect(result.output?.systemMessage).toBeUndefined();
        expect(result.output?.hookSpecificOutput).toEqual({
          hookEventName: eventName,
          additionalContext: 'context from hook',
        });
      },
    );

    it.each([
      HookEventName.PreToolUse,
      HookEventName.Stop,
      HookEventName.Notification,
    ])(
      'should keep plain-text stdout as a system message on %s',
      async (eventName) => {
        const result = await runHook(
          'echo text',
          0,
          'plain text response',
          '',
          eventName,
        );

        expect(result.output?.systemMessage).toBe('plain text response');
        expect(result.output?.hookSpecificOutput).toBeUndefined();
      },
    );

    it.each(['42', 'true', 'null', '[1, 2]'])(
      'should treat bare JSON value %s as plain text on SessionStart',
      async (text) => {
        // 【補足】数値・真偽値・null・配列は JSON として有効でも HookOutput（オブジェクト）ではないので、
        // プレーンテキストとして扱うこと。
        const result = await runHook(
          'echo value',
          0,
          text,
          '',
          HookEventName.SessionStart,
        );

        expect(result.output?.hookSpecificOutput).toEqual({
          hookEventName: HookEventName.SessionStart,
          additionalContext: text,
        });
      },
    );

    it('should keep a bare JSON value as a system message on PreToolUse', async () => {
      const result = await runHook('echo 42', 0, '42');

      expect(result.output?.systemMessage).toBe('42');
      expect(result.output?.hookSpecificOutput).toBeUndefined();
    });

    it('should still block on exit code 2 when stderr is a bare JSON value', async () => {
      const result = await runHook('echo 1 >&2; exit 2', 2, '', '1');

      expect(result.output?.decision).toBe('deny');
      expect(result.output?.reason).toBe('1');
    });

    // 【補足】JSON オブジェクトのつもりで書式を誤った出力（末尾カンマ・途中で切れたもの）は、
    // 文脈やメッセージにせず「Hook output is not valid JSON」の非ブロッキングエラーにすること。
    // 意図した decision（deny など）が無視されたことに気づけるようにするため。
    it('should not promote output shaped like a JSON object that fails to parse', async () => {
      const malformed = '{"decision": "deny",}';
      const result = await runHook(
        'echo malformed',
        0,
        malformed,
        '',
        HookEventName.UserPromptSubmit,
      );

      expect(result.output).toBeUndefined();
      expect(result.success).toBe(false);
      expect(result.outcome).toBe('non_blocking_error');
      expect(result.error?.message).toBe('Hook output is not valid JSON');
    });

    it('should treat truncated JSON on stdout as an error, not context', async () => {
      const result = await runHook(
        'echo truncated',
        0,
        '{"decision": ',
        '',
        HookEventName.UserPromptSubmit,
      );

      expect(result.output).toBeUndefined();
      expect(result.success).toBe(false);
      expect(result.outcome).toBe('non_blocking_error');
      expect(result.error?.message).toBe('Hook output is not valid JSON');
      expect(result.exitCode).toBe(0);
    });

    it('should still block on exit code 2 when stderr starts like broken JSON', async () => {
      const result = await runHook('exit 2', 2, '', '{"reason": ');

      expect(result.outcome).toBe('blocking');
      expect(result.output?.decision).toBe('deny');
      expect(result.output?.reason).toBe('{"reason":');
    });

    // 【補足】文脈に昇格させるテキストからは ANSI エスケープシーケンス（色指定など）を除去し、改行は残すこと。
    it('should strip terminal escapes from promoted context and keep newlines', async () => {
      const result = await runHook(
        'npm test --color=always',
        0,
        '\u001b[31mred\u001b[0m context\nline two\n',
        '',
        HookEventName.SessionStart,
      );

      expect(result.output?.hookSpecificOutput).toEqual({
        hookEventName: HookEventName.SessionStart,
        additionalContext: 'red context\nline two',
      });
    });

    it('should not promote the stderr fallback into SessionStart context', async () => {
      const result = await runHook(
        'echo noise >&2',
        0,
        '',
        'diagnostic noise',
        HookEventName.SessionStart,
      );

      expect(result.output?.systemMessage).toBe('diagnostic noise');
      expect(result.output?.hookSpecificOutput).toBeUndefined();
    });

    it('should keep plain-text stdout of a failed SessionStart hook as a warning', async () => {
      const result = await runHook(
        'echo partial && exit 1',
        1,
        'partial output',
        '',
        HookEventName.SessionStart,
      );

      expect(result.success).toBe(false);
      expect(result.output?.systemMessage).toBe('Warning: partial output');
      expect(result.output?.hookSpecificOutput).toBeUndefined();
    });

    it('should treat non-blocking non-zero exit codes as non-blocking warnings', async () => {
      const result = await runHook('exit 3', 3, '', 'error message');

      expect(result.success).toBe(false);
      expect(result.output?.decision).toBe('allow');
      expect(result.output?.systemMessage).toBe('Warning: error message');
    });

    it('should use stderr when stdout is empty on success', async () => {
      const result = await runHook('echo test', 0, '', 'stderr output');

      expect(result.output?.systemMessage).toBe('stderr output');
    });

    it('should handle empty output gracefully', async () => {
      const result = await runHook('echo test', 0, '', '');

      expect(result.output).toBeUndefined();
    });

    // 【補足】JSON 文字列の中に JSON が入った二重エンコード出力も、内側まで解析すること。
    it('should parse nested JSON strings', async () => {
      const nestedJson = JSON.stringify(JSON.stringify({ decision: 'allow' }));
      const result = await runHook('echo json', 0, nestedJson);

      expect(result.output?.decision).toBe('allow');
    });
  });

  // 【補足】タイムアウト・中断時に、フックの子プロセスだけでなく孫以下（プロセスツリー全体）を確実に
  // 終了させる処理を検証する大きなグループ。POSIX はプロセスグループ（負の PID）へシグナル、
  // Windows は taskkill /f /t、Linux の隔離モードは cgroup を使う。process.kill や execFile（taskkill）を
  // スタブ化し、プラットフォームも process.platform の getter を spyOn で差し替えて再現する。
  // parentExitSurvivingEvents は、親（qwen 本体）の終了後も完了まで走らせるべきイベント
  // （MessageDisplay / StopFailure / SessionDelete）。これらは親から独立した監視プロセス（supervisor）経由で起動する。
  describe('process tree cancellation', () => {
    const parentExitSurvivingEvents = [
      HookEventName.MessageDisplay,
      HookEventName.StopFailure,
      HookEventName.SessionDelete,
    ] as const;

    const hookConfig = cmd('long-running-command', { timeout: 10_000 });

    type KillImpl = (pid: number, signal?: string | number) => true;
    const errnoError = (code: string, message: string) =>
      Object.assign(new Error(message), { code });
    const createNoSuchProcessError = () =>
      errnoError('ESRCH', 'no such process');
    const eperm = () => errnoError('EPERM', 'operation not permitted');
    const einval = () => errnoError('EINVAL', 'EINVAL: invalid argument, kill');
    // process.kill stubs; killThrows throws makeError() for `signal` to `pid`.
    // process.kill のスタブ群。killThrows は `pid` への `signal` 送信時に makeError() を投げる。
    // 【補足】ESRCH = 該当プロセスなし、EPERM = 権限なし、EINVAL = 不正なシグナル（Node の errno コード）。
    const killOk = (): KillImpl => () => true;
    const killThrows =
      (
        pid: number,
        signal: string | number,
        makeError: () => Error,
      ): KillImpl =>
      (target, sig) => {
        if (target === pid && sig === signal) throw makeError();
        return true;
      };
    // The child's process group (-pid) is already gone when probed (signal 0).
    // 子のプロセスグループ（-pid）は、生存確認（シグナル 0）の時点で既に存在しない。
    const groupGone = (pid: number) =>
      killThrows(-pid, 0, createNoSuchProcessError);
    // The group answers probes as alive until it has been sent SIGKILL.
    // グループは SIGKILL を送られるまでは生存確認に「生きている」と応答する。
    const groupDiesOnSigkill = (pid: number): KillImpl => {
      let groupAlive = true;
      return (target, signal) => {
        if (target === -pid && signal === 0) {
          if (groupAlive) return true;
          throw createNoSuchProcessError();
        }
        if (target === -pid && signal === 'SIGKILL') groupAlive = false;
        return true;
      };
    };
    // The first liveness probe of `pid` passes (taskkill runs); others throw.
    // `pid` の最初の生存確認は成功し（taskkill が実行される）、2 回目以降は例外を投げる。
    const reprobeThrows = (pid: number, makeError: () => Error): KillImpl => {
      let probes = 0;
      return (target, signal) => {
        if (target === pid && signal === 0 && ++probes > 1) throw makeError();
        return true;
      };
    };

    // A controllable child on linux, with process.kill stubbed by kill(pid).
    // linux 上の制御可能な子プロセスを用意し、process.kill を kill(pid) でスタブ化する。
    const spawnLinuxChild = (
      kill: (pid: number) => KillImpl = groupGone,
      pid?: number,
    ) => {
      vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
      const mockProcess = spawnControllable(pid);
      const killSpy = vi
        .spyOn(process, 'kill')
        .mockImplementation(kill(mockProcess.pid));
      return { mockProcess, killSpy };
    };

    // Starts `hookConfig` with an abort signal and aborts it at once.
    // 中断シグナル（AbortSignal）付きで `hookConfig` を開始し、直後に中断する。
    // 【補足】abortAndClose はさらに子プロセスの close を発火させて実行を完了させる。
    // isSettled は Promise が決着したかを後から同期的に確かめるための関数を返す。
    const startAborted = (eventName?: HookEventName) => {
      const controller = new AbortController();
      const resultPromise = execute(hookConfig, eventName, controller.signal);
      controller.abort();
      return resultPromise;
    };
    const abortAndClose = (
      mockProcess: { emit: (event: string, ...args: unknown[]) => void },
      eventName?: HookEventName,
    ) => {
      const resultPromise = startAborted(eventName);
      mockProcess.emit('close', null);
      return resultPromise;
    };

    const isSettled = (promise: Promise<unknown>) => {
      let settled = false;
      void promise.then(() => {
        settled = true;
      });
      return () => settled;
    };
    type ParentEvent = 'exit' | NodeJS.Signals;
    const listenersOf = (event: ParentEvent) =>
      process.listeners(event as NodeJS.Signals) as Array<
        (arg: unknown) => void
      >;
    // The listener a hook added to `event` since `before` was captured.
    // `before` を取得した後に、フック実行が `event` に追加したリスナー。
    // 【補足】親プロセスの exit / シグナル時に子を片付けるリスナーが登録・解除されるかを調べるのに使う。
    // onTaskkill / expectTaskkilled は Windows の taskkill.exe 呼び出し（execFile）のモックと検証用。
    const addedListener = (event: ParentEvent, before: unknown[]) =>
      listenersOf(event).find((listener) => !before.includes(listener));

    type TaskkillCallback = (error: Error | null) => void;
    const onTaskkill = (handle: (callback: TaskkillCallback) => void) =>
      mockExecFile.mockImplementation(
        (
          _file: string,
          _args: string[],
          _options: object,
          callback: TaskkillCallback,
        ) => handle(callback),
      );
    const expectTaskkilled = (pid: number) =>
      expect(mockExecFile).toHaveBeenCalledWith(
        expect.stringMatching(/\\System32\\taskkill\.exe$/i),
        ['/f', '/t', '/pid', String(pid)],
        expect.anything(),
        expect.any(Function),
      );
    const expectNotTaskkilled = (pid: number) =>
      expect(mockExecFile).not.toHaveBeenCalledWith(
        expect.anything(),
        ['/f', '/t', '/pid', String(pid)],
        expect.anything(),
        expect.anything(),
      );

    it.each(parentExitSurvivingEvents)(
      'uses a detached parent-independent supervisor for synchronous and async %s hooks',
      async (eventName) => {
        // 【補足】親終了後も走るべきイベントでは、フックを直接 spawn せず、Node（process.execPath --eval）の
        // 監視スクリプトを起動して、その中でフックを動かすこと。stdio は fd 3 の pipe だけを親との通信に使う。
        mockSpawn.mockImplementation(() => createMockProcess());

        await execute(hookConfig, eventName);
        await execute({ ...hookConfig, async: true }, eventName);

        expect(mockSpawn).toHaveBeenCalledTimes(2);
        for (const call of mockSpawn.mock.calls) {
          expect(call[0]).toBe(process.execPath);
          expect(call[1]).toContain('--eval');
          expect(call[2].stdio).toEqual(['ignore', 'ignore', 'ignore', 'pipe']);
          expect(call[2].detached).toBe(true);
        }
        for (const result of mockSpawn.mock.results) {
          expect(result.value.unref).toHaveBeenCalledOnce();
        }
      },
    );

    // 【補足】監視プロセスへは入力 JSON を一時ファイル経由で渡す。spawn 自体が例外を投げた場合でも、
    // その一時ファイルを残さず削除すること（TMPDIR を一時ディレクトリに向けて、空であることを確認）。
    it('removes staged input when the supervisor spawn throws', async () => {
      const tempDir = await mkdtemp(join(tmpdir(), 'qwen-hook-spawn-error-'));
      vi.stubEnv('TMPDIR', tempDir);
      mockSpawn.mockImplementation(() => {
        throw new Error('spawn failed');
      });

      try {
        const result = await execute(hookConfig, HookEventName.SessionDelete);

        expect(result.error?.message).toBe('spawn failed');
        expect(await readdir(tempDir)).toEqual([]);
      } finally {
        vi.unstubAllEnvs();
        await rm(tempDir, { recursive: true, force: true });
      }
    });

    // 【補足】通常イベントの async フック（親プロセスと寿命を共にする）は監視プロセスを使わず、
    // stdin/stdout/stderr を pipe にして出力を取り込むこと。
    it('keeps output capture for process-scoped async hooks', async () => {
      await runHook({ ...hookConfig, async: true });

      expect(mockSpawn.mock.calls[0][2].stdio).toEqual([
        'pipe',
        'pipe',
        'pipe',
      ]);
    });

    it.each(parentExitSurvivingEvents)(
      'still cancels a parent-exit-surviving %s hook',
      async (eventName) => {
        // 【補足】親終了後も走る種類のフックでも、明示的な中断（AbortSignal）ではプロセスグループへ SIGTERM を送ること。
        const { mockProcess, killSpy } = spawnLinuxChild();

        const result = await abortAndClose(mockProcess, eventName);

        expect(result.error?.message).toBe(
          'Hook execution cancelled (aborted)',
        );
        expect(killSpy).toHaveBeenCalledWith(-mockProcess.pid, 'SIGTERM');
      },
    );

    // Aborts a Windows hook whose supervisor reported `survivingPid` over fd 3,
    // with process.kill stubbed by `kill`, taskkill failing if `taskkillFails`,
    // and the supervisor already exited if `supervisorExitCode` is given.
    //
    // 日本語
    // 監視プロセスが fd 3 経由で `survivingPid`（実際のフックの PID）を報告した Windows のフックを中断する。
    // process.kill は `kill` でスタブ化し、`taskkillFails` なら taskkill を失敗させ、
    // `supervisorExitCode` が与えられれば監視プロセスは既に終了しているものとする。
    // 【補足】Windows では PID が終了直後に再利用され得る（#6067）ため、以下のテスト群は
    // 「生存確認（kill(pid, 0)）→ taskkill → 失敗時の再確認 → SIGKILL フォールバック」の各分岐で、
    // 無関係なプロセスを誤って殺さないこと、かつフックのツリーを取り残さないこと（#11303）を検証する。
    const cancelWindowsSurvivingHook = async (
      survivingPid: number,
      {
        kill = killOk(),
        taskkillFails = false,
        eventName = HookEventName.StopFailure,
        supervisorExitCode,
      }: {
        kill?: KillImpl;
        taskkillFails?: boolean;
        eventName?: (typeof parentExitSurvivingEvents)[number];
        supervisorExitCode?: number;
      } = {},
    ) => {
      vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
      const killSpy = vi.spyOn(process, 'kill').mockImplementation(kill);
      onTaskkill((callback) =>
        callback(taskkillFails ? new Error('ERROR_ACCESS_DENIED') : null),
      );
      const statusListeners: Array<(chunk: Buffer) => void> = [];
      const mockProcess = createControllableMockProcess();
      (mockProcess as unknown as { stdio: unknown[] }).stdio = [
        null,
        null,
        null,
        {
          on: vi.fn((event: string, callback: (chunk: Buffer) => void) => {
            if (event === 'data') statusListeners.push(callback);
          }),
          unref: vi.fn(),
        },
      ];
      mockSpawn.mockReturnValue(mockProcess);
      const controller = new AbortController();
      const resultPromise = execute(hookConfig, eventName, controller.signal);
      for (const listener of statusListeners) {
        listener(Buffer.from(`pid:${survivingPid}\n`));
      }
      if (supervisorExitCode !== undefined) {
        (mockProcess as unknown as { exitCode: number }).exitCode =
          supervisorExitCode;
      }
      controller.abort();
      mockProcess.emit('close', supervisorExitCode ?? null);
      await resultPromise;
      return { killSpy, mockProcess };
    };

    it.each(parentExitSurvivingEvents)(
      'tree-kills the surviving %s hook on Windows instead of leaving it behind',
      async (eventName) => {
        // terminateSurvivingHookProcessGroup used to return at once on win32,
        // so nothing reaped the hook's cmd.exe tree: the detached supervisor
        // may be gone, leaving the shell outside its own tree kill (#11303).
        //
        // 日本語
        // 以前の terminateSurvivingHookProcessGroup は win32 では即座に return していたため、
        // フックの cmd.exe ツリーを誰も回収しなかった: 切り離された監視プロセスは既に消えている
        // 可能性があり、シェルがそのツリー kill の対象外に残ってしまう（#11303）。
        const survivingPid = 9911;
        const { killSpy } = await cancelWindowsSurvivingHook(survivingPid, {
          eventName,
        });

        expect(mockExecFile).toHaveBeenCalledWith(
          expect.stringMatching(/\\System32\\taskkill\.exe$/i),
          ['/f', '/t', '/pid', String(survivingPid)],
          expect.objectContaining({ windowsHide: true }),
          expect.any(Function),
        );
        // No pid SIGKILL after a successful taskkill: the dead pid is at once
        // recyclable, so it would hit an unrelated process (#6067).
        // taskkill 成功後に PID への SIGKILL は送らない: 終了した PID は即座に再利用され得るので、
        // 無関係なプロセスに当たってしまう（#6067）。
        expect(killSpy).not.toHaveBeenCalledWith(survivingPid, 'SIGKILL');
        // Nor the POSIX group path: it signals -pid, then signalFallback the
        // positive pid with no liveness re-probe at all.
        // POSIX のグループ経路も使わない: そちらは -pid にシグナルを送った後、生存の再確認を一切せずに
        // 正の PID へ signalFallback するため。
        expect(killSpy).not.toHaveBeenCalledWith(
          -survivingPid,
          expect.anything(),
        );
      },
    );

    it('does not taskkill a surviving Windows hook whose pid already exited', async () => {
      // Windows has no process group, so taskkilling an exited pid could hit a
      // recycled one (#6067 collateral kill); the liveness probe guards it.
      // Windows にはプロセスグループが無いので、終了済み PID を taskkill すると再利用された別プロセスに
      // 当たり得る（#6067 の巻き添え kill）。生存確認がそれを防ぐ。
      const survivingPid = 9912;
      await cancelWindowsSurvivingHook(survivingPid, {
        kill: killThrows(survivingPid, 0, createNoSuchProcessError),
      });

      expectNotTaskkilled(survivingPid);
      // The proven-gone skip stays silent; only an unknown probe failure warns.
      // 終了が確認できた（ESRCH）ためのスキップでは警告しない。原因不明の確認失敗のときだけ警告する。
      expect(mockDebugLogger.warn).not.toHaveBeenCalledWith(
        expect.stringContaining(`surviving hook ${survivingPid}`),
      );
    });

    it('does not taskkill an exited Windows hook supervisor', async () => {
      const { mockProcess } = await cancelWindowsSurvivingHook(9913, {
        supervisorExitCode: 0,
      });

      expectNotTaskkilled(mockProcess.pid);
      // The surviving pid is still reaped though the supervisor exited: gating
      // the reap on `survivingHookPid && child.exitCode === null` would skip
      // it, leaving the hook's cmd.exe tree running.
      //
      // 日本語
      // 監視プロセスが終了していても、残っているフックの PID は回収する: 回収の条件を
      // `survivingHookPid && child.exitCode === null` にすると回収がスキップされ、
      // フックの cmd.exe ツリーが動き続けてしまう。
      expectTaskkilled(9913);
    });

    it('falls back to a direct SIGKILL when taskkill of a surviving Windows hook fails', async () => {
      // taskkillProcessTree resolves false when execFile errors (e.g.
      // ERROR_ACCESS_DENIED from an elevated or AV-intercepted System32) or
      // passes its 2s timeout; ignoring that leaves the cmd.exe tree unreaped.
      //
      // 日本語
      // taskkillProcessTree は execFile がエラーになったとき（例: 管理者権限で動いている、または
      // ウイルス対策ソフトに横取りされた System32 による ERROR_ACCESS_DENIED）や、2 秒のタイムアウトを
      // 過ぎたときに false で解決する。これを無視すると cmd.exe ツリーが回収されずに残る。
      const survivingPid = 9913;
      const { killSpy } = await cancelWindowsSurvivingHook(survivingPid, {
        taskkillFails: true,
      });

      // The liveness probe (signal 0) passed, so taskkill was attempted.
      // 生存確認（シグナル 0）が通ったので、taskkill が試みられた。
      expectTaskkilled(survivingPid);
      expect(killSpy).toHaveBeenCalledWith(survivingPid, 'SIGKILL');
    });

    it('does not directly SIGKILL a surviving Windows hook pid that taskkill reported dead', async () => {
      // taskkillProcessTree also resolves false for an already-dead pid, and a
      // pid fallback could then hit a recycled pid (#6067): the liveness
      // re-probe after taskkill must skip it.
      //
      // 日本語
      // taskkillProcessTree は既に終了した PID に対しても false で解決するので、そのまま PID への
      // フォールバックを行うと再利用された PID に当たり得る（#6067）: taskkill 後の生存再確認で
      // それをスキップしなければならない。
      const survivingPid = 9914;
      const { killSpy } = await cancelWindowsSurvivingHook(survivingPid, {
        kill: reprobeThrows(survivingPid, createNoSuchProcessError),
        taskkillFails: true,
      });

      expectTaskkilled(survivingPid);
      expect(killSpy).not.toHaveBeenCalledWith(survivingPid, 'SIGKILL');
    });

    it('warns and skips the SIGKILL fallback when the liveness re-probe fails unexpectedly', async () => {
      // The re-probe classifies like the first probe: an errno other than
      // ESRCH (gone) or EPERM/EACCES (alive but denied) proves nothing, so the
      // fallback is skipped (#6067 recycled-pid risk) — but with a warning, or
      // a host-level probe failure leaves the cmd.exe tree running untraced.
      //
      // 日本語
      // 再確認も最初の確認と同じ規則で分類する: ESRCH（終了済み）や EPERM/EACCES（生存しているが
      // 拒否された）以外の errno は何も証明しないので、フォールバックはスキップする（#6067 の PID 再利用の
      // 危険）。ただし警告は出す。さもないとホスト側の確認失敗により、cmd.exe ツリーが痕跡なく動き続ける。
      const survivingPid = 9919;
      const { killSpy } = await cancelWindowsSurvivingHook(survivingPid, {
        kill: reprobeThrows(survivingPid, einval),
        taskkillFails: true,
      });

      const probes = killSpy.mock.calls.filter(
        ([target, signal]) => target === survivingPid && signal === 0,
      );
      expect(probes).toHaveLength(2);
      expect(killSpy).not.toHaveBeenCalledWith(survivingPid, 'SIGKILL');
      expect(mockDebugLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining(`surviving hook ${survivingPid}`),
      );
      expect(mockDebugLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining('EINVAL'),
      );
    });

    it('still reaps a surviving Windows hook whose liveness probe is denied', async () => {
      // On Windows an elevated or protected hook fails process.kill(pid, 0)
      // with EPERM, not ESRCH: it exists but cannot be opened. That is alive;
      // treating it as dead would leave its cmd.exe tree running (#11303).
      //
      // 日本語
      // Windows では、管理者権限や保護付きで動くフックへの process.kill(pid, 0) は ESRCH ではなく
      // EPERM で失敗する: 存在はするが開けない。これは「生存中」であり、終了扱いすると
      // その cmd.exe ツリーが動き続けてしまう（#11303）。
      const survivingPid = 9915;
      await cancelWindowsSurvivingHook(survivingPid, {
        kill: killThrows(survivingPid, 0, eperm),
      });

      expectTaskkilled(survivingPid);
    });

    it('does not taskkill a surviving Windows hook whose liveness probe fails unexpectedly', async () => {
      // A probe error other than ESRCH (gone) or EPERM/EACCES (exists but
      // denied) proves nothing, so the reap skips the pid (#6067 recycled-pid
      // risk) — but must warn, or a host-level probe failure leaves the
      // cmd.exe tree running (#11303) untraced.
      //
      // 日本語
      // ESRCH（終了済み）や EPERM/EACCES（存在するが拒否）以外の確認エラーは何も証明しないので、
      // 回収処理はその PID をスキップする（#6067 の PID 再利用の危険）。ただし警告は必須で、さもないと
      // ホスト側の確認失敗により cmd.exe ツリーが痕跡なく動き続ける（#11303）。
      const survivingPid = 9916;
      await cancelWindowsSurvivingHook(survivingPid, {
        kill: killThrows(survivingPid, 0, einval),
      });

      expectNotTaskkilled(survivingPid);
      expect(mockDebugLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining(`surviving hook ${survivingPid}`),
      );
      // The errno is the datum that tells EMFILE (our handle budget) apart
      // from ENOMEM (the host) or libuv's UV_UNKNOWN; the warn must carry it.
      // errno こそが、EMFILE（自プロセスのハンドル上限）と ENOMEM（ホスト側）や libuv の UV_UNKNOWN を
      // 見分ける手がかりなので、警告には必ず含めること。
      expect(mockDebugLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining('EINVAL'),
      );
    });

    it('warns when the SIGKILL fallback is refused for a surviving Windows hook', async () => {
      // An elevated or AV-protected hook refuses OpenProcess(PROCESS_TERMINATE)
      // with EPERM, like the probe. The re-probe said alive, so a silent
      // refusal would be a #11303-class leak with no log line.
      //
      // 日本語
      // 管理者権限やウイルス対策ソフトに保護されたフックは、生存確認と同様に
      // OpenProcess(PROCESS_TERMINATE) を EPERM で拒否する。再確認では生存中と出ているので、
      // 拒否を黙って流すとログにも残らない #11303 と同種のプロセス取り残しになる。
      const survivingPid = 9917;
      const { killSpy } = await cancelWindowsSurvivingHook(survivingPid, {
        kill: killThrows(survivingPid, 'SIGKILL', eperm),
        taskkillFails: true,
      });

      expect(killSpy).toHaveBeenCalledWith(survivingPid, 'SIGKILL');
      expect(mockDebugLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining(
          `SIGKILL fallback failed for surviving hook ${survivingPid}`,
        ),
      );
    });

    it('stays silent when the SIGKILL fallback finds the surviving Windows hook already gone', async () => {
      const survivingPid = 9918;
      const { killSpy } = await cancelWindowsSurvivingHook(survivingPid, {
        kill: killThrows(survivingPid, 'SIGKILL', createNoSuchProcessError),
        taskkillFails: true,
      });

      expect(killSpy).toHaveBeenCalledWith(survivingPid, 'SIGKILL');
      expect(mockDebugLogger.warn).not.toHaveBeenCalledWith(
        expect.stringContaining('SIGKILL fallback failed'),
      );
    });

    // 【補足】POSIX ではフックを detached（新しいプロセスグループ）で起動して後でグループごと終了できるようにするが、
    // 正常終了時にはシグナルを一切送らないこと。windowsHide は Windows 限定のフラグであることも確認する。
    it('owns a POSIX process group without signalling it on normal completion', async () => {
      const killSpy = vi.spyOn(process, 'kill');

      const result = await runHook(hookConfig, 0, 'done');

      expect(result.success).toBe(true);
      expect(mockSpawn.mock.calls[0][2].detached).toBe(
        process.platform !== 'win32',
      );
      // Hiding the console is a Windows-only flag: nothing changes for POSIX
      // users, who keep the process group they rely on for cancellation.
      // コンソールを隠すのは Windows 専用のフラグ: POSIX の利用者には何も変わらず、
      // キャンセルに使うプロセスグループもそのまま保たれる。
      expect(mockSpawn.mock.calls[0][2].windowsHide).toBe(
        process.platform === 'win32',
      );
      expect(killSpy).not.toHaveBeenCalled();
    });

    // 【補足】フック実行中は親プロセスの exit / SIGHUP 等にリスナーを登録し、親が終了したら
    // 実行中のフックのプロセスグループへ SIGKILL を送ること。フック終了後はリスナーを元どおり解除すること
    // （リスナーが溜まるとメモリリークや MaxListeners 警告の原因になる）。
    it('force-kills an active POSIX hook group when the parent exits', async () => {
      const events = [
        'exit',
        'SIGHUP',
        'SIGINT',
        'SIGQUIT',
        'SIGTERM',
      ] as const;
      const listenersBefore = events.map((event) => listenersOf(event));
      const { mockProcess, killSpy } = spawnLinuxChild(killOk);

      const resultPromise = execute(hookConfig);
      const exitListener = addedListener('exit', listenersBefore[0]);

      expect(exitListener).toBeDefined();
      exitListener?.(0);
      expect(killSpy).toHaveBeenCalledWith(-mockProcess.pid, 'SIGKILL');

      mockProcess.emit('close', null);
      await resultPromise;
      events.forEach((event, i) =>
        expect(listenersOf(event)).toEqual(listenersBefore[i]),
      );
    });

    it.each([0, 1, -1, -42, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1])(
      'never signals a process group for invalid child PID %s',
      async (pid) => {
        // 【補足】安全のためのテスト。PID が 0・1・負数・小数・NaN・Infinity・安全な整数範囲外のとき、
        // kill(-pid) は「全プロセス」や「init」など意図しない対象に届き得るので、一切シグナルを送らないこと。
        const before = process.listeners('exit');
        const { mockProcess: child, killSpy } = spawnLinuxChild(killOk, pid);
        const controller = new AbortController();
        const result = execute(hookConfig, undefined, controller.signal);
        try {
          addedListener('exit', before)?.(0);
          controller.abort();
        } finally {
          child.emit('close', null);
          await result;
        }
        expect(killSpy).not.toHaveBeenCalled();
        expect(process.listeners('exit')).toEqual(before);
        // A rejected pid leaves the group running, so the skip must not vanish
        // without a trace. 0 and NaN are already short-circuited by the `!pid`
        // branch in terminatePosixHookProcessTree and never reach this guard.
        //
        // 日本語
        // 拒否した PID のグループは動き続けるので、スキップしたことを痕跡なく消してはならない（警告を出す）。
        // 0 と NaN は terminatePosixHookProcessTree の `!pid` 分岐で既に打ち切られ、このガードには届かない。
        if (pid) {
          expect(mockDebugLogger.warn).toHaveBeenCalledWith(
            expect.stringContaining(
              `hook process group ${pid}: not a safe integer greater than 1`,
            ),
          );
        }
      },
    );

    // 【補足】アプリ側が SIGTERM ハンドラーを持っている場合、フック側のハンドラーは子のグループを kill するだけで、
    // 自分自身へ SIGTERM を再送出（re-raise）しないこと。終了処理はアプリのハンドラーに任せる。
    it('kills active hooks while leaving parent signals to an application handler', async () => {
      const exitListenersBefore = process.listeners('exit');
      const listenersBefore = process.listeners('SIGTERM');
      const { mockProcess, killSpy } = spawnLinuxChild(killOk);
      const applicationHandler = vi.fn();
      process.on('SIGTERM', applicationHandler);

      try {
        const resultPromise = execute(hookConfig);
        const hookSignalHandler = process
          .listeners('SIGTERM')
          .find(
            (listener) =>
              listener !== applicationHandler &&
              !listenersBefore.includes(listener),
          );
        const exitListener = addedListener('exit', exitListenersBefore);

        expect(hookSignalHandler).toBeDefined();
        expect(exitListener).toBeDefined();
        hookSignalHandler?.('SIGTERM');
        expect(killSpy).toHaveBeenCalledWith(-mockProcess.pid, 'SIGKILL');
        expect(killSpy).not.toHaveBeenCalledWith(process.pid, 'SIGTERM');
        expect(process.listeners('exit')).toContain(exitListener);

        mockProcess.emit('close', 0);
        await resultPromise;
      } finally {
        process.removeListener('SIGTERM', applicationHandler);
      }
    });

    it.each(['SIGHUP', 'SIGINT', 'SIGQUIT'] as const)(
      'force-kills active hooks and re-raises %s when unhandled',
      async (signal) => {
        // 【補足】他にハンドラーが無いシグナルでは、子を kill した後に自分へ同じシグナルを再送出し、
        // 既定の動作（プロセス終了）を保つこと。リスナーを登録したことで終了しなくなる副作用を防ぐ。
        const listenersBefore = process.listeners(signal);
        const { mockProcess, killSpy } = spawnLinuxChild(killOk);

        const resultPromise = execute(hookConfig);
        const hookSignalHandler = addedListener(signal, listenersBefore);

        expect(hookSignalHandler).toBeDefined();
        hookSignalHandler?.(signal);
        expect(killSpy).toHaveBeenCalledWith(-mockProcess.pid, 'SIGKILL');
        expect(killSpy).toHaveBeenCalledWith(process.pid, signal);

        mockProcess.emit('close', null);
        await resultPromise;
      },
    );

    // 【補足】2 つのフックが同時に動いていて片方が先に終わっても、もう片方が動いている間は
    // 親終了時の後始末リスナーを解除しないこと（参照カウント的な管理の確認）。
    it('keeps parent cleanup registered while another hook is active', async () => {
      vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
      const exitListenersBefore = process.listeners('exit');
      const firstProcess = createControllableMockProcess(4321);
      const secondProcess = createControllableMockProcess(4322);
      mockSpawn
        .mockReturnValueOnce(firstProcess)
        .mockReturnValueOnce(secondProcess);
      const killSpy = vi.spyOn(process, 'kill').mockReturnValue(true);

      const firstResult = execute(hookConfig);
      const secondResult = execute(hookConfig);
      firstProcess.emit('close', 0);
      await firstResult;
      const exitListener = addedListener('exit', exitListenersBefore);

      expect(exitListener).toBeDefined();
      exitListener?.(0);
      expect(killSpy).toHaveBeenCalledWith(-secondProcess.pid, 'SIGKILL');

      secondProcess.emit('close', 0);
      await secondResult;
    });

    // 【補足】中断時はまずグループへ SIGTERM、2 秒（2000ms）経ってもグループが残っていれば SIGKILL へ昇格する。
    // 直接の子（root）が閉じた後でも孫が残っていれば昇格すること、結果は 2 秒経つまで確定しないことを、
    // フェイクタイマー（vi.useFakeTimers / advanceTimersByTimeAsync）で時間を進めて確認する。
    it('escalates to SIGKILL for the process group even after the root closes', async () => {
      vi.useFakeTimers();
      const { mockProcess, killSpy } = spawnLinuxChild(groupDiesOnSigkill);

      const resultPromise = startAborted();
      mockProcess.emit('close', null);
      const resolved = isSettled(resultPromise);
      await vi.advanceTimersByTimeAsync(1999);
      expect(resolved()).toBe(false);
      expect(killSpy.mock.calls).not.toContainEqual([
        -mockProcess.pid,
        'SIGKILL',
      ]);
      await vi.advanceTimersByTimeAsync(1);
      const result = await resultPromise;

      expect(result.error?.message).toBe('Hook execution cancelled (aborted)');
      expect(result.outcome).toBe('cancelled');
      expect(killSpy.mock.calls).toContainEqual([-mockProcess.pid, 'SIGTERM']);
      expect(killSpy.mock.calls).toContainEqual([-mockProcess.pid, 'SIGKILL']);
    });

    // 【補足】SIGTERM の時点でグループが終了していれば（既定の groupGone スタブ）、SIGKILL へは昇格しないこと。
    it('does not send SIGKILL when the process group exits after SIGTERM', async () => {
      const { mockProcess, killSpy } = spawnLinuxChild();

      const result = await abortAndClose(mockProcess);

      expect(result.error?.message).toBe('Hook execution cancelled (aborted)');
      expect(killSpy.mock.calls).toContainEqual([-mockProcess.pid, 'SIGTERM']);
      expect(killSpy.mock.calls).not.toContainEqual([
        -mockProcess.pid,
        'SIGKILL',
      ]);
    });

    // 【補足】タイムアウト時もグループへ SIGTERM を送り、後始末の完了後に outcome 'timeout' の結果を返すこと。
    // timeout: 0.1 は秒単位（= 100ms）。
    it('returns the timeout result after process group cleanup', async () => {
      vi.useFakeTimers();
      const { mockProcess, killSpy } = spawnLinuxChild();

      const resultPromise = execute({ ...hookConfig, timeout: 0.1 });
      await vi.advanceTimersByTimeAsync(100);
      mockProcess.emit('close', null);
      const result = await resultPromise;

      expect(result.error?.message).toBe('Hook timed out after 0.1s');
      expect(result.outcome).toBe('timeout');
      expect(killSpy.mock.calls).toContainEqual([-mockProcess.pid, 'SIGTERM']);
    });

    // Runs `config` on linux under fake timers, checks it is still pending
    // 1ms before `timeoutMs`, and returns its result once that has passed.
    //
    // 日本語
    // フェイクタイマーのもと linux 上で `config` を実行し、`timeoutMs` の 1ms 前にはまだ未完了であることを
    // 確認してから、時間を経過させた後の結果を返す。
    // 【補足】タイムアウト値の単位解釈（秒 / 旧来のミリ秒）を境界ちょうどで検証するためのヘルパー。
    const runPastTimeout = async (config: HookConfig, timeoutMs: number) => {
      vi.useFakeTimers();
      const { mockProcess } = spawnLinuxChild();
      const resultPromise = execute(config);
      const settled = isSettled(resultPromise);
      await vi.advanceTimersByTimeAsync(timeoutMs - 1);
      expect(settled()).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      mockProcess.emit('close', null);
      return resultPromise;
    };

    it('reads timeout in seconds with a 60 second default', async () => {
      const result = await runPastTimeout(cmd('long-running-command'), 60_000);

      expect(result.error?.message).toBe('Hook timed out after 60s');
    });

    it.each([
      [undefined, '60000'],
      [10, '10000'],
    ])(
      'hands the SessionDelete supervisor a millisecond deadline for timeout %s',
      async (timeout, expectedArg) => {
        // 【補足】監視プロセスにはタイムアウトをミリ秒の文字列引数で渡すこと（未指定なら既定の 60 秒 = 60000）。
        scriptSpawn();

        await execute(
          cmd('cleanup-session', timeout === undefined ? {} : { timeout }),
          HookEventName.SessionDelete,
        );

        const args = mockSpawn.mock.calls[0]?.[1] as string[];
        // --eval, supervisor source, input path, then the deadline.
        // 引数の並びは --eval、監視スクリプトのソース、入力ファイルのパス、そして期限（ミリ秒）。
        expect(args[args.indexOf('--eval') + 3]).toBe(expectedArg);
      },
    );

    // 【補足】監視プロセスに渡す --eval のソース文字列から signalGroup 関数部分だけを切り出し、
    // node:vm の runInNewContext（隔離されたサンドボックスでの評価）で偽の process/hook を与えて実行する。
    // 不正な PID（0・1・負数など、kill(-pid) がブロードキャストになり得る値）では一切シグナルを送らないことを、
    // 別プロセス側のコードについても確認している。
    it('rejects broadcast PIDs inside the detached supervisor too', async () => {
      scriptSpawn();
      await execute(hookConfig, HookEventName.SessionDelete);
      const args = mockSpawn.mock.calls[0][1] as string[];
      const source = args[args.indexOf('--eval') + 1];
      const start = source.indexOf('const signalGroup =');
      const end = source.indexOf('const waitForGroupExit =');
      expect(start).toBeGreaterThan(-1);
      expect(end).toBeGreaterThan(start);
      const pids = [0, 1, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1];
      for (const pid of pids) {
        const kill = vi.fn();
        const childKill = vi.fn();
        runInNewContext(
          source.slice(start, end) + '\nsignalGroup("SIGKILL"); groupAlive();',
          {
            hook: { pid, kill: childKill },
            process: { platform: 'linux', kill },
          },
        );
        expect(kill).not.toHaveBeenCalled();
        expect(childKill).not.toHaveBeenCalled();
      }
    });

    // 【補足】async フックを非同期レジストリへ登録する際、秒指定（30）をミリ秒（30000）へ変換して渡すこと。
    // hookRunner['asyncRegistry'] はブラケット記法で private フィールドにアクセスしている（テスト用の抜け道）。
    it('registers async hooks with the resolved millisecond timeout', async () => {
      scriptSpawn();
      const register = vi.spyOn(hookRunner['asyncRegistry'], 'register');

      await hookRunner.executeHook(
        cmd('long-running-command', { async: true, timeout: 30 }),
        HookEventName.PostToolUse,
        createMockInput(),
      );

      expect(register).toHaveBeenCalledWith(
        expect.objectContaining({ timeout: 30_000 }),
      );
    });

    // 【補足】後方互換: 1000 以上の timeout は旧来のミリ秒指定とみなす（2000 → 2 秒）。
    it('reads a timeout of 1000 or more as legacy milliseconds', async () => {
      const result = await runPastTimeout(
        { ...hookConfig, timeout: 2000 },
        2000,
      );

      expect(result.error?.message).toBe('Hook timed out after 2s');
    });

    // 【補足】タイムアウトと中断がほぼ同時に起きても、終了処理（SIGTERM → SIGKILL）は 1 回だけ行い、
    // 結果のエラーは中断（aborted）を優先すること。
    it('shares one termination when timeout and abort race, with abort taking precedence', async () => {
      vi.useFakeTimers();
      const { mockProcess, killSpy } = spawnLinuxChild(groupDiesOnSigkill);
      const controller = new AbortController();

      const resultPromise = execute(
        { ...hookConfig, timeout: 0.1 },
        undefined,
        controller.signal,
      );
      await vi.advanceTimersByTimeAsync(100);
      controller.abort();
      await vi.advanceTimersByTimeAsync(2000);
      mockProcess.emit('close', null);
      const result = await resultPromise;

      const groupSignals = (signal: string) =>
        killSpy.mock.calls.filter(
          ([target, sig]) => target === -mockProcess.pid && sig === signal,
        );
      expect(result.error?.message).toBe('Hook execution cancelled (aborted)');
      expect(groupSignals('SIGTERM')).toHaveLength(1);
      expect(groupSignals('SIGKILL')).toHaveLength(1);
    });

    // 【補足】Windows では System32 の taskkill.exe を絶対パスで呼び（PATH 上の偽 taskkill を避けるため【推測】）、
    // /f /t でツリーごと終了させること。taskkill の完了（コールバック）までは結果を確定させないこと。
    it('tree-kills through the absolute taskkill path on Windows', async () => {
      vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
      let taskkillCallback: TaskkillCallback | undefined;
      onTaskkill((callback) => {
        taskkillCallback = callback;
      });
      const mockProcess = spawnControllable();

      const resultPromise = abortAndClose(mockProcess);
      const resolved = isSettled(resultPromise);
      await Promise.resolve();

      expect(resolved()).toBe(false);
      taskkillCallback?.(null);
      const result = await resultPromise;

      expect(result.error?.message).toBe('Hook execution cancelled (aborted)');
      expect(mockSpawn.mock.calls[0][2].detached).toBe(false);
      // The hook child is created without hiding its console, while the very
      // same file hides the console of the taskkill child used to reap it. On
      // Windows the hook child therefore inherits the parent's ConPTY console,
      // so a `powershell -WindowStyle Hidden` hook minimizes Windows Terminal.
      //
      // 日本語
      // フックの子プロセスはコンソールを隠さずに作られる一方、同じファイル内で、回収に使う taskkill の
      // 子プロセスはコンソールを隠している。そのため Windows ではフックの子が親の ConPTY コンソールを
      // 継承し、`powershell -WindowStyle Hidden` のフックが Windows Terminal を最小化してしまう。
      // 【注意: 実装との差異】このコメントは修正前の挙動（バグの原因）を現在形で説明しているが、
      // 直後のアサーションと hookRunner.ts の実装（windowsHide: process.platform === 'win32'）では
      // フックの子も Windows ではコンソールを隠す（true）。つまり記述された問題は修正済み。
      expect(mockSpawn.mock.calls[0][2].windowsHide).toBe(true);
      expect(mockExecFile).toHaveBeenCalledWith(
        expect.stringMatching(/\\System32\\taskkill\.exe$/i),
        ['/f', '/t', '/pid', mockProcess.pid.toString()],
        {
          windowsHide: true,
          timeout: 2000,
        },
        expect.any(Function),
      );
      expect(mockProcess.kill).not.toHaveBeenCalled();
    });

    // 【補足】以下 4 テストはフォールバック経路: taskkill の失敗・同期例外、POSIX グループへのシグナル拒否（EPERM）、
    // PID 不明のいずれでも、最低限「直接の子プロセス」だけは kill すること。
    it('falls back to killing the direct child when taskkill fails', async () => {
      vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
      onTaskkill((callback) => callback(new Error('taskkill failed')));
      const mockProcess = spawnControllable();

      await abortAndClose(mockProcess);

      expect(mockProcess.kill).toHaveBeenCalledOnce();
      expect(mockProcess.kill).toHaveBeenCalledWith('SIGKILL');
    });

    it('falls back to the direct child when POSIX group signals fail', async () => {
      vi.useFakeTimers();
      const permissionError = errnoError('EPERM', 'not permitted');
      // The group probe passes, but every signal to the group is refused.
      // グループの生存確認は通るが、グループへのシグナルはすべて拒否される。
      const { mockProcess } = spawnLinuxChild((pid) => (target, signal) => {
        if (target === -pid && signal === 0) return true;
        if (target === -pid) throw permissionError;
        return true;
      });

      const resultPromise = abortAndClose(mockProcess);
      await vi.advanceTimersByTimeAsync(2000);
      await resultPromise;

      expect(mockProcess.kill).toHaveBeenCalledWith('SIGTERM');
      expect(mockProcess.kill).toHaveBeenCalledWith('SIGKILL');
    });

    it('force-kills the direct child when cancellation has no pid', async () => {
      vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
      const mockProcess = {
        ...createControllableMockProcess(),
        pid: undefined,
      };
      mockSpawn.mockReturnValue(mockProcess);

      await abortAndClose(mockProcess);

      expect(mockProcess.kill).toHaveBeenCalledOnce();
      expect(mockProcess.kill).toHaveBeenCalledWith('SIGKILL');
    });

    it('falls back to the direct child when taskkill throws synchronously', async () => {
      vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
      mockExecFile.mockImplementation(() => {
        throw new Error('EMFILE');
      });
      const mockProcess = spawnControllable();

      await abortAndClose(mockProcess);

      expect(mockProcess.kill).toHaveBeenCalledOnce();
      expect(mockProcess.kill).toHaveBeenCalledWith('SIGKILL');
    });

    // 【補足】以下 3 テストは中断時の出力の取りこぼし防止: 中断中に 'error' が来ても close まで待って
    // 最後の stdout/stderr を結果に含めること。ただし close が来ない場合は 1 秒（1000ms）で待つのをやめ、
    // ストリームを destroy して結果を返すこと（永久に待ち続けない）。
    it('waits for close after a cancellation-time child error', async () => {
      vi.useFakeTimers();
      const { mockProcess } = spawnLinuxChild();

      const resultPromise = startAborted();
      mockProcess.emit('error', new Error('signal delivery failed'));
      mockProcess.stdout.emitData(Buffer.from('final stdout'));
      const resolved = isSettled(resultPromise);
      await vi.advanceTimersByTimeAsync(0);

      expect(resolved()).toBe(false);
      mockProcess.emit('close', null);
      const result = await resultPromise;

      expect(result.stdout).toBe('final stdout');
    });

    it('drains final output before resolving cancellation', async () => {
      const { mockProcess } = spawnLinuxChild();

      const resultPromise = startAborted();
      mockProcess.stdout.emitData(Buffer.from('final stdout'));
      mockProcess.stderr.emitData(Buffer.from('final stderr'));
      const resolved = isSettled(resultPromise);
      await Promise.resolve();
      await Promise.resolve();

      expect(resolved()).toBe(false);
      mockProcess.emit('close', null);
      const result = await resultPromise;

      expect(result.stdout).toBe('final stdout');
      expect(result.stderr).toBe('final stderr');
      expect(mockProcess.stdout.destroy).not.toHaveBeenCalled();
      expect(mockProcess.stderr.destroy).not.toHaveBeenCalled();
    });

    it('bounds the output drain wait when close never arrives', async () => {
      vi.useFakeTimers();
      const { mockProcess } = spawnLinuxChild();

      const resultPromise = startAborted();
      const resolved = isSettled(resultPromise);
      await vi.advanceTimersByTimeAsync(999);
      expect(resolved()).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      const result = await resultPromise;

      expect(result.error?.message).toBe('Hook execution cancelled (aborted)');
      expect(mockProcess.stdin.destroy).toHaveBeenCalledOnce();
      expect(mockProcess.stdout.destroy).toHaveBeenCalledOnce();
      expect(mockProcess.stderr.destroy).toHaveBeenCalledOnce();
    });

    // 【補足】spawn エラーで実行が終わった後は中断リスナーが外れており、後から abort しても kill しないこと。
    it('removes cancellation handling after a spawn error', async () => {
      const mockProcess = spawnControllable();
      const killSpy = vi.spyOn(process, 'kill');
      const controller = new AbortController();

      const resultPromise = execute(hookConfig, undefined, controller.signal);
      mockProcess.emit('error', new Error('spawn failed'));
      const result = await resultPromise;
      controller.abort();

      expect(result.error?.message).toBe('spawn failed');
      expect(killSpy).not.toHaveBeenCalled();
    });
  });

  // 【補足】フックごとの shell 指定（bash / powershell）と、未指定時のプラットフォーム既定シェルの選択を検証する。
  // どの場合も spawn の shell オプションは false で、シェル実行ファイルを直接起動して -c / -Command で
  // コマンドを渡す（Node に二重にシェルを挟ませない）。
  describe('shell configuration', () => {
    it('should use global shell configuration when hookConfig.shell is not specified', async () => {
      await runHook('echo test', 0, '{"continue": true}');

      expect(mockSpawn).toHaveBeenCalled();
      // Global config uses bash or cmd depending on platform
      // 全体設定では、プラットフォームに応じて bash か cmd を使う。
      expect(mockSpawn.mock.calls[0][2].shell).toBe(false);
    });

    it('should use bash shell when hookConfig.shell is bash', async () => {
      await runHook(
        cmd('echo test', { shell: 'bash' }),
        0,
        '{"continue": true}',
      );

      expect(mockSpawn).toHaveBeenCalled();
      const spawnArgs = mockSpawn.mock.calls[0];
      expect(spawnArgs[0]).toMatch(/bash/);
      expect(spawnArgs[1]).toContain('-c');
      expect(spawnArgs[2].shell).toBe(false);
    });

    it('should use powershell when hookConfig.shell is powershell', async () => {
      await runHook(
        cmd('Write-Output test', { shell: 'powershell' }),
        0,
        '{"continue": true}',
      );

      expect(mockSpawn).toHaveBeenCalled();
      const spawnArgs = mockSpawn.mock.calls[0];
      expect(spawnArgs[0]).toBe('powershell');
      expect(spawnArgs[1]).toContain('-Command');
      expect(spawnArgs[2].shell).toBe(false);
    });
  });

  // 【補足】個別ランナー（command/http/function/prompt）を経由せずに作られる結果の outcome を検証する。
  // 未知の type、非同期フックの同時実行数上限による拒否・登録競合、バックグラウンドへの引き渡し成功など。
  // 加えて、async フックが完了するまで「そのフックを起動したターンのスキル資源（TurnSkillSnapshot）」を
  // 保持し続けること（holdTurnResourcesFor）も確認する。
  describe('outcome of results produced outside the runners', () => {
    const runAsyncHook = () =>
      hookRunner.executeHook(
        cmd('background-job', { async: true }),
        HookEventName.PostToolUse,
        createMockInput(),
      );

    it('reports an unknown hook type as a non-blocking error', async () => {
      const result = await execute({
        type: 'unknown',
      } as unknown as HookConfig);

      expect(result.success).toBe(false);
      expect(result.outcome).toBe('non_blocking_error');
    });

    it('reports an async hook refused by the concurrency limit as a non-blocking error', async () => {
      vi.spyOn(hookRunner['asyncRegistry'], 'canAcceptMore').mockReturnValue(
        false,
      );

      const result = await runAsyncHook();

      expect(result.outcome).toBe('non_blocking_error');
      expect(result.isAsync).toBe(true);
      expect(mockSpawn).not.toHaveBeenCalled();
    });

    it('reports an async hook whose registration loses the race as a non-blocking error', async () => {
      vi.spyOn(hookRunner['asyncRegistry'], 'register').mockReturnValue(null);

      const result = await runAsyncHook();

      expect(result.outcome).toBe('non_blocking_error');
      expect(result.isAsync).toBe(true);
    });

    // 【補足】runWithTurnSkillSnapshot(source, ...) の中で async フックを起動すると、子プロセスが close するまで
    // source ターンの資源だけが保持され（hasTurnResourceWork が true）、別のターン（next）は影響を受けないこと。
    it('retains only the originating turn until the async hook child closes', async () => {
      const child = createControllableMockProcess();
      mockSpawn.mockReturnValue(child);
      const source: TurnSkillSnapshot = {
        version: 1,
        id: 'old',
        digest: 'old',
        skills: [],
      };
      const next = { ...source, id: 'new' };
      const result = await runWithTurnSkillSnapshot(source, runAsyncHook);
      expect(result.isAsync).toBe(true);
      expect(hasTurnResourceWork(source)).toBe(true);
      expect(hasTurnResourceWork(next)).toBe(false);
      await vi.waitFor(() =>
        expect(child.on).toHaveBeenCalledWith('close', expect.any(Function)),
      );
      child.emit('close', 0);
      await vi.waitFor(() => expect(hasTurnResourceWork(source)).toBe(false));
    });

    // 【補足】実プロセスを使う統合寄りのテスト（spawn を本物に戻す）。一時ディレクトリに Node スクリプトを置き、
    // 'proceed' ファイルが現れるまで待ってから 'artifact' を読ませる。バックグラウンドへ引き渡した後も、
    // フックが読み終えるまでターン資源が保持され、終了後に解放されることを確認する（タイムアウト 15 秒）。
    it('retains the pinned files while a real async hook reads them after handoff', async () => {
      const childProcess =
        await vi.importActual<typeof import('node:child_process')>(
          'node:child_process',
        );
      mockSpawn.mockImplementation(childProcess.spawn);
      const dir = await mkdtemp(join(tmpdir(), 'qwen-hook-turn-'));
      const source: TurnSkillSnapshot = {
        version: 1,
        id: 'old',
        digest: 'old',
        skills: [],
      };
      const controller = new AbortController();
      try {
        await writeFile(join(dir, 'artifact'), 'version-one');
        await writeFile(
          join(dir, 'read-later.cjs'),
          [
            "const fs = require('node:fs');",
            "const wait = require('node:timers/promises').setTimeout;",
            '(async () => {',
            '  for (let i = 0; i < 400; i++) {',
            "    if (fs.existsSync('proceed')) {",
            "      fs.writeFileSync('result', fs.readFileSync('artifact'));",
            '      return;',
            '    }',
            '    await wait(10);',
            '  }',
            '  process.exitCode = 1;',
            '})();',
          ].join('\n'),
        );
        const result = await runWithTurnSkillSnapshot(source, () =>
          hookRunner.executeHook(
            cmd('node read-later.cjs', { async: true }),
            HookEventName.PostToolUse,
            createMockInput({ cwd: dir }),
            { signal: controller.signal },
          ),
        );
        expect(result.isAsync).toBe(true);
        expect(hasTurnResourceWork(source)).toBe(true);
        await writeFile(join(dir, 'proceed'), '');
        await vi.waitFor(
          () => expect(hasTurnResourceWork(source)).toBe(false),
          { timeout: 10000 },
        );
        expect(await readFile(join(dir, 'result'), 'utf8')).toBe('version-one');
      } finally {
        controller.abort();
        await rm(dir, { recursive: true, force: true });
      }
    }, 15000);

    it('reports an async hook handed to the background as success', async () => {
      mockSpawn.mockImplementation(() => createMockProcess());

      const result = await runAsyncHook();

      expect(result.outcome).toBe('success');
      expect(result.isAsync).toBe(true);
      expect(result.success).toBe(true);
    });
  });
});
