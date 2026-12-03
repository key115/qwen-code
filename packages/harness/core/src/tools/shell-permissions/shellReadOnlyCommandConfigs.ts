/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * Shell read-only command configurations and lookup index.
 *
 * This file stores all command read-only specifications (configs) and
 * the pre-built lookup index for O(1) matching. Extracted from the
 * monolithic shellReadOnlyValidation.ts for maintainability.
 *
 * 日本語
 * 読み取り専用シェルコマンドの設定（config）と検索用インデックス。
 *
 * このファイルには、各コマンドの読み取り専用仕様（どのフラグなら安全か等）と、O(1) で照合するための
 * 事前構築済みインデックスを置いている。保守しやすくするため、巨大だった shellReadOnlyValidation.ts から切り出した。
 */

import type {
  CommandReadOnlySpec,
  FlagArgType,
} from './shellCommandValidation.js';

// 【補足】このファイルの役割:
// 「自動許可してよい読み取り専用コマンド」の許可リスト（allowlist）をデータとして定義する。
// - COMMAND_ALLOWLIST / ALLOWLIST_INDEX: フラグ単位で検証するコマンド（git の各サブコマンド、grep, ls, sed, jq など）。
//   shellCommandValidation.ts の isSingleCommandReadOnly() と shellPathConstraints.ts（パス制約チェック）、
//   powerShellReadOnlyValidation.ts が参照する。
// - SIMPLE_READONLY_REGEXES: 引数がほぼ無い単純なコマンド（pwd, whoami 等）を正規表現で判定する。
// 各エントリの CommandReadOnlySpec（shellCommandValidation.ts で定義）は次の 2 つから成る:
//   - safeFlags: 許可するフラグと、その引数の種類（FlagArgType）。'none' は引数なし、'number' は数値、
//     'string' は文字列を 1 つ取る。ここに無いフラグが使われたら読み取り専用とみなさない（許可リスト方式）。
//   - additionalIsDangerousCallback: フラグ表だけでは判断できない危険性を調べる追加の関数。true なら「危険」。
// 方針: 「書き込み・外部コマンド実行・任意ファイル読み取り・長時間ブロック」につながるものは載せない。

// ============================================================================
// Git safe flag groups (shared across git subcommands)
// ============================================================================
// （git の安全なフラグ群。複数の git サブコマンドで共有する）
// 【補足】`...GIT_STAT_FLAGS` のようにスプレッド構文（spread）で各サブコマンドの safeFlags に展開して使う。

const GIT_REF_SELECTION_FLAGS: Record<string, FlagArgType> = {
  '--all': 'none',
  '--branches': 'none',
  '--tags': 'none',
  '--remotes': 'none',
};

const GIT_DATE_FILTER_FLAGS: Record<string, FlagArgType> = {
  '--since': 'string',
  '--after': 'string',
  '--until': 'string',
  '--before': 'string',
};

const GIT_LOG_DISPLAY_FLAGS: Record<string, FlagArgType> = {
  '--oneline': 'none',
  '--graph': 'none',
  '--decorate': 'none',
  '--no-decorate': 'none',
  '--date': 'string',
  '--relative-date': 'none',
};

const GIT_COUNT_FLAGS: Record<string, FlagArgType> = {
  '--max-count': 'number',
  '-n': 'number',
};

const GIT_STAT_FLAGS: Record<string, FlagArgType> = {
  '--stat': 'none',
  '--numstat': 'none',
  '--shortstat': 'none',
  '--name-only': 'none',
  '--name-status': 'none',
};

const GIT_COLOR_FLAGS: Record<string, FlagArgType> = {
  '--color': 'none',
  '--no-color': 'none',
};

const GIT_PATCH_FLAGS: Record<string, FlagArgType> = {
  '--patch': 'none',
  '-p': 'none',
  '--no-patch': 'none',
  '--no-ext-diff': 'none',
  '-s': 'none',
};

const GIT_AUTHOR_FILTER_FLAGS: Record<string, FlagArgType> = {
  '--author': 'string',
  '--committer': 'string',
  '--grep': 'string',
};

const CHECKSUM_SAFE_FLAGS: Record<string, FlagArgType> = {
  '-b': 'none',
  '--binary': 'none',
  '-t': 'none',
  '--text': 'none',
  '--tag': 'none',
  '--quiet': 'none',
  '--status': 'none',
  '--strict': 'none',
  '-w': 'none',
};

const FD_SPEC: CommandReadOnlySpec = {
  safeFlags: {
    '-H': 'none',
    '--hidden': 'none',
    '-I': 'none',
    '--no-ignore': 'none',
    '--no-ignore-vcs': 'none',
    '--no-ignore-parent': 'none',
    '-s': 'none',
    '--case-sensitive': 'none',
    '-i': 'none',
    '--ignore-case': 'none',
    '-g': 'none',
    '--glob': 'none',
    '--regex': 'none',
    '-F': 'none',
    '--fixed-strings': 'none',
    '-a': 'none',
    '--absolute-path': 'none',
    '-L': 'none',
    '--follow': 'none',
    '-p': 'none',
    '--full-path': 'none',
    '-0': 'none',
    '--print0': 'none',
    '-1': 'none',
    '--strip-cwd-prefix': 'none',
    '--one-file-system': 'none',
    '--show-errors': 'none',
    '--no-hidden': 'none',
    '-d': 'number',
    '--max-depth': 'number',
    '--min-depth': 'number',
    '--exact-depth': 'number',
    '-t': 'string',
    '--type': 'string',
    '-e': 'string',
    '--extension': 'string',
    '-E': 'string',
    '--exclude': 'string',
    '--ignore-file': 'string',
    '-S': 'string',
    '--size': 'string',
    '--changed-within': 'string',
    '--changed-before': 'string',
    '--newer': 'string',
    '--older': 'string',
    '-o': 'string',
    '--owner': 'string',
    '--search-path': 'string',
    '--base-directory': 'string',
    '--path-separator': 'string',
    '--color': 'string',
    '-j': 'number',
    '--threads': 'number',
    '--max-results': 'number',
    '--max-buffer-time': 'number',
  },
  // SECURITY: -x/--exec, -X/--exec-batch execute arbitrary commands
  // セキュリティ: -x/--exec と -X/--exec-batch は任意のコマンドを実行するため危険として扱う
  // 【補足】FD_SPEC は fd（高速な find 代替）用の仕様で、下の fd / fdfind（Debian 系での名前）で共用する。
  additionalIsDangerousCallback: (_rawCommand: string, args: string[]) =>
    args.some(
      (a) => a === '-x' || a === '--exec' || a === '-X' || a === '--exec-batch',
    ),
};

/** Flags in jq that consume the next argument (hoisted to avoid per-call alloc). */
// jq で次の引数を値として消費するフラグ（呼び出しごとの生成を避けるため外に出してある）。
const JQ_FLAGS_WITH_VALUE = new Set(['--indent', '--arg', '--argjson']);

/**
 * Detects dangerous 'w' (write to file) or 'e' (execute) flags in a sed
 * s/// substitution command. Input must already have the address stripped,
 * so it starts with 's<delim>...'.
 *
 * 日本語
 * sed の s/// 置換コマンドに、危険な 'w'（ファイルへ書き込み）や 'e'（コマンド実行）フラグがあるか検出する。
 * 入力は先頭のアドレス部分を除去済みで、's<区切り文字>...' で始まっている必要がある。
 * 【補足】例: `s/foo/bar/w out.txt` は置換結果を out.txt に書き込み、`s/x/date/e` は結果をコマンドとして実行する。
 * 処理: 区切り文字（2 文字目）を特定し、パターン部と置換部の 2 つの区切りを（エスケープ `\` を考慮して）読み飛ばし、
 * その後ろに続く英数字のフラグ列に w / e があるかを調べる。
 */
function hasUnsafeSedSubstitutionFlag(noAddr: string): boolean {
  if (noAddr.length < 2 || noAddr[0] !== 's') return false;

  const delimiter = noAddr[1];
  if (/\s/.test(delimiter)) return false;

  let pos = 2;
  for (let part = 0; part < 2; part++) {
    let foundDelimiter = false;
    while (pos < noAddr.length) {
      if (noAddr[pos] === '\\') {
        pos += 2;
        continue;
      }
      if (noAddr[pos] === delimiter) {
        foundDelimiter = true;
        pos++;
        break;
      }
      pos++;
    }
    if (!foundDelimiter) return false;
  }

  // Check flags directly without allocating a substring
  // 部分文字列を作らずに、フラグを直接 1 文字ずつ確認する
  while (pos < noAddr.length && /[a-zA-Z0-9]/.test(noAddr[pos])) {
    if (noAddr[pos] === 'w' || noAddr[pos] === 'e') return true;
    pos++;
  }
  return false;
}

/**
 * Checks if a sed script contains dangerous commands:
 * w/W (write to file), e (execute), r/R (read external file),
 * or 'w'/'e' flags on s/// substitutions.
 *
 * 日本語
 * sed スクリプトが危険なコマンドを含むか調べる:
 * w/W（ファイルへ書き込み）、e（コマンド実行）、r/R（外部ファイルの読み込み）、
 * または s/// 置換の 'w'/'e' フラグ。
 */
