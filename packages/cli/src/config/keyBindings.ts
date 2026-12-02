/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Command enum for all available keyboard shortcuts
 *
 * 日本語
 * 利用可能なすべてのキーボードショートカットのコマンドを表す列挙型。
 */
export enum Command {
  // Basic bindings
  //
  // 日本語
  // 基本のキー割り当て
  RETURN = 'return',
  ESCAPE = 'escape',

  // Cursor movement
  //
  // 日本語
  // カーソルの移動
  HOME = 'home',
  END = 'end',

  // Text deletion
  //
  // 日本語
  // テキストの削除
  KILL_LINE_RIGHT = 'killLineRight',
  KILL_LINE_LEFT = 'killLineLeft',
  CLEAR_INPUT = 'clearInput',
  DELETE_WORD_BACKWARD = 'deleteWordBackward',

  // Screen control
  //
  // 日本語
  // 画面の操作
  CLEAR_SCREEN = 'clearScreen',

  // History navigation
  //
  // 日本語
  // 履歴の移動
  HISTORY_UP = 'historyUp',
  HISTORY_DOWN = 'historyDown',
  NAVIGATION_UP = 'navigationUp',
  NAVIGATION_DOWN = 'navigationDown',

  // Selection list navigation (dialogs, menus)
  //
  // 日本語
  // 選択リストの移動（ダイアログ、メニュー）
  SELECTION_UP = 'selectionUp',
  SELECTION_DOWN = 'selectionDown',

  // Auto-completion
  //
  // 日本語
  // 自動補完
  ACCEPT_SUGGESTION = 'acceptSuggestion',
  COMPLETION_UP = 'completionUp',
  COMPLETION_DOWN = 'completionDown',
  COMPLETION_TAB_LEFT = 'completionTabLeft',
  COMPLETION_TAB_RIGHT = 'completionTabRight',

  // Text input
  //
  // 日本語
  // テキスト入力
  SUBMIT = 'submit',
  QUEUE_MESSAGE = 'queueMessage',
  NEWLINE = 'newline',
  VOICE_PUSH_TO_TALK = 'voicePushToTalk',

  // External tools
  //
  // 日本語
  // 外部ツール
  OPEN_EXTERNAL_EDITOR = 'openExternalEditor',
  PASTE_CLIPBOARD_IMAGE = 'pasteClipboardImage',

  // App level bindings
  //
  // 日本語
  // アプリ全体のキー割り当て
  TOGGLE_TOOL_DESCRIPTIONS = 'toggleToolDescriptions',
  TOGGLE_IDE_CONTEXT_DETAIL = 'toggleIDEContextDetail',
  QUIT = 'quit',
  EXIT = 'exit',
  SHOW_MORE_LINES = 'showMoreLines',
  RETRY_LAST = 'retryLast',
  TOGGLE_RENDER_MODE = 'toggleRenderMode',
  /**
   * Promote the running foreground shell command to a background task.
   * The child process keeps running and the agent's turn unblocks; the
   * shell becomes a regular `BackgroundShellEntry` visible in `/tasks`,
   * the Background tasks dialog, and stoppable via `task_stop`.
   * No-op when no foreground shell is currently executing.
   *
   * 日本語
   * 実行中のフォアグラウンドのシェルコマンドをバックグラウンドタスクに移す。
   * 子プロセスは動き続け、エージェントのターンは待機を解かれる。シェルは通常の
   * `BackgroundShellEntry` になり、`/tasks` とバックグラウンドタスクのダイアログに表示される。
   * `task_stop` で停止できる。実行中のフォアグラウンドシェルがなければ何もしない。
   */
  PROMOTE_SHELL_TO_BACKGROUND = 'promoteShellToBackground',

  // Shell commands
  //
  // 日本語
  // シェルコマンド
  REVERSE_SEARCH = 'reverseSearch',
  SUBMIT_REVERSE_SEARCH = 'submitReverseSearch',
  ACCEPT_SUGGESTION_REVERSE_SEARCH = 'acceptSuggestionReverseSearch',
  TOGGLE_SHELL_INPUT_FOCUS = 'toggleShellInputFocus',

  // Suggestion expansion
  //
  // 日本語
  // 候補の展開
  EXPAND_SUGGESTION = 'expandSuggestion',
  COLLAPSE_SUGGESTION = 'collapseSuggestion',

