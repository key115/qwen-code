/**
 * @license
 * Copyright 2025 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { exec, execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { promisify } from 'node:util';
import { useEffect, useState } from 'react';
import {
  applyEdits,
  modify,
  parse,
  type FormattingOptions,
  type ParseError,
} from 'jsonc-parser';
import {
  BRAND_CLI_NAME,
  homedir,
  isGnuScreen,
  isTmux,
  runLogger,
} from '@qwen-code/core';
import { terminalCapabilityManager } from './terminalCapabilityManager.js';
import { isAppleTerminal, isSSH } from './terminalUtils.js';
import { isNativeModifierDetectionAvailable } from './nativeModifierDetector.js';
import { persistentState } from '../../utils/persistentState.js';
import type { ConfirmationRequest } from '../types.js';
import type { UseHistoryManagerReturn } from '../hooks/useHistoryManager.js';

// 【補足】このファイルの役割: `/terminal-setup` コマンドと起動時の案内で使う「端末の自動設定」機能。
// 端末によっては Shift+Enter（入力欄での改行）や修飾キー付きのキーを CLI が区別して受け取れないため、
// ユーザーの端末アプリの設定ファイルへキー割り当てを追記して使えるようにする。
// 主な流れ:
// 1. detectTerminal(): 環境変数・端末の応答・親プロセス名から端末の種類を推定する
// 2. assessTerminalSetup(): 端末ごとに「設定済みか／自動設定できるか」を評価する（設定ファイルは読むだけ）
// 3. terminalSetup(): 実際に設定を書き込む（必ず事前にバックアップを取る）
//    - VS Code 系（VS Code/Cursor/Windsurf/Antigravity）: keybindings.json に sendSequence を追加
//    - Alacritty: alacritty.toml に [[keyboard.bindings]] を追記
//    - Zed: keymap.json の Terminal コンテキストに shift-enter を追加
//    - macOS ターミナル.app: plist の「Option キーをメタキーとして使用」とベル音を変更
// 4. useTerminalSetupPrompt(): 初回起動時に一度だけ確認ダイアログを出す React フック
// 呼び出し元: ui/AppContainer.tsx（useTerminalSetupPrompt）、ui/commands/terminalSetupCommand.ts。
// ユーザーのホーム配下の設定ファイルを書き換えるため、既存の別割り当てがあれば上書きせず
// 'unknown'（自動設定しない）として扱う、という保守的な設計になっている。

// 【補足】UseHistoryManagerReturn['addItem'] はインデックスアクセス型で、
// その型の addItem プロパティの型（関数シグネチャ）だけを取り出している。
type AddItemFn = UseHistoryManagerReturn['addItem'];

// 【補足】VS Code 系端末で Shift+Enter に割り当てる送信文字列。「\」+ CR + LF で、
// 入力欄の「行末のバックスラッシュ + Enter で改行」機能を利用して改行を入れる仕組み。
export const VSCODE_SHIFT_ENTER_SEQUENCE = '\\\r\n';
/**
 * CSI u encoding of Ctrl+Enter. VS Code's terminal cannot report the modifier
 * itself, so the keybinding sends the sequence the key parser already reads
 * as Ctrl+Enter: a newline when idle, send-now while the model responds.
 */
// Ctrl+Enter を表す CSI u の符号化。
// VS Code の端末自体は修飾キーを通知できないため、キー割り当てから、キー入力の解析処理が既に Ctrl+Enter と認識するシーケンスを送る。
// アイドル時は改行、モデルの応答中は即時送信になる。
export const VSCODE_CTRL_ENTER_SEQUENCE = '\u001b[13;5u';

// 【補足】ESC + CR。端末上では Alt(Option)+Enter と同じバイト列で、CLI はこれを改行入力として扱う。
// Alacritty と Zed の Shift+Enter にはこの値を送らせる。
// execAsync / execFileAsync は Node.js のコールバック式 API を promisify で Promise 化したもの。
const ALTERNATE_ENTER_SEQUENCE = '\u001b\r';
const execAsync = promisify(exec);
const execFileAsync = promisify(execFile);

// 【補足】端末の分類:
// - ConfigurableTerminal: 設定ファイルを書き換えて対応させる端末
// - NativeTerminal: 修飾付き Enter を元から区別できる（kitty キーボードプロトコル等）ため設定不要な端末
// TypeScript の文字列リテラルのユニオン型で、Java の enum に近い使い方をしている。
type ConfigurableTerminal =
  | 'vscode'
  | 'cursor'
  | 'windsurf'
  | 'antigravity'
  | 'alacritty'
  | 'zed';

type NativeTerminal =
  | 'ghostty'
  | 'kitty'
  | 'iterm2'
  | 'wezterm'
  | 'warp'
  | 'windows-terminal';

export type DetectedTerminal =
  | ConfigurableTerminal
  | NativeTerminal
  | 'apple-terminal';

// 【補足】どの設定手順を取るかの分類。'remote' は tmux/screen/SSH 越しでローカル端末の
// 設定ファイルに触れられない状態、'unknown' は自動設定できない端末。
export type TerminalSetupRoute =
  | 'remote'
  | 'apple-terminal'
  | 'vscode-style'
  | 'alacritty'
  | 'zed'
  | 'native'
  | 'unknown';

export type TerminalConfigurationStatus =
  | 'configured'
  | 'not_configured'
  | 'unknown';

// 【補足】assessTerminalSetup() の評価結果。canConfigure は自動設定が可能か、
// configurationStatus は設定済み／未設定／判定不能、message・detail はユーザー向けの説明。
export interface TerminalSetupAssessment {
  route: TerminalSetupRoute;
  terminal: DetectedTerminal | null;
  terminalName: string;
  configurationStatus: TerminalConfigurationStatus;
  canConfigure: boolean;
  message: string;
  detail?: string;
}

export interface TerminalSetupResult {
  success: boolean;
  message: string;
  restartNotice?: string;
}

export interface TerminalSetupOptions {
  screenReader?: boolean;
}

interface TerminalData {
  terminalName: string;
  appName: string;
}

// 【補足】VS Code 系エディタの表示名と、設定ディレクトリ名に使うアプリ名の対応表。
// Exclude<A, B> は A のユニオンから B を除いた型（ここでは alacritty と zed を除外）。
const VSCODE_TERMINAL_DATA: Record<
  Exclude<ConfigurableTerminal, 'alacritty' | 'zed'>,
  TerminalData
> = {
  vscode: { terminalName: 'VS Code', appName: 'Code' },
  cursor: { terminalName: 'Cursor', appName: 'Cursor' },
  windsurf: { terminalName: 'Windsurf', appName: 'Windsurf' },
  antigravity: { terminalName: 'Antigravity', appName: 'Antigravity' },
};

const NATIVE_TERMINAL_NAMES: Record<NativeTerminal, string> = {
  ghostty: 'Ghostty',
  kitty: 'Kitty',
  iterm2: 'iTerm2',
  wezterm: 'WezTerm',
  warp: 'Warp',
  'windows-terminal': 'Windows Terminal',
};

interface Keybinding {
  key?: string;
  command?: string;
  when?: string;
  args?: { text?: string };
}

interface VSCodeInspection {
  status: TerminalConfigurationStatus;
  path: string;
  exists: boolean;
  content: string;
  keybindings: unknown[];
  detail?: string;
}

