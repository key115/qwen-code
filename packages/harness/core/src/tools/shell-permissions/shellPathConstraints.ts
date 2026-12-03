/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Shell path constraints for read-only auto-allow.
 *
 * Ensures that read-only auto-allowed commands only read files within
 * the allowed working directories. Commands reading paths outside the
 * workspace will fall through to the standard permission prompt.
 *
 * Design: fail-closed. If paths cannot be reliably extracted, the command
 * is NOT auto-allowed.
 *
 * 日本語
 * 読み取り専用コマンドの自動許可（auto-allow）に対する、シェルのパス制約。
 *
 * 自動許可される読み取り専用コマンドが、許可された作業ディレクトリ（ワークスペース）内の
 * ファイルだけを読むことを保証する。ワークスペース外のパスを読むコマンドは、
 * 通常の権限確認プロンプトに回される。
 *
 * 設計: フェイルクローズ（fail-closed）。パスを確実に抽出できない場合、そのコマンドは自動許可しない。
 */

// 【補足】このファイルの役割:
// `cat ~/.ssh/id_rsa` のように「読み取り専用だがワークスペース外の秘密情報を読む」コマンドが
// 確認なしで実行されるのを防ぐ。
// - 呼び出し元: shellPermissions.ts（読み取り専用と判定された各サブコマンドに対して
//   checkReadOnlyShellPathConstraints() を呼ぶ）。
// - 手順: shell-quote でトークン化 → コマンドの許可フラグ表（ALLOWLIST_INDEX / GENERIC_FILE_READERS）
//   を使ってフラグとその値を飛ばし、位置引数（＝パス候補）を抽出 → 各パスを
//   filesystem-permissions/filesystem.ts の checkReadPermissionForPath() でワークスペース境界と照合。
// - grep のパターンや sed のスクリプトなど「パスではない位置引数」はコマンドごとに除外する。

import { posix } from 'node:path';
import { parse, type ParseEntry } from 'shell-quote';
import {
  checkReadPermissionForPath,
  getPathsForPermissionCheck,
} from '../filesystem-permissions/filesystem.js';
import { expandTilde } from '../filesystem-permissions/pathValidation.js';
import type { PathPermissionContext } from '../tool-checkers/checker-reasons.js';
import type { ToolPermissionResult } from '../tool-checkers/rule-precedence.js';
import { getPlatform } from '../../utils/platform.js';
import { windowsPathToPosixPath } from '../../utils/windowsPaths.js';
import { ALLOWLIST_INDEX } from './shellReadOnlyCommandConfigs.js';
import type {
  CommandReadOnlySpec,
  FlagArgType,
} from './shellCommandValidation.js';

// ============================================================================
// Types
// （型定義）
// ============================================================================

// 【補足】判定結果。allowed は true（すべてワークスペース内）/ false（範囲外または判定不能）/
// 'skip'（そもそもパスを読まないコマンドなのでチェック不要）の 3 値。
// false のとき behavior / decision はファイル権限チェックの結果（deny か ask か）を呼び出し側に伝える。
export type PathConstraintResult =
  | { allowed: true }
  | {
      allowed: false;
      reason: string;
      behavior?: 'deny' | 'ask';
      decision?: ToolPermissionResult;
    }
  | { allowed: 'skip' };

// 【補足】値としてファイルパスを取るフラグの一覧（コマンド名 → フラグ）。
// 例: `grep -f /etc/secret pattern` の /etc/secret もパスとして検証する必要がある。
const FD_PATH_FLAGS = ['--search-path', '--base-directory', '--ignore-file'];

const PATH_VALUE_FLAGS: Record<string, string[]> = {
  grep: ['-f', '--file', '--exclude-from'],
  rg: ['-f', '--file'],
  'git grep': ['-f', '--file'],
  diff: ['-X', '--exclude-from', '--from-file', '--to-file'],
  fd: FD_PATH_FLAGS,
  fdfind: FD_PATH_FLAGS,
  sed: ['-f', '--file'],
};

