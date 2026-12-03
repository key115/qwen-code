/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { isAppleTerminal } from '../utils/terminalUtils.js';
import { terminalCapabilityManager } from '../utils/terminalCapabilityManager.js';
import { isNativeModifierDetectionAvailable } from '../utils/nativeModifierDetector.js';
import { env } from '../../ink/stubs/env.js';
import { gte } from '../../ink/stubs/semver.js';

// 【補足】このファイルの役割: キーボードショートカットに関する定数と、端末ごとの差を吸収する関数を集めたもの。
// - SUPPORTS_TERMINAL_VT_MODE / SHIFT_TAB_KEY: Windows の古い Node で Shift+Tab が効かない問題への対策
// - SHORTCUT_HINTS: ダイアログのフッター等に出す「Enter select · Esc close」のような案内文の一覧
// - getNewlineShortcut: 入力欄で改行を入れるキーの案内（端末の機能によって変わる）
// SHORTCUT_HINTS は i18n/ 配下の formatLocalizedShortcutHint や components/toast.ts などから参照される。

// ---------------------------------------------------------------------------
// VT mode detection (Windows shift+tab fix)
// ---------------------------------------------------------------------------
// Modifier-only chords (like shift+tab) may fail on Windows Terminal without VT mode.
// See: https://github.com/microsoft/terminal/issues/879#issuecomment-618801651
// Node enabled VT mode in 24.2.0 / 22.17.0: https://github.com/nodejs/node/pull/58358
// Windows の Shift+Tab 用の VT モード判定。
// Windows Terminal では VT モードが無効だと Shift+Tab などの修飾キーを使う組み合わせが動かない場合がある。
// Node が VT モードを有効にしたのは 24.2.0 と 22.17.0。
// 詳細は原文のリンクを参照。
// 【補足】モジュール読み込み時に一度だけ評価される定数。Windows 以外なら常に true。
// Windows では、Bun なら 1.2.23 以上、Node なら 22.17.0〜23 未満または 24.2.0 以上で true になる。
// `(() => { ... })()` は即時実行関数（IIFE）で、式の中で複数行の処理を書くための書き方。
export const SUPPORTS_TERMINAL_VT_MODE =
  env.platform !== 'win32' ||
  (env.isRunningWithBun()
    ? gte(process.versions['bun'] ?? '0.0.0', '1.2.23')
    : (() => {
        const v = process.versions.node;
        // >=22.17.0 <23.0.0 || >=24.2.0
        return (gte(v, '22.17.0') && !gte(v, '23.0.0')) || gte(v, '24.2.0');
      })());

/**
 * Platform-specific key pattern for shift+tab.
 * On Windows without VT mode, falls back to alt+q (shift+tab doesn't work reliably).
 */
// Shift+Tab のプラットフォーム別のキー割り当て。
// Windows で VT モードが無効だと安定して動かないため、代わりに Alt+Q を使う。
export const SHIFT_TAB_KEY = SUPPORTS_TERMINAL_VT_MODE ? 'shift+tab' : 'alt+q';

/**
 * Platform-aware display name for the shift+tab key.
 * On Windows without VT mode, this shows 'Alt+Q' (the fallback binding).
 */
// Shift+Tab の環境別の表示名。
// VT モードが無効の Windows では、代替の割り当てに合わせて Alt+Q と表示する。
export const SHIFT_TAB_DISPLAY = SUPPORTS_TERMINAL_VT_MODE
  ? 'Shift+Tab'
  : 'Alt+Q';

/**
 * Centralized keyboard shortcut hint text.
 *
 * All interactive components should reference these constants so that
 * shortcut descriptions stay consistent across the entire CLI.
 * This also makes future i18n or wording changes a single-file edit.
 *
 * Convention: "{key} {action}" format. Add new entries as needed
 * by command pages — never hand-write hint strings in components.
 */