interface AlacrittyInspection {
  status: TerminalConfigurationStatus;
  path: string;
  exists: boolean;
  content: string;
  detail?: string;
}

interface ZedInspection {
  status: TerminalConfigurationStatus;
  path: string;
  exists: boolean;
  content: string;
  keymap: unknown[];
  terminalContextIndex: number | null;
  detail?: string;
}

// 【補足】VS Code 系の keybindings.json に追加するキー割り当て。端末にフォーカスがあるとき
// （when: 'terminalFocus'）に、指定キーで決まった文字列を端末へ送る（sendSequence）。
// - shift+enter / ctrl+enter: 改行・即時送信用
// - cmd+z / alt+z / shift+cmd+z / shift+alt+z: CSI u 形式（ESC [ 122 ; 修飾 u。122 は 'z'）で
//   Undo/Redo を CLI の入力欄に届ける。修飾値 9=Cmd, 3=Alt, 10=Shift+Cmd, 4=Shift+Alt。
// 配列の先頭（shift+enter）は inspectVSCodeStyle() で「設定済み判定」に使われるので順序に意味がある。
const VSCODE_TARGET_BINDINGS: readonly Keybinding[] = [
  {
    key: 'shift+enter',
    command: 'workbench.action.terminal.sendSequence',
    when: 'terminalFocus',
    args: { text: VSCODE_SHIFT_ENTER_SEQUENCE },
  },
  {
    key: 'ctrl+enter',
    command: 'workbench.action.terminal.sendSequence',
    when: 'terminalFocus',
    args: { text: VSCODE_CTRL_ENTER_SEQUENCE },
  },
  {
    key: 'cmd+z',
    command: 'workbench.action.terminal.sendSequence',
    when: 'terminalFocus',
    args: { text: '\u001b[122;9u' },
  },
  {
    key: 'alt+z',
    command: 'workbench.action.terminal.sendSequence',
    when: 'terminalFocus',
    args: { text: '\u001b[122;3u' },
  },
  {
    key: 'shift+cmd+z',
    command: 'workbench.action.terminal.sendSequence',
    when: 'terminalFocus',
    args: { text: '\u001b[122;10u' },
  },
  {
    key: 'shift+alt+z',
    command: 'workbench.action.terminal.sendSequence',
    when: 'terminalFocus',
    args: { text: '\u001b[122;4u' },
  },
];

/**
 * Bindings earlier versions of this command installed and that a re-run now
 * upgrades in place. Keyed by the key they share with the current target.
 * Ctrl+Enter used to send the backslash-newline trick, which kept the key
 * from ever reaching the app as Ctrl+Enter.
 */
// このコマンドの旧版が登録し、今回の再実行でその場で更新するキー割り当て。
// 現行の割り当てと共通のキーで引く。
// 従来の Ctrl+Enter はバックスラッシュと改行の組み合わせを送っていたため、アプリが Ctrl+Enter として受け取ることはなかった。
const VSCODE_SUPERSEDED_BINDINGS: readonly Keybinding[] = [
  {
    key: 'ctrl+enter',
    command: 'workbench.action.terminal.sendSequence',
    when: 'terminalFocus',
    args: { text: VSCODE_SHIFT_ENTER_SEQUENCE },
  },
];

// 【補足】以下は型ガード（戻り値 `value is X`）。true を返した後の呼び出し側では、
// value が X 型として扱える（Java の instanceof チェック後のキャストを関数化したもの）。
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isKeybinding(value: unknown): value is Keybinding {
  return isRecord(value);
}

function isNodeErrorWithCode(error: unknown, code: string): boolean {
  return (
    error instanceof Error &&
    'code' in error &&
    (error as NodeJS.ErrnoException).code === code
  );
}

function getProcessErrorText(error: unknown): string {
  if (!isRecord(error)) return String(error);
  return [error['message'], error['stdout'], error['stderr']]
    .filter((value): value is string => typeof value === 'string')
    .join('\n');
}

// 【補足】PlistBuddy の Print で項目が存在しないときのエラーかを判定する。
// その場合は「未設定（false）」として扱い、それ以外のエラーは呼び出し元へ再送出する。
function isMissingPlistEntryError(error: unknown): boolean {
  return /(?:entry.*does not exist|does not exist.*entry)/i.test(
    getProcessErrorText(error),
  );
}

// 【補足】このコマンドが追加したものと同一の割り当てか（key・command・送信文字列が一致するか）。
// when は比較しない。
function isOurBinding(value: unknown, target: Keybinding): boolean {
  if (!isKeybinding(value)) return false;
  return (
    value.key === target.key &&
    value.command === target.command &&
    value.args?.text === target.args?.text
  );
}

// 【補足】JSONC（コメントと末尾カンマを許す JSON。VS Code や Zed の設定ファイル形式）を
// 配列として解析する。戻り値は { ok: true; value } | { ok: false; error } の判別共用体で、
// 例外を投げずに成否を返す（Java の Result/Either 型に近いパターン）。
function parseJsoncArray(
  content: string,
): { ok: true; value: unknown[] } | { ok: false; error: string } {
  const errors: ParseError[] = [];
  const value: unknown = parse(content, errors, {
    allowTrailingComma: true,
    disallowComments: false,
  });
  if (errors.length > 0) {
    return { ok: false, error: 'The file contains invalid JSONC.' };
  }
  if (!Array.isArray(value)) {
    return { ok: false, error: 'The file must contain a JSON array.' };
  }
  return { ok: true, value };
}

// 【補足】既存ファイルのインデント（タブかスペースか、幅）と改行コード（CRLF/LF）を推定する。
// 追記時に元の書式を崩さないよう、jsonc-parser の modify() にこの設定を渡す。
function getFormattingOptions(content: string): FormattingOptions {
  const usesTabs = /\n\t+\S/.test(content);
  const indentMatch = content.match(/\n( +)\S/);
  return {
    insertSpaces: !usesTabs,
    tabSize: usesTabs ? 1 : Math.max(2, indentMatch?.[1].length ?? 2),
    eol: content.includes('\r\n') ? '\r\n' : '\n',
  };
}

// 【補足】JSONC 配列の末尾（startIndex 以降）に値を 1 つずつ追加する。jsonc-parser の
// modify() は編集内容（差分）を返すだけなので、applyEdits() で文字列に適用する。
// 文字列として部分編集するため、ユーザーが書いたコメントや書式が保たれる
// （JSON.parse → stringify で書き戻すとコメントが消えてしまう）。
function appendJsoncArrayValues(
  content: string,
  startIndex: number,
  values: readonly unknown[],
): string {
  let next = content;
  const formattingOptions = getFormattingOptions(content);
  values.forEach((value, offset) => {
    next = applyEdits(
      next,
      modify(next, [startIndex + offset], value, { formattingOptions }),
    );
  });
  return next;
}

// 【補足】書き換え前に「元ファイル名.ランダム8桁16進.bak」へコピーし、そのパスを返す。
// 失敗時の案内メッセージに表示して、ユーザーが手動で復元できるようにする。
async function backupFile(filePath: string): Promise<string> {
  const backupPath = `${filePath}.${randomBytes(4).toString('hex')}.bak`;
  await fs.copyFile(filePath, backupPath);
  return backupPath;
}

