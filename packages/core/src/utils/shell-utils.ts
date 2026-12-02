/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割:
// シェルコマンド文字列を扱う低レベルなユーティリティ群（文字列ベースの字句解析が中心。
// tree-sitter による AST 解析は shellAstParser.ts 側）。主な機能:
//   - 実行シェルの決定（getShellConfiguration: bash / cmd.exe / PowerShell）と引数エスケープ
//   - 複合コマンドの分割（splitCommands）とルートコマンドの抽出（getCommandRoot）
//   - `bash -c '...'` 等のラッパー剥がし（stripShellWrapper）、Monitor ツール用の正規化
//   - 自分自身（qwen プロセス）を kill するコマンドの検出（detectSelfKillCommand）
//   - コマンド置換 `$(...)` / バッククォートの検出と警告文の生成
//   - 権限チェック（checkCommandPermissions / isCommandAllowed）、外部コマンド実行ヘルパー
// 主な呼び出し元: packages/core/src/tools/shell.ts（シェルツール本体）、tools/monitor.ts、
// permissions/permission-manager.ts、services/cron-gate.ts、services/shellExecutionService.ts、
// packages/cli/src/services/prompt-processors/shellProcessor.ts（!{...} 展開）。
// 全体の設計方針: モデル（LLM）が生成したコマンドは信頼できない入力なので、解析が曖昧な場合は
// 「権限確認を求める／拒否する」側に倒す（fail closed）。

import type { AnyDeclarativeTool, AnyToolInvocation } from '../tools/tools.js';
import type { Config } from '../config/config.js';
import os from 'node:os';
import path from 'node:path';
import { parse, quote } from 'shell-quote';
import { isTool } from './is-tool.js';
import { isShellCommandReadOnly } from './shellReadOnlyChecker.js';
import {
  execFile,
  execFileSync,
  type ExecFileOptions,
} from 'node:child_process';
import { accessSync, constants as fsConstants } from 'node:fs';
import { resolveWorkspacePath } from './workspaceContext.js';

// 【補足】シェルツールの別名。ツール名（run_shell_command）とクラス名（ShellTool）のどちらで
// パターンが書かれていても一致させるために使う。
const SHELL_TOOL_NAMES = ['run_shell_command', 'ShellTool'];

/**
 * Checks if a tool invocation matches any of a list of patterns.
 *
 * 日本語
 * ツール呼び出しが、パターンのリストのいずれかに一致するかを調べる。
 *
 * 【補足】引数付きパターンは run_shell_command の command 引数に対してのみ評価され、
 * 「完全一致」または「パターン + 空白 で始まる」場合に一致する（`git status` は
 * `git statusx` には一致しない）。
 * 呼び出し元: このファイル内の checkCommandPermissions()（セッション許可リストや、
 * PermissionManager が無い場合の旧来の許可／拒否リストとの照合）。
 *
 * @param toolOrToolName The tool object or the name of the tool being invoked. （呼び出されるツールのオブジェクト、またはツール名）
 * @param invocation The invocation object for the tool. （ツールの呼び出しオブジェクト）
 * @param patterns A list of patterns to match against. （照合するパターンのリスト）
 *   Patterns can be:
 *   - A tool name (e.g., "ReadFileTool") to match any invocation of that tool.
 *   - A tool name with a prefix (e.g., "ShellTool(git status)") to match
 *     invocations where the arguments start with that prefix.
 *   （パターンには次の形式がある:
 *    - ツール名のみ（例: "ReadFileTool"）: そのツールのあらゆる呼び出しに一致
 *    - ツール名 + 接頭辞（例: "ShellTool(git status)"）: 引数がその接頭辞で始まる呼び出しに一致）
 * @returns True if the invocation matches any pattern, false otherwise. （いずれかに一致すれば true、それ以外は false）
 */
export function doesToolInvocationMatch(
  toolOrToolName: AnyDeclarativeTool | string,
  invocation: AnyToolInvocation,
  patterns: string[],
): boolean {
  let toolNames: string[];
  if (isTool(toolOrToolName)) {
    toolNames = [toolOrToolName.name, toolOrToolName.constructor.name];
  } else {
    toolNames = [toolOrToolName as string];
  }

  if (toolNames.some((name) => SHELL_TOOL_NAMES.includes(name))) {
    toolNames = [...new Set([...toolNames, ...SHELL_TOOL_NAMES])];
  }

  for (const pattern of patterns) {
    const openParen = pattern.indexOf('(');

    if (openParen === -1) {
      // No arguments, just a tool name
      // 引数なし、ツール名だけのパターン
      if (toolNames.includes(pattern)) {
        return true;
      }
      continue;
    }

    const patternToolName = pattern.substring(0, openParen);
    if (!toolNames.includes(patternToolName)) {
      continue;
    }

    if (!pattern.endsWith(')')) {
      continue;
    }

    const argPattern = pattern.substring(openParen + 1, pattern.length - 1);

    if (
      'command' in invocation.params &&
      toolNames.includes('run_shell_command')
    ) {
      const argValue = String(
        (invocation.params as { command: string }).command,
      );
      if (argValue === argPattern || argValue.startsWith(argPattern + ' ')) {
        return true;
      }
    }
  }

  return false;
}

/**
 * An identifier for the shell type.
 *
 * 日本語
 * シェルの種類を表す識別子。
 */
export type ShellType = 'cmd' | 'powershell' | 'bash';

/**
 * Defines the configuration required to execute a command string within a specific shell.
 *
 * 日本語
 * 特定のシェルでコマンド文字列を実行するために必要な設定を定義する。
 * 【補足】実行時は spawn(executable, [...argsPrefix, commandString]) の形で使われる
 * （例: bash なら `bash -c "<command>"`）。呼び出し元: services/shellExecutionService.ts 等。
 */
export interface ShellConfiguration {
  /** The path or name of the shell executable (e.g., 'bash', 'cmd.exe'). （シェル実行ファイルのパスまたは名前（例: 'bash'、'cmd.exe'）。） */
  executable: string;
  /**
   * The arguments required by the shell to execute a subsequent string argument.
   *
   * 日本語
   * 後続の文字列引数をコマンドとして実行させるために、シェルに渡す必要のある引数（例: ['-c']）。
   */
  argsPrefix: string[];
  /** An identifier for the shell type. （シェルの種類の識別子。） */
  shell: ShellType;
}

// 【補足】Git Bash のパス探索結果のキャッシュ（ファイルシステム探索を毎回しないため）。
let cachedBashPath: string | undefined;
// 【補足】`FOO=bar` 形式の環境変数代入トークンを判定する正規表現。
const ENV_ASSIGNMENT_REGEX = /^[A-Za-z_][A-Za-z0-9_]*=/;

/**
 * Attempts to find the Git Bash executable path on Windows.
 * Checks common installation locations and PATH.
 * @returns The path to bash.exe if found, or 'bash' as fallback.
 *
 * 日本語
 * Windows 上で Git Bash の実行ファイルのパスを探す。
 * PATH と一般的なインストール先を調べる。
 * 戻り値: 見つかれば bash.exe のパス、見つからなければフォールバックとして 'bash'。
 * 【補足】accessSync(X_OK) は実行可能でなければ例外を投げるため、try/catch で「存在確認」している。
 */
function findGitBashPath(): string {
  // Return cached result if available
  // キャッシュ済みならその結果を返す
  if (cachedBashPath) {
    return cachedBashPath;
  }

  // Search in PATH directories
  // PATH 上のディレクトリを探索する
  const pathEnv = process.env['PATH'] || '';
  const pathDirs = pathEnv.split(path.delimiter).filter(Boolean);

  for (const dir of pathDirs) {
    const bashPath = path.join(dir, 'bash.exe');
    try {
      accessSync(bashPath, fsConstants.X_OK);
      cachedBashPath = bashPath;
      return bashPath;
    } catch {
      // Continue searching
      // 探索を続ける
    }
  }

  // Check common Git Bash installation locations
  // Git Bash の一般的なインストール先を調べる
  const commonPaths = [
    path.join('C:', 'Program Files', 'Git', 'bin', 'bash.exe'),
    path.join('C:', 'Program Files', 'Git', 'usr', 'bin', 'bash.exe'),
    path.join('C:', 'Program Files (x86)', 'Git', 'bin', 'bash.exe'),
    path.join('C:', 'Program Files (x86)', 'Git', 'usr', 'bin', 'bash.exe'),
    path.join(
      process.env['ProgramFiles'] || path.join('C:', 'Program Files'),
      'Git',
      'bin',
      'bash.exe',
    ),
    path.join(
      process.env['ProgramFiles(x86)'] ||
        path.join('C:', 'Program Files (x86)'),
      'Git',
      'bin',
      'bash.exe',
    ),
  ];

  for (const bashPath of commonPaths) {
    try {
      accessSync(bashPath, fsConstants.X_OK);
      cachedBashPath = bashPath;
      return bashPath;
    } catch {
      // Continue searching
      // 探索を続ける
    }
  }

  // Fallback to 'bash' and let the system handle it
  // 'bash' にフォールバックし、解決はシステムに任せる
  cachedBashPath = 'bash';
  return 'bash';
}

/**
 * Determines the appropriate shell configuration for the current platform.
 *
 * This ensures we can execute command strings predictably and securely across platforms
 * using the `spawn(executable, [...argsPrefix, commandString], { shell: false })` pattern.
 *
 * 日本語
 * 現在のプラットフォームに適したシェル設定を決定する。
 *
 * `spawn(executable, [...argsPrefix, commandString], { shell: false })` というパターンで、
 * プラットフォームをまたいで予測可能かつ安全にコマンド文字列を実行できるようにする。
 *
 * 【補足】判定順: Windows 上の Git Bash/MSYS2 → bash、ComSpec が PowerShell → PowerShell、
 * その他の Windows → cmd.exe、Unix 系 → bash。
 * 呼び出し元: services/shellExecutionService.ts、tools/shell.ts、hooks/hookRunner.ts など。
 *
 * @returns The ShellConfiguration for the current environment. （現在の環境の ShellConfiguration）
 */
export function getShellConfiguration(): ShellConfiguration {
  if (isWindows()) {
    // Detect Git Bash / MSYS2 / MinTTY environments
    // These environments should use bash instead of cmd/PowerShell
    //
    // 日本語
    // Git Bash / MSYS2 / MinTTY 環境を検出する。
    // これらの環境では cmd/PowerShell ではなく bash を使うべき。
    const msystem = process.env['MSYSTEM'];
    const term = process.env['TERM'] || '';
    const isGitBash =
      msystem?.startsWith('MINGW') ||
      msystem?.startsWith('MSYS') ||
      term.includes('msys') ||
      term.includes('cygwin');

    if (isGitBash) {
      return {
        executable: findGitBashPath(),
        argsPrefix: ['-c'],
        shell: 'bash',
      };
    }

    const comSpec = process.env['ComSpec'] || 'cmd.exe';
    const executable = comSpec.toLowerCase();

    if (
      executable.endsWith('powershell.exe') ||
      executable.endsWith('pwsh.exe')
    ) {
      // For PowerShell, the arguments are different.
      // -NoProfile: Speeds up startup.
      // -Command: Executes the following command.
      //
      // 日本語
      // PowerShell では引数が異なる。
      // -NoProfile: プロファイルを読まず起動を速くする。
      // -Command: 続く文字列をコマンドとして実行する。
      return {
        executable: comSpec,
        argsPrefix: ['-NoProfile', '-Command'],
        shell: 'powershell',
      };
    }

    // Default to cmd.exe for anything else on Windows.
    // Flags for CMD:
    // /d: Skip execution of AutoRun commands.
    // /s: Modifies the treatment of the command string (important for quoting).
    // /c: Carries out the command specified by the string and then terminates.
    //
    // 日本語
    // Windows のそれ以外の場合は cmd.exe をデフォルトとする。
    // CMD 用のフラグ:
    // /d: AutoRun コマンドの実行をスキップする。
    // /s: コマンド文字列の扱いを変える（引用符の処理に重要）。
    // /c: 文字列で指定したコマンドを実行し、その後終了する。
    return {
      executable: comSpec,
      argsPrefix: ['/d', '/s', '/c'],
      shell: 'cmd',
    };
  }

  // Unix-like systems (Linux, macOS)
  // Unix 系システム（Linux、macOS）
  return { executable: 'bash', argsPrefix: ['-c'], shell: 'bash' };
}

/**
 * Export the platform detection constant for use in process management (e.g., killing processes).
 *
 * 日本語
 * プロセス管理（例: プロセスの kill）で使うため、プラットフォーム判定を公開する。
 * 【補足】定数ではなくアロー関数なので、テストで os.platform() をモックすれば結果が変わる。
 */
export const isWindows = () => os.platform() === 'win32';

/**
 * The name the model should see for a shell: the executable a command
 * actually runs under, not the platform's usual shell. PowerShell is named by
 * its real executable so `pwsh` is not described as Windows PowerShell 5.1.
 *
 * 日本語
 * モデル（LLM）に見せるシェル名: プラットフォームの通常のシェルではなく、コマンドが実際に
 * 実行される実行ファイル名。PowerShell は実際の実行ファイル名で示し、`pwsh`（PowerShell 7 系）が
 * Windows PowerShell 5.1 と説明されないようにする。
 * 【補足】default 節の `never` 型代入は網羅性チェック（exhaustive check）。ShellType に値が
 * 追加されて case が漏れるとコンパイルエラーになる（Java の switch 式の網羅性に近い）。
 */
export function getShellDisplayName({
  executable,
  shell,
}: ShellConfiguration): string {
  switch (shell) {
    case 'cmd':
      return 'cmd.exe';
    case 'powershell': {
      const basename = path.win32.basename(executable).toLowerCase();
      return basename === 'pwsh.exe' ? 'pwsh.exe' : 'powershell.exe';
    }
    case 'bash':
      return 'bash';
    default: {
      const _exhaustive: never = shell;
      return _exhaustive;
    }
  }
}

/**
 * Escapes a string so that it can be safely used as a single argument
 * in a shell command, preventing command injection.
 *
 * 日本語
 * 文字列をシェルコマンド内の 1 つの引数として安全に使えるようエスケープし、
 * コマンドインジェクションを防ぐ。
 *
 * @param arg The argument string to escape. （エスケープする引数文字列）
 * @param shell The type of shell the argument is for. （その引数を渡すシェルの種類）
 * @returns The shell-escaped string. （シェル用にエスケープ済みの文字列）
 */
export function escapeShellArg(arg: string, shell: ShellType): string {
  if (!arg) {
    return '';
  }

  switch (shell) {
    case 'powershell':
      // For PowerShell, wrap in single quotes and escape internal single quotes by doubling them.
      // PowerShell では単一引用符で囲み、内部の単一引用符は 2 つ重ねてエスケープする。
      return `'${arg.replace(/'/g, "''")}'`;
    case 'cmd':
      // Simple Windows escaping for cmd.exe: wrap in double quotes and escape inner double quotes.
      // cmd.exe 向けの簡易エスケープ: 二重引用符で囲み、内部の二重引用符をエスケープする。
      return `"${arg.replace(/"/g, '""')}"`;
    case 'bash':
    default:
      // POSIX shell escaping using shell-quote.
      // shell-quote ライブラリによる POSIX シェル向けエスケープ。
      return quote([arg]);
  }
}

/**
 * Splits a shell command into a list of individual commands, respecting quotes.
 * This is used to separate chained commands (e.g., using &&, ||, ;).
 *
 * 日本語
 * 引用符を考慮しながら、シェルコマンドを個々のコマンドのリストに分割する。
 * 連結されたコマンド（例: &&、||、; で繋いだもの）を分けるのに使う。
 *
 * 【補足】1 文字ずつ走査する簡易な字句解析器（状態機械）。追跡する状態:
 *   inSingleQuotes / inDoubleQuotes / inBackticks / substitutionDepth（`$(` の入れ子の深さ）。
 * 区切りとして扱うのは、引用符・置換の外側にある `&&` `||` `|&` `;` `&` `|` 改行。
 * ただし `>&` `<&`（fd 複製）や `>|`（強制上書き）の `&` `|` は区切りにしない。
 * 例: `ls && rm -rf x | cat` → ['ls', 'rm -rf x', 'cat']
 * 権限チェックは分割後の各セグメントに対して行われるため、ここで分割を誤ると危険な
 * コマンドが別コマンドの一部として見逃される（下のコメントにある過去の不具合を参照）。
 * 呼び出し元: permissions/permission-manager.ts、tools/shell.ts、tools/monitor.ts など。
 *
 * @param command The shell command string to parse （解析するシェルコマンド文字列）
 * @returns An array of individual command strings （個々のコマンド文字列の配列）
 */
