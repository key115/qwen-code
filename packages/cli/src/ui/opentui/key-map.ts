/**
 * @license
 * Copyright 2026 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Keyboard parity layer for the OpenTUI renderer (PR1 slice 1).
 *
 * The original ink TUI drives every shortcut from the data-driven
 * `defaultKeyBindings` table (packages/cli/src/config/keyBindings.ts) via the
 * matchers in `ui/keyMatchers.ts`. Instead of re-implementing those tables,
 * this module translates an OpenTUI `KeyEvent` into the original `Key` shape
 * and runs it through the ORIGINAL matchers, so the OpenTUI TUI registers the
 * exact same key behavior (Enter/Shift+Enter/Ctrl+J, history ↑↓/Ctrl+P/N,
 * Ctrl+O/Ctrl+T/Ctrl+S, Ctrl+C/D, Esc, Ctrl+L, ...) as the ink TUI — any
 * future keybinding change in the original table is picked up automatically.
 *
 * Pure + unit-testable; no renderer imports.
 *
 * 日本語
 * OpenTUI レンダラー向けのキーボード互換レイヤー（PR1 スライス 1）。
 *
 * 元の ink TUI は、すべてのショートカットをデータ駆動の `defaultKeyBindings` テーブル
 * （packages/cli/src/config/keyBindings.ts）から `ui/keyMatchers.ts` のマッチャー経由で処理している。
 * このモジュールはそれらのテーブルを再実装せず、OpenTUI の `KeyEvent` を元の `Key` 形に変換して
 * 「元の」マッチャーに通す。これにより OpenTUI TUI は ink TUI とまったく同じキー動作
 * （Enter/Shift+Enter/Ctrl+J、履歴 ↑↓/Ctrl+P/N、Ctrl+O/Ctrl+T/Ctrl+S、Ctrl+C/D、Esc、Ctrl+L など）を
 * 登録でき、将来元のテーブルでキーバインドが変わっても自動的に追従する。
 *
 * 純粋関数のみで単体テスト可能。レンダラーの import は無い。
 */

// 【補足】このファイルの役割: OpenTUI のキーイベントを ink 版と共通のキーバインド定義に通すためのアダプター。
// 主な呼び出し元: input-prompt.tsx（入力欄のキー処理で matchesCommand / toOriginalKey を使用）、
// start-opentui-ui.tsx（アプリ全体のグローバルキー）、input-prompt-key.ts、各種ダイアログ
// （dialogs-*.tsx, session-picker.tsx, ExtensionSourcesTab.tsx など）が toOriginalKey を使う。
// 関連: packages/cli/src/ui/keyMatchers.ts（Command 列挙とマッチャー）、
// packages/cli/src/config/keyBindings.ts（キーバインド表の実体）。
// 設計上、キーバインドの「真実の源（single source of truth）」は ink 側の表に一本化されている。

import { Command, keyMatchers } from '../keyMatchers.js';
import type { KeyMatchers } from '../keyMatchers.js';
import type { Key } from '../contexts/KeypressContext.js';

// 【補足】Command を再エクスポートし、呼び出し側が key-map.js だけを import すれば済むようにしている。
export { Command };

/** The subset of an OpenTUI `KeyEvent` that key matching needs. （キー照合に必要な OpenTUI `KeyEvent` の部分集合） */
// 【補足】OpenTUI の KeyEvent 型そのものに依存せず必要なフィールドだけを構造的に定義している。
// TypeScript は構造的型付け（structural typing）なので、Java と違い implements 宣言なしに
// KeyEvent をそのまま渡せる。これによりテストではプレーンなオブジェクトを渡せる。
export interface OpenTuiKeyInput {
  name: string;
  ctrl?: boolean;
  meta?: boolean;
  shift?: boolean;
  /** macOS Option flag reported by the kitty protocol parser. （kitty プロトコルのパーサーが報告する macOS の Option キーフラグ） */
  option?: boolean;
  /** kitty protocol Super (Cmd) flag — the original KeypressContext folds
   * ALT|SUPER into its single `meta` flag.
   * （kitty プロトコルの Super（Cmd）フラグ。元の KeypressContext は ALT|SUPER を単一の `meta` フラグに畳み込む） */
  super?: boolean;
  sequence?: string;
  /** Bracketed-paste delivery (OpenTUI routes pastes via a separate event). （ブラケットペーストによる入力。OpenTUI はペーストを別イベントで配送する） */
  paste?: boolean;
}