// 【補足】VS Code 系のユーザー設定ディレクトリを OS ごとに返す。
// macOS: ~/Library/Application Support/<App>/User、Windows: %APPDATA%\<App>\User、
// Linux: ~/.config/<App>/User。Windows で APPDATA が無ければ null（判定不能）。
function getVSCodeStyleConfigDir(appName: string): string | null {
  if (os.platform() === 'darwin') {
    return path.join(
      homedir(),
      'Library',
      'Application Support',
      appName,
      'User',
    );
  }
  if (os.platform() === 'win32') {
    return process.env['APPDATA']
      ? path.join(process.env['APPDATA'], appName, 'User')
      : null;
  }
  return path.join(homedir(), '.config', appName, 'User');
}

function getVSCodeTerminalData(
  terminal: DetectedTerminal | null,
): TerminalData | null {
  return terminal && terminal in VSCODE_TERMINAL_DATA
    ? VSCODE_TERMINAL_DATA[
        terminal as keyof typeof VSCODE_TERMINAL_DATA
      ]
    : null;
}

// 【補足】環境変数だけで端末を推定する（同期・高速）。判定順に意味があり、
// 例えば Cursor は VS Code の派生で TERM_PROGRAM=vscode を設定するため、
// Cursor・Windsurf・Antigravity の判定を vscode より先に行っている
// （VSCODE_GIT_ASKPASS_MAIN にアプリのパスが含まれることを利用）。
export function getTerminalProgram(): DetectedTerminal | null {
  const termProgram = process.env['TERM_PROGRAM']?.toLowerCase();
  const term = process.env['TERM']?.toLowerCase();
  const askpass = process.env['VSCODE_GIT_ASKPASS_MAIN']?.toLowerCase() ?? '';

  if (process.env['CURSOR_TRACE_ID'] || askpass.includes('cursor')) {
    return 'cursor';
  }
  if (askpass.includes('windsurf')) return 'windsurf';
  if (askpass.includes('antigravity')) return 'antigravity';
  if (termProgram === 'apple_terminal') return 'apple-terminal';
  if (process.env['ZED_TERM'] || termProgram === 'zed') return 'zed';
  if (termProgram === 'alacritty' || term?.includes('alacritty')) {
    return 'alacritty';
  }
  if (termProgram === 'vscode' || process.env['VSCODE_GIT_IPC_HANDLE']) {
    return 'vscode';
  }
  if (termProgram?.includes('ghostty') || term?.includes('ghostty')) {
    return 'ghostty';
  }
  if (process.env['KITTY_WINDOW_ID'] || term?.includes('kitty')) return 'kitty';
  if (
    termProgram === 'iterm.app' ||
    process.env['__CFBundleIdentifier'] === 'com.googlecode.iterm2'
  ) {
    return 'iterm2';
  }
  if (termProgram === 'wezterm') return 'wezterm';
  if (termProgram === 'warpterminal') return 'warp';
  if (process.env['WT_SESSION']) return 'windows-terminal';
  return null;
}

// 【補足】判定結果ではなく Promise 自体をキャッシュしている。同時に複数回呼ばれても
// 判定処理（子プロセス起動を含む）は 1 回だけ走り、全員が同じ結果を待つ。
let detectTerminalPromise: Promise<DetectedTerminal | null> | null = null;

async function detectTerminal(): Promise<DetectedTerminal | null> {
  if (!detectTerminalPromise) detectTerminalPromise = detectTerminalImpl();
  return detectTerminalPromise;
}

export function resetDetectTerminalCacheForTesting(): void {
  detectTerminalPromise = null;
}

// 【補足】判定の順序:
// 1. 環境変数（getTerminalProgram）
// 2. 端末への問い合わせ応答から得た端末名（terminalCapabilityManager）
// 3. Windows 以外では `ps` で親プロセス名を調べる（環境変数が引き継がれない場合の最終手段）
async function detectTerminalImpl(): Promise<DetectedTerminal | null> {
  const envTerminal = getTerminalProgram();
  if (envTerminal) return envTerminal;

  const detectedName = terminalCapabilityManager.getTerminalName()?.toLowerCase();
  if (detectedName?.includes('ghostty')) return 'ghostty';
  if (detectedName?.includes('kitty')) return 'kitty';
  if (detectedName?.includes('wezterm')) return 'wezterm';
  if (detectedName?.includes('warp')) return 'warp';

  if (os.platform() !== 'win32') {
    try {
      const { stdout } = await execAsync('ps -o comm= -p $PPID');
      const parentName = stdout.trim().toLowerCase();
      if (parentName.includes('windsurf')) return 'windsurf';
      if (parentName.includes('antigravity')) return 'antigravity';
      if (parentName.includes('cursor')) return 'cursor';
      if (parentName.includes('zed')) return 'zed';
      if (parentName.includes('alacritty')) return 'alacritty';
      if (parentName.includes('code')) return 'vscode';
    } catch (error) {
      runLogger.debug('Parent process detection failed:', error);
    }
  }
  return null;
}

// 【補足】VS Code 系の keybindings.json を読み、Shift+Enter の設定状況を判定する（書き込みはしない）。
// - ファイルが無い → not_configured（content は '[]\n' として後で新規作成できるようにする）
// - 読めない／JSONC として壊れている → unknown（勝手に直さない）
// - Shift+Enter に別の割り当てがある → unknown（ユーザー設定を尊重して上書きしない）
// - 我々の割り当てがある → configured、無ければ not_configured
async function inspectVSCodeStyle(
  terminalName: string,
  appName: string,
): Promise<VSCodeInspection> {
  const configDir = getVSCodeStyleConfigDir(appName);
  if (!configDir) {
    return {
      status: 'unknown',
      path: '',
      exists: false,
      content: '',
      keybindings: [],
      detail: `Could not determine ${terminalName} config path because APPDATA is not set.`,
    };
  }

  const keybindingsPath = path.join(configDir, 'keybindings.json');
  let content: string;
  try {
    content = await fs.readFile(keybindingsPath, 'utf8');
  } catch (error) {
    if (isNodeErrorWithCode(error, 'ENOENT')) {
      return {
        status: 'not_configured',
        path: keybindingsPath,
        exists: false,
        content: '[]\n',
        keybindings: [],
      };
    }
    return {
      status: 'unknown',
      path: keybindingsPath,
      exists: false,
      content: '',
      keybindings: [],
      detail: `Failed to read ${keybindingsPath}: ${String(error)}`,
    };
  }

  const parsed = parseJsoncArray(content);
  if (!parsed.ok) {
    return {
      status: 'unknown',
      path: keybindingsPath,
      exists: true,
      content,
      keybindings: [],
      detail: `${parsed.error} File: ${keybindingsPath}`,
    };
  }

  const shiftTarget = VSCODE_TARGET_BINDINGS[0];
  const shiftBindings = parsed.value.filter(
    (value) => isKeybinding(value) && value.key === shiftTarget.key,
  );
  if (shiftBindings.some((value) => !isOurBinding(value, shiftTarget))) {
    return {
      status: 'unknown',
      path: keybindingsPath,
      exists: true,
      content,
      keybindings: parsed.value,
      detail: `Shift+Enter is already bound differently in ${keybindingsPath}.`,
    };
  }

  return {
    status: shiftBindings.some((value) => isOurBinding(value, shiftTarget))
      ? 'configured'
      : 'not_configured',
    path: keybindingsPath,
    exists: true,
    content,
    keybindings: parsed.value,
  };
}

