/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

import { execSync, spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createDebugLogger } from './debugLogger.js';

// 【補足】このファイルの役割: ユーザーが選んだ外部エディター（VS Code、Vim、Zed など）の
// 実行ファイルを探し、ファイル編集や差分（diff）表示のためにそのエディターを起動するコマンドを組み立てる。
// 主な呼び出し元: packages/core/src/tools/modifiable-tool.ts（ツール確認時に「エディターで修正」→ openDiff）、
// packages/cli/src/ui/hooks/useLaunchEditor.ts（getEditorExecutable）、
// packages/cli/src/ui/components/EditorSettingsDialog.tsx（isEditorAvailable）。
// 端末エディター（vim/neovim/emacs）は同期的に（spawnSync で）起動し、端末を引き継ぐ。
// GUI エディターは `--wait` で閉じるまで待つ子プロセスとして起動する。
const debugLogger = createDebugLogger('EDITOR');

// 【補足】対応エディターの文字列リテラルのユニオン型（Java の enum に相当）。
export type EditorType =
  | 'vscode'
  | 'vscodium'
  | 'windsurf'
  | 'cursor'
  | 'vim'
  | 'neovim'
  | 'zed'
  | 'emacs'
  | 'trae';

// 【補足】型ガード: 任意の文字列（設定値など）が対応エディター名なら true を返し、以降 EditorType として扱える。
export function isValidEditorType(editor: string): editor is EditorType {
  return [
    'vscode',
    'vscodium',
    'windsurf',
    'cursor',
    'vim',
    'neovim',
    'zed',
    'emacs',
    'trae',
  ].includes(editor);
}

interface DiffCommand {
  command: string;
  args: string[];
}

// 【補足】コマンドが PATH 上に存在するかを、Windows では where.exe、それ以外ではシェルの
// `command -v` で確認する（終了コード 0 なら存在）。execSync は同期実行で、失敗時は例外を投げる。
// 【補足】cmd はシェルコマンド文字列に埋め込まれるが、渡されるのは editorCommands の固定値のみ。
export function commandExists(cmd: string): boolean {
  try {
    execSync(
      process.platform === 'win32' ? `where.exe ${cmd}` : `command -v ${cmd}`,
      { stdio: 'ignore' },
    );
    return true;
  } catch {
    return false;
  }
}

/**
 * Get possible paths for Zed.app on macOS.
 * Returns paths lazily to avoid calling os.homedir() at module initialization time,
 * which would break tests that mock node:os without providing a homedir mock.
 *
 * 日本語
 * macOS 上の Zed.app の候補パスを返す。
 * モジュール初期化時に os.homedir() を呼ぶと、homedir のモックを用意せずに node:os をモックする
 * テストが壊れるため、パスは呼び出し時に遅延して作る。
 */
function getZedAppPaths(): string[] {
  return ['/Applications/Zed.app', join(homedir(), 'Applications/Zed.app')];
}

/**
 * Editor command configurations for different platforms.
 * Each editor can have multiple possible command names, listed in order of preference.
 *
 * 日本語
 * プラットフォームごとのエディターコマンドの設定。
 * 各エディターは複数のコマンド名の候補を持つことができ、優先順に並べている。
 * 【補足】`Record<EditorType, ...>` は「すべての EditorType をキーに持つオブジェクト」の型で、
 * エディターを追加したのにここへの登録を忘れるとコンパイルエラーになる。
 */
export const editorCommands: Record<
  EditorType,
  { win32: string[]; default: string[] }
> = {
  vscode: { win32: ['code.cmd'], default: ['code'] },
  vscodium: { win32: ['codium.cmd'], default: ['codium'] },
  windsurf: { win32: ['windsurf'], default: ['windsurf'] },
  cursor: { win32: ['cursor'], default: ['cursor'] },
  vim: { win32: ['vim'], default: ['vim'] },
  neovim: { win32: ['nvim'], default: ['nvim'] },
  zed: { win32: ['zed'], default: ['zed', 'zeditor'] },
  emacs: { win32: ['emacs.exe'], default: ['emacs'] },
  trae: { win32: ['trae'], default: ['trae'] },
};

