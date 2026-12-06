/**
 * @license
 * SPDX-License-Identifier: MIT
 *
 * Part of the vendored fork of @jrichman/ink v6.6.7, ported to TypeScript
 * with modifications by the Qwen Team. Original work Copyright (c) Vadym
 * Demedes <vadimdemedes@hey.com> (github.com/vadimdemedes), licensed MIT.
 * See packages/cli/src/ink/LICENSE for the full MIT text.
 */

import { EventEmitter } from 'node:events';
import { createElement } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import Ink from './ink.js';
import InternalApp from './components/App.js';
import useStdout from './compat/use-stdout.js';
import { AlternateScreen } from './components/AlternateScreen.js';
import {
  CURSOR_HOME,
  cursorDown,
  cursorPosition,
  ERASE_LINE,
  ERASE_SCREEN,
  ERASE_SCROLLBACK,
  eraseToEndOfScreen,
  RESET_SCROLL_REGION,
} from './termio/csi.js';
import { EXIT_ALT_SCREEN, SHOW_CURSOR } from './termio/dec.js';
import { RESTORE_CURSOR, SAVE_CURSOR } from './termio/esc.js';
import { LINK_END } from './termio/osc.js';
import { PhysicalTerminalModel } from './testing/physical-terminal-model.js';

// 【補足】このファイルの役割: ink.tsx の Ink クラス（React ツリーを端末に描画する本体）と
// components/App.tsx の InternalApp（キー入力の解析）のテスト。
//   - 「Ink main-screen recovery」: 通常画面（main screen）で、起動時・会話クリア・表示領域の再構築・
//     代替画面（alternate screen）からの復帰の際に、どのエスケープシーケンスを出し、
//     端末のスクロール履歴（scrollback）を消すか／残すかを検証する。
//   - 「Ink bracketed-paste recovery」: 貼り付け開始（ESC[200~）だけ届き終了（ESC[201~）が来ない場合に、
//     2 秒後に貼り付け内容を確定させて入力が固まらないことを検証する。
// 実端末の代わりに write を vi.fn() にしたモックストリームを使い、出力文字列を連結して検査する。

// 【補足】Node の WriteStream に、テストで書き換える isTTY / columns / rows と、
// 呼び出し履歴を取れる write モックを持たせた型。EventEmitter を土台に Object.assign で作る。
type MockWriteStream = NodeJS.WriteStream & {
  isTTY: boolean;
  columns: number;
  rows: number;
  write: ReturnType<typeof vi.fn>;
};

function createWriteStream(isTTY: boolean): MockWriteStream {
  return Object.assign(new EventEmitter(), {
    isTTY,
    columns: 80,
    rows: 24,
    write: vi.fn(() => true),
  }) as unknown as MockWriteStream;
}

function createReadStream(): NodeJS.ReadStream {
  return Object.assign(new EventEmitter(), {
    isTTY: false,
    isRaw: false,
    pause: vi.fn(),
    resume: vi.fn(),
    ref: vi.fn(),
    read: vi.fn(() => null),
  }) as unknown as NodeJS.ReadStream;
}

// 【補足】モックの write に渡された全チャンクを順に連結し、端末へ送られた出力全体を 1 つの文字列にする。
function outputOf(stream: MockWriteStream): string {
  return stream.write.mock.calls.map(([chunk]) => String(chunk)).join('');
}

