/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import process from 'node:process';
import {
  type Command,
  type KeyBinding,
  type KeyBindingConfig,
  defaultKeyBindingConfig,
} from './keyBindings.js';

// 【補足】このファイルの役割: キー割り当てを画面表示用の文字列（例: "Ctrl+C"、macOS なら "Option+V"）に整形する。
// ヘルプ画面（ui/components/Help.tsx、ShortcutsHelp.tsx）や入力欄のヒント（InputPrompt.tsx）など、
// 「このキーで○○できます」と表示する箇所から formatCommand() などが呼ばれる。
// OS ごとに修飾キーの呼び方が違うため（Alt/Option、Cmd/Win/Super）、MODIFIER_MAPS で切り替える。

/**
 * Maps internal key names to user-friendly display names.
 */
// 内部のキー名を人が読みやすい表示名に対応付ける。
const KEY_NAME_MAP: Record<string, string> = {
  enter: 'Enter',
  escape: 'Esc',
  backspace: 'Backspace',
  delete: 'Delete',
  up: 'Up',
  down: 'Down',
  left: 'Left',
  right: 'Right',
  pageup: 'Page Up',
  pagedown: 'Page Down',
  home: 'Home',
  end: 'End',
  tab: 'Tab',
  space: 'Space',
};

interface ModifierMap {
  ctrl: string;
  alt: string;
  shift: string;
  cmd: string;
}

const MODIFIER_MAPS: Record<string, ModifierMap> = {
  darwin: {
    ctrl: 'Ctrl',
    alt: 'Option',
    shift: 'Shift',
    cmd: 'Cmd',
  },
  win32: {
    ctrl: 'Ctrl',
    alt: 'Alt',
    shift: 'Shift',
    cmd: 'Win',
  },
  linux: {
    ctrl: 'Ctrl',
    alt: 'Alt',
    shift: 'Shift',
    cmd: 'Super',
  },
  default: {
    ctrl: 'Ctrl',
    alt: 'Alt',
    shift: 'Shift',
    cmd: 'Cmd/Win',
  },
};

/**
 * Formats a single KeyBinding into a human-readable string (e.g., "Ctrl+C").
 */
// 一つの KeyBinding を Ctrl+C などの読みやすい文字列に整形する。
export function formatKeyBinding(
  binding: KeyBinding,
  platform?: string,
): string {
  // 【補足】表示先の OS は、引数 platform → 環境変数 FORCE_GENERIC_KEYBINDING_HINTS（設定時は OS 非依存の表記）
  // → 実行中の OS（process.platform）の順で決める。引数はテストで OS を固定するのに使える。
  const activePlatform =
    platform ??
    (process.env['FORCE_GENERIC_KEYBINDING_HINTS']
      ? 'default'
      : process.platform);
  const modMap = MODIFIER_MAPS[activePlatform] || MODIFIER_MAPS['default'];
  const parts: string[] = [];

  if (binding.ctrl) parts.push(modMap.ctrl);
  if (binding.alt) parts.push(modMap.alt);
  if (binding.shift) parts.push(modMap.shift);
  if (binding.cmd) parts.push(modMap.cmd);

  const keyName = KEY_NAME_MAP[binding.name] || binding.name.toUpperCase();
  parts.push(keyName);

  return parts.join('+');
}

/**
 * Formats the primary keybinding for a command.
 */
// コマンドの主なキー割り当てを整形する。
export function formatCommand(
  command: Command,
  config: KeyBindingConfig = defaultKeyBindingConfig,
  platform?: string,
): string {
  const bindings = config.get(command);
  if (!bindings || bindings.length === 0) {
    return '';
  }

  // Use the first binding as the primary one for display
  // 表示用には最初の割り当てを主なものとして使う。
  return formatKeyBinding(bindings[0], platform);
}

/**
 * Formats all keybindings for a command, joined by separator.
 * Filters out platform-irrelevant bindings (e.g. cmd bindings on Windows).
 * Useful when showing alternative bindings (e.g. "Ctrl+V / Alt+V").
 */
// コマンドのキー割り当てを区切り文字でつないで整形する。
// Windows での Cmd など、その OS に無関係な割り当ては省く。
// Ctrl+V / Alt+V のように代替の操作を表示するときに使う。
export function formatCommandAll(
  command: Command,
  config: KeyBindingConfig = defaultKeyBindingConfig,
  platform?: string,
  separator: string = ' / ',
): string {
  const bindings = config.get(command);
  if (!bindings || bindings.length === 0) {
    return '';
  }

  const activePlatform =
    platform ??
    (process.env['FORCE_GENERIC_KEYBINDING_HINTS']
      ? 'default'
      : process.platform);

  const filtered = bindings.filter((b) => {
    // Skip cmd/super bindings on ALL platforms for display purposes.
    // In terminal environments, Cmd (macOS) and Super/Win (Linux/Windows)
    // are intercepted by the OS or terminal emulator and never reach the
    // application as keypress events. Only Kitty keyboard protocol can
    // encode the Super modifier, and even then it's unreliable.
    // Showing "Cmd+V" misleads users into thinking it works for
    // application-level paste (e.g. image paste), when in reality
    // the terminal handles Cmd+V as its own text paste.
    // 表示上はすべての環境で Cmd/Super の割り当てを省く。
    // macOS の Cmd と Linux/Windows の Super/Win は通常 OS や端末が処理し、アプリにキーイベントとして届かない。
    // Super を符号化できるのは Kitty キーボードプロトコルだけで、その場合も確実ではない。
    // Cmd+V を表示すると画像の貼り付けなどをアプリが処理できるように見えるが、実際には端末自身のテキスト貼り付けとして処理される。
    if (b.cmd) return false;
    // On macOS, skip alt-only bindings when a ctrl sibling exists
    // (prefer showing Ctrl+V over Option+V)
    // macOS で Ctrl を使う同等の割り当てがある場合、Alt だけを修飾キーとする方は表示しない。
    // たとえば Option+V より Ctrl+V を優先する。
    if (
      activePlatform === 'darwin' &&
      b.alt &&
      !b.ctrl &&
      bindings.some((other) => other.ctrl && other.name === b.name)
    ) {
      return false;
    }
    return true;
  });

  // 【補足】すべて除外された場合（例: Cmd の割り当てしかない）は、空表示を避けるため先頭の割り当てをそのまま表示する。
  if (filtered.length === 0) {
    return formatKeyBinding(bindings[0], platform);
  }

  // 【補足】`new Set` で重複を除く。整形後に同じ表示文字列になる割り当てが複数あっても、1 回だけ表示するため。

  return [...new Set(filtered.map((b) => formatKeyBinding(b, platform)))].join(
    separator,
  );
}