  // Thinking expansion
  //
  // 日本語
  // 推論表示の展開
  TOGGLE_THINKING_EXPANDED = 'toggleThinkingExpanded',

  // Scroll commands
  //
  // 日本語
  // スクロール操作
  SCROLL_UP = 'scrollUp',
  SCROLL_DOWN = 'scrollDown',
  PAGE_UP = 'pageUp',
  PAGE_DOWN = 'pageDown',
  SCROLL_HOME = 'scrollHome',
  SCROLL_END = 'scrollEnd',
}

/**
 * Data-driven key binding structure for user configuration
 *
 * 日本語
 * ユーザーが設定をデータとして定義するためのキー割り当ての構造。
 */
export interface KeyBinding {
  /** The key name (e.g., 'a', 'return', 'tab', 'escape') （キー名（例は 'a'、'return'、'tab'、'escape'）。） */
  key?: string;
  /** The key sequence (e.g., '\x18' for Ctrl+X) - alternative to key name （キー名の代わりに指定するキーシーケンス（Ctrl+X の場合は '\x18' など）。） */
  sequence?: string;
  /** Control key requirement: true=must be pressed, false=must not be pressed, undefined=ignore （Ctrl キーの条件。true は押下が必要、false は押下不可、undefined は問わない。） */
  ctrl?: boolean;
  /** Shift key requirement: true=must be pressed, false=must not be pressed, undefined=ignore （Shift キーの条件。true は押下が必要、false は押下不可、undefined は問わない。） */
  shift?: boolean;
  /** Command/meta key requirement: true=must be pressed, false=must not be pressed, undefined=ignore （Command／Meta キーの条件。true は押下が必要、false は押下不可、undefined は問わない。） */
  command?: boolean;
  /** Paste operation requirement: true=must be paste, false=must not be paste, undefined=ignore （貼り付けの条件。true は貼り付けが必要、false は貼り付け不可、undefined は問わない。） */
  paste?: boolean;
  meta?: boolean;
}

/**
 * Configuration type mapping commands to their key bindings
 *
 * 日本語
 * コマンドとキー割り当てを対応付ける設定型。
 */
export type KeyBindingConfig = {
  readonly [C in Command]: readonly KeyBinding[];
};

/**
 * Default key binding configuration
 * Matches the original hard-coded logic exactly
 *
 * 日本語
 * 既定のキー割り当て設定。
 * 当初の固定実装と同じ動作にする。
 */