/**
 * Get the Zed command to use for opening files/diffs.
 * On macOS, if the CLI is not in PATH, fall back to using the app bundle's CLI.
 *
 * 日本語
 * ファイルや差分を開くのに使う Zed のコマンドを取得する。
 * macOS で CLI が PATH にない場合は、アプリバンドル内の CLI にフォールバックする。
 */
function getZedCommand(): string | null {
  // Check CLI commands first
  // まず CLI コマンドを確認する
  const commands = editorCommands.zed.default;
  for (const cmd of commands) {
    if (commandExists(cmd)) {
      return cmd;
    }
  }

  // On macOS, check for app bundle CLI
  // macOS ではアプリバンドル内の CLI を確認する
  if (process.platform === 'darwin') {
    for (const appPath of getZedAppPaths()) {
      const cliPath = join(appPath, 'Contents/MacOS/cli');
      if (existsSync(cliPath)) {
        return cliPath;
      }
    }
  }

  return null;
}

/**
 * Get the executable command for a given editor type.
 * Resolves both CLI commands and platform-specific fallbacks (e.g., macOS app bundles).
 * This is the shared function used by both getDiffCommand and useLaunchEditor.
 * Returns null if no editor command is found.
 *
 * 日本語
 * 指定したエディター種別の実行コマンドを取得する。
 * CLI コマンドと、プラットフォーム固有のフォールバック（例: macOS のアプリバンドル）の両方を解決する。
 * getDiffCommand と useLaunchEditor の両方で使われる共通関数である。
 * エディターのコマンドが見つからなければ null を返す。
 * 【注意: 実装との差異】現在の getDiffCommand はこの関数を呼んでおらず、独自に
 * editorCommands / getZedCommand でコマンドを決めている。この関数を使うのは
 * getExternalEditorCommand、checkHasEditorType、packages/cli/src/ui/hooks/useLaunchEditor.ts など。
 */
export function getEditorExecutable(editorType: EditorType): string | null {
  const commandConfig = editorCommands[editorType];
  const commands =
    process.platform === 'win32' ? commandConfig.win32 : commandConfig.default;

  // Check if any of the CLI commands exist
  // CLI コマンドのいずれかが存在するか確認する
  const found = commands.find((cmd) => commandExists(cmd));
  if (found) {
    return found;
  }

  // Special handling for Zed on macOS: check app bundle CLI as fallback
  // macOS 上の Zed の特別処理: フォールバックとしてアプリバンドル内の CLI を確認する
  if (editorType === 'zed' && process.platform === 'darwin') {
    for (const appPath of getZedAppPaths()) {
      const cliPath = join(appPath, 'Contents/MacOS/cli');
      if (existsSync(cliPath)) {
        return cliPath;
      }
    }
  }

  // No command found
  // コマンドが見つからなかった
  return null;
}

// 【補足】端末上で動くエディター（現在の端末を占有して対話する）かどうか。
export function isTerminalEditor(editor: EditorType): boolean {
  return ['vim', 'neovim', 'emacs'].includes(editor);
}

// 【補足】getExternalEditorCommand の戻り値。needsShell は Windows で .cmd/.bat を起動する場合に
// シェル経由（spawn の shell: true）が必要であることを示す。
export interface ExternalEditorCommand {
  command: string;
  args: string[];
  needsShell: boolean;
}

/**
 * Get the command + args to open a single file in an editor for editing.
 * GUI editors get a `--wait` flag so the calling process blocks until close.
 * Returns null if the editor type is invalid or the executable is not found.
 *
 * 日本語
 * 1 つのファイルをエディターで編集するために開くコマンドと引数を取得する。
 * GUI エディターには `--wait` フラグを付け、エディターが閉じるまで呼び出し元のプロセスを待たせる。
 * エディター種別が不正、または実行ファイルが見つからなければ null を返す。
 */