// 【補足】Alacritty の設定ファイル候補を優先順に返す（XDG_CONFIG_HOME → ~/.config、
// Windows では %APPDATA% も）。inspectAlacritty() は最初に見つかったものを使う。
function getAlacrittyConfigPaths(): string[] {
  const paths: string[] = [];
  const xdgConfigHome = process.env['XDG_CONFIG_HOME'];
  paths.push(
    xdgConfigHome
      ? path.join(xdgConfigHome, 'alacritty', 'alacritty.toml')
      : path.join(homedir(), '.config', 'alacritty', 'alacritty.toml'),
  );
  if (os.platform() === 'win32' && process.env['APPDATA']) {
    const windowsPath = path.join(
      process.env['APPDATA'],
      'alacritty',
      'alacritty.toml',
    );
    if (!paths.includes(windowsPath)) paths.push(windowsPath);
  }
  return paths;
}

// 【補足】TOML パーサーは使わず、正規表現で [[keyboard.bindings]] ブロックを 1 つずつ切り出し、
// key = "Return" かつ mods に Shift を含むものを探す。chars が ESC+CR なら設定済み、
// 別の値なら既存の割り当てがあるため unknown（上書きしない）。
function inspectAlacrittyBinding(content: string): {
  status: TerminalConfigurationStatus;
  detail?: string;
} {
  const bindingPattern =
    /\[\[keyboard\.bindings\]\]([\s\S]*?)(?=\n\s*\[\[keyboard\.bindings\]\]|$)/g;
  let match: RegExpExecArray | null;
  while ((match = bindingPattern.exec(content))) {
    const block = match[1];
    const key = block.match(/(?:^|\n)\s*key\s*=\s*["']([^"']+)["']/)?.[1];
    const mods = block.match(/(?:^|\n)\s*mods\s*=\s*["']([^"']+)["']/)?.[1];
    if (
      key !== 'Return' ||
      !mods
        ?.split('|')
        .map((modifier) => modifier.trim())
        .includes('Shift')
    ) {
      continue;
    }
    const chars = block.match(/(?:^|\n)\s*chars\s*=\s*["']([^"']*)["']/)?.[1];
    if (chars === '\\u001B\\r') return { status: 'configured' };
    return {
      status: 'unknown',
      detail: 'Alacritty already has a different Shift+Return binding.',
    };
  }
  return { status: 'not_configured' };
}

async function inspectAlacritty(): Promise<AlacrittyInspection> {
  const paths = getAlacrittyConfigPaths();
  for (const configPath of paths) {
    try {
      const content = await fs.readFile(configPath, 'utf8');
      return {
        ...inspectAlacrittyBinding(content),
        path: configPath,
        exists: true,
        content,
      };
    } catch (error) {
      if (!isNodeErrorWithCode(error, 'ENOENT')) {
        return {
          status: 'unknown',
          path: configPath,
          exists: false,
          content: '',
          detail: `Failed to read ${configPath}: ${String(error)}`,
        };
      }
    }
  }
  return {
    status: 'not_configured',
    path: paths[0],
    exists: false,
    content: '',
  };
}

// 【補足】Zed のキーマップは「{ context, bindings } の配列」。context が 'Terminal' の要素の
// bindings に 'shift-enter': ['terminal::SendText', ESC+CR] があれば設定済みとみなす。
function getZedConfigPath(): string {
  return path.join(homedir(), '.config', 'zed', 'keymap.json');
}

function isZedTerminalContext(value: unknown): value is Record<string, unknown> {
  return isRecord(value) && value['context'] === 'Terminal';
}

function isExactZedBinding(value: unknown): boolean {
  return (
    Array.isArray(value) &&
    value.length === 2 &&
    value[0] === 'terminal::SendText' &&
    value[1] === ALTERNATE_ENTER_SEQUENCE
  );
}

async function inspectZed(): Promise<ZedInspection> {
  const configPath = getZedConfigPath();
  let content: string;
  try {
    content = await fs.readFile(configPath, 'utf8');
  } catch (error) {
    if (isNodeErrorWithCode(error, 'ENOENT')) {
      return {
        status: 'not_configured',
        path: configPath,
        exists: false,
        content: '[]\n',
        keymap: [],
        terminalContextIndex: null,
      };
    }
    return {
      status: 'unknown',
      path: configPath,
      exists: false,
      content: '',
      keymap: [],
      terminalContextIndex: null,
      detail: `Failed to read ${configPath}: ${String(error)}`,
    };
  }

  const parsed = parseJsoncArray(content);
  if (!parsed.ok) {
    return {
      status: 'unknown',
      path: configPath,
      exists: true,
      content,
      keymap: [],
      terminalContextIndex: null,
      detail: `${parsed.error} File: ${configPath}`,
    };
  }

  // 【補足】最初に見つかった Terminal コンテキストの位置を記録しておき（`??=` は null/undefined の
  // ときだけ代入する演算子）、設定時にはそこへ shift-enter を追加する。無ければ新しい要素を末尾に足す。
  let terminalContextIndex: number | null = null;
  for (let index = 0; index < parsed.value.length; index++) {
    const item = parsed.value[index];
    if (!isZedTerminalContext(item)) continue;
    terminalContextIndex ??= index;
    const bindings = item['bindings'];
    if (bindings !== undefined && !isRecord(bindings)) {
      return {
        status: 'unknown',
        path: configPath,
        exists: true,
        content,
        keymap: parsed.value,
        terminalContextIndex,
        detail: `The Terminal bindings entry in ${configPath} is invalid.`,
      };
    }
    if (isRecord(bindings) && 'shift-enter' in bindings) {
      const exact = isExactZedBinding(bindings['shift-enter']);
      return {
        status: exact ? 'configured' : 'unknown',
        path: configPath,
        exists: true,
        content,
        keymap: parsed.value,
        terminalContextIndex,
        ...(exact
          ? {}
          : {
              detail: `Zed already has a different shift-enter binding in ${configPath}.`,
            }),
      };
    }
  }

  return {
    status: 'not_configured',
    path: configPath,
    exists: true,
    content,
    keymap: parsed.value,
    terminalContextIndex,
  };
}

// 【補足】外部コマンドを実行する。exec と違いシェルを介さない execFile を使うので、
// プロファイル名などに特殊文字が含まれてもシェルインジェクションにならない。
async function runCommand(command: string, args: readonly string[]) {
  return execFileAsync(command, [...args], { encoding: 'utf8' });
}

function getAppleTerminalPlistPath(): string {
  return path.join(
    homedir(),
    'Library',
    'Preferences',
    'com.apple.Terminal.plist',
  );
}

// 【補足】ターミナル.app の「デフォルト」と「起動時」のプロファイル名を `defaults read` で取得し、
// 重複を除いて返す（同じプロファイルなら 1 件）。両方に設定を適用するため。
async function getAppleTerminalProfiles(): Promise<string[]> {
  const [defaultProfile, startupProfile] = await Promise.all([
    runCommand('defaults', [
      'read',
      'com.apple.Terminal',
      'Default Window Settings',
    ]),
    runCommand('defaults', [
      'read',
      'com.apple.Terminal',
      'Startup Window Settings',
    ]),
  ]);
  const profiles = [defaultProfile.stdout.trim(), startupProfile.stdout.trim()];
  if (profiles.some((profile) => !profile)) {
    throw new Error('Could not read the Terminal.app default profiles.');
  }
  return [...new Set(profiles)];
}