export function splitCommands(command: string): string[] {
  const commands: string[] = [];
  let currentCommand = '';
  let inSingleQuotes = false;
  let inDoubleQuotes = false;
  let inBackticks = false;
  let substitutionDepth = 0;
  // Quote state of each enclosing level, saved on `$(` and restored on the
  // matching `)`, so a substitution body's quotes cannot leak outwards and the
  // surrounding quotes cannot mask the body's closing paren.
  //
  // 日本語
  // 外側の各階層の引用符状態。`$(` で保存し、対応する `)` で復元する。これにより、
  // 置換本体の中の引用符が外側に漏れず、また外側の引用符が本体の閉じ括弧を隠すこともない。
  const quoteStack: Array<{ single: boolean; double: boolean }> = [];
  let i = 0;

  const previousNonWhitespaceChar = (index: number): string | undefined => {
    for (let j = index - 1; j >= 0; j--) {
      const ch = command[j];
      if (ch && !/\s/.test(ch)) {
        return ch;
      }
    }
    return undefined;
  };

  while (i < command.length) {
    const char = command[i];
    const nextChar = command[i + 1];

    // 【補足】行継続（バックスラッシュ + 改行）はシェルでは消えるので、両方読み飛ばす。
    if (!inSingleQuotes && char === '\\' && nextChar === '\n') {
      i += 2;
      continue;
    }

    // Inside single quotes the shell treats a backslash as a literal
    // character — it escapes nothing, so `'a\'` closes the quote. Consuming
    // the following character here would keep the parser "inside" the quote
    // and swallow every separator to the end of the line, hiding whole
    // commands from the permission checks that consume these segments.
    //
    // 日本語
    // 単一引用符の中では、シェルはバックスラッシュをただの文字として扱う — 何もエスケープしないので、
    // `'a\'` は引用符を閉じる。ここで次の文字まで消費してしまうと、パーサーが引用符の「中」に
    // 居続け、行末までの区切りをすべて飲み込んでしまい、これらのセグメントを使う権限チェックから
    // コマンド全体が隠れてしまう。
    if (!inSingleQuotes && char === '\\' && i < command.length - 1) {
      currentCommand += char + command[i + 1];
      i += 2;
      continue;
    }

    if (!inSingleQuotes && char === '`') {
      inBackticks = !inBackticks;
    } else if (
      !inSingleQuotes &&
      !inBackticks &&
      char === '$' &&
      nextChar === '('
    ) {
      // A substitution body is quoted independently of its surroundings, so
      // save the enclosing quote state and start the body unquoted. `"$(...)"`
      // is the common case: the double quote belongs to the outer command and
      // must not make the body's `)` look quoted.
      //
      // 日本語
      // 置換の本体は周囲とは独立に引用符が解釈されるので、外側の引用符状態を保存し、
      // 本体は引用符なしの状態から始める。よくあるのは `"$(...)"` で、この二重引用符は外側の
      // コマンドに属するものであり、本体の `)` を引用符内に見せてはならない。
      quoteStack.push({ single: inSingleQuotes, double: inDoubleQuotes });
      inSingleQuotes = false;
      inDoubleQuotes = false;
      substitutionDepth++;
      currentCommand += '$(';
      i += 2;
      continue;
    } else if (
      !inBackticks &&
      substitutionDepth > 0 &&
      char === ')' &&
      !inSingleQuotes &&
      !inDoubleQuotes
    ) {
      // A quoted `)` inside the body is data, not the closing paren. Closing
      // on it ended the substitution early and left the body's closing quote
      // to flip the parser into "in quote" state, which then swallowed every
      // separator to the end of the line -- so `echo $(echo ')') ; rm -rf x`
      // came back as one segment with `rm` nowhere in it.
      //
      // 日本語
      // 本体内の引用符で囲まれた `)` はデータであり、閉じ括弧ではない。以前はそれで閉じてしまい、
      // 置換が早く終わったことで本体の閉じ引用符がパーサーを「引用符内」状態に反転させ、行末までの
      // 区切りをすべて飲み込んでいた — その結果 `echo $(echo ')') ; rm -rf x` が、`rm` を
      // どこにも含まない 1 つのセグメントとして返っていた。
      // 【補足】`enclosing?.single ?? false` はオプショナルチェーン + Null 合体演算子で、
      // スタックが空（undefined）なら false を使う。
      const enclosing = quoteStack.pop();
      inSingleQuotes = enclosing?.single ?? false;
      inDoubleQuotes = enclosing?.double ?? false;
      substitutionDepth--;
    } else if (!inBackticks && char === "'" && !inDoubleQuotes) {
      // Tracked at every depth, not just the top level: without this the
      // quotes inside a substitution body are invisible and the `)` guard
      // above has nothing to test.
      //
      // 日本語
      // トップレベルだけでなく全階層で追跡する: そうしないと置換本体内の引用符が見えず、
      // 上の `)` のガードが判定できなくなる。
      inSingleQuotes = !inSingleQuotes;
    } else if (!inBackticks && char === '"' && !inSingleQuotes) {
      inDoubleQuotes = !inDoubleQuotes;
    }

    if (
      !inSingleQuotes &&
      !inDoubleQuotes &&
      !inBackticks &&
      substitutionDepth === 0
    ) {
      if (
        (char === '&' && nextChar === '&') ||
        (char === '|' && (nextChar === '|' || nextChar === '&'))
      ) {
        commands.push(currentCommand.trim());
        currentCommand = '';
        i++; // Skip the next character （次の文字を読み飛ばす）
      } else if (char === ';') {
        commands.push(currentCommand.trim());
        currentCommand = '';
      } else if (char === '&') {
        const prevChar = previousNonWhitespaceChar(i);
        if (prevChar === '>' || prevChar === '<') {
          currentCommand += char;
        } else {
          commands.push(currentCommand.trim());
          currentCommand = '';
        }
      } else if (char === '|') {
        const prevChar = previousNonWhitespaceChar(i);
        if (prevChar === '>') {
          currentCommand += char;
        } else {
          commands.push(currentCommand.trim());
          currentCommand = '';
        }
      } else if (char === '\r' && nextChar === '\n') {
        // Windows-style \r\n newline - treat as command separator
        // Windows 形式の \r\n 改行 — コマンドの区切りとして扱う
        commands.push(currentCommand.trim());
        currentCommand = '';
        i++; // Skip the \n （\n を読み飛ばす）
      } else if (char === '\n') {
        // Unix-style \n newline - treat as command separator
        // Unix 形式の \n 改行 — コマンドの区切りとして扱う
        commands.push(currentCommand.trim());
        currentCommand = '';
      } else {
        currentCommand += char;
      }
    } else {
      currentCommand += char;
    }
    i++;
  }

  if (currentCommand.trim()) {
    commands.push(currentCommand.trim());
  }

  return commands.filter(Boolean); // Filter out any empty strings （空文字列を除外する）
}

/**
 * A parameter expansion standing in command position — `$VAR`, `"$VAR"`,
 * `${VAR}`, `"${VAR:-default}"`, `${VAR-default}` — resolved the way the shell
 * will resolve it at execution time.
 *
 * Without this, such a command had NO identifiable root: the tokenizer turns
 * the expansion into a non-string (or empty) token, `getCommandRoot` returns
 * undefined, and the shell tool hard-refuses the command before any approval
 * mode is consulted — including YOLO. Dogfooded live: the bundled /review
 * skill invokes every command as `"${QWEN_CODE_CLI:-qwen}" review …`, and each
 * run opened with "Could not identify command root to obtain permission from
 * user" until the model hand-resolved the variable itself.
 *
 * Resolution mirrors POSIX: `:-` substitutes the default when the variable is
 * unset OR empty; `-` only when unset. Quoting then decides what happens,
 * exactly as it does in the shell. A QUOTED expansion is one word: empty means
 * an empty command name, which has nothing to name and stays refusable. An
 * UNQUOTED expansion field-splits: an empty result is REMOVED and the next
 * token is the command (`$VAR printf OK` with VAR unset runs `printf`), and a
 * multi-word value's FIRST field is the command (`$VAR OK` with
 * VAR='/usr/bin/env printf' runs `env`). The environment consulted is this
 * process's own, which is what the spawned shell inherits.
 *
 * 日本語
 * コマンド位置に置かれたパラメータ展開 — `$VAR`、`"$VAR"`、`${VAR}`、`"${VAR:-default}"`、
 * `${VAR-default}` — を、シェルが実行時に解決するのと同じ方法で解決する。
 *
 * これが無いと、こうしたコマンドには識別可能なルートが「無かった」: トークナイザーが展開部分を
 * 文字列以外（または空）のトークンにし、`getCommandRoot` は undefined を返し、シェルツールは
 * どの承認モード（YOLO を含む）を参照するより前にコマンドを強制拒否していた。実運用で確認済み:
 * 同梱の /review スキルはすべてのコマンドを `"${QWEN_CODE_CLI:-qwen}" review …` として起動するが、
 * 毎回 "Could not identify command root to obtain permission from user" で始まり、
 * モデル自身が変数を手で解決するまで進まなかった。
 *
 * 解決方法は POSIX に倣う: `:-` は変数が未設定または空のときにデフォルトを使い、`-` は未設定の
 * ときのみ使う。その後の扱いは、シェルと同様に引用符の有無で決まる。引用符付きの展開は 1 語:
 * 空ならコマンド名が空で、名前を示すものが無いので拒否可能なままにする。引用符なしの展開は
 * 単語分割（field splitting）される: 空の結果は「取り除かれ」、次のトークンがコマンドになる
 * （VAR 未設定で `$VAR printf OK` を実行すると `printf` が動く）。複数語の値なら最初の語が
 * コマンドになる（VAR='/usr/bin/env printf' で `$VAR OK` を実行すると `env` が動く）。
 * 参照する環境変数はこのプロセス自身のもの（＝起動されるシェルが継承するもの）。
 *
 * 【補足】正規表現のキャプチャグループ: m[1] = 開き二重引用符（あれば）、m[2] = ${...} 形式の
 * 変数名、m[3] = 演算子 `:-` または `-`、m[4] = デフォルト値、m[5] = $VAR 形式の変数名。
 * 末尾の `\1` で開き引用符と閉じ引用符が対になっていることを要求している。
 */
const PARAMETER_EXPANSION_COMMAND =
  /^("?)\$(?:\{([A-Za-z_][A-Za-z0-9_]*)(?:(:?-)([^}]*))?\}|([A-Za-z_][A-Za-z0-9_]*))\1$/;

// 【補足】先頭トークンがパラメータ展開ならそれを解決したコマンド名を返し、そうでなければ
// undefined を返す（getCommandRoot() が通常のトークン解析に進む）。
function resolveLeadingParameterExpansion(command: string): string | undefined {
  let rest = command;
  // Leading env assignments come first (`FOO=1 "${BAR:-baz}" …`), exactly as
  // the plain-token path below skips them.
  //
  // 日本語
  // 先頭の環境変数代入が先に来る（`FOO=1 "${BAR:-baz}" …`）ので、下の通常トークン経路が
  // 読み飛ばすのと同じように読み飛ばす。
  while (true) {
    const t = takeLeadingToken(rest);
    if (!t || !isEnvAssignmentToken(t.token)) break;
    rest = t.rest;
  }
  const head = takeLeadingToken(rest);
  if (!head) return undefined;
  const m = PARAMETER_EXPANSION_COMMAND.exec(head.token);
  if (!m) return undefined;
  const quoted = m[1] === '"';
  const name = (m[2] ?? m[5]) as string;
  const op = m[3];
  const value = process.env[name];
  const useDefault =
    op === undefined ? false : op === ':-' ? !value : value === undefined;
  const resolved = useDefault
    ? stripSymmetricQuotes(m[4] ?? '').value
    : (value ?? '');
  if (quoted) {
    // One word, splitting suppressed — empty is an empty command name.
    // 1 語として扱い分割しない — 空ならコマンド名が空ということ。
    return resolved || undefined;
  }
  // Unquoted: the shell field-splits the expansion before command lookup.
  // 引用符なし: シェルはコマンド検索の前に展開結果を単語分割する。
  const fields = resolved.split(/[ \t\n]+/).filter(Boolean);
  if (fields.length === 0) {
    // The empty expansion is removed; the command is whatever follows it.
    // 空の展開は取り除かれ、その後に続くものがコマンドになる。
    const next = head.rest.trim();
    return next ? getCommandRoot(next) : undefined;
  }
  return fields[0];
}

/**
 * Extracts the root command from a given shell command string.
 * Skips leading env var assignments (VAR=value) so that
 * `PYTHONPATH=/tmp python3 -c "..."` returns `python3`.
 *
 * 日本語
 * シェルコマンド文字列からルートコマンドを取り出す。
 * 先頭の環境変数代入（VAR=value）は読み飛ばすので、
 * `PYTHONPATH=/tmp python3 -c "..."` は `python3` を返す。
 *
 * 【補足】パス付きなら最後の要素（`/usr/bin/git` → `git`）を返す。shell-quote の parse が
 * 例外を投げた場合（不正な引用符など）は、先頭の語を正規表現で拾う簡易フォールバックを使う。
 * 呼び出し元: tools/shell.ts（権限確認のためのコマンドルート特定）、tools/monitor.ts など。
 * 【補足】`(token): token is string => ...` はユーザー定義型ガード。filter の結果を
 * string[] に型を絞り込める（Java にはない TS 固有の構文）。
 */
export function getCommandRoot(command: string): string | undefined {
  const trimmedCommand = command.trim();
  if (!trimmedCommand) {
    return undefined;
  }

  const expanded = resolveLeadingParameterExpansion(trimmedCommand);
  if (expanded !== undefined) {
    return expanded.split(/[\\/]/).pop();
  }

  try {
    const tokens = parse(trimmedCommand).filter(
      (token): token is string => typeof token === 'string',
    );

    let idx = 0;
    while (idx < tokens.length && ENV_ASSIGNMENT_REGEX.test(tokens[idx]!)) {
      idx++;
    }

    const firstToken = tokens[idx];
    return firstToken ? firstToken.split(/[\\/]/).pop() : undefined;
  } catch {
    const match = trimmedCommand.match(/^"([^"]+)"|^'([^']+)'|^(\S+)/);
    if (match) {
      const commandRoot = match[1] || match[2] || match[3];
      if (commandRoot) {
        return commandRoot.split(/[\\/]/).pop();
      }
    }

    return undefined;
  }
}

// 【補足】複合コマンドを splitCommands() で分割し、各部分のルートコマンドを配列で返す。
export function getCommandRoots(command: string): string[] {
  if (!command) {
    return [];
  }
  return splitCommands(command)
    .map((c) => getCommandRoot(c))
    .filter((c): c is string => !!c);
}

/**
 * Trim the characters bash's lexer discards at a command edge — space, tab and
 * newline — plus a CR that is the first half of a CRLF pair. A lone CR is an
 * ordinary bash word character, as are VT, FF and NBSP, which
 * `String.prototype.trim` also strips; that deleted a redirection target before
 * op extraction (#11865).
 *
 * Two pointers rather than a `$`-anchored `g` regex: with the `g` flag the
 * engine retries the end-anchored alternative at every index, and inside an
 * interior whitespace run the greedy `+` unwinds one character at a time, so
 * the regex is quadratic there (~1.4 s at a 40 k run, ~3.2 s at 64 k) —
 * synchronously, on model-controlled input, inside the permission gate.
 *
 * 日本語
 * コマンドの両端で bash の字句解析器が捨てる文字 — 空白、タブ、改行 — と、CRLF の前半である
 * CR を取り除く。単独の CR は bash では通常の単語文字であり、VT、FF、NBSP も同様だが、
 * `String.prototype.trim` はそれらも削ってしまうため、op 抽出の前にリダイレクト先が
 * 消えてしまっていた（#11865）。
 *
 * `$` で終端を固定した `g` フラグ付き正規表現ではなく 2 つのポインタで実装している: `g` フラグだと
 * 正規表現エンジンは末尾固定の選択肢を全インデックスで再試行し、内部の空白の連続の中では貪欲な
 * `+` が 1 文字ずつ巻き戻るため、そこで計算量が 2 乗になる（4 万文字の連続で約 1.4 秒、
 * 6.4 万で約 3.2 秒）— しかもそれが同期的に、モデルが制御できる入力に対して、権限ゲートの中で起きる。
 * 【補足】つまり ReDoS（正規表現によるサービス拒否）的な遅延を避けるための実装。
 */
function trimBashEdgeSeparators(command: string): string {
  let start = 0;
  let end = command.length;
  while (start < end) {
    const ch = command[start]!;
    if (ch === ' ' || ch === '\t' || ch === '\n') {
      start++;
      continue;
    }
    if (ch === '\r' && command[start + 1] === '\n') {
      start++;
      continue;
    }
    break;
  }
  while (end > start) {
    const ch = command[end - 1]!;
    if (ch === ' ' || ch === '\t' || ch === '\n') {
      end--;
      continue;
    }
    if (ch === '\r' && command[end] === '\n') {
      end--;
      continue;
    }
    break;
  }
  return command.slice(start, end);
}

// 【補足】ANSI-C クォート `$'...'` 内の 1 文字エスケープ（`\n` → 改行 など）の対応表。
// bash は `$'\x41'` のようなエスケープを実行時に解釈するため、権限判定でも同じ値に
// デコードしないと、`$'r\x6d'`（= rm）のような難読化をすり抜けられてしまう。
const ANSI_C_SIMPLE: Record<string, string> = {
  a: '\x07',
  b: '\b',
  e: '\x1b',
  E: '\x1b',
  f: '\f',
  n: '\n',
  r: '\r',
  t: '\t',
  v: '\v',
  '\\': '\\',
  "'": "'",
  '"': '"',
  '?': '?',
};

/**
 * Decode one ANSI-C (`$'…'`) escape at `index`, or null when the backslash
 * starts no escape bash knows (bash then keeps it literal). Shared with the
 * shell-semantics tokenizer, which imports this module already.
 *
 * 日本語
 * `index` の位置にある ANSI-C（`$'…'`）エスケープを 1 つデコードする。バックスラッシュが
 * bash の知るエスケープの始まりでなければ null を返す（その場合 bash はそれを文字どおり残す）。
 * shell-semantics のトークナイザー（既にこのモジュールを import している）と共有している。
 *
 * 【補足】戻り値の bytes はデコード後のバイト列、length は消費した文字数。対応する形式:
 *   `\n` 等の単純エスケープ、`\xHH`（1 バイト）、`\uHHHH` / `\UHHHHHHHH`（UTF-8 に符号化）、
 *   `\cX`（制御文字）、`\NNN`（8 進数）。
 * 呼び出し元: packages/core/src/permissions/shell-semantics.ts。
 */
export function decodeAnsiCEscape(
  body: string,
  index: number,
): { bytes: number[]; length: number } | null {
  if (body[index] !== '\\' || index + 1 >= body.length) return null;
  const next = body[index + 1]!;
  const simple = ANSI_C_SIMPLE[next];
  if (simple !== undefined)
    return { bytes: [...Buffer.from(simple)], length: 2 };
  if (next === 'x' || next === 'u' || next === 'U') {
    const max = next === 'x' ? 2 : next === 'u' ? 4 : 8;
    const digits = new RegExp(`^[0-9a-fA-F]{1,${max}}`).exec(
      body.slice(index + 2),
    )?.[0];
    if (digits) {
      const code = parseInt(digits, 16);
      const length = 2 + digits.length;
      if (next === 'x') return { bytes: [code], length };
      const encoded = encodeUtf8CodePoint(code);
      // Beyond the four-byte form bash's spelling is uncertain; keep the
      // escape literal instead of throwing out of the permission guard.
      //
      // 日本語
      // 4 バイト形式を超える値では bash の表記が不確かなので、権限ガードから例外を投げる代わりに
      // エスケープを文字どおり残す。
      if (encoded === null) {
        return {
          bytes: [...Buffer.from(body.slice(index, index + length))],
          length,
        };
      }
      return { bytes: encoded, length };
    }
  }
  // `\c` needs an operand letter; at the end of the word (or right before the
  // closing quote of the raw command) bash keeps it literal. Consuming the
  // closing quote as the operand would swallow the rest of the command line.
  //
  // 日本語
  // `\c` には後続の文字（オペランド）が必要。語の末尾（または生コマンドの閉じ引用符の直前）では
  // bash はそれを文字どおり残す。閉じ引用符をオペランドとして消費すると、コマンドラインの残りを
  // 飲み込んでしまう。
  if (next === 'c' && index + 2 < body.length && body[index + 2] !== "'") {
    return {
      bytes: [
        body[index + 2] === '?'
          ? 0x7f
          : body[index + 2]!.toUpperCase().charCodeAt(0) & 0x1f,
      ],
      length: body[index + 2] === '\\' && body[index + 3] === '\\' ? 4 : 3,
    };
  }
  if (next >= '0' && next <= '7') {
    const digits = /^[0-7]{1,3}/.exec(body.slice(index + 1))![0];
    return {
      bytes: [parseInt(digits, 8) & 0xff],
      length: 1 + digits.length,
    };
  }
  return null;
}