// キーボードショートカットの案内をここに集約する。
// すべての対話コンポーネントからこの定数を参照し、CLI 全体で同じ説明を使う。
// 翻訳や文言の変更も一つのファイルで済む。
// キーの後に操作名を記す形式で、各コマンドの画面に必要な項目を追加し、コンポーネントに文言を直書きしない。
export const SHORTCUT_HINTS = {
  // Navigation — tab/arrow switching
  // タブキーや矢印キーによる切り替え。
  TAB_SWITCH: 'Tab/←→ switch',
  TAB_ONLY_SWITCH: 'Tab switch',
  ARROW_SWITCH: '←→ switch',
  ARROW_CYCLE: '←→ cycle',
  TAB_SWITCH_FOCUS: 'Tab switch focus',
  TAB_SWITCH_MODE: 'Tab switch mode',

  // Navigation — list / scroll
  // 一覧の移動とスクロール。
  NAVIGATE: '↑↓ navigate',
  SCROLL: '↑↓ scroll',

  // Confirm / submit actions
  // 確定・送信の操作。
  SELECT: 'Enter select',
  CONFIRM: 'Enter confirm',
  SUBMIT: 'Enter submit',
  ENTER_CLOSE: 'Enter close',
  ENTER_OPEN: 'Enter open in browser',
  ENTER_DETAILS: 'Enter details',
  ENTER_VIEW_DIFF: 'Enter view diff',
  ENTER_EDIT: 'Enter edit',
  ENTER_OUTPUT: 'Enter output',
  ENTER_TOGGLE: 'Enter toggle',
  ENTER_TO_LIST: 'Enter to list',
  ENTER_CHOOSE: 'Enter choose',
  ENTER_SAVE: 'Enter save',
  ENTER_RETRY: 'Enter retry',
  ENTER_FILES_AND_CONVERSATION: 'Enter files and conversation',
  ENTER_NEXT_CONFIRM: 'Enter next/confirm',

  // Escape / cancel actions
  // Escape とキャンセルの操作。
  CANCEL: 'Esc cancel',
  CLOSE: 'Esc close',
  GO_BACK: 'Esc back',
  ESC_CANCEL_SEARCH: 'Esc cancel search',

  // Single-key shortcuts
  // 1 キーで実行するショートカット。
  TOGGLE: 'c toggle',
  DELETE: 'd delete',
  S_SESSION_ONLY: 's session only',
  X_DELETE: 'x delete',
  SEARCH: '/ search',
  RESET: 'Ctrl+L reset',
  BACKSPACE_RESET: 'Backspace reset',
  Y_CONFIRM: 'Y confirm',
  N_CANCEL: 'N cancel',
  N_ESC_CANCEL: 'n / Esc cancel',
  SPACE_TOGGLE: '␣ toggle',
  R_RESTART: 'r restart',
  R_REFRESH: 'r refresh',
  CTRL_A_SHOW_ALL_PROJECTS: 'Ctrl+A show all projects',
  CTRL_A_SHOW_CURRENT_REPO: 'Ctrl+A only show current repo',
  CTRL_B_SHOW_CURRENT_BRANCH: 'Ctrl+B only show current branch',
  CTRL_B_SHOW_ALL_BRANCHES: 'Ctrl+B show all branches',
  CTRL_W_SHOW_ALL_WORKTREES: 'Ctrl+W show all worktrees',
  CTRL_W_SHOW_CURRENT_WORKTREE: 'Ctrl+W show current worktree',
  SPACE_PREVIEW: 'Space preview',
  ENTER_RESUME: 'Enter resume',
  ARROW_REORDER: '←/→ reorder',
  S_SORT_R_REVERSE: 's sort · r reverse',
  G_FIRST_LAST: 'g/G first/last',
  U_D_HALF_PAGE: 'u/d half-page',
  SPACE_TOGGLE_MCP: 'Space toggle',
  QUICK_SELECT: '1-9 quick select',
  C_CONVERSATION_ONLY: 'c conversation only',
  F_FILES_ONLY: 'f files only',
  K_KILL: 'k kill',

  // Action labels — Enter-based contextual actions
  // Enter で実行する、状況に応じた操作のラベル。
  ENTER_DELETE_ITEM: 'Enter delete',
  ENTER_AUTHENTICATE: 'Enter authenticate',
  ENTER_VIEW_TOOLS: 'Enter view tools',
  ENTER_INSTALL: 'Enter install',
  ENTER_VERIFY: 'Enter verify',
  ENTER_RUN: 'Enter run',

  // Instruction / contextual hints
  // 手順や状況に応じた案内。
  TAB_TOGGLE: 'Tab toggle',
  SHIFT_TAB_UNFOCUS: `${SHIFT_TAB_DISPLAY} to unfocus`,
  CTRL_O_KEY: 'Ctrl+O',
  CTRL_C_EXIT: 'Ctrl+C exit',
  CTRL_D_EXIT: 'Ctrl+D exit',
  PAGE_UP_DOWN_SCROLL: 'PgUp/PgDn scroll',
  R_EXIT_APPLY: 'r exit and apply',
  TAB_TWICE_MORE: 'press tab twice for more',
  QUESTION_SHORTCUTS: '? for shortcuts',
  QUESTION_HIDE_SHORTCUTS: '? hide shortcuts',
  ESC_NORMAL_MODE: 'Esc for NORMAL mode',
  I_INSERT_MODE: 'i for INSERT mode',
  CTRL_S_SELECTION: 'Ctrl-S to enter selection mode to copy text',
  VIEW_TASKS: '/tasks to view',
} as const;

