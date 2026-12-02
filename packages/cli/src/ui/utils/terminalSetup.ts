/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Terminal setup utility for configuring Shift+Enter and Ctrl+Enter support.
 *
 * This module provides automatic detection and configuration of various terminal
 * emulators to support multiline input through modified Enter keys.
 *
 * Supported terminals:
 * - VS Code: Configures keybindings.json to send \\\r\n
 * - Cursor: Configures keybindings.json to send \\\r\n (VS Code fork)
 * - Windsurf: Configures keybindings.json to send \\\r\n (VS Code fork)
 *
 * For VS Code and its forks:
 * - Shift+Enter: Sends \\\r\n (backslash followed by CRLF)
 * - Ctrl+Enter: Sends \\\r\n (backslash followed by CRLF)
 *
 * The module will not modify existing shift+enter or ctrl+enter keybindings
 * to avoid conflicts with user customizations.
 *
 * 日本語
 * Shift+Enter と Ctrl+Enter を使えるようにターミナルを設定するユーティリティ。
 *
 * このモジュールは各種ターミナルエミュレーターを自動検出し、修飾キー付きの Enter で
 * 複数行入力ができるよう設定する。
 *
 * 対応ターミナル:
 * - VS Code: keybindings.json を設定し \\\r\n を送らせる
 * - Cursor: keybindings.json を設定し \\\r\n を送らせる（VS Code のフォーク）
 * - Windsurf: keybindings.json を設定し \\\r\n を送らせる（VS Code のフォーク）
 *
 * VS Code とそのフォークでは:
 * - Shift+Enter: \\\r\n（バックスラッシュの後に CRLF）を送る
 * - Ctrl+Enter: \\\r\n（バックスラッシュの後に CRLF）を送る
 *
 * ユーザーのカスタマイズとの衝突を避けるため、既存の shift+enter / ctrl+enter の
 * キーバインドは変更しない。
 *
 * 【注意: 実装との差異】上の対応ターミナル一覧には Trae が無いが、実装では Trae
 * （TERM_PRODUCT または親プロセス名で検出）にも対応している。
 * 【補足】このファイルの役割: `/terminal-setup` コマンド
 * （packages/cli/src/ui/commands/terminalSetupCommand.ts）の実処理 terminalSetup() を提供する。
 * エディタ内蔵ターミナルでは Shift+Enter が通常の Enter と区別できないため、キーバインドで
 * 「バックスラッシュ＋改行」（platformConstants.ts の VSCODE_SHIFT_ENTER_SEQUENCE）を送らせ、
 * 入力欄側でそれを改行挿入として解釈させる。ユーザーの設定ファイルを書き換えるので、
 * 書き換え前にバックアップを取り、既存のキーバインドがあれば何もしない。
 */

import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { exec } from 'node:child_process';
import { promisify } from 'node:util';
import { isKittyProtocolEnabled } from './kittyProtocolDetector.js';
import { VSCODE_SHIFT_ENTER_SEQUENCE } from './platformConstants.js';
import { t } from '../../i18n/index.js';
import { createDebugLogger } from '@qwen-code/qwen-code-core';

const debugLogger = createDebugLogger('TERMINAL_SETUP');

// 【補足】promisify はコールバック形式の exec を Promise を返す関数に変換する（await で使える）。
const execAsync = promisify(exec);

/**
 * Removes single-line JSON comments (// ...) from a string to allow parsing
 * VS Code style JSON files that may contain comments.
 *
 * 日本語
 * コメントを含み得る VS Code 形式の JSON ファイルをパースできるよう、文字列から
 * 1 行コメント（// ...）を取り除く。
 * 【補足】行頭（空白の後）から始まるコメント行だけを消す。行末コメントやブロックコメント、
 * 末尾カンマは扱わないので、それらを含むファイルはパースに失敗し、手動修正を促す。
 */
function stripJsonComments(content: string): string {
  // Remove single-line comments (// ...)
  // 1 行コメント（// ...）を取り除く。
  return content.replace(/^\s*\/\/.*$/gm, '');
}

// 【補足】設定結果。message はユーザーに表示する文言（i18n 済み）、requiresRestart は
// エディタ/ターミナルの再起動が必要かどうか。
export interface TerminalSetupResult {
  success: boolean;
  message: string;
  requiresRestart?: boolean;
}

// 【補足】対応ターミナルの文字列リテラルのユニオン型（Java の enum に近いが、実体はただの文字列）。
type SupportedTerminal = 'vscode' | 'cursor' | 'windsurf' | 'trae';