// 【補足】PlistBuddy のキーパス（:'Window Settings':'<プロファイル名>':項目）を組み立てる。
// プロファイル名に ' が含まれてもパスが壊れないようエスケープする。
function escapePlistBuddySegment(segment: string): string {
  return segment.replaceAll("'", "\\'");
}

function getOptionAsMetaPlistKey(profile: string): string {
  return `:'Window Settings':'${escapePlistBuddySegment(profile)}':useOptionAsMetaKey`;
}

function getAudibleBellPlistKey(profile: string): string {
  return `:'Window Settings':'${escapePlistBuddySegment(profile)}':Bell`;
}

async function getMacOSMajorVersion(): Promise<number | null> {
  try {
    const result = await runCommand('sw_vers', ['-productVersion']);
    const major = Number.parseInt(result.stdout.trim().split('.')[0] ?? '', 10);
    return Number.isFinite(major) ? major : null;
  } catch {
    return null;
  }
}

async function isAppleProfileOptionAsMeta(profile: string): Promise<boolean> {
  try {
    const result = await runCommand('/usr/libexec/PlistBuddy', [
      '-c',
      `Print ${getOptionAsMetaPlistKey(profile)}`,
      getAppleTerminalPlistPath(),
    ]);
    const value = result.stdout.trim().toLowerCase();
    if (['true', '1', 'yes'].includes(value)) return true;
    if (['false', '0', 'no'].includes(value)) return false;
    throw new Error(
      `Unexpected useOptionAsMetaKey value for Terminal.app profile "${profile}": ${result.stdout}`,
    );
  } catch (error) {
    if (isMissingPlistEntryError(error)) return false;
    throw error;
  }
}

async function isAppleProfileAudibleBellDisabled(
  profile: string,
): Promise<boolean> {
  try {
    const result = await runCommand('/usr/libexec/PlistBuddy', [
      '-c',
      `Print ${getAudibleBellPlistKey(profile)}`,
      getAppleTerminalPlistPath(),
    ]);
    const value = result.stdout.trim().toLowerCase();
    if (['false', '0', 'no'].includes(value)) return true;
    if (['true', '1', 'yes'].includes(value)) return false;
    throw new Error(
      `Unexpected Bell value for Terminal.app profile "${profile}": ${result.stdout}`,
    );
  } catch (error) {
    if (isMissingPlistEntryError(error)) return false;
    throw error;
  }
}

// 【補足】ターミナル.app の設定状況を評価する。確認する項目は 2 つ:
// 1. 「Option キーをメタキーとして使用」: macOS 26 以前（メジャー版 < 27）のみ必要。
//    有効にすると Option+Enter が ESC+CR を送り、改行入力として使える。
//    【推測】27 以降は OS 側で Shift+Return を区別できるため不要と判断している。
// 2. ベル音（Bell）の無効化: スクリーンリーダー利用時は音を手がかりにするため変更しない。
// 対象プロファイルすべてで条件を満たせば configured。Promise.all で並行に問い合わせる。
async function inspectAppleTerminal(
  options: TerminalSetupOptions,
): Promise<TerminalSetupAssessment> {
  try {
    const profiles = await getAppleTerminalProfiles();
    const macOSMajorVersion = await getMacOSMajorVersion();
    const optionAsMetaRequired = (macOSMajorVersion ?? 0) < 27;
    const [optionAsMetaConfigured, audibleBellDisabled] = await Promise.all([
      optionAsMetaRequired
        ? Promise.all(profiles.map(isAppleProfileOptionAsMeta)).then((values) =>
            values.every(Boolean),
          )
        : Promise.resolve(true),
      options.screenReader
        ? Promise.resolve(true)
        : Promise.all(profiles.map(isAppleProfileAudibleBellDisabled)).then(
            (values) => values.every(Boolean),
          ),
    ]);
    const configured = optionAsMetaConfigured && audibleBellDisabled;
    return {
      route: 'apple-terminal',
      terminal: 'apple-terminal',
      terminalName: 'Terminal.app',
      configurationStatus: configured ? 'configured' : 'not_configured',
      canConfigure: true,
      message: configured
        ? 'No Terminal.app changes needed.'
        : 'Terminal.app can enable the recommended terminal settings.',
    };
  } catch (error) {
    return {
      route: 'apple-terminal',
      terminal: 'apple-terminal',
      terminalName: 'Terminal.app',
      configurationStatus: 'unknown',
      canConfigure: true,
      message: 'Could not inspect Terminal.app preferences.',
      detail: String(error),
    };
  }
}

function nativeAssessment(
  terminal: DetectedTerminal | null,
  terminalName: string,
): TerminalSetupAssessment {
  return {
    route: 'native',
    terminal,
    terminalName,
    configurationStatus: 'configured',
    canConfigure: false,
    message: `${terminalName} supports modified Enter keys without additional configuration.`,
  };
}

// 【補足】端末設定の評価の入口。分岐の順序:
// 1. tmux / screen / SSH 内 → 'remote'（ローカル端末の設定ファイルに触れないため対象外）
// 2. macOS ターミナル.app → plist を調べる
// 3. 端末が修飾付き Enter を既に区別できる、または対応済み端末として既知 → 'native'（設定不要）
// 4. VS Code 系 / Alacritty / Zed → 各設定ファイルを調べる
// 5. それ以外 → 'unknown'（Ctrl+J かバックスラッシュ + Enter で改行するよう案内）
// 呼び出し元: terminalSetup()、shouldPromptForTerminalSetup()、useTerminalSetupPrompt()。
export async function assessTerminalSetup(
  options: TerminalSetupOptions = {},
): Promise<TerminalSetupAssessment> {
  if (isTmux() || isGnuScreen() || isSSH()) {
    return {
      route: 'remote',
      terminal: null,
      terminalName: isSSH() ? 'the remote session' : 'the terminal multiplexer',
      configurationStatus: 'unknown',
      canConfigure: false,
      message:
        'Terminal setup must be run directly in the local terminal, outside tmux, screen, or SSH.',
    };
  }

  const terminal = await detectTerminal();
  if (
    terminal === 'apple-terminal' &&
    os.platform() === 'darwin' &&
    isAppleTerminal()
  ) {
    return inspectAppleTerminal(options);
  }

  if (terminalCapabilityManager.canDistinguishModifiedEnter()) {
    const name =
      terminal && terminal in NATIVE_TERMINAL_NAMES
        ? NATIVE_TERMINAL_NAMES[terminal as NativeTerminal]
        : terminalCapabilityManager.getTerminalName() || 'This terminal';
    return nativeAssessment(terminal, name);
  }

  if (terminal && terminal in NATIVE_TERMINAL_NAMES) {
    return nativeAssessment(
      terminal,
      NATIVE_TERMINAL_NAMES[terminal as NativeTerminal],
    );
  }

  const vscodeData = getVSCodeTerminalData(terminal);
  if (vscodeData) {
    const inspection = await inspectVSCodeStyle(
      vscodeData.terminalName,
      vscodeData.appName,
    );
    return {
      route: 'vscode-style',
      terminal,
      terminalName: vscodeData.terminalName,
      configurationStatus: inspection.status,
      canConfigure: true,
      message:
        inspection.status === 'configured'
          ? `${vscodeData.terminalName} terminal keybindings are already configured.`
          : `${vscodeData.terminalName} can install recommended terminal keybindings for multiline input and Undo/Redo.`,
      detail: inspection.detail,
    };
  }

  if (terminal === 'alacritty') {
    const inspection = await inspectAlacritty();
    return {
      route: 'alacritty',
      terminal,
      terminalName: 'Alacritty',
      configurationStatus: inspection.status,
      canConfigure: true,
      message:
        inspection.status === 'configured'
          ? 'Alacritty Shift+Enter is already configured.'
          : 'Alacritty can install a Shift+Enter keybinding for multiline input.',
      detail: inspection.detail,
    };
  }

  if (terminal === 'zed') {
    const inspection = await inspectZed();
    return {
      route: 'zed',
      terminal,
      terminalName: 'Zed',
      configurationStatus: inspection.status,
      canConfigure: true,
      message:
        inspection.status === 'configured'
          ? 'Zed Shift+Enter is already configured.'
          : 'Zed can install a Shift+Enter keybinding for multiline input.',
      detail: inspection.detail,
    };
  }

  return {
    route: 'unknown',
    terminal,
    terminalName: terminalCapabilityManager.getTerminalName() || 'this terminal',
    configurationStatus: 'unknown',
    canConfigure: false,
    message:
      'Automatic terminal setup is not available here. Use Ctrl+J or backslash followed by Enter to insert a newline.',
  };
}

