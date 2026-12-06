/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Shell environment snapshot system.
 *
 * Captures the user's shell environment (functions, aliases, shell options,
 * PATH) once at startup. Subsequent commands `source` the snapshot file
 * instead of running as a login shell, avoiding repeated `.bashrc`/`.zshrc`
 * initialization overhead.
 *
 * Also injects tool integrations (ripgrep alias/function) so that the user's
 * shell commands can transparently use the bundled/vendor tools.
 *
 * 日本語
 * シェル環境スナップショットの仕組み。
 *
 * 起動時に一度だけユーザーのシェル環境（関数、エイリアス、シェルオプション、PATH）を取得する。
 * 以降のコマンドはログインシェルとして起動する代わりにスナップショットファイルを `source` するため、
 * `.bashrc`/`.zshrc` を毎回読み込む初期化コストを避けられる。
 *
 * また、ツール連携（ripgrep のエイリアス/関数）も注入し、ユーザーのシェルコマンドから
 * 同梱（bundled/vendor）のツールを透過的に使えるようにする。
 */

// 【補足】このファイルの役割: Shell ツールが実行するコマンドの前処理として使う「環境スナップショット」を作る。
// - 主な呼び出し元: packages/harness/core/src/utils/shell/bashProvider.ts の createAndSaveSnapshot() 呼び出し。
// - 仕組み: `bash -c -l <スクリプト>` で子プロセスを起動し、そのスクリプトが .bashrc 等を source した後、
//   関数・オプション・エイリアス・PATH を一時ファイル（snapshot-*.sh）へ書き出す。
// - 失敗やタイムアウト時は undefined を返し、呼び出し側は従来どおりログインシェルで実行する
//   （fail-open: スナップショットは「あれば速い」最適化で、無くても動作は継続する）。
// - 進捗はスクリプトが stdout に出す「フェーズマーカー」で計測し、遅延時の診断ログに使う。

import { spawn, type ChildProcess } from 'node:child_process';
import { unlinkSync } from 'node:fs';
import { mkdir, stat, unlink, access } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { quote } from 'shell-quote';
import { runLogger } from '../runLogger.js';
import { BRAND_FIXED_ENV_PREFIX } from '../../config/brand.js';
import { getConfigHomeDir } from '../paths.js';
import { getPlatform } from '../platform.js';
import { killProcessGroup } from '../process-utils.js';
import { ripgrepCommand } from '../ripgrep.js';
import { windowsPathToPosixPath } from '../windowsPaths.js';
import { ShellErrorDiagnostics } from '../shell/shellDiagnostics.js';

// 【補足】10 秒を超えたら「遅い」と警告ログを出し、90 秒を超えたら子プロセスを強制終了して諦める。
// 重い .bashrc（nvm, conda 等）を持つ環境での診断と、起動が永遠に止まるのを防ぐための値。
export const SNAPSHOT_SLOW_THRESHOLD_MS = 10_000;
export const SNAPSHOT_HARD_TIMEOUT_MS = 90_000;

/**
 * Returns the shell config file path for the given shell.
 *
 * 日本語
 * 指定シェルに対応する設定ファイルのパスを返す（zsh → ~/.zshrc、bash → ~/.bashrc、それ以外 → ~/.profile）。
 */
function getConfigFile(shellPath: string): string {
  const fileName = shellPath.includes('zsh')
    ? '.zshrc'
    : shellPath.includes('bash')
      ? '.bashrc'
      : '.profile';
  return path.join(os.homedir(), fileName);
}

/**
 * Checks if a file exists. （ファイルが存在するかを確認する。）
 */
async function pathExists(filePath: string): Promise<boolean> {
  try {
    await access(filePath);
    return true;
  } catch {
    return false;
  }
}

// 【補足】スクリプト内の各段階で `<markerToken>:<phase>` を stdout に出力させるシェルコマンドを作る。
// Node 側の parsePhaseMarkers() がこれを読み取り、どの段階で時間がかかったかを記録する。
// `builtin printf` を使うのは、ユーザーが printf を関数やエイリアスで上書きしていても影響を受けないため。
function getPhaseMarker(markerToken: string, phase: string): string {
  return `builtin printf '\\n${markerToken}:${phase}\\n'`;
}

/**
 * Generates user-specific snapshot content (functions, options, aliases).
 * This content is derived from the user's shell configuration file.
 *
 * 日本語
 * ユーザー固有のスナップショット内容（関数、オプション、エイリアス）を出力するシェルスクリプト片を生成する。
 * この内容はユーザーのシェル設定ファイルから導出される。
 *
 * 【補足】captureFile は bash 用の一時ファイル。プロセス置換 `<(...)` は Git Bash で子シェルを
 * fork して遅いため、builtin の出力を一度ファイルに書き、同じシェル内で読み直している。
 * quotedCaptureFile はシングルクォート内に埋め込むため `'` を `'\''` にエスケープしたもの。
 */
