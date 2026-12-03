/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */
// @vitest-environment jsdom

// 【補足】このファイルの役割: shellCommandProcessor.ts の useShellCommandProcessor（シェルモードで
// ユーザーが直接入力したコマンドを実行し、結果を UI 履歴と LLM の会話履歴に反映する React フック）の
// 単体テスト。本体は ui/hooks/use-llm-stream.ts から呼ばれる。主な検証内容:
// - コマンドの包み込み（終了後に pwd を一時ファイルへ書き出すラッパー）と実行呼び出しの引数
// - 成功・失敗・中断・バイナリ出力・例外時の履歴表示と後始末
// - ストリーミング出力の UI 更新の間引き（スロットリング）
// - 作業ディレクトリ変更の警告、PTY の PID（activeShellPtyId）の管理
// 実際のシェルは起動せず、ShellExecutionService.execute / executeRuntimeShell をモックし、
// 結果の Promise をテスト側から resolveExecutionPromise で好きなタイミングで解決する。
// `// @vitest-environment jsdom` は React フックを renderHook で動かすためのブラウザ風 DOM 環境指定。

import { act, renderHook } from '@testing-library/react';
import {
  vi,
  describe,
  it,
  expect,
  beforeEach,
  afterEach,
  type Mock,
} from 'vitest';

// 【補足】vi.hoisted() の値は、ファイル先頭へ巻き上げられる vi.mock() のファクトリ内から参照できる。
// runtimeShellMock は executeRuntimeShell（サンドボックス対応のシェル実行入口）の差し替えで、
// 通常は beforeEach で mockShellExecutionService へ処理を転送する。
// fs / os / crypto も自動モックにして、一時ファイル名（乱数）や OS 判定をテストで固定する。
const mockIsBinary = vi.hoisted(() => vi.fn());
const mockShellExecutionService = vi.hoisted(() => vi.fn());
const runtimeShellMock = vi.hoisted(() => vi.fn());
vi.mock('@qwen-code/qwen-code-core/sandbox/runtime-shell.js', () => ({
  executeRuntimeShell: runtimeShellMock,
}));

vi.mock('@qwen-code/qwen-code-core', async (importOriginal) => {
  const original =
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>();
  return {
    ...original,
    ShellExecutionService: { execute: mockShellExecutionService },
    isBinary: mockIsBinary,
  };
});
vi.mock('fs');
vi.mock('os');
vi.mock('crypto');
vi.mock('../utils/textUtils.js');

import {
  useShellCommandProcessor,
  OUTPUT_UPDATE_INTERVAL_MS,
} from './shellCommandProcessor.js';
import {
  MAX_RETAINED_TOOL_RESULT_DISPLAY_CHARS,
  type Config,
  type LlmClient,
  type ShellExecutionResult,
  type ShellOutputEvent,
} from '@qwen-code/qwen-code-core';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import { ToolCallStatus } from '../types.js';