/**
 * True when `text` holds an ANSI-C `$'…'` escape whose parsed value cannot
 * be assumed to match bash's bytes. Byte-valued escapes ≥ 0x80 can differ,
 * and `\u`/`\U` output depends on the shell locale and can encode surrogate
 * code points differently. Consumers must fail closed on these forms.
 *
 * 日本語
 * `text` に、解析した値が bash のバイト列と一致すると仮定できない ANSI-C `$'…'` エスケープが
 * 含まれていれば true。0x80 以上のバイト値エスケープは異なる可能性があり、`\u`/`\U` の出力は
 * シェルのロケールに依存し、サロゲートのコードポイントを異なる形で符号化しうる。
 * 呼び出し側はこれらの形式に対して安全側（fail closed: 許可しない）に倒さなければならない。
 */
export function hasByteValuedAnsiCEscape(text: string): boolean {
  for (let index = 0; index + 1 < text.length; index++) {
    if (text[index] !== '$' || text[index + 1] !== "'") continue;
    index += 2;
    while (index < text.length && text[index] !== "'") {
      if (text[index] !== '\\') {
        index++;
        continue;
      }
      const escape = decodeAnsiCEscape(text, index);
      if (escape === null) {
        index += 2;
        continue;
      }
      const marker = text[index + 1]!;
      if (marker === 'u' || marker === 'U') {
        return true;
      } else if (marker === 'x') {
        if (escape.bytes[0]! >= 0x80) return true;
      } else if (marker >= '0' && marker <= '7') {
        // Both decoders mask to a byte, so compare the resulting byte:
        // `\477` agrees on `?`, while `\600` differs from U+0080.
        //
        // 日本語
        // どちらのデコーダーも 1 バイトにマスクするので、結果のバイトで比較する:
        // `\477` はどちらも `?` で一致するが、`\600` は U+0080 と異なる。
        const digits = /^[0-7]{1,3}/.exec(text.slice(index + 1))![0];
        if ((parseInt(digits, 8) & 0xff) >= 0x80) return true;
      }
      index += escape.length;
    }
  }
  return false;
}

/**
 * UTF-8 encode a numeric code point, including the surrogate range and the
 * 0x110000–0x1FFFFF range bash still writes in the four-byte form.
 *
 * 日本語
 * 数値のコードポイントを UTF-8 に符号化する。サロゲート範囲や、bash が依然として 4 バイト形式で
 * 書き出す 0x110000–0x1FFFFF の範囲も含む。
 * 【補足】【推測】JS 標準の Buffer.from / TextEncoder は単独のサロゲートを U+FFFD に置き換えて
 * しまうため、bash と同じバイト列を得るよう手書きしている。0x1FFFFF を超えると null を返す。
 */
function encodeUtf8CodePoint(code: number): number[] | null {
  if (code <= 0x7f) return [code];
  if (code <= 0x7ff) {
    return [0xc0 | (code >> 6), 0x80 | (code & 0x3f)];
  }
  if (code <= 0xffff) {
    return [
      0xe0 | (code >> 12),
      0x80 | ((code >> 6) & 0x3f),
      0x80 | (code & 0x3f),
    ];
  }
  if (code <= 0x1fffff) {
    return [
      0xf0 | (code >> 18),
      0x80 | ((code >> 12) & 0x3f),
      0x80 | ((code >> 6) & 0x3f),
      0x80 | (code & 0x3f),
    ];
  }
  return null;
}

/**
 * Decode ANSI-C bytes. Invalid UTF-8 becomes one lone low surrogate per byte
 * (`surrogateescape`), so two different byte paths never collapse into the
 * same string and the bytes stay recoverable.
 *
 * 日本語
 * ANSI-C のバイト列を文字列にデコードする。不正な UTF-8 は 1 バイトごとに単独の下位サロゲート
 * 1 つになる（Python の `surrogateescape` と同じ方式）ので、異なる 2 つのバイト列が同じ文字列に
 * 潰れることはなく、元のバイトも復元可能なまま保たれる。
 * 【補足】不正判定: 先頭バイトが範囲外、継続バイト不足、冗長な符号化（overlong）、
 * U+10FFFF 超、サロゲート範囲。不正な先頭バイト b は U+DC00 + b として表される。
 */
export function decodeAnsiCBytes(bytes: number[]): string {
  let text = '';
  for (let index = 0; index < bytes.length; ) {
    const first = bytes[index]!;
    if (first < 0x80) {
      text += String.fromCharCode(first);
      index++;
      continue;
    }
    let length = 0;
    let code = 0;
    if (first >= 0xc2 && first <= 0xdf) {
      length = 2;
      code = first & 0x1f;
    } else if (first >= 0xe0 && first <= 0xef) {
      length = 3;
      code = first & 0x0f;
    } else if (first >= 0xf0 && first <= 0xf4) {
      length = 4;
      code = first & 0x07;
    }
    let valid = length > 0 && index + length <= bytes.length;
    for (let offset = 1; valid && offset < length; offset++) {
      const next = bytes[index + offset]!;
      if ((next & 0xc0) !== 0x80) valid = false;
      else code = (code << 6) | (next & 0x3f);
    }
    if (
      valid &&
      ((length === 3 && code < 0x800) ||
        (length === 4 && code < 0x10000) ||
        code > 0x10ffff ||
        (code >= 0xd800 && code <= 0xdfff))
    ) {
      valid = false;
    }
    if (!valid) {
      text += String.fromCharCode(0xdc00 + first);
      index++;
      continue;
    }
    text += String.fromCodePoint(code);
    index += length;
  }
  return text;
}

/**
 * Decode a whole ANSI-C word body. A NUL ends the word bash builds:
 * `$'--\0x'` is the word `--`; the rest of the segment is dropped.
 *
 * 日本語
 * ANSI-C の語の本体全体をデコードする。NUL は bash が組み立てる語を終わらせる:
 * `$'--\0x'` は語 `--` であり、残りの部分は捨てられる。
 */
function decodeAnsiCWord(body: string): string {
  const bytes: number[] = [];
  for (let index = 0; index < body.length; index++) {
    const escape = decodeAnsiCEscape(body, index);
    if (!escape) {
      const literal = String.fromCodePoint(body.codePointAt(index)!);
      for (const byte of Buffer.from(literal)) bytes.push(byte);
      index += literal.length - 1;
      continue;
    }
    if (escape.bytes.includes(0)) break;
    for (const byte of escape.bytes) bytes.push(byte);
    index += escape.length - 1;
  }
  return decodeAnsiCBytes(bytes);
}

/**
 * The word a token denotes once the shell removes its quoting, so `'--'`,
 * `"--"`, `\--`, `$'--'`, `$'\x2d\x2d'` and `-'-'` all read as `--`.
 * Expansion syntax stays literal text and sets `hasExpansion`; such a word
 * is not a resolved terminator. Returns null on an unterminated quote.
 * Locale quoting `$"…"` does NOT decode ANSI-C escapes (bash runs a program
 * literally named `x2dx2d` for `$"\x2d\x2d"`), so it reads like a
 * double-quoted word.
 *
 * 日本語
 * シェルが引用符を除去（quote removal）した後にトークンが表す語。したがって `'--'`、`"--"`、
 * `\--`、`$'--'`、`$'\x2d\x2d'`、`-'-'` はすべて `--` として読まれる。
 * 展開の構文はリテラル文字列のまま残し `hasExpansion` を立てる。そのような語は確定した
 * 終端記号（terminator）ではない。引用符が閉じていなければ null を返す。
 * ロケール引用 `$"…"` は ANSI-C エスケープをデコードしない（bash は `$"\x2d\x2d"` に対して
 * `x2dx2d` という名前のプログラムをそのまま実行する）ので、二重引用符の語と同様に読む。
 *
 * 【補足】単一引用符 / バックスラッシュ / `$'...'` / 二重引用符 / `$` / バッククォート を
 * 1 文字ずつ処理する状態機械。用途は主に stripShellWrapper() で `sh -c -- '...'` の `--` を
 * 確実に見抜くこと（難読化された `--` で権限ガードをすり抜けられないようにする）。
 */
function shellWordQuoteRemoval(
  token: string,
): { text: string; hasExpansion: boolean } | null {
  let out = '';
  let hasExpansion = false;
  let i = 0;
  const n = token.length;
  while (i < n) {
    const ch = token[i]!;
    if (ch === "'") {
      const close = token.indexOf("'", i + 1);
      if (close === -1) return null;
      out += token.slice(i + 1, close);
      i = close + 1;
      continue;
    }
    if (ch === '\\' && i + 1 < n) {
      if (token[i + 1] === '\n') {
        i += 2;
        continue;
      }
      out += token[i + 1];
      i += 2;
      continue;
    }
    // `\`+newline is removed before the shell lexes, so `$\<newline>'…'` is
    // still an ANSI-C word (`sh -c $\<newline>'cat > /etc/motd'` runs it).
    //
    // 日本語
    // `\`+改行 はシェルの字句解析の前に除去されるので、`$\<改行>'…'` も依然として ANSI-C の語
    // である（`sh -c $\<改行>'cat > /etc/motd'` は実際にそれを実行する）。
    let dollarAt = i + 1;
    while (ch === '$' && token.startsWith('\\\n', dollarAt)) dollarAt += 2;
    if (ch === '$' && dollarAt < n && token[dollarAt] === "'") {
      let j = dollarAt + 1;
      let body = '';
      while (j < n) {
        if (token[j] === '\\' && j + 1 < n) {
          body += token.slice(j, j + 2);
          j += 2;
          continue;
        }
        if (token[j] === "'") break;
        body += token[j];
        j++;
      }
      if (j >= n) return null;
      out += decodeAnsiCWord(body);
      i = j + 1;
      continue;
    }
    if (ch === '"') {
      i++;
      let closed = false;
      while (i < n) {
        const c = token[i]!;
        if (c === '"') {
          closed = true;
          i++;
          break;
        }
        if (c === '\\' && i + 1 < n) {
          const next = token[i + 1]!;
          if (next === '$' || next === '`' || next === '"' || next === '\\') {
            out += next;
            i += 2;
            continue;
          }
          if (next === '\n') {
            i += 2;
            continue;
          }
          out += c;
          i++;
          continue;
        }
        if (c === '$' || c === '`') hasExpansion = true;
        out += c;
        i++;
      }
      if (!closed) return null;
      continue;
    }
    if (ch === '$') {
      if (token[dollarAt] === '"') {
        i = dollarAt;
        continue;
      }
      hasExpansion = true;
      out += ch;
      i++;
      continue;
    }
    if (ch === '`') {
      hasExpansion = true;
      out += ch;
      i++;
      continue;
    }
    out += ch;
    i++;
  }
  return { text: out, hasExpansion };
}

/**
 * The word the shell hands a consumer: quote removal plus ANSI-C decoding
 * when the whole word is static. A word carrying an expansion keeps its
 * quote-stripped spelling.
 *
 * 日本語
 * シェルが受け手に渡す語: 語全体が静的であれば、引用符除去 + ANSI-C デコードを行ったもの。
 * 展開を含む語は、外側の引用符を剥がしただけの表記を保つ。
 */
function resolveShellWord(token: string): string {
  const removed = shellWordQuoteRemoval(token);
  return removed !== null && !removed.hasExpansion
    ? removed.text
    : stripSymmetricQuotes(token).value;
}

/**
 * The words an unquoted top-level `{a,b}` word expands to, or null when the
 * word is not a brace list. Bash expands braces before it hands the words to
 * the shell, so `{--,'script'}` is the terminator `--` plus the script.
 *
 * 日本語
 * 引用符のないトップレベルの `{a,b}` 形式の語が展開される語の一覧。ブレースリストでなければ null。
 * bash は語をシェル（-c の処理）に渡す前にブレース展開するので、`{--,'script'}` は
 * 終端記号 `--` とスクリプトの 2 語になる。
 */
function braceAlternatives(token: string): string[] | null {
  if (!token.startsWith('{') || !token.endsWith('}')) return null;
  const body = token.slice(1, -1);
  const parts: string[] = [];
  let start = 0;
  let quote: '"' | "'" | '' = '';
  let escaped = false;
  for (let index = 0; index < body.length; index++) {
    const char = body[index]!;
    if (quote === "'") {
      if (char === "'") quote = '';
      continue;
    }
    if (quote === '"') {
      if (escaped) escaped = false;
      else if (char === '\\') escaped = true;
      else if (char === '"') quote = '';
      continue;
    }
    if (escaped) {
      escaped = false;
      continue;
    }
    if (char === '\\') {
      escaped = true;
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      continue;
    }
    // A nested list keeps its literal spelling; do not guess its expansion.
    // 入れ子のリストは文字どおりの表記のまま扱い、展開結果を推測しない。
    if (char === '{' || char === '}') return null;
    if (char === ',') {
      parts.push(body.slice(start, index));
      start = index + 1;
    }
  }
  if (parts.length === 0) return null;
  parts.push(body.slice(start));
  return parts;
}

/**
 * True when the word right after `-c` is the option terminator `--` in any
 * quoting bash resolves to that word, including ANSI-C escapes and a NUL
 * truncation (`$'--\0x'`) or a brace list whose first word is `--`
 * (`{--,'script'}`). A word carrying an expansion is not a resolved
 * terminator; it keeps the base reading as the payload word.
 *
 * 日本語
 * `-c` の直後の語が、bash がその語として解決するあらゆる引用形式で、オプション終端記号 `--` で
 * あれば true。ANSI-C エスケープや NUL による切り詰め（`$'--\0x'`）、最初の語が `--` である
 * ブレースリスト（`{--,'script'}`）も含む。展開を含む語は確定した終端記号ではなく、
 * 基本の読み方どおりペイロード（実行されるスクリプト）の語として扱う。
 */
function isOptionTerminatorWord(token: string): boolean {
  const removed = shellWordQuoteRemoval(token);
  if (removed === null || removed.hasExpansion) return false;
  if (removed.text === '--') return true;
  const first = braceAlternatives(token)?.[0];
  return first !== undefined && isOptionTerminatorWord(first);
}

/**
 * The rest after a `-c` option terminator, or null when the first word is
 * not a resolved `--` or no payload word follows it (a flag-only wrapper
 * keeps the base reading so the cron gate keeps refusing it).
 *
 * 日本語
 * `-c` の後のオプション終端記号より後ろの残り。最初の語が確定した `--` でない場合や、その後に
 * ペイロードの語が続かない場合は null（フラグだけのラッパーは基本の読み方のままにし、
 * cron ゲートが引き続き拒否できるようにする）。
 */
function restAfterOptionTerminator(rest: string): string | null {
  const terminator = takeLeadingToken(rest);
  if (!terminator) return null;
  const removed = shellWordQuoteRemoval(terminator.token);
  const alternatives =
    removed !== null && !removed.hasExpansion
      ? braceAlternatives(terminator.token)
      : null;
  if (alternatives && isOptionTerminatorWord(alternatives[0]!)) {
    const payload = alternatives[1];
    if (payload === undefined || payload === '') return null;
    return `${payload} ${terminator.rest}`;
  }
  if (!isOptionTerminatorWord(terminator.token)) return null;
  return takeLeadingToken(terminator.rest) ? terminator.rest : null;
}

// 【補足】`bash -c '<script>'` / `sh -lc "..."` / `cmd /c ...` のようなシェルラッパーを剥がし、
// 中で実際に実行されるコマンド文字列を返す。ラッパーでなければ（両端を整えた）元の文字列を返す。
// 例: `FOO=1 bash -e -c 'rm -rf x'` → `rm -rf x`
// 手順: 先頭の環境変数代入を飛ばす → ラッパー名（bash/sh/zsh/cmd.exe 等）を確認 →
// フラグ（-e, -x, -o pipefail 等）を読み飛ばす → -c / /c の次の語をペイロードとして取り出す。
// これにより、ラッパー経由でも内側のコマンドに対して権限判定・読み取り専用判定ができる。
// 呼び出し元: tools/shell.ts、permissions/shell-semantics.ts、utils/shellReadOnlyChecker.ts など。
export function stripShellWrapper(command: string): string {
  const trimmed = trimBashEdgeSeparators(command);
  let rest = trimmed;

  // Skip leading env assignments (e.g. `FOO=bar bash -c '...'`)
  // 先頭の環境変数代入を読み飛ばす（例: `FOO=bar bash -c '...'`）
  while (true) {
    const token = takeLeadingToken(rest);
    if (!token || !isEnvAssignmentToken(token.token)) break;
    rest = token.rest;
  }

  // Check for a known shell wrapper (bash, sh, zsh, cmd.exe — with or
  // without absolute path like /bin/bash or /usr/bin/zsh).
  //
  // 日本語
  // 既知のシェルラッパーか確認する（bash、sh、zsh、cmd.exe — /bin/bash や /usr/bin/zsh の
  // ような絶対パス付きでもよい）。
  const wrapperToken = takeLeadingToken(rest);
  if (!wrapperToken || !isKnownMonitorWrapperToken(wrapperToken.token)) {
    return trimmed;
  }
  rest = wrapperToken.rest;

  // Consume wrapper flags (e.g. -e, -x, -o pipefail, -lc) until we
  // hit the -c / /c command marker.
  //
  // 日本語
  // -c / /c のコマンドマーカーに到達するまで、ラッパーのフラグ（例: -e、-x、-o pipefail、-lc）を
  // 消費する。
  while (true) {
    const token = takeLeadingToken(rest);
    if (!token) return trimmed;

    if (isMonitorCommandMarker(wrapperToken.token, token.token)) {
      // `sh -c -- '…'` puts an option terminator before the command string;
      // reading it as the program handed the guard a lone `--` while bash
      // ran the next word. Every spelling of the same decoded word counts.
      // cmd/PowerShell have no option parser: `--` stays a literal program.
      //
      // 日本語
      // `sh -c -- '…'` はコマンド文字列の前にオプション終端記号を置く。これをプログラムとして
      // 読むと、bash が次の語を実行しているのに、ガードには `--` 単体が渡されていた。
      // デコード後に同じ語になる表記はすべて対象とする。
      // cmd/PowerShell にはオプション解析が無いので、`--` は文字どおりのプログラム名のまま。
      let markerRest = token.rest;
      if (!shellWrapperCommandConsumesRest(wrapperToken.token)) {
        const afterTerminator = restAfterOptionTerminator(markerRest);
        if (afterTerminator !== null) {
          markerRest = afterTerminator;
        }
      }
      const commandToken = takeLeadingToken(markerRest);
      if (!commandToken) return trimmed;
      const { value, quote } = stripSymmetricQuotes(commandToken.token);
      // The resolved word, not its spelling: an ANSI-C or locale payload
      // (`$'cat > /etc/motd'`, `$"…"`) is the script bash runs, so the
      // operators and paths inside it stay visible to the callers.
      //
      // 日本語
      // 表記ではなく解決後の語を使う: ANSI-C やロケール引用のペイロード（`$'cat > /etc/motd'`、
      // `$"…"`）は bash が実行するスクリプトそのものなので、その中の演算子やパスが呼び出し側から
      // 見えるようにする。
      // 【補足】cmd 系（/c の後の残り全体がコマンド）では、引用符が無ければ残り全体を返す。
      const innerCommand = shellWrapperCommandConsumesRest(wrapperToken.token)
        ? value
        : resolveShellWord(commandToken.token);
      if (!quote && shellWrapperCommandConsumesRest(wrapperToken.token)) {
        return markerRest.trimStart() || trimmed;
      }
      return innerCommand || trimmed;
    }

    // Non-wrapper-option token — not a wrapper.
    // ラッパーのオプションではないトークン — ラッパーではない。
    const normalized = getNormalizedShellToken(token.token);
    if (!isShellWrapperFlagToken(normalized)) {
      return trimmed;
    }

    rest = token.rest;
    if (shellWrapperFlagConsumesOperand(token.token)) {
      const operandToken = takeLeadingToken(rest);
      if (!operandToken) return trimmed;
      rest = operandToken.rest;
    }
  }
}

