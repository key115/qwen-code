/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * U-33: executeUserShell reports through the stream events the transcript
 * already folds — a user-shell row, a synthetic run_shell_command card, and
 * an LLM history injection shared with ink's processor.
 *
 * 日本語
 * U-33: executeUserShell は、トランスクリプトがすでに畳み込み（fold）処理できるストリームイベントを
 * 通じて結果を報告する。具体的には、ユーザーシェル行・合成した run_shell_command カード、
 * そして ink のプロセッサーと共通の「LLM 履歴への注入」の 3 つ。
 */

// 【補足】このファイルの役割: shell-mode.ts の executeUserShell() を単体テストする。
// これは入力欄で `!ls -la` のように先頭に ! を付けて打ったとき（シェルモード）に、LLM を介さず
// ユーザー自身がコマンドを実行する処理で、opentui-app-shell.tsx から呼ばれる。
// 実行結果は (1) 画面上のツールカード（tool-start → tool-output → tool-result → tool-end の
// イベント列）として表示され、(2) addShellCommandToLlmHistory で LLM の会話履歴にも追加される
// （次の質問でモデルがその出力を参照できるようにするため）。
// 実際のシェル実行（ShellExecutionService.execute）はモックで置き換え、出力チャンクの送出と
// 終了結果の解決をテストから手動で操作する。
// 【補足】テスト名の (R1-67) や (R5-7) などは、過去のレビュー指摘番号を示す識別子。

import fs from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  MAX_RETAINED_TOOL_RESULT_DISPLAY_CHARS,
  type Config,
  type ShellExecutionResult,
  type ShellOutputEvent,
} from '@qwen-code/qwen-code-core';
import { executeUserShell } from './shell-mode.js';
import type { OpenTuiStreamEvent } from './event-adapter.js';

// 【補足】vi.hoisted で作ったモック関数は vi.mock のファクトリー内から参照できる
// （vi.mock はファイル先頭へ巻き上げられるため、通常の const では未初期化になる）。
// executeMock: ShellExecutionService.execute の代役、addHistoryMock: LLM 履歴への追加の代役。
const executeMock = vi.hoisted(() => vi.fn());
const addHistoryMock = vi.hoisted(() => vi.fn());
// Pinned so the POSIX-wrap assertions do not depend on the host platform
// (the wrap is skipped on win32 and the Windows lane collects this suite).
// 実行ホストの OS に依存せず POSIX 用ラップの検証ができるよう、プラットフォームを linux に固定する
// （win32 ではラップを省略するが、Windows 向けの CI レーンでもこのテスト群は実行されるため）。
// 【補足】ラップとは、コマンドを `{ cmd;\n}; __code=$?; pwd > ファイル; exit $__code` で包み、
// 実行後のカレントディレクトリを一時ファイルに書き出す仕組み（cd したことを警告するため）。
const osPlatformMock = vi.hoisted(() => vi.fn(() => 'linux'));

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  const mocked = { ...actual, platform: osPlatformMock };
  return { ...mocked, default: mocked };
});

// 【補足】executeUserShell はサンドボックス設定に応じて core の executeRuntimeShell を経由して
// シェルを実行する。このモックは beforeEach で「第 1 引数（runtime）を除いて executeMock に転送」
// するよう設定され、テストは最終的に executeMock に渡った引数を検証する。
const runtimeShellMock = vi.hoisted(() => vi.fn());
vi.mock('@qwen-code/qwen-code-core/sandbox/runtime-shell.js', () => ({
  executeRuntimeShell: runtimeShellMock,
}));

vi.mock('@qwen-code/qwen-code-core', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('@qwen-code/qwen-code-core')>();
  return {
    ...actual,
    ShellExecutionService: {
      ...actual.ShellExecutionService,
      execute: executeMock,
    },
  };
});

vi.mock('../hooks/shellCommandProcessor.js', async (importOriginal) => {
  const actual =
    await importOriginal<typeof import('../hooks/shellCommandProcessor.js')>();
  return {
    ...actual,
    addShellCommandToLlmHistory: addHistoryMock,
  };
});