// Terminal detection
// ターミナルの検出。
// 【補足】環境変数 → 親プロセス名の順に調べ、判定できなければ null を返す。
async function detectTerminal(): Promise<SupportedTerminal | null> {
  const termProgram = process.env['TERM_PROGRAM'];

  // Check VS Code and its forks - check forks first to avoid false positives
  // Check for Cursor-specific indicators
  // VS Code とそのフォークを確認する。誤判定を避けるためフォークを先に確認する
  // （フォークも VS Code と同じ環境変数を設定するため）。
  // Cursor 固有の目印を確認する。
  if (
    process.env['CURSOR_TRACE_ID'] ||
    process.env['VSCODE_GIT_ASKPASS_MAIN']?.toLowerCase().includes('cursor')
  ) {
    return 'cursor';
  }
  // Check for Windsurf-specific indicators
  // Windsurf 固有の目印を確認する。
  if (
    process.env['VSCODE_GIT_ASKPASS_MAIN']?.toLowerCase().includes('windsurf')
  ) {
    return 'windsurf';
  }

  if (process.env['TERM_PRODUCT']?.toLowerCase().includes('trae')) {
    return 'trae';
  }

  // Check VS Code last since forks may also set VSCODE env vars
  // フォークも VSCODE 系の環境変数を設定し得るので、VS Code は最後に確認する。
  if (termProgram === 'vscode' || process.env['VSCODE_GIT_IPC_HANDLE']) {
    return 'vscode';
  }

  // Check parent process name
  // 親プロセス名を確認する。
  // 【補足】Windows 以外では `ps` で親プロセス（$PPID）のコマンド名を取得して判定する。
  if (os.platform() !== 'win32') {
    try {
      const { stdout } = await execAsync('ps -o comm= -p $PPID');
      const parentName = stdout.trim();

      // Check forks before VS Code to avoid false positives
      // 誤判定を避けるため、VS Code より先にフォークを確認する。
      if (parentName.includes('windsurf') || parentName.includes('Windsurf'))
        return 'windsurf';
      if (parentName.includes('cursor') || parentName.includes('Cursor'))
        return 'cursor';
      if (parentName.includes('code') || parentName.includes('Code'))
        return 'vscode';
      if (parentName.includes('trae') || parentName.includes('Trae'))
        return 'trae';
    } catch (error) {
      // Continue detection even if process check fails
      // プロセスの確認に失敗しても検出処理を続ける（最終的に null を返す）。
      debugLogger.debug('Parent process detection failed:', error);
    }
  }

  return null;
}

// Backup file helper
// ファイルをバックアップするヘルパー。
// 【補足】`<元ファイル>.backup.<ISO 時刻（: と . を - に置換）>` としてコピーする。
async function backupFile(filePath: string): Promise<void> {
  try {
    const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
    const backupPath = `${filePath}.backup.${timestamp}`;
    await fs.copyFile(filePath, backupPath);
  } catch (error) {
    // Log backup errors but continue with operation
    // バックアップのエラーはログに残すが、処理は続行する。
    debugLogger.warn(`Failed to create backup of ${filePath}:`, error);
  }
}

// Helper function to get VS Code-style config directory
// VS Code 形式のユーザー設定ディレクトリを取得するヘルパー。
// 【補足】macOS: ~/Library/Application Support/<App>/User、Windows: %APPDATA%\<App>\User
// （APPDATA 未設定なら null）、Linux 等: ~/.config/<App>/User。
function getVSCodeStyleConfigDir(appName: string): string | null {
  const platform = os.platform();

  if (platform === 'darwin') {
    return path.join(
      os.homedir(),
      'Library',
      'Application Support',
      appName,
      'User',
    );
  } else if (platform === 'win32') {
    if (!process.env['APPDATA']) {
      return null;
    }
    return path.join(process.env['APPDATA'], appName, 'User');
  } else {
    return path.join(os.homedir(), '.config', appName, 'User');
  }
}