function hasDangerousSedCommand(script: string): boolean {
  // Split on semicolons and newlines to get individual commands
  // (simplified — doesn't handle escaped semicolons in s///)
  // セミコロンと改行で分割して個々のコマンドを取り出す
  // （簡易実装 — s/// 内のエスケープされたセミコロンは考慮しない）
  // 【補足】簡易分割で誤って分かれても、断片ごとに危険判定するので「見逃し」より「過剰検出」側に倒れる【推測】。
  const commands = script.split(/[;\n]/);
  for (const cmd of commands) {
    const trimmed = cmd.trim();
    // Strip leading address (line numbers, /regex/, $, etc.)
    // Addresses: N, N,N, /re/, /re/,/re/, $, 0~N, etc.
    // 先頭のアドレス（行番号、/正規表現/、$ など）を取り除く
    // アドレスの形式: N, N,N, /re/, /re/,/re/, $, 0~N など
    const noAddr = trimmed
      .replace(/^[0-9~,$]*/, '')
      .replace(/^\/(?:[^/\\]|\\.)*\/,?/, '')
      .replace(/^\/(?:[^/\\]|\\.)*\//, '')
      .trim();

    // Check s/// substitution flags (w/e)
    // s/// 置換のフラグ（w/e）を確認する
    if (hasUnsafeSedSubstitutionFlag(noAddr)) {
      return true;
    }

    // Single-letter commands that are dangerous. GNU/BSD sed accept the file
    // argument immediately after w/W/r/R, e.g. `1w/tmp/out`.
    // 単独の 1 文字コマンドで危険なもの。GNU/BSD の sed は w/W/r/R の直後に
    // 空白なしでファイル引数を書ける（例: `1w/tmp/out`）。
    // 【補足】そのため「w の後が空白か末尾」だけでなく「英数字・_ 以外の文字」も危険と判定する。
    if (/^[wWrR](?:\s|$|[^a-zA-Z0-9_])/.test(noAddr)) {
      return true;
    }
    if (/^e(?:\s|$|[^a-zA-Z0-9_])/.test(noAddr)) {
      return true;
    }
  }
  return false;
}

// ============================================================================
// Shared callback helpers
// ============================================================================
// （コールバック用の共通ヘルパー）

/**
 * Validates that a git command has at most one positional arg and that it
 * is a safe remote name. Used by `git remote show` and `git ls-remote`.
 *
 * 日本語
 * git コマンドの位置引数（positional arg）が高々 1 つで、しかも安全なリモート名であることを検証する。
 * `git remote show` と `git ls-remote` で使う。戻り値 true は「危険」。
 *
 * @param strict - When true, additionally blocks URLs (`://`), SSH syntax (`@`),
 *   absolute paths, and path traversal (`..`). Needed for ls-remote which can
 *   contact arbitrary remotes. （true のとき、URL（`://`）、SSH 形式（`@`）、絶対パス、パストラバーサル（`..`）も拒否する。任意のリモートに接続しうる ls-remote で必要）
 * @param allowSlash - Whether to allow `/` in remote names (e.g. fork-style
 *   refs like `origin/main`). （リモート名に `/` を許可するか。例: `origin/main` のようなフォーク形式の参照）
 * 【補足】opts は `= {}` で既定値を持つ省略可能な引数。`strict?: boolean` の `?` は省略可能なプロパティを表す。
 */
function hasUnsafeRemotePositional(
  args: string[],
  opts: { strict?: boolean; allowSlash?: boolean } = {},
): boolean {
  const positionals = args.filter((a) => !a.startsWith('-'));
  if (positionals.length > 1) return true;
  if (positionals.length === 1) {
    const remote = positionals[0];
    if (opts.strict) {
      if (
        remote.includes('://') ||
        remote.includes('@') ||
        remote.startsWith('/') ||
        remote.includes('..')
      ) {
        return true;
      }
    }
    const pattern = opts.allowSlash
      ? /^[a-zA-Z0-9._/-]+$/
      : /^[a-zA-Z0-9._-]+$/;
    if (!pattern.test(remote)) return true;
  }
  return false;
}

// 【補足】git ls-remote 用。値を取るフラグ（--sort）の値を除いた位置引数だけを、厳格モード（strict）で検証する。
// ls-remote はネットワーク越しに任意のリモートへ接続できるため、URL やパス指定を許さない。
function hasUnsafeLsRemotePositional(args: string[]): boolean {
  const positionals = extractNonFlagArgs(args, LS_REMOTE_FLAGS_WITH_VALUES);
  return hasUnsafeRemotePositional(positionals, {
    strict: true,
    allowSlash: true,
  });
}

// 【補足】引数列からフラグとその値を取り除き、位置引数（positional arguments）だけを返す。
// - `--` 以降はすべて位置引数
// - flagsWithValues に含まれるフラグは次の引数を値として消費する（`--sort=x` のように = 付きなら消費しない）
// - 短いフラグは先頭 2 文字（`-B` 等）で判定し、`-B1K` のように値がくっついている場合は次を消費しない
function extractNonFlagArgs(
  args: string[],
  flagsWithValues = new Set<string>(),
): string[] {
  const positionals: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--') {
      positionals.push(...args.slice(i + 1));
      break;
    }
    if (arg.startsWith('--')) {
      const flag = arg.includes('=') ? arg.slice(0, arg.indexOf('=')) : arg;
      if (flagsWithValues.has(flag) && !arg.includes('=')) {
        i++;
      }
      continue;
    }
    if (arg.startsWith('-') && arg.length > 1) {
      const flag = arg.slice(0, 2);
      if (flagsWithValues.has(flag) && arg.length === 2) {
        i++;
      }
      continue;
    }
    positionals.push(arg);
  }
  return positionals;
}

// 【補足】以下は man / info / help / locale / tput 等のコールバックで使う、位置引数の許容パターン。
// トピック名やアカウント名にパス区切りやシェルの特殊文字が入らないことを正規表現で保証する。
const SAFE_HELP_TOPIC_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9._+:-]*$/;
const SAFE_ACCOUNT_NAME_PATTERN = /^[a-zA-Z0-9._-]+$/;
const SAFE_LOCALE_CATEGORY_PATTERN = /^(?:LANG|LC_ALL|LC_[A-Z0-9_]+)$/;
const SAFE_LOCALE_POSITIONALS = new Set(['charmap']);
const SAFE_MAN_SECTION_PATTERN = /^[0-9][a-zA-Z]?$/;
const TPUT_SAFE_CAPABILITIES = new Set([
  'cols',
  'lines',
  'colors',
  'longname',
  'clear',
  'bold',
  'sgr0',
]);
const LS_REMOTE_FLAGS_WITH_VALUES = new Set(['--sort']);
const WHERE_BOOLEAN_FLAGS = new Set(['--where']);
const WHERE_FLAGS = new Set(['-w', '--where']);
const VERSION_FLAGS = new Set(['--version']);
const DF_FLAGS_WITH_VALUES = new Set([
  '-B',
  '--block-size',
  '-t',
  '--type',
  '-x',
  '--exclude-type',
]);

function hasSafeTopic(topic: string): boolean {
  return SAFE_HELP_TOPIC_PATTERN.test(topic);
}

// 【補足】args に flags のいずれかが含まれるか（`--where=xxx` のような = 付き長形式も含めて）判定する。
function hasFlag(args: string[], flags: Set<string>): boolean {
  return args.some((arg) => {
    if (flags.has(arg)) return true;
    if (arg.startsWith('--') && arg.includes('=')) {
      return flags.has(arg.slice(0, arg.indexOf('=')));
    }
    return false;
  });
}

// 【補足】値を取らないはずの真偽フラグ（例: --where）に `--where=...` の形で値が付いているかを判定する。
// 想定外の形なので、呼び出し側（man / info）は危険として扱う。
function hasBooleanFlagWithInlineValue(args: string[], flags: Set<string>) {
  return args.some(
    (arg) =>
      arg.startsWith('--') &&
      arg.includes('=') &&
      flags.has(arg.slice(0, arg.indexOf('='))),
  );
}

/**
 * Determines if a git subcommand has write-intent positional args.
 * Used by `git branch` and `git tag` callbacks which share the pattern:
 * - Reject if any short flag contains a "write" character
 * - Skip values consumed by flags that take arguments
 * - If a "list-like" flag is present, positional args are patterns (safe)
 * - Otherwise, positional args indicate write operations (dangerous)
 *
 * 日本語
 * git サブコマンドが「書き込み目的の位置引数」を持つか判定する。
 * 同じパターンを持つ `git branch` と `git tag` のコールバックで使う:
 * - 短いフラグに「書き込み」を表す文字が含まれていれば拒否
 * - 引数を取るフラグが消費する値は読み飛ばす
 * - 「一覧表示系」のフラグがあれば、位置引数はパターン（安全）とみなす
 * - それ以外の場合、位置引数は書き込み操作（危険）を意味する
 * 【補足】例: `git branch -l 'feat/*'` は一覧表示（安全）、`git branch new-feature` はブランチ作成（危険）、
 * `git branch -D old` は書き込み文字 D を含むので危険。
 */
function hasWritePositionals(
  args: string[],
  opts: {
    writeFlagChars: Set<string>;
    flagsWithArg: Set<string>;
    listFlags: Set<string>;
    /** Whether to detect list flags inside bundled short flags (e.g., -ln → has 'l') */
    // 短いフラグをまとめた形の中から一覧フラグを検出するか（例: -ln → 'l' を含む）
    detectBundledListFlag?: boolean;
  },
): boolean {
  let pastDoubleDash = false;
  const positionals: string[] = [];
  let hasListFlag = false;
  let skipNext = false;

  for (const arg of args) {
    if (skipNext) {
      skipNext = false;
      continue;
    }
    if (arg === '--') {
      pastDoubleDash = true;
      continue;
    }
    if (pastDoubleDash) {
      positionals.push(arg);
      continue;
    }
    // Check for write flags in short flag tokens (single or bundled)
    // 短いフラグのトークン（単独またはまとめ書き）に書き込みフラグが無いか確認する
    if (arg.startsWith('-') && !arg.startsWith('--') && arg.length >= 2) {
      for (let i = 1; i < arg.length; i++) {
        if (opts.writeFlagChars.has(arg[i])) return true;
      }
      // Detect list flags in bundled short flags
      // まとめ書きの短いフラグの中に一覧フラグがあるか検出する
      if (opts.detectBundledListFlag) {
        for (let i = 1; i < arg.length; i++) {
          if (opts.listFlags.has(`-${arg[i]}`)) {
            hasListFlag = true;
            break;
          }
        }
      }
    }
    if (opts.listFlags.has(arg)) hasListFlag = true;
    // Long flags with = inline value
    // = で値を付けた長いフラグ（値は同じトークン内にあるので読み飛ばし不要）
    if (arg.startsWith('--') && arg.includes('=')) continue;
    // Flags that consume next arg
    // 次の引数を値として消費するフラグ
    if (opts.flagsWithArg.has(arg)) {
      skipNext = true;
      continue;
    }
    if (!arg.startsWith('-')) positionals.push(arg);
  }
  if (hasListFlag) return false;
  return positionals.length > 0;
}

// ============================================================================
// Git read-only subcommands with their allowed flags
// ============================================================================
// （git の読み取り専用サブコマンドと、それぞれで許可するフラグ）
// 【補足】キーは "git diff" のようにスペース区切り。ALLOWLIST_INDEX 構築時に分割され、
// コマンドの先頭トークン列と最長一致で照合される（`git stash list` は `git stash` より優先、など）。

