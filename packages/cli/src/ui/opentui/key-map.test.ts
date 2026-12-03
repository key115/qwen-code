/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Verifies the OpenTUI keyboard layer resolves the ORIGINAL keybinding table
 * (packages/cli/src/config/keyBindings.ts via ui/keyMatchers) — same
 * shortcuts, same semantics as the ink TUI.
 *
 * 日本語
 * OpenTUI のキーボード層が「元の」キーバインド表
 * （packages/cli/src/config/keyBindings.ts を ui/keyMatchers 経由で使用）を解決することを検証する。
 * ショートカットも意味も ink TUI と同じであること。
 */

// 【補足】このファイルの役割: key-map.ts（OpenTUI の KeyEvent → ink 互換 Key への変換と、
// Command（SUBMIT / NEWLINE / QUIT など）の解決）の単体テスト。
// key-map.ts は input-prompt.tsx や start-opentui-ui.tsx、各ダイアログから使われるため、
// ここが壊れると Enter で送信できない・Ctrl+C で終了できない等、全画面の操作に影響する。
// 検証の観点:
//   1. 変換（toOriginalKey）が ink の Key 形を正しく作るか
//   2. 入力欄（InputPrompt）の送信/改行キーが ink 版と同じか
//   3. 履歴移動・グローバルショートカット（AppContainer 相当）が同じか
//   4. 複数の Command に一致するキーの優先順位（resolveCommand / resolveCommands）
// モックは使わず、実際のキーバインド表に対して検証する（＝表の変更を検知できる）。

import { describe, it, expect } from 'vitest';
import {
  Command,
  OPENTUI_COMMAND_PRIORITY,
  matchesCommand,
  resolveCommand,
  resolveCommands,
  toOriginalKey,
  type OpenTuiKeyInput,
} from './key-map.js';

// 【補足】テスト用のキー入力を作るヘルパー。name だけ必須で残りは任意。
// `Partial<T> & { name: string }` は「T の全フィールドを任意にし、name だけ必須にした型」
// （交差型 intersection type）。Java ならビルダーで作る値をオブジェクトリテラルで直接渡せる。
const key = (input: Partial<OpenTuiKeyInput> & { name: string }) => input;

// 【補足】OpenTUI のキーイベントを ink の Key 形へ変換する部分のテスト。
describe('opentui key-map: translation', () => {
  // 【補足】未指定のフラグが false で埋められ、ink のマッチャーがそのまま使える形になることを確認。
  it('maps OpenTUI key events onto the original Key shape', () => {
    expect(toOriginalKey({ name: 'return', sequence: '\r' })).toEqual({
      name: 'return',
      ctrl: false,
      meta: false,
      shift: false,
      paste: false,
      sequence: '\r',
    });
  });

  // 【補足】macOS の Option キー（kitty プロトコルでは option フラグ）も meta として扱う。
  // ink 版と同じく Alt+T 等のショートカットが Option キーで効くようにするため。
  it('folds the macOS Option flag into meta like the original', () => {
    expect(toOriginalKey({ name: 't', option: true }).meta).toBe(true);
    expect(toOriginalKey({ name: 't', meta: true }).meta).toBe(true);
  });

  // 【補足】kitty プロトコルではテンキーの Enter が 'kpenter' として届く。
  // 'return' に正規化しないとテンキー Enter で送信できなくなる（R2-44 は過去のレビュー指摘番号）。
  it("normalizes opentui's kitty 'kpenter' onto the original 'return' (R2-44)", () => {
    expect(
      toOriginalKey({ name: 'kpenter', sequence: '\x1b[57414u' }).name,
    ).toBe('return');
    expect(
      resolveCommand(key({ name: 'kpenter', sequence: '\x1b[57414u' })),
    ).toBe(Command.SUBMIT);
  });
});