// Generic VS Code-style terminal configuration
// VS Code 形式のターミナルに共通の設定処理。
// 【補足】手順:
// 1. 設定ディレクトリを作成（recursive: true で既存でもエラーにしない）
// 2. keybindings.json があればバックアップしてから読み、コメント行を除いてパース。
//    配列でない/パース失敗なら、手動修正を促すメッセージで失敗を返す
// 3. shift+enter / ctrl+enter のキーバインドが既にあれば、衝突回避のため何もせず失敗を返す
// 4. 無ければ両方を先頭に追加して書き込み、再起動が必要として成功を返す
async function configureVSCodeStyle(
  terminalName: string,
  appName: string,
): Promise<TerminalSetupResult> {
  const configDir = getVSCodeStyleConfigDir(appName);

  if (!configDir) {
    return {
      success: false,
      message: t(
        'Could not determine {{terminalName}} config path on Windows: APPDATA environment variable is not set.',
        { terminalName },
      ),
    };
  }

  const keybindingsFile = path.join(configDir, 'keybindings.json');

  try {
    await fs.mkdir(configDir, { recursive: true });

    let keybindings: unknown[] = [];
    try {
      const content = await fs.readFile(keybindingsFile, 'utf8');
      await backupFile(keybindingsFile);
      try {
        const cleanContent = stripJsonComments(content);
        const parsedContent = JSON.parse(cleanContent);
        if (!Array.isArray(parsedContent)) {
          return {
            success: false,
            message:
              t(
                '{{terminalName}} keybindings.json exists but is not a valid JSON array. Please fix the file manually or delete it to allow automatic configuration.',
                { terminalName },
              ) +
              '\n' +
              t('File: {{file}}', { file: keybindingsFile }),
          };
        }
        keybindings = parsedContent;
      } catch (parseError) {
        return {
          success: false,
          message:
            t(
              'Failed to parse {{terminalName}} keybindings.json. The file contains invalid JSON. Please fix the file manually or delete it to allow automatic configuration.',
              { terminalName },
            ) +
            '\n' +
            t('File: {{file}}', { file: keybindingsFile }) +
            '\n' +
            t('Error: {{error}}', { error: String(parseError) }),
        };
      }
    } catch {
      // File doesn't exist, will create new one
      // ファイルが存在しないので、新規作成する。
    }

    // 【補足】VS Code の組み込みコマンド workbench.action.terminal.sendSequence で、
    // ターミナルにフォーカスがある時（when: 'terminalFocus'）に指定文字列を送らせる。
    const shiftEnterBinding = {
      key: 'shift+enter',
      command: 'workbench.action.terminal.sendSequence',
      when: 'terminalFocus',
      args: { text: VSCODE_SHIFT_ENTER_SEQUENCE },
    };

    const ctrlEnterBinding = {
      key: 'ctrl+enter',
      command: 'workbench.action.terminal.sendSequence',
      when: 'terminalFocus',
      args: { text: VSCODE_SHIFT_ENTER_SEQUENCE },
    };

    // Check if ANY shift+enter or ctrl+enter bindings already exist
    // shift+enter または ctrl+enter のキーバインドが「何であれ」既に存在するか確認する。
    const existingShiftEnter = keybindings.find((kb) => {
      const binding = kb as { key?: string };
      return binding.key === 'shift+enter';
    });

    const existingCtrlEnter = keybindings.find((kb) => {
      const binding = kb as { key?: string };
      return binding.key === 'ctrl+enter';
    });

    if (existingShiftEnter || existingCtrlEnter) {
      const messages: string[] = [];
      if (existingShiftEnter) {
        messages.push('- ' + t('Shift+Enter binding already exists'));
      }
      if (existingCtrlEnter) {
        messages.push('- ' + t('Ctrl+Enter binding already exists'));
      }
      return {
        success: false,
        message:
          t(
            'Existing keybindings detected. Will not modify to avoid conflicts.',
          ) +
          '\n' +
          messages.join('\n') +
          '\n' +
          t('Please check and modify manually if needed: {{file}}', {
            file: keybindingsFile,
          }),
      };
    }

    // Check if our specific bindings already exist
    // 自分たちが追加する特定のキーバインドが既に存在するか確認する。
    // 【補足】直前の判定で shift+enter / ctrl+enter のキーバインドが 1 つでもあれば既に return して
    // いるため、ここに到達した時点で hasOur* は常に false になり、下の else 節（「設定済み」）には
    // 実質的に到達しない。
    const hasOurShiftEnter = keybindings.some((kb) => {
      const binding = kb as {
        command?: string;
        args?: { text?: string };
        key?: string;
      };
      return (
        binding.key === 'shift+enter' &&
        binding.command === 'workbench.action.terminal.sendSequence' &&
        binding.args?.text === '\\\r\n'
      );
    });

    const hasOurCtrlEnter = keybindings.some((kb) => {
      const binding = kb as {
        command?: string;
        args?: { text?: string };
        key?: string;
      };
      return (
        binding.key === 'ctrl+enter' &&
        binding.command === 'workbench.action.terminal.sendSequence' &&
        binding.args?.text === '\\\r\n'
      );
    });

    // 【補足】unshift で配列の先頭に追加し、JSON.stringify(…, null, 4) で 4 スペースのインデントで
    // 書き出す（元ファイルのコメントは失われるが、事前にバックアップ済み）。
    if (!hasOurShiftEnter || !hasOurCtrlEnter) {
      if (!hasOurShiftEnter) keybindings.unshift(shiftEnterBinding);
      if (!hasOurCtrlEnter) keybindings.unshift(ctrlEnterBinding);

      await fs.writeFile(keybindingsFile, JSON.stringify(keybindings, null, 4));
      return {
        success: true,
        message:
          t(
            'Added Shift+Enter and Ctrl+Enter keybindings to {{terminalName}}.',
            {
              terminalName,
            },
          ) +
          '\n' +
          t('Modified: {{file}}', { file: keybindingsFile }),
        requiresRestart: true,
      };
    } else {
      return {
        success: true,
        message: t('{{terminalName}} keybindings already configured.', {
          terminalName,
        }),
      };
    }
  } catch (error) {
    return {
      success: false,
      message:
        t('Failed to configure {{terminalName}}.', { terminalName }) +
        '\n' +
        t('File: {{file}}', { file: keybindingsFile }) +
        '\n' +
        t('Error: {{error}}', { error: String(error) }),
    };
  }
}