const GIT_READ_ONLY_COMMANDS: Record<string, CommandReadOnlySpec> = {
  'git diff': {
    safeFlags: {
      ...GIT_STAT_FLAGS,
      ...GIT_COLOR_FLAGS,
      '--dirstat': 'none',
      '--summary': 'none',
      '--patch-with-stat': 'none',
      '--word-diff': 'none',
      '--word-diff-regex': 'string',
      '--color-words': 'none',
      '--no-renames': 'none',
      '--no-ext-diff': 'none',
      '--check': 'none',
      '--full-index': 'none',
      '--binary': 'none',
      '--abbrev': 'number',
      '--find-renames': 'none',
      '--find-copies': 'none',
      '--find-copies-harder': 'none',
      '--diff-algorithm': 'string',
      '--histogram': 'none',
      '--patience': 'none',
      '--minimal': 'none',
      '--ignore-space-at-eol': 'none',
      '--ignore-space-change': 'none',
      '--ignore-all-space': 'none',
      '--ignore-blank-lines': 'none',
      '--inter-hunk-context': 'number',
      '--function-context': 'none',
      '--exit-code': 'none',
      '--quiet': 'none',
      '--cached': 'none',
      '--staged': 'none',
      '--no-index': 'none',
      '--relative': 'string',
      '--diff-filter': 'string',
      '-p': 'none',
      '-u': 'none',
      '-M': 'none',
      '-C': 'none',
      '-B': 'none',
      '-D': 'none',
      '-R': 'none',
      // SECURITY: -S/-G/-O take REQUIRED string arguments
      // セキュリティ: -S/-G/-O は文字列引数が必須（値として扱わないと、次の引数がパスと誤認される等の解析ずれが起きる）
      '-S': 'string',
      '-G': 'string',
      '-O': 'string',
    },
  },
  'git log': {
    safeFlags: {
      ...GIT_LOG_DISPLAY_FLAGS,
      ...GIT_REF_SELECTION_FLAGS,
      ...GIT_DATE_FILTER_FLAGS,
      ...GIT_COUNT_FLAGS,
      ...GIT_STAT_FLAGS,
      ...GIT_COLOR_FLAGS,
      ...GIT_PATCH_FLAGS,
      ...GIT_AUTHOR_FILTER_FLAGS,
      '--abbrev-commit': 'none',
      '--full-history': 'none',
      '--dense': 'none',
      '--sparse': 'none',
      '--simplify-merges': 'none',
      '--ancestry-path': 'none',
      '--source': 'none',
      '--first-parent': 'none',
      '--merges': 'none',
      '--no-merges': 'none',
      '--reverse': 'none',
      '--walk-reflogs': 'none',
      '--skip': 'number',
      '--follow': 'none',
      '--no-walk': 'none',
      '--left-right': 'none',
      '--cherry-mark': 'none',
      '--cherry-pick': 'none',
      '--boundary': 'none',
      '--topo-order': 'none',
      '--date-order': 'none',
      '--author-date-order': 'none',
      '--pretty': 'string',
      '--format': 'string',
      '--diff-filter': 'string',
      '-S': 'string',
      '-G': 'string',
    },
  },
  'git show': {
    safeFlags: {
      ...GIT_LOG_DISPLAY_FLAGS,
      ...GIT_STAT_FLAGS,
      ...GIT_COLOR_FLAGS,
      ...GIT_PATCH_FLAGS,
      '--abbrev-commit': 'none',
      '--word-diff': 'none',
      '--word-diff-regex': 'string',
      '--color-words': 'none',
      '--pretty': 'string',
      '--format': 'string',
      '--first-parent': 'none',
      '--raw': 'none',
      '--diff-filter': 'string',
      '-m': 'none',
      '--quiet': 'none',
    },
  },
  'git status': {
    safeFlags: {
      '--short': 'none',
      '-s': 'none',
      '--branch': 'none',
      '-b': 'none',
      '--porcelain': 'none',
      '--long': 'none',
      '--verbose': 'none',
      '-v': 'none',
      '--untracked-files': 'string',
      '-u': 'string',
      '--ignored': 'none',
      '--ignore-submodules': 'string',
      '--column': 'none',
      '--no-column': 'none',
      '--ahead-behind': 'none',
      '--no-ahead-behind': 'none',
      '--renames': 'none',
      '--no-renames': 'none',
    },
  },
  'git blame': {
    safeFlags: {
      ...GIT_COLOR_FLAGS,
      '-L': 'string',
      '--porcelain': 'none',
      '-p': 'none',
      '--line-porcelain': 'none',
      '--incremental': 'none',
      '--root': 'none',
      '--show-stats': 'none',
      '--show-name': 'none',
      '--show-number': 'none',
      '-n': 'none',
      '--show-email': 'none',
      '-e': 'none',
      '-f': 'none',
      '--date': 'string',
      '-w': 'none',
      '--ignore-rev': 'string',
      '--ignore-revs-file': 'string',
      '-M': 'none',
      '-C': 'none',
      '--abbrev': 'number',
      '-s': 'none',
      '-l': 'none',
      '-t': 'none',
    },
  },
  'git ls-files': {
    safeFlags: {
      '--cached': 'none',
      '-c': 'none',
      '--deleted': 'none',
      '-d': 'none',
      '--modified': 'none',
      '-m': 'none',
      '--others': 'none',
      '-o': 'none',
      '--ignored': 'none',
      '-i': 'none',
      '--stage': 'none',
      '-s': 'none',
      '--killed': 'none',
      '-k': 'none',
      '--unmerged': 'none',
      '-u': 'none',
      '--directory': 'none',
      '--no-empty-directory': 'none',
      '--eol': 'none',
      '--full-name': 'none',
      '--abbrev': 'number',
      '--debug': 'none',
      '-z': 'none',
      '-t': 'none',
      '-v': 'none',
      '--exclude': 'string',
      '-x': 'string',
      '--exclude-from': 'string',
      '-X': 'string',
      '--exclude-standard': 'none',
      '--error-unmatch': 'none',
      '--recurse-submodules': 'none',
    },
  },
  'git rev-parse': {
    safeFlags: {
      '--show-toplevel': 'none',
      '--show-cdup': 'none',
      '--show-prefix': 'none',
      '--git-dir': 'none',
      '--git-common-dir': 'none',
      '--is-inside-git-dir': 'none',
      '--is-inside-work-tree': 'none',
      '--is-bare-repository': 'none',
      '--is-shallow-repository': 'none',
      '--resolve-git-dir': 'string',
      '--abbrev-ref': 'none',
      '--short': 'none',
      '--verify': 'none',
      '--symbolic': 'none',
      '--symbolic-full-ref': 'none',
      '--absolute-git-dir': 'none',
    },
  },
  'git describe': {
    safeFlags: {
      '--tags': 'none',
      '--all': 'none',
      '--long': 'none',
      '--abbrev': 'number',
      '--always': 'none',
      '--exact-match': 'none',
      '--contains': 'none',
      '--first-parent': 'none',
      '--match': 'string',
      '--exclude': 'string',
      '--dirty': 'none',
      '--broken': 'none',
    },
  },
  'git remote': {
    safeFlags: {
      '-v': 'none',
      '--verbose': 'none',
    },
    // Only allow bare 'git remote' or 'git remote -v/--verbose'
    // 素の 'git remote' と 'git remote -v/--verbose' だけを許可する
    additionalIsDangerousCallback: (_rawCommand: string, args: string[]) =>
      // Any positional arg (add, remove, set-url, etc.) is a write operation
      // 位置引数（add, remove, set-url など）があれば書き込み操作
      args.some((a) => !a.startsWith('-')),
  },
  'git branch': {
    safeFlags: {
      '--list': 'none',
      '-l': 'none',
      '-a': 'none',
      '--all': 'none',
      '-r': 'none',
      '--remotes': 'none',
      '--sort': 'string',
      '--color': 'none',
      '--no-color': 'none',
      '-v': 'none',
      '--verbose': 'none',
      '-vv': 'none',
      '--show-current': 'none',
      '--contains': 'string',
      '--no-contains': 'string',
      '--merged': 'string',
      '--no-merged': 'string',
      '--format': 'string',
      '--abbrev': 'number',
    },
    additionalIsDangerousCallback: (_rawCommand: string, args: string[]) =>
      hasWritePositionals(args, {
        writeFlagChars: new Set(['d', 'D', 'm', 'M', 'c', 'C']),
        flagsWithArg: new Set([
          '--sort',
          '--contains',
          '--no-contains',
          '--merged',
          '--no-merged',
          '--format',
          '--abbrev',
        ]),
        listFlags: new Set([
          '--list',
          '-l',
          '-a',
          '--all',
          '-r',
          '--remotes',
          '--show-current',
        ]),
      }),
  },
  'git tag': {
    safeFlags: {
      '--list': 'none',
      '-l': 'none',
      '-n': 'number',
      '--sort': 'string',
      '--color': 'none',
      '--no-color': 'none',
      '--contains': 'string',
      '--no-contains': 'string',
      '--merged': 'string',
      '--no-merged': 'string',
      '--format': 'string',
      '--points-at': 'string',
    },
    additionalIsDangerousCallback: (_rawCommand: string, args: string[]) =>
      hasWritePositionals(args, {
        writeFlagChars: new Set(['d', 'a', 's', 'u', 'f']),
        flagsWithArg: new Set([
          '-n',
          '--sort',
          '--contains',
          '--no-contains',
          '--merged',
          '--no-merged',
          '--format',
          '--points-at',
        ]),
        listFlags: new Set(['--list', '-l']),
        detectBundledListFlag: true,
      }),
  },
  'git shortlog': {
    safeFlags: {
      ...GIT_REF_SELECTION_FLAGS,
      ...GIT_DATE_FILTER_FLAGS,
      '-s': 'none',
      '--summary': 'none',
      '-n': 'none',
      '--numbered': 'none',
      '-e': 'none',
      '--email': 'none',
      '--group': 'string',
      '--format': 'string',
      '--no-merges': 'none',
      '--author': 'string',
    },
  },
  'git stash list': {
    safeFlags: {
      ...GIT_LOG_DISPLAY_FLAGS,
      ...GIT_COUNT_FLAGS,
    },
  },
  'git stash show': {
    safeFlags: {
      ...GIT_STAT_FLAGS,
      ...GIT_COLOR_FLAGS,
      ...GIT_PATCH_FLAGS,
      '--include-untracked': 'none',
      '-u': 'none',
    },
  },
  'git merge-base': {
    safeFlags: {
      '--all': 'none',
      '--octopus': 'none',
      '--is-ancestor': 'none',
      '--independent': 'none',
      '--fork-point': 'none',
    },
  },
  'git rev-list': {
    safeFlags: {
      ...GIT_REF_SELECTION_FLAGS,
      ...GIT_DATE_FILTER_FLAGS,
      ...GIT_COUNT_FLAGS,
      '--first-parent': 'none',
      '--merges': 'none',
      '--no-merges': 'none',
      '--reverse': 'none',
      '--ancestry-path': 'none',
      '--topo-order': 'none',
      '--date-order': 'none',
      '--author-date-order': 'none',
      '--count': 'none',
      '--left-right': 'none',
      '--cherry-mark': 'none',
      '--cherry-pick': 'none',
      '--objects': 'none',
      '--objects-edge': 'none',
      '--unpacked': 'none',
    },
  },
  'git for-each-ref': {
    safeFlags: {
      '--format': 'string',
      '--sort': 'string',
      '--count': 'number',
      '--color': 'none',
      '--no-color': 'none',
      '--shell': 'none',
      '--perl': 'none',
      '--python': 'none',
      '--tcl': 'none',
      '--contains': 'string',
      '--no-contains': 'string',
      '--merged': 'string',
      '--no-merged': 'string',
      '--points-at': 'string',
    },
  },
  'git cat-file': {
    safeFlags: {
      '-t': 'none',
      '-s': 'none',
      '-p': 'none',
      '-e': 'none',
      '--batch-check': 'none',
    },
  },
  'git reflog': {
    safeFlags: {
      ...GIT_LOG_DISPLAY_FLAGS,
      ...GIT_REF_SELECTION_FLAGS,
      ...GIT_DATE_FILTER_FLAGS,
      ...GIT_COUNT_FLAGS,
      ...GIT_AUTHOR_FILTER_FLAGS,
    },
    // Block write subcommands: expire, delete, exists
    // 書き込み系のサブコマンド expire, delete, exists をブロックする
    additionalIsDangerousCallback: (_rawCommand: string, args: string[]) => {
      const DANGEROUS_SUBCOMMANDS = new Set(['expire', 'delete', 'exists']);
      for (const token of args) {
        if (!token || token.startsWith('-')) continue;
        if (DANGEROUS_SUBCOMMANDS.has(token)) return true;
        break; // First non-flag positional is safe (show/HEAD/ref) （最初のフラグ以外の位置引数が上記以外なら安全: show/HEAD/参照名）
      }
      return false;
    },
  },
  'git worktree list': {
    safeFlags: {
      '--porcelain': 'none',
    },
  },
  'git config': {
    safeFlags: {
      '--get': 'none',
      '--get-all': 'none',
      '--get-regexp': 'none',
      '--list': 'none',
      '-l': 'none',
      '--show-origin': 'none',
      '--show-scope': 'none',
      '--global': 'none',
      '--local': 'none',
      '--system': 'none',
      '--worktree': 'none',
      '--name-only': 'none',
      '--includes': 'none',
      '--default': 'string',
      '-z': 'none',
      '--null': 'none',
      '--type': 'string',
      '--bool': 'none',
      '--int': 'none',
      '--path': 'none',
    },
    // Only allow read operations: --get, --get-all, --get-regexp, --list, or bare key lookup
    // 読み取り操作だけを許可する: --get, --get-all, --get-regexp, --list、または素のキー参照
    additionalIsDangerousCallback: (_rawCommand: string, args: string[]) => {
      // If any write flag is present, reject
      // 書き込みフラグが 1 つでもあれば拒否
      const writeFlagPrefixes = [
        '--add',
        '--replace-all',
        '--unset',
        '--unset-all',
        '--rename-section',
        '--remove-section',
        '--edit',
        '-e',
      ];
      for (const arg of args) {
        if (
          writeFlagPrefixes.some((f) => arg === f || arg.startsWith(f + '='))
        ) {
          return true;
        }
      }
      // Must have a read flag or just a key name (single positional)
      // 読み取りフラグがあるか、キー名だけ（位置引数 1 つ）であること
      const readFlags = ['--get', '--get-all', '--get-regexp', '--list', '-l'];
      const hasReadFlag = args.some((a) => readFlags.includes(a));
      if (hasReadFlag) return false;
      // Without a read flag, allow bare key lookup (at most 1 positional) but
      // reject if there are 2+ positionals (key + value = set operation)
      // 読み取りフラグが無い場合は素のキー参照（位置引数 1 つまで）を許可するが、
      // 位置引数が 2 つ以上（キー + 値 = 設定の書き込み）なら拒否する
      // 【補足】例: `git config user.name` は読み取り、`git config user.name foo` は書き込み。
      const positionals = args.filter((a) => !a.startsWith('-'));
      return positionals.length > 1;
    },
  },
  'git grep': {
    safeFlags: {
      ...GIT_COLOR_FLAGS,
      '-e': 'string',
      '-i': 'none',
      '--ignore-case': 'none',
      '-v': 'none',
      '--invert-match': 'none',
      '-w': 'none',
      '--word-regexp': 'none',
      '-F': 'none',
      '--fixed-strings': 'none',
      '-E': 'none',
      '--extended-regexp': 'none',
      '-P': 'none',
      '--perl-regexp': 'none',
      '-G': 'none',
      '--basic-regexp': 'none',
      '-n': 'none',
      '--line-number': 'none',
      '-l': 'none',
      '--files-with-matches': 'none',
      '--name-only': 'none',
      '-L': 'none',
      '--files-without-match': 'none',
      '-c': 'none',
      '--count': 'none',
      '-h': 'none',
      '-H': 'none',
      '--heading': 'none',
      '--break': 'none',
      '-p': 'none',
      '--show-function': 'none',
      '-W': 'none',
      '--function-context': 'none',
      '-A': 'number',
      '--after-context': 'number',
      '-B': 'number',
      '--before-context': 'number',
      '-C': 'number',
      '--context': 'number',
      '-o': 'none',
      '--only-matching': 'none',
      '--all-match': 'none',
      '--and': 'none',
      '--or': 'none',
      '--not': 'none',
      '--threads': 'number',
      '-q': 'none',
      '--quiet': 'none',
      '-z': 'none',
      '--null': 'none',
      '--recurse-submodules': 'none',
      '--untracked': 'none',
      '--no-index': 'none',
      '--max-depth': 'number',
      '-f': 'string',
    },
    // git grep is inherently read-only within the repo, no callback needed
    // git grep はリポジトリ内で本質的に読み取り専用なので、コールバックは不要
    // 【補足】ただし --open-files-in-pager（-O）は外部ページャーを起動するため safeFlags に含めていない【推測】。
  },
  'git remote show': {
    safeFlags: {
      '-n': 'none',
      '--no-query-remote': 'none',
    },
    additionalIsDangerousCallback: (_rawCommand: string, args: string[]) =>
      hasUnsafeRemotePositional(args),
  },
  'git ls-remote': {
    safeFlags: {
      '--heads': 'none',
      '--branches': 'none',
      '-h': 'none',
      '--tags': 'none',
      '-t': 'none',
      '--refs': 'none',
      '--symref': 'none',
      '-q': 'none',
      '--quiet': 'none',
      '--exit-code': 'none',
      '--get-url': 'none',
      '--sort': 'string',
    },
    // SECURITY: --upload-pack NOT in safeFlags (executes arbitrary command)
    // セキュリティ: --upload-pack は safeFlags に入れない（任意のコマンドを実行できるため）
    additionalIsDangerousCallback: (_rawCommand: string, args: string[]) =>
      hasUnsafeLsRemotePositional(args),
  },
};