describe('Ink main-screen recovery', () => {
  const instances: Array<{ ink: Ink; stdout: MockWriteStream }> = [];

  afterEach(() => {
    vi.useRealTimers();
    for (const { ink, stdout } of instances.splice(0)) {
      // Avoid writing terminal-mode cleanup to the real test process stdout.
      // 端末モードを解除する出力が、実際のテストプロセスの標準出力に書き込まれるのを避ける。
      stdout.isTTY = false;
      ink.unmount();
    }
  });

  // 【補足】TTY 扱いのモック stdout で Ink を生成する。既定では起動時の初期化出力を mockClear で捨て、
  // テスト対象の操作で出た出力だけを検査できるようにする。起動時の出力を見たいテストは captureStartupOutput を true にする。
  function createInk({
    captureStartupOutput = false,
  }: {
    captureStartupOutput?: boolean;
  } = {}): { ink: Ink; stdout: MockWriteStream } {
    const stdout = createWriteStream(true);
    const instance = {
      ink: new Ink({
        stdout,
        stdin: createReadStream(),
        stderr: createWriteStream(false),
        exitOnCtrlC: false,
        patchConsole: false,
      }),
      stdout,
    };
    instances.push(instance);
    if (!captureStartupOutput) {
      stdout.write.mockClear();
    }
    return instance;
  }

  // 【補足】useStdout() フックが process.stdout ではなく Ink に渡した stdout を返し、
  // その write（ここではウィンドウタイトルを設定する OSC 0 シーケンス）がそのストリームに届くこと。
  it('provides the configured stdout stream to useStdout consumers', () => {
    const { ink, stdout } = createInk();
    let stdoutContext: ReturnType<typeof useStdout> | undefined;

    function StdoutProbe() {
      stdoutContext = useStdout();
      return null;
    }

    ink.render(createElement(StdoutProbe));

    expect(stdoutContext?.stdout).toBe(stdout);
    stdout.write.mockClear();

    const titleSequence = '\x1b]0;✦ Session title | Working\x07';
    stdoutContext?.write(titleSequence);

    expect(stdout.write).toHaveBeenCalledWith(titleSequence);
  });

  it('enters the alternate screen through the configured stdout when process.stdout is patched', () => {
    const { ink, stdout } = createInk();
    // The interactive CLI patches process.stdout.write to keep stray output
    // off the UI; the DEC 1049 switch must still reach the terminal.
    // 対話 CLI は意図しない出力が UI に混ざらないよう process.stdout.write を差し替えるが、DEC 1049 の画面切り替えは端末まで届く必要がある。
    const patchedWrite = vi
      .spyOn(process.stdout, 'write')
      .mockImplementation(() => true);
    try {
      ink.render(
        createElement(AlternateScreen, {
          mouseTracking: false,
          children: null,
        }),
      );
    } finally {
      patchedWrite.mockRestore();
    }

    expect(outputOf(stdout)).toContain('\x1b[?1049h');
    expect(
      patchedWrite.mock.calls.some(([chunk]) =>
        String(chunk).includes('\x1b[?1049h'),
      ),
    ).toBe(false);
  });

  // 【補足】起動時は、リンク・スタイルのリセット → スクロール領域の解除 → カーソル位置以降の消去 →
  // 端末の行数分の改行で既存の内容を履歴側に押し出す → カーソルを左上へ、という順で出力する。
  // 画面全体の消去（ERASE_SCREEN）や履歴の消去（ERASE_SCROLLBACK）は使わず、ユーザーのシェル履歴を残す。
  it('starts at the top of a fresh viewport without clearing history', () => {
    const { stdout } = createInk({ captureStartupOutput: true });

    const output = outputOf(stdout);
    expect(output).toContain(
        LINK_END +
        '\x1b[0m' +
        SAVE_CURSOR +
        RESET_SCROLL_REGION +
        RESTORE_CURSOR +
        eraseToEndOfScreen() +
        '\r\n'.repeat(stdout.rows) +
        CURSOR_HOME +
        SHOW_CURSOR,
    );
    expect(output).not.toContain(ERASE_SCREEN);
    expect(output).not.toContain(ERASE_SCROLLBACK);
  });

  // 【補足】PhysicalTerminalModel（端末をシミュレートするテスト用モデル）で起動時の出力を再生し、
  // シェルの出力とプロンプト（「$ qwen」）までだけが履歴に入り、プロンプトより下の古い表示は履歴に入らず、
  // 表示領域は空・カーソルは左上 (0,0) になることを確認する。
  it('moves only the shell prefix into native scrollback on startup', () => {
    const { stdout } = createInk({ captureStartupOutput: true });
    const terminal = new PhysicalTerminalModel(stdout.columns, stdout.rows);

    terminal.write(
      'shell output\r\n$ qwen' +
        SAVE_CURSOR +
        cursorPosition(10, 1) +
        'stale content below the prompt' +
        RESTORE_CURSOR,
    );
    terminal.write(outputOf(stdout));

    expect(terminal.scrollbackLines).toEqual([
      'shell output',
      '$ qwen',
    ]);
    expect(terminal.activeLines).toEqual(
      Array.from({ length: stdout.rows }, () => ''),
    );
    expect(terminal.cursor).toEqual({ x: 0, y: 0 });
  });

  // 【補足】clearConversation()（/clear 相当【推測】）は画面と履歴を消すが、古いフレームを描き直さないこと。
  // 処理はマイクロタスクで実行されるため queueMicrotask で 1 回分待ってから検査する。
  it('clears a conversation without rendering the stale frame', async () => {
    const { ink, stdout } = createInk();
    const renderSpy = vi.spyOn(ink, 'onRender');

    ink.clearConversation();
    await new Promise<void>((resolve) => queueMicrotask(resolve));

    expect(outputOf(stdout)).toContain(
      ERASE_SCREEN + ERASE_SCROLLBACK + CURSOR_HOME,
    );
    expect(renderSpy).not.toHaveBeenCalled();
  });

  // 【補足】表示領域のリセットは行単位の消去（ERASE_LINE）だけで行い、画面全体や履歴は消さないこと。
  it('rebuilds the viewport without clearing screen or scrollback', async () => {
    const { ink, stdout } = createInk();

    ink.requestViewportReset();
    await new Promise<void>((resolve) => queueMicrotask(resolve));

    const output = outputOf(stdout);
    expect(output).toContain(ERASE_LINE);
    expect(output).not.toContain(ERASE_SCREEN);
    expect(output).not.toContain(ERASE_SCROLLBACK);
  });

  // 【補足】記録（transcript）全体を置き換える場合（例: ui/components/messages/SubagentGroupDisplay.tsx からの全体再描画）は、古い内容が残らないよう
  // 画面と端末の履歴の両方を消すこと。
  it('clears native history when replacing the active transcript', async () => {
    const { ink, stdout } = createInk();

    ink.requestTranscriptReplacement();
    await new Promise<void>((resolve) => queueMicrotask(resolve));

    const output = outputOf(stdout);
    expect(output).toContain(ERASE_SCREEN);
    expect(output).toContain(ERASE_SCROLLBACK);
  });

  // 【補足】外部の TUI（エディタなど）のために代替画面へ入り、戻るときに通常画面の履歴を消さないこと。
  it('returns from an external TUI without clearing main scrollback', () => {
    const { ink, stdout } = createInk();
    ink.enterAlternateScreen();
    stdout.write.mockClear();

    ink.exitAlternateScreen();

    const output = outputOf(stdout);
    expect(output).toContain(EXIT_ALT_SCREEN);
    expect(output).not.toContain(ERASE_SCROLLBACK);
  });

  // 【補足】private なフィールドに as unknown as でアクセスし、フレームのカーソル位置を y=100 という
  // 表示領域外の値にした状態で onRender() を呼ぶ。カーソルを戻す移動量が端末の行数 − 1 に制限され、
  // 100 行下へ移動するような不正なシーケンスを出さないことを確認する。
  it('clamps main-screen cursor restoration to the viewport height', () => {
    const { ink, stdout } = createInk();
    const internals = ink as unknown as {
      displayCursor: { x: number; y: number } | null;
      frontFrame: { cursor: { x: number; y: number } };
      log: { render: (...args: unknown[]) => Array<{ type: string; content?: string }> };
    };
    internals.displayCursor = { x: 0, y: 0 };
    internals.frontFrame.cursor = { x: 0, y: 100 };
    vi.spyOn(internals.log, 'render').mockReturnValue([
      { type: 'stdout', content: 'paint' },
    ]);

    ink.onRender();

    const output = outputOf(stdout);
    expect(output).toContain(cursorDown(stdout.rows - 1));
    expect(output).not.toContain(cursorDown(100));
  });
});