// 【補足】評価結果を永続状態（persistentState。ユーザーごとの小さな状態ファイル）へ反映する。
// 保存したフラグ（optionAsMetaKeyInstalled / shiftEnterKeyBindingInstalled）は、
// キー入力処理側で Shift+Enter 等の案内表示を切り替えるのに使われる【推測】。判定不能なら何もしない。
function syncInstalledState(assessment: TerminalSetupAssessment): void {
  if (assessment.configurationStatus === 'unknown') return;
  const configured = assessment.configurationStatus === 'configured';
  if (assessment.route === 'apple-terminal') {
    persistentState.set('optionAsMetaKeyInstalled', configured);
  } else if (
    assessment.route === 'vscode-style' ||
    assessment.route === 'alacritty' ||
    assessment.route === 'zed'
  ) {
    persistentState.set('shiftEnterKeyBindingInstalled', configured);
  }
}

async function configureVSCodeStyle(
  terminalName: string,
  appName: string,
): Promise<TerminalSetupResult> {
  const inspection = await inspectVSCodeStyle(terminalName, appName);
  if (inspection.status === 'unknown') {
    return {
      success: false,
      message:
        inspection.detail || `Could not inspect ${terminalName} keybindings.`,
    };
  }

  // 【補足】目標の割り当てを 1 つずつ分類する:
  // - 既に同じものがある → 何もしない
  // - 旧版が入れた割り当て（SUPERSEDED）がある → その位置で置き換え（replacements）
  // - 同じキーに別の割り当てがある → ユーザー設定を尊重して見送り（skipped）
  // - どれでもない → 末尾に追加（additions）
  const skipped: string[] = [];
  const additions: Keybinding[] = [];
  const replacements: Array<{ index: number; binding: Keybinding }> = [];
  for (const target of VSCODE_TARGET_BINDINGS) {
    if (inspection.keybindings.some((value) => isOurBinding(value, target))) {
      continue;
    }
    const supersededIndex = inspection.keybindings.findIndex((value) =>
      VSCODE_SUPERSEDED_BINDINGS.some(
        (superseded) =>
          superseded.key === target.key && isOurBinding(value, superseded),
      ),
    );
    if (supersededIndex !== -1) {
      replacements.push({ index: supersededIndex, binding: target });
      continue;
    }
    const conflict = inspection.keybindings.some(
      (value) => isKeybinding(value) && value.key === target.key,
    );
    if (conflict) skipped.push(target.key || 'unknown');
    else additions.push(target);
  }

  if (additions.length === 0 && replacements.length === 0) {
    return {
      success: true,
      message: `${terminalName} Shift+Enter is configured.${
        skipped.length > 0
          ? ` Existing bindings were left unchanged: ${skipped.join(', ')}.`
          : ''
      }\nFile: ${inspection.path}`,
    };
  }

  let backupPath: string | undefined;
  try {
    await fs.mkdir(path.dirname(inspection.path), { recursive: true });
    if (inspection.exists) backupPath = await backupFile(inspection.path);
  } catch (error) {
    return {
      success: false,
      message: `Could not back up ${terminalName} keybindings. No changes were made.\nFile: ${inspection.path}\nError: ${String(error)}`,
    };
  }

  // Replace in place first: it keeps the array length, so the append
  // offset below stays valid.
  // 先に同じ位置で置き換える。
  // 配列の長さを変えず、この後の追記位置を有効に保つため。
  let nextContent = inspection.content;
  const formattingOptions = getFormattingOptions(inspection.content);
  for (const { index, binding } of replacements) {
    nextContent = applyEdits(
      nextContent,
      modify(nextContent, [index], binding, { formattingOptions }),
    );
  }
  nextContent = appendJsoncArrayValues(
    nextContent,
    inspection.keybindings.length,
    additions,
  );
  const configuredKeys = [
    ...replacements.map(({ binding }) => binding.key),
    ...additions.map((binding) => binding.key),
  ];
  try {
    await fs.writeFile(inspection.path, nextContent, 'utf8');
    return {
      success: true,
      message: `Configured ${configuredKeys.join(', ')} in ${terminalName}.${
        skipped.length > 0
          ? ` Existing bindings were left unchanged: ${skipped.join(', ')}.`
          : ''
      }\nFile: ${inspection.path}`,
    };
  } catch (error) {
    return {
      success: false,
      message: `Failed to write ${terminalName} keybindings.\nFile: ${inspection.path}${
        backupPath ? `\nBackup: ${backupPath}` : ''
      }\nError: ${String(error)}`,
    };
  }
}

// 【補足】macOS は設定値を cfprefsd プロセスがキャッシュしているため、plist を直接書き換えた後に
// cfprefsd を終了させてキャッシュを捨てさせる（自動で再起動する）。失敗してもデバッグログのみ。
async function refreshApplePreferences(): Promise<void> {
  try {
    await runCommand('killall', ['cfprefsd']);
  } catch (error) {
    runLogger.debug('Could not refresh Terminal.app preference cache:', error);
  }
}

async function restoreApplePreferences(backupPath: string): Promise<boolean> {
  try {
    await runCommand('defaults', ['import', 'com.apple.Terminal', backupPath]);
    await refreshApplePreferences();
    return true;
  } catch (error) {
    runLogger.warn('Failed to restore Terminal.app preferences:', error);
    return false;
  }
}

// 【補足】PlistBuddy の Add は項目が既にあると失敗するので、その場合は Set で上書きする
// （「無ければ追加、あれば更新」の upsert）。
async function setAppleTerminalBoolean(
  plistPath: string,
  key: string,
  value: boolean,
): Promise<void> {
  try {
    await runCommand('/usr/libexec/PlistBuddy', [
      '-c',
      `Add ${key} bool ${value}`,
      plistPath,
    ]);
  } catch {
    await runCommand('/usr/libexec/PlistBuddy', [
      '-c',
      `Set ${key} ${value}`,
      plistPath,
    ]);
  }
}