// ============================================================================
// Commands that don't need path validation
// （パス検証が不要なコマンド）
// ============================================================================

/**
 * Commands that don't read arbitrary user-specified file paths.
 * Read-only semantics are validated before this path-only check runs; these
 * commands either read no files or operate within the git repo implicitly.
 *
 * 日本語
 * ユーザーが指定した任意のファイルパスを読まないコマンド。
 * 読み取り専用であることはこのパス専用チェックより前に検証済み。これらのコマンドは
 * ファイルを読まないか、暗黙的に git リポジトリ内だけで動作する。
 * 【注意: 実装との差異】node / python / python3 も含まれており、これらは引数次第で任意のファイルを
 * 読める。【推測】読み取り専用判定側（shellReadOnlyCommandConfigs.ts）で `--version` 等の
 * 限定的な形だけが許可されている前提と思われる。
 */
const SKIP_PATH_CHECK_COMMANDS = new Set([
  'echo',
  'printf',
  'pwd',
  'whoami',
  'uname',
  'id',
  'groups',
  'arch',
  'locale',
  'tty',
  'df',
  'free',
  'tput',
  'man',
  'info',
  'help',
  'seq',
  'basename',
  'dirname',
  'which',
  'type',
  'node',
  'python',
  'python3',
  'ps',
  'pgrep',
  'date',
  'hostname',
  'uptime',
]);

/**
 * Git subcommands that don't read arbitrary user paths.
 * They operate within the repo directory implicitly.
 *
 * 日本語
 * 任意のユーザーパスを読まない git サブコマンド。暗黙的にリポジトリのディレクトリ内で動作する。
 */
const SKIP_PATH_CHECK_GIT_SUBCOMMANDS = new Set([
  'status',
  'log',
  'show',
  'blame',
  'branch',
  'tag',
  'remote',
  'ls-files',
  'ls-remote',
  'rev-parse',
  'describe',
  'shortlog',
  'stash',
  'merge-base',
  'rev-list',
  'for-each-ref',
  'cat-file',
  'reflog',
  'worktree',
  'config',
]);

// ============================================================================
// Generic file-reading commands (regex-validated, not in ALLOWLIST_INDEX)
// （汎用のファイル読み取りコマンド: 正規表現で検証され、ALLOWLIST_INDEX には無いもの）
// ============================================================================

/**
 * Minimal flag specs for commands that are validated via SIMPLE_READONLY_REGEXES
 * but still need path constraint checks. Only flags that take arguments are
 * listed here (to avoid treating their values as paths).
 *
 * 日本語
 * SIMPLE_READONLY_REGEXES で読み取り専用と検証されるが、パス制約のチェックは必要なコマンド向けの
 * 最小限のフラグ定義。引数を取るフラグ（その値をパスと誤認しないため）を中心に載せている。
 * 【補足】ここに無いフラグが現れると extractPositionalArgs() が null を返し、フェイルクローズになる。
 */
const GENERIC_FILE_READERS = new Map<string, CommandReadOnlySpec>();