export function getExternalEditorCommand(
  editorType: EditorType,
  filePath: string,
): ExternalEditorCommand | null {
  if (!isValidEditorType(editorType)) {
    return null;
  }

  const executable = getEditorExecutable(editorType);
  if (!executable) {
    return null;
  }

  const needsShell =
    process.platform === 'win32' && /\.(cmd|bat)$/i.test(executable);

  switch (editorType) {
    case 'vim':
    case 'neovim':
    case 'emacs':
      return {
        command: executable,
        args: [filePath],
        needsShell,
      };
    case 'vscode':
    case 'vscodium':
    case 'windsurf':
    case 'cursor':
    case 'trae':
    case 'zed': {
      return {
        command: executable,
        args: [filePath, '--wait'],
        needsShell,
      };
    }
    default:
      return null;
  }
}

export function checkHasEditorType(editor: EditorType): boolean {
  // Use the same resolution logic as getEditorExecutable to keep
  // availability detection and execution in sync.
  // getEditorExecutable と同じ解決ロジックを使い、利用可能性の判定と実際の実行を一致させる。
  return getEditorExecutable(editor) !== null;
}

// 【補足】サンドボックス（SANDBOX 環境変数が設定されたコンテナ内）では、ホスト側の GUI を起動できないため
// GUI エディターを許可しない。端末エディターはコンテナ内でも動くので許可する。
export function allowEditorTypeInSandbox(editor: EditorType): boolean {
  const notUsingSandbox = !process.env['SANDBOX'];
  if (
    ['vscode', 'vscodium', 'windsurf', 'cursor', 'zed', 'trae'].includes(editor)
  ) {
    return notUsingSandbox;
  }
  // For terminal-based editors like vim and emacs, allow in sandbox.
  // vim や emacs のような端末ベースのエディターはサンドボックス内でも許可する。
  return true;
}

/**
 * Check if the editor is valid and can be used.
 * Returns false if preferred editor is not set / invalid / not available / not allowed in sandbox.
 *
 * 日本語
 * エディターが有効で使用可能かどうかを確認する。
 * 優先エディターが未設定／不正／見つからない／サンドボックスで許可されない場合は false を返す。
 */
export function isEditorAvailable(editor: string | undefined): boolean {
  if (editor && isValidEditorType(editor)) {
    return checkHasEditorType(editor) && allowEditorTypeInSandbox(editor);
  }
  return false;
}

/**
 * Get the diff command for a specific editor.
 *
 * 日本語
 * 指定したエディター用の差分表示コマンドを取得する。
 * 【補足】oldPath（変更前）と newPath（変更後、ユーザーが編集する側）の 2 ファイルを並べて開く。
 * Zed 以外では、候補のうち最後の 1 つを除いて存在確認し、どれもなければ最後の候補を確認なしで使う。
 * emacs は解決結果ではなく固定の 'emacs' を使う。
 */