// 【補足】ブラケットペースト（bracketed paste）: 端末は貼り付けた文字列を ESC[200~ と ESC[201~ で挟んで送る。
// 終了シーケンスが失われると入力が「貼り付け中」のまま固まるため、2 秒のタイマーで回復させる。
// vi.useFakeTimers() で時間を進めて、境界（1999ms では未発火、2000ms で発火）を検証する。
describe('Ink bracketed-paste recovery', () => {
  function createInternalApp(): InternalApp {
    return new InternalApp({
      children: null,
      stdin: createReadStream(),
      stdout: createWriteStream(true),
      stderr: createWriteStream(false),
      exitOnCtrlC: false,
      onExit: vi.fn(),
      terminalColumns: 80,
      terminalRows: 24,
    });
  }

  afterEach(() => {
    vi.useRealTimers();
  });

  it('flushes an unterminated paste after two seconds', () => {
    vi.useFakeTimers();
    const app = createInternalApp();
    const inputListener = vi.fn();
    app.internal_eventEmitter.on('input', inputListener);

    app.processInput('\x1b[200~partial paste');

    expect(app.keyParseState.mode).toBe('IN_PASTE');
    expect(app.keyParseState.incomplete).toBe('');
    expect(app.incompleteEscapeTimer).not.toBeNull();

    vi.advanceTimersByTime(1999);
    expect(inputListener).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(inputListener).toHaveBeenCalledTimes(1);
    expect(inputListener).toHaveBeenCalledWith(
      expect.objectContaining({
        keypress: expect.objectContaining({
          isPasted: true,
          sequence: 'partial paste',
        }),
      }),
    );
    expect(app.keyParseState.mode).toBe('NORMAL');
    expect(app.incompleteEscapeTimer).toBeNull();
  });

  // 【補足】2 回に分かれて届いても終了シーケンスが来れば即座に 1 回だけ配信し、回復タイマーは解除されること。
  it('dispatches a completed paste immediately and cancels recovery', () => {
    vi.useFakeTimers();
    const app = createInternalApp();
    const inputListener = vi.fn();
    app.internal_eventEmitter.on('input', inputListener);

    app.processInput('\x1b[200~hello');
    app.processInput(' world\x1b[201~');

    expect(inputListener).toHaveBeenCalledTimes(1);
    expect(inputListener).toHaveBeenCalledWith(
      expect.objectContaining({
        keypress: expect.objectContaining({
          isPasted: true,
          sequence: 'hello world',
        }),
      }),
    );
    expect(app.keyParseState.mode).toBe('NORMAL');
    expect(app.incompleteEscapeTimer).toBeNull();

    vi.advanceTimersByTime(2000);
    expect(inputListener).toHaveBeenCalledTimes(1);
  });

  // 【補足】中身が空のまま終了しない貼り付けは、何も配信せずに通常モードへ戻り、タイマーを再設定しないこと。
  it('recovers from an empty unterminated paste without re-arming', () => {
    vi.useFakeTimers();
    const app = createInternalApp();
    const inputListener = vi.fn();
    app.internal_eventEmitter.on('input', inputListener);

    app.processInput('\x1b[200~');
    vi.advanceTimersByTime(2000);

    expect(inputListener).not.toHaveBeenCalled();
    expect(app.keyParseState.mode).toBe('NORMAL');
    expect(app.incompleteEscapeTimer).toBeNull();
  });
});