// Initialize generic file reader specs
// 汎用ファイル読み取りコマンドの定義を初期化する（下のループで GENERIC_FILE_READERS に登録）
const _genericSpecs: Array<[string, Record<string, FlagArgType>]> = [
  [
    'ls',
    {
      '-l': 'none',
      '-a': 'none',
      '-h': 'none',
      '-R': 'none',
      '-r': 'none',
      '-t': 'none',
      '-S': 'none',
      '-1': 'none',
      '--color': 'string',
    },
  ],
  [
    'cat',
    {
      '-n': 'none',
      '-b': 'none',
      '-s': 'none',
      '-v': 'none',
      '-E': 'none',
      '-T': 'none',
      '-A': 'none',
    },
  ],
  ['head', { '-n': 'number', '-c': 'number', '-q': 'none' }],
  [
    'wc',
    { '-l': 'none', '-w': 'none', '-c': 'none', '-m': 'none', '-L': 'none' },
  ],
  [
    'stat',
    { '-f': 'string', '-L': 'none', '-t': 'none', '--format': 'string' },
  ],
  ['file', { '-b': 'none', '-i': 'none', '-L': 'none', '-z': 'none' }],
  [
    'du',
    {
      '-s': 'none',
      '-h': 'none',
      '-a': 'none',
      '-c': 'none',
      '-d': 'number',
      '--max-depth': 'number',
    },
  ],
  [
    'cut',
    {
      '-d': 'char',
      '-f': 'string',
      '-c': 'string',
      '-b': 'string',
      '--delimiter': 'char',
      '--fields': 'string',
    },
  ],
  [
    'diff',
    {
      '-u': 'none',
      '-r': 'none',
      '-q': 'none',
      '-s': 'none',
      '-y': 'none',
      '--color': 'string',
      '--from-file': 'string',
      '--to-file': 'string',
    },
  ],
  [
    'realpath',
    {
      '-s': 'none',
      '--no-symlinks': 'none',
      '-m': 'none',
      '--canonicalize-missing': 'none',
      '-e': 'none',
      '--canonicalize-existing': 'none',
      '-L': 'none',
      '-P': 'none',
      '--relative-to': 'string',
      '--relative-base': 'string',
      '-q': 'none',
      '--quiet': 'none',
      '-z': 'none',
      '--zero': 'none',
    },
  ],
  [
    'readlink',
    {
      '-f': 'none',
      '-e': 'none',
      '-m': 'none',
      '-n': 'none',
      '-z': 'none',
      '--canonicalize': 'none',
      '--canonicalize-existing': 'none',
      '--canonicalize-missing': 'none',
      '--no-newline': 'none',
      '--zero': 'none',
      '-v': 'none',
      '--verbose': 'none',
      '-q': 'none',
      '--quiet': 'none',
    },
  ],
];
for (const [cmd, safeFlags] of _genericSpecs) {
  GENERIC_FILE_READERS.set(cmd, { safeFlags });
}

// ============================================================================
// Path extraction helpers
// （パス抽出のヘルパー）
// ============================================================================

/**
 * Extracts positional (non-flag) arguments from a parsed token list,
 * using the command's flag spec to skip flag arguments.
 *
 * Returns null if an unknown long flag is encountered (fail-closed):
 * unknown flags might carry path values we can't validate.
 *
 * 日本語
 * パース済みトークン列から位置引数（フラグでない引数）を取り出す。
 * コマンドのフラグ定義を使って、フラグの引数を読み飛ばす。
 *
 * 未知のフラグに出会ったら null を返す（フェイルクローズ）。
 * 未知のフラグは、検証できないパス値を伴っている可能性があるため。
 * 【補足】例: `head -n 5 a.txt b.txt` → ['a.txt', 'b.txt']。`--` 以降はすべて位置引数として扱う。
 */