// 【補足】入力欄での「送信」と「改行」の割り当てが ink 版 InputPrompt と同じであることを検証。
// 誤ると Shift+Enter で改行したつもりがメッセージが送信されてしまう。
describe('opentui key-map: submit / newline parity (InputPrompt)', () => {
  it('bare Enter is SUBMIT and not NEWLINE', () => {
    expect(matchesCommand(Command.SUBMIT, key({ name: 'return' }))).toBe(true);
    expect(matchesCommand(Command.NEWLINE, key({ name: 'return' }))).toBe(
      false,
    );
  });

  it('Shift/Ctrl/Meta+Enter and Ctrl+J are NEWLINE, not SUBMIT', () => {
    for (const newline of [
      key({ name: 'return', shift: true }),
      key({ name: 'return', ctrl: true }),
      key({ name: 'return', meta: true }),
      key({ name: 'j', ctrl: true }),
    ]) {
      expect(matchesCommand(Command.NEWLINE, newline)).toBe(true);
      expect(matchesCommand(Command.SUBMIT, newline)).toBe(false);
    }
  });
});

// 【補足】入力履歴の移動キーの検証。Ctrl+P/N は常に履歴移動、矢印キーは「ナビゲーション」
// （複数行入力ではカーソル移動、先頭/末尾行なら履歴移動などを呼び出し側が判断）として区別される。
describe('opentui key-map: history navigation parity', () => {
  it('Ctrl+P / Ctrl+N are HISTORY_UP / HISTORY_DOWN', () => {
    expect(
      matchesCommand(Command.HISTORY_UP, key({ name: 'p', ctrl: true })),
    ).toBe(true);
    expect(
      matchesCommand(Command.HISTORY_DOWN, key({ name: 'n', ctrl: true })),
    ).toBe(true);
  });

  it('bare arrows are NAVIGATION_UP / NAVIGATION_DOWN', () => {
    expect(matchesCommand(Command.NAVIGATION_UP, key({ name: 'up' }))).toBe(
      true,
    );
    expect(matchesCommand(Command.NAVIGATION_DOWN, key({ name: 'down' }))).toBe(
      true,
    );
    // 【補足】修飾キー付き（Shift+↑）は素の矢印とは別扱いで、NAVIGATION_UP に一致しない。
    expect(
      matchesCommand(Command.NAVIGATION_UP, key({ name: 'up', shift: true })),
    ).toBe(false);
  });
});

// 【補足】ink 版では AppContainer が処理していたアプリ全体のショートカットの検証。
// 思考（thinking）表示の展開、ツール説明の表示切替、終了、キュー投入、画面クリアなど。
describe('opentui key-map: global shortcuts (AppContainer)', () => {
  it('Ctrl+O and Alt+T toggle thinking expansion', () => {
    expect(
      matchesCommand(
        Command.TOGGLE_THINKING_EXPANDED,
        key({ name: 'o', ctrl: true }),
      ),
    ).toBe(true);
    expect(
      matchesCommand(
        Command.TOGGLE_THINKING_EXPANDED,
        key({ name: 't', option: true }),
      ),
    ).toBe(true);
  });

  it('Ctrl+T toggles tool descriptions', () => {
    expect(
      matchesCommand(
        Command.TOGGLE_TOOL_DESCRIPTIONS,
        key({ name: 't', ctrl: true }),
      ),
    ).toBe(true);
  });

  it('Ctrl+S shows more lines', () => {
    expect(
      matchesCommand(Command.SHOW_MORE_LINES, key({ name: 's', ctrl: true })),
    ).toBe(true);
  });

  it('Escape, Ctrl+C and Ctrl+D resolve to ESCAPE / QUIT / EXIT', () => {
    expect(matchesCommand(Command.ESCAPE, key({ name: 'escape' }))).toBe(true);
    expect(matchesCommand(Command.QUIT, key({ name: 'c', ctrl: true }))).toBe(
      true,
    );
    expect(matchesCommand(Command.EXIT, key({ name: 'd', ctrl: true }))).toBe(
      true,
    );
  });

  it('Ctrl+Q queues and Ctrl+L clears the screen', () => {
    expect(
      matchesCommand(Command.QUEUE_MESSAGE, key({ name: 'q', ctrl: true })),
    ).toBe(true);
    expect(
      matchesCommand(Command.CLEAR_SCREEN, key({ name: 'l', ctrl: true })),
    ).toBe(true);
  });
});