// 【補足】LLM クライアントの偽物。currentChat を差し替えることで、実行中に /clear 等でチャットが
// 入れ替わった（別オブジェクトになった）／未初期化（undefined）になった状況を再現する。
// executeUserShell は開始時と完了時のチャットが同一のときだけ履歴に書き込む。
let currentChat: object | undefined = {};
const llmClient = {
  getChat: () => {
    if (currentChat === undefined) {
      // core's real shape (R5-7): getChat() throws while the client is
      // uninitialized, instead of returning undefined.
      // core の実際の挙動（R5-7）: クライアント未初期化の間、getChat() は undefined を返すのではなく例外を投げる。
      throw new Error('Chat not initialized');
    }
    return currentChat;
  },
  isInitialized: () => currentChat !== undefined,
};

// 【補足】executeUserShell が参照する Config の最小スタブ。usePty=true で疑似端末（node-pty）経由の実行になる。
function makeConfig(usePty: boolean): Config {
  return {
    getTargetDir: () => '/tmp/project',
    getShouldUseNodePtyShell: () => usePty,
    // Populated so the getShellExecutionConfig spread in executeUserShell is
    // observable: deleting it must fail the terminalWidth assertion below
    // instead of silently reverting !-commands to core defaults (R1-67).
    // executeUserShell 内で getShellExecutionConfig の結果を展開（spread）していることを観測できるよう、
    // 値を入れておく。展開をうっかり削除したら、! コマンドが黙って core の既定値に戻るのではなく、
    // 下の terminalWidth を含む検証が失敗するようにするため（R1-67）。
    getShellExecutionConfig: () => ({
      showColor: false,
      pager: 'cat',
      maxBufferedOutputBytes: 12345,
    }),
    getGeminiClient: () => llmClient,
  } as unknown as Config;
}

// 【補足】シェル実行結果を作るヘルパー。既定は「出力なし・終了コード 0・中断なし」の成功。
function makeResult(
  overrides: Partial<ShellExecutionResult> = {},
): ShellExecutionResult {
  return {
    rawOutput: Buffer.from(''),
    output: '',
    exitCode: 0,
    signal: null,
    error: null,
    aborted: false,
    promoted: false,
    ...overrides,
  } as ShellExecutionResult;
}