/**
 * Key names @opentui/core emits differently from the original readline
 * parser. Under the kitty protocol opentui prefixes the keypad cluster with
 * 'kp' (kittyKeyMap 57414-57426) while the original parser maps those
 * codepoints to the plain names (KeypressContext); without the aliases the
 * whole keypad navigation cluster matches no binding in kitty mode.
 *
 * 日本語
 * @opentui/core が元の readline パーサーと異なる名前で出すキー名。kitty プロトコル下では opentui は
 * テンキー（keypad）群に 'kp' 接頭辞を付ける（kittyKeyMap 57414-57426）が、元のパーサーはそれらの
 * コードポイントを通常の名前に対応付ける（KeypressContext）。このエイリアスが無いと、kitty モードで
 * テンキーのナビゲーション群全体がどのキーバインドにも一致しなくなる。
 */
// 【補足】`Readonly<Record<string, string>>` は「キーも値も文字列の読み取り専用マップ」を表す型。
// Java の Collections.unmodifiableMap(Map<String,String>) に近いが、制約はコンパイル時のみ。
const OPENTUI_KEY_NAME_ALIASES: Readonly<Record<string, string>> = {
  kpenter: 'return',
  kpleft: 'left',
  kpright: 'right',
  kpup: 'up',
  kpdown: 'down',
  kppageup: 'pageup',
  kppagedown: 'pagedown',
  kphome: 'home',
  kpend: 'end',
  kpinsert: 'insert',
  kpdelete: 'delete',
};

/**
 * Maps an OpenTUI key event onto the original qwen-code `Key` shape consumed
 * by `ui/keyMatchers.ts`. OpenTUI already emits the same key names the
 * original readline parser uses ('return', 'escape', 'up', 'backspace', ...)
 * modulo the known aliases above, so only modifier normalization is needed:
 * the original single `meta` flag covers Alt/Option/Super (and the
 * `command` binding column), so Option and Super fold into `meta` exactly
 * like the original KeypressContext folds ALT|SUPER for terminals.
 *
 * 日本語
 * OpenTUI のキーイベントを、`ui/keyMatchers.ts` が受け取る元の qwen-code の `Key` 形に写像する。
 * OpenTUI は（上記の既知のエイリアスを除き）元の readline パーサーと同じキー名
 * （'return', 'escape', 'up', 'backspace' など）を出すので、必要なのは修飾キーの正規化だけである。
 * 元の単一 `meta` フラグは Alt/Option/Super（および `command` バインド列）をまとめて表すため、
 * 元の KeypressContext が端末向けに ALT|SUPER を畳み込むのと同じく、Option と Super を `meta` に畳み込む。
 */
// 【補足】`!!x` は真偽値への強制変換（undefined → false）。`a ?? b` は a が null/undefined のときだけ b を使う
// （'' や 0 は保持される点が `||` と異なる）。
export function toOriginalKey(input: OpenTuiKeyInput): Key {
  return {
    name: OPENTUI_KEY_NAME_ALIASES[input.name] ?? input.name,
    ctrl: !!input.ctrl,
    meta: !!(input.meta || input.option || input.super),
    shift: !!input.shift,
    paste: !!input.paste,
    sequence: input.sequence ?? '',
  };
}