// 【補足】1 つのキーが複数の Command に一致する場合の優先順位の検証。
// resolveCommand は OPENTUI_COMMAND_PRIORITY の順で最初に一致した 1 つを返し、
// resolveCommands は一致したもの全部を優先順で返す。
describe('opentui key-map: priority resolution', () => {
  // 【補足】Ctrl+C は QUIT（終了）と CLEAR_INPUT（入力クリア）の両方に一致する。
  // 単一解決では QUIT が勝つことを、優先順位配列内の位置でも確認している。
  it('Ctrl+C resolves to QUIT ahead of CLEAR_INPUT', () => {
    expect(resolveCommand(key({ name: 'c', ctrl: true }))).toBe(Command.QUIT);
    expect(OPENTUI_COMMAND_PRIORITY).toContain(Command.QUIT);
    expect(OPENTUI_COMMAND_PRIORITY.indexOf(Command.QUIT)).toBeLessThan(
      OPENTUI_COMMAND_PRIORITY.indexOf(Command.CLEAR_INPUT),
    );
  });

  it('Escape resolves to ESCAPE', () => {
    expect(resolveCommand(key({ name: 'escape' }))).toBe(Command.ESCAPE);
  });

  it('bare Enter resolves to SUBMIT', () => {
    expect(resolveCommand(key({ name: 'return' }))).toBe(Command.SUBMIT);
  });

  it('Shift+Enter resolves to NEWLINE', () => {
    expect(resolveCommand(key({ name: 'return', shift: true }))).toBe(
      Command.NEWLINE,
    );
  });

  it('Ctrl+O / Ctrl+T / Ctrl+S resolve to their toggles', () => {
    expect(resolveCommand(key({ name: 'o', ctrl: true }))).toBe(
      Command.TOGGLE_THINKING_EXPANDED,
    );
    expect(resolveCommand(key({ name: 't', ctrl: true }))).toBe(
      Command.TOGGLE_TOOL_DESCRIPTIONS,
    );
    expect(resolveCommand(key({ name: 's', ctrl: true }))).toBe(
      Command.SHOW_MORE_LINES,
    );
  });

  // 【補足】通常の文字はコマンドではなく、入力欄へそのまま挿入されるべきなので undefined。
  it('plain printable characters resolve to nothing', () => {
    expect(resolveCommand(key({ name: 'x', sequence: 'x' }))).toBeUndefined();
    expect(resolveCommand(key({ name: '/', sequence: '/' }))).toBeUndefined();
  });

  it('resolveCommands exposes ink’s Ctrl+C fan-out: QUIT and CLEAR_INPUT (R2-45)', () => {
    // ink broadcasts every keypress to all subscribers, so Ctrl+C fires
    // both AppContainer’s QUIT handler and BaseTextInput’s CLEAR_INPUT.
    // ink はすべてのキー入力を全購読者にブロードキャストするため、Ctrl+C は
    // AppContainer の QUIT ハンドラーと BaseTextInput の CLEAR_INPUT の両方を発火させる。
    // 【補足】OpenTUI 側でもこの「両方効く」挙動を再現するため resolveCommands で全一致を返す
    // （例: 入力中の Ctrl+C は入力をクリアしつつ終了確認も進む）。
    const commands = resolveCommands(key({ name: 'c', ctrl: true }));
    expect(commands).toContain(Command.QUIT);
    expect(commands).toContain(Command.CLEAR_INPUT);
    expect(commands[0]).toBe(Command.QUIT);
  });

  it('resolveCommands returns all matches in priority order for plain keys', () => {
    expect(resolveCommands(key({ name: 'return' }))).toEqual([Command.SUBMIT]);
    expect(resolveCommands(key({ name: 'x', sequence: 'x' }))).toEqual([]);
  });
});