/**
 * The alternative reading of a wrapper whose `-c` payload word carries an
 * unresolvable expansion: the word may expand to the option terminator
 * (`sh -c $(printf -- --) 'pkill -f qwen'`), so the NEXT word is a script
 * bash can run. Returns that word's quote-removed text, or null when the
 * payload is readable, no next word exists, or the wrapper is cmd-style
 * (R7-9). The base reading of stripShellWrapper stays unchanged.
 *
 * 日本語
 * `-c` のペイロードの語が解決不能な展開を含むラッパーに対する「別の読み方」: その語は
 * オプション終端記号に展開される可能性がある（`sh -c $(printf -- --) 'pkill -f qwen'`）ので、
 * その「次の」語が bash の実行しうるスクリプトになる。その語の引用符除去後のテキストを返す。
 * ペイロードが読み取れる場合、次の語が無い場合、ラッパーが cmd 系の場合（R7-9）は null。
 * stripShellWrapper の基本の読み方は変えない。
 * 【補足】呼び出し元: detectSelfKillCommand() と normalizeMonitorCommand()。両方の読み方を
 * 検査することで、展開による自プロセス kill や危険なスクリプトの隠蔽を防ぐ。
 */
function unresolvedWrapperAlternatePayload(command: string): string | null {
  const trimmed = trimBashEdgeSeparators(command);
  let rest = trimmed;
  while (true) {
    const token = takeLeadingToken(rest);
    if (!token || !isEnvAssignmentToken(token.token)) break;
    rest = token.rest;
  }
  const wrapperToken = takeLeadingToken(rest);
  if (!wrapperToken || !isKnownMonitorWrapperToken(wrapperToken.token)) {
    return null;
  }
  if (shellWrapperCommandConsumesRest(wrapperToken.token)) return null;
  rest = wrapperToken.rest;
  while (true) {
    const token = takeLeadingToken(rest);
    if (!token) return null;
    if (isMonitorCommandMarker(wrapperToken.token, token.token)) {
      const markerRest = restAfterOptionTerminator(token.rest) ?? token.rest;
      const payload = takeLeadingToken(markerRest);
      if (!payload) return null;
      const removed = shellWordQuoteRemoval(payload.token);
      if (removed === null || !removed.hasExpansion) return null;
      const next = takeLeadingToken(payload.rest);
      if (!next) return null;
      return resolveShellWord(next.token) || null;
    }
    const normalized = getNormalizedShellToken(token.token);
    if (!isShellWrapperFlagToken(normalized)) return null;
    rest = token.rest;
    if (shellWrapperFlagConsumesOperand(token.token)) {
      const operandToken = takeLeadingToken(rest);
      if (!operandToken) return null;
      rest = operandToken.rest;
    }
  }
}

// 【補足】ここから「自プロセス kill 検出」（detectSelfKillCommand）用の定義。
// `pkill node` や `killall qwen` のように、実行中の qwen-code 自身（node プロセス）を巻き込んで
// 終了させるコマンドをモデルが実行するのを防ぐ。
// SELF_KILL_PROCESS_PATTERN: node / qwen / qwen-code（.exe 付き可）を単語として含むか。
// QWEN_PROCESS_PATTERN: qwen / qwen-code のみ。TASKKILL_IMAGE_FILTER_PATTERN: Windows の
// `taskkill /fi "imagename eq node.exe"` のフィルタ値を取り出す。
const SELF_KILL_PROCESS_PATTERN =
  /(^|[^a-z0-9_-])(node(?:\.exe)?|qwen(?:-code)?(?:\.exe)?)(?=$|[^a-z0-9_-])/i;
const QWEN_PROCESS_PATTERN =
  /(^|[^a-z0-9_-])qwen(?:-code)?(?:\.exe)?(?=$|[^a-z0-9_-])/i;
const TASKKILL_IMAGE_FILTER_PATTERN = /\bimagename\s+eq\s+(.+)$/i;

// 【補足】以下は各コマンドの「値を取るオプション」の集合。`sudo -u root pkill node` の `root` を
// コマンド名と誤認しないよう、オプションの値を読み飛ばすのに使う（consumeOptionsWithValues 等）。
const SUDO_OPTIONS_WITH_VALUES = new Set([
  '-u',
  '--user',
  '-g',
  '--group',
  '-h',
  '--host',
  '-p',
  '--prompt',
  '-C',
  '--close-from',
  '-T',
  '--command-timeout',
]);

const COMMAND_OPTIONS_WITH_VALUES = new Set<string>();

const ENV_OPTIONS_WITH_VALUES = new Set([
  '-u',
  '--unset',
  '-S',
  '--split-string',
  '-C',
  '--chdir',
]);

const KILLALL_OPTIONS_WITH_VALUES = new Set([
  '-n',
  '--ns',
  '-o',
  '--older-than',
  '-s',
  '--signal',
  '-t',
  '--tty',
  '-u',
  '--user',
  '-y',
  '--younger-than',
  '-Z',
  '--context',
]);

const PKILL_OPTIONS_WITH_VALUES = new Set([
  '-F',
  '--pidfile',
  '-G',
  '--group',
  '-g',
  '--pgroup',
  '-P',
  '--parent',
  '-s',
  '--session',
  '-t',
  '--terminal',
  '-T',
  '--thread',
  '-U',
  '--uid',
  '-u',
  '--euid',
]);

const XARGS_OPTIONS_WITH_VALUES = new Set([
  '-I',
  '-n',
  '-P',
  '-s',
  '-E',
  '-d',
  '-L',
  '-l',
  '-a',
  '-J',
  '-R',
  '--replace',
  '--max-args',
  '--max-procs',
  '--max-chars',
  '--eof',
  '--delimiter',
  '--max-lines',
  '--arg-file',
]);

// 【補足】自プロセス kill を検出した際にモデルへ返す拒否メッセージ（tools/shell.ts で使用）。
export const SHELL_SELF_KILL_REJECTION =
  'Blocked: this command may terminate the running qwen-code process because it targets all node/qwen-code processes. Use task_stop for managed background shells, or kill a specific PID instead.';

// 【補足】shell-quote で 1 セグメントをトークン列に分解する。変数は `$NAME` の文字列のまま残し、
// グロブはパターン文字列として残す。演算子などそれ以外のトークンは捨てる。解析失敗時は null。
function parseShellSegment(segment: string): string[] | null {
  try {
    return parse(segment, (key) => '$' + key)
      .map((token) => {
        if (typeof token === 'string') {
          return token;
        }
        if (
          typeof token === 'object' &&
          token !== null &&
          'pattern' in token &&
          typeof token.pattern === 'string'
        ) {
          return token.pattern;
        }
        return null;
      })
      .filter((token): token is string => token !== null);
  } catch {
    return null;
  }
}

function normalizeExecutableName(token: string): string {
  const executable = token.split(/[\\/]/).pop() ?? token;
  return executable.toLowerCase().replace(/\.exe$/, '');
}

function isOptionToken(token: string): boolean {
  return token.startsWith('-');
}

// 【補足】オプションの比較キー。長いオプション（--xxx）は大文字小文字を無視し、短いオプションは
// `-u` と `-U` が別物なのでそのまま。
function optionKey(token: string): string {
  return token.startsWith('--') ? token.toLowerCase() : token;
}

// 【補足】`--user=root` や Windows 風の `/im:node.exe` のように値が同じトークン内にあるか。
function optionHasInlineValue(token: string): boolean {
  return token.includes('=') || token.includes(':');
}

// 【補足】`-fx` のような短いオプションの束（bundle）に、指定フラグ（例: -f）の文字が含まれるか。
function shortOptionBundleHasFlag(token: string, flag: string): boolean {
  return (
    token.startsWith('-') &&
    !token.startsWith('--') &&
    token.length > 2 &&
    token.slice(1).toLowerCase().includes(flag.toLowerCase().slice(1))
  );
}

function matchesSelfProcessPattern(value: string): boolean {
  return SELF_KILL_PROCESS_PATTERN.test(value);
}

function matchesQwenProcessPattern(value: string): boolean {
  return QWEN_PROCESS_PATTERN.test(value);
}

// 【補足】`pkill -f` のパターンが「node プロセス全般」に一致するほど広いかを判定する
// （例: `^node$`、`node.*`、`/usr/bin/node`）。`node server.js` のように特定のスクリプトに
// 絞ったパターンは、qwen 自身を巻き込まないので false。
function isBroadNodeFullPattern(value: string): boolean {
  const normalized = value
    .trim()
    .replace(/^(\^|\\b|\.\*)+/, '')
    .replace(/(\$|\\b|\.\*)+$/, '');
  const base = normalized.split(/[\\/]/).pop()?.toLowerCase();
  return (
    base === 'node' ||
    base === 'node.exe' ||
    /^node(?:\.exe)?[*?]+$/.test(base ?? '')
  );
}

// 【補足】startIndex から続くオプション群を読み飛ばし、最初の非オプショントークンの位置を返す。
// 値を取るオプション（インライン値でないもの）は次のトークンも値として飛ばす。
function consumeOptionsWithValues(
  tokens: string[],
  startIndex: number,
  optionsWithValues: Set<string>,
): number {
  let index = startIndex;
  while (index < tokens.length) {
    const token = tokens[index]!;
    const normalized = optionKey(token);
    if (!isOptionToken(token)) {
      break;
    }

    index++;
    if (
      (optionsWithValues.has(normalized) ||
        [...optionsWithValues].some((option) =>
          shortOptionBundleHasFlag(token, option),
        )) &&
      !optionHasInlineValue(token)
    ) {
      index++;
    }
  }
  return index;
}

// 【補足】実行プレフィックスを剥がして実際のコマンドから始まるトークン列を返す。
// 対象: 先頭の環境変数代入、`sudo [opts]`、`command [opts]`、`env [opts] [VAR=val...]`
// （入れ子でも繰り返し剥がす）。例: ['sudo', '-u', 'root', 'env', 'A=1', 'pkill', 'node']
// → ['pkill', 'node']。
function unwrapExecutionPrefixes(tokens: string[]): string[] {
  let index = 0;
  while (index < tokens.length && ENV_ASSIGNMENT_REGEX.test(tokens[index]!)) {
    index++;
  }

  while (index < tokens.length) {
    const root = normalizeExecutableName(tokens[index]!);
    if (root === 'sudo') {
      index = consumeOptionsWithValues(
        tokens,
        index + 1,
        SUDO_OPTIONS_WITH_VALUES,
      );
      continue;
    }

    if (root === 'command') {
      index = consumeOptionsWithValues(
        tokens,
        index + 1,
        COMMAND_OPTIONS_WITH_VALUES,
      );
      continue;
    }

    if (root === 'env') {
      index = consumeOptionsWithValues(
        tokens,
        index + 1,
        ENV_OPTIONS_WITH_VALUES,
      );
      while (
        index < tokens.length &&
        ENV_ASSIGNMENT_REGEX.test(tokens[index]!)
      ) {
        index++;
      }
      continue;
    }

    break;
  }

  return tokens.slice(index);
}

// 【補足】複合コマンドを分割し、各セグメントがシェルラッパー（bash -c '...'）ならその中身を
// さらに再帰的に分割する。再帰は深さ 3 まで（`bash -c "bash -c '...'"` の多重ネスト対策と
// 無限再帰防止）。それ以上は剥がした結果をそのまま 1 セグメントとして扱う。
function getCommandSegments(command: string, depth = 0): string[] {
  const segments: string[] = [];
  for (const segment of splitCommands(command)) {
    const stripped = stripShellWrapper(segment);
    if (stripped !== segment && depth < 3) {
      segments.push(...getCommandSegments(stripped, depth + 1));
    } else if (stripped !== segment) {
      segments.push(stripped);
    } else {
      segments.push(segment);
    }
  }
  return segments;
}

// 【補足】tokens[0] をコマンド名として、オプション（とその値）を除いた位置引数だけを返す。
// `--` 以降はすべて位置引数として扱う。
function commandArguments(tokens: string[], optionsWithValues: Set<string>) {
  const args: string[] = [];
  for (let index = 1; index < tokens.length; index++) {
    const token = tokens[index]!;
    if (token === '--') {
      args.push(...tokens.slice(index + 1));
      break;
    }

    const normalized = optionKey(token);
    if (isOptionToken(token)) {
      if (optionsWithValues.has(normalized) && !optionHasInlineValue(token)) {
        index++;
      }
      continue;
    }

    args.push(token);
  }
  return args;
}

// 【補足】Windows の taskkill が node / qwen を対象にしているか。`/im <image>`、`/im:<image>`、
// `/fi "imagename eq <image>"`、`/fi:...` の各形式（`-` 始まりも可）を調べる。
function taskkillTargetsSelf(tokens: string[]): boolean {
  for (let index = 1; index < tokens.length; index++) {
    const token = tokens[index]!;
    const normalized = token.toLowerCase();

    if (normalized === '/im' || normalized === '-im') {
      const imageName = tokens[index + 1];
      if (imageName && matchesSelfProcessPattern(imageName)) {
        return true;
      }
      index++;
      continue;
    }

    if (normalized.startsWith('/im:') || normalized.startsWith('-im:')) {
      if (matchesSelfProcessPattern(token.slice(4))) {
        return true;
      }
      continue;
    }

    if (normalized === '/fi' || normalized === '-fi') {
      const filter = tokens[index + 1];
      const imageName = filter?.match(TASKKILL_IMAGE_FILTER_PATTERN)?.[1];
      if (imageName && matchesSelfProcessPattern(imageName)) {
        return true;
      }
      index++;
      continue;
    }

    if (normalized.startsWith('/fi:') || normalized.startsWith('-fi:')) {
      const imageName = token
        .slice(4)
        .match(TASKKILL_IMAGE_FILTER_PATTERN)?.[1];
      if (imageName && matchesSelfProcessPattern(imageName)) {
        return true;
      }
    }
  }

  return false;
}

function killallTargetsSelf(tokens: string[]): boolean {
  return commandArguments(tokens, KILLALL_OPTIONS_WITH_VALUES).some((arg) =>
    matchesSelfProcessPattern(arg),
  );
}

// 【補足】pkill が自プロセスを巻き込むか。`-f`（コマンドライン全体に照合）の有無で基準を変える:
//   - `-f` あり: qwen を含むパターン、または node 全般に一致する広いパターンなら true
//     （`pkill -f "node server.js"` のような限定パターンは許す）。
//   - `-f` なし: プロセス名が node / qwen に一致すれば true。
function pkillTargetsSelf(tokens: string[]): boolean {
  let usesFullCommandLine = false;
  const args: string[] = [];
  for (let index = 1; index < tokens.length; index++) {
    const token = tokens[index]!;
    if (token === '--') {
      args.push(...tokens.slice(index + 1));
      break;
    }

    const normalized = optionKey(token);
    if (
      normalized === '-f' ||
      normalized === '--full' ||
      shortOptionBundleHasFlag(token, '-f')
    ) {
      usesFullCommandLine = true;
      continue;
    }

    if (isOptionToken(token)) {
      if (
        PKILL_OPTIONS_WITH_VALUES.has(normalized) &&
        !optionHasInlineValue(token)
      ) {
        index++;
      }
      continue;
    }

    args.push(token);
  }

  if (usesFullCommandLine) {
    return args.some(
      (arg) => matchesQwenProcessPattern(arg) || isBroadNodeFullPattern(arg),
    );
  }

  return args.some((arg) => matchesSelfProcessPattern(arg));
}

// 【補足】pgrep は pkill と同じ引数体系なので、pkill として判定を流用する。
function pgrepTargetsSelf(tokens: string[]): boolean {
  return pkillTargetsSelf(['pkill', ...tokens.slice(1)]);
}

// 【補足】`kill $(pgrep node)` や `` kill `pgrep -f qwen` `` のように、コマンド置換の中にある
// pgrep の引数部分を抜き出す（単一引用符内は置換されないので無視する）。
function pgrepSubstitutionArgs(segment: string): string[] {
  let quote: '"' | "'" | '' = '';
  let escaped = false;
  const args: string[] = [];

  for (let index = 0; index < segment.length; index++) {
    const char = segment[index]!;

    if (quote === "'") {
      if (char === "'") quote = '';
      continue;
    }

    if (escaped) {
      escaped = false;
      continue;
    }

    if (char === '\\') {
      escaped = true;
      continue;
    }

    if (char === '"') {
      quote = quote === '"' ? '' : '"';
      continue;
    }

    if (char === "'" && quote === '') {
      quote = "'";
      continue;
    }

    if (char === '`') {
      let end = index + 1;
      let innerEscaped = false;
      for (; end < segment.length; end++) {
        const innerChar = segment[end]!;
        if (innerEscaped) {
          innerEscaped = false;
          continue;
        }
        if (innerChar === '\\') {
          innerEscaped = true;
          continue;
        }
        if (innerChar === '`') break;
      }
      if (end >= segment.length) {
        break;
      }

      const inner = segment.slice(index + 1, end).trim();
      const match = inner.match(/^pgrep\b(.*)$/i);
      if (match) {
        args.push(match[1] ?? '');
      }
      index = end;
      continue;
    }

    if (char !== '$' || segment[index + 1] !== '(') {
      continue;
    }

    const end = segment.indexOf(')', index + 2);
    if (end === -1) {
      break;
    }

    const inner = segment.slice(index + 2, end).trim();
    const match = inner.match(/^pgrep\b(.*)$/i);
    if (match) {
      args.push(match[1] ?? '');
    }
    index = end;
  }

  return args;
}

// 【補足】kill セグメント内の pgrep 置換が自プロセスを対象にしているか。
// 【注意】`kill 1234` のような PID 直接指定は対象外（特定 PID の kill は許可される設計）。
function killCommandTargetsSelf(segment: string): boolean {
  return pgrepSubstitutionArgs(segment).some((args) => {
    const parsed = parseShellSegment(`pgrep ${args}`);
    return parsed !== null && pgrepTargetsSelf(parsed);
  });
}

// 【補足】`pgrep node | xargs kill` の後段のように、セグメントが xargs 経由で kill を呼ぶか。
function xargsInvokesKill(segment: string | undefined): boolean {
  if (!segment) {
    return false;
  }
  const parsed = parseShellSegment(segment);
  if (!parsed) {
    return false;
  }
  const tokens = unwrapExecutionPrefixes(parsed);
  if (normalizeExecutableName(tokens[0] ?? '') !== 'xargs') {
    return false;
  }

  const commandTokens = unwrapExecutionPrefixes(
    commandArguments(tokens, XARGS_OPTIONS_WITH_VALUES),
  );
  const command = commandTokens.find((token) => !isOptionToken(token));
  return normalizeExecutableName(command ?? '') === 'kill';
}