/** Whether the key matches one specific original command binding. （キーが特定の元のコマンドバインドに一致するか） */
// 【補足】matchers 引数はデフォルトで本番の keyMatchers を使い、テストでは差し替え可能（依存性注入の簡易版）。
// input-prompt.tsx や start-opentui-ui.tsx から `matchesCommand(Command.SUBMIT, key)` のように呼ばれる。
export function matchesCommand(
  command: Command,
  input: OpenTuiKeyInput,
  matchers: KeyMatchers = keyMatchers,
): boolean {
  return matchers[command](toOriginalKey(input));
}

/**
 * Commands the OpenTUI TUI handles in slice 1, in the priority the original
 * app evaluates them (AppContainer global keys first, then InputPrompt).
 * The first match wins, mirroring the original short-circuit order.
 *
 * 日本語
 * スライス 1 で OpenTUI TUI が扱うコマンドを、元のアプリが評価する優先順
 * （まず AppContainer のグローバルキー、次に InputPrompt）で並べたもの。
 * 最初に一致したものが勝ち、元の短絡評価（short-circuit）の順序を再現する。
 */
export const OPENTUI_COMMAND_PRIORITY: readonly Command[] = [
  Command.QUIT,
  Command.EXIT,
  Command.ESCAPE,
  Command.TOGGLE_THINKING_EXPANDED,
  Command.TOGGLE_TOOL_DESCRIPTIONS,
  Command.TOGGLE_IDE_CONTEXT_DETAIL,
  Command.SHOW_MORE_LINES,
  Command.CLEAR_SCREEN,
  Command.CLEAR_INPUT,
  Command.QUEUE_MESSAGE,
  Command.RETRY_LAST,
  Command.HISTORY_UP,
  Command.HISTORY_DOWN,
  Command.NAVIGATION_UP,
  Command.NAVIGATION_DOWN,
  Command.SUBMIT,
  Command.NEWLINE,
];

/**
 * All original commands a key triggers, in priority order. Ink broadcasts
 * every keypress to all subscribers (KeypressContext), so one key can fan
 * out to several consumers — Ctrl+C binds both QUIT (keyBindings.ts) and
 * CLEAR_INPUT; consumers acting on the `resolveCommand` winner must also
 * apply the co-triggered commands (e.g. clear the input buffer on QUIT)
 * to match ink's net behavior.
 *
 * 日本語
 * あるキーが発火させる元のコマンドすべてを優先順で返す。ink はすべてのキー押下を全購読者に
 * ブロードキャストする（KeypressContext）ため、1 つのキーが複数の消費者に波及しうる。例えば Ctrl+C は
 * QUIT（keyBindings.ts）と CLEAR_INPUT の両方に割り当てられている。`resolveCommand` の勝者に基づいて
 * 動く消費者は、ink の最終的な挙動に合わせるため、同時に発火したコマンドも適用する必要がある
 * （例: QUIT 時に入力バッファもクリアする）。
 */
export function resolveCommands(
  input: OpenTuiKeyInput,
  matchers: KeyMatchers = keyMatchers,
): Command[] {
  const key = toOriginalKey(input);
  const matches: Command[] = [];
  for (const command of OPENTUI_COMMAND_PRIORITY) {
    if (matchers[command](key)) {
      matches.push(command);
    }
  }
  return matches;
}

/**
 * The highest-priority original command a key triggers, or `undefined` when
 * the key is plain text input (or unbound in slice 1). See `resolveCommands`
 * for keys that fan out to several consumers.
 *
 * 日本語
 * キーが発火させる最優先の元のコマンド。キーが通常のテキスト入力（またはスライス 1 で未割り当て）の場合は
 * `undefined`。複数の消費者に波及するキーについては `resolveCommands` を参照。
 */
export function resolveCommand(
  input: OpenTuiKeyInput,
  matchers: KeyMatchers = keyMatchers,
): Command | undefined {
  return resolveCommands(input, matchers)[0];
}