export const defaultKeyBindings: KeyBindingConfig = {
  // Basic bindings
  //
  // 日本語
  // 基本のキー割り当て
  [Command.RETURN]: [{ key: 'return' }],
  [Command.ESCAPE]: [{ key: 'escape' }],

  // Cursor movement
  //
  // 日本語
  // カーソルの移動
  [Command.HOME]: [{ key: 'a', ctrl: true }],
  [Command.END]: [{ key: 'e', ctrl: true }],

  // Text deletion
  //
  // 日本語
  // テキストの削除
  [Command.KILL_LINE_RIGHT]: [{ key: 'k', ctrl: true }],
  [Command.KILL_LINE_LEFT]: [{ key: 'u', ctrl: true }],
  [Command.CLEAR_INPUT]: [{ key: 'c', ctrl: true, shift: false }],
  // Added command (meta/alt/option) for mac compatibility
  //
  // 日本語
  // Mac との互換性のため、Command（Meta／Alt／Option）を追加。
  [Command.DELETE_WORD_BACKWARD]: [
    { key: 'backspace', ctrl: true },
    { key: 'backspace', command: true },
    // MinTTY (Git Bash on Windows) emits the byte \x1f (ASCII Unit
    // Separator, rendered as "^_" by `cat -v`) for Ctrl+Backspace under
    // its standard Ctrl-modifies-meta-keys convention. The same byte is
    // the historical Ctrl-mapping of the Unit Separator on traditional
    // ANSI/VT terminals (Ctrl+_ and Ctrl+/ also emit it), but qwen-code
    // doesn't bind those keystrokes elsewhere so this entry is additive
    // and non-conflicting on every platform.
    //
    // 日本語
    // Windows の Git Bash で使う MinTTY は、Ctrl+Backspace を押すと
    // \x1f（ASCII の Unit Separator、`cat -v` では "^_"）を送る。
    // Ctrl が Meta 系のキーを修飾する標準の規則に従った動作。
    // 同じバイトは、従来の ANSI や VT 端末で Unit Separator に対する
    // 歴史的な Ctrl の割り当てにも使われる（Ctrl+_ と Ctrl+/ も送信する）。
    // qwen-code はこれらのキー入力をほかで割り当てていないため、
    // この項目を追加してもどのプラットフォームでも競合しない。
    { sequence: '\x1f' },
  ],

  // Screen control
  //
  // 日本語
  // 画面の操作
  [Command.CLEAR_SCREEN]: [{ key: 'l', ctrl: true }],

  // History navigation
  //
  // 日本語
  // 履歴の移動
  [Command.HISTORY_UP]: [{ key: 'p', ctrl: true }],
  [Command.HISTORY_DOWN]: [{ key: 'n', ctrl: true }],
  [Command.NAVIGATION_UP]: [{ key: 'up', shift: false }],
  [Command.NAVIGATION_DOWN]: [{ key: 'down', shift: false }],

  // Selection-list nav: arrows + k/j + Ctrl+P/Ctrl+N
  // ctrl: false on bare k/j skips Ctrl+K and Ctrl+J
  //
  // 日本語
  // 選択リストの移動。矢印キー、k と j、Ctrl+P と Ctrl+N。
  // k と j 単独に ctrl: false を設定し、Ctrl+K と Ctrl+J では動かないようにする。
  [Command.SELECTION_UP]: [
    { key: 'up', shift: false },
    { key: 'k', ctrl: false },
    { key: 'p', ctrl: true },
  ],
  [Command.SELECTION_DOWN]: [
    { key: 'down', shift: false },
    { key: 'j', ctrl: false },
    { key: 'n', ctrl: true },
  ],

  // Auto-completion
  //
  // 日本語
  // 自動補完
  [Command.ACCEPT_SUGGESTION]: [
    { key: 'tab' },
    { key: 'return', ctrl: false, shift: false },
  ],
  // Completion navigation: arrows + readline/Vim-style Ctrl+P/Ctrl+N
  //
  // 日本語
  // 補完候補の移動。矢印キーと、readline や Vim と同様の Ctrl+P と Ctrl+N。
  [Command.COMPLETION_UP]: [
    { key: 'up', shift: false },
    { key: 'p', ctrl: true },
  ],
  [Command.COMPLETION_DOWN]: [
    { key: 'down', shift: false },
    { key: 'n', ctrl: true },
  ],
  // Completion category tab switching (for the tabbed @ completion UI).
  // Bound to the BARE arrow keys: Ctrl+←/→ was the original binding but many
  // terminals intercept it for word-jump, and on macOS the system claims it
  // for Mission Control, so the documented gesture was unreachable for most
  // users (#8069).
  //
  // Tradeoff, accepted deliberately: while the `@` category tabs are visible,
  // the bare arrows no longer move the caret in the input buffer — press Esc
  // to dismiss the menu first. InputPrompt only renders and handles the tabs
  // when they own the arrows, so search and attachment navigation keep their
  // normal behavior.
  //
  // Modifiers are pinned false so Alt/Option+arrow word movement and any
  // Ctrl+arrow terminal binding fall through untouched.
  //
  // 日本語
  // 補完カテゴリのタブ切り替え。タブ付きの @ 補完 UI に使う。
  // 矢印キーだけを割り当てる。元の割り当ては Ctrl+← と Ctrl+→ だったが、
  // 多くの端末は単語単位の移動として処理し、macOS ではシステムが
  // Mission Control に使うため、ほとんどのユーザーは文書の操作を
  // 実行できなかった（#8069）。
  //
  // この割り当てでは `@` のカテゴリタブを表示中、
  // 矢印キー単独で入力バッファーのカーソルを動かせない。
  // カーソルを動かすには、先に Esc でメニューを閉じる。InputPrompt は
  // 矢印キーがタブ用になる場合だけ表示と操作を処理するため、
  // 検索や添付ファイルの移動では通常どおり動く。
  //
  // 修飾キーは false に固定する。Alt／Option と矢印キーによる単語移動や、
  // Ctrl と矢印キーの端末側の割り当てをそのまま使えるようにするため。
  [Command.COMPLETION_TAB_LEFT]: [
    { key: 'left', shift: false, ctrl: false, meta: false },
  ],
  [Command.COMPLETION_TAB_RIGHT]: [
    { key: 'right', shift: false, ctrl: false, meta: false },
  ],

  // Text input
  // Must also exclude shift to allow shift+enter for newline
  //
  // 日本語
  // テキスト入力
  // 改行の Shift+Enter を使えるよう、Shift も除外する。
  [Command.SUBMIT]: [
    {
      key: 'return',
      ctrl: false,
      command: false,
      paste: false,
      shift: false,
    },
  ],
  [Command.QUEUE_MESSAGE]: [
    { key: 'q', ctrl: true, command: false, shift: false, paste: false },
  ],
  // Split into multiple data-driven bindings
  // Now also includes shift+enter for multi-line input
  //
  // 日本語
  // 複数のデータ定義の割り当てに分ける。
  // 複数行入力用に Shift+Enter も含める。
  [Command.NEWLINE]: [
    { key: 'return', ctrl: true },
    { key: 'return', command: true },
    { key: 'return', paste: true },
    { key: 'return', shift: true },
    { key: 'j', ctrl: true },
  ],
  [Command.VOICE_PUSH_TO_TALK]: [{ key: 'space', ctrl: false, meta: false }],

  // External tools
  //
  // 日本語
  // 外部ツール
  [Command.OPEN_EXTERNAL_EDITOR]: [
    { key: 'x', ctrl: true },
    { sequence: '\x18', ctrl: true },
  ],
  [Command.PASTE_CLIPBOARD_IMAGE]:
    process.platform === 'win32'
      ? [
          { key: 'v', command: true },
          { key: 'v', meta: true },
        ]
      : [
          { key: 'v', ctrl: true },
          { key: 'v', command: true },
        ],

  // App level bindings
  //
  // 日本語
  // アプリ全体のキー割り当て
  [Command.TOGGLE_TOOL_DESCRIPTIONS]: [{ key: 't', ctrl: true }],
  [Command.TOGGLE_IDE_CONTEXT_DETAIL]: [{ key: 'g', ctrl: true }],
  [Command.QUIT]: [{ key: 'c', ctrl: true, shift: false }],
  [Command.EXIT]: [{ key: 'd', ctrl: true }],
  [Command.SHOW_MORE_LINES]: [{ key: 's', ctrl: true }],
  [Command.RETRY_LAST]: [{ key: 'y', ctrl: true }],
  [Command.TOGGLE_RENDER_MODE]: [{ key: 'm', meta: true }],
  [Command.PROMOTE_SHELL_TO_BACKGROUND]: [{ key: 'b', ctrl: true }],

  // Shell commands
  //
  // 日本語
  // シェルコマンド
  [Command.REVERSE_SEARCH]: [{ key: 'r', ctrl: true }],
  // Note: original logic ONLY checked ctrl=false, ignored meta/shift/paste
  //
  // 日本語
  // 旧処理で判定していたのは ctrl=false だけで、meta、shift、paste は無視していた。
  [Command.SUBMIT_REVERSE_SEARCH]: [{ key: 'return', ctrl: false }],
  [Command.ACCEPT_SUGGESTION_REVERSE_SEARCH]: [{ key: 'tab' }],
  [Command.TOGGLE_SHELL_INPUT_FOCUS]: [{ key: 'f', ctrl: true }],

  // Suggestion expansion
  //
  // 日本語
  // 候補の展開
  [Command.EXPAND_SUGGESTION]: [{ key: 'right' }],
  [Command.COLLAPSE_SUGGESTION]: [{ key: 'left' }],

  // Thinking expansion (Ctrl+O primary, Alt+T legacy)
  //
  // 日本語
  // 推論表示を展開する。主な操作は Ctrl+O、従来の操作は Alt+T。
  [Command.TOGGLE_THINKING_EXPANDED]: [
    { key: 'o', ctrl: true },
    { key: 't', meta: true },
  ],

  // Scroll commands
  //
  // 日本語
  // スクロール操作
  [Command.SCROLL_UP]: [{ key: 'up', shift: true }],
  [Command.SCROLL_DOWN]: [{ key: 'down', shift: true }],
  [Command.PAGE_UP]: [{ key: 'pageup' }],
  [Command.PAGE_DOWN]: [{ key: 'pagedown' }],
  [Command.SCROLL_HOME]: [{ key: 'home', ctrl: true }],
  [Command.SCROLL_END]: [{ key: 'end', ctrl: true }],
};