function extractPositionalArgs(
  tokens: string[],
  startIndex: number,
  config: CommandReadOnlySpec,
): string[] | null {
  const positionals: string[] = [];
  const respectsDoubleDash = config.respectsDoubleDash !== false;
  let i = startIndex;
  let pastDoubleDash = false;

  while (i < tokens.length) {
    const token = tokens[i];

    if (token === '--' && respectsDoubleDash && !pastDoubleDash) {
      pastDoubleDash = true;
      i++;
      continue;
    }

    if (pastDoubleDash) {
      positionals.push(token);
      i++;
      continue;
    }

    // Long flag with = value: fail-closed if flag is unknown
    // = 付きロングフラグ: 未知のフラグならフェイルクローズ
    if (token.startsWith('--') && token.includes('=')) {
      const eqIndex = token.indexOf('=');
      const flag = token.slice(0, eqIndex);
      if (!config.safeFlags[flag]) {
        return null; // unknown flag may carry a path value （未知のフラグはパス値を伴うかもしれない）
      }
      i++;
      continue;
    }

    // Long flag: fail-closed if unknown
    // ロングフラグ: 未知ならフェイルクローズ
    if (token.startsWith('--')) {
      const argType = config.safeFlags[token];
      if (argType === undefined) {
        return null; // unknown flag （未知のフラグ）
      }
      if (argType !== 'none') {
        i += 2; // skip flag + its argument （フラグとその引数を読み飛ばす）
      } else {
        i++;
      }
      continue;
    }

    // Short flag
    // 短いフラグ
    if (token.startsWith('-') && token.length > 1) {
      // Check if it's a single short flag that takes an arg
      // 引数を取る単独の短いフラグかを確認する
      if (token.length === 2) {
        const argType = config.safeFlags[token];
        if (argType === undefined) {
          return null; // unknown short flag （未知の短いフラグ）
        }
        if (argType !== 'none') {
          i += 2; // skip flag + its argument （フラグとその引数を読み飛ばす）
        } else {
          i++;
        }
        continue;
      }
      // Longer token starting with - (length > 2)
      // First check if the full token is a known flag (e.g., find's -name, -type)
      // - で始まる 3 文字以上のトークン。
      // まずトークン全体が既知のフラグかを確認する（例: find の -name, -type）
      const fullTokenType = config.safeFlags[token];
      if (fullTokenType !== undefined) {
        if (fullTokenType !== 'none') {
          i += 2; // flag takes a separate argument （フラグが別トークンの引数を取る）
        } else {
          i++;
        }
        continue;
      }
      // Try to parse as short flag with attached value: -f/path, -A20, -k2,2
      // or as bundled booleans (e.g., -la = -l + -a)
      // 値が直結した短いフラグ（-f/path, -A20, -k2,2）、
      // またはまとめ書きの真偽フラグ（例: -la = -l + -a）として解釈を試みる
      const shortFlag = token.slice(0, 2);
      const shortFlagType = config.safeFlags[shortFlag];
      if (shortFlagType !== undefined) {
        // Known flag prefix — either takes an attached arg or is bundled booleans
        // 既知のフラグで始まる — 直結引数を取るか、まとめ書きの真偽フラグ
        // 【補足】`-f/path` のような直結のパス値は、ここではなく extractFlagValues() 側で検証する。
        i++;
        continue;
      }
      // Unknown token — fail closed
      // 未知のトークン — フェイルクローズ
      return null;
    }

    // Positional argument
    // 位置引数（フラグでない引数）はパス候補として集める
    positionals.push(token);
    i++;
  }

  return positionals;
}

/**
 * Extracts values of specific flags from a token list.
 * Used to find flag values that are file paths needing validation
 * (e.g., grep -f patterns.txt, diff --from-file=ref.txt).
 *
 * 日本語
 * トークン列から、指定したフラグの値を取り出す。
 * 検証が必要なファイルパスであるフラグ値を見つけるために使う
 * （例: grep -f patterns.txt、diff --from-file=ref.txt）。
 * 【補足】`--flag=value`、`--flag value`、`-fvalue`、`-f value` の 4 形式に対応する。
 */