export function getDiffCommand(
  oldPath: string,
  newPath: string,
  editor: EditorType,
): DiffCommand | null {
  if (!isValidEditorType(editor)) {
    return null;
  }

  // Special handling for Zed on macOS
  // macOS 上の Zed の特別処理
  if (editor === 'zed') {
    const zedCmd = getZedCommand();
    if (!zedCmd) {
      return null;
    }
    return { command: zedCmd, args: ['--wait', '--diff', oldPath, newPath] };
  }

  const commandConfig = editorCommands[editor];
  const commands =
    process.platform === 'win32' ? commandConfig.win32 : commandConfig.default;
  const command =
    commands.slice(0, -1).find((cmd) => commandExists(cmd)) ||
    commands[commands.length - 1];

  switch (editor) {
    case 'vscode':
    case 'vscodium':
    case 'windsurf':
    case 'cursor':
    case 'trae':
      return { command, args: ['--wait', '--diff', oldPath, newPath] };
    case 'vim':
    case 'neovim':
      return {
        command,
        args: [
          '-d',
          // skip viminfo file to avoid E138 errors
          // E138 エラーを避けるため viminfo ファイルを使わない
          '-i',
          'NONE',
          // make the left window read-only and the right window editable
          // 左ウィンドウ（変更前）を読み取り専用、右ウィンドウ（変更後）を編集可能にする
          '-c',
          'wincmd h | set readonly | wincmd l',
          // set up colors for diffs
          // 差分の配色を設定する
          '-c',
          'highlight DiffAdd cterm=bold ctermbg=22 guibg=#005f00 | highlight DiffChange cterm=bold ctermbg=24 guibg=#005f87 | highlight DiffText ctermbg=21 guibg=#0000af | highlight DiffDelete ctermbg=52 guibg=#5f0000',
          // Show helpful messages
          // 操作方法の案内を表示する
          '-c',
          'set showtabline=2 | set tabline=[Instructions]\\ :wqa(save\\ &\\ quit)\\ \\|\\ i/esc(toggle\\ edit\\ mode)',
          '-c',
          'wincmd h | setlocal statusline=OLD\\ FILE',
          '-c',
          'wincmd l | setlocal statusline=%#StatusBold#NEW\\ FILE\\ :wqa(save\\ &\\ quit)\\ \\|\\ i/esc(toggle\\ edit\\ mode)',
          // Auto close all windows when one is closed
          // 1 つが閉じられたら（保存されたら）すべてのウィンドウを自動で閉じる
          '-c',
          'autocmd BufWritePost * wqa',
          oldPath,
          newPath,
        ],
      };
    case 'emacs': {
      // Paths are interpolated into an Elisp string literal, so backslashes
      // (Windows separators) and double quotes have to be escaped or the
      // (ediff ...) form is corrupted. Escape backslashes first so the
      // backslashes we add for quotes are not doubled again.
      //
      // 日本語
      // パスは Elisp の文字列リテラルに埋め込まれるので、バックスラッシュ（Windows の区切り文字）と
      // ダブルクォートをエスケープしないと (ediff ...) 式が壊れる。クォート用に追加したバックスラッシュが
      // 再び二重化されないよう、先にバックスラッシュをエスケープする。
      const toElispString = (p: string) =>
        p.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
      return {
        command: 'emacs',
        args: [
          '--eval',
          `(ediff "${toElispString(oldPath)}" "${toElispString(newPath)}")`,
        ],
      };
    }
    default:
      return null;
  }
}

/**
 * Opens a diff tool to compare two files.
 * Terminal-based editors by default blocks parent process until the editor exits.
 * GUI-based editors require args such as "--wait" to block parent process.
 *
 * 日本語
 * 2 つのファイルを比較する差分ツールを開く。
 * 端末ベースのエディターは既定でエディター終了まで親プロセスをブロックする。
 * GUI ベースのエディターで親プロセスをブロックするには "--wait" などの引数が必要。
 *
 * 【補足】
 * - 端末エディター: spawnSync（同期）で stdio を引き継いで起動する。Node のイベントループ全体が
 *   止まるが、その間は端末をエディターに明け渡すので問題ない。終了後は finally で必ず onEditorClose を呼ぶ
 *   （呼び出し元が Ink の UI を再描画するためのコールバック【推測】）。
 * - GUI エディター: spawn（非同期）で起動し、'close' イベントで終了コード 0 なら resolve、
 *   それ以外や 'error' イベントなら reject する Promise を返す。
 *   【補足】この経路では onEditorClose は呼ばれない。
 * 呼び出し元: packages/core/src/tools/modifiable-tool.ts。
 */
export async function openDiff(
  oldPath: string,
  newPath: string,
  editor: EditorType,
  onEditorClose: () => void,
): Promise<void> {
  const diffCommand = getDiffCommand(oldPath, newPath, editor);
  if (!diffCommand) {
    debugLogger.error('No diff tool available. Install a supported editor.');
    return;
  }

  try {
    if (isTerminalEditor(editor)) {
      try {
        const result = spawnSync(diffCommand.command, diffCommand.args, {
          stdio: 'inherit',
        });
        if (result.error) {
          throw result.error;
        }
        if (result.status !== 0) {
          throw new Error(`${editor} exited with code ${result.status}`);
        }
      } finally {
        onEditorClose();
      }
      return;
    }

    return new Promise<void>((resolve, reject) => {
      const childProcess = spawn(diffCommand.command, diffCommand.args, {
        stdio: 'inherit',
        shell: process.platform === 'win32',
      });

      childProcess.on('close', (code) => {
        if (code === 0) {
          resolve();
        } else {
          reject(new Error(`${editor} exited with code ${code}`));
        }
      });

      childProcess.on('error', (error) => {
        reject(error);
      });
    });
  } catch (error) {
    debugLogger.error(error);
    throw error;
  }
}