describe('executeUserShell', () => {
  // 【補足】出力表示は 1 秒間隔で間引き（throttle）されるため、偽タイマーで時間を手動で進める。
  // 各モックは毎回リセットし、前のテストの設定が残らないようにする。
  beforeEach(() => {
    vi.useFakeTimers();
    executeMock.mockReset();
    runtimeShellMock.mockReset();
    runtimeShellMock.mockImplementation((_runtime, ...args) =>
      executeMock(...args),
    );
    addHistoryMock.mockReset();
    currentChat = {};
    osPlatformMock.mockReturnValue('linux');
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  // 【補足】'echo hello' を実行開始させ、テストから操作できるハンドルを返すヘルパー。
  //  - events: executeUserShell が emit したストリームイベントの記録
  //  - done: executeUserShell 全体の Promise（結果確定後に解決）
  //  - emitOutput: シェルの出力チャンクを 1 つ流す（execute の第 3 引数のコールバックを呼ぶ）
  //  - resolveResult: シェルの終了結果を確定させる
  //  - executeArgs: execute に渡された引数（ラップ後のコマンド・cwd・signal・pty フラグ・設定）
  //  【補足】executeMock は呼ばれた時点で引数を捕捉するので、executeArgs は呼び出し後の値を返す前提。
  function setup(usePty = false) {
    const events: OpenTuiStreamEvent[] = [];
    let onOutputEvent!: (event: ShellOutputEvent) => void;
    let resolveResult!: (result: ShellExecutionResult) => void;
    let executeArgs: unknown[] = [];
    executeMock.mockImplementation((...args: unknown[]) => {
      executeArgs = args;
      onOutputEvent = args[2] as typeof onOutputEvent;
      return Promise.resolve({
        pid: 4242,
        result: new Promise((resolve) => {
          resolveResult = resolve;
        }),
      });
    });
    const controller = new AbortController();
    const done = executeUserShell(
      makeConfig(usePty),
      'echo hello',
      (event) => events.push(event),
      controller.signal,
      { width: 80, height: 24 },
    );
    return {
      events,
      done,
      emitOutput: (chunk: string) => onOutputEvent({ type: 'data', chunk }),
      resolveResult,
      executeArgs,
      signal: controller.signal,
    };
  }

  // 【補足】tool- で始まるイベントのカード ID を集める。1 回の実行で ID が 1 種類だけ＝同じカードを更新していることの確認用。
  const cardIds = (events: OpenTuiStreamEvent[]): Array<string | undefined> =>
    events
      .filter((event) => event.type.startsWith('tool-'))
      .map((event) => (event as { id?: string }).id);

  // 【補足】サンドボックス（読み取り専用ファイルシステム・ネットワーク遮断）が設定されているとき、
  // Config と「ラップ前の生のコマンド」が executeRuntimeShell にそのまま渡ることを確認する。
  // shell-mode.ts はサンドボックス有効時に pwd ラップを付けない（win32 と同じ扱い）ので、
  // 'echo sandbox' が加工されずに届く。
  it('passes the selected Config and raw command to the runtime sandbox', async () => {
    const config = makeConfig(false);
    config.getShellExecutionSandbox = () =>
      ({ filesystem: 'read-only', network: 'closed' }) as ReturnType<
        Config['getShellExecutionSandbox']
      >;
    executeMock.mockResolvedValue({ result: Promise.resolve(makeResult()) });
    const signal = new AbortController().signal;
    await executeUserShell(config, 'echo sandbox', () => {}, signal, {
      width: 80,
      height: 24,
    });
    expect(runtimeShellMock).toHaveBeenCalledWith(
      config,
      'echo sandbox',
      '/tmp/project',
      expect.any(Function),
      signal,
      false,
      expect.objectContaining({ terminalWidth: 80 }),
    );
  });

  // 【補足】基本の流れ。発生するイベントの順序:
  //  1. user-shell（入力したコマンドの行） 2. tool-start（run_shell_command カード作成）
  //  3. tool-description（カードにコマンド文字列） 4. tool-output（途中経過のスナップショット、1 秒間隔で間引き）
  //  5. tool-result（最終出力、末尾改行は除去） 6. tool-end（成功/失敗）
  // 最初のチャンク 'hello ' は 1 秒経過前なので表示されず、1001ms 後のチャンクで
  // それまでの累積 'hello world\n' がまとめて出る。最後に LLM 履歴へ出力が追加される。
  it('streams throttled snapshots and lands the whole output', async () => {
    const { events, done, emitOutput, resolveResult } = setup();
    emitOutput('hello ');
    vi.advanceTimersByTime(1001);
    emitOutput('world\n');
    expect(events).toEqual([
      { type: 'user-shell', text: 'echo hello' },
      {
        type: 'tool-start',
        id: expect.any(String),
        tool: 'run_shell_command',
        title: 'run_shell_command',
      },
      {
        type: 'tool-description',
        id: expect.any(String),
        description: 'echo hello',
      },
      {
        type: 'tool-output',
        id: expect.any(String),
        output: 'hello world\n',
      },
    ]);
    expect(new Set(cardIds(events)).size).toBe(1);
    resolveResult(
      makeResult({
        output: 'hello world\n',
        rawOutput: Buffer.from('hello world\n'),
      }),
    );
    await done;
    expect(events[4]).toEqual({
      type: 'tool-result',
      id: expect.any(String),
      display: 'hello world',
    });
    expect(events[5]).toEqual({
      type: 'tool-end',
      id: expect.any(String),
      success: true,
      summary: 'ok',
    });
    expect(addHistoryMock).toHaveBeenCalledWith(
      llmClient,
      'echo hello',
      'hello world',
    );
  });

  it('compacts an over-long card display but hands the model the whole output', async () => {
    // ink's split: the UI history row is compacted, addShellCommandToLlmHistory
    // keeps the verbatim text. Un-compacted, a long command would also pin the
    // whole output in the transcript for the rest of the session.
    // ink と同じ分担: UI 履歴の行は短く切り詰め、addShellCommandToLlmHistory には原文のまま渡す。
    // 切り詰めないと、長い出力のコマンドが 1 回走っただけで、その全出力がセッション終了まで
    // トランスクリプト（メモリ）に居座ってしまう。
    // 【補足】切り詰めは「先頭を残し、末尾も少し残す」形。先頭 1000 文字の 'a' と末尾の 'z' の両方が
    // 表示に残ることを確認している。上限は core の MAX_RETAINED_TOOL_RESULT_DISPLAY_CHARS。
    const long = `${'a'.repeat(1000)}${'z'.repeat(40_000)}`;
    const { events, done, resolveResult } = setup();
    resolveResult(makeResult({ output: long, rawOutput: Buffer.from(long) }));
    await done;
    const result = events[events.length - 2];
    expect(result?.type).toBe('tool-result');
    if (result?.type !== 'tool-result') throw new Error('no result event');
    expect(result.display.length).toBeLessThanOrEqual(
      MAX_RETAINED_TOOL_RESULT_DISPLAY_CHARS,
    );
    expect(result.display.startsWith('a'.repeat(1000))).toBe(true);
    expect(result.display.endsWith('zzzz')).toBe(true);
    expect(addHistoryMock).toHaveBeenLastCalledWith(
      llmClient,
      'echo hello',
      long,
    );
  });

  // 【補足】実行途中のスナップショット（tool-output）も同じ上限で切り詰められることの確認。
  it('compacts a streamed snapshot beyond what the card may retain', async () => {
    const long = 'b'.repeat(MAX_RETAINED_TOOL_RESULT_DISPLAY_CHARS + 5000);
    const { events, done, emitOutput, resolveResult } = setup();
    emitOutput('x');
    vi.advanceTimersByTime(1001);
    emitOutput(long);
    const snapshot = events.find((event) => event.type === 'tool-output');
    expect(snapshot?.type).toBe('tool-output');
    if (snapshot?.type !== 'tool-output') throw new Error('no snapshot');
    expect(snapshot.output.length).toBeLessThanOrEqual(
      MAX_RETAINED_TOOL_RESULT_DISPLAY_CHARS,
    );
    expect(snapshot.output.startsWith('x')).toBe(true);
    resolveResult(makeResult());
    await done;
  });

  // 【補足】途中出力が一度も表示されなかった（すぐ終わった）場合でも、最終結果がカードに載る。
  it('lands the full output on the card when nothing was streamed', async () => {
    const { events, done, resolveResult } = setup();
    resolveResult(
      makeResult({
        output: 'hello world\n',
        rawOutput: Buffer.from('hello world\n'),
      }),
    );
    await done;
    expect(events[events.length - 2]).toEqual({
      type: 'tool-result',
      id: expect.any(String),
      display: 'hello world',
    });
    expect(addHistoryMock).toHaveBeenCalledWith(
      llmClient,
      'echo hello',
      'hello world',
    );
  });

  // 【補足】終了コードが 0 以外なら、出力の前に "Command exited with code N." を付け、カードを失敗表示にする。
  // LLM 履歴にも同じ接頭辞付きの文字列を渡し、モデルが失敗を認識できるようにする。
  it('prefixes the exit-code status and marks the card failed', async () => {
    const { events, done, resolveResult } = setup();
    resolveResult(
      makeResult({
        exitCode: 1,
        output: 'boom\n',
        rawOutput: Buffer.from('boom\n'),
      }),
    );
    await done;
    expect(events[events.length - 2]).toEqual({
      type: 'tool-result',
      id: expect.any(String),
      display: 'Command exited with code 1.\nboom',
    });
    expect(events[events.length - 1]).toMatchObject({
      type: 'tool-end',
      success: false,
      summary: 'error',
    });
    expect(addHistoryMock).toHaveBeenCalledWith(
      llmClient,
      'echo hello',
      'Command exited with code 1.\nboom',
    );
  });

  // 【補足】途中出力（スナップショット）をすでに表示していた場合でも、最終結果で置き換えるので
  // カード上の出力が 2 重にならないことの確認。
  it('keeps one copy of the output when the card was already streamed', async () => {
    const { events, done, emitOutput, resolveResult } = setup();
    emitOutput('boom ');
    vi.advanceTimersByTime(1001);
    emitOutput('one\n');
    resolveResult(
      makeResult({
        exitCode: 1,
        output: 'boom one\n',
        rawOutput: Buffer.from('boom one\n'),
      }),
    );
    await done;
    expect(events.filter((event) => event.type === 'tool-output')).toEqual([
      { type: 'tool-output', id: expect.any(String), output: 'boom one\n' },
    ]);
    // The result replaces the streamed snapshot, so the card reads as one
    // status line over one copy of the output rather than the two glued
    // together.
    // 結果がストリーミング中のスナップショットを置き換えるので、カードは「状態行 1 行＋出力 1 部」として読める。
    // 2 つがくっついて同じ出力が 2 回並ぶことはない。
    expect(events[events.length - 2]).toEqual({
      type: 'tool-result',
      id: expect.any(String),
      display: 'Command exited with code 1.\nboom one',
    });
    expect(addHistoryMock).toHaveBeenCalledWith(
      llmClient,
      'echo hello',
      'Command exited with code 1.\nboom one',
    );
  });

  // 【補足】実行中にチャットが別のものに入れ替わった（/clear や /resume など）場合は、
  // 古いコマンドの出力を新しい会話に紛れ込ませないよう、履歴への書き込みをしない。
  it('skips the history write when the chat was swapped mid-run', async () => {
    const { done, resolveResult } = setup();
    currentChat = { swapped: true };
    resolveResult(
      makeResult({ output: 'late\n', rawOutput: Buffer.from('late\n') }),
    );
    await done;
    expect(addHistoryMock).not.toHaveBeenCalled();
  });

  it('runs the command when the client is uninitialized at start (R5-7)', async () => {
    // Boot timing (U-31): getChat() throws while uninitialized. The command
    // itself never needs a chat, so the identity read must be guarded — an
    // unguarded read rejects the whole execution before the command starts.
    // 起動時のタイミング（U-31）: 未初期化の間は getChat() が例外を投げる。コマンド自体はチャットを
    // 必要としないので、チャットの同一性を読む処理はガードしておかなければならない。ガードが無いと、
    // コマンドが始まる前に実行全体が reject されてしまう。
    currentChat = undefined;
    const { events, done, resolveResult } = setup();
    resolveResult(
      makeResult({ output: 'hi\n', rawOutput: Buffer.from('hi\n') }),
    );
    await done;
    expect(events[events.length - 1]).toMatchObject({
      type: 'tool-end',
      success: true,
      summary: 'ok',
    });
    // Uninitialized never matches a live chat, so no history write either.
    // 未初期化は生きているチャットとは決して一致しないので、履歴への書き込みも行われない。
    expect(addHistoryMock).not.toHaveBeenCalled();
  });

  it('lands a successful card when the chat is gone at completion (R5-7)', async () => {
    const { events, done, resolveResult } = setup();
    // /clear swapped (or dropped) the chat while the command ran: the
    // completion check must consult isInitialized first, or getChat() throws
    // inside the result chain and turns a finished command into an error.
    // コマンド実行中に /clear がチャットを入れ替えた（または破棄した）状況。完了時のチェックは
    // まず isInitialized を確認しなければならない。さもないと結果処理の途中で getChat() が例外を投げ、
    // 正常に終わったコマンドがエラー扱いになってしまう。
    currentChat = undefined;
    resolveResult(
      makeResult({ output: 'late\n', rawOutput: Buffer.from('late\n') }),
    );
    await done;
    expect(events[events.length - 1]).toMatchObject({
      type: 'tool-end',
      success: true,
      summary: 'ok',
    });
    expect(events.some((event) => event.type === 'error')).toBe(false);
    expect(addHistoryMock).not.toHaveBeenCalled();
  });

  // 【補足】Ctrl+C 等でユーザーが中断した（aborted）コマンドは、出力なしでもその旨を表示し、
  // カードの summary を 'cancelled' にする。
  it('marks a cancelled command as failed', async () => {
    const { events, done, resolveResult } = setup();
    resolveResult(makeResult({ aborted: true }));
    await done;
    expect(events[events.length - 2]).toEqual({
      type: 'tool-result',
      id: expect.any(String),
      display: 'Command was cancelled.\n(Command produced no output)',
    });
    // 'cancelled' (not 'error'): ink paints Canceled for a user-cancelled
    // `!` command, and /resume replay maps the same event to 'cancelled' —
    // reverting to 'error' must red this (R1-22).
    // 'error' ではなく 'cancelled' にする: ink はユーザーが中断した `!` コマンドを Canceled と表示し、
    // /resume の再生も同じイベントを 'cancelled' に対応付けている。'error' に戻したらこのテストが失敗（red）するべき（R1-22）。
    expect(events[events.length - 1]).toEqual({
      type: 'tool-end',
      id: expect.any(String),
      success: false,
      summary: 'cancelled',
    });
  });

  // 【補足】カード ID が衝突すると、2 つのコマンドの出力が同じカードに混ざってしまう。
  // 同じミリ秒内に 2 回実行しても ID が別になることを確認する。
  it('keeps card ids unique across two calls in the same millisecond', async () => {
    executeMock.mockImplementation(() =>
      Promise.resolve({ pid: 1, result: Promise.resolve(makeResult()) }),
    );
    const run = () => {
      const events: OpenTuiStreamEvent[] = [];
      const done = executeUserShell(
        makeConfig(false),
        'echo hello',
        (event) => events.push(event),
        new AbortController().signal,
        { width: 80, height: 24 },
      );
      return { events, done };
    };
    // Fake timers freeze Date.now(), so both calls start within the same
    // millisecond — where a Date.now()-derived id would collide.
    // 偽タイマーは Date.now() を止めるので、2 つの呼び出しは同じミリ秒内に始まる。
    // Date.now() から作る ID なら、ここで衝突する。
    const a = run();
    const b = run();
    await Promise.all([a.done, b.done]);
    const startId = (events: OpenTuiStreamEvent[]): string => {
      for (const event of events) {
        if (event.type === 'tool-start') return event.id;
      }
      throw new Error('no tool-start event');
    };
    expect(startId(a.events)).not.toBe(startId(b.events));
  });

  // 【補足】出力がバイナリ（NUL バイト等を含む）なら、文字化けした内容ではなく案内文を表示する。
  it('substitutes a placeholder for binary output', async () => {
    const { events, done, resolveResult } = setup();
    resolveResult(makeResult({ rawOutput: Buffer.from([0, 1, 2, 3]) }));
    await done;
    expect(events[events.length - 2]).toEqual({
      type: 'tool-result',
      id: expect.any(String),
      display: '[Command produced binary output, which is not shown.]',
    });
  });

  // 【補足】シェルモードの各コマンドは別プロセスで動く（状態を持たない）ため、`cd` しても次のコマンドには
  // 引き継がれない。それを利用者に知らせる仕組みの検証:
  //  1. コマンドを `{ cmd;\n}; __code=$?; pwd > "一時ファイル"; exit $__code` で包む（終了コードは保持）
  //  2. execute の引数（cwd・pty フラグ・getShellExecutionConfig と端末サイズの合成）を確認
  //  3. テストが一時ファイルに別ディレクトリを書き込み、実行後に cd したかのような状況を作る
  //  4. 結果の先頭に WARNING が付き、一時ファイルが削除されていることを確認
  it('warns when the command changed the directory and cleans up the pwd file', async () => {
    const { events, done, resolveResult, executeArgs } = setup();
    const wrapped = executeArgs[0] as string;
    expect(wrapped).toMatch(
      /^\{ echo hello;\n\}; __code=\$\?; pwd > "[^"]+"; exit \$__code$/,
    );
    const pwdFilePath = /pwd > "([^"]+)"/.exec(wrapped)![1];
    expect(executeArgs[1]).toBe('/tmp/project');
    expect(executeArgs[4]).toBe(false);
    expect(executeArgs[5]).toEqual({
      showColor: false,
      pager: 'cat',
      maxBufferedOutputBytes: 12345,
      terminalWidth: 80,
      terminalHeight: 24,
    });
    fs.writeFileSync(pwdFilePath, '/tmp/elsewhere\n');
    resolveResult(
      makeResult({ output: 'moved\n', rawOutput: Buffer.from('moved\n') }),
    );
    await done;
    expect(events[events.length - 2]).toEqual({
      type: 'tool-result',
      id: expect.any(String),
      display:
        "WARNING: shell mode is stateless; the directory change to '/tmp/elsewhere' will not persist.\n\nmoved",
    });
    expect(fs.existsSync(pwdFilePath)).toBe(false);
  });

  // 【補足】Windows（cmd/PowerShell）では POSIX シェル構文のラップが使えないため、コマンドをそのまま実行する。
  it('runs the command bare on win32 without the pwd wrap', async () => {
    osPlatformMock.mockReturnValue('win32');
    const { events, done, resolveResult, executeArgs } = setup();
    expect(executeArgs[0]).toBe('echo hello');
    resolveResult(
      makeResult({ output: 'hi\n', rawOutput: Buffer.from('hi\n') }),
    );
    await done;
    expect(events[events.length - 2]).toEqual({
      type: 'tool-result',
      id: expect.any(String),
      display: 'hi',
    });
    expect(addHistoryMock).toHaveBeenCalledWith(llmClient, 'echo hello', 'hi');
  });

  // 【補足】pty（疑似端末）モードでは出力が画面制御シーケンスを含む「画面全体の状態」になるため、
  // 途中経過をカードに流さず、最終結果だけを表示する。
  it('does not stream pty output to the running card', async () => {
    const { events, done, emitOutput, resolveResult, executeArgs } =
      setup(true);
    expect(executeArgs[4]).toBe(true);
    vi.advanceTimersByTime(5000);
    emitOutput('full screen state');
    resolveResult(
      makeResult({ output: 'final\n', rawOutput: Buffer.from('final\n') }),
    );
    await done;
    expect(events.filter((event) => event.type === 'tool-output')).toHaveLength(
      0,
    );
    expect(events[events.length - 2]).toEqual({
      type: 'tool-result',
      id: expect.any(String),
      display: 'final',
    });
  });

  // 【補足】作業ディレクトリ（プロジェクトの targetDir）と、呼び出し元の中断シグナル（AbortSignal）が
  // そのまま実行サービスに渡ることの確認。signal が渡らないと Esc/Ctrl+C でコマンドを止められない。
  it('hands the caller cwd and abort signal to ShellExecutionService (R1-67)', async () => {
    const { done, resolveResult, executeArgs, signal } = setup();
    expect(executeArgs[1]).toBe('/tmp/project');
    expect(executeArgs[3]).toBe(signal);
    resolveResult(makeResult());
    await done;
  });

  // 【補足】コマンド末尾に `# note` のようなシェルコメントがあると、同じ行に続けて書いた `}` が
  // コメントの一部になって構文が壊れる。`}` を改行の後に置くことでこれを防いでいることを確認する。
  it('closes the pwd brace group on its own line so a trailing comment cannot swallow it (R1-68)', async () => {
    const events: OpenTuiStreamEvent[] = [];
    let executeArgs: unknown[] = [];
    executeMock.mockImplementation((...args: unknown[]) => {
      executeArgs = args;
      return Promise.resolve({
        pid: 1,
        result: Promise.resolve(makeResult()),
      });
    });
    const done = executeUserShell(
      makeConfig(false),
      'echo hi # note',
      (event) => events.push(event),
      new AbortController().signal,
      { width: 80, height: 24 },
    );
    await done;
    expect(executeArgs[0]).toMatch(
      /^\{ echo hi # note;\n\}; __code=\$\?; pwd > "[^"]+"; exit \$__code$/,
    );
  });

  it('closes a dangling line continuation before appending the terminator so it is not escaped (R6-8)', async () => {
    const events: OpenTuiStreamEvent[] = [];
    let executeArgs: unknown[] = [];
    executeMock.mockImplementation((...args: unknown[]) => {
      executeArgs = args;
      return Promise.resolve({
        pid: 1,
        result: Promise.resolve(makeResult()),
      });
    });
    const done = executeUserShell(
      makeConfig(false),
      'echo hi \\',
      (event) => events.push(event),
      new AbortController().signal,
      { width: 80, height: 24 },
    );
    await done;
    // The appended `;` must start its own line: a bare `;` right after the
    // backslash is escaped into a literal `;` argument (bash runs `ls ';'`).
    // 末尾に付け足す `;` は新しい行から始めなければならない。バックスラッシュの直後に `;` を置くと
    // エスケープされて文字としての `;` 引数になってしまう（bash が `ls ';'` を実行する）。
    // 【補足】`echo hi \` のように行継続（\）で終わる入力への対策（R6-8）。
    expect(executeArgs[0]).toMatch(
      /^\{ echo hi \\\n;\n\}; __code=\$\?; pwd > "[^"]+"; exit \$__code$/,
    );
  });

  // 【補足】シグナル（例: 9 = SIGKILL）で終了した場合は、終了コードが null でも 0 でも失敗扱い。
  // 【推測】実行経路（pty / 通常の child_process）によって結果の形が異なる 2 パターン（leg shapes）を両方検証する。
  it('marks a signal termination as failed on both leg shapes (R1-67)', async () => {
    for (const overrides of [
      { signal: 9, exitCode: null },
      { signal: 9, exitCode: 0 },
    ] as Array<Partial<ShellExecutionResult>>) {
      const { events, done, resolveResult } = setup();
      resolveResult(makeResult(overrides));
      await done;
      expect(events[events.length - 2]).toEqual({
        type: 'tool-result',
        id: expect.any(String),
        display:
          'Command terminated by signal: 9.\n(Command produced no output)',
      });
      expect(events[events.length - 1]).toMatchObject({
        type: 'tool-end',
        success: false,
        summary: 'error',
      });
    }
  });

  // 【補足】プロセス起動失敗（例: シェルが見つからない ENOENT）が結果の error に入っている場合、
  // そのメッセージを先頭に表示して失敗扱いにする。
  it('prefixes a spawn error and marks the card failed (R1-67)', async () => {
    const { events, done, resolveResult } = setup();
    resolveResult(
      makeResult({ error: new Error('spawn ENOENT'), exitCode: null }),
    );
    await done;
    expect(events[events.length - 2]).toEqual({
      type: 'tool-result',
      id: expect.any(String),
      display: 'spawn ENOENT\n(Command produced no output)',
    });
    expect(events[events.length - 1]).toMatchObject({
      type: 'tool-end',
      success: false,
      summary: 'error',
    });
  });

  // 【補足】execute() 自体が reject した（想定外の例外）場合でも executeUserShell は例外を外に投げず、
  // error イベントを出してカードを失敗で閉じる。カードが「実行中」のまま残らないようにするため。
  it('reports an execution failure as an error event and a failed card', async () => {
    const events: OpenTuiStreamEvent[] = [];
    executeMock.mockImplementation(() =>
      Promise.reject(new Error('spawn failed')),
    );
    await executeUserShell(
      makeConfig(false),
      'echo hello',
      (event) => events.push(event),
      new AbortController().signal,
      { width: 80, height: 24 },
    );
    expect(events[events.length - 2]).toEqual({
      type: 'error',
      text: 'An unexpected error occurred: spawn failed',
    });
    expect(events[events.length - 1]).toMatchObject({
      type: 'tool-end',
      success: false,
      summary: 'error',
    });
  });
});