function extractFlagValues(
  tokens: string[],
  startIndex: number,
  flagNames: string[],
  config: CommandReadOnlySpec,
): string[] {
  const flagSet = new Set(flagNames);
  const values: string[] = [];
  let i = startIndex;

  while (i < tokens.length) {
    const token = tokens[i];

    // Long flag with = value: --file=/path
    // = 付きロングフラグ: --file=/path
    if (token.startsWith('--') && token.includes('=')) {
      const eqIndex = token.indexOf('=');
      const flag = token.slice(0, eqIndex);
      if (flagSet.has(flag)) {
        values.push(token.slice(eqIndex + 1));
      }
      i++;
      continue;
    }

    // Long flag with space-separated value: --exclude-from /path
    // 空白区切りで値を取るロングフラグ: --exclude-from /path
    if (token.startsWith('--')) {
      const argType = config.safeFlags[token];
      if (flagSet.has(token) && argType && argType !== 'none') {
        if (i + 1 < tokens.length) {
          values.push(tokens[i + 1]);
        }
        i += 2;
        continue;
      }
      if (argType && argType !== 'none') {
        i += 2;
      } else {
        i++;
      }
      continue;
    }

    // Short flag
    // 短いフラグの処理
    if (token.startsWith('-') && token.length > 1) {
      // Check for attached value (-f/path)
      // 直結した値（-f/path）を確認する
      if (token.length > 2) {
        const shortFlag = token.slice(0, 2);
        const argType = config.safeFlags[shortFlag];
        if (flagSet.has(shortFlag) && argType && argType !== 'none') {
          values.push(token.slice(2));
        }
        i++;
        continue;
      }
      // Separated short flag: -f /path
      // 値が分かれている短いフラグ: -f /path
      const argType = config.safeFlags[token];
      if (flagSet.has(token) && argType && argType !== 'none') {
        if (i + 1 < tokens.length) {
          values.push(tokens[i + 1]);
        }
        i += 2;
        continue;
      }
      if (argType && argType !== 'none') {
        i += 2;
      } else {
        i++;
      }
      continue;
    }

    i++;
  }

  return values;
}

// 【補足】指定フラグのいずれかに値が与えられているか。
function hasFlagValue(
  tokens: string[],
  startIndex: number,
  flagNames: string[],
  config: CommandReadOnlySpec,
): boolean {
  return extractFlagValues(tokens, startIndex, flagNames, config).length > 0;
}

// 【補足】grep 系でパターンが -e / -f で与えられているか。与えられていれば、
// 最初の位置引数はパターンではなく検索対象のパスになる。
function grepPatternProvidedByFlag(
  tokens: string[],
  startIndex: number,
  config: CommandReadOnlySpec,
): boolean {
  return hasFlagValue(
    tokens,
    startIndex,
    ['-e', '--regexp', '-f', '--file'],
    config,
  );
}

// 【補足】`rg --files` モード（パターンを取らずファイル一覧を出す）か。この場合も最初の位置引数はパス。
function isRgFilesMode(
  firstToken: string,
  commandTokens: number,
  tokens: string[],
): boolean {
  return (
    firstToken === 'rg' &&
    commandTokens === 1 &&
    tokens.includes('--files', commandTokens)
  );
}

// 【補足】シェル引数のパスを実行ディレクトリ基準の絶対パス（POSIX 形式）に解決する。
// Windows ではまず POSIX 形式に変換する。`~` で始まるものは後段（checkReadPermissionForPath）で展開される。
function resolveShellPathArg(arg: string, executionCwd: string): string {
  if (getPlatform() === 'windows') {
    arg = windowsPathToPosixPath(arg);
    executionCwd = windowsPathToPosixPath(executionCwd);
  }
  if (arg.startsWith('~') || posix.isAbsolute(arg)) {
    return arg;
  }
  return posix.resolve(executionCwd, arg);
}

// 【補足】権限確認ダイアログに表示する「ブロックされたパス」を求める（チルダ展開・Windows 変換済み）。
function getBlockedPathForShellArg(
  resolvedPath: string,
  permissionCwd: string,
): string {
  const pathsToCheck = getPathsForPermissionCheck(resolvedPath, permissionCwd);
  const expandedPath = expandTilde(pathsToCheck[pathsToCheck.length - 1]);
  return getPlatform() === 'windows'
    ? windowsPathToPosixPath(expandedPath)
    : expandedPath;
}

/**
 * Validates a single path argument against workspace boundaries.
 * Returns a PathConstraintResult if the path is denied/outside workspace,
 * or null if the path is allowed.
 *
 * 日本語
 * 1 つのパス引数をワークスペース境界と照合して検証する。
 * パスが拒否された / ワークスペース外の場合は PathConstraintResult を、許可される場合は null を返す。
 * @param executionCwd 【補足】コマンドが実際に実行されるディレクトリ（`cd x && cat y` なら x）。相対パスの解決に使う。
 * @param permissionCwd 【補足】権限判定の基準ディレクトリ。cd しても権限の境界は広がらない。
 */