// 【補足】ターミナル.app の設定を書き換える。手順:
// 1. 変更が不要なら何もせず成功を返す
// 2. `defaults export` で設定全体をバックアップし、ファイルが出来たことを確認する
// 3. 各プロファイルに Option をメタキーに／ベル音オフを設定し、cfprefsd を再起動
// 4. 途中で失敗したらバックアップから `defaults import` で復元を試み、
//    復元も失敗したら手動で復元するためのコマンドを案内する
// ターミナル.app の再起動が必要なため restartNotice を付けて返す。
async function configureAppleTerminal(
  options: TerminalSetupOptions,
): Promise<TerminalSetupResult> {
  const macOSMajorVersion = await getMacOSMajorVersion();
  const optionAsMetaRequired = (macOSMajorVersion ?? 0) < 27;
  const audibleBellChangeRequired = !options.screenReader;

  if (!optionAsMetaRequired && !audibleBellChangeRequired) {
    return {
      success: true,
      message:
        'No Terminal.app changes needed.\nShift+Return already enters a newline on this macOS version, and screen-reader mode leaves the audible bell setting unchanged.',
    };
  }

  const plistPath = getAppleTerminalPlistPath();
  const backupPath = `${plistPath}.${randomBytes(4).toString('hex')}.bak`;
  try {
    await runCommand('defaults', [
      'export',
      'com.apple.Terminal',
      backupPath,
    ]);
    await fs.stat(backupPath);
  } catch (error) {
    return {
      success: false,
      message: `Could not back up Terminal.app preferences. No changes were made.\nBackup: ${backupPath}\nError: ${String(error)}`,
    };
  }

  try {
    const profiles = await getAppleTerminalProfiles();
    for (const profile of profiles) {
      if (optionAsMetaRequired) {
        await setAppleTerminalBoolean(
          plistPath,
          getOptionAsMetaPlistKey(profile),
          true,
        );
      }
      if (audibleBellChangeRequired) {
        await setAppleTerminalBoolean(
          plistPath,
          getAudibleBellPlistKey(profile),
          false,
        );
      }
    }
    await refreshApplePreferences();
    const changes = [
      ...(optionAsMetaRequired
        ? ['- Enabled "Use Option as Meta key"']
        : []),
      ...(audibleBellChangeRequired
        ? ['- Disabled the audible bell']
        : [
            '- Left the audible bell setting unchanged (screen-reader mode uses it)',
          ]),
    ];
    return {
      success: true,
      message: [
        'Configured Terminal.app settings:',
        ...changes,
        ...(isNativeModifierDetectionAvailable()
          ? ['Shift+Return will now enter a newline.']
          : [
              'Ctrl+J or backslash followed by Return enters a newline; native Shift+Return detection is unavailable.',
            ]),
        'Option+Enter will now enter a newline.',
      ].join('\n'),
      restartNotice:
        'You must restart Terminal.app for the changes to take effect.',
    };
  } catch (error) {
    const restored = await restoreApplePreferences(backupPath);
    return {
      success: false,
      message: restored
        ? `Failed to configure Terminal.app. Preferences were restored from backup.\nError: ${String(error)}`
        : `Failed to configure Terminal.app and automatic restore failed.\nRun: defaults import com.apple.Terminal ${backupPath}\nError: ${String(error)}`,
    };
  }
}

async function configureAlacritty(): Promise<TerminalSetupResult> {
  const inspection = await inspectAlacritty();
  if (inspection.status === 'configured') {
    return {
      success: true,
      message: `Alacritty Shift+Enter is already configured.\nFile: ${inspection.path}`,
    };
  }
  if (inspection.status === 'unknown') {
    return {
      success: false,
      message: inspection.detail || 'Could not inspect the Alacritty config.',
    };
  }

  let backupPath: string | undefined;
  try {
    await fs.mkdir(path.dirname(inspection.path), { recursive: true });
    if (inspection.exists) backupPath = await backupFile(inspection.path);
  } catch (error) {
    return {
      success: false,
      message: `Could not back up the Alacritty config. No changes were made.\nFile: ${inspection.path}\nError: ${String(error)}`,
    };
  }

  // 【補足】既存の内容の後に空行を 1 行挟んで TOML のブロックを追記する。
  // TOML 文字列内の "\u001B\r" は Alacritty が ESC + CR として解釈する。
  let content = inspection.content;
  if (content && !content.endsWith('\n')) content += '\n';
  if (content) content += '\n';
  content +=
    '[[keyboard.bindings]]\n' +
    'key = "Return"\n' +
    'mods = "Shift"\n' +
    'chars = "\\u001B\\r"\n';
  try {
    await fs.writeFile(inspection.path, content, 'utf8');
    return {
      success: true,
      message: `Installed the Alacritty Shift+Enter keybinding.\nFile: ${inspection.path}`,
      restartNotice:
        'You may need to restart Alacritty for the changes to take effect.',
    };
  } catch (error) {
    return {
      success: false,
      message: `Failed to write the Alacritty config.\nFile: ${inspection.path}${
        backupPath ? `\nBackup: ${backupPath}` : ''
      }\nError: ${String(error)}`,
    };
  }
}

async function configureZed(): Promise<TerminalSetupResult> {
  const inspection = await inspectZed();
  if (inspection.status === 'configured') {
    return {
      success: true,
      message: `Zed Shift+Enter is already configured.\nFile: ${inspection.path}`,
    };
  }
  if (inspection.status === 'unknown') {
    return {
      success: false,
      message: inspection.detail || 'Could not inspect the Zed keymap.',
    };
  }

  let backupPath: string | undefined;
  try {
    await fs.mkdir(path.dirname(inspection.path), { recursive: true });
    if (inspection.exists) backupPath = await backupFile(inspection.path);
  } catch (error) {
    return {
      success: false,
      message: `Could not back up the Zed keymap. No changes were made.\nFile: ${inspection.path}\nError: ${String(error)}`,
    };
  }

  // 【補足】既存の Terminal コンテキストがあれば、その bindings に shift-enter を追加する
  // （JSON パス [index, 'bindings', 'shift-enter'] を指定して modify）。無ければ
  // { context: 'Terminal', bindings: {...} } を配列末尾に追加する。
  const formattingOptions = getFormattingOptions(inspection.content);
  const nextContent =
    inspection.terminalContextIndex !== null
      ? applyEdits(
          inspection.content,
          modify(
            inspection.content,
            [inspection.terminalContextIndex, 'bindings', 'shift-enter'],
            ['terminal::SendText', ALTERNATE_ENTER_SEQUENCE],
            { formattingOptions },
          ),
        )
      : appendJsoncArrayValues(
          inspection.content,
          inspection.keymap.length,
          [
            {
              context: 'Terminal',
              bindings: {
                'shift-enter': ['terminal::SendText', ALTERNATE_ENTER_SEQUENCE],
              },
            },
          ],
        );

  try {
    await fs.writeFile(inspection.path, nextContent, 'utf8');
    return {
      success: true,
      message: `Installed the Zed Shift+Enter keybinding.\nFile: ${inspection.path}`,
    };
  } catch (error) {
    return {
      success: false,
      message: `Failed to write the Zed keymap.\nFile: ${inspection.path}${
        backupPath ? `\nBackup: ${backupPath}` : ''
      }\nError: ${String(error)}`,
    };
  }
}