// 【補足】コマンドが実行中の qwen-code プロセス自身を終了させうるかを検出する（true なら拒否）。
// 呼び出し元: packages/core/src/tools/shell.ts（実行前に SHELL_SELF_KILL_REJECTION を返す）。
// 手順:
//   1. "kill" を含まなければ即 false（高速パス。taskkill/pkill/killall もすべて含む）。
//   2. ラッパーの別解釈（unresolvedWrapperAlternatePayload）も再帰的に検査する。
//   3. セグメントごとに実行プレフィックス（sudo/env 等）を剥がし、taskkill/killall/pkill/kill/
//      pgrep|xargs kill の各パターンを判定する。
export function detectSelfKillCommand(command: string): boolean {
  if (!/kill/i.test(command)) {
    return false;
  }

  // An unresolvable -c payload may be the option terminator: the word
  // after it is a script bash runs, so the self-kill gate reads it too
  // (R7-9). The base reading is still evaluated below.
  //
  // 日本語
  // 解決不能な -c ペイロードはオプション終端記号かもしれない: その後の語は bash が実行する
  // スクリプトになるので、自プロセス kill のゲートはそれも読む（R7-9）。基本の読み方も
  // 引き続き下で評価する。
  const alternate = unresolvedWrapperAlternatePayload(command);
  if (alternate !== null && detectSelfKillCommand(alternate)) {
    return true;
  }

  const segments = getCommandSegments(command);
  for (let index = 0; index < segments.length; index++) {
    const segment = segments[index]!;
    const parsed = parseShellSegment(segment);
    if (!parsed) {
      continue;
    }

    const tokens = unwrapExecutionPrefixes(parsed);
    if (tokens.length === 0) {
      continue;
    }

    const root = normalizeExecutableName(tokens[0]!);
    if (root === 'taskkill' && taskkillTargetsSelf(tokens)) {
      return true;
    }
    if (root === 'killall' && killallTargetsSelf(tokens)) {
      return true;
    }
    if (root === 'pkill' && pkillTargetsSelf(tokens)) {
      return true;
    }
    if (root === 'kill' && killCommandTargetsSelf(segment)) {
      return true;
    }
    if (root === 'pgrep' && pgrepTargetsSelf(tokens)) {
      for (let j = index + 1; j < segments.length; j++) {
        if (xargsInvokesKill(segments[j])) {
          return true;
        }
      }
    }
  }

  return false;
}

/**
 * Strip a single bare trailing `&` (bash background operator) from a
 * command string. Returns the input unchanged if the trailing form is
 * `&&` (logical AND), `\&` (escaped literal `&`), or there is no `&`
 * at the end at all.
 *
 * 日本語
 * コマンド文字列の末尾にある単独の `&`（bash のバックグラウンド演算子）を 1 つ取り除く。
 * 末尾が `&&`（論理 AND）、`\&`（エスケープされた文字 `&`）の場合や、末尾に `&` が
 * まったく無い場合は入力をそのまま返す。
 * 【補足】このファイル内の normalizeMonitorCommand() から呼ばれる（Monitor 用に末尾の & を
 * 外すため）。なお packages/core/src/tools/shell.ts には同名の別実装（ローカル関数）がある。
 */
export function stripTrailingBackgroundAmp(command: string): string {
  const trimmed = command.trimEnd();
  if (!trimmed.endsWith('&')) return command;
  if (trimmed.endsWith('&&')) return command;
  if (trimmed.endsWith('\\&')) return command;
  return trimmed.slice(0, -1).trimEnd();
}

// 【補足】トップレベル（引用符・バッククォート・`$(...)`/`<(...)`/`>(...)` の外）に、末尾以外の
// 位置でバックグラウンド演算子 `&` があるかを判定する。例: `sleep 1 & echo hi` → true、
// `cmd &` → false（末尾のみ）、`a && b` / `2>&1` / `&>file` / `|&` → false。
// 呼び出し元: hasUnsafeMonitorBackgroundOperator()（tools/monitor.ts の検証）、backgroundsAtLevel()。
export function hasNonFinalTopLevelBackgroundOperator(
  command: string,
): boolean {
  let quote: '"' | "'" | '' = '';
  let escaped = false;
  let inBackticks = false;
  let commandSubstitutionDepth = 0;

  const previousNonWhitespace = (index: number): string | undefined => {
    for (let i = index - 1; i >= 0; i--) {
      const char = command[i];
      if (char !== undefined && !/\s/.test(char)) return char;
    }
    return undefined;
  };

  for (let i = 0; i < command.length; i++) {
    const char = command[i]!;

    if (quote === "'") {
      if (char === "'") quote = '';
      continue;
    }

    if (quote === '"') {
      if (escaped) {
        escaped = false;
      } else if (char === '\\') {
        escaped = true;
      } else if (char === '"') {
        quote = '';
      }
      continue;
    }

    if (inBackticks) {
      if (escaped) {
        escaped = false;
      } else if (char === '\\') {
        escaped = true;
      } else if (char === '`') {
        inBackticks = false;
      }
      continue;
    }

    if (escaped) {
      escaped = false;
      continue;
    }

    if (char === '\\') {
      escaped = true;
      continue;
    }

    if (char === '"' || char === "'") {
      quote = char;
      continue;
    }

    if (char === '`') {
      inBackticks = true;
      continue;
    }

    if (
      (char === '$' || char === '<' || char === '>') &&
      command[i + 1] === '('
    ) {
      commandSubstitutionDepth++;
      i++;
      continue;
    }

    if (char === ')' && commandSubstitutionDepth > 0) {
      commandSubstitutionDepth--;
      continue;
    }

    if (char !== '&' || commandSubstitutionDepth > 0) {
      continue;
    }

    const next = command[i + 1];
    const previous = previousNonWhitespace(i);
    if (
      next === '&' ||
      next === '>' ||
      previous === '&' ||
      previous === '>' ||
      previous === '<' ||
      previous === '|'
    ) {
      continue;
    }

    return command.slice(i + 1).trim().length > 0;
  }

  return false;
}

// 【補足】parseMonitorShellWrapper() の解析結果。
//   wrapperTokens: ラッパー部分のトークン（先頭の環境変数代入、bash、フラグ、-c など）。
//                  ラッパーでなければ undefined（`?:` はオプショナルプロパティ）。
//   innerCommand: -c に渡されたスクリプト（外側の引用符は除去済み）。
//   innerQuote: そのスクリプトを囲んでいた引用符の種類（無ければ ''）。
//   innerArgsSuffix: スクリプトの後ろに続く部分（$0, $1... になる位置引数、または後続コマンド）。
interface ParsedMonitorShellWrapper {
  wrapperTokens?: string[];
  innerCommand: string;
  innerQuote: '"' | "'" | '';
  innerArgsSuffix?: string;
  /** The `-c` terminator token itself expands into the script word. （`-c` の後の終端記号トークン自体が、展開されてスクリプトの語になる。） */
  payloadInTerminator?: boolean;
}

// 【補足】normalizeMonitorCommand() の戻り値。用途別に 3 種類のコマンド文字列を持つ。
//   analysisCommand: 解析用（ラッパーを剥がし、末尾の & を除いた内側のコマンド）。
//   safetyCommand: 権限判定（Bash(...) ルール照合）に使う文字列。
//   spawnCommand: 実際に起動するコマンド（ラッパーは保ちつつ末尾の & を除いたもの）。
//   strippedTrailingAmp: 末尾の & を取り除いたかどうか。
export interface NormalizedMonitorCommand {
  analysisCommand: string;
  safetyCommand: string;
  spawnCommand: string;
  strippedTrailingAmp: boolean;
}

// 【補足】入力の先頭から 1 つのシェルトークン（空白区切りの語）を切り出し、{ token, rest } を返す。
// 引用符・エスケープ・バッククォート・`$(...)` の内側の空白では区切らない。
// 引用符等が閉じていない（不完全な入力）場合や入力が空の場合は null を返す。
// このファイル内のラッパー解析（stripShellWrapper / parseMonitorShellWrapper 等）の基礎部品。
function takeLeadingToken(
  input: string,
): { token: string; rest: string } | null {
  const trimmed = input.trimStart();
  if (!trimmed) {
    return null;
  }

  let quote: '"' | "'" | '' = '';
  let escaped = false;
  let inBackticks = false;
  let commandSubstitutionDepth = 0;
  let idx = 0;

  while (idx < trimmed.length) {
    const char = trimmed[idx];
    if (!char) {
      break;
    }

    if (quote === "'") {
      if (char === "'") {
        quote = '';
      }
      idx++;
      continue;
    }

    if (quote === '"') {
      if (escaped) {
        escaped = false;
      } else if (char === '\\') {
        escaped = true;
      } else if (char === '"') {
        quote = '';
      }
      idx++;
      continue;
    }

    if (inBackticks) {
      if (escaped) {
        escaped = false;
      } else if (char === '\\') {
        escaped = true;
      } else if (char === '`') {
        inBackticks = false;
      }
      idx++;
      continue;
    }

    if (escaped) {
      escaped = false;
      idx++;
      continue;
    }

    if (char === '\\') {
      escaped = true;
      idx++;
      continue;
    }

    if (char === '"' || char === "'") {
      quote = char;
      idx++;
      continue;
    }

    if (char === '`') {
      inBackticks = true;
      idx++;
      continue;
    }

    if (
      (char === '$' || char === '<' || char === '>') &&
      trimmed[idx + 1] === '('
    ) {
      commandSubstitutionDepth++;
      idx += 2;
      continue;
    }

    if (char === ')' && commandSubstitutionDepth > 0) {
      commandSubstitutionDepth--;
      idx++;
      continue;
    }

    if (/\s/.test(char) && commandSubstitutionDepth === 0) {
      break;
    }

    idx++;
  }

  if (
    idx === 0 ||
    quote ||
    escaped ||
    inBackticks ||
    commandSubstitutionDepth
  ) {
    return null;
  }

  return {
    token: trimmed.slice(0, idx),
    rest: trimmed.slice(idx),
  };
}

// 【補足】両端が同じ種類の引用符で囲まれていれば外し、その引用符の種類と共に返す。
// 【注意】`'a' 'b'` のように両端が引用符でも中で閉じている場合も剥がしてしまう簡易実装。
function stripSymmetricQuotes(command: string): {
  value: string;
  quote: '"' | "'" | '';
} {
  const trimmed = command.trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return {
      value: trimmed.substring(1, trimmed.length - 1),
      quote: trimmed[0] as '"' | "'",
    };
  }

  return { value: trimmed, quote: '' };
}

// 【補足】ラッパー判定用にトークンを正規化する（引用符除去、`\` → `/`、小文字化）。
// Windows の `C:\Windows\System32\cmd.exe` も `.../cmd.exe` として扱えるようにするため。
function getNormalizedShellToken(token: string): string {
  return stripSymmetricQuotes(token).value.replace(/\\/g, '/').toLowerCase();
}

function isEnvAssignmentToken(token: string): boolean {
  return ENV_ASSIGNMENT_REGEX.test(stripSymmetricQuotes(token).value);
}

function getShellWrapperBase(token: string): string | undefined {
  return getNormalizedShellToken(token).split('/').pop();
}

// 【補足】トークンが既知のシェルラッパー（sh/bash/zsh/cmd/powershell/pwsh、.exe 付き可）か。
function isKnownMonitorWrapperToken(token: string): boolean {
  const base = getShellWrapperBase(token);
  return (
    base === 'sh' ||
    base === 'sh.exe' ||
    base === 'bash' ||
    base === 'bash.exe' ||
    base === 'zsh' ||
    base === 'zsh.exe' ||
    base === 'cmd' ||
    base === 'cmd.exe' ||
    base === 'powershell' ||
    base === 'powershell.exe' ||
    base === 'pwsh' ||
    base === 'pwsh.exe'
  );
}

// 【補足】ラッパーのフラグらしいトークンか（`-x`、cmd の `/d`、`+o`）。
function isShellWrapperFlagToken(normalizedToken: string): boolean {
  return (
    normalizedToken.startsWith('-') ||
    normalizedToken.startsWith('/') ||
    normalizedToken === '+o'
  );
}

// 【補足】次のトークンを値として取るラッパーフラグか（`-o pipefail`、PowerShell の
// `-ExecutionPolicy Bypass` など）。値をコマンドマーカーと誤認しないために使う。
function shellWrapperFlagConsumesOperand(token: string): boolean {
  const normalized = getNormalizedShellToken(token);
  if (optionHasInlineValue(token)) {
    return false;
  }
  return (
    normalized === '-o' ||
    normalized === '+o' ||
    normalized === '-executionpolicy' ||
    normalized === '-file' ||
    normalized === '-encodedcommand'
  );
}

function shellWrapperCommandConsumesRest(wrapperToken: string): boolean {
  const base = getShellWrapperBase(wrapperToken);
  // POSIX shells pass exactly one argument after -c as the command string.
  // cmd.exe and PowerShell treat the remaining tokens after /c or -Command as
  // the command, so unquoted inner commands need the full rest of the line.
  //
  // 日本語
  // POSIX シェルは -c の後のちょうど 1 引数をコマンド文字列として受け取る。
  // cmd.exe と PowerShell は /c や -Command の後の残りのトークンすべてをコマンドとして扱うので、
  // 引用符のない内側のコマンドには行の残り全体が必要になる。
  return (
    base === 'cmd' ||
    base === 'cmd.exe' ||
    base === 'powershell' ||
    base === 'powershell.exe' ||
    base === 'pwsh' ||
    base === 'pwsh.exe'
  );
}

// 【補足】ラッパーの種類に応じて、トークンが「次がコマンド」を示すマーカーかを判定する。
// cmd: `/c`、PowerShell: `-Command` / `-c`、POSIX シェル: `-c` または `-lc` `-ec` のように
// c を含む短いフラグの束。
function isMonitorCommandMarker(wrapperToken: string, token: string): boolean {
  const base = getShellWrapperBase(wrapperToken);
  const normalized = getNormalizedShellToken(token);

  if (base === 'cmd' || base === 'cmd.exe') {
    return normalized === '/c';
  }

  if (
    base === 'powershell' ||
    base === 'powershell.exe' ||
    base === 'pwsh' ||
    base === 'pwsh.exe'
  ) {
    return normalized === '-command' || normalized === '-c';
  }

  return normalized === '-c' || /^-[a-z]*c[a-z]*$/i.test(normalized);
}

// 【補足】stripShellWrapper() と同じ手順でラッパーを解析するが、文字列を返すだけでなく
// ラッパーのトークン列・内側スクリプト・引用符種別・後続部分を構造化して返す
// （Monitor ツール用に、ラッパーを保ったまま起動コマンドを組み立て直すため）。
// ラッパーでない／解析できない場合は { innerCommand: 元の文字列, innerQuote: '' } を返す。
function parseMonitorShellWrapper(command: string): ParsedMonitorShellWrapper {
  const trimmed = command.trim();
  let rest = trimmed;
  const leadingEnvTokens: string[] = [];

  while (true) {
    const token = takeLeadingToken(rest);
    if (!token || !isEnvAssignmentToken(token.token)) {
      break;
    }
    leadingEnvTokens.push(token.token);
    rest = token.rest;
  }

  const wrapperToken = takeLeadingToken(rest);
  if (!wrapperToken || !isKnownMonitorWrapperToken(wrapperToken.token)) {
    return {
      innerCommand: trimmed,
      innerQuote: '',
    };
  }

  rest = wrapperToken.rest;
  const wrapperTokens = [...leadingEnvTokens, wrapperToken.token];

  while (true) {
    const token = takeLeadingToken(rest);
    if (!token) {
      return {
        innerCommand: trimmed,
        innerQuote: '',
      };
    }

    if (isMonitorCommandMarker(wrapperToken.token, token.token)) {
      wrapperTokens.push(token.token);
      // Same option-terminator reading as stripShellWrapper: every decoded
      // spelling of `--` hands `-c` the NEXT word, except for cmd/PowerShell
      // which have no option parser.
      //
      // 日本語
      // stripShellWrapper と同じオプション終端記号の読み方: デコード後に `--` となるあらゆる表記は
      // `-c` に「次の」語を渡す。ただしオプション解析を持たない cmd/PowerShell は除く。
      let markerRest = token.rest;
      let payloadInTerminator = false;
      const afterTerminator = shellWrapperCommandConsumesRest(
        wrapperToken.token,
      )
        ? null
        : restAfterOptionTerminator(markerRest);
      if (afterTerminator !== null) {
        const terminatorToken = takeLeadingToken(markerRest)!.token;
        wrapperTokens.push(terminatorToken);
        payloadInTerminator = braceAlternatives(terminatorToken) !== null;
        markerRest = afterTerminator;
      }
      const commandToken = takeLeadingToken(markerRest);
      if (!commandToken) {
        return {
          innerCommand: trimmed,
          innerQuote: '',
        };
      }
      const { value: innerCommand, quote: innerQuote } = stripSymmetricQuotes(
        commandToken.token,
      );
      return {
        wrapperTokens,
        innerCommand,
        innerQuote,
        // Blanks only: a newline right after the script separates the
        // next command, which the script's positional words are not.
        //
        // 日本語
        // 取り除くのは空白とタブだけ: スクリプト直後の改行は次のコマンドとの区切りであり、
        // スクリプトの位置引数とは別物なので残す（runsOnlyComments が改行の有無で判断する）。
        innerArgsSuffix: commandToken.rest.replace(/^[ \t]+/, ''),
        payloadInTerminator,
      };
    }

    const normalized = getNormalizedShellToken(token.token);
    if (!isShellWrapperFlagToken(normalized)) {
      return {
        innerCommand: trimmed,
        innerQuote: '',
      };
    }

    wrapperTokens.push(token.token);
    rest = token.rest;
    if (shellWrapperFlagConsumesOperand(token.token)) {
      const operandToken = takeLeadingToken(rest);
      if (!operandToken) {
        return {
          innerCommand: trimmed,
          innerQuote: '',
        };
      }
      wrapperTokens.push(operandToken.token);
      rest = operandToken.rest;
    }
  }
}