// ============================================================================
// Non-git read-only commands with their allowed flags
// ============================================================================
// （git 以外の読み取り専用コマンドと、それぞれで許可するフラグ）

const SIMPLE_READ_ONLY_COMMANDS: Record<string, CommandReadOnlySpec> = {
  grep: {
    safeFlags: {
      '-e': 'string',
      '--regexp': 'string',
      '-f': 'string',
      '--file': 'string',
      '-F': 'none',
      '--fixed-strings': 'none',
      '-E': 'none',
      '--extended-regexp': 'none',
      '-P': 'none',
      '--perl-regexp': 'none',
      '-G': 'none',
      '--basic-regexp': 'none',
      '-i': 'none',
      '--ignore-case': 'none',
      '-v': 'none',
      '--invert-match': 'none',
      '-w': 'none',
      '--word-regexp': 'none',
      '-x': 'none',
      '--line-regexp': 'none',
      '-c': 'none',
      '--count': 'none',
      '--color': 'string',
      '--colour': 'string',
      '-L': 'none',
      '--files-without-match': 'none',
      '-l': 'none',
      '--files-with-matches': 'none',
      '-m': 'number',
      '--max-count': 'number',
      '-o': 'none',
      '--only-matching': 'none',
      '-q': 'none',
      '--quiet': 'none',
      '--silent': 'none',
      '-s': 'none',
      '--no-messages': 'none',
      '-b': 'none',
      '--byte-offset': 'none',
      '-H': 'none',
      '--with-filename': 'none',
      '-h': 'none',
      '--no-filename': 'none',
      '--label': 'string',
      '-n': 'none',
      '--line-number': 'none',
      '-T': 'none',
      '--initial-tab': 'none',
      '-Z': 'none',
      '--null': 'none',
      '-z': 'none',
      '--null-data': 'none',
      '-A': 'number',
      '--after-context': 'number',
      '-B': 'number',
      '--before-context': 'number',
      '-C': 'number',
      '--context': 'number',
      '-a': 'none',
      '--text': 'none',
      '--include': 'string',
      '--exclude': 'string',
      '--exclude-from': 'string',
      '--exclude-dir': 'string',
      '-r': 'none',
      '--recursive': 'none',
      '-R': 'none',
      '--dereference-recursive': 'none',
      '--line-buffered': 'none',
      '--help': 'none',
      '-V': 'none',
      '--version': 'none',
    },
  },
  rg: {
    safeFlags: {
      '-e': 'string',
      '--regexp': 'string',
      '-f': 'string',
      '--file': 'string',
      '-F': 'none',
      '--fixed-strings': 'none',
      '-i': 'none',
      '--ignore-case': 'none',
      '-S': 'none',
      '--smart-case': 'none',
      '-v': 'none',
      '--invert-match': 'none',
      '-w': 'none',
      '--word-regexp': 'none',
      '-x': 'none',
      '--line-regexp': 'none',
      '-c': 'none',
      '--count': 'none',
      '--count-matches': 'none',
      '-l': 'none',
      '--files-with-matches': 'none',
      '--files-without-match': 'none',
      '--files': 'none',
      '-m': 'number',
      '--max-count': 'number',
      '-o': 'none',
      '--only-matching': 'none',
      '-q': 'none',
      '--quiet': 'none',
      '-n': 'none',
      '--line-number': 'none',
      '-N': 'none',
      '--no-line-number': 'none',
      '-H': 'none',
      '--with-filename': 'none',
      '--no-filename': 'none',
      '-0': 'none',
      '--null': 'none',
      '--null-data': 'none',
      '-A': 'number',
      '--after-context': 'number',
      '-B': 'number',
      '--before-context': 'number',
      '-C': 'number',
      '--context': 'number',
      '--color': 'string',
      '--colors': 'string',
      '-p': 'none',
      '--pretty': 'none',
      '-g': 'string',
      '--glob': 'string',
      '--iglob': 'string',
      '-t': 'string',
      '--type': 'string',
      '-T': 'string',
      '--type-not': 'string',
      '--type-add': 'string',
      '--type-clear': 'string',
      '--type-list': 'none',
      '-u': 'none',
      '--unrestricted': 'none',
      '--hidden': 'none',
      '--no-ignore': 'none',
      '--no-ignore-vcs': 'none',
      '--no-ignore-parent': 'none',
      '-L': 'none',
      '--follow': 'none',
      '-j': 'number',
      '--threads': 'number',
      '--max-depth': 'number',
      '--maxdepth': 'number',
      '-d': 'number',
      '--max-filesize': 'string',
      '--sort': 'string',
      '--sortr': 'string',
      '--heading': 'none',
      '--no-heading': 'none',
      '--stats': 'none',
      '--trim': 'none',
      '--vimgrep': 'none',
      '--json': 'none',
      '--multiline': 'none',
      '-U': 'none',
      '--multiline-dotall': 'none',
      '--pcre2': 'none',
      '--no-pcre2-unicode': 'none',
      '--crlf': 'none',
      '--mmap': 'none',
      '--no-mmap': 'none',
      '--binary': 'none',
      '--no-binary': 'none',
      '--one-file-system': 'none',
      '--help': 'none',
      '--version': 'none',
      // SECURITY: --pre EXCLUDED (executes arbitrary preprocessor)
      // セキュリティ: --pre は除外（任意の前処理プログラムを実行するため）
    },
  },
  find: {
    safeFlags: {
      '-name': 'string',
      '-iname': 'string',
      '-path': 'string',
      '-ipath': 'string',
      '-type': 'string',
      '-maxdepth': 'number',
      '-mindepth': 'number',
      '-newer': 'string',
      '-size': 'string',
      '-mtime': 'string',
      '-atime': 'string',
      '-ctime': 'string',
      '-mmin': 'string',
      '-amin': 'string',
      '-cmin': 'string',
      '-user': 'string',
      '-group': 'string',
      '-perm': 'string',
      '-empty': 'none',
      '-not': 'none',
      '-and': 'none',
      '-or': 'none',
      '-print': 'none',
      '-print0': 'none',
      '-prune': 'none',
      '-follow': 'none',
      '-L': 'none',
      '-H': 'none',
      '-P': 'none',
      '-depth': 'none',
      '-mount': 'none',
      '-xdev': 'none',
      '-daystart': 'none',
      '-regex': 'string',
      '-iregex': 'string',
      '-regextype': 'string',
      '-wholename': 'string',
      '-iwholename': 'string',
      '-samefile': 'string',
      '-links': 'string',
      '-inum': 'string',
      '-readable': 'none',
      '-writable': 'none',
      '-executable': 'none',
    },
    // Block -exec, -execdir, -ok, -delete, -fprint, etc.
    // -exec, -execdir, -ok, -delete, -fprint などをブロックする
    // 【補足】find の「アクション」系の引数はコマンド実行やファイル削除・書き込みを伴うため。
    additionalIsDangerousCallback: (_rawCommand: string, args: string[]) => {
      const DANGEROUS_FIND_ARGS = new Set([
        '-exec',
        '-execdir',
        '-ok',
        '-okdir',
        '-delete',
        '-fprint',
        '-fprint0',
        '-fls',
        '-fprintf',
      ]);
      return args.some((a) => DANGEROUS_FIND_ARGS.has(a));
    },
  },
  sort: {
    safeFlags: {
      '-r': 'none',
      '--reverse': 'none',
      '-n': 'none',
      '--numeric-sort': 'none',
      '-f': 'none',
      '--ignore-case': 'none',
      '-u': 'none',
      '--unique': 'none',
      '-t': 'char',
      '--field-separator': 'char',
      '-k': 'string',
      '--key': 'string',
      '-s': 'none',
      '--stable': 'none',
      '-h': 'none',
      '--human-numeric-sort': 'none',
      '-M': 'none',
      '--month-sort': 'none',
      '-g': 'none',
      '--general-numeric-sort': 'none',
      '-V': 'none',
      '--version-sort': 'none',
      '-b': 'none',
      '--ignore-leading-blanks': 'none',
      '-d': 'none',
      '--dictionary-order': 'none',
      '-i': 'none',
      '--ignore-nonprinting': 'none',
      '-c': 'none',
      '--check': 'none',
      '-C': 'none',
      '--check=quiet': 'none',
      '-z': 'none',
      '--zero-terminated': 'none',
      '--parallel': 'number',
      '-S': 'string',
      '--buffer-size': 'string',
      '-T': 'string',
      '--temporary-directory': 'string',
    },
    // SECURITY: -o/--output writes to file — NOT in safeFlags
    // Additional callback not needed since -o not in safeFlags
    // セキュリティ: -o/--output はファイルに書き込むため safeFlags に含めない
    // -o が safeFlags に無いので、追加のコールバックは不要
  },
  tail: {
    safeFlags: {
      '-n': 'number',
      '--lines': 'number',
      '-c': 'number',
      '--bytes': 'number',
      '-q': 'none',
      '--quiet': 'none',
      '--silent': 'none',
      '-v': 'none',
      '--verbose': 'none',
      '--pid': 'number',
      '-z': 'none',
      '--zero-terminated': 'none',
    },
    // SECURITY: -f/-F/--follow NOT in safeFlags — they cause streaming/blocking
    // セキュリティ: -f/-F/--follow は safeFlags に含めない — 出力を流し続けて処理がブロックする（終わらない）ため
  },
  uniq: {
    safeFlags: {
      '-c': 'none',
      '--count': 'none',
      '-d': 'none',
      '--repeated': 'none',
      '-D': 'none',
      '--all-repeated': 'none',
      '-f': 'number',
      '--skip-fields': 'number',
      '-i': 'none',
      '--ignore-case': 'none',
      '-s': 'number',
      '--skip-chars': 'number',
      '-u': 'none',
      '--unique': 'none',
      '-w': 'number',
      '--check-chars': 'number',
      '-z': 'none',
      '--zero-terminated': 'none',
    },
    // SECURITY: uniq with 2 positional args writes to the second file
    // セキュリティ: uniq に位置引数を 2 つ渡すと、2 つ目のファイルに書き込む
    additionalIsDangerousCallback: (_rawCommand: string, args: string[]) => {
      // Count non-flag positional arguments
      // フラグ以外の位置引数を数える
      const positionals = args.filter((a) => !a.startsWith('-'));
      // uniq accepts at most 1 positional (input). 2nd positional is output file.
      // uniq の位置引数は 1 つ（入力）まで。2 つ目は出力ファイル。
      return positionals.length > 1;
    },
  },
  // ---- Migrated from regex fallback to structured configs ----
  // ---- 以前は正規表現のフォールバックで判定していたものを、構造化された設定に移行 ----
  // 【補足】構造化設定にすることで、フラグ検証とパス制約（shellPathConstraints.ts）のチェックが効くようになった。
  ls: {
    safeFlags: {
      '-l': 'none',
      '-a': 'none',
      '-A': 'none',
      '-h': 'none',
      '-R': 'none',
      '-r': 'none',
      '-t': 'none',
      '-S': 'none',
      '-1': 'none',
      '-d': 'none',
      '-i': 'none',
      '-s': 'none',
      '-F': 'none',
      '-p': 'none',
      '-G': 'none',
      '-g': 'none',
      '-o': 'none',
      '-n': 'none',
      '-Z': 'none',
      '--color': 'string',
      '--sort': 'string',
      '--time': 'string',
      '--group-directories-first': 'none',
      '--classify': 'none',
      '--no-group': 'none',
      '--human-readable': 'none',
      '--si': 'none',
      '--reverse': 'none',
      '--recursive': 'none',
      '--all': 'none',
      '--almost-all': 'none',
      '--directory': 'none',
      '--inode': 'none',
      '--size': 'none',
    },
  },
  cat: {
    safeFlags: {
      '-n': 'none',
      '--number': 'none',
      '-b': 'none',
      '--number-nonblank': 'none',
      '-s': 'none',
      '--squeeze-blank': 'none',
      '-v': 'none',
      '--show-nonprinting': 'none',
      '-E': 'none',
      '--show-ends': 'none',
      '-T': 'none',
      '--show-tabs': 'none',
      '-A': 'none',
      '--show-all': 'none',
      '-e': 'none',
      '-t': 'none',
    },
  },
  head: {
    safeFlags: {
      '-n': 'number',
      '--lines': 'number',
      '-c': 'number',
      '--bytes': 'number',
      '-q': 'none',
      '--quiet': 'none',
      '--silent': 'none',
      '-v': 'none',
      '--verbose': 'none',
      '-z': 'none',
      '--zero-terminated': 'none',
    },
  },
  wc: {
    safeFlags: {
      '-l': 'none',
      '--lines': 'none',
      '-w': 'none',
      '--words': 'none',
      '-c': 'none',
      '--bytes': 'none',
      '-m': 'none',
      '--chars': 'none',
      '-L': 'none',
      '--max-line-length': 'none',
    },
    // SECURITY: --files0-from is intentionally excluded. Its value is a list
    // file whose contents name additional files for wc to read, so validating
    // only the list file path cannot prove the resulting reads stay in-bounds.
    // セキュリティ: --files0-from は意図的に除外している。その値は「wc に読ませる追加ファイル名の一覧」を
    // 中身に持つリストファイルなので、リストファイル自体のパスを検証しても、実際に読まれるファイルが
    // 許可範囲内に収まることを証明できないため。
  },
  stat: {
    safeFlags: {
      '-f': 'string',
      '--file-system': 'none',
      '-L': 'none',
      '--dereference': 'none',
      '-t': 'none',
      '--terse': 'none',
      '--format': 'string',
      '-c': 'string',
      '--printf': 'string',
    },
  },
  file: {
    safeFlags: {
      '-b': 'none',
      '--brief': 'none',
      '-i': 'none',
      '--mime': 'none',
      '--mime-type': 'none',
      '--mime-encoding': 'none',
      '-L': 'none',
      '--dereference': 'none',
      '-z': 'none',
      '--uncompress': 'none',
      '-h': 'none',
      '--no-dereference': 'none',
      '-p': 'none',
      '--preserve-date': 'none',
      '-s': 'none',
      '--special-files': 'none',
      '-r': 'none',
      '--raw': 'none',
      '-0': 'none',
      '--print0': 'none',
      '--separator': 'string',
    },
  },
  du: {
    safeFlags: {
      '-s': 'none',
      '--summarize': 'none',
      '-h': 'none',
      '--human-readable': 'none',
      '-a': 'none',
      '--all': 'none',
      '-c': 'none',
      '--total': 'none',
      '-d': 'number',
      '--max-depth': 'number',
      '-k': 'none',
      '-m': 'none',
      '-b': 'none',
      '--bytes': 'none',
      '--si': 'none',
      '-L': 'none',
      '--dereference': 'none',
      '-l': 'none',
      '--count-links': 'none',
      '-x': 'none',
      '--one-file-system': 'none',
      '--apparent-size': 'none',
      '--time': 'none',
      '-0': 'none',
      '--null': 'none',
      '--exclude': 'string',
      '--block-size': 'string',
      '-t': 'string',
      '--threshold': 'string',
    },
  },
  cut: {
    safeFlags: {
      '-d': 'char',
      '--delimiter': 'char',
      '-f': 'string',
      '--fields': 'string',
      '-c': 'string',
      '--characters': 'string',
      '-b': 'string',
      '--bytes': 'string',
      '-s': 'none',
      '--only-delimited': 'none',
      '--complement': 'none',
      '-z': 'none',
      '--zero-terminated': 'none',
      '--output-delimiter': 'string',
    },
  },
  diff: {
    safeFlags: {
      '-u': 'none',
      '--unified': 'none',
      '-c': 'none',
      '--context': 'none',
      '-r': 'none',
      '--recursive': 'none',
      '-q': 'none',
      '--brief': 'none',
      '-s': 'none',
      '--report-identical-files': 'none',
      '-y': 'none',
      '--side-by-side': 'none',
      '-i': 'none',
      '--ignore-case': 'none',
      '-w': 'none',
      '--ignore-all-space': 'none',
      '-b': 'none',
      '--ignore-space-change': 'none',
      '-B': 'none',
      '--ignore-blank-lines': 'none',
      '-N': 'none',
      '--new-file': 'none',
      '-a': 'none',
      '--text': 'none',
      '--color': 'string',
      '-U': 'number',
      '--from-file': 'string',
      '--to-file': 'string',
      '-X': 'string',
      '--exclude-from': 'string',
      '--exclude': 'string',
      '-x': 'string',
      '--tabsize': 'number',
      '-W': 'number',
      '--width': 'number',
      '--label': 'string',
      '-p': 'none',
      '--show-c-function': 'none',
      '-t': 'none',
      '--expand-tabs': 'none',
      '--suppress-common-lines': 'none',
      '-E': 'none',
      '--ignore-tab-expansion': 'none',
      '-Z': 'none',
      '--ignore-trailing-space': 'none',
    },
  },
  realpath: {
    safeFlags: {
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
  },
  readlink: {
    safeFlags: {
      '-f': 'none',
      '--canonicalize': 'none',
      '-e': 'none',
      '--canonicalize-existing': 'none',
      '-m': 'none',
      '--canonicalize-missing': 'none',
      '-n': 'none',
      '--no-newline': 'none',
      '-z': 'none',
      '--zero': 'none',
      '-v': 'none',
      '--verbose': 'none',
      '-q': 'none',
      '--quiet': 'none',
    },
  },
  sha256sum: {
    safeFlags: { ...CHECKSUM_SAFE_FLAGS },
  },
  sha1sum: {
    safeFlags: { ...CHECKSUM_SAFE_FLAGS },
  },
  md5sum: {
    safeFlags: { ...CHECKSUM_SAFE_FLAGS },
  },
  tree: {
    safeFlags: {
      '-a': 'none',
      '-d': 'none',
      '-f': 'none',
      '-i': 'none',
      '-l': 'none',
      '-q': 'none',
      '-N': 'none',
      '-p': 'none',
      '-u': 'none',
      '-g': 'none',
      '-s': 'none',
      '-h': 'none',
      '-D': 'none',
      '--inodes': 'none',
      '--device': 'none',
      '-F': 'none',
      '--dirsfirst': 'none',
      '--noreport': 'none',
      '-C': 'none',
      '--charset': 'string',
      '-L': 'number',
      '--filelimit': 'number',
      '-P': 'string',
      '-I': 'string',
      '--matchdirs': 'none',
      '--prune': 'none',
      '-n': 'none',
      '-J': 'none',
      '-X': 'none',
      '-H': 'string',
      '--timefmt': 'string',
      '-r': 'none',
      '-t': 'none',
      '-v': 'none',
      '-U': 'none',
      '--du': 'none',
      '--si': 'none',
      '--sort': 'string',
      '-x': 'none',
    },
    // SECURITY: -o/--output writes to file, --fromfile reads arbitrary listing
    // セキュリティ: -o/--output はファイルに書き込み、--fromfile は任意の一覧ファイルを読むため拒否する
    additionalIsDangerousCallback: (_rawCommand: string, args: string[]) =>
      args.some(
        (a) =>
          a === '-o' ||
          a === '--output' ||
          a === '--fromfile' ||
          a.startsWith('--output='),
      ),
  },
  // ---- Phase 4B: process/system viewing commands ----
  // ---- フェーズ 4B: プロセス・システム情報の閲覧コマンド ----
  groups: {
    safeFlags: {
      '--help': 'none',
      '--version': 'none',
    },
    additionalIsDangerousCallback: (_rawCommand: string, args: string[]) => {
      const positionals = extractNonFlagArgs(args);
      return positionals.some((arg) => !SAFE_ACCOUNT_NAME_PATTERN.test(arg));
    },
  },
  arch: {
    safeFlags: {
      '--help': 'none',
      '--version': 'none',
    },
    // On macOS, `arch -x86_64 command` executes a command under another
    // architecture. Keep this to metadata-only forms.
    // macOS では `arch -x86_64 command` が別アーキテクチャでコマンドを実行する。
    // そのためメタ情報を表示するだけの形（--help / --version）に限定する。
    additionalIsDangerousCallback: (_rawCommand: string, args: string[]) =>
      extractNonFlagArgs(args).length > 0,
  },
  locale: {
    safeFlags: {
      '-a': 'none',
      '--all-locales': 'none',
      '-m': 'none',
      '--charmaps': 'none',
      '-c': 'none',
      '--category-name': 'none',
      '-k': 'none',
      '--keyword-name': 'none',
      '--help': 'none',
      '--version': 'none',
    },
    additionalIsDangerousCallback: (_rawCommand: string, args: string[]) => {
      const positionals = extractNonFlagArgs(args);
      return positionals.some(
        (arg) =>
          !SAFE_LOCALE_CATEGORY_PATTERN.test(arg) &&
          !SAFE_LOCALE_POSITIONALS.has(arg),
      );
    },
  },
  tty: {
    safeFlags: {
      '-s': 'none',
      '--silent': 'none',
      '--quiet': 'none',
      '--help': 'none',
      '--version': 'none',
    },
    additionalIsDangerousCallback: (_rawCommand: string, args: string[]) =>
      extractNonFlagArgs(args).length > 0,
  },
  df: {
    safeFlags: {
      '-a': 'none',
      '--all': 'none',
      '-h': 'none',
      '--human-readable': 'none',
      '-H': 'none',
      '--si': 'none',
      '-k': 'none',
      '-m': 'none',
      '-P': 'none',
      '--portability': 'none',
      '-T': 'none',
      '--print-type': 'none',
      '-i': 'none',
      '--inodes': 'none',
      '-l': 'none',
      '--local': 'none',
      '--total': 'none',
      '-B': 'string',
      '--block-size': 'string',
      '-t': 'string',
      '--type': 'string',
      '-x': 'string',
      '--exclude-type': 'string',
    },
    // Keep df path-free for now: positional paths may disclose mounts for
    // arbitrary filesystem locations and should go through explicit approval.
    // 当面 df ではパス指定を許可しない: 位置引数のパスは任意のファイルシステムの
    // マウント情報を漏らしうるので、明示的な承認を通すべきである。
    additionalIsDangerousCallback: (_rawCommand: string, args: string[]) =>
      extractNonFlagArgs(args, DF_FLAGS_WITH_VALUES).length > 0,
  },
  free: {
    safeFlags: {
      '-b': 'none',
      '--bytes': 'none',
      '-k': 'none',
      '--kibi': 'none',
      '--kilo': 'none',
      '-m': 'none',
      '--mebi': 'none',
      '--mega': 'none',
      '-g': 'none',
      '--gibi': 'none',
      '--giga': 'none',
      '-h': 'none',
      '--human': 'none',
      '--si': 'none',
      '-t': 'none',
      '--total': 'none',
      '-w': 'none',
      '--wide': 'none',
    },
    // SECURITY: -s/--seconds and -c/--count are intentionally excluded because
    // they can turn a simple query into repeated output.
    // セキュリティ: -s/--seconds と -c/--count は意図的に除外している。
    // 単純な問い合わせを、繰り返し出力し続けるコマンドに変えてしまうため。
  },
  ps: {
    safeFlags: {
      '-e': 'none',
      '-f': 'none',
      '-l': 'none',
      '-u': 'string',
      '-p': 'string',
      '-o': 'string',
      '--format': 'string',
      '--sort': 'string',
      '--no-headers': 'none',
      '--headers': 'none',
      '-w': 'none',
      '--wide': 'none',
      '-H': 'none',
      '--forest': 'none',
      '-L': 'none',
      '-T': 'none',
      '--pid': 'string',
      '--ppid': 'string',
    },
    // SECURITY: 'e' in BSD-style positional args exposes environment variables
    // セキュリティ: BSD 形式の位置引数に含まれる 'e' は環境変数を表示してしまう
    // 【補足】例: `ps aux` は OK だが `ps eww` / `ps auxe` は他プロセスの環境変数（API キー等）を表示しうる。
    additionalIsDangerousCallback: (_rawCommand: string, args: string[]) => {
      for (const a of args) {
        if (a.startsWith('-')) continue;
        // BSD-style positional containing 'e' → leaks env vars
        // 'e' を含む BSD 形式の位置引数 → 環境変数が漏れる
        if (a.includes('e')) return true;
      }
      return false;
    },
  },
  pgrep: {
    safeFlags: {
      '-f': 'none',
      '--full': 'none',
      '-l': 'none',
      '--list-name': 'none',
      '-a': 'none',
      '--list-full': 'none',
      '-i': 'none',
      '--ignore-case': 'none',
      '-x': 'none',
      '--exact': 'none',
      '-c': 'none',
      '--count': 'none',
      '-d': 'string',
      '--delimiter': 'string',
      '-n': 'none',
      '--newest': 'none',
      '-o': 'none',
      '--oldest': 'none',
      '-u': 'string',
      '--euid': 'string',
      '-U': 'string',
      '--uid': 'string',
      '-t': 'string',
      '--terminal': 'string',
      '-P': 'string',
      '--parent': 'string',
      '-v': 'none',
      '--inverse': 'none',
    },
  },
  date: {
    safeFlags: {
      '-u': 'none',
      '--utc': 'none',
      '--universal': 'none',
      '-I': 'string',
      '--iso-8601': 'string',
      '-R': 'none',
      '--rfc-email': 'none',
      '--rfc-2822': 'none',
      '-r': 'string',
      '--reference': 'string',
      '-d': 'string',
      '--date': 'string',
      '+%': 'none',
    },
    // date with no write flags is inherently safe — just reject --set
    // 書き込みフラグの無い date は本質的に安全 — --set（-s。システム時刻の変更）だけを拒否する
    additionalIsDangerousCallback: (_rawCommand: string, args: string[]) =>
      args.some((a) => a === '-s' || a === '--set' || a.startsWith('--set=')),
  },
  hostname: {
    safeFlags: {
      '-s': 'none',
      '--short': 'none',
      '-f': 'none',
      '--fqdn': 'none',
      '--long': 'none',
      '-d': 'none',
      '--domain': 'none',
      '-i': 'none',
      '--ip-address': 'none',
      '-I': 'none',
      '--all-ip-addresses': 'none',
      '-A': 'none',
      '--all-fqdns': 'none',
    },
    // Reject bare positional (sets hostname)
    // 素の位置引数は拒否する（ホスト名を設定してしまうため）
    additionalIsDangerousCallback: (_rawCommand: string, args: string[]) => {
      const positionals = args.filter((a) => !a.startsWith('-'));
      return positionals.length > 0;
    },
  },
  uptime: {
    safeFlags: {
      '-p': 'none',
      '--pretty': 'none',
      '-s': 'none',
      '--since': 'none',
    },
  },
  tput: {
    safeFlags: {},
    additionalIsDangerousCallback: (_rawCommand: string, args: string[]) => {
      const positionals = extractNonFlagArgs(args);
      return (
        positionals.length !== 1 || !TPUT_SAFE_CAPABILITIES.has(positionals[0])
      );
    },
  },
  man: {
    safeFlags: {
      '-w': 'none',
      '--where': 'none',
    },
    // Only allow path lookup forms. Rendering a page can invoke a pager from
    // PAGER/MANPAGER, so plain `man ls` is left to normal approval.
    // パスを調べるだけの形（-w / --where）に限定する。ページを表示すると PAGER/MANPAGER の
    // ページャーが起動されうるので、素の `man ls` は通常の承認フローに任せる。
    // 【補足】許可される形: `man -w ls`、`man -w 1 ls`（セクション指定 + トピック）。
    additionalIsDangerousCallback: (_rawCommand: string, args: string[]) => {
      if (hasBooleanFlagWithInlineValue(args, WHERE_BOOLEAN_FLAGS)) {
        return true;
      }
      if (!hasFlag(args, WHERE_FLAGS)) return true;
      const positionals = extractNonFlagArgs(args);
      if (positionals.length === 1) return !hasSafeTopic(positionals[0]);
      if (positionals.length === 2) {
        return (
          !SAFE_MAN_SECTION_PATTERN.test(positionals[0]) ||
          !hasSafeTopic(positionals[1])
        );
      }
      return true;
    },
  },
  info: {
    safeFlags: {
      '--where': 'none',
      '-w': 'none',
      '--version': 'none',
    },
    // Keep to metadata-only forms. `info TOPIC` can open the interactive info
    // reader; --where/--version are simple local queries.
    // メタ情報を返すだけの形に限定する。`info TOPIC` は対話的な info リーダーを開きうる。
    // --where/--version は単純なローカル問い合わせ。
    additionalIsDangerousCallback: (_rawCommand: string, args: string[]) => {
      if (hasBooleanFlagWithInlineValue(args, WHERE_BOOLEAN_FLAGS)) {
        return true;
      }
      const positionals = extractNonFlagArgs(args);
      if (hasFlag(args, VERSION_FLAGS)) {
        return positionals.length > 0;
      }
      if (!hasFlag(args, WHERE_FLAGS)) return true;
      return positionals.length !== 1 || !hasSafeTopic(positionals[0]);
    },
  },
  help: {
    safeFlags: {
      '-d': 'none',
      '-m': 'none',
      '-s': 'none',
    },
    additionalIsDangerousCallback: (_rawCommand: string, args: string[]) => {
      const positionals = extractNonFlagArgs(args);
      return (
        positionals.length > 1 ||
        (positionals.length === 1 && !/^[a-zA-Z0-9_:-]+$/.test(positionals[0]))
      );
    },
  },
  // ---- Phase 4C: fd / fdfind ----
  // ---- フェーズ 4C: fd / fdfind ----
  fd: FD_SPEC,
  fdfind: FD_SPEC,
  // ---- Phase 4D: sed read-only subset ----
  // ---- フェーズ 4D: sed の読み取り専用サブセット ----
  sed: {
    safeFlags: {
      '-n': 'none',
      '--quiet': 'none',
      '--silent': 'none',
      '-e': 'string',
      '--expression': 'string',
      '-f': 'string',
      '--file': 'string',
      '-E': 'none',
      '-r': 'none',
      '--regexp-extended': 'none',
      '--posix': 'none',
      '-l': 'number',
      '--line-length': 'number',
      '-u': 'none',
      '--unbuffered': 'none',
      '-z': 'none',
      '--null-data': 'none',
      '--debug': 'none',
      '--follow-symlinks': 'none',
      '-s': 'none',
      '--separate': 'none',
    },
    // SECURITY: -i/--in-place writes files; sed script commands w/e/r/R/W can
    // write files, execute commands, or read arbitrary files.
    // セキュリティ: -i/--in-place はファイルを書き換える。sed スクリプト内の w/e/r/R/W コマンドは
    // ファイル書き込み・コマンド実行・任意ファイルの読み込みを行いうる。
    // 【補足】処理手順: (1) -i 系フラグを拒否 → (2) 引数からスクリプト部分を収集 → (3) hasDangerousSedCommand() で中身を検査。
    additionalIsDangerousCallback: (_rawCommand: string, args: string[]) => {
      // Block -i/--in-place (in-place editing)
      // -i/--in-place（ファイルのその場編集）をブロックする
      // 【補足】`-i.bak` のような接尾辞付きもあるため startsWith('-i') でも判定する。
      for (const a of args) {
        if (
          a === '-i' ||
          a === '--in-place' ||
          a.startsWith('-i') ||
          a.startsWith('--in-place=')
        ) {
          return true;
        }
      }
      // Collect sed script expressions from args.
      // Scripts can come from: -e 'script', --expression='script', or bare positional.
      // 引数から sed スクリプトの式を集める。
      // スクリプトの指定元: -e 'script'、--expression='script'、または素の位置引数。
      const scripts: string[] = [];
      let skipNext = false;
      let foundScript = false;
      for (let i = 0; i < args.length; i++) {
        if (skipNext) {
          skipNext = false;
          continue;
        }
        const a = args[i];
        if (a === '-e' || a === '--expression') {
          if (i + 1 < args.length) {
            scripts.push(args[i + 1]);
            foundScript = true;
          }
          skipNext = true;
          continue;
        }
        if (a.startsWith('--expression=')) {
          scripts.push(a.slice('--expression='.length));
          foundScript = true;
          continue;
        }
        // -f/--file takes a script file path — skip it
        // -f/--file はスクリプトファイルのパスを取る — その中身はここでは検査せず読み飛ばす
        // 【補足】foundScript を true にして、後続の位置引数を「スクリプト」ではなく入力ファイルとして扱わせる。
        if (a === '-f' || a === '--file') {
          foundScript = true;
          skipNext = true;
          continue;
        }
        if (a.startsWith('--file=')) {
          foundScript = true;
          continue;
        }
        // Skip known flags that take values
        // 値を取る既知のフラグは、その値ごと読み飛ばす
        if (a === '-l' || a === '--line-length') {
          skipNext = true;
          continue;
        }
        if (a.startsWith('-') && a !== '--') continue;
        // First non-flag, non-consumed positional is the script if no -e/-f was found
        // -e/-f が無かった場合、最初の「フラグでも値でもない」位置引数がスクリプト
        if (!foundScript) {
          scripts.push(a);
          foundScript = true;
          continue;
        }
        // Remaining positionals are input files — don't check here
        // 残りの位置引数は入力ファイル — ここでは検査しない（パスの検査は shellPathConstraints.ts 側）
      }
      // Check scripts for dangerous sed commands
      // 集めたスクリプトに危険な sed コマンドがないか確認する
      return scripts.some(hasDangerousSedCommand);
    },
  },
  // ---- Phase 4E: jq read-only subset ----
  // ---- フェーズ 4E: jq の読み取り専用サブセット ----
  jq: {
    safeFlags: {
      '-c': 'none',
      '--compact-output': 'none',
      '-r': 'none',
      '--raw-output': 'none',
      '--raw-output0': 'none',
      '-R': 'none',
      '--raw-input': 'none',
      '-S': 'none',
      '--sort-keys': 'none',
      '-e': 'none',
      '--exit-status': 'none',
      '-s': 'none',
      '--slurp': 'none',
      '-n': 'none',
      '--null-input': 'none',
      '-j': 'none',
      '--join-output': 'none',
      '-a': 'none',
      '--ascii-output': 'none',
      '--tab': 'none',
      '--indent': 'number',
      '--arg': 'string',
      '--argjson': 'string',
      '--args': 'none',
      '--jsonargs': 'none',
      '--color-output': 'none',
      '-C': 'none',
      '--monochrome-output': 'none',
      '-M': 'none',
    },
    // SECURITY: Block flags that read arbitrary files or execute code
    // -f/--from-file, --rawfile, --slurpfile, -L, --run-tests
    // Also block filter expressions that access environment variables
    // セキュリティ: 任意のファイルを読む、またはコードを実行するフラグをブロックする
    // -f/--from-file, --rawfile, --slurpfile, -L, --run-tests
    // さらに、環境変数にアクセスするフィルター式もブロックする
    // 【補足】`jq -n 'env.OPENAI_API_KEY'` のように、秘密情報を環境変数から読み出せてしまうため。
    additionalIsDangerousCallback: (_rawCommand: string, args: string[]) => {
      for (const a of args) {
        if (
          a === '-f' ||
          a === '--from-file' ||
          a.startsWith('--from-file=') ||
          a === '--rawfile' ||
          a === '--slurpfile' ||
          a === '-L' ||
          a.startsWith('-L') ||
          a === '--library-path' ||
          a.startsWith('--library-path=') ||
          a === '--run-tests' ||
          a.startsWith('--run-tests=')
        ) {
          return true;
        }
      }
      // Collect the jq filter expression to check for env access.
      // Filter is the first positional (non-flag) arg.
      // 環境変数アクセスを調べるため、jq のフィルター式を取り出す。
      // フィルターは最初の位置引数（フラグ以外）。
      let filter: string | null = null;
      let skipNext = false;
      for (let i = 0; i < args.length; i++) {
        if (skipNext) {
          skipNext = false;
          continue;
        }
        const a = args[i];
        if (a === '--') break;
        if (a.startsWith('--') && a.includes('=')) continue;
        if (a.startsWith('-') && a.length > 1) {
          if (JQ_FLAGS_WITH_VALUE.has(a)) {
            // --arg and --argjson take TWO arguments (name, value)
            // --arg と --argjson は引数を 2 つ取る（名前と値）
            if (a === '--arg' || a === '--argjson') {
              i += 2;
            } else {
              skipNext = true;
            }
            continue;
          }
          continue;
        }
        // First non-flag is the filter
        // 最初のフラグ以外の引数がフィルター
        filter = a;
        break;
      }
      // Block filter expressions that access environment variables
      // 環境変数にアクセスするフィルター式（env / $ENV）をブロックする
      if (filter && (/\benv\b/.test(filter) || /\$ENV\b/.test(filter))) {
        return true;
      }
      return false;
    },
  },
};

// ============================================================================
// Combined command allowlist with pre-built lookup index
// ============================================================================
// （許可リストの統合と、事前構築した検索インデックス）

export const COMMAND_ALLOWLIST: Record<string, CommandReadOnlySpec> = {
  ...GIT_READ_ONLY_COMMANDS,
  ...SIMPLE_READ_ONLY_COMMANDS,
};

/**
 * Pre-built index for O(1) lookup by first token.
 * Maps first word → list of {keyTokens, config} sorted longest-first.
 *
 * 日本語
 * 先頭トークンで O(1) 検索するための事前構築インデックス。
 * 先頭の単語 → {keyTokens, config} のリスト（長いキーから順に並べたもの）への対応表。
 * 【補足】例: 'git' → [{keyTokens: ['git','stash','list']}, ..., {keyTokens: ['git','diff']}, ...]。
 * 長い順に試すことで、`git stash list` が `git stash`（未登録）などより先に正しく一致する。
 * `(() => { ... })()` は即時実行関数（IIFE）で、モジュール読み込み時に一度だけ構築する（Java の static 初期化ブロック相当）。
 */
export const ALLOWLIST_INDEX: Map<
  string,
  Array<{ keyTokens: string[]; config: CommandReadOnlySpec }>
> = (() => {
  const index = new Map<
    string,
    Array<{ keyTokens: string[]; config: CommandReadOnlySpec }>
  >();
  for (const [key, config] of Object.entries(COMMAND_ALLOWLIST)) {
    const keyTokens = key.split(' ');
    const firstWord = keyTokens[0];
    if (!index.has(firstWord)) {
      index.set(firstWord, []);
    }
    index.get(firstWord)!.push({ keyTokens, config });
  }
  // Sort each group by key length descending so longer matches are tried first
  // 各グループをキーのトークン数の降順に並べ、長い一致から先に試されるようにする
  for (const group of index.values()) {
    group.sort((a, b) => b.keyTokens.length - a.keyTokens.length);
  }
  return index;
})();

// ============================================================================
// Simple read-only regex patterns
// ============================================================================
// （単純な正規表現による読み取り専用判定）

/**
 * Commands validated via simple regex patterns.
 *
 * Only used for commands that either:
 * 1. Take no arguments (exact match): pwd, whoami
 * 2. Are pure string manipulation (no file I/O): basename, dirname
 * 3. Are simple system info: uname, id
 * 4. Are exact version checks: node -v, python --version
 * 5. Don't have complex flag semantics worth structured validation: which, type, tr, column, seq
 *
 * All commands that read files from user-specified paths have been migrated
 * to SIMPLE_READ_ONLY_COMMANDS for proper flag validation and path constraints.
 *
 * 日本語
 * 単純な正規表現パターンで検証するコマンド。
 *
 * 次のいずれかに当てはまるコマンドにだけ使う:
 * 1. 引数を取らない（完全一致）: pwd, whoami
 * 2. 純粋な文字列操作（ファイル入出力なし）: basename, dirname
 * 3. 単純なシステム情報: uname, id
 * 4. 完全一致のバージョン確認: node -v, python --version
 * 5. 構造化検証に値するほど複雑なフラグの意味を持たない: which, type, tr, column, seq
 *
 * ユーザー指定のパスからファイルを読むコマンドはすべて、適切なフラグ検証とパス制約のために
 * SIMPLE_READ_ONLY_COMMANDS へ移行済み。
 * 【補足】多くのパターンにある `[^<>()$`|{}&;\n\r]*` は「リダイレクト・置換・パイプ・連結・改行などの
 * シェル特殊文字を含まない引数」だけを許す、という意味。shellCommandValidation.ts から順に照合される。
 */
export const SIMPLE_READONLY_REGEXES: Array<{
  pattern: RegExp;
  description: string;
}> = [
  // Exact-match commands (no args)
  // 完全一致のコマンド（引数なし）
  { pattern: /^pwd$/, description: 'pwd' },
  { pattern: /^whoami$/, description: 'whoami' },
  // Waiting has no filesystem effects; reject flags and non-duration arguments.
  // 待機はファイルシステムに影響しない。フラグや、時間指定以外の引数は拒否する。
  {
    pattern: /^sleep(?:\s+(?:\d+(?:\.\d*)?|\.\d+)[smhd]?)+$/,
    description: 'sleep',
  },

  // Commands that don't read user-specified file paths
  // ユーザー指定のファイルパスを読まないコマンド
  {
    pattern: /^which(?:\s+[^<>()$`|{}&;\n\r]*)?$/,
    description: 'which (read-only)',
  },
  {
    pattern: /^type(?:\s+[^<>()$`|{}&;\n\r]*)?$/,
    description: 'type (read-only)',
  },

  // System info commands (no file path args)
  // システム情報のコマンド（ファイルパス引数なし）
  {
    pattern: /^uname(?:\s+[^<>()$`|{}&;\n\r]*)?$/,
    description: 'uname (read-only)',
  },
  {
    pattern: /^id(?:\s+[^<>()$`|{}&;\n\r]*)?$/,
    description: 'id (read-only)',
  },
  // Pure string manipulation (no file I/O, arg is a string not a path)
  // 純粋な文字列操作（ファイル入出力なし。引数はパスではなく文字列として扱われる）
  {
    pattern: /^basename(?:\s+[^<>()$`|{}&;\n\r]*)?$/,
    description: 'basename',
  },
  {
    pattern: /^dirname(?:\s+[^<>()$`|{}&;\n\r]*)?$/,
    description: 'dirname',
  },

  // Simple text processing (output to stdout only, low-risk flag sets)
  // 単純なテキスト処理（出力は標準出力のみ。フラグも低リスクなものだけ）
  {
    pattern: /^tr(?:\s+[^<>()$`|{}&;\n\r]*)?$/,
    description: 'tr (read-only)',
  },
  {
    pattern: /^column(?:\s+[^<>()$`|{}&;\n\r]*)?$/,
    description: 'column (read-only)',
  },
  {
    pattern: /^seq(?:\s+[^<>()$`|{}&;\n\r]*)?$/,
    description: 'seq (read-only)',
  },

  // Version checking - exact match only for security
  // バージョン確認 — 安全のため完全一致のみ
  { pattern: /^node -v$/, description: 'node -v' },
  { pattern: /^node --version$/, description: 'node --version' },
  { pattern: /^python --version$/, description: 'python --version' },
  { pattern: /^python3 --version$/, description: 'python3 --version' },
];