// 【補足】`/terminal-setup` の本体（ui/commands/terminalSetupCommand.ts から呼ばれる）。
// 1. 現状を評価し、永続状態を同期する
// 2. 設定済み（VS Code 系とターミナル.app 以外）なら何もせず成功。VS Code 系は Undo/Redo 等の
//    追加割り当てがあり得るため、ターミナル.app は評価が粗いため、設定済みでも設定処理を通す【推測】
// 3. 判定不能なら理由を返す（remote / unknown は「失敗」ではなく案内なので success: true）
// 4. 端末ごとの configure*() を実行し、成功したら設定済みとして永続状態を更新する
export async function terminalSetup(
  options: TerminalSetupOptions = {},
): Promise<TerminalSetupResult> {
  const assessment = await assessTerminalSetup(options);
  syncInstalledState(assessment);

  if (
    assessment.configurationStatus === 'configured' &&
    assessment.route !== 'vscode-style' &&
    assessment.route !== 'apple-terminal'
  ) {
    return { success: true, message: assessment.message };
  }
  if (
    assessment.configurationStatus === 'unknown' &&
    assessment.route !== 'apple-terminal'
  ) {
    return {
      success: assessment.route === 'remote' || assessment.route === 'unknown',
      message: assessment.detail
        ? `${assessment.message}\n${assessment.detail}`
        : assessment.message,
    };
  }

  let result: TerminalSetupResult;
  if (assessment.route === 'apple-terminal') {
    result = await configureAppleTerminal(options);
  } else if (assessment.route === 'vscode-style') {
    const terminalData = getVSCodeTerminalData(assessment.terminal);
    result = terminalData
      ? await configureVSCodeStyle(
          terminalData.terminalName,
          terminalData.appName,
        )
      : { success: false, message: 'Could not resolve terminal metadata.' };
  } else if (assessment.route === 'alacritty') {
    result = await configureAlacritty();
  } else if (assessment.route === 'zed') {
    result = await configureZed();
  } else {
    result = { success: true, message: assessment.message };
  }

  if (result.success) {
    syncInstalledState({
      ...assessment,
      configurationStatus: 'configured',
    });
  }
  return result;
}

function getConsentMessage(
  assessment: TerminalSetupAssessment,
  options: TerminalSetupOptions,
): string {
  if (assessment.route === 'apple-terminal') {
    return `Use ${BRAND_CLI_NAME}'s terminal setup?\n\nFor the optimal coding experience, enable the recommended settings for your terminal: ${
      options.screenReader
        ? 'Option+Enter for newlines'
        : 'Option+Enter for newlines and no audible bell'
    }`;
  }
  if (assessment.route === 'vscode-style') {
    return `${BRAND_CLI_NAME} can configure multiline input and Undo/Redo terminal shortcuts in ${assessment.terminalName}. Configure them now?`;
  }
  return `${BRAND_CLI_NAME} can configure Shift+Enter in ${assessment.terminalName}. Configure it now?`;
}

// 【補足】確認ダイアログを表示し、ユーザーの回答を Promise<boolean> で返す。
// コールバック式の UI（onConfirm/onCancel）を Promise に包み、await で回答を待てるようにしている。
// setConfirmationRequest(null) でダイアログを閉じてから resolve する。
function requestTerminalSetupConsent(
  prompt: string,
  setConfirmationRequest: (value: ConfirmationRequest | null) => void,
): Promise<boolean> {
  return new Promise<boolean>((resolve) => {
    const close = (confirmed: boolean) => {
      setConfirmationRequest(null);
      resolve(confirmed);
    };
    setConfirmationRequest({
      prompt,
      confirmLabel: 'Yes, use recommended settings',
      cancelLabel: 'No, maybe later',
      hideTitle: true,
      onConfirm: close,
      onCancel: () => close(false),
    });
  });
}

// 【補足】自動設定が可能で未設定のときだけ、画面に出すヒント文（/terminal-setup の案内）を返す。
function getTerminalSetupTip(
  assessment: TerminalSetupAssessment | null,
): string | undefined {
  if (
    !assessment ||
    !assessment.canConfigure ||
    assessment.configurationStatus !== 'not_configured'
  ) {
    return undefined;
  }
  return assessment.route === 'apple-terminal'
    ? 'Run /terminal-setup to enable convenient terminal integration like Option + Enter for new line and more'
    : 'Run /terminal-setup to enable recommended terminal shortcuts';
}

export function formatTerminalSetupResultMessage(
  result: TerminalSetupResult,
): string {
  return result.restartNotice
    ? `${result.message}\n\n${result.restartNotice}`
    : result.message;
}

// 【補足】自動設定を勧めるべき状態（設定可能かつ未設定）かを返す。
export async function shouldPromptForTerminalSetup(): Promise<boolean> {
  const assessment = await assessTerminalSetup();
  return (
    assessment.canConfigure &&
    assessment.configurationStatus === 'not_configured'
  );
}

interface UseTerminalSetupPromptParams {
  addConfirmUpdateExtensionRequest: (
    request: ConfirmationRequest | null,
  ) => void;
  addItem: AddItemFn;
  screenReader?: boolean;
}

export interface UseTerminalSetupPromptResult {
  assessment: TerminalSetupAssessment | null;
  terminalSetupTip?: string;
}

// 【補足】ui/AppContainer.tsx から使う React フック。マウント時に一度、端末設定を評価し、
// 自動設定が可能で未設定かつ過去に一度も聞いていなければ確認ダイアログを出す。
// 承認されたら terminalSetup() を実行し、結果を履歴に info/error として表示する。
// 「一度聞いた」フラグ（terminalSetupPromptShown）は回答前に保存するので、断っても再度は聞かない。
// 戻り値の assessment と terminalSetupTip はステータス表示などで使われる。
export function useTerminalSetupPrompt({
  addConfirmUpdateExtensionRequest,
  addItem,
  screenReader = false,
}: UseTerminalSetupPromptParams): UseTerminalSetupPromptResult {
  const [assessment, setAssessment] =
    useState<TerminalSetupAssessment | null>(null);

  useEffect(() => {
    // 【補足】cancelled はアンマウント（または依存値の変化による再実行）後に、
    // 非同期処理の続きで状態更新やダイアログ表示をしないためのフラグ。
    // useEffect のコールバック自体は async にできないため、中で async の即時実行関数を呼んでいる。
    let cancelled = false;

    // eslint-disable-next-line @typescript-eslint/no-floating-promises
    (async () => {
      const options = { screenReader };
      const nextAssessment = await assessTerminalSetup(options);
      if (cancelled) return;
      syncInstalledState(nextAssessment);
      setAssessment(nextAssessment);

      const hasBeenPrompted = persistentState.get('terminalSetupPromptShown');
      if (
        hasBeenPrompted ||
        !nextAssessment.canConfigure ||
        nextAssessment.configurationStatus !== 'not_configured'
      ) {
        return;
      }

      persistentState.set('terminalSetupPromptShown', true);
      const confirmed = await requestTerminalSetupConsent(
        getConsentMessage(nextAssessment, options),
        addConfirmUpdateExtensionRequest,
      );
      if (!confirmed || cancelled) return;

      const result = await terminalSetup(options);
      if (cancelled) return;
      if (result.success) {
        setAssessment({
          ...nextAssessment,
          configurationStatus: 'configured',
        });
      }
      addItem(
        {
          type: result.success ? 'info' : 'error',
          text: formatTerminalSetupResultMessage(result),
        },
        Date.now(),
      );
    })();

    return () => {
      cancelled = true;
    };
  }, [addConfirmUpdateExtensionRequest, addItem, screenReader]);

  return {
    assessment,
    terminalSetupTip: getTerminalSetupTip(assessment),
  };
}