// 【補足】Monitor ツール（長時間動くコマンドを監視するツール）や cron 用にコマンドを正規化し、
// 解析用・権限判定用・起動用の 3 つの文字列を作る（NormalizedMonitorCommand 参照）。
// 例: `bash -lc 'tail -f log &'`
//   → analysisCommand = `tail -f log`、safetyCommand = `tail -f log`、
//     spawnCommand = `bash -lc 'tail -f log'`、strippedTrailingAmp = true
// 呼び出し元: tools/monitor.ts、tools/cron-create.ts、services/cron-gate.ts、
// permissions/permission-manager.ts、permissions/autoMode.ts。
export function normalizeMonitorCommand(
  command: string,
): NormalizedMonitorCommand {
  const {
    wrapperTokens,
    innerCommand,
    innerQuote,
    innerArgsSuffix,
    payloadInTerminator,
  } = parseMonitorShellWrapper(command);
  const leadingEnvTokens =
    wrapperTokens?.filter((token) => isEnvAssignmentToken(token)) ?? [];
  const analysisCommand = stripTrailingBackgroundAmp(innerCommand);
  const rawInnerArgsSuffix = innerArgsSuffix?.trim() ?? '';
  const normalizedInnerArgsSuffix =
    stripTrailingBackgroundAmp(rawInnerArgsSuffix);
  // Permission safety focuses on command text that the shell may expand or
  // execute: leading env assignments, the -c script, and argv suffixes. Wrapper
  // flags are preserved in spawnCommand, but are not converted into Bash(...)
  // command-rule surface.
  // An unresolvable payload keeps the WHOLE wrapper as the safety surface:
  // appending the following word surfaces the script bash may run, so a
  // `Bash(bash -c *)` wildcard no longer covers the unreadable spelling
  // while its readable twin asks (R7-9).
  //
  // 日本語
  // 権限の安全性判定は、シェルが展開・実行しうるコマンドテキストに焦点を当てる: 先頭の環境変数代入、
  // -c のスクリプト、argv の後続部分。ラッパーのフラグは spawnCommand には残すが、Bash(...) の
  // コマンドルールの照合対象には変換しない。
  // 解決不能なペイロードの場合は、ラッパー「全体」を安全性判定の対象として残す: 続く語を付け足す
  // ことで bash が実行しうるスクリプトが表に出るので、読み取れる表記の方が確認を求められるのに、
  // 読み取れない表記が `Bash(bash -c *)` のワイルドカードで許可されてしまう、ということが
  // なくなる（R7-9）。
  const alternatePayload = wrapperTokens
    ? unresolvedWrapperAlternatePayload(command)
    : null;
  const removedInner = wrapperTokens
    ? shellWordQuoteRemoval(innerCommand)
    : null;
  const payloadUnresolved =
    removedInner !== null && removedInner.hasExpansion && !innerQuote;
  const safetyParts = [
    ...(wrapperTokens ? leadingEnvTokens : []),
    analysisCommand,
    ...(normalizedInnerArgsSuffix ? [normalizedInnerArgsSuffix] : []),
  ];
  const safetyCommand =
    wrapperTokens && !payloadUnresolved && safetyParts.length > 0
      ? safetyParts.join(' ').trim()
      : payloadUnresolved
        ? [safetyParts.join(' ').trim(), alternatePayload ?? '']
            .filter(Boolean)
            .join(' ')
        : analysisCommand;
  const strippedTrailingAmp =
    analysisCommand !== innerCommand ||
    normalizedInnerArgsSuffix !== rawInnerArgsSuffix;
  const spawnCommand = wrapperTokens
    ? [
        wrapperTokens.join(' '),
        payloadInTerminator
          ? ''
          : innerQuote
            ? `${innerQuote}${analysisCommand}${innerQuote}`
            : analysisCommand,
        normalizedInnerArgsSuffix,
      ]
        .filter(Boolean)
        .join(' ')
    : analysisCommand;

  return {
    analysisCommand,
    safetyCommand,
    spawnCommand,
    strippedTrailingAmp,
  };
}

// 【補足】Monitor ツールに渡されたコマンドが、途中で `&` によりプロセスをバックグラウンド化
// しているか（監視対象から外れたプロセスが残るのを防ぐため拒否する）。
// 呼び出し元: packages/core/src/tools/monitor.ts の入力検証。
export function hasUnsafeMonitorBackgroundOperator(command: string): boolean {
  const { innerCommand, innerArgsSuffix } = parseMonitorShellWrapper(command);
  return (
    hasNonFinalTopLevelBackgroundOperator(innerCommand) ||
    hasNonFinalTopLevelBackgroundOperator(innerArgsSuffix ?? '')
  );
}

/**
 * Whether `command` runs nothing but comments: every line blank or a `#`
 * comment, or a shell wrapper whose script does (checked the same way, so
 * nested wrappers too) with nothing after that script. Anything after the
 * script (`bash -c '# x' && echo hi`) may run, so it counts as a command;
 * plain words there are the script's positional parameters. Explicit no-ops
 * such as `true` and `:` are commands. Best-effort: a wrapper behind a
 * prefix (`nohup bash -c '# x'`) is not looked into.
 *
 * 日本語
 * `command` がコメント以外何も実行しないか: すべての行が空行または `#` コメントであるか、
 * スクリプトがそうであるシェルラッパー（同じ方法で検査するので入れ子のラッパーも可）で、
 * そのスクリプトの後に何も無いもの。スクリプトの後に何かあれば（`bash -c '# x' && echo hi`）
 * 実行されうるのでコマンドとみなす。そこにある単なる語はスクリプトの位置パラメータである。
 * `true` や `:` のような明示的な no-op はコマンドとみなす。ベストエフォート: プレフィックスの
 * 後ろにあるラッパー（`nohup bash -c '# x'`）の中までは見ない。
 * 【補足】呼び出し元: packages/core/src/services/cron-gate.ts（何もしない cron ジョブの検出）。
 */