function validatePathArg(
  arg: string,
  context: PathPermissionContext,
  executionCwd: string,
  permissionCwd: string,
): PathConstraintResult | null {
  const resolvedPath = resolveShellPathArg(arg, executionCwd);
  // checkReadPermissionForPath handles tilde expansion, symlinks, UNC paths,
  // and workspace-boundary checks. The resolved path must be checked against
  // permissionCwd, because changing the shell directory cannot expand the
  // permission boundary.
  // checkReadPermissionForPath はチルダ展開、シンボリックリンク、UNC パス、ワークスペース境界の
  // チェックを処理する。解決済みのパスは permissionCwd に対して検証しなければならない。
  // シェルのディレクトリを変更しても、権限の境界は広がらないため。
  const decision = checkReadPermissionForPath(
    resolvedPath,
    context,
    permissionCwd,
  );
  if (decision.kind !== 'allow') {
    // 【補足】ask（ユーザー確認）の場合、ダイアログに表示するブロック対象パスを補う。
    const decisionWithBlockedPath =
      decision.kind === 'ask'
        ? {
            ...decision,
            reason: {
              ...decision.reason,
              blockedPath:
                decision.reason.blockedPath ??
                getBlockedPathForShellArg(resolvedPath, permissionCwd),
            },
          }
        : decision;
    return {
      allowed: false,
      reason: `Path "${arg}" is outside allowed working directories`,
      behavior: decision.kind,
      decision: decisionWithBlockedPath,
    };
  }
  return null;
}

/**
 * Parse command into tokens using shell-quote.
 * Returns null if parsing fails.
 *
 * 日本語
 * shell-quote でコマンドをトークンに分解する。パースに失敗したら null を返す。
 */
function parseCommandTokens(command: string): string[] | null {
  let parsed: ParseEntry[];
  try {
    parsed = parse(command, (env) => `$${env}`);
  } catch {
    return null;
  }

  const tokens: string[] = [];
  for (const entry of parsed) {
    if (typeof entry === 'string') {
      tokens.push(entry);
    } else if (
      typeof entry === 'object' &&
      entry !== null &&
      'pattern' in entry
    ) {
      tokens.push((entry as { pattern: string }).pattern);
    } else if (typeof entry === 'object' && entry !== null && 'op' in entry) {
      // Operators — this shouldn't happen for a single segment
      // 演算子 — 単一セグメントでは本来起こらない（起きたら判定不能として null）
      return null;
    } else {
      return null;
    }
  }
  return tokens;
}

/**
 * Get the command config and token count for a command's tokens.
 * （トークン列に対応するコマンド設定と、コマンド名部分のトークン数を ALLOWLIST_INDEX から最長一致で取得する）
 */
function findCommandConfig(
  tokens: string[],
): { config: CommandReadOnlySpec; commandTokens: number } | null {
  if (tokens.length === 0) return null;

  const candidates = ALLOWLIST_INDEX.get(tokens[0]);
  if (!candidates) return null;

  for (const { keyTokens, config } of candidates) {
    if (tokens.length >= keyTokens.length) {
      let matches = true;
      for (let j = 0; j < keyTokens.length; j++) {
        if (tokens[j] !== keyTokens[j]) {
          matches = false;
          break;
        }
      }
      if (matches) {
        return { config, commandTokens: keyTokens.length };
      }
    }
  }
  return null;
}

// ============================================================================
// Public API
// （外部に公開する API）
// ============================================================================

