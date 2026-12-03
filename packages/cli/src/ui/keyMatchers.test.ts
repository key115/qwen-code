/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import { keyMatchers, Command, createKeyMatchers } from './keyMatchers.js';
import type { KeyBindingConfig } from '../config/keyBindings.js';
import { defaultKeyBindings } from '../config/keyBindings.js';
import type { Key } from './hooks/useKeypress.js';
// 【補足】このファイルの役割: ui/keyMatchers.ts の keyMatchers / createKeyMatchers が、
// config/keyBindings.ts の既定キー割り当て（defaultKeyBindings）どおりにキー入力を判定できるかを検証する。
// 方針は「回帰テスト」: データ駆動に書き換える前のハードコード版判定ロジック（originalMatchers）を
// テスト内に残しておき、同じキー入力に対して新旧の判定結果が一致することを確かめる。
// keyMatchers は TextInput.tsx などの入力処理の要なので、割り当てがずれると
// 「Ctrl+C で入力が消えない」「Shift+↑ でスクロールせず履歴が動く」といった操作不具合に直結する。

describe('keyMatchers', () => {
  // 【補足】isWindows: クリップボード画像貼り付け（PASTE_CLIPBOARD_IMAGE）だけは OS によって
  // 期待する修飾キーが違うため、旧ロジック側でもプラットフォームを見て分岐している。
  // createKey: テスト用の Key オブジェクトを作るヘルパー。修飾キーはすべて false、sequence は name と同じ値を既定にし、
  // mods（Partial<Key> = Key の全プロパティを省略可能にした型）で必要な項目だけ上書きする。
  // `...mods` はオブジェクトのスプレッド構文で、後ろに書いたものが前の値を上書きする（Java の Builder に近い使い方）。
  const isWindows = process.platform === 'win32';
  const createKey = (name: string, mods: Partial<Key> = {}): Key => ({
    name,
    ctrl: false,
    meta: false,
    shift: false,
    paste: false,
    sequence: name,
    ...mods,
  });

  // Original hard-coded logic (for comparison)
  // 日本語
  // 元のハードコードされた判定ロジック（比較用）。
  // 【補足】Record<Command, ...> は「Command の全メンバーをキーに持つオブジェクト」を表す型。
  // Command に新しいコマンドを追加したのにここへ追記し忘れると型エラーになるため、テストの網羅漏れを防げる。
  // `[Command.RETURN]: ...` は計算プロパティ名（computed property）で、enum の値をキーとして使う書き方。
  const originalMatchers: Record<Command, (key: Key) => boolean> = {
    [Command.RETURN]: (key: Key) => key.name === 'return',
    [Command.HOME]: (key: Key) => key.ctrl && key.name === 'a',
    [Command.END]: (key: Key) => key.ctrl && key.name === 'e',
    [Command.KILL_LINE_RIGHT]: (key: Key) => key.ctrl && key.name === 'k',
    [Command.KILL_LINE_LEFT]: (key: Key) => key.ctrl && key.name === 'u',
    [Command.CLEAR_INPUT]: (key: Key) =>
      key.ctrl && key.name === 'c' && !key.shift,
    [Command.DELETE_WORD_BACKWARD]: (key: Key) =>
      ((key.ctrl || key.meta) && key.name === 'backspace') ||
      key.sequence === '\x1f',
    [Command.CLEAR_SCREEN]: (key: Key) => key.ctrl && key.name === 'l',
    [Command.HISTORY_UP]: (key: Key) => key.ctrl && key.name === 'p',
    [Command.HISTORY_DOWN]: (key: Key) => key.ctrl && key.name === 'n',
    [Command.NAVIGATION_UP]: (key: Key) => key.name === 'up' && !key.shift,
    [Command.NAVIGATION_DOWN]: (key: Key) => key.name === 'down' && !key.shift,
    [Command.ACCEPT_SUGGESTION]: (key: Key) =>
      key.name === 'tab' || (key.name === 'return' && !key.ctrl && !key.shift),
    // Completion navigation uses arrows plus readline/Vim-style Ctrl+P/N.
    // 補完候補の移動は矢印キーに加え、readline/Vim 風の Ctrl+P/N も使う。
    [Command.COMPLETION_UP]: (key: Key) =>
      (key.name === 'up' && !key.shift) || (key.ctrl && key.name === 'p'),
    [Command.COMPLETION_DOWN]: (key: Key) =>
      (key.name === 'down' && !key.shift) || (key.ctrl && key.name === 'n'),
    [Command.COMPLETION_TAB_LEFT]: (key: Key) =>
      key.name === 'left' && !key.shift && !key.ctrl && !key.meta,
    [Command.COMPLETION_TAB_RIGHT]: (key: Key) =>
      key.name === 'right' && !key.shift && !key.ctrl && !key.meta,
    [Command.ESCAPE]: (key: Key) => key.name === 'escape',
    [Command.SUBMIT]: (key: Key) =>
      key.name === 'return' && !key.ctrl && !key.meta && !key.paste,
    [Command.QUEUE_MESSAGE]: (key: Key) =>
      key.name === 'q' && key.ctrl && !key.meta && !key.shift && !key.paste,
    [Command.NEWLINE]: (key: Key) =>
      key.name === 'return' && (key.ctrl || key.meta || key.paste),
    [Command.VOICE_PUSH_TO_TALK]: (key: Key) =>
      key.name === 'space' && !key.ctrl && !key.meta,
    [Command.OPEN_EXTERNAL_EDITOR]: (key: Key) =>
      key.ctrl && (key.name === 'x' || key.sequence === '\x18'),
    [Command.PASTE_CLIPBOARD_IMAGE]: (key: Key) =>
      (isWindows ? key.meta : key.ctrl || key.meta) && key.name === 'v',
    [Command.TOGGLE_TOOL_DESCRIPTIONS]: (key: Key) =>
      key.ctrl && key.name === 't',
    [Command.TOGGLE_IDE_CONTEXT_DETAIL]: (key: Key) =>
      key.ctrl && key.name === 'g',
    [Command.QUIT]: (key: Key) => key.ctrl && key.name === 'c' && !key.shift,
    [Command.EXIT]: (key: Key) => key.ctrl && key.name === 'd',
    [Command.SHOW_MORE_LINES]: (key: Key) => key.ctrl && key.name === 's',
    [Command.RETRY_LAST]: (key: Key) => key.ctrl && key.name === 'y',
    [Command.TOGGLE_RENDER_MODE]: (key: Key) => key.meta && key.name === 'm',
    [Command.PROMOTE_SHELL_TO_BACKGROUND]: (key: Key) =>
      key.ctrl && key.name === 'b',
    [Command.REVERSE_SEARCH]: (key: Key) => key.ctrl && key.name === 'r',
    [Command.SUBMIT_REVERSE_SEARCH]: (key: Key) =>
      key.name === 'return' && !key.ctrl,
    [Command.ACCEPT_SUGGESTION_REVERSE_SEARCH]: (key: Key) =>
      key.name === 'tab',
    [Command.TOGGLE_SHELL_INPUT_FOCUS]: (key: Key) =>
      key.ctrl && key.name === 'f',
    [Command.EXPAND_SUGGESTION]: (key: Key) => key.name === 'right',
    [Command.COLLAPSE_SUGGESTION]: (key: Key) => key.name === 'left',
    // Selection list navigation: up/k (ctrl=false)/Ctrl+P move up; down/j (ctrl=false)/Ctrl+N move down
    // 選択リストの移動: ↑ / k（ctrl=false）/ Ctrl+P で上へ、↓ / j（ctrl=false）/ Ctrl+N で下へ。
    [Command.SELECTION_UP]: (key: Key) =>
      (key.name === 'up' && !key.shift) ||
      (key.name === 'k' && !key.ctrl) ||
      (key.ctrl && key.name === 'p'),
    [Command.SELECTION_DOWN]: (key: Key) =>
      (key.name === 'down' && !key.shift) ||
      (key.name === 'j' && !key.ctrl) ||
      (key.ctrl && key.name === 'n'),
    [Command.SCROLL_UP]: (key: Key) => key.shift && key.name === 'up',
    [Command.SCROLL_DOWN]: (key: Key) => key.shift && key.name === 'down',
    [Command.PAGE_UP]: (key: Key) => key.name === 'pageup',
    [Command.PAGE_DOWN]: (key: Key) => key.name === 'pagedown',
    [Command.SCROLL_HOME]: (key: Key) => key.ctrl && key.name === 'home',
    [Command.SCROLL_END]: (key: Key) => key.ctrl && key.name === 'end',
    [Command.TOGGLE_THINKING_EXPANDED]: (key: Key) =>
      (key.ctrl && key.name === 'o') || (key.meta && key.name === 't'),
  };

  // Test data for each command with positive and negative test cases
  //
  // 日本語
  // 各コマンドに対して、一致する場合としない場合のテストデータを用意する。
  // 【補足】各要素の positive は「このコマンドに一致すべきキー」、negative は「一致してはならないキー」。
  // negative には、似ているが別コマンドに割り当てられたキー（例: Shift+↑ は SCROLL_UP 用）を入れ、
  // キーの取り合い（衝突）が起きていないことも確認している。
  const testCases = [
    // Basic bindings
    // 基本的な割り当て
    {
      command: Command.RETURN,
      positive: [createKey('return')],
      negative: [createKey('r')],
    },
    {
      command: Command.ESCAPE,
      positive: [createKey('escape'), createKey('escape', { ctrl: true })],
      negative: [createKey('e'), createKey('esc')],
    },

    // Cursor movement
    // カーソル移動
    {
      command: Command.HOME,
      positive: [createKey('a', { ctrl: true })],
      negative: [
        createKey('a'),
        createKey('a', { shift: true }),
        createKey('b', { ctrl: true }),
      ],
    },
    {
      command: Command.END,
      positive: [createKey('e', { ctrl: true })],
      negative: [
        createKey('e'),
        createKey('e', { shift: true }),
        createKey('a', { ctrl: true }),
      ],
    },

    // Text deletion
    // テキストの削除
    {
      command: Command.KILL_LINE_RIGHT,
      positive: [createKey('k', { ctrl: true })],
      negative: [createKey('k'), createKey('l', { ctrl: true })],
    },
    {
      command: Command.KILL_LINE_LEFT,
      positive: [createKey('u', { ctrl: true })],
      negative: [createKey('u'), createKey('k', { ctrl: true })],
    },
    {
      command: Command.CLEAR_INPUT,
      positive: [createKey('c', { ctrl: true })],
      negative: [
        createKey('c'),
        createKey('k', { ctrl: true }),
        // Ctrl+Shift+C is the terminal copy shortcut — must not clear input
        // Ctrl+Shift+C は端末のコピー用ショートカットなので、入力をクリアしてはならない。
        createKey('c', { ctrl: true, shift: true }),
      ],
    },
    {
      command: Command.DELETE_WORD_BACKWARD,
      positive: [
        createKey('backspace', { ctrl: true }),
        createKey('backspace', { meta: true }),
        // MinTTY (Git Bash on Windows) emits a bare \x1f byte for
        // Ctrl+Backspace — see the matching comment in keyBindings.ts
        // on the DELETE_WORD_BACKWARD default-binding array.
        // MinTTY（Windows の Git Bash）は Ctrl+Backspace に対して素の \x1f バイトを送ってくる。
        // 詳細は keyBindings.ts の DELETE_WORD_BACKWARD 既定割り当て配列にある対応コメントを参照。
        // 【補足】このためキー名（name）が空でも、sequence（端末が送った生の文字列）だけで一致判定できることを確認している。
        createKey('', { sequence: '\x1f' }),
      ],
      negative: [createKey('backspace'), createKey('delete', { ctrl: true })],
    },

    // Screen control
    // 画面の制御
    {
      command: Command.CLEAR_SCREEN,
      positive: [createKey('l', { ctrl: true })],
      negative: [createKey('l'), createKey('k', { ctrl: true })],
    },

    // History navigation
    // 履歴の移動
    {
      command: Command.HISTORY_UP,
      positive: [createKey('p', { ctrl: true })],
      negative: [createKey('p'), createKey('up')],
    },
    {
      command: Command.HISTORY_DOWN,
      positive: [createKey('n', { ctrl: true })],
      negative: [createKey('n'), createKey('down')],
    },
    {
      command: Command.NAVIGATION_UP,
      positive: [createKey('up'), createKey('up', { ctrl: true })],
      negative: [
        createKey('p'),
        createKey('u'),
        // shift: false — Shift+Up must NOT match (reserved for SCROLL_UP)
        // shift: false — Shift+↑ は一致してはならない（SCROLL_UP 用に予約）。
        createKey('up', { shift: true }),
      ],
    },
    {
      command: Command.NAVIGATION_DOWN,
      positive: [createKey('down'), createKey('down', { ctrl: true })],
      negative: [
        createKey('n'),
        createKey('d'),
        // shift: false — Shift+Down must NOT match (reserved for SCROLL_DOWN)
        // shift: false — Shift+↓ は一致してはならない（SCROLL_DOWN 用に予約）。
        createKey('down', { shift: true }),
      ],
    },

    // Auto-completion
    // 自動補完（オートコンプリート）
    {
      command: Command.ACCEPT_SUGGESTION,
      positive: [createKey('tab'), createKey('return')],
      negative: [
        createKey('return', { ctrl: true }),
        createKey('return', { shift: true }),
        createKey('space'),
      ],
    },
    {
      // Completion navigation uses arrows plus readline/Vim-style Ctrl+P.
      // 補完候補の移動は矢印キーに加え、readline/Vim 風の Ctrl+P も使う。
      command: Command.COMPLETION_UP,
      positive: [createKey('up'), createKey('p', { ctrl: true })],
      negative: [
        createKey('p'),
        createKey('down'),
        createKey('n', { ctrl: true }),
        createKey('up', { shift: true }),
      ],
    },
    {
      // Completion navigation uses arrows plus readline/Vim-style Ctrl+N.
      // 補完候補の移動は矢印キーに加え、readline/Vim 風の Ctrl+N も使う。
      command: Command.COMPLETION_DOWN,
      positive: [createKey('down'), createKey('n', { ctrl: true })],
      negative: [
        createKey('n'),
        createKey('up'),
        createKey('p', { ctrl: true }),
        createKey('down', { shift: true }),
      ],
    },
    {
      command: Command.COMPLETION_TAB_LEFT,
      positive: [createKey('left')],
      negative: [
        createKey('left', { ctrl: true }),
        createKey('left', { shift: true }),
        createKey('left', { meta: true }),
        createKey('right'),
        createKey('tab'),
        createKey('tab', { ctrl: true, shift: true }),
      ],
    },
    {
      command: Command.COMPLETION_TAB_RIGHT,
      positive: [createKey('right')],
      negative: [
        createKey('right', { ctrl: true }),
        createKey('right', { shift: true }),
        createKey('right', { meta: true }),
        createKey('left'),
        createKey('tab'),
        createKey('tab', { ctrl: true }),
      ],
    },

    // Text input
    // テキスト入力
    {
      command: Command.SUBMIT,
      positive: [createKey('return')],
      negative: [
        createKey('return', { ctrl: true }),
        createKey('return', { meta: true }),
        createKey('return', { paste: true }),
      ],
    },
    {
      command: Command.QUEUE_MESSAGE,
      positive: [createKey('q', { ctrl: true })],
      negative: [
        createKey('q'),
        createKey('q', { ctrl: true, meta: true }),
        createKey('q', { ctrl: true, shift: true }),
        createKey('q', { ctrl: true, paste: true }),
        createKey('return', { ctrl: true }),
      ],
    },
    {
      command: Command.NEWLINE,
      positive: [
        createKey('return', { ctrl: true }),
        createKey('return', { meta: true }),
        createKey('return', { paste: true }),
      ],
      negative: [createKey('return'), createKey('n')],
    },

    // External tools
    // 外部ツール
    {
      command: Command.OPEN_EXTERNAL_EDITOR,
      positive: [
        createKey('x', { ctrl: true }),
        { ...createKey('\x18'), sequence: '\x18', ctrl: true },
      ],
      negative: [createKey('x'), createKey('c', { ctrl: true })],
    },
    {
      command: Command.PASTE_CLIPBOARD_IMAGE,
      positive: isWindows
        ? [createKey('v', { meta: true })]
        : [createKey('v', { ctrl: true }), createKey('v', { meta: true })],
      negative: isWindows
        ? [createKey('v', { ctrl: true }), createKey('v')]
        : [createKey('v'), createKey('c', { ctrl: true })],
    },

    // App level bindings
    // アプリ全体の割り当て
    {
      command: Command.TOGGLE_TOOL_DESCRIPTIONS,
      positive: [createKey('t', { ctrl: true })],
      negative: [createKey('t'), createKey('s', { ctrl: true })],
    },
    {
      command: Command.TOGGLE_IDE_CONTEXT_DETAIL,
      positive: [createKey('g', { ctrl: true })],
      negative: [createKey('g'), createKey('t', { ctrl: true })],
    },
    {
      command: Command.QUIT,
      positive: [createKey('c', { ctrl: true })],
      negative: [
        createKey('c'),
        createKey('d', { ctrl: true }),
        // Ctrl+Shift+C is the terminal copy shortcut — must not quit
        // Ctrl+Shift+C は端末のコピー用ショートカットなので、終了してはならない。
        createKey('c', { ctrl: true, shift: true }),
      ],
    },
    {
      command: Command.EXIT,
      positive: [createKey('d', { ctrl: true })],
      negative: [createKey('d'), createKey('c', { ctrl: true })],
    },
    {
      command: Command.SHOW_MORE_LINES,
      positive: [createKey('s', { ctrl: true })],
      negative: [createKey('s'), createKey('l', { ctrl: true })],
    },
    {
      command: Command.RETRY_LAST,
      positive: [createKey('y', { ctrl: true })],
      negative: [createKey('y'), createKey('r', { ctrl: true })],
    },

    // Selection list navigation
    // 選択リストの移動
    {
      command: Command.SELECTION_UP,
      positive: [
        createKey('up'),
        createKey('k'),
        createKey('p', { ctrl: true }),
      ],
      negative: [
        createKey('p'),
        createKey('n', { ctrl: true }),
        createKey('u'),
        // ctrl: false on k — Ctrl+K must NOT match (would conflict with KILL_LINE_RIGHT)
        // k の ctrl: false — Ctrl+K は一致してはならない（KILL_LINE_RIGHT と衝突するため）。
        createKey('k', { ctrl: true }),
        // shift: false on up — Shift+Up must NOT match (reserved for SCROLL_UP)
        // up の shift: false — Shift+↑ は一致してはならない（SCROLL_UP 用に予約）。
        createKey('up', { shift: true }),
      ],
    },
    {
      command: Command.SELECTION_DOWN,
      positive: [
        createKey('down'),
        createKey('j'),
        createKey('n', { ctrl: true }),
      ],
      negative: [
        createKey('n'),
        createKey('p', { ctrl: true }),
        createKey('d'),
        // ctrl: false on j — Ctrl+J must NOT match (preserves Ctrl+J = newline in some terminals)
        // j の ctrl: false — Ctrl+J は一致してはならない（一部の端末で Ctrl+J = 改行の挙動を残すため）。
        createKey('j', { ctrl: true }),
        // shift: false on down — Shift+Down must NOT match (reserved for SCROLL_DOWN)
        // down の shift: false — Shift+↓ は一致してはならない（SCROLL_DOWN 用に予約）。
        createKey('down', { shift: true }),
      ],
    },

    // Shell commands
    // シェルコマンド
    {
      command: Command.REVERSE_SEARCH,
      positive: [createKey('r', { ctrl: true })],
      negative: [createKey('r'), createKey('s', { ctrl: true })],
    },
    {
      command: Command.SUBMIT_REVERSE_SEARCH,
      positive: [createKey('return')],
      negative: [createKey('return', { ctrl: true }), createKey('tab')],
    },
    {
      command: Command.ACCEPT_SUGGESTION_REVERSE_SEARCH,
      positive: [createKey('tab'), createKey('tab', { ctrl: true })],
      negative: [createKey('return'), createKey('space')],
    },
    {
      command: Command.TOGGLE_SHELL_INPUT_FOCUS,
      positive: [createKey('f', { ctrl: true })],
      negative: [createKey('f')],
    },
    {
      command: Command.TOGGLE_RENDER_MODE,
      positive: [createKey('m', { meta: true })],
      negative: [
        createKey('m'),
        createKey('m', { ctrl: true }),
        createKey('', { sequence: 'µ' }),
        createKey('', { sequence: 'µ', paste: true }),
      ],
    },
    {
      command: Command.PROMOTE_SHELL_TO_BACKGROUND,
      positive: [createKey('b', { ctrl: true })],
      // No bare `b`, no Ctrl+other, no meta+b — Ctrl is required so
      // typing `b` mid-prompt isn't accidentally swallowed.
      // 素の `b`、Ctrl+その他のキー、Meta+b は対象外。Ctrl 必須にしているのは、
      // プロンプト入力中に `b` を打っただけで誤ってこのコマンドに吸い込まれないようにするため。
      negative: [
        createKey('b'),
        createKey('b', { meta: true }),
        createKey('a', { ctrl: true }),
      ],
    },

    // Viewport scroll commands
    // ビューポート（表示領域）のスクロール用コマンド
    {
      command: Command.SCROLL_UP,
      positive: [createKey('up', { shift: true })],
      negative: [createKey('up'), createKey('up', { ctrl: true })],
    },
    {
      command: Command.SCROLL_DOWN,
      positive: [createKey('down', { shift: true })],
      negative: [createKey('down'), createKey('down', { ctrl: true })],
    },
    {
      command: Command.PAGE_UP,
      positive: [createKey('pageup'), createKey('pageup', { ctrl: true })],
      negative: [createKey('pagedown'), createKey('up')],
    },
    {
      command: Command.PAGE_DOWN,
      positive: [createKey('pagedown'), createKey('pagedown', { ctrl: true })],
      negative: [createKey('pageup'), createKey('down')],
    },
    {
      command: Command.SCROLL_HOME,
      positive: [createKey('home', { ctrl: true })],
      negative: [createKey('home'), createKey('home', { shift: true })],
    },
    {
      command: Command.SCROLL_END,
      positive: [createKey('end', { ctrl: true })],
      negative: [createKey('end'), createKey('end', { shift: true })],
    },
    {
      command: Command.TOGGLE_THINKING_EXPANDED,
      positive: [
        createKey('t', { meta: true }),
        createKey('o', { ctrl: true }),
      ],
      negative: [
        createKey('t'),
        createKey('t', { ctrl: true }),
        createKey('o'),
        createKey('o', { meta: true }),
      ],
    },
  ];

  // 【補足】testCases の各コマンドについて、positive/negative のすべてのキーで
  // 新実装 keyMatchers と旧実装 originalMatchers の両方が期待どおりの真偽を返すかを検証する。
  // 新旧両方を確かめるのは、テストデータ自体の誤り（旧ロジックでも成り立たない期待値）も検出するため。
  // expect(値, メッセージ) の第 2 引数は失敗時に表示される説明文で、どのキーで落ちたかを特定しやすくする。
  describe('Data-driven key binding matches original logic', () => {
    testCases.forEach(({ command, positive, negative }) => {
      it(`should match ${command} correctly`, () => {
        positive.forEach((key) => {
          expect(
            keyMatchers[command](key),
            `Expected ${command} to match ${JSON.stringify(key)}`,
          ).toBe(true);
          expect(
            originalMatchers[command](key),
            `Original matcher should also match ${JSON.stringify(key)}`,
          ).toBe(true);
        });

        negative.forEach((key) => {
          expect(
            keyMatchers[command](key),
            `Expected ${command} to NOT match ${JSON.stringify(key)}`,
          ).toBe(false);
          expect(
            originalMatchers[command](key),
            `Original matcher should also NOT match ${JSON.stringify(key)}`,
          ).toBe(false);
        });
      });
    });

    // 【補足】逆方向検索（Ctrl+R）中の候補確定は Tab のみ。Ctrl+Enter では確定せず、
    // Tab であれば修飾キーの有無を問わない、という仕様を個別に確認している。
    it('should properly handle ACCEPT_SUGGESTION_REVERSE_SEARCH cases', () => {
      expect(
        keyMatchers[Command.ACCEPT_SUGGESTION_REVERSE_SEARCH](
          createKey('return', { ctrl: true }),
        ),
      ).toBe(false); // ctrl must be false （ctrl は false でなければならない）
      expect(
        keyMatchers[Command.ACCEPT_SUGGESTION_REVERSE_SEARCH](createKey('tab')),
      ).toBe(true);
      expect(
        keyMatchers[Command.ACCEPT_SUGGESTION_REVERSE_SEARCH](
          createKey('tab', { ctrl: true }),
        ),
      ).toBe(true); // modifiers ignored （修飾キーは無視される）
    });
  });

  // 【補足】ユーザーが独自のキー割り当てを設定した場合のテスト。
  // createKeyMatchers(config) に渡した設定だけで判定が組み立てられ、既定値（Ctrl+A）が残らないことを確認する。
  describe('Custom key bindings', () => {
    it('should work with custom configuration', () => {
      const customConfig: KeyBindingConfig = {
        ...defaultKeyBindings,
        [Command.HOME]: [{ key: 'h', ctrl: true }, { key: '0' }],
      };

      const customMatchers = createKeyMatchers(customConfig);

      expect(customMatchers[Command.HOME](createKey('h', { ctrl: true }))).toBe(
        true,
      );
      expect(customMatchers[Command.HOME](createKey('0'))).toBe(true);
      expect(customMatchers[Command.HOME](createKey('a', { ctrl: true }))).toBe(
        false,
      );
    });

    // 【補足】1 つのコマンドに複数のキーを割り当てた場合、どれを押しても一致することを確認する。
    // command: true は Key の meta に対応するため、Meta+Q でも一致する（keyMatchers.ts の matchKeyBinding 参照）。
    it('should support multiple key bindings for same command', () => {
      const config: KeyBindingConfig = {
        ...defaultKeyBindings,
        [Command.QUIT]: [
          { key: 'q', ctrl: true },
          { key: 'q', command: true },
        ],
      };

      const matchers = createKeyMatchers(config);
      expect(matchers[Command.QUIT](createKey('q', { ctrl: true }))).toBe(true);
      expect(matchers[Command.QUIT](createKey('q', { meta: true }))).toBe(true);
    });
  });

  // 【補足】境界条件: 割り当てを空配列にしたコマンドは、どのキーにも一致しない（＝無効化できる）ことを確認する。
  describe('Edge Cases', () => {
    it('should handle empty binding arrays', () => {
      const config: KeyBindingConfig = {
        ...defaultKeyBindings,
        [Command.HOME]: [],
      };

      const matchers = createKeyMatchers(config);
      expect(matchers[Command.HOME](createKey('a', { ctrl: true }))).toBe(
        false,
      );
    });
  });
});
