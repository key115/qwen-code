/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * PATH configuration for Unix systems (macOS, Linux).
 *
 * Detects the user's shell, checks if the install directory is already on
 * PATH, and if not, appends the appropriate export line to the shell RC file.
 */
// Unix 系システム（macOS、Linux）の PATH 設定。
// ユーザーのシェルを検出し、インストール先がすでに PATH にあるかを調べる。
// なければ、シェルの RC ファイルに対応する export 行を加える。

// 【補足】このファイルの役割: macOS/Linux で、ネイティブ版 qwen の起動用エントリー
// （~/.local/bin/qwen を置くディレクトリ）を PATH に通す。
// - 主な呼び出し元: qwen/operations.ts の configureEntryPath()（`qwen install` と
//   隠しコマンド `qwen configure-path` から使われる）。
// - 対応する Windows 版は install/pathConfigWindows.ts（レジストリを更新する）。
// - 変更はユーザーのシェル設定ファイルへの「追記」だけで、既存行の書き換えや削除はしない。
// - 結果は PathConfigResult（install/installTypes.ts）で返し、失敗しても例外は投げない。

import { existsSync, readFileSync } from 'node:fs';
import { appendFile, mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { homedir } from 'node:os';
import { BRAND_CLI_BIN, runLogger } from '@qwen-code/core';
import { detectShell } from './systemInfo.js';

import type { PathConfigResult } from './installTypes.js';

const TAG = '[PathConfig]';

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------
// 公開する API

/**
 * Configure PATH on Unix by appending to the user's shell RC file.
 *
 * @param localBinDir - The directory to add to PATH (e.g. ~/.local/bin)
 * @returns Result indicating what was done
 */
// ユーザーのシェルの RC ファイルに追記し、Unix 系環境の PATH を設定する。
// 引数：localBinDir：PATH に追加するディレクトリ（例：~/.local/bin）。
// 戻り値：実際に行った処理を示す結果。
export async function configurePATHUnix(
  localBinDir: string,
): Promise<PathConfigResult> {
  const detectedShell = detectShell();

  // 【補足】処理の流れ: 1) 実行中プロセスの PATH に既にあれば何もしない →
  // 2) シェルに応じて RC ファイルを決める → 3) RC ファイルに設定済みなら何もしない →
  // 4) export 行を追記する。どの段階でも例外ではなく PathConfigResult で結果を返す。
  // 1. Check if already on runtime PATH
  // 1. 実行中の環境の PATH にすでに含まれるか調べる。
  const currentPath = process.env['PATH'] || '';
  const pathEntries = currentPath.split(':');
  if (
    pathEntries.some((p) => normalizePath(p) === normalizePath(localBinDir))
  ) {
    runLogger.debug(`${TAG} ${localBinDir} already on runtime PATH`);
    return {
      modified: false,
      skipReason: 'runtime_path_exists',
      detectedShell,
    };
  }

  // 2. Determine RC file
  // 2. 設定に使う RC ファイルを決める。
  const rcFile = selectRCFile(detectedShell);
  if (!rcFile) {
    runLogger.debug(`${TAG} No RC file found for shell: ${detectedShell}`);
    return {
      modified: false,
      skipReason: 'error',
      detectedShell,
      errorMessage: `Could not determine RC file for shell: ${detectedShell}`,
    };
  }

  // 3. Check if RC file already contains PATH configuration for this directory
  // 3. このディレクトリを PATH に加える設定がすでに RC ファイルにあるか調べる。
  if (existsSync(rcFile)) {
    const content = readFileSync(rcFile, 'utf-8');
    if (isPathAlreadyConfigured(content, localBinDir, detectedShell)) {
      runLogger.debug(
        `${TAG} ${rcFile} already configures PATH for ${localBinDir}`,
      );
      return {
        modified: false,
        skipReason: 'rc_file_configured',
        detectedShell,
        configFile: rcFile,
      };
    }
  }

  // 4. Append PATH configuration
  // 4. PATH の設定を追記する。
  try {
    const exportLine = buildExportLine(localBinDir, detectedShell);

    // Ensure parent directory exists (for fish config)
    // 親ディレクトリが存在することを確認する（fish の設定用）。
    await mkdir(dirname(rcFile), { recursive: true });

    await appendFile(rcFile, exportLine);
    runLogger.debug(`${TAG} Appended PATH export to ${rcFile}`);

    return {
      modified: true,
      detectedShell,
      configFile: rcFile,
      method: 'rc_append',
    };
  } catch (err) {
    const errMsg = err instanceof Error ? err.message : String(err);
    runLogger.debug(`${TAG} Failed to modify ${rcFile}: ${errMsg}`);
    return {
      modified: false,
      skipReason: 'error',
      detectedShell,
      configFile: rcFile,
      errorMessage: errMsg,
    };
  }
}

// ---------------------------------------------------------------------------
// Shell detection
// ---------------------------------------------------------------------------
// シェルの検出
// 【補足】この見出しの下は空。シェル検出の実体は install/systemInfo.ts の detectShell() に移っている。

// ---------------------------------------------------------------------------
// RC file selection
// ---------------------------------------------------------------------------
// RC ファイルの選択

/**
 * Select the appropriate RC file for the detected shell.
 *
 * Priority for bash:
 *   1. ~/.bashrc (if exists) — most common for interactive shells on Linux
 *   2. ~/.bash_profile (if exists) — macOS default login shell config
 *   3. ~/.profile — fallback
 *   Default (if none exist): ~/.bashrc
 *
 * zsh: ~/.zshrc
 * fish: ~/.config/fish/config.fish
 * sh/other: ~/.profile
 */
// 検出したシェルに対応する RC ファイルを選ぶ。
// bash の優先順位
// 1. ~/.bashrc があれば優先する。Linux の対話シェルで広く使われる。
// 2. ~/.bash_profile があれば使う。macOS のログインシェルの既定の設定ファイル。
// 3. ~/.profile は代替の設定ファイル。
// どれも存在しなければ ~/.bashrc を使う。
// zsh は ~/.zshrc、
// fish は ~/.config/fish/config.fish、
// sh とその他は ~/.profile。
export function selectRCFile(shell: string): string | null {
  const home = homedir();

  switch (shell) {
    case 'bash': {
      const bashrc = join(home, '.bashrc');
      const bashProfile = join(home, '.bash_profile');
      const profile = join(home, '.profile');

      if (existsSync(bashrc)) return bashrc;
      if (existsSync(bashProfile)) return bashProfile;
      if (existsSync(profile)) return profile;
      // Default to .bashrc if nothing exists
      // どれもなければ .bashrc を使う。
      return bashrc;
    }

    case 'zsh':
      return join(home, '.zshrc');

    case 'fish':
      return join(home, '.config', 'fish', 'config.fish');

    case 'sh':
    default:
      return join(home, '.profile');
  }
}

// ---------------------------------------------------------------------------
// PATH detection in RC files
// ---------------------------------------------------------------------------
// RC ファイル内の PATH 設定の検出

// 【補足】検出は正規表現による簡易判定。コメントアウトされた行や条件分岐の中の設定も
// 「設定済み」とみなすため、重複追記を避ける方向に倒れている（追記しすぎより安全）。
/**
 * Check if the RC file content already configures PATH to include the target directory.
 */
// 対象ディレクトリを PATH に加える設定が RC ファイルにすでにあるか確認する。
function isPathAlreadyConfigured(
  content: string,
  targetDir: string,
  shell: string,
): boolean {
  // Normalize the target for comparison
  // 比較のため対象パスを正規化する。
  const normalizedTarget = normalizePath(targetDir);

  // Replace $HOME and ~ with the actual home directory for matching
  // 比較の際は $HOME と ~ を実際のホームディレクトリに置き換える。
  const home = homedir();
  const expandedContent = content.replace(/\$HOME/g, home).replace(/~/g, home);

  if (shell === 'fish') {
    // fish: look for fish_add_path or set containing the directory
    // fish では、そのディレクトリを含む fish_add_path または set を探す。
    const fishPattern = new RegExp(
      `(fish_add_path|set\\s+.*PATH).*${escapeRegex(normalizedTarget)}`,
      'm',
    );
    return fishPattern.test(expandedContent);
  }

  // bash/zsh/sh: look for export PATH or PATH= containing the directory
  // bash/zsh/sh では、そのディレクトリを含む export PATH または PATH= を探す。
  const pathPattern = new RegExp(
    `(export\\s+)?PATH=.*${escapeRegex(normalizedTarget)}`,
    'm',
  );
  return pathPattern.test(expandedContent);
}

// ---------------------------------------------------------------------------
// Export line generation
// ---------------------------------------------------------------------------
// export 行の生成

/**
 * Build the export line to append to the RC file.
 */
// RC ファイルに追記する export 行を組み立てる。
// 【補足】例: targetDir が /home/alice/.local/bin、シェルが bash、BRAND_CLI_BIN が qwen なら
// 次の文字列を返す。
//   \n# Added by qwen install\nexport PATH="$PATH:$HOME/.local/bin"\n
// PATH の末尾に足すので、既存のコマンドより優先されることはない。
function buildExportLine(targetDir: string, shell: string): string {
  // Use $HOME-relative path for portability
  // 別環境でも使えるよう、$HOME を基準にした相対パスを使う。
  const home = homedir();
  const displayPath = targetDir.startsWith(home)
    ? targetDir.replace(home, '$HOME')
    : targetDir;

  if (shell === 'fish') {
    // Append (-a) so this legacy install dir sits at the tail of PATH —
    // mirrors the bash/zsh `export PATH="$PATH:${displayPath}"` below and
    // crucially keeps the dispatcher's prepended ~/.qwen/entry first.
    // この旧インストール先が PATH の末尾に来るよう、追記（-a）する。
    // 下の bash/zsh の `export PATH="$PATH:${displayPath}"` と
    // 同じ順で、ディスパッチャーが先頭に置いた ~/.qwen/entry を優先する。
    return `\n# Added by ${BRAND_CLI_BIN} install\nfish_add_path -a ${displayPath}\n`;
  }

  // bash/zsh/sh
  // bash / zsh / sh の場合
  return `\n# Added by ${BRAND_CLI_BIN} install\nexport PATH="$PATH:${displayPath}"\n`;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------
// 補助の関数

/**
 * Normalize a path for comparison (resolve trailing slashes, etc.)
 */
// 比較用にパスを正規化する（末尾のスラッシュなど）。
function normalizePath(p: string): string {
  return p.replace(/\/+$/, '');
}

/**
 * Escape special regex characters in a string.
 */
// 文字列中で正規表現の特別な意味を持つ文字をエスケープする。
function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