// Terminal-specific configuration functions
// ターミナルごとの設定関数。
// 【補足】第 1 引数は表示名、第 2 引数は設定ディレクトリ名に使うアプリ名。

async function configureVSCode(): Promise<TerminalSetupResult> {
  return configureVSCodeStyle('VS Code', 'Code');
}

async function configureCursor(): Promise<TerminalSetupResult> {
  return configureVSCodeStyle('Cursor', 'Cursor');
}

async function configureWindsurf(): Promise<TerminalSetupResult> {
  return configureVSCodeStyle('Windsurf', 'Windsurf');
}

async function configureTrae(): Promise<TerminalSetupResult> {
  return configureVSCodeStyle('Trae', 'Trae');
}

/**
 * Main terminal setup function that detects and configures the current terminal.
 *
 * This function:
 * 1. Detects the current terminal emulator
 * 2. Applies appropriate configuration for Shift+Enter and Ctrl+Enter support
 * 3. Creates backups of configuration files before modifying them
 *
 * 日本語
 * 現在のターミナルを検出して設定する、ターミナル設定のメイン関数。
 *
 * この関数は:
 * 1. 現在のターミナルエミュレーターを検出する
 * 2. Shift+Enter と Ctrl+Enter を使えるよう適切な設定を適用する
 * 3. 設定ファイルを変更する前にバックアップを作成する
 * 【補足】Kitty キーボードプロトコルが有効なら、修飾キー付き Enter を既に区別できるので何もしない。
 * terminalSetupCommand.ts（`/terminal-setup`）から呼ばれる。
 *
 * @returns Promise<TerminalSetupResult> Result object with success status and message （成否とメッセージを持つ結果オブジェクト）
 *
 * @example
 * const result = await terminalSetup();
 * if (result.success) {
 *   console.log(result.message);
 *   if (result.requiresRestart) {
 *     console.log('Please restart your terminal');
 *   }
 * }
 */
export async function terminalSetup(): Promise<TerminalSetupResult> {
  // Check if terminal already has optimal keyboard support
  // ターミナルが既に最適なキーボードサポートを持っているか確認する。
  if (isKittyProtocolEnabled()) {
    return {
      success: true,
      message: t(
        'Your terminal is already configured for an optimal experience with multiline input (Shift+Enter and Ctrl+Enter).',
      ),
    };
  }

  const terminal = await detectTerminal();

  if (!terminal) {
    return {
      success: false,
      message: t(
        'Could not detect terminal type. Supported terminals: VS Code, Cursor, Windsurf, and Trae.',
      ),
    };
  }

  switch (terminal) {
    case 'vscode':
      return configureVSCode();
    case 'cursor':
      return configureCursor();
    case 'windsurf':
      return configureWindsurf();
    case 'trae':
      return configureTrae();
    default:
      return {
        success: false,
        message: t('Terminal "{{terminal}}" is not supported yet.', {
          terminal,
        }),
      };
  }
}