function getUserSnapshotContent(
  configFile: string,
  markerToken: string,
  captureFile: string,
): string {
  const isZsh = configFile.endsWith('.zshrc');
  const quotedCaptureFile = captureFile.replace(/'/g, "'\\''");

  let content = '';

  // User functions
  // ユーザー定義関数（補完用の `_xxx` 関数は除外し、`__xxx` ヘルパーは残す）
  if (isZsh) {
    content += `
      ${getPhaseMarker(markerToken, 'functions_start')}
      echo "# Functions" >> "$SNAPSHOT_FILE"

      # Force autoload all functions first
      typeset -f > /dev/null 2>&1

      # Get user function names - filter completion functions (single underscore prefix)
      # but keep double-underscore helpers (e.g. __zsh_like_cd from mise, __pyenv_init)
      typeset +f | grep -vE '^_[^_]' | while read func; do
        typeset -f "$func" >> "$SNAPSHOT_FILE"
      done
      ${getPhaseMarker(markerToken, 'functions_done')}
    `;
  } else {
    content += `
      ${getPhaseMarker(markerToken, 'functions_start')}
      echo "# Functions" >> "$SNAPSHOT_FILE"

      # Force autoload all functions first
      declare -f > /dev/null 2>&1

      # Get user function names - filter completion functions (single underscore prefix)
      # but keep double-underscore helpers (e.g. __zsh_like_cd from mise, __pyenv_init).
      # Bash's declare -f output is directly sourceable, so write it verbatim instead
      # of starting a base64 process for every function during capture and restore.
      # Capture builtin output in a temporary file so the reader stays in this shell;
      # process substitution would fork a child shell on Git Bash.
      builtin compgen -A function >| '${quotedCaptureFile}'
      while IFS= builtin read -r func; do
        [[ "$func" =~ ^_[^_] ]] && continue
        builtin declare -f "$func"
      done < '${quotedCaptureFile}' >> "$SNAPSHOT_FILE"
      ${getPhaseMarker(markerToken, 'functions_done')}
    `;
  }

  // Shell options
  // シェルオプション（zsh は setopt、bash は shopt / set -o の形で書き出す）
  if (isZsh) {
    content += `
      ${getPhaseMarker(markerToken, 'shell_options_start')}
      echo "# Shell Options" >> "$SNAPSHOT_FILE"
      setopt | sed 's/^/setopt /' | head -n 1000 >> "$SNAPSHOT_FILE"
      ${getPhaseMarker(markerToken, 'shell_options_done')}
    `;
  } else {
    content += `
      ${getPhaseMarker(markerToken, 'shell_options_start')}
      echo "# Shell Options" >> "$SNAPSHOT_FILE"

      # shopt and SHELLOPTS are provided by Bash itself. Avoid grep/awk/head
      # pipelines here: process startup is disproportionately expensive in
      # some Git Bash environments.
      builtin shopt -p >> "$SNAPSHOT_FILE"
      snapshot_saved_ifs="$IFS"
      IFS=:
      for snapshot_option in $SHELLOPTS; do
        builtin printf 'set -o %s\\n' "$snapshot_option"
      done >> "$SNAPSHOT_FILE"
      IFS="$snapshot_saved_ifs"
      unset snapshot_saved_ifs snapshot_option

      echo "shopt -s expand_aliases" >> "$SNAPSHOT_FILE"
      ${getPhaseMarker(markerToken, 'shell_options_done')}
    `;
  }

  // User aliases
  // ユーザー定義エイリアス（最大 1000 件。Windows では winpty 経由のエイリアスを除外）
  if (isZsh) {
    content += `
      ${getPhaseMarker(markerToken, 'aliases_start')}
      echo "# Aliases" >> "$SNAPSHOT_FILE"
      alias | sed 's/^alias //g' | sed 's/^/alias -- /' | head -n 1000 >> "$SNAPSHOT_FILE"
      ${getPhaseMarker(markerToken, 'aliases_done')}
    `;
  } else {
    content += `
      ${getPhaseMarker(markerToken, 'aliases_start')}
      echo "# Aliases" >> "$SNAPSHOT_FILE"

      # alias is a Bash builtin. Read its sourceable output in one Bash
      # process instead of starting grep/sed/head for a few lines of text.
      builtin alias -p >| '${quotedCaptureFile}'
      snapshot_alias_count=0
      while IFS= builtin read -r snapshot_alias_definition; do
        # Filter out winpty aliases on Windows to avoid "stdin is not a tty".
        if { [[ "$OSTYPE" == "msys" ]] || [[ "$OSTYPE" == "cygwin" ]]; } &&
          [[ "$snapshot_alias_definition" == *"='winpty "* ]]; then
          continue
        fi
        builtin printf 'alias -- %s\\n' "\${snapshot_alias_definition#alias }"
        snapshot_alias_count=$((snapshot_alias_count + 1))
        ((snapshot_alias_count >= 1000)) && break
      done < '${quotedCaptureFile}' >> "$SNAPSHOT_FILE"
      : >| '${quotedCaptureFile}'
      unset snapshot_alias_count snapshot_alias_definition

      ${getPhaseMarker(markerToken, 'aliases_done')}
    `;
  }

  return content;
}

// ── Tool shell integrations ──────────────────────────────────────────────
// ── ツールのシェル連携 ──────────────────────────────────────────────

/**
 * Creates a shell function that invokes `binaryPath` with a specific argv[0].
 * This uses the bun-internal ARGV0 dispatch trick: the bun binary checks its
 * argv[0] and runs the embedded tool (rg) that matches.
 *
 * 日本語
 * 特定の argv[0] を付けて `binaryPath` を起動するシェル関数を生成する。
 * bun 内部の ARGV0 ディスパッチの仕組みを使う: bun バイナリは自分の argv[0] を見て、
 * 一致する埋め込みツール（rg）を実行する。
 *
 * 【補足】argv[0] の設定方法がシェルにより異なるため分岐している:
 * zsh / Windows 系（msys, cygwin）は環境変数 ARGV0、bash は `exec -a`。
 * bash ではカレントシェル自体が exec で置き換わらないよう、サブシェル内なら直接 exec、
 * そうでなければ `( ... )` でサブシェルを作ってから exec する。
 */
function createArgv0ShellFunction(
  funcName: string,
  argv0: string,
  binaryPath: string,
): string {
  const quotedPath = quote([binaryPath]);
  return [
    `function ${funcName} {`,
    '  if [[ -n $ZSH_VERSION ]]; then',
    `    ARGV0=${argv0} ${quotedPath} "$@"`,
    '  elif [[ "$OSTYPE" == "msys" ]] || [[ "$OSTYPE" == "cygwin" ]] || [[ "$OSTYPE" == "win32" ]]; then',
    `    ARGV0=${argv0} ${quotedPath} "$@"`,
    '  elif [[ $BASHPID != $$ ]]; then',
    `    exec -a ${argv0} ${quotedPath} "$@"`,
    '  else',
    `    (exec -a ${argv0} ${quotedPath} "$@")`,
    '  fi',
    '}',
  ].join('\n');
}

/**
 * Creates ripgrep shell integration (alias or function).
 * When bundled (argv0 mode), produces a shell function; otherwise a simple alias.
 *
 * 日本語
 * ripgrep のシェル連携（エイリアスまたは関数）を生成する。
 * バンドル版（argv0 モード）ならシェル関数を、そうでなければ単純なエイリアスを返す。
 *
 * 【補足】戻り値の型 `{ type: 'alias' | 'function'; snippet: string }` はユニオン型による
 * 判別用フィールドを持つオブジェクト。Java の enum + フィールドのような使い方。
 */
export function createRipgrepShellIntegration(): {
  type: 'alias' | 'function';
  snippet: string;
} {
  const rgCommand = ripgrepCommand();

  // For embedded ripgrep (bun-internal), we need a shell function that sets argv0
  // 埋め込み ripgrep（bun 内部）の場合は argv0 を設定するシェル関数が必要
  if (rgCommand.argv0) {
    return {
      type: 'function',
      snippet: createArgv0ShellFunction(
        'rg',
        rgCommand.argv0,
        rgCommand.rgPath,
      ),
    };
  }

  // For regular ripgrep, use a simple alias target
  // 通常の ripgrep の場合は、単純なエイリアスの展開先（パス + 引数をシェルクォートしたもの）を使う
  const quotedPath = quote([rgCommand.rgPath]);
  const quotedArgs = rgCommand.rgArgs.map((arg) => quote([arg]));
  const aliasTarget =
    rgCommand.rgArgs.length > 0
      ? `${quotedPath} ${quotedArgs.join(' ')}`
      : quotedPath;

  return { type: 'alias', snippet: aliasTarget };
}

/**
 * Generates tool-specific snapshot content (ripgrep integration, PATH).
 * This content is always included regardless of user configuration.
 *
 * 日本語
 * ツール固有のスナップショット内容（ripgrep 連携、PATH）を生成する。
 * この内容はユーザー設定の有無にかかわらず常に含まれる。
 */
function getToolsSnapshotContent(markerToken: string): string {
  const rgIntegration = createRipgrepShellIntegration();

  let content = '';

  // Check if rg is available, if not create an alias/function to bundled ripgrep.
  // We use a subshell to unalias rg before checking, so that user aliases like
  // `alias rg='rg --smart-case'` don't shadow the real binary check.
  //
  // 日本語
  // rg が使えるか確認し、無ければ同梱 ripgrep へのエイリアス/関数を作る。
  // チェック前にサブシェル内で rg のエイリアスを解除するので、
  // `alias rg='rg --smart-case'` のようなユーザーエイリアスが実バイナリの確認を妨げない。
  content += `
      ${getPhaseMarker(markerToken, 'tool_integrations_start')}
      # Check for rg availability
      echo "# Check for rg availability" >> "$SNAPSHOT_FILE"
      echo "if ! (unalias rg 2>/dev/null; command -v rg) >/dev/null 2>&1; then" >> "$SNAPSHOT_FILE"
  `;

  if (rgIntegration.type === 'function') {
    // For embedded ripgrep, write the function definition using heredoc
    // 埋め込み ripgrep の場合は、ヒアドキュメント（heredoc）で関数定義をそのまま書き出す
    content += `
      cat >> "$SNAPSHOT_FILE" << 'RIPGREP_FUNC_END'
  ${rgIntegration.snippet}
RIPGREP_FUNC_END
    `;
  } else {
    // For regular ripgrep, write a simple alias
    // 通常の ripgrep の場合は単純なエイリアスを書き出す（`'` はクォート内用にエスケープ）
    const escapedSnippet = rgIntegration.snippet.replace(/'/g, "'\\''");
    content += `
      echo '  alias rg='"'${escapedSnippet}'" >> "$SNAPSHOT_FILE"
    `;
  }

  content += `
      echo "fi" >> "$SNAPSHOT_FILE"
      ${getPhaseMarker(markerToken, 'tool_integrations_done')}
      ${getPhaseMarker(markerToken, 'path_start')}
  `;

  if (getPlatform() === 'windows') {
    // Windows: keep shell-internal PATH capture.
    // /proc/$$/cmdline does not exist on Windows, so the original bug
    // does not apply. The login shell also sets up MSYS2 runtime paths
    // (/usr/bin, /bin) that may not be in the parent process's PATH.
    //
    // 日本語
    // Windows: シェル内部の PATH をそのまま取得する。
    // Windows には /proc/$$/cmdline が存在しないため、元のバグ（下記 macOS/Linux 側参照）は起きない。
    // また、ログインシェルは親プロセスの PATH に無いかもしれない MSYS2 ランタイムのパス
    // （/usr/bin, /bin）も設定する。
    content += `

      # Add PATH to the file (captured from login shell — already POSIX format)
      builtin printf 'export PATH=%q\\n' "$PATH" >> "$SNAPSHOT_FILE"
  `;
  } else {
    // macOS/Linux: capture from parent process to avoid /proc/$$/cmdline corruption.
    // macOS/Linux: /proc/$$/cmdline 由来の破損を避けるため、親プロセス（Node）の PATH を使う。
    // 【補足】PATH をヒアドキュメントで書き出すため、終端記号（delimiter）が PATH 文字列中に
    // 偶然含まれないようランダムな値を、衝突しなくなるまで生成し直している。
    const envPath = process.env['PATH'] || '';
    let delimiter: string;
    do {
      delimiter = `PATH_END_${Math.random().toString(36).substring(2, 18)}`;
    } while (envPath.includes(delimiter));
    const quotedPath = quote([envPath]);

    content += `

      # Add PATH (from parent process, not shell-internal $PATH)
      cat >> "$SNAPSHOT_FILE" << '${delimiter}'
export PATH=${quotedPath}
${delimiter}
  `;
  }

  content += `
      ${getPhaseMarker(markerToken, 'path_done')}
  `;

  return content;
}

/**
 * Creates the shell script for capturing environment.
 *
 * 日本語
 * 環境を取得するためのシェルスクリプト全体を組み立てる。
 *
 * 【補足】生成されるスクリプトの流れ:
 * 1. SNAPSHOT_FILE 変数にスナップショットのパスを設定
 * 2. 設定ファイル（.bashrc 等）があれば source（stdin は /dev/null にして対話待ちを防ぐ）
 * 3. スナップショットファイルを作成し、先頭に `unalias -a` を書く
 * 4. ユーザー内容（関数・オプション・エイリアス）とツール内容（rg 連携・PATH）を追記
 * 5. ファイルが作られたか確認し、無ければ exit 1
 */
function getSnapshotScript(
  shellPath: string,
  snapshotFilePath: string,
  configFileExists: boolean,
  markerToken: string,
): string {
  const configFile = getConfigFile(shellPath);
  const isZsh = configFile.endsWith('.zshrc');

  // On Windows, convert native paths to POSIX format for use inside bash.
  // e.g., C:\Users\foo\.qwen\snapshots\... → /c/Users/foo/.qwen/...
  // Windows ではネイティブパスを bash 内で使える POSIX 形式に変換する。
  // 例: C:\Users\foo\.qwen\snapshots\... → /c/Users/foo/.qwen/...
  const isWindows = getPlatform() === 'windows';
  const shellSnapshotPath = isWindows
    ? windowsPathToPosixPath(snapshotFilePath)
    : snapshotFilePath;
  const shellConfigFile = isWindows
    ? windowsPathToPosixPath(configFile)
    : configFile;

  // Generate the user content and tools content
  // ユーザー内容とツール内容を生成する（設定ファイルが無い bash では alias 展開だけ強制的に有効化）
  const userContent = configFileExists
    ? getUserSnapshotContent(
        configFile,
        markerToken,
        `${shellSnapshotPath}.capture`,
      )
    : !isZsh
      ? // Manually force alias expansion in bash when no config file （設定ファイルが無い bash ではエイリアス展開を手動で有効化）
        'echo "shopt -s expand_aliases" >> "$SNAPSHOT_FILE"'
      : '';
  const toolsContent = getToolsSnapshotContent(markerToken);

  // Shell-quote the snapshot path (already in POSIX format on Windows)
  // スナップショットのパスをシェル用にクォートする（Windows では既に POSIX 形式）
  const quotedSnapshotPath = shellSnapshotPath.replace(/'/g, "'\\''");

  const script = `SNAPSHOT_FILE='${quotedSnapshotPath}'
      ${getPhaseMarker(markerToken, 'shell_ready')}
      ${
        configFileExists
          ? `${getPhaseMarker(markerToken, 'config_source_start')}
      source "${shellConfigFile}" < /dev/null
      ${getPhaseMarker(markerToken, 'config_source_done')}`
          : `${getPhaseMarker(markerToken, 'config_source_skipped')}
      # No user config file to source`
      }

      # Create/clear the snapshot file
      ${getPhaseMarker(markerToken, 'snapshot_file_start')}
      echo "# Snapshot file" >| "$SNAPSHOT_FILE"

      # Unset all aliases to avoid conflicts with functions
      echo "# Unset all aliases to avoid conflicts with functions" >> "$SNAPSHOT_FILE"
      echo "unalias -a 2>/dev/null || true" >> "$SNAPSHOT_FILE"
      ${getPhaseMarker(markerToken, 'snapshot_file_done')}

      ${userContent}

      ${toolsContent}

      # Verify snapshot was created
      ${getPhaseMarker(markerToken, 'verify_start')}
      if [ ! -f "$SNAPSHOT_FILE" ]; then
        echo "Error: Snapshot file was not created at $SNAPSHOT_FILE" >&2
        exit 1
      fi
      ${getPhaseMarker(markerToken, 'verify_done')}
    `;

  return script;
}

/**
 * Returns the directory for snapshot files.
 * Defaults to `<config-root>/shell-snapshots/`.
 * Can be overridden for testing.
 *
 * 日本語
 * スナップショットファイルを置くディレクトリを返す。
 * 既定は `<config-root>/shell-snapshots/`。テスト用に上書きできる（setSnapshotsDir）。
 */
let _snapshotsDir: string | undefined;

export function setSnapshotsDir(dir: string): void {
  _snapshotsDir = dir;
}

export function getSnapshotsDir(): string {
  if (_snapshotsDir) return _snapshotsDir;
  return path.join(getConfigHomeDir(), 'shell-snapshots');
}

/** Test helper — reset the snapshots directory. （テスト用ヘルパー: スナップショットディレクトリの上書きを解除する） */
export function _resetSnapshotsDirForTest(): void {
  _snapshotsDir = undefined;
}

/**
 * Creates and saves a shell environment snapshot by loading the user's
 * shell configuration.
 *
 * This function:
 * 1. Identifies the user's shell config file (.zshrc, .bashrc, etc.)
 * 2. Creates a temporary script that sources this configuration
 * 3. Captures functions, shell options, aliases, and PATH
 * 4. Saves the snapshot to a file that can be sourced by subsequent commands
 *
 * 日本語
 * ユーザーのシェル設定を読み込んでシェル環境のスナップショットを作成・保存する。
 *
 * この関数は次を行う:
 * 1. ユーザーのシェル設定ファイル（.zshrc, .bashrc など）を特定する
 * 2. その設定を source する一時スクリプトを作る
 * 3. 関数・シェルオプション・エイリアス・PATH を取得する
 * 4. 後続コマンドが source できるファイルへスナップショットを保存する
 *
 * 【補足】非同期処理の構造:
 * - `new Promise((resolve) => ...)` の中で子プロセスを spawn し、イベント（exit/close/error）と
 *   タイマー（slowTimer / hardTimeout）と AbortSignal の 3 系統から終了を待つ。
 * - どの経路で終わっても finish() を一度だけ呼ぶ（completed フラグで二重 resolve を防止）。
 * - 失敗・中断・タイムアウトでは例外を投げず undefined を返す（呼び出し側はログインシェルへフォールバック）。
 * - 成功時は registerSnapshotCleanup() でプロセス終了時の削除を登録する。
 *
 * @param binShell - Path to the shell binary.（シェルバイナリのパス）
 * @returns Promise resolving to the snapshot file path, or undefined on failure.（スナップショットファイルのパス。失敗時は undefined）
 */
export async function createAndSaveSnapshot(
  binShell: string,
  options?: {
    signal?: AbortSignal;
  },
): Promise<string | undefined> {
  if (options?.signal?.aborted) {
    return undefined;
  }

  const shellType = binShell.includes('zsh')
    ? 'zsh'
    : binShell.includes('bash')
      ? 'bash'
      : 'sh';

  try {
    const configFile = getConfigFile(binShell);
    const configFileExists = await pathExists(configFile);

    // Create unique snapshot path with timestamp and random ID
    // タイムスタンプとランダム ID で一意なスナップショットパスを作る（複数セッション同時実行でも衝突しない）
    const timestamp = Date.now();
    const randomId = Math.random().toString(36).substring(2, 8);
    const snapshotsDir = getSnapshotsDir();
    const shellSnapshotPath = path.join(
      snapshotsDir,
      `snapshot-${shellType}-${timestamp}-${randomId}.sh`,
    );
    const shellSnapshotCapturePath = `${shellSnapshotPath}.capture`;

    runLogger.debug(
      `[ShellSnapshot] creating snapshot: shell=${binShell}, type=${shellType}, ` +
        `configExists=${configFileExists}, path=${shellSnapshotPath}`,
    );

    // Ensure snapshots directory exists
    // スナップショット用ディレクトリが無ければ作成する
    await mkdir(snapshotsDir, { recursive: true });

    // 【補足】フェーズマーカーの識別子。ランダム ID を含めることで、.bashrc 等の通常出力と
    // 誤って一致しないようにしている。

    const markerToken = `__${BRAND_FIXED_ENV_PREFIX}SNAPSHOT_PHASE_${randomId}__`;
    const snapshotScript = getSnapshotScript(
      binShell,
      shellSnapshotPath,
      configFileExists,
      markerToken,
    );

    const startedAt = Date.now();

    return await new Promise((resolve) => {
      let child: ChildProcess | undefined;
      let completed = false;
      let abortRequested = false;
      let slowThresholdReached = false;
      let hardTimeoutReached = false;
      let hardTimeoutAt: number | undefined;
      let childExitAt: number | undefined;
      let childCloseAt: number | undefined;
      let markerRemainder = '';
      const stderrDiagnostics = new ShellErrorDiagnostics();

      const phaseTimings: Array<{
        phase: string;
        elapsedMs: number;
      }> = [{ phase: 'spawn_requested', elapsedMs: 0 }];
      const seenPhases = new Set(['spawn_requested']);

      const recordPhase = (phase: string) => {
        if (seenPhases.has(phase)) {
          return;
        }
        seenPhases.add(phase);
        phaseTimings.push({
          phase,
          elapsedMs: Date.now() - startedAt,
        });
      };

      // 【補足】stdout はチャンク単位で届くため、マーカーが 2 つのチャンクにまたがる可能性がある。
      // 前回チャンクの末尾（マーカー長 + 64 文字）を markerRemainder に残し、次回の先頭に連結して検索する。
      // 同じフェーズが二重に記録されないよう recordPhase() 側で seenPhases を使って重複排除している。
      const parsePhaseMarkers = (output: string | Buffer) => {
        const text = markerRemainder + output.toString();
        const markerPattern = new RegExp(`${markerToken}:([a-z_]+)`, 'g');
        for (const match of text.matchAll(markerPattern)) {
          if (match[1]) {
            recordPhase(match[1]);
          }
        }
        markerRemainder = text.slice(-(markerToken.length + 64));
      };

      const formatPhaseTimings = () =>
        phaseTimings
          .map(({ phase, elapsedMs }) => `${phase}@${elapsedMs}`)
          .join('>');

      const formatProgress = (now: number) => {
        const lastPhase = phaseTimings.at(-1) ?? phaseTimings[0];
        const lastPhaseAt = startedAt + lastPhase.elapsedMs;
        return (
          `last_phase=${lastPhase.phase}, ` +
          `phase_elapsed_ms=${now - lastPhaseAt}, ` +
          `phases=${formatPhaseTimings()}`
        );
      };

      const cleanupFailedSnapshot = async (): Promise<void> => {
        await deleteSnapshot(shellSnapshotCapturePath);
        await deleteSnapshot(shellSnapshotPath);
      };

      // 【補足】子プロセスだけでなく、.bashrc から起動された孫プロセスも含めたプロセスグループ全体を終了させる。
      // spawn 時に detached: true（Windows 以外）にしているので、子がプロセスグループのリーダーになる。
      const terminateProcessTree = async (
        signal: NodeJS.Signals,
      ): Promise<boolean | undefined> => {
        const pid = child?.pid;
        if (pid === undefined) {
          return child?.kill(signal);
        }

        let fallbackKillResult: boolean | undefined;
        try {
          await killProcessGroup({
            pid,
            signal,
            isLeaderExited: () =>
              childExitAt !== undefined ||
              child?.exitCode != null ||
              child?.signalCode != null,
          });
        } finally {
          // Preserve the leader fallback even when tree termination rejects.
          // The caller still logs that the process tree could not be stopped.
          // プロセスツリーの終了が reject しても、リーダー（子プロセス）単体への kill は必ず試みる。
          // 呼び出し側はプロセスツリーを止められなかったことを別途ログに残す。
          fallbackKillResult =
            childExitAt === undefined ? child?.kill(signal) : undefined;
        }
        return fallbackKillResult;
      };

      // 【補足】slowTimer は警告ログを出すだけで処理は止めない。hardTimeout は処理を打ち切る。
      const slowTimer = setTimeout(() => {
        const now = Date.now();
        slowThresholdReached = true;
        runLogger.warn(
          `[ShellSnapshot] slow: duration_ms=${now - startedAt}, ` +
            `timer_delay_ms=${Math.max(
              0,
              now - startedAt - SNAPSHOT_SLOW_THRESHOLD_MS,
            )}, ` +
            `${formatProgress(now)}, child_pid=${child?.pid ?? 'unknown'}, ` +
            `shell=${binShell}, configFile=${configFile}`,
        );
      }, SNAPSHOT_SLOW_THRESHOLD_MS);

      const hardTimeout = setTimeout(() => {
        if (completed) {
          return;
        }
        const now = Date.now();
        hardTimeoutReached = true;
        hardTimeoutAt = now;
        runLogger.warn(
          `[ShellSnapshot] hard timeout reached: duration_ms=${now - startedAt}, ` +
            `timer_delay_ms=${Math.max(
              0,
              now - startedAt - SNAPSHOT_HARD_TIMEOUT_MS,
            )}, ` +
            `${formatProgress(now)}, child_pid=${child?.pid ?? 'unknown'}`,
        );
        runLogger.warn(
          `[ShellSnapshot] hard timeout kill requested: ` +
            `duration_ms=${Date.now() - startedAt}, ` +
            `child_pid=${child?.pid ?? 'unknown'}, ` +
            'kill_strategy=process_tree',
        );
        // Preserve the fail-open contract even if process-tree termination
        // never produces a child close event (observed with Git Bash on Windows).
        // プロセスツリーの終了後も子の close イベントが来ない場合（Windows の Git Bash で観測）でも、
        // 「失敗したら開いたまま進む（fail-open）」契約を守るため、先に undefined で確定させる。
        void finish(undefined);
        void terminateProcessTree('SIGKILL')
          .then((fallbackKillResult) => {
            runLogger.warn(
              `[ShellSnapshot] hard timeout kill completed: ` +
                `duration_ms=${Date.now() - startedAt}, ` +
                `child_pid=${child?.pid ?? 'unknown'}, ` +
                `fallback_kill_result=${String(fallbackKillResult)}`,
            );
          })
          .catch((error: unknown) => {
            runLogger.warn(
              `[ShellSnapshot] hard timeout kill failed: ` +
                `duration_ms=${Date.now() - startedAt}, ` +
                `child_pid=${child?.pid ?? 'unknown'}, ` +
                `error_name=${error instanceof Error ? error.name : 'unknown'}`,
            );
          })
          .finally(() => {
            // The child may write again between the initial fail-open cleanup
            // and process-tree termination completing.
            // 最初の fail-open 時の後片付けからプロセスツリー終了までの間に、子が再び書き込むことがあるため、
            // 終了後にもう一度ファイルを削除する。
            void cleanupFailedSnapshot();
          });
      }, SNAPSHOT_HARD_TIMEOUT_MS);

      const onAbort = () => {
        if (completed) {
          return;
        }
        abortRequested = true;
        // Snapshot creation is optional. Settle independently of process
        // termination so a missing child close cannot block the provider.
        // スナップショット作成は任意機能。子の close が来なくても呼び出し元（bashProvider）を
        // 待たせないよう、プロセス終了とは独立して結果を確定させる。
        void finish(undefined);
        void terminateProcessTree('SIGTERM')
          .catch((error: unknown) => {
            runLogger.warn(
              `[ShellSnapshot] abort kill failed: ` +
                `duration_ms=${Date.now() - startedAt}, ` +
                `child_pid=${child?.pid ?? 'unknown'}, ` +
                `error_name=${error instanceof Error ? error.name : 'unknown'}`,
            );
          })
          .finally(() => {
            void cleanupFailedSnapshot();
          });
      };

      const clearWatchers = () => {
        clearTimeout(slowTimer);
        clearTimeout(hardTimeout);
        options?.signal?.removeEventListener('abort', onAbort);
      };

      // 【補足】Promise を確定させる唯一の出口。タイマー・abort リスナーを解除し、一時ファイル（.capture）を削除、
      // 失敗時は作りかけのスナップショットも削除してから resolve する。
      const finish = async (result: string | undefined): Promise<void> => {
        if (completed) {
          return;
        }
        completed = true;
        clearWatchers();
        if (!result) {
          runLogger.warn(
            `[ShellSnapshot] fallback=login_shell, ${formatProgress(Date.now())}, ` +
              stderrDiagnostics.summary(),
          );
        }
        await deleteSnapshot(shellSnapshotCapturePath);
        if (!result) {
          await deleteSnapshot(shellSnapshotPath);
        }
        resolve(result);
      };

      if (options?.signal?.aborted) {
        abortRequested = true;
        void finish(undefined);
        return;
      }

      let spawnError: Error | undefined;

      // 【補足】子プロセスの close 後に呼ばれ、終了コード・シグナル・中断・タイムアウトから成否を判定する。
      // 成功扱いでも、スナップショットファイルが空・stat 失敗なら undefined を返す。
      const completeSnapshot = async (
        code: number | null,
        signal: NodeJS.Signals | null,
      ): Promise<void> => {
        const completedAt = Date.now();
        const durationMs = completedAt - startedAt;
        const processTiming =
          `child_exit_ms=${
            childExitAt === undefined ? 'pending' : childExitAt - startedAt
          }, ` +
          `child_close_ms=${
            childCloseAt === undefined ? 'pending' : childCloseAt - startedAt
          }, ` +
          `timeout_to_completion_ms=${
            hardTimeoutAt === undefined ? 'n/a' : completedAt - hardTimeoutAt
          }`;
        const failed =
          spawnError !== undefined ||
          code !== 0 ||
          signal !== null ||
          abortRequested ||
          hardTimeoutReached;

        if (failed) {
          const outcome = abortRequested
            ? 'cancelled'
            : hardTimeoutReached
              ? 'timeout'
              : 'failed';
          runLogger.warn(
            `[ShellSnapshot] ${outcome}: duration_ms=${durationMs}, ` +
              `${formatProgress(completedAt)}, ${processTiming}, ` +
              `error_name=${spawnError?.name ?? 'Error'}`,
          );
          runLogger.warn(
            `[ShellSnapshot] error details: code=${String(code)}, ` +
              `signal=${String(signal)}, killed=${String(child?.killed)}, ` +
              `shell=${binShell}, configFile=${configFile}, ` +
              `configExists=${configFileExists}`,
          );
          await finish(undefined);
          return;
        }

        try {
          const snapshotStat = await stat(shellSnapshotPath);
          if (snapshotStat.size > 0) {
            const logSuccess = slowThresholdReached
              ? runLogger.log.bind(runLogger)
              : runLogger.debug.bind(runLogger);
            logSuccess(
              `[ShellSnapshot] success: duration_ms=${durationMs}, ` +
                `${formatProgress(completedAt)}, ${processTiming}, ` +
                `path=${shellSnapshotPath}, size_bytes=${snapshotStat.size}`,
            );
            registerSnapshotCleanup(shellSnapshotPath);
            await finish(shellSnapshotPath);
            return;
          }

          runLogger.warn(
            `[ShellSnapshot] failed: duration_ms=${durationMs}, ` +
              'reason=empty_snapshot',
          );
        } catch {
          runLogger.warn(
            `[ShellSnapshot] failed: duration_ms=${durationMs}, ` +
              'reason=stat_failed',
          );
        }
        await finish(undefined);
      };

      // 【補足】`-l`（ログインシェル）で起動するので /etc/profile 等も読み込まれる。
      // GIT_EDITOR=true は .bashrc 内の git 操作がエディタ起動で止まるのを防ぐため。
      // detached は Windows 以外で新しいプロセスグループを作り、後でグループごと kill できるようにする。
      try {
        child = spawn(binShell, ['-c', '-l', snapshotScript], {
          env: {
            ...process.env,
            SHELL: binShell,
            GIT_EDITOR: 'true',
          },
          windowsHide: true,
          detached: getPlatform() !== 'windows',
          stdio: ['ignore', 'pipe', 'pipe'],
        });
      } catch (error) {
        runLogger.warn(
          `[ShellSnapshot] failed: duration_ms=${Date.now() - startedAt}, ` +
            `error_name=${error instanceof Error ? error.name : 'unknown'}, ` +
            `error_code=${(error as NodeJS.ErrnoException)?.code ?? 'unknown'}`,
        );
        void finish(undefined);
        return;
      }

      recordPhase('process_spawned');
      child.stdout?.on('data', parsePhaseMarkers);
      child.stderr?.on('data', (chunk: Buffer | string) => {
        stderrDiagnostics.append(chunk);
      });
      child.once('error', (error) => {
        spawnError = error;
        runLogger.warn(
          `[ShellSnapshot] spawn failed: error_code=${(error as NodeJS.ErrnoException).code ?? 'unknown'}`,
        );
      });
      child.once('exit', (code, signal) => {
        const now = Date.now();
        childExitAt = now;
        const message =
          `[ShellSnapshot] child exit: duration_ms=${now - startedAt}, ` +
          `timeout_to_exit_ms=${
            hardTimeoutAt === undefined ? 'n/a' : now - hardTimeoutAt
          }, code=${String(code)}, signal=${String(signal)}, ` +
          `${formatProgress(now)}, child_pid=${child?.pid ?? 'unknown'}`;
        if (hardTimeoutReached) {
          runLogger.warn(message);
        } else {
          runLogger.debug(message);
        }
      });
      child.once('close', (code, signal) => {
        const now = Date.now();
        childCloseAt = now;
        clearTimeout(slowTimer);
        clearTimeout(hardTimeout);
        const message =
          `[ShellSnapshot] child close: duration_ms=${now - startedAt}, ` +
          `timeout_to_close_ms=${
            hardTimeoutAt === undefined ? 'n/a' : now - hardTimeoutAt
          }, code=${String(code)}, signal=${String(signal)}, ` +
          `${formatProgress(now)}, child_pid=${child?.pid ?? 'unknown'}`;
        if (hardTimeoutReached) {
          runLogger.warn(message);
        } else {
          runLogger.debug(message);
        }
        void completeSnapshot(code, signal);
      });

      // 【補足】spawn の間に中断された可能性があるため、リスナー登録前に再確認する。
      if (options?.signal?.aborted) {
        onAbort();
      } else {
        options?.signal?.addEventListener('abort', onAbort, { once: true });
      }
    });
  } catch {
    return undefined;
  }
}

/**
 * Deletes a snapshot file. Call on CLI exit for cleanup.
 *
 * 日本語
 * スナップショットファイルを削除する。CLI 終了時の後片付けで呼ぶ。
 */
export async function deleteSnapshot(snapshotPath: string): Promise<void> {
  try {
    await unlink(snapshotPath);
  } catch {
    // File may already be deleted
    // ファイルは既に削除済みの可能性がある（エラーは無視）
  }
}

/**
 * Registers a process exit handler that deletes the given snapshot file.
 * This ensures user environment data does not linger on disk after the
 * CLI session ends.
 *
 * 日本語
 * 指定のスナップショットファイルを削除するプロセス終了ハンドラーを登録する。
 * これにより、CLI セッション終了後にユーザーの環境データがディスクに残らない。
 *
 * 【補足】'exit' イベントのハンドラーでは非同期処理が実行されないため、同期版の unlinkSync を使う。
 * 同じパスを二重登録しないよう registeredSnapshots で管理している。
 */
const registeredSnapshots = new Set<string>();

export function registerSnapshotCleanup(snapshotPath: string): void {
  if (registeredSnapshots.has(snapshotPath)) return;
  registeredSnapshots.add(snapshotPath);
  const handler = () => {
    try {
      unlinkSync(snapshotPath);
    } catch {
      // Ignore — file may already be deleted or process dying.
      // 無視する — ファイルが既に削除済みか、プロセスが終了処理中のため。
    }
  };
  process.once('exit', handler);
}

/**
 * Checks if a snapshot file still exists (for invalidation detection).
 *
 * 日本語
 * スナップショットファイルがまだ存在するか確認する（外部から削除された場合に作り直すための無効化検知用）。
 */
export async function snapshotExists(snapshotPath: string): Promise<boolean> {
  return pathExists(snapshotPath);
}