/**
 * Checks whether a read-only shell command's file paths are within
 * the allowed working directories.
 *
 *
 * 日本語
 * 読み取り専用シェルコマンドのファイルパスが、許可された作業ディレクトリ内にあるかを確認する。
 *
 * 【補足】処理の流れ:
 * 1. 末尾の `2>&1` を除去してトークン化（失敗したら allowed: false）
 * 2. パスを読まないコマンド / git サブコマンドなら 'skip'
 * 3. ALLOWLIST_INDEX → GENERIC_FILE_READERS の順にフラグ定義を探す（無ければ allowed: false）
 * 4. 位置引数を抽出し、パターンや式など「パスでない最初の引数」を除いて各パスを検証
 * 5. -f などパスを値に取るフラグの値も検証
 *
 * @param command Single command segment (no shell operators) （単一のコマンドセグメント。シェル演算子を含まない）
 * @param context Permission context with working directory info （作業ディレクトリ情報を含む権限コンテキスト）
 * @param cwd The working directory for the command （コマンドの作業ディレクトリ）
 *   【注意: 実装との差異】実際の引数は executionCwd（相対パス解決用）と permissionCwd（権限境界の基準。
 *   省略時は executionCwd）の 2 つ。
 * @returns Path constraint result （パス制約の判定結果）
 */