export function runsOnlyComments(command: string): boolean {
  const { wrapperTokens, innerCommand, innerArgsSuffix } =
    parseMonitorShellWrapper(command);
  if (wrapperTokens) {
    const suffix = innerArgsSuffix ?? '';
    // A newline right after the script starts the next command: both must
    // run only comments.
    // スクリプト直後の改行は次のコマンドの開始: 両方ともコメントのみでなければならない。
    if (/^\r?\n/.test(suffix)) {
      return (
        runsOnlyComments(innerCommand) &&
        runsOnlyComments(suffix.replace(/^\r?\n/, ''))
      );
    }
    // Words after the script are its positional parameters, which run
    // nothing; an operator there (`&& echo hi`, `; …`) runs more.
    //
    // 日本語
    // スクリプトの後の語はその位置パラメータであり何も実行しない。そこに演算子
    // （`&& echo hi`、`; …`）があれば、さらに何かが実行される。
    return !/[;&|()\n`]|\$\(/.test(suffix) && runsOnlyComments(innerCommand);
  }
  return command.split('\n').every((line) => /^\s*(#|$)/.test(line));
}

/**
 * Whether a command backgrounds any part of itself with `&`: anywhere at its
 * top level, at its end, or inside a script it hands to a shell wrapper —
 * also a wrapper behind a prefix `normalizeMonitorCommand` does not unwrap
 * (`nohup bash -c './probe.sh &'`, `sudo -u ci bash -c …`, `env FOO=1 bash
 * -c …`). Nested scripts are checked the same way. An `&` inside a quoted
 * argument that is not a shell script (`gh api 'pulls?a=1&b=2'`) or escaped
 * at the end (`echo done \&`) does not count.
 *
 * The check is lexical and errs toward refusing. Each level is read twice,
 * with comments and without, and an `&` either reading finds counts: a
 * quote inside a comment cannot hide a later `&`, and neither can a `#` the
 * comment rule misreads inside `$(…)`, `$'…'` or an escaped wrapper quote.
 * So an `&` inside a comment, in a heredoc body, in `(( … ))`, or escaped
 * inside a double-quoted wrapper script is refused too.
 *
 * 日本語
 * コマンドが自身のどこかの部分を `&` でバックグラウンド化しているか: トップレベルのどこか、
 * 末尾、またはシェルラッパーに渡すスクリプトの中 — normalizeMonitorCommand が剥がさない
 * プレフィックスの後ろのラッパー（`nohup bash -c './probe.sh &'`、`sudo -u ci bash -c …`、
 * `env FOO=1 bash -c …`）も含む。入れ子のスクリプトも同じ方法で検査する。シェルスクリプトでない
 * 引用符付き引数の中の `&`（`gh api 'pulls?a=1&b=2'`）や、末尾でエスケープされたもの
 * （`echo done \&`）は数えない。
 *
 * この検査は字句的なもので、拒否する側に倒れる。各階層を、コメントありとコメントなしの 2 通りで
 * 読み、どちらかで `&` が見つかればそれを数える: コメント内の引用符が後ろの `&` を隠すことはできず、
 * `$(…)`、`$'…'`、エスケープされたラッパー引用符の中でコメント規則が誤読する `#` も同様に隠せない。
 * そのため、コメント内、ヒアドキュメント本体、`(( … ))` の中、二重引用符のラッパースクリプト内で
 * エスケープされた `&` も拒否される。
 * 【補足】呼び出し元: packages/core/src/services/cron-gate.ts（cron ジョブ内での
 * バックグラウンド化を拒否する）。
 */
export function backgroundsAnyPart(command: string): boolean {
  return (
    backgroundsAtLevel(command, true) || backgroundsAtLevel(command, false)
  );
}

/** One reading of {@link backgroundsAnyPart} at this level; scripts it
 * hands to a wrapper are read both ways again.
 *
 * 日本語
 * この階層での {@link backgroundsAnyPart} の 1 通りの読み方。ラッパーに渡すスクリプトは
 * 再び 2 通りで読まれる。
 * 【補足】ラッパーが先頭に無い場合は、トークンを 1 つずつ進めながら途中にラッパーが
 * 現れないか探す（`nohup bash -c ...` 対策）。 */
function backgroundsAtLevel(command: string, dropComments: boolean): boolean {
  const read = (text: string) =>
    dropComments ? stripShellComments(text) : text;
  const text = read(command);
  const { wrapperTokens, innerCommand, innerArgsSuffix } =
    parseMonitorShellWrapper(text);
  for (const part of [innerCommand, innerArgsSuffix ?? '']) {
    const code = read(part);
    if (
      hasNonFinalTopLevelBackgroundOperator(code) ||
      endsWithBackgroundAmp(code)
    ) {
      return true;
    }
  }
  if (wrapperTokens) return backgroundsAnyPart(innerCommand);
  // Not a wrapper at the head: look for one further along. Each recursion
  // only enters a wrapper's script, which is shorter than the command.
  //
  // 日本語
  // 先頭がラッパーではない: さらに先を探す。各再帰はラッパーのスクリプト（元のコマンドより短い）
  // にしか入らないので、再帰は必ず終わる。
  let rest = takeLeadingToken(text)?.rest ?? '';
  for (
    let token = takeLeadingToken(rest);
    token;
    token = takeLeadingToken(rest)
  ) {
    if (
      parseMonitorShellWrapper(rest).wrapperTokens &&
      backgroundsAnyPart(rest)
    ) {
      return true;
    }
    rest = token.rest;
  }
  return false;
}

/**
 * Whether `command` ends with an `&` that backgrounds it: not the second half
 * of `&&`, and not escaped by an odd run of backslashes (`\&` is a literal
 * ampersand; `\\&` is a literal backslash, then a backgrounding `&`).
 *
 * 日本語
 * `command` が、それをバックグラウンド化する `&` で終わっているか: `&&` の後半ではなく、
 * 奇数個のバックスラッシュでエスケープされてもいないもの（`\&` は文字としての `&`、
 * `\\&` は文字としてのバックスラッシュの後にバックグラウンド化の `&`）。
 */
function endsWithBackgroundAmp(command: string): boolean {
  const text = command.trimEnd();
  if (!text.endsWith('&') || text.endsWith('&&')) return false;
  let backslashes = 0;
  for (let at = text.length - 2; at >= 0 && text[at] === '\\'; at--) {
    backslashes++;
  }
  return backslashes % 2 === 0;
}

/**
 * `command` without its comments: a `#` that starts a word outside quotes
 * runs to the end of its line. Quotes and backslash escapes are tracked, so
 * `'#'`, `"a # b"`, `a\#b`, `$#` and `${#v}` stay.
 *
 * 日本語
 * コメントを取り除いた `command`: 引用符の外で語の先頭にある `#` から、その行の終わりまでが
 * コメント。引用符とバックスラッシュエスケープは追跡するので、`'#'`、`"a # b"`、`a\#b`、`$#`、
 * `${#v}` は残る。
 */
function stripShellComments(command: string): string {
  let out = '';
  let quote: "'" | '"' | '' = '';
  for (let at = 0; at < command.length; at++) {
    const char = command[at]!;
    if (quote === "'") {
      out += char;
      if (char === "'") quote = '';
      continue;
    }
    if (char === '\\') {
      out += char + (command[at + 1] ?? '');
      at++;
      continue;
    }
    if (quote === '"') {
      out += char;
      if (char === '"') quote = '';
      continue;
    }
    if (char === "'" || char === '"') {
      quote = char;
      out += char;
      continue;
    }
    if (char === '#' && (at === 0 || /[\s;&|()<>]/.test(command[at - 1]!))) {
      const end = command.indexOf('\n', at);
      if (end < 0) break;
      at = end - 1;
      continue;
    }
    out += char;
  }
  return out;
}

/**
 * Detects command substitution patterns in a shell command, following bash quoting rules:
 * - Single quotes ('): Everything literal, no substitution possible
 * - Double quotes ("): Command substitution with $() and backticks unless escaped with \
 * - No quotes: Command substitution with $(), <(), and backticks
 *
 * This function also understands heredocs:
 * - If a heredoc delimiter is quoted (e.g. `<<'EOF'`), bash will not perform
 *   expansions in the heredoc body, so substitution-like text is allowed.
 * - If a heredoc delimiter is unquoted (e.g. `<<EOF`), bash will perform
 *   expansions in the heredoc body, so command substitution is blocked there too.
 *
 * 日本語
 * bash の引用規則に従って、シェルコマンド内のコマンド置換パターンを検出する:
 * - 単一引用符（'）: すべて文字どおりで、置換は起こりえない
 * - 二重引用符（"）: \ でエスケープされていなければ $() とバッククォートによる置換が起きる
 * - 引用符なし: $()、<()、バッククォートによる置換が起きる
 *
 * この関数はヒアドキュメントも理解する:
 * - ヒアドキュメントの区切り語が引用符付き（例: `<<'EOF'`）なら、bash は本体で展開を行わないので、
 *   置換に似たテキストは許可される。
 * - 区切り語が引用符なし（例: `<<EOF`）なら、bash は本体で展開を行うので、そこでのコマンド置換も
 *   ブロックする。
 *
 * 【補足】処理の流れ（1 文字ずつ走査する状態機械）:
 *   1. 改行に達したら、保留中のヒアドキュメント本体を consumeHeredocBodies で読み進める。
 *   2. 引用符の外の `#` 以降はコメントとして行末まで無視する。
 *   3. バックスラッシュエスケープを処理（`$\<改行>(` のような行継続による `$(` 合成も検出）。
 *   4. 引用符／バッククォートの状態を更新し、`<<` を見つけたらヒアドキュメントとして登録する。
 *   5. 単一引用符の外で `$(`、`${var@P}`、`<(`、`>(`、バッククォートがあれば true。
 * 呼び出し元: utils/shellReadOnlyChecker.ts、およびこのファイル内の hasShellSubstitution()、
 * buildShellExecWarnings()、checkCommandPermissions()。
 *
 * @param command The shell command string to check （検査するシェルコマンド文字列）
 * @returns true if command substitution would be executed by bash （bash がコマンド置換を実行することになる場合 true）
 */
export function detectCommandSubstitution(command: string): boolean {
  // 【補足】関数内でローカルな型エイリアスを宣言できる（このスコープ内でのみ有効）。
  // 内部ヘルパーもアロー関数として関数内に定義し、command をクロージャで参照している。
  type PendingHeredoc = {
    delimiter: string;
    isQuotedDelimiter: boolean;
    stripLeadingTabs: boolean;
  };

  const isCommentStart = (index: number): boolean => {
    if (command[index] !== '#') return false;
    if (index === 0) return true;

    const prev = command[index - 1]!;
    if (prev === ' ' || prev === '\t' || prev === '\n' || prev === '\r') {
      return true;
    }

    // `#` starts a comment when it begins a word. In practice this includes
    // common command separators/operators where a new word can begin.
    //
    // 日本語
    // `#` は語の先頭にあるときコメントを開始する。実際には、新しい語が始まりうる一般的な
    // コマンド区切り／演算子の直後も含む。
    return [';', '&', '|', '(', ')', '<', '>'].includes(prev);
  };

  const isWordBoundary = (char: string): boolean => {
    if (char === ' ' || char === '\t' || char === '\n' || char === '\r') {
      return true;
    }
    // Shell metacharacters that would terminate a WORD token in this context.
    // This helps correctly parse heredoc delimiters in cases like `<<EOF;`.
    //
    // 日本語
    // この文脈で WORD トークンを終わらせるシェルのメタ文字。
    // `<<EOF;` のようなケースでヒアドキュメントの区切り語を正しく解析するのに役立つ。
    return [';', '&', '|', '<', '>', '(', ')'].includes(char);
  };

  const parseHeredocOperator = (
    startIndex: number,
  ): { nextIndex: number; heredoc: PendingHeredoc } | null => {
    // startIndex points at the first '<' of the `<<` operator.
    // startIndex は `<<` 演算子の最初の '<' を指している。
    if (command[startIndex] !== '<' || command[startIndex + 1] !== '<') {
      return null;
    }

    let i = startIndex + 2;
    const stripLeadingTabs = command[i] === '-';
    if (stripLeadingTabs) i++;

    // Skip whitespace between operator and delimiter word.
    // 演算子と区切り語の間の空白を読み飛ばす。
    while (i < command.length && (command[i] === ' ' || command[i] === '\t')) {
      i++;
    }

    // Parse the delimiter WORD token. If any quoting is used in the delimiter,
    // bash disables expansions in the heredoc body.
    //
    // 日本語
    // 区切り語の WORD トークンを解析する。区切り語のどこかに引用が使われていれば、
    // bash はヒアドキュメント本体での展開を無効にする。
    let delimiter = '';
    let isQuotedDelimiter = false;
    let inSingleQuotes = false;
    let inDoubleQuotes = false;

    while (i < command.length) {
      const char = command[i]!;
      if (!inSingleQuotes && !inDoubleQuotes && isWordBoundary(char)) {
        break;
      }

      if (!inSingleQuotes && !inDoubleQuotes) {
        if (char === "'") {
          isQuotedDelimiter = true;
          inSingleQuotes = true;
          i++;
          continue;
        }
        if (char === '"') {
          isQuotedDelimiter = true;
          inDoubleQuotes = true;
          i++;
          continue;
        }
        if (char === '\\') {
          isQuotedDelimiter = true;
          i++;
          if (i >= command.length) break;
          delimiter += command[i]!;
          i++;
          continue;
        }
        delimiter += char;
        i++;
        continue;
      }

      if (inSingleQuotes) {
        if (char === "'") {
          inSingleQuotes = false;
          i++;
          continue;
        }
        delimiter += char;
        i++;
        continue;
      }

      // inDoubleQuotes
      // （ここに来るのは二重引用符の中にいる場合）
      if (char === '"') {
        inDoubleQuotes = false;
        i++;
        continue;
      }
      if (char === '\\') {
        // Backslash quoting is supported in double-quoted words. For our
        // purposes, treat it as quoting and include the escaped char as-is.
        //
        // 日本語
        // 二重引用符の語の中でもバックスラッシュによる引用は有効。ここでの目的上、それを引用として
        // 扱い、エスケープされた文字をそのまま含める。
        isQuotedDelimiter = true;
        i++;
        if (i >= command.length) break;
        delimiter += command[i]!;
        i++;
        continue;
      }
      delimiter += char;
      i++;
    }

    // If we couldn't parse a delimiter WORD, this isn't a supported heredoc
    // operator for our purposes (e.g. a here-string like `<<<`).
    //
    // 日本語
    // 区切り語の WORD を解析できなければ、ここでの目的上サポートするヒアドキュメント演算子ではない
    // （例: `<<<` のようなヒアストリング）。
    if (delimiter.length === 0) {
      return null;
    }

    return {
      nextIndex: i,
      heredoc: {
        delimiter,
        isQuotedDelimiter,
        stripLeadingTabs,
      },
    };
  };

  const lineHasCommandSubstitution = (line: string): boolean => {
    for (let i = 0; i < line.length; i++) {
      const char = line[i]!;
      const nextChar = line[i + 1];

      // In unquoted heredocs, backslash can be used to escape `$` and backticks.
      // 引用符なしのヒアドキュメントでは、バックスラッシュで `$` やバッククォートをエスケープできる。
      if (char === '\\') {
        i++; // Skip the escaped char (if any) （エスケープされた文字（あれば）を読み飛ばす）
        continue;
      }

      if (char === '$' && nextChar === '(') {
        return true;
      }

      if (char === '`') {
        return true;
      }
    }
    return false;
  };

  // 【補足】保留中のヒアドキュメント本体を、登録順に 1 つずつ行単位で読み進める。
  // 区切り語だけの行（`<<-` ならタブ除去後）で本体が終わる。引用符なし区切りの本体で
  // コマンド置換が見つかれば hasSubstitution: true を返す。
  const consumeHeredocBodies = (
    startIndex: number,
    pending: PendingHeredoc[],
  ): { nextIndex: number; hasSubstitution: boolean } => {
    let i = startIndex;

    for (const heredoc of pending) {
      // Track `$\<newline>` line continuations in unquoted heredocs, since
      // bash ignores `\<newline>` during heredoc expansions and this can join
      // `$` and `(` across lines to form `$(`.
      //
      // 日本語
      // 引用符なしのヒアドキュメントでは `$\<改行>` による行継続を追跡する。bash はヒアドキュメントの
      // 展開中に `\<改行>` を無視するため、行をまたいで `$` と `(` が繋がり `$(` になりうる。
      let pendingDollarLineContinuation = false;

      while (i <= command.length) {
        const lineStart = i;
        while (
          i < command.length &&
          command[i] !== '\n' &&
          command[i] !== '\r'
        ) {
          i++;
        }
        const lineEnd = i;

        let newlineLength = 0;
        if (
          i < command.length &&
          command[i] === '\r' &&
          command[i + 1] === '\n'
        ) {
          newlineLength = 2;
        } else if (
          i < command.length &&
          (command[i] === '\n' || command[i] === '\r')
        ) {
          newlineLength = 1;
        }

        const rawLine = command.slice(lineStart, lineEnd);
        const effectiveLine = heredoc.stripLeadingTabs
          ? rawLine.replace(/^\t+/, '')
          : rawLine;

        if (effectiveLine === heredoc.delimiter) {
          i = lineEnd + newlineLength;
          break;
        }

        if (!heredoc.isQuotedDelimiter) {
          if (pendingDollarLineContinuation && effectiveLine.startsWith('(')) {
            return { nextIndex: i, hasSubstitution: true };
          }

          if (lineHasCommandSubstitution(effectiveLine)) {
            return { nextIndex: i, hasSubstitution: true };
          }

          pendingDollarLineContinuation = false;
          if (
            newlineLength > 0 &&
            rawLine.length >= 2 &&
            rawLine.endsWith('\\') &&
            rawLine[rawLine.length - 2] === '$'
          ) {
            let backslashCount = 0;
            for (
              let j = rawLine.length - 3;
              j >= 0 && rawLine[j] === '\\';
              j--
            ) {
              backslashCount++;
            }
            const isEscapedDollar = backslashCount % 2 === 1;
            pendingDollarLineContinuation = !isEscapedDollar;
          }
        }

        // Advance to the next line (or end).
        // 次の行（または末尾）へ進む。
        i = lineEnd + newlineLength;
        if (newlineLength === 0) {
          break;
        }
      }
    }

    return { nextIndex: i, hasSubstitution: false };
  };

  let inSingleQuotes = false;
  let inDoubleQuotes = false;
  let inBackticks = false;
  let inComment = false;
  const pendingHeredocs: PendingHeredoc[] = [];
  let i = 0;

  while (i < command.length) {
    const char = command[i]!;
    const nextChar = command[i + 1];

    // If we just finished parsing a heredoc operator, the heredoc body begins
    // after the command line ends (a newline). Once we hit that newline,
    // consume heredoc bodies sequentially before continuing.
    //
    // 日本語
    // ヒアドキュメント演算子を解析し終えた直後なら、本体はコマンド行の終わり（改行）の後から
    // 始まる。その改行に達したら、続きの走査の前にヒアドキュメント本体を順に読み進める。
    if (!inSingleQuotes && !inDoubleQuotes && !inBackticks) {
      if (char === '\r' && nextChar === '\n') {
        inComment = false;
        if (pendingHeredocs.length > 0) {
          const result = consumeHeredocBodies(i + 2, pendingHeredocs);
          if (result.hasSubstitution) return true;
          pendingHeredocs.length = 0;
          i = result.nextIndex;
          continue;
        }
      } else if (char === '\n' || char === '\r') {
        inComment = false;
        if (pendingHeredocs.length > 0) {
          const result = consumeHeredocBodies(i + 1, pendingHeredocs);
          if (result.hasSubstitution) return true;
          pendingHeredocs.length = 0;
          i = result.nextIndex;
          continue;
        }
      }
    }

    if (!inSingleQuotes && !inDoubleQuotes && !inBackticks) {
      if (!inComment && isCommentStart(i)) {
        inComment = true;
        i++;
        continue;
      }

      if (inComment) {
        i++;
        continue;
      }
    }

    // Handle escaping - only works outside single quotes
    // エスケープの処理 — 単一引用符の外でのみ有効
    // 【補足】`$\<改行>(` は行継続が除去されると `$(` になる。直前の `$` の個数（`$$` は PID 変数）と
    // その前のバックスラッシュの個数の偶奇から、本当に置換になるかを判定している。
    if (char === '\\' && !inSingleQuotes) {
      if (nextChar === '\n' && command[i - 1] === '$') {
        let dollarStart = i - 1;
        while (dollarStart > 0 && command[dollarStart - 1] === '$') {
          dollarStart--;
        }
        let escapeStart = dollarStart;
        while (escapeStart > 0 && command[escapeStart - 1] === '\\') {
          escapeStart--;
        }
        if (
          (i - dollarStart) % 2 === 1 &&
          (dollarStart - escapeStart) % 2 === 0 &&
          command[i + 2] === '('
        ) {
          return true;
        }
      }
      i += 2; // Skip the escaped character （エスケープされた文字を読み飛ばす）
      continue;
    }

    // Handle quote state changes
    // 引用符状態の変化を処理する
    if (char === "'" && !inDoubleQuotes && !inBackticks) {
      inSingleQuotes = !inSingleQuotes;
    } else if (char === '"' && !inSingleQuotes && !inBackticks) {
      inDoubleQuotes = !inDoubleQuotes;
    } else if (char === '`' && !inSingleQuotes) {
      // Backticks work outside single quotes (including in double quotes)
      // バッククォートは単一引用符の外（二重引用符の中を含む）で有効
      inBackticks = !inBackticks;
    }

    // Detect heredoc operators (`<<` / `<<-`) only in command-line context.
    // ヒアドキュメント演算子（`<<` / `<<-`）はコマンド行の文脈でのみ検出する。
    if (
      !inSingleQuotes &&
      !inDoubleQuotes &&
      !inBackticks &&
      char === '<' &&
      nextChar === '<'
    ) {
      const parsed = parseHeredocOperator(i);
      if (parsed) {
        pendingHeredocs.push(parsed.heredoc);
        i = parsed.nextIndex;
        continue;
      }
    }

    // Check for command substitution patterns that would be executed.
    // Note: heredoc body content is handled separately via consumeHeredocBodies.
    //
    // 日本語
    // 実行されることになるコマンド置換のパターンを調べる。
    // 注: ヒアドキュメント本体の内容は consumeHeredocBodies で別途扱う。
    if (!inSingleQuotes) {
      // $(...) command substitution - works in double quotes and unquoted
      // $(...) によるコマンド置換 — 二重引用符内でも引用符なしでも有効
      if (char === '$' && nextChar === '(') {
        return true;
      }

      // 【補足】`${var@P}` はプロンプト文字列として展開され、その中の `$(...)` も実行されうるため
      // コマンド置換と同等に扱う。
      if (
        char === '$' &&
        nextChar === '{' &&
        /^\$\{[A-Za-z_][A-Za-z0-9_]*@P\}/.test(command.slice(i))
      ) {
        return true;
      }

      // <(...) process substitution - works unquoted only (not in double quotes)
      // <(...) によるプロセス置換 — 引用符なしでのみ有効（二重引用符内では無効）
      if (char === '<' && nextChar === '(' && !inDoubleQuotes && !inBackticks) {
        return true;
      }

      // >(...) process substitution - works unquoted only (not in double quotes)
      // >(...) によるプロセス置換 — 引用符なしでのみ有効（二重引用符内では無効）
      if (char === '>' && nextChar === '(' && !inDoubleQuotes && !inBackticks) {
        return true;
      }

      // Backtick command substitution.
      // We treat any unescaped backtick outside single quotes as substitution.
      //
      // 日本語
      // バッククォートによるコマンド置換。
      // 単一引用符の外にあるエスケープされていないバッククォートはすべて置換として扱う。
      if (char === '`') {
        return true;
      }
    }

    i++;
  }

  // If there are pending heredocs but no newline/body, there is nothing left to
  // scan for heredoc-body substitutions.
  //
  // 日本語
  // 保留中のヒアドキュメントがあっても改行／本体が無ければ、ヒアドキュメント本体の置換として
  // 走査すべきものは何も残っていない。
  return false;
}

/**
 * User-facing warning emitted when a shell-tool invocation contains
 * command substitution (`$(...)`, backticks, `<(...)`, `>(...)`, or
 * `${parameter@P}`).
 * Shared across the shell-tool and monitor-tool confirmation paths so
 * the wording can't drift between sites — see #4386 review (round 3).
 *
 * 日本語
 * シェルツールの呼び出しがコマンド置換（`$(...)`、バッククォート、`<(...)`、`>(...)`、
 * `${parameter@P}`）を含むときにユーザーへ表示する警告。
 * シェルツールと Monitor ツールの確認経路で共有し、場所ごとに文言がずれないようにしている
 * — #4386 のレビュー（第 3 ラウンド）を参照。
 */
export const COMMAND_SUBSTITUTION_WARNING =
  'Contains command substitution ($(...), backticks, <(...), >(...), or ${parameter@P}).';

/**
 * Single dual-check predicate: does the command contain shell command
 * substitution either as written (raw) or after `stripShellWrapper`
 * unwraps it? The raw check catches substitution that lives inside
 * leading env-prefix tokens (e.g. `FOO=$(curl evil) bash -c 'echo ok'`,
 * where stripShellWrapper discards the env-prefix AND unwraps to
 * `echo ok`, leaving no trace of the substitution). The stripped
 * check catches substitution inside the wrapper's quoted body
 * (e.g. `bash -c 'echo $(cat secret)'`, where the raw `$(` sits inside
 * outer single quotes and is invisible to a raw-only check).
 *
 * Used by `buildShellExecWarnings` (UI warning surface),
 * `shouldAuditSubstitutionBypass` (audit log gate), and the
 * pre-AST gates in `ShellToolInvocation.getDefaultPermission`,
 * `MonitorToolInvocation.getDefaultPermission`, and
 * `PermissionManager.resolveDefaultPermission`. Centralising the
 * dual-check here keeps detection semantics in lockstep across all
 * surfaces (a change here propagates to every consumer). See PR #4386
 * round 6 for the env-prefix wrapper regression that motivated this.
 *
 * 日本語
 * 二重チェックを 1 つにまとめた述語: コマンドが、書かれたまま（raw）の状態か、
 * `stripShellWrapper` でラッパーを剥がした後のいずれかで、シェルのコマンド置換を含むか？
 * raw のチェックは、先頭の環境変数プレフィックス内の置換を捕まえる（例:
 * `FOO=$(curl evil) bash -c 'echo ok'` では、stripShellWrapper が環境変数プレフィックスを捨て、
 * しかも `echo ok` に剥がしてしまうので置換の痕跡が残らない）。剥がした後のチェックは、
 * ラッパーの引用符付き本体内の置換を捕まえる（例: `bash -c 'echo $(cat secret)'` では、raw の
 * `$(` は外側の単一引用符の中にあり、raw だけのチェックでは見えない）。
 *
 * `buildShellExecWarnings`（UI の警告表示）、`shouldAuditSubstitutionBypass`（監査ログのゲート）、
 * および `ShellToolInvocation.getDefaultPermission`、`MonitorToolInvocation.getDefaultPermission`、
 * `PermissionManager.resolveDefaultPermission` の AST 解析前のゲートで使われる。二重チェックを
 * ここに集約することで、すべての表示・判定箇所で検出の意味を揃えている（ここを変えれば全利用側に
 * 波及する）。これを導入するきっかけになった環境変数プレフィックス付きラッパーの退行については
 * PR #4386 の第 6 ラウンドを参照。
 */
export function hasShellSubstitution(rawCommand: string): boolean {
  if (typeof rawCommand !== 'string' || rawCommand.length === 0) return false;
  if (detectCommandSubstitution(rawCommand)) return true;
  const stripped = stripShellWrapper(rawCommand);
  return stripped !== rawCommand && detectCommandSubstitution(stripped);
}

/**
 * Build the warnings array for a shell-like tool's exec confirmation.
 * Returns `undefined` when nothing to flag — callers should only assign
 * the `warnings` field when the result is truthy, mirroring the
 * existing `if (warnings.length > 0)` pattern at each call site.
 *
 * Delegates the detection logic to `hasShellSubstitution` so the
 * dual-check semantics stay in one place; the historical 2-arg
 * signature is kept for callers that already have both forms in scope.
 *
 * 日本語
 * シェル系ツールの実行確認ダイアログ用の警告配列を組み立てる。
 * 指摘すべきものが無ければ `undefined` を返す — 呼び出し側は、結果が truthy のときだけ
 * `warnings` フィールドに代入すべきで、これは各呼び出し箇所の既存の
 * `if (warnings.length > 0)` パターンに合わせたもの。
 *
 * 検出ロジックは `hasShellSubstitution` に委譲し、二重チェックの意味を 1 か所に保つ。
 * 両方の形を既に手元に持っている呼び出し側のため、従来の 2 引数シグネチャを維持している。
 * 【補足】呼び出し元: tools/shell.ts、tools/monitor.ts、tools/cron-create.ts、
 * services/ssh-execution-environment.ts。
 */
export function buildShellExecWarnings(
  strippedCommand: string,
  rawCommand: string,
): string[] | undefined {
  // Either input may carry the substitution. Use the dual-aware
  // predicate so the detection logic is identical to the audit-log path.
  //
  // 日本語
  // どちらの入力も置換を含みうる。二重チェック対応の述語を使い、検出ロジックを監査ログの経路と
  // 同一に保つ。
  if (
    hasShellSubstitution(rawCommand) ||
    detectCommandSubstitution(strippedCommand)
  ) {
    return [COMMAND_SUBSTITUTION_WARNING];
  }
  return undefined;
}

/**
 * The confirmation warning for a shell-like tool whose `directory` is outside
 * the workspace. The workspace check follows symlinks, so name the directory
 * it resolved to: a link inside the workspace that points out would otherwise
 * be shown by a path that looks internal.
 *
 * 日本語
 * `directory` がワークスペースの外にあるシェル系ツールに対する確認用の警告。ワークスペースの判定は
 * シンボリックリンクをたどるので、解決後のディレクトリ名を示す: そうしないと、ワークスペース内に
 * あって外を指すリンクが、内部に見えるパスで表示されてしまう。
 */
export function buildOutsideWorkspaceWarning(directory: string): string {
  let resolved: string;
  try {
    resolved = resolveWorkspacePath(directory);
  } catch {
    // Unresolvable: show the directory as given.
    // 解決できない: 与えられたディレクトリをそのまま表示する。
    resolved = path.resolve(directory);
  }
  return resolved === path.resolve(directory)
    ? `Runs outside the workspace in ${directory}`
    : `Runs outside the workspace in ${resolved} (via ${directory})`;
}

/**
 * Checks a shell command against security policies and permission rules.
 *
 * Uses PermissionManager (via config.getPermissionManager()) to evaluate each
 * sub-command.  The function operates in two modes:
 *
 * 1.  **"Default Deny" Mode (sessionAllowlist is provided):** Used for
 *     user-defined scripts / custom commands. A command is only permitted if
 *     it is found in the allow rules OR the provided `sessionAllowlist`.
 *     Commands not explicitly allowed are treated as a soft denial.
 *
 * 2.  **"Default Allow" Mode (sessionAllowlist is NOT provided):** Used for
 *     direct tool invocations by the model. Commands with a 'deny' decision
 *     are hard-blocked; 'ask' requires confirmation; all others are allowed.
 *
 * 日本語
 * シェルコマンドを、セキュリティポリシーと権限ルールに照らして検査する。
 *
 * PermissionManager（config.getPermissionManager() 経由）を使って各サブコマンドを評価する。
 * この関数は 2 つのモードで動作する:
 *
 * 1.  **「デフォルト拒否」モード（sessionAllowlist が渡された場合）:** ユーザー定義の
 *     スクリプト／カスタムコマンド用。コマンドは allow ルールか、渡された `sessionAllowlist` に
 *     含まれる場合にのみ許可される。明示的に許可されていないコマンドはソフトな拒否
 *     （確認すれば実行可能）として扱う。
 *
 * 2.  **「デフォルト許可」モード（sessionAllowlist が渡されない場合）:** モデルによる直接の
 *     ツール呼び出し用。'deny' 判定のコマンドはハードにブロックされ、'ask' は確認が必要で、
 *     それ以外はすべて許可される。
 *
 * 【補足】戻り値の isHardDenial: true は「確認しても実行させない」拒否、false は
 * 「ユーザー確認で実行可能」を意味する。コマンド置換を含む場合は無条件でハード拒否。
 * 呼び出し元: permissions/permission-manager.ts、下の isCommandAllowed()、
 * packages/cli/src/services/prompt-processors/shellProcessor.ts（カスタムコマンドの !{...}）。
 *
 * @param command The shell command string to validate. （検証するシェルコマンド文字列）
 * @param config The application configuration. （アプリケーション設定）
 * @param sessionAllowlist A session-level list of approved commands. Its
 *   presence activates "Default Deny" mode.
 *   （セッション単位で承認済みのコマンド一覧。これが渡されると「デフォルト拒否」モードになる）
 * @returns An object detailing which commands are not allowed. （どのコマンドが許可されないかを示すオブジェクト）
 */
export async function checkCommandPermissions(
  command: string,
  config: Config,
  sessionAllowlist?: Set<string>,
): Promise<{
  allAllowed: boolean;
  disallowedCommands: string[];
  blockReason?: string;
  isHardDenial?: boolean;
}> {
  // Disallow command substitution for security.
  // セキュリティのため、コマンド置換は許可しない。
  if (detectCommandSubstitution(command)) {
    return {
      allAllowed: false,
      disallowedCommands: [command],
      blockReason:
        'Command substitution using $(), `` ` ``, <(), >(), or ${parameter@P} is not allowed for security reasons',
      isHardDenial: true,
    };
  }

  // 【補足】連続する空白を 1 つにまとめて正規化してから、サブコマンドごとに検査する。
  // invocation は doesToolInvocationMatch() に渡すためだけの最小限のダミー呼び出しオブジェクト
  // （`as` で型を合わせている。`A & B` は交差型で、両方の型の性質を併せ持つ）。
  const normalize = (cmd: string): string => cmd.trim().replace(/\s+/g, ' ');
  const commandsToValidate = splitCommands(command).map(normalize);
  const invocation: AnyToolInvocation & { params: { command: string } } = {
    params: { command: '' },
  } as AnyToolInvocation & { params: { command: string } };

  // 【補足】`getPermissionManager?.()` はメソッド自体が存在しない場合（古い Config やモック）に
  // undefined を返すオプショナル呼び出し。
  const pm = config.getPermissionManager?.();

  // When PermissionManager is available, use PM-based evaluation.
  // PermissionManager が利用できる場合は、PM ベースの評価を使う。
  if (pm) {
    const disallowedCommands: string[] = [];

    for (const cmd of commandsToValidate) {
      // 1. Session allowlist always wins (checked first regardless of PM rules)
      // 1. セッション許可リストが常に優先される（PM のルールに関わらず最初に確認する）
      if (sessionAllowlist) {
        invocation.params['command'] = cmd;
        const isSessionAllowed = doesToolInvocationMatch(
          'run_shell_command',
          invocation,
          [...sessionAllowlist].flatMap((c) =>
            SHELL_TOOL_NAMES.map((name) => `${name}(${c})`),
          ),
        );
        if (isSessionAllowed) continue;
      }

      const decision = await pm.isCommandAllowed(cmd);

      if (decision === 'deny') {
        return {
          allAllowed: false,
          disallowedCommands: [cmd],
          blockReason: `Command '${cmd}' is blocked by permission rules`,
          isHardDenial: true,
        };
      }

      if (decision === 'allow') continue;

      // 'ask' → always requires confirmation
      // 'ask' → 常に確認が必要
      if (decision === 'ask') {
        disallowedCommands.push(cmd);
        continue;
      }

      // 'default': behaviour depends on mode
      // 'default': 動作はモードによって異なる
      if (sessionAllowlist !== undefined) {
        // Default Deny mode: unrecognised commands require confirmation
        // デフォルト拒否モード: 認識されないコマンドは確認が必要
        disallowedCommands.push(cmd);
      }
      // Default Allow mode: not matched by any rule → allowed
      // デフォルト許可モード: どのルールにも一致しない → 許可
    }

    if (disallowedCommands.length > 0) {
      return {
        allAllowed: false,
        disallowedCommands,
        blockReason: `Command(s) require confirmation. Disallowed commands: ${disallowedCommands.map((c) => JSON.stringify(c)).join(', ')}`,
        isHardDenial: false,
      };
    }

    return { allAllowed: true, disallowedCommands: [] };
  }

  // ── Legacy fallback (no PermissionManager) ──────────────────────────────
  // Used by SDK consumers that have not yet migrated to the permissions system,
  // or in unit tests that mock only getCoreTools/getPermissionsDeny.
  //
  // 日本語
  // ── 旧来のフォールバック（PermissionManager が無い場合） ──
  // 権限システムにまだ移行していない SDK 利用者や、getCoreTools/getPermissionsDeny だけを
  // モックした単体テストで使われる。

  // 1. Blocklist Check (Highest Priority)
  // 1. 拒否リストの確認（最優先）
  const excludeTools = config.getPermissionsDeny() || [];
  const isWildcardBlocked = SHELL_TOOL_NAMES.some((name) =>
    excludeTools.includes(name),
  );

  if (isWildcardBlocked) {
    return {
      allAllowed: false,
      disallowedCommands: commandsToValidate,
      blockReason: 'Shell tool is globally disabled in configuration',
      isHardDenial: true,
    };
  }

  for (const cmd of commandsToValidate) {
    invocation.params['command'] = cmd;
    if (
      doesToolInvocationMatch('run_shell_command', invocation, excludeTools)
    ) {
      return {
        allAllowed: false,
        disallowedCommands: [cmd],
        blockReason: `Command '${cmd}' is blocked by configuration`,
        isHardDenial: true,
      };
    }
  }

  const coreTools = config.getCoreTools() || [];
  const isWildcardAllowed = SHELL_TOOL_NAMES.some((name) =>
    coreTools.includes(name),
  );

  // If there's a global wildcard, all commands are allowed at this point
  // because they have already passed the blocklist check.
  //
  // 日本語
  // グローバルなワイルドカード（ツール名のみの許可）があれば、この時点で拒否リストの確認を
  // 通過済みなので、すべてのコマンドが許可される。
  if (isWildcardAllowed) {
    return { allAllowed: true, disallowedCommands: [] };
  }

  const disallowedCommands: string[] = [];

  if (sessionAllowlist) {
    // "DEFAULT DENY" MODE: A session allowlist is provided.
    // All commands must be in either the session or global allowlist.
    //
    // 日本語
    // 「デフォルト拒否」モード: セッション許可リストが渡されている。
    // すべてのコマンドが、セッションまたはグローバルの許可リストのどちらかに含まれていなければならない。
    const normalizedSessionAllowlist = new Set(
      [...sessionAllowlist].flatMap((cmd) =>
        SHELL_TOOL_NAMES.map((name) => `${name}(${cmd})`),
      ),
    );

    for (const cmd of commandsToValidate) {
      invocation.params['command'] = cmd;
      const isSessionAllowed = doesToolInvocationMatch(
        'run_shell_command',
        invocation,
        [...normalizedSessionAllowlist],
      );
      if (isSessionAllowed) continue;

      const isGloballyAllowed = doesToolInvocationMatch(
        'run_shell_command',
        invocation,
        coreTools,
      );
      if (isGloballyAllowed) continue;

      disallowedCommands.push(cmd);
    }

    if (disallowedCommands.length > 0) {
      return {
        allAllowed: false,
        disallowedCommands,
        blockReason: `Command(s) not on the global or session allowlist. Disallowed commands: ${disallowedCommands
          .map((c) => JSON.stringify(c))
          .join(', ')}`,
        isHardDenial: false, // This is a soft denial; confirmation is possible. （ソフトな拒否であり、確認すれば実行可能）
      };
    }
  } else {
    // "DEFAULT ALLOW" MODE: No session allowlist.
    // 「デフォルト許可」モード: セッション許可リストなし。
    // 【補足】ただし設定に `run_shell_command(xxx)` のような個別の許可コマンドが 1 つでもあれば、
    // それに一致しないコマンドは確認が必要になる（許可リスト方式に切り替わる）。
    const hasSpecificAllowedCommands =
      coreTools.filter((tool) =>
        SHELL_TOOL_NAMES.some((name) => tool.startsWith(`${name}(`)),
      ).length > 0;

    if (hasSpecificAllowedCommands) {
      for (const cmd of commandsToValidate) {
        invocation.params['command'] = cmd;
        const isGloballyAllowed = doesToolInvocationMatch(
          'run_shell_command',
          invocation,
          coreTools,
        );
        if (!isGloballyAllowed) {
          disallowedCommands.push(cmd);
        }
      }
      if (disallowedCommands.length > 0) {
        return {
          allAllowed: false,
          disallowedCommands,
          blockReason: `Command(s) not in the allowed commands list. Disallowed commands: ${disallowedCommands
            .map((c) => JSON.stringify(c))
            .join(', ')}`,
          isHardDenial: false, // This is a soft denial. （ソフトな拒否）
        };
      }
    }
    // If no specific global allowlist exists, and it passed the blocklist,
    // the command is allowed by default.
    //
    // 日本語
    // 個別のグローバル許可リストが無く、拒否リストも通過したなら、コマンドはデフォルトで許可される。
  }

  // If all checks for the current mode pass, the command is allowed.
  // 現在のモードのすべてのチェックを通過したなら、コマンドは許可される。
  return { allAllowed: true, disallowedCommands: [] };
}

/**
 * Executes a command with the given arguments without using a shell.
 *
 * This is a wrapper around Node.js's `execFile`, which spawns a process
 * directly without invoking a shell, making it safer than `exec`.
 * It's suitable for short-running commands with limited output.
 *
 * 日本語
 * シェルを使わずに、指定した引数でコマンドを実行する。
 *
 * Node.js の `execFile` のラッパーで、シェルを介さずにプロセスを直接起動するため、`exec` より
 * 安全（引数がシェルに解釈されないのでインジェクションが起きない）。短時間で出力の少ない
 * コマンドに向いている。
 *
 * 【補足】コールバック API の execFile を `new Promise` で包んで async/await で使えるようにしている。
 * child.on('error') はプロセス起動自体の失敗（コマンドが見つからない等）を reject する。
 * 呼び出し元: utils/pdf.ts、omni/ffmpeg.ts、agents/backends/tmux-commands.ts など。
 *
 * @param command The command to execute (e.g., 'git', 'osascript'). （実行するコマンド（例: 'git'、'osascript'））
 * @param args Array of arguments to pass to the command. （コマンドに渡す引数の配列）
 * @param options Optional spawn options including:
 *   - preserveOutputOnError: If false (default), rejects on error.
 *                           If true, resolves with output and error code.
 *   - Other standard spawn options (e.g., cwd, env).
 *   （任意の起動オプション:
 *    - preserveOutputOnError: false（デフォルト）ならエラー時に reject。true なら出力と終了コードで resolve。
 *    - その他の標準的な起動オプション（例: cwd、env）。）
 * @returns A promise that resolves with stdout, stderr strings, and exit code. （stdout・stderr の文字列と終了コードで resolve する Promise）
 * @throws Rejects with an error if the command fails (unless preserveOutputOnError is true). （コマンドが失敗するとエラーで reject（preserveOutputOnError が true の場合を除く））
 */
export function execCommand(
  command: string,
  args: string[],
  options: { preserveOutputOnError?: boolean } & ExecFileOptions = {},
): Promise<{ stdout: string; stderr: string; code: number }> {
  return new Promise((resolve, reject) => {
    const child = execFile(
      command,
      args,
      { encoding: 'utf8', ...options },
      (error, stdout, stderr) => {
        if (error) {
          if (!options.preserveOutputOnError) {
            reject(error);
          } else {
            resolve({
              stdout: String(stdout ?? ''),
              stderr: String(stderr ?? ''),
              code: typeof error.code === 'number' ? error.code : 1,
            });
          }
          return;
        }
        resolve({
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? ''),
          code: 0,
        });
      },
    );
    child.on('error', reject);
  });
}

/**
 * Resolves the path of a command in the system's PATH.
 *
 * 日本語
 * システムの PATH 上にあるコマンドのパスを解決する。
 * 【補足】Windows は `where.exe`、それ以外は `/bin/sh -c 'command -v <cmd>'` を使う
 * （コマンド名は escapeShellArg でエスケープしてインジェクションを防ぐ）。Unix では見つかった
 * パスが実行可能かを accessSync で確認し、不可なら外側の catch で error 付きの結果になる。
 *
 * @param {string} command The command name (e.g., 'git', 'grep'). （コマンド名（例: 'git'、'grep'））
 * @returns {path: string | null; error?: Error} The path of the command, or null if it is not found and any error that occurred. （コマンドのパス。見つからなければ null。発生したエラーがあれば error に入る）
 */
export function resolveCommandPath(command: string): {
  path: string | null;
  error?: Error;
} {
  try {
    const isWin = process.platform === 'win32';

    if (isWin) {
      const checkCommand = 'where.exe';
      const checkArgs = [command];

      let result: string | null = null;
      try {
        result = execFileSync(checkCommand, checkArgs, {
          encoding: 'utf8',
          shell: false,
        }).trim();
      } catch {
        return { path: null, error: undefined };
      }

      return result ? { path: result } : { path: null };
    } else {
      const shell = '/bin/sh';
      const checkArgs = ['-c', `command -v ${escapeShellArg(command, 'bash')}`];

      let result: string | null = null;
      try {
        result = execFileSync(shell, checkArgs, {
          encoding: 'utf8',
          shell: false,
        }).trim();
      } catch {
        return { path: null, error: undefined };
      }

      if (!result) return { path: null, error: undefined };
      accessSync(result, fsConstants.X_OK);
      return { path: result, error: undefined };
    }
  } catch (error) {
    return {
      path: null,
      error: error instanceof Error ? error : new Error(String(error)),
    };
  }
}

/**
 * Checks if a command is available in the system's PATH.
 *
 * 日本語
 * コマンドがシステムの PATH 上で利用可能かを調べる。
 *
 * @param {string} command The command name (e.g., 'git', 'grep'). （コマンド名（例: 'git'、'grep'））
 * @returns {available: boolean; error?: Error} The availability of the command and any error that occurred. （コマンドの利用可否と、発生したエラー）
 */
export function isCommandAvailable(command: string): {
  available: boolean;
  error?: Error;
} {
  const { path, error } = resolveCommandPath(command);
  return { available: path !== null, error };
}

// 【補足】checkCommandPermissions() の簡易版。「デフォルト許可」モードで評価し、
// 許可/不許可と理由だけを返す。
// 呼び出し元: tools/shell.ts、tools/monitor.ts、permissions/permission-manager.ts、
// packages/cli/src/services/prompt-processors/shellProcessor.ts。
export async function isCommandAllowed(
  command: string,
  config: Config,
): Promise<{ allowed: boolean; reason?: string }> {
  // By not providing a sessionAllowlist, we invoke "default allow" behavior.
  // sessionAllowlist を渡さないことで、「デフォルト許可」の動作にする。
  const { allAllowed, blockReason } = await checkCommandPermissions(
    command,
    config,
  );
  if (allAllowed) {
    return { allowed: true };
  }
  return { allowed: false, reason: blockReason };
}

// 【補足】正規表現ベースの読み取り専用判定（shellReadOnlyChecker.ts）で、コマンドの実行に
// 権限確認が必要かを返す。【推測】AST ベースの判定（shellAstParser.ts）より前の旧来の API。
export function isCommandNeedsPermission(command: string): {
  requiresPermission: boolean;
  reason?: string;
} {
  const isAllowed = isShellCommandReadOnly(command);

  if (isAllowed) {
    return { requiresPermission: false };
  }

  return {
    requiresPermission: true,
    reason: 'Command requires permission to execute.',
  };
}

/**
 * Checks user arguments for potentially dangerous shell characters.
 * This is used to validate arguments before they are substituted into
 * shell command templates (e.g., $ARGUMENTS placeholder).
 *
 * Note: This does NOT remove outer quotes - it validates the raw input.
 * Use escapeShellArg() for safe shell argument escaping.
 *
 * 日本語
 * ユーザー引数に、危険になりうるシェル文字が含まれていないか調べる。
 * シェルコマンドのテンプレート（例: $ARGUMENTS プレースホルダ）に引数を埋め込む前の検証に使う。
 *
 * 注: 外側の引用符は除去しない — 生の入力を検証する。
 * シェル引数を安全にエスケープするには escapeShellArg() を使うこと。
 *
 * 【補足】呼び出し元: packages/cli/src/services/prompt-processors/shellProcessor.ts
 * （カスタムコマンドの引数埋め込み時）。単純な部分文字列検索なので保守的（誤検出寄り）。
 *
 * @param args - The raw user arguments string （生のユーザー引数文字列）
 * @returns Object with isSafe flag and list of dangerous patterns found （isSafe フラグと、見つかった危険パターンの一覧）
 */
export function checkArgumentSafety(args: string): {
  isSafe: boolean;
  dangerousPatterns: string[];
} {
  const dangerousPatterns: string[] = [];

  // Command substitution patterns
  // コマンド置換のパターン
  if (args.includes('$(')) dangerousPatterns.push('$() command substitution');
  if (args.includes('`'))
    dangerousPatterns.push('backtick command substitution');
  if (args.includes('<(')) dangerousPatterns.push('<() process substitution');
  if (args.includes('>(')) dangerousPatterns.push('>() process substitution');

  // Command separators (outside of quotes)
  // コマンド区切り（引用符の外）
  // 【注意: 実装との差異】コメントは「引用符の外」とあるが、実装は単純な includes() で引用符の
  // 内外を区別していない（引用符内の `;` や `|` も危険パターンとして検出される）。
  if (args.includes(';')) dangerousPatterns.push('; command separator');
  if (args.includes('|')) dangerousPatterns.push('| pipe');
  if (args.includes('&&')) dangerousPatterns.push('&& AND operator');
  if (args.includes('||')) dangerousPatterns.push('|| OR operator');

  // Background execution (space + &, with optional surrounding)
  // バックグラウンド実行（空白 + &、前後どちらでも）
  if (args.includes(' &') || args.includes('& '))
    dangerousPatterns.push('& background operator');

  // Input/Output redirection
  // 入出力のリダイレクト
  if (args.includes('>') || args.includes('<')) {
    if (/>\s|\d>/.test(args)) dangerousPatterns.push('> output redirection');
    if (/<\s|\d</.test(args)) dangerousPatterns.push('< input redirection');
  }

  return {
    isSafe: dangerousPatterns.length === 0,
    dangerousPatterns,
  };
}

// ConPTY on Windows builds <= 19041 has known reliability issues (missing
// output, hangs). VS Code uses the same cutoff: microsoft/vscode#123725.
//
// 日本語
// Windows ビルド 19041 以下の ConPTY（Windows の疑似端末 API）には既知の信頼性の問題
// （出力の欠落、ハング）がある。VS Code も同じ閾値を使っている: microsoft/vscode#123725。
const CONPTY_MIN_WINDOWS_BUILD = 19042;

// 【補足】シェル実行に node-pty（疑似端末）をデフォルトで使うべきか。Windows 以外は常に true、
// Windows は os.release()（例: "10.0.19045"）の 3 番目の数値がビルド番号で、19042 以上なら true。
// 呼び出し元: packages/core/src/config/config.ts、packages/cli/src/config/config.ts（設定のデフォルト値）。
export function shouldDefaultToNodePty(): boolean {
  if (os.platform() !== 'win32') return true;
  const build = parseInt(os.release().split('.')[2] ?? '', 10);
  return !isNaN(build) && build >= CONPTY_MIN_WINDOWS_BUILD;
}