describe('useShellCommandProcessor', () => {
  let addItemToHistoryMock: Mock;
  let setPendingHistoryItemMock: Mock;
  let onExecMock: Mock;
  let onDebugMessageMock: Mock;
  let mockConfig: Config;
  let mockLlmClient: LlmClient;

  // 【補足】実行サービスに渡された出力コールバックと、実行結果 Promise の resolve 関数を保存しておく変数。
  // テスト側からこれらを呼ぶことで「シェルが出力を流した」「コマンドが終了した」を任意の時点で再現する。
  let mockShellOutputCallback: (event: ShellOutputEvent) => void;
  let resolveExecutionPromise: (result: ShellExecutionResult) => void;

  let setShellInputFocusedMock: Mock;

  // 【補足】各テスト共通の準備:
  // 1. executeRuntimeShell の呼び出しを、第 1 引数（runtime/Config）を除いて mockShellExecutionService に転送する。
  // 2. 履歴追加などフックに渡すコールバックをすべて vi.fn() にして呼び出しを記録する。
  // 3. OS は linux、tmpdir は /tmp、乱数は 'abcdef' に固定 → 一時ファイル名は /tmp/shell_pwd_abcdef.tmp になる。
  // 4. 実行サービスは PID 12345 と「まだ解決しない結果 Promise」を返す（終了タイミングはテストが決める）。
  beforeEach(() => {
    vi.clearAllMocks();
    runtimeShellMock.mockImplementation((_runtime, ...args) =>
      mockShellExecutionService(...args),
    );

    addItemToHistoryMock = vi.fn();
    setPendingHistoryItemMock = vi.fn();
    onExecMock = vi.fn();
    onDebugMessageMock = vi.fn();
    setShellInputFocusedMock = vi.fn();
    mockConfig = {
      getTargetDir: () => '/test/dir',
      getShouldUseNodePtyShell: () => false,
      getShellExecutionConfig: () => ({
        terminalHeight: 20,
        terminalWidth: 80,
      }),
    } as Config;
    mockLlmClient = { addHistory: vi.fn() } as unknown as LlmClient;

    vi.mocked(os.platform).mockReturnValue('linux');
    vi.mocked(os.tmpdir).mockReturnValue('/tmp');
    (vi.mocked(crypto.randomBytes) as Mock).mockReturnValue(
      Buffer.from('abcdef', 'hex'),
    );
    mockIsBinary.mockReturnValue(false);
    vi.mocked(fs.existsSync).mockReturnValue(false);

    mockShellExecutionService.mockImplementation((_cmd, _cwd, callback) => {
      mockShellOutputCallback = callback;
      return Promise.resolve({
        pid: 12345,
        result: new Promise((resolve) => {
          resolveExecutionPromise = resolve;
        }),
      });
    });
  });

  // 【補足】モック群を引数にしてフックを描画するヘルパー。戻り値の result.current から
  // handleShellCommand や activeShellPtyId にアクセスできる。
  const renderProcessorHook = () =>
    renderHook(() =>
      useShellCommandProcessor(
        addItemToHistoryMock,
        setPendingHistoryItemMock,
        onExecMock,
        onDebugMessageMock,
        mockConfig,
        mockLlmClient,
        setShellInputFocusedMock,
      ),
    );

  // 【補足】実行結果（ShellExecutionResult）の既定値（終了コード 0 で成功）を作り、overrides で一部だけ上書きする。
  const createMockServiceResult = (
    overrides: Partial<ShellExecutionResult> = {},
  ): ShellExecutionResult => ({
    rawOutput: Buffer.from(overrides.output || ''),
    output: 'Success',
    exitCode: 0,
    signal: null,
    error: null,
    aborted: false,
    pid: 12345,
    executionMethod: 'child_process',
    ...overrides,
  });

  // 【補足】サンドボックス設定がある場合、コマンドは pwd 一時ファイル用のラッパーで包まれず、
  // Config 付きで executeRuntimeShell に渡されること。サンドボックス内からはホストの一時ファイルに
  // 書けない（読み取り専用）ため、乱数生成やファイル書き込みが行われないことも確認する。
  it('binds sandboxed shell mode to its Config without a host pwd file', async () => {
    mockConfig.getShellExecutionSandbox = () =>
      ({ filesystem: 'read-only', network: 'closed' }) as ReturnType<
        Config['getShellExecutionSandbox']
      >;
    const { result } = renderProcessorHook();
    act(() => {
      result.current.handleShellCommand(
        'echo sandbox',
        new AbortController().signal,
      );
    });
    expect(runtimeShellMock).toHaveBeenCalledWith(
      mockConfig,
      'echo sandbox',
      '/test/dir',
      expect.any(Function),
      expect.any(AbortSignal),
      false,
      expect.any(Object),
    );
    expect(crypto.randomBytes).not.toHaveBeenCalled();
    expect(fs.writeFileSync).not.toHaveBeenCalled();
    await act(async () => {
      resolveExecutionPromise(createMockServiceResult());
      await onExecMock.mock.calls[0][0];
    });
  });

  // 【補足】コマンド開始時の基本動作: ユーザー入力を 'user_shell' として履歴に追加し、実行中を示す
  // pending の tool_group を設定し、コマンドを `{ cmd;\n}; __code=$?; pwd > tmp; exit $__code` の形に
  // 包んで実行すること。終了コードを保ったまま、終了時のカレントディレクトリを一時ファイルへ書き出すため。
  it('should initiate command execution and set pending state', async () => {
    const { result } = renderProcessorHook();

    act(() => {
      result.current.handleShellCommand('ls -l', new AbortController().signal);
    });

    expect(addItemToHistoryMock).toHaveBeenCalledWith(
      { type: 'user_shell', text: 'ls -l' },
      expect.any(Number),
    );
    expect(setPendingHistoryItemMock).toHaveBeenCalledWith({
      type: 'tool_group',
      tools: [
        expect.objectContaining({
          name: 'Shell Command',
          status: ToolCallStatus.Executing,
        }),
      ],
      isUserInitiated: true,
    });
    const tmpFile = path.join(os.tmpdir(), 'shell_pwd_abcdef.tmp');
    const wrappedCommand = `{ ls -l;\n}; __code=$?; pwd > "${tmpFile}"; exit $__code`;
    expect(mockShellExecutionService).toHaveBeenCalledWith(
      wrappedCommand,
      '/test/dir',
      expect.any(Function),
      expect.any(Object),
      false,
      expect.any(Object),
    );
    expect(onExecMock).toHaveBeenCalledWith(expect.any(Promise));
  });

  // 【補足】末尾がバックスラッシュ（行継続）で終わるコマンドでも、ラッパーの `;` が改行の後に置かれ、
  // エスケープされて文字列引数になってしまわないことを検証する（R6-8 の回帰テスト）。
  it('closes a dangling line continuation before appending the terminator so it is not escaped (R6-8)', async () => {
    const { result } = renderProcessorHook();

    act(() => {
      result.current.handleShellCommand(
        'echo hi \\',
        new AbortController().signal,
      );
    });

    const tmpFile = path.join(os.tmpdir(), 'shell_pwd_abcdef.tmp');
    // The appended `;` must start its own line: a bare `;` right after the
    // backslash is escaped into a literal `;` argument (bash runs `ls ';'`).
    // 付け足す `;` は独立した行から始まらなければならない。バックスラッシュの直後に `;` を置くと
    // エスケープされて文字としての `;` 引数になってしまう（bash が `ls ';'` を実行する）。
    const wrappedCommand = `{ echo hi \\\n;\n}; __code=$?; pwd > "${tmpFile}"; exit $__code`;
    expect(mockShellExecutionService).toHaveBeenCalledWith(
      wrappedCommand,
      '/test/dir',
      expect.any(Function),
      expect.any(Object),
      false,
      expect.any(Object),
    );
  });

  // 【補足】成功時: pending 表示を null で消し、最終結果（Success, 出力 'ok'）を履歴に追加し、
  // LLM の会話履歴にも addHistory で追加し、シェル入力のフォーカスを外すこと。
  // 【補足】onExecMock に渡された Promise（実行全体の完了）を await して、非同期処理の完了を待っている。
  it('should handle successful execution and update history correctly', async () => {
    const { result } = renderProcessorHook();

    act(() => {
      result.current.handleShellCommand(
        'echo "ok"',
        new AbortController().signal,
      );
    });
    const execPromise = onExecMock.mock.calls[0][0];

    act(() => {
      resolveExecutionPromise(createMockServiceResult({ output: 'ok' }));
    });
    await act(async () => await execPromise);

    expect(setPendingHistoryItemMock).toHaveBeenCalledWith(null);
    expect(addItemToHistoryMock).toHaveBeenCalledTimes(2); // Initial + final （開始時 + 最終結果）
    expect(addItemToHistoryMock.mock.calls[1][0]).toEqual(
      expect.objectContaining({
        tools: [
          expect.objectContaining({
            status: ToolCallStatus.Success,
            resultDisplay: 'ok',
          }),
        ],
      }),
    );
    expect(mockLlmClient.addHistory).toHaveBeenCalled();
    expect(setShellInputFocusedMock).toHaveBeenCalledWith(false);
  });

  // 【補足】巨大な出力（約 10 万文字）の扱いを検証する:
  // - UI 履歴: MAX_RETAINED_TOOL_RESULT_DISPLAY_CHARS 以下に圧縮し、先頭と末尾を残して中間を省略
  //   （'truncated from' の注記付き）。メモリと描画負荷を抑えるため。
  // - LLM 履歴: 従来どおり先頭約 1 万文字で切り詰め（'... (truncated)'）、末尾は含めない。
  //   UI 用の圧縮がモデルに送る内容を変えてしまわないことを保証する。
  it('compacts large shell output for UI history without changing model history behavior', async () => {
    const largeOutput = `head-${'x'.repeat(100_000)}-tail`;
    const { result } = renderProcessorHook();

    act(() => {
      result.current.handleShellCommand(
        'generate-large-output',
        new AbortController().signal,
      );
    });
    const execPromise = onExecMock.mock.calls[0][0];

    act(() => {
      resolveExecutionPromise(createMockServiceResult({ output: largeOutput }));
    });
    await act(async () => await execPromise);

    const finalHistoryItem = addItemToHistoryMock.mock.calls[1][0];
    const finalDisplay = finalHistoryItem.tools[0].resultDisplay as string;
    expect(finalDisplay.length).toBeLessThanOrEqual(
      MAX_RETAINED_TOOL_RESULT_DISPLAY_CHARS,
    );
    expect(finalDisplay).toContain('head-');
    expect(finalDisplay).toContain('-tail');
    expect(finalDisplay).toContain('truncated from');

    const modelHistoryText = (
      vi.mocked(mockLlmClient.addHistory).mock.calls[0]![0].parts![0]! as {
        text: string;
      }
    ).text;
    expect(modelHistoryText.length).toBeGreaterThan(10_000);
    expect(modelHistoryText.length).toBeLessThan(10_500);
    expect(modelHistoryText).toContain('head-');
    expect(modelHistoryText).not.toContain('-tail');
    expect(modelHistoryText).toContain('... (truncated)');
  });

  // 【補足】JS の文字列は UTF-16 なので、対になっていないサロゲート（\uD800 単独）が含まれることがある。
  // LLM 履歴向けに切り詰めても、それを置換文字（\uFFFD）に化けさせず元のまま残すことを検証する。
  it('preserves unmatched surrogate code units in truncated shell model history', async () => {
    const longOutput = `head-\uD800-${'x'.repeat(11_000)}`;
    const { result } = renderProcessorHook();

    act(() => {
      result.current.handleShellCommand(
        'surrogate-output',
        new AbortController().signal,
      );
    });
    const execPromise = onExecMock.mock.calls[0][0];

    act(() => {
      resolveExecutionPromise(createMockServiceResult({ output: longOutput }));
    });
    await act(async () => await execPromise);

    const modelHistoryText = (
      vi.mocked(mockLlmClient.addHistory).mock.calls[0]![0].parts![0]! as {
        text: string;
      }
    ).text;
    expect(modelHistoryText).toContain('\uD800');
    expect(modelHistoryText).not.toContain('\uFFFD');
  });

  // 【補足】終了コードが 0 以外（127 = command not found）の場合、Error 状態となり、
  // 終了コードと出力の両方が表示されること。
  it('should handle command failure and display error status', async () => {
    const { result } = renderProcessorHook();

    act(() => {
      result.current.handleShellCommand(
        'bad-cmd',
        new AbortController().signal,
      );
    });
    const execPromise = onExecMock.mock.calls[0][0];

    act(() => {
      resolveExecutionPromise(
        createMockServiceResult({ exitCode: 127, output: 'not found' }),
      );
    });
    await act(async () => await execPromise);

    const finalHistoryItem = addItemToHistoryMock.mock.calls[1][0];
    expect(finalHistoryItem.tools[0].status).toBe(ToolCallStatus.Error);
    expect(finalHistoryItem.tools[0].resultDisplay).toContain(
      'Command exited with code 127',
    );
    expect(finalHistoryItem.tools[0].resultDisplay).toContain('not found');
    expect(setShellInputFocusedMock).toHaveBeenCalledWith(false);
  });

  // 【補足】PTY 実行では正常終了時に signal が 0 で返ることがある。これを「シグナルで終了した」と
  // 誤判定せず成功扱いにすること（0 は falsy だが null とは区別される点に注意）。
  it('should treat PTY clean-exit signal 0 as a successful command', async () => {
    const { result } = renderProcessorHook();

    act(() => {
      result.current.handleShellCommand(
        'pty-clean-exit',
        new AbortController().signal,
      );
    });
    const execPromise = onExecMock.mock.calls[0][0];

    act(() => {
      resolveExecutionPromise(createMockServiceResult({ signal: 0 }));
    });
    await act(async () => await execPromise);

    const finalHistoryItem = addItemToHistoryMock.mock.calls[1][0];
    expect(finalHistoryItem.tools[0].status).toBe(ToolCallStatus.Success);
    expect(finalHistoryItem.tools[0].resultDisplay).not.toContain(
      'terminated by signal',
    );
  });

  // 【補足】ストリーミング出力の UI 更新の間引き（throttling）を検証するグループ。
  // vi.useFakeTimers({ toFake: ['Date'] }) で Date だけを偽物にし、時間経過を advanceTimersByTimeAsync で進める。
  // 出力のたびに再描画すると TUI が重くなるため、OUTPUT_UPDATE_INTERVAL_MS ごとにまとめて更新する設計。
  describe('UI Streaming and Throttling', () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ['Date'] });
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    // 【補足】短時間に届いた出力は即座に UI へ反映されず、一定時間経過後の次のイベントで
    // まとめて（'hello world' として）1 回だけ反映されることを検証する。
    it('should throttle pending UI updates for text streams (non-interactive)', async () => {
      const { result } = renderProcessorHook();
      act(() => {
        result.current.handleShellCommand(
          'stream',
          new AbortController().signal,
        );
      });

      // Verify it's using the non-pty shell
      // PTY を使わないシェル（child_process）で実行していることを確認する。
      const wrappedCommand = `{ stream;\n}; __code=$?; pwd > "${path.join(
        os.tmpdir(),
        'shell_pwd_abcdef.tmp',
      )}"; exit $__code`;
      expect(mockShellExecutionService).toHaveBeenCalledWith(
        wrappedCommand,
        '/test/dir',
        expect.any(Function),
        expect.any(Object),
        false, // enableInteractiveShell （対話シェル＝PTY を無効）
        expect.any(Object),
      );

      // Wait for the async PID update to happen.
      // 非同期の PID 反映が行われるまで待つ。
      await vi.waitFor(() => {
        // It's called once for initial, and once for the PID update.
        // 初期表示で 1 回、PID の反映で 1 回呼ばれる。
        expect(setPendingHistoryItemMock).toHaveBeenCalledTimes(2);
      });

      // Simulate rapid output
      // 短い間隔での出力を模擬する。
      act(() => {
        mockShellOutputCallback({
          type: 'data',
          chunk: 'hello',
        });
      });
      // The count should still be 2, as throttling is in effect.
      // 間引きが効いているので、呼び出し回数はまだ 2 回のまま。
      expect(setPendingHistoryItemMock).toHaveBeenCalledTimes(2);

      // Simulate more rapid output
      // さらに短い間隔で出力を模擬する。
      act(() => {
        mockShellOutputCallback({
          type: 'data',
          chunk: ' world',
        });
      });
      expect(setPendingHistoryItemMock).toHaveBeenCalledTimes(2);

      // Advance time, but the update won't happen until the next event
      // 時間を進めるが、更新は次のイベントが来るまで起きない。
      // 【補足】タイマーで自動的に再描画するのではなく、イベント到着時に経過時間を判定する方式のため。
      await act(async () => {
        await vi.advanceTimersByTimeAsync(OUTPUT_UPDATE_INTERVAL_MS + 1);
      });

      // Trigger one more event to cause the throttled update to fire.
      // もう 1 つイベントを送り、保留していた更新を発火させる。
      act(() => {
        mockShellOutputCallback({
          type: 'data',
          chunk: '',
        });
      });

      // Now the cumulative update should have occurred.
      // Call 1: Initial, Call 2: PID update, Call 3: Throttled stream update
      // これで蓄積分の更新が行われたはず。
      // 1 回目: 初期表示、2 回目: PID の反映、3 回目: 間引かれたストリーム更新。
      expect(setPendingHistoryItemMock).toHaveBeenCalledTimes(3);

      const streamUpdateFn = setPendingHistoryItemMock.mock.calls[2][0];
      if (!streamUpdateFn || typeof streamUpdateFn !== 'function') {
        throw new Error(
          'setPendingHistoryItem was not called with a stream updater function',
        );
      }

      // Get the state after the PID update to feed into the stream updater
      // ストリーム更新関数に渡すため、PID 反映後の状態を求める。
      // 【補足】setPendingHistoryItem には「前の状態 → 新しい状態」を返す更新関数が渡されるので、
      // 初期状態から順に関数を適用して最終状態を再現している（React の setState(prev => ...) と同じ形）。
      const pidUpdateFn = setPendingHistoryItemMock.mock.calls[1][0];
      const initialState = setPendingHistoryItemMock.mock.calls[0][0];
      const stateAfterPid = pidUpdateFn(initialState);

      const stateAfterStream = streamUpdateFn(stateAfterPid);
      expect(stateAfterStream.tools[0].resultDisplay).toBe('hello world');
    });

    // 【補足】バイナリ出力を検出したらストリーム表示を止めて検出メッセージを出し、その後は
    // 受信バイト数の進捗（例: 2.0 KB received）を表示することを検証する。
    it('should show binary progress messages correctly', async () => {
      const { result } = renderProcessorHook();
      act(() => {
        result.current.handleShellCommand(
          'cat img',
          new AbortController().signal,
        );
      });

      // Should immediately show the detection message
      // 検出メッセージがすぐに表示されるべき。
      act(() => {
        mockShellOutputCallback({ type: 'binary_detected' });
      });
      await act(async () => {
        await vi.advanceTimersByTimeAsync(OUTPUT_UPDATE_INTERVAL_MS + 1);
      });
      // Send another event to trigger the update
      // 更新を発火させるため、もう 1 つイベントを送る。
      act(() => {
        mockShellOutputCallback({ type: 'binary_progress', bytesReceived: 0 });
      });

      // The state update is functional, so we test it by executing it.
      //
      // 日本語
      // 状態更新には関数が渡されるので、実際に呼び出して検証します。
      const updaterFn1 = setPendingHistoryItemMock.mock.lastCall?.[0];
      if (!updaterFn1) {
        throw new Error('setPendingHistoryItem was not called');
      }
      const initialState = setPendingHistoryItemMock.mock.calls[0][0];
      const stateAfterBinaryDetected = updaterFn1(initialState);

      expect(stateAfterBinaryDetected).toEqual(
        expect.objectContaining({
          tools: [
            expect.objectContaining({
              resultDisplay: '[Binary output detected. Halting stream...]',
            }),
          ],
        }),
      );

      // Now test progress updates
      // 次に進捗表示の更新を検証する。
      await act(async () => {
        await vi.advanceTimersByTimeAsync(OUTPUT_UPDATE_INTERVAL_MS + 1);
      });
      act(() => {
        mockShellOutputCallback({
          type: 'binary_progress',
          bytesReceived: 2048,
        });
      });

      const updaterFn2 = setPendingHistoryItemMock.mock.lastCall?.[0];
      if (!updaterFn2) {
        throw new Error('setPendingHistoryItem was not called');
      }
      const stateAfterProgress = updaterFn2(stateAfterBinaryDetected);
      expect(stateAfterProgress).toEqual(
        expect.objectContaining({
          tools: [
            expect.objectContaining({
              resultDisplay: '[Receiving binary output... 2.0 KB received]',
            }),
          ],
        }),
      );
    });
  });

  // 【補足】Windows では bash 構文のラッパー（pwd の書き出し）が使えないため、コマンドをそのまま実行すること。
  it('should not wrap the command on Windows', async () => {
    vi.mocked(os.platform).mockReturnValue('win32');
    const { result } = renderProcessorHook();

    act(() => {
      result.current.handleShellCommand('dir', new AbortController().signal);
    });

    expect(mockShellExecutionService).toHaveBeenCalledWith(
      'dir',
      '/test/dir',
      expect.any(Function),
      expect.any(Object),
      false,
      expect.any(Object),
    );
  });

  // 【補足】AbortController で中断した場合、Canceled 状態と「Command was cancelled.」が表示されること。
  it('should handle command abort and display cancelled status', async () => {
    const { result } = renderProcessorHook();
    const abortController = new AbortController();

    act(() => {
      result.current.handleShellCommand('sleep 5', abortController.signal);
    });
    const execPromise = onExecMock.mock.calls[0][0];

    act(() => {
      abortController.abort();
      resolveExecutionPromise(
        createMockServiceResult({ aborted: true, output: 'Canceled' }),
      );
    });
    await act(async () => await execPromise);

    const finalHistoryItem = addItemToHistoryMock.mock.calls[1][0];
    expect(finalHistoryItem.tools[0].status).toBe(ToolCallStatus.Canceled);
    expect(finalHistoryItem.tools[0].resultDisplay).toContain(
      'Command was cancelled.',
    );
    expect(setShellInputFocusedMock).toHaveBeenCalledWith(false);
  });

  // 【補足】最終結果がバイナリ（isBinary が true）の場合、中身を表示せず固定メッセージにすること。
  // 端末を壊す制御文字や巨大なゴミ出力を表示しないため。
  it('should handle binary output result correctly', async () => {
    const { result } = renderProcessorHook();
    const binaryBuffer = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    mockIsBinary.mockReturnValue(true);

    act(() => {
      result.current.handleShellCommand(
        'cat image.png',
        new AbortController().signal,
      );
    });
    const execPromise = onExecMock.mock.calls[0][0];

    act(() => {
      resolveExecutionPromise(
        createMockServiceResult({ rawOutput: binaryBuffer }),
      );
    });
    await act(async () => await execPromise);

    const finalHistoryItem = addItemToHistoryMock.mock.calls[1][0];
    expect(finalHistoryItem.tools[0].status).toBe(ToolCallStatus.Success);
    expect(finalHistoryItem.tools[0].resultDisplay).toBe(
      '[Command produced binary output, which is not shown.]',
    );
  });

  // 【補足】実行結果の Promise が reject された場合でも、pending を消し、エラー項目を履歴に追加し、
  // フォーカスを戻すこと（例外で UI が実行中のまま固まらないようにする）。
  it('should handle promise rejection and show an error', async () => {
    const { result } = renderProcessorHook();
    const testError = new Error('Unexpected failure');
    mockShellExecutionService.mockImplementation(() => ({
      pid: 12345,
      result: Promise.reject(testError),
    }));

    act(() => {
      result.current.handleShellCommand(
        'a-command',
        new AbortController().signal,
      );
    });
    const execPromise = onExecMock.mock.calls[0][0];

    await act(async () => await execPromise);

    expect(setPendingHistoryItemMock).toHaveBeenCalledWith(null);
    expect(addItemToHistoryMock).toHaveBeenCalledTimes(2);
    expect(addItemToHistoryMock.mock.calls[1][0]).toEqual({
      type: 'error',
      text: 'An unexpected error occurred: Unexpected failure',
    });
    expect(setShellInputFocusedMock).toHaveBeenCalledWith(false);
  });

  // 【補足】実行サービスが同期的に例外を投げた場合も、エラー表示に加えて後始末が行われること:
  // 一時ファイル（pwd 書き出し先）の削除と、abort イベントリスナーの解除（リスナーのリーク防止）。
  it('should handle synchronous errors during execution and clean up resources', async () => {
    const testError = new Error('Synchronous spawn error');
    mockShellExecutionService.mockImplementation(() => {
      throw testError;
    });
    // Mock that the temp file was created before the error was thrown
    // 例外が投げられる前に一時ファイルが作成されていた状態を模擬する。
    vi.mocked(fs.existsSync).mockReturnValue(true);

    const { result } = renderProcessorHook();
    const abortController = new AbortController();
    const addEventListenerSpy = vi.spyOn(
      abortController.signal,
      'addEventListener',
    );
    const removeEventListenerSpy = vi.spyOn(
      abortController.signal,
      'removeEventListener',
    );

    act(() => {
      result.current.handleShellCommand('a-command', abortController.signal);
    });
    const execPromise = onExecMock.mock.calls[0][0];

    await act(async () => await execPromise);

    expect(setPendingHistoryItemMock).toHaveBeenCalledWith(null);
    expect(addItemToHistoryMock).toHaveBeenCalledTimes(2);
    expect(addItemToHistoryMock.mock.calls[1][0]).toEqual({
      type: 'error',
      text: 'An unexpected error occurred: Synchronous spawn error',
    });
    const tmpFile = path.join(os.tmpdir(), 'shell_pwd_abcdef.tmp');
    // Verify that the temporary file was cleaned up
    // 一時ファイルが後始末されたことを確認する。
    expect(vi.mocked(fs.unlinkSync)).toHaveBeenCalledWith(tmpFile);
    expect(removeEventListenerSpy).toHaveBeenCalledWith(
      'abort',
      addEventListenerSpy.mock.calls[0][1],
    );
    expect(setShellInputFocusedMock).toHaveBeenCalledWith(false);
  });

  // 【補足】シェルモードは毎回新しいプロセスで実行される（状態を持たない）ため、`cd` しても次のコマンドには
  // 引き継がれない。一時ファイルに書き出された終了時の pwd が開始時と違えば、その旨を警告することを検証する。
  describe('Directory Change Warning', () => {
    it('should show a warning if the working directory changes', async () => {
      const tmpFile = path.join(os.tmpdir(), 'shell_pwd_abcdef.tmp');
      vi.mocked(fs.existsSync).mockReturnValue(true);
      vi.mocked(fs.readFileSync).mockReturnValue('/test/dir/new'); // A different directory （異なるディレクトリ）

      const { result } = renderProcessorHook();
      act(() => {
        result.current.handleShellCommand(
          'cd new',
          new AbortController().signal,
        );
      });
      const execPromise = onExecMock.mock.calls[0][0];

      act(() => {
        resolveExecutionPromise(createMockServiceResult());
      });
      await act(async () => await execPromise);

      const finalHistoryItem = addItemToHistoryMock.mock.calls[1][0];
      expect(finalHistoryItem.tools[0].resultDisplay).toContain(
        "WARNING: shell mode is stateless; the directory change to '/test/dir/new' will not persist.",
      );
      expect(vi.mocked(fs.unlinkSync)).toHaveBeenCalledWith(tmpFile);
    });

    it('should NOT show a warning if the directory does not change', async () => {
      vi.mocked(fs.existsSync).mockReturnValue(true);
      vi.mocked(fs.readFileSync).mockReturnValue('/test/dir'); // The same directory （同じディレクトリ）

      const { result } = renderProcessorHook();
      act(() => {
        result.current.handleShellCommand('ls', new AbortController().signal);
      });
      const execPromise = onExecMock.mock.calls[0][0];

      act(() => {
        resolveExecutionPromise(createMockServiceResult());
      });
      await act(async () => await execPromise);

      const finalHistoryItem = addItemToHistoryMock.mock.calls[1][0];
      expect(finalHistoryItem.tools[0].resultDisplay).not.toContain('WARNING');
    });
  });

  // 【補足】activeShellPtyId は、実行中の PTY プロセスの PID を保持する状態。UI はこれを使って
  // 実行中のシェルにキー入力を転送する（対話シェル）。実行開始で設定され、終了・失敗・例外で null に戻ることを検証する。
  describe('ActiveShellPtyId management', () => {
    beforeEach(() => {
      // The real service returns a promise that resolves with the pid and result promise
      //
      // 日本語
      // 実際のサービスが返す Promise は、PID と結果を表す Promise を含む値で解決します。
      mockShellExecutionService.mockImplementation((_cmd, _cwd, callback) => {
        mockShellOutputCallback = callback;
        return Promise.resolve({
          pid: 12345,
          result: new Promise((resolve) => {
            resolveExecutionPromise = resolve;
          }),
        });
      });
    });

    it('should have activeShellPtyId as null initially', () => {
      const { result } = renderProcessorHook();
      expect(result.current.activeShellPtyId).toBeNull();
    });

    it('should set activeShellPtyId when a command with a PID starts', async () => {
      const { result } = renderProcessorHook();

      act(() => {
        result.current.handleShellCommand('ls', new AbortController().signal);
      });

      await vi.waitFor(() => {
        expect(result.current.activeShellPtyId).toBe(12345);
      });
    });

    it('should update the pending history item with the ptyId', async () => {
      const { result } = renderProcessorHook();

      act(() => {
        result.current.handleShellCommand('ls', new AbortController().signal);
      });

      await vi.waitFor(() => {
        // Wait for the second call which is the functional update
        //
        // 日本語
        // 更新関数が渡される2回目の呼び出しを待ちます。
        expect(setPendingHistoryItemMock).toHaveBeenCalledTimes(2);
      });

      // The state update is functional, so we test it by executing it.
      //
      // 日本語
      // 状態更新には関数が渡されるので、実際に呼び出して検証します。
      const updaterFn = setPendingHistoryItemMock.mock.lastCall?.[0];
      expect(typeof updaterFn).toBe('function');

      // The initial state is the first call to setPendingHistoryItem
      //
      // 日本語
      // setPendingHistoryItem の初回呼び出しが初期状態です。
      const initialState = setPendingHistoryItemMock.mock.calls[0][0];
      const stateAfterPid = updaterFn(initialState);

      expect(stateAfterPid.tools[0].ptyId).toBe(12345);
    });

    it('should reset activeShellPtyId to null after successful execution', async () => {
      const { result } = renderProcessorHook();

      act(() => {
        result.current.handleShellCommand('ls', new AbortController().signal);
      });
      const execPromise = onExecMock.mock.calls[0][0];

      await vi.waitFor(() => {
        expect(result.current.activeShellPtyId).toBe(12345);
      });

      act(() => {
        resolveExecutionPromise(createMockServiceResult());
      });
      await act(async () => await execPromise);

      expect(result.current.activeShellPtyId).toBeNull();
    });

    it('should reset activeShellPtyId to null after failed execution', async () => {
      const { result } = renderProcessorHook();

      act(() => {
        result.current.handleShellCommand(
          'bad-cmd',
          new AbortController().signal,
        );
      });
      const execPromise = onExecMock.mock.calls[0][0];

      await vi.waitFor(() => {
        expect(result.current.activeShellPtyId).toBe(12345);
      });

      act(() => {
        resolveExecutionPromise(createMockServiceResult({ exitCode: 1 }));
      });
      await act(async () => await execPromise);

      expect(result.current.activeShellPtyId).toBeNull();
    });

    it('should reset activeShellPtyId to null if execution promise rejects', async () => {
      let rejectResultPromise: (reason?: unknown) => void;
      mockShellExecutionService.mockImplementation(() =>
        Promise.resolve({
          pid: 1234_5,
          result: new Promise((_, reject) => {
            rejectResultPromise = reject;
          }),
        }),
      );
      const { result } = renderProcessorHook();

      act(() => {
        result.current.handleShellCommand('cmd', new AbortController().signal);
      });
      const execPromise = onExecMock.mock.calls[0][0];

      await vi.waitFor(() => {
        expect(result.current.activeShellPtyId).toBe(12345);
      });

      act(() => {
        rejectResultPromise(new Error('Failure'));
      });

      await act(async () => await execPromise);

      expect(result.current.activeShellPtyId).toBeNull();
    });

    it('should not set activeShellPtyId on synchronous execution error and should remain null', async () => {
      mockShellExecutionService.mockImplementation(() => {
        throw new Error('Sync Error');
      });
      const { result } = renderProcessorHook();

      expect(result.current.activeShellPtyId).toBeNull(); // Pre-condition （前提条件）

      act(() => {
        result.current.handleShellCommand('cmd', new AbortController().signal);
      });
      const execPromise = onExecMock.mock.calls[0][0];

      // The hook's state should not have changed to a PID
      //
      // 日本語
      // フックの状態は PID に切り替わっていないはずです。
      expect(result.current.activeShellPtyId).toBeNull();

      await act(async () => await execPromise); // Let the promise resolve （Promise の解決を待つ）

      // And it should still be null after everything is done
      //
      // 日本語
      // すべての処理が終わった後も null のままです。
      expect(result.current.activeShellPtyId).toBeNull();
    });

    it('should not set activeShellPtyId if service does not return a PID', async () => {
      mockShellExecutionService.mockImplementation((_cmd, _cwd, callback) => {
        mockShellOutputCallback = callback;
        return Promise.resolve({
          pid: undefined, // No PID （PID なし）
          result: new Promise((resolve) => {
            resolveExecutionPromise = resolve;
          }),
        });
      });

      const { result } = renderProcessorHook();

      act(() => {
        result.current.handleShellCommand('ls', new AbortController().signal);
      });

      // Let microtasks run
      // マイクロタスクを実行させる。
      await act(async () => {});

      expect(result.current.activeShellPtyId).toBeNull();
    });
  });
});