export function checkReadOnlyShellPathConstraints(
  command: string,
  context: PathPermissionContext,
  executionCwd: string,
  permissionCwd = executionCwd,
): PathConstraintResult {
  let testCommand = command.trim();

  // Strip trailing 2>&1
  // 末尾の 2>&1 を取り除く
  if (testCommand.endsWith(' 2>&1')) {
    testCommand = testCommand.slice(0, -5).trim();
  }

  const tokens = parseCommandTokens(testCommand);
  if (!tokens || tokens.length === 0) {
    return {
      allowed: false,
      reason: 'Failed to parse command for path extraction',
    };
  }

  const firstToken = tokens[0];

  // Check if this is a command that doesn't need path validation
  // パス検証が不要なコマンドかを確認する
  if (SKIP_PATH_CHECK_COMMANDS.has(firstToken)) {
    return { allowed: 'skip' };
  }

  // Git commands: check if the subcommand needs path validation
  // git コマンド: サブコマンドがパス検証を必要とするかを確認する
  if (firstToken === 'git' && tokens.length > 1) {
    const subcommand = tokens[1];
    if (SKIP_PATH_CHECK_GIT_SUBCOMMANDS.has(subcommand)) {
      return { allowed: 'skip' };
    }
    // git diff / git grep: skip path check UNLESS --no-index is present.
    // --no-index makes these commands operate on arbitrary filesystem paths.
    // git diff / git grep: --no-index が無ければパスチェックを省略する。
    // --no-index があると、これらは（リポジトリ外を含む）任意のファイルシステムパスを対象にするため。
    if (subcommand === 'diff' || subcommand === 'grep') {
      const hasNoIndex = tokens.includes('--no-index', 2);
      if (!hasNoIndex) {
        return { allowed: 'skip' };
      }
      // Fall through to path validation — findCommandConfig will find
      // the 'git diff' / 'git grep' entry in ALLOWLIST_INDEX.
      // パス検証へ進む — findCommandConfig が ALLOWLIST_INDEX の 'git diff' / 'git grep' を見つける。
    }
  }

  // For commands in the allowlist, extract positional args as paths
  // 許可リストにあるコマンドは、位置引数をパスとして抽出する
  const match = findCommandConfig(tokens);

  let config: CommandReadOnlySpec;
  let commandTokens: number;

  if (match) {
    config = match.config;
    commandTokens = match.commandTokens;
  } else {
    // Try generic file-reading commands (regex-validated, not in allowlist)
    // 汎用ファイル読み取りコマンドを試す（正規表現で検証済み、許可リストには無い）
    const genericConfig = GENERIC_FILE_READERS.get(firstToken);
    if (genericConfig) {
      config = genericConfig;
      commandTokens = 1;
    } else {
      // Command not in allowlist or generic readers — fail closed
      // 許可リストにも汎用読み取りコマンドにも無い — フェイルクローズ
      return {
        allowed: false,
        reason: 'Command not in path constraint config',
      };
    }
  }
  const positionals = extractPositionalArgs(tokens, commandTokens, config);

  // Fail closed: unknown flags detected that may carry file paths
  // フェイルクローズ: ファイルパスを伴いうる未知のフラグを検出した
  if (positionals === null) {
    return {
      allowed: false,
      reason: 'Command contains unknown flags that may carry file paths',
    };
  }

  // 【補足】最初の位置引数がパスではない（パターン / スクリプト / フィルタ式）コマンドの種別判定。
  const commandName = tokens.slice(0, commandTokens).join(' ');
  const isGrepLike =
    (commandTokens === 1 && (firstToken === 'grep' || firstToken === 'rg')) ||
    (commandTokens === 2 && firstToken === 'git' && tokens[1] === 'grep');
  const isFdLike =
    commandTokens === 1 && (firstToken === 'fd' || firstToken === 'fdfind');
  const isSed = commandTokens === 1 && firstToken === 'sed';
  const isJq = commandTokens === 1 && firstToken === 'jq';
  const rgFilesMode = isRgFilesMode(firstToken, commandTokens, tokens);

  // Validate positional args as paths
  // 位置引数をパスとして検証する
  if (positionals.length > 0) {
    // Detect whether pattern was already provided via -e/--regexp/-f/--file.
    // If pattern is flag-provided, every positional is an input path.
    // パターンが -e/--regexp/-f/--file で既に与えられているかを検出する。
    // フラグで与えられていれば、すべての位置引数が入力パスになる。
    let patternAlreadyProvided = false;
    if (isGrepLike) {
      patternAlreadyProvided = grepPatternProvidedByFlag(
        tokens,
        commandTokens,
        config,
      );
    }
    // sed: if -e/--expression or -f/--file was used, all positionals are input files
    // sed: -e/--expression または -f/--file が使われていれば、すべての位置引数は入力ファイル
    let sedScriptProvidedByFlag = false;
    if (isSed) {
      sedScriptProvidedByFlag = hasFlagValue(
        tokens,
        commandTokens,
        ['-e', '--expression', '-f', '--file'],
        config,
      );
    }

    for (let idx = 0; idx < positionals.length; idx++) {
      const arg = positionals[idx];
      // Skip first positional as pattern ONLY if no -e/--regexp was found
      // -e/--regexp が無い場合に限り、最初の位置引数をパターンとして飛ばす
      if (isGrepLike && idx === 0 && !patternAlreadyProvided && !rgFilesMode) {
        continue;
      }
      // fd/fdfind: first positional is the search pattern, rest are search roots
      // fd/fdfind: 最初の位置引数は検索パターン、残りは検索の起点ディレクトリ
      if (isFdLike && idx === 0) {
        continue;
      }
      // sed: first positional is the script expression (not a path) when no -e/-f
      // sed: -e/-f が無いとき、最初の位置引数はスクリプト式（パスではない）
      if (isSed && idx === 0 && !sedScriptProvidedByFlag) {
        continue;
      }
      // jq: first positional is the filter expression (not a path)
      // jq: 最初の位置引数はフィルタ式（パスではない）
      if (isJq && idx === 0) {
        continue;
      }

      const pathResult = validatePathArg(
        arg,
        context,
        executionCwd,
        permissionCwd,
      );
      if (pathResult) return pathResult;
    }
  }

  // Validate path-carrying flag values for specific commands
  // 特定のコマンドについて、パスを値に取るフラグの値を検証する
  const pathValueFlags = PATH_VALUE_FLAGS[commandName] ?? [];
  if (pathValueFlags.length > 0) {
    const fileFlagPaths = extractFlagValues(
      tokens,
      commandTokens,
      pathValueFlags,
      config,
    );
    for (const flagPath of fileFlagPaths) {
      const pathResult = validatePathArg(
        flagPath,
        context,
        executionCwd,
        permissionCwd,
      );
      if (pathResult) return pathResult;
    }
  }

  return { allowed: true };
}