/**
 * Joins multiple shortcut hints with a centered dot separator.
 *
 * @example
 * formatShortcutHint('TAB_SWITCH', 'NAVIGATE', 'SELECT', 'CLOSE')
 * // => "Tab/←→ switch · ↑↓ navigate · Enter select · Esc close"
 */
// 複数のショートカットの案内を中点で区切って連結する。
// 使用例と出力は上記のとおり。
// 【補足】`...keys` は可変長引数（Java の String... に相当）。`keyof typeof SHORTCUT_HINTS` は
// 「SHORTCUT_HINTS オブジェクトのキー名のどれか」という型で、存在しないキー名を渡すとコンパイルエラーになる。
// '\u00b7' は中点「·」。
export function formatShortcutHint(
  ...keys: Array<keyof typeof SHORTCUT_HINTS>
): string {
  return keys.map((k) => SHORTCUT_HINTS[k]).join(' \u00b7 ');
}

/**
 * Returns the most reliable newline shortcut hint for the current terminal.
 *
 * The hint adapts based on terminal capabilities:
 *
 * 1. **Kitty / modifyOtherKeys terminals** (iTerm2, WezTerm, Ghostty, etc.):
 *    All modifier+Enter combos work reliably via escape sequences.
 *    Show "Shift+Enter for newline" (most intuitive).
 *
 * 2. **Apple Terminal on macOS**: Shift+Enter sends the same byte as Enter,
 *    but the bundled native binding can detect the physical Shift key.
 *    Show "Shift+⏎ or Ctrl+J for newline" — Shift+Enter is primary since
 *    it's the most intuitive, Ctrl+J as reliable fallback.
 *
 * 3. **Other terminals without modifier support** (e.g. basic Linux console):
 *    Only Ctrl+J (sends 0x0a) and backslash+Enter are guaranteed to work.
 *    Show "Ctrl+J or \+Enter for newline".
 *
 * @returns A user-facing string describing how to insert a newline.
 */
// 現在の端末で確実に改行する方法を、ユーザー向けの文言で返す。
// Kitty や modifyOtherKeys に対応する iTerm2、WezTerm、Ghostty などでは修飾キーと Enter の組み合わせを区別できるため、分かりやすい Shift+Enter を案内する。
// macOS の Apple Terminal では Shift+Enter と Enter が同じバイトを送るが、同梱のネイティブバインディングで物理 Shift キーを検出できるため、Shift+Enter と確実な代替の Ctrl+J を案内する。
// 修飾キーに対応しない Linux コンソールなどでは、0x0a を送る Ctrl+J とバックスラッシュに続く Enter の二つを案内する。
export function getNewlineShortcut(): string {
  const isMac = process.platform === 'darwin';

  // Best case: terminal can distinguish modifier+Enter natively via
  // Kitty keyboard protocol or modifyOtherKeys
  // Kitty キーボードプロトコルまたは modifyOtherKeys により、端末自身が修飾キー付きの Enter を区別できる場合。
  if (terminalCapabilityManager.canDistinguishModifiedEnter()) {
    return isMac ? 'Shift+⏎' : 'Shift+Enter';
  }

  // Apple Terminal: only advertise Shift+Enter when the bundled native binding
  // is loadable. Ctrl+J remains available as the protocol-level fallback.
  // Apple Terminal では同梱のネイティブバインディングを読み込める場合だけ Shift+Enter を案内する。
  // プロトコル上で使える代替手段として Ctrl+J も残す。
  if (isMac && isAppleTerminal() && isNativeModifierDetectionAvailable()) {
    return 'Shift+⏎ or Ctrl+J';
  }

  // Fallback: Ctrl+J always works (it sends 0x0a = line feed)
  // Also mention backslash+Enter as a visual fallback
  // 代替の Ctrl+J は改行コード 0x0a を送るので常に使える。
  // 目で確認できる代替手段としてバックスラッシュと Enter も案内する。
  return isMac ? 'Ctrl+J or \\⏎' : 'Ctrl+J or \\+Enter';
}

// 【補足】getNewlineShortcut() の結果に「for newline」を付けた案内文を返す（例: "Ctrl+J or \+Enter for newline"）。
export function getNewlineInstructions(): string {
  return `${getNewlineShortcut()} for newline`;
}
