/**
 * @license
 * Copyright 2025 Qwen
 * SPDX-License-Identifier: Apache-2.0
 */

/**
 * @deprecated Use `isShellCommandReadOnlyAST` from `./shellAstParser.js` instead.
 * This module uses regex + shell-quote for command parsing and has known edge-case
 * limitations. The AST-based replacement provides accurate parsing via tree-sitter-bash.
 *
 * 日本語
 * 非推奨: 代わりに `./shellAstParser.js` の `isShellCommandReadOnlyAST` を使うこと。
 * このモジュールは正規表現と shell-quote でコマンドを解析しており、既知の境界ケースの制約がある。
 * AST ベースの後継実装は tree-sitter-bash による正確な構文解析を行う。
 */

// 【補足】このファイルの役割: シェルコマンド文字列が「読み取り専用（ファイルや状態を変更しない）」かを
// 正規表現 + shell-quote ライブラリで同期的に判定する旧来のチェッカー。
// 非推奨だが現在も次の場所から呼ばれている:
//   - packages/core/src/core/coreToolScheduler.ts: ツール呼び出しの並列実行可否の判定（同期処理が必要なため）
//   - packages/core/src/utils/shell-utils.ts の isCommandNeedsPermission(): 権限確認の要否
//   - packages/core/src/utils/shellAstParser.ts: WASM パーサーが使えないときのフォールバック
// 方針は「許可リスト（allowlist）方式 + 判定できないものは false（fail-closed）」。
// 誤って書き込みコマンドを読み取り専用と判定すると、ユーザー確認なしで実行されてしまうため、
// 疑わしいものはすべて false を返す設計になっている。

import { parse } from 'shell-quote';
import {
  detectCommandSubstitution,
  splitCommands,
  stripShellWrapper,
} from './shell-utils.js';
import {
  classifyAwkCommandSafety,
  classifySedCommandSafety,
  hasShellBraceExpansion,
} from './shell-safety-rules.js';

// 【補足】読み取り専用とみなすコマンド名（先頭トークン）の許可リスト。
// ここに無いコマンドはすべて「読み取り専用ではない」と判定される。
// find / sed / awk / git は引数次第で書き込みが起こり得るため、後段で個別に追加検査する。
const READ_ONLY_ROOT_COMMANDS = new Set([
  'awk',
  'basename',
  'cat',
  'cd',
  'column',
  'cut',
  'df',
  'dirname',
  'du',
  'echo',
  'find',
  'git',
  'grep',
  'head',
  'ls',
  'printenv',
  'ps',
  'pwd',
  'sed',
  'stat',
  'tail',
  'wc',
  'which',
  'where',
  'whoami',
]);

// 【補足】find のうちファイル削除（-delete）や任意コマンド実行（-exec 等）を行うフラグ。
const BLOCKED_FIND_FLAGS = new Set([
  '-delete',
  '-exec',
  '-execdir',
  '-ok',
  '-okdir',
]);

// 【補足】結果をファイルへ書き出す find のアクション（-fprint0 なども前方一致で拒否する）。
const BLOCKED_FIND_PREFIXES = ['-fls', '-fprint', '-fprintf'];

// 【補足】読み取り専用として許可する git サブコマンド。remote / branch は引数でさらに絞り込む。
const READ_ONLY_GIT_SUBCOMMANDS = new Set([
  'blame',
  'branch',
  'cat-file',
  'diff',
  'grep',
  'log',
  'ls-files',
  'remote',
  'rev-parse',
  'show',
  'status',
  'describe',
]);

// 【補足】`git remote` のうちリポジトリ設定を書き換える操作。
const BLOCKED_GIT_REMOTE_ACTIONS = new Set([
  'add',
  'remove',
  'rm',
  'rename',
  'set-branches',
  'set-head',
  'set-url',
  'prune',
  'update',
]);
// 【補足】外部プログラム（diff ドライバ、textconv フィルタ、署名検証の gpg、ページャー等）を起動し得る
// git オプション。`%G?` などの書式指定子は署名検証のため gpg を呼ぶので同様に拒否する。
// 外部プログラムは .git/config 経由で任意コマンドになり得るため、読み取り系でも危険とみなす。
const GIT_EXTERNAL_HELPER_OPTION =
  /(?:^--(?:ext-diff|filters|show-signature|textconv|open-files-in-pager)(?:=|$)|%G[?GKFPST])/;

// 【補足】sed で許可するオプション（-n, -E, -r, -s, -u, -z, --quiet, --silent）のみを列挙。
const SAFE_SED_OPTION = /^(?:-[nErsuz]|--(?:quiet|silent))$/;

// 【補足】`FOO=bar cmd` のような先頭の環境変数代入トークンを検出する正規表現。
const ENV_ASSIGNMENT_REGEX = /^[A-Za-z_][A-Za-z0-9_]*=/;
// 【補足】不正な位置にある制御演算子（`&&`, `||`, `|`, `;`, `&` など）を検出する正規表現。
// 例: 先頭や `(` 直後の演算子、演算子の連続、末尾のパイプ/&&/||。
// isShellCommandReadOnly() の冒頭でこれにマッチしたら拒否する（【推測】構文的におかしいコマンドは
// splitCommands() の分割結果が信用できないため）。
const MALFORMED_CONTROL_OPERATOR =
  /(?:^|[({])\s*(?:&&|\|\||\|&|[|;&])|(?:&&|\|\||\|&|[|;&])\s+(?:&&|\|\||\|&|[|;&])|(?!(?:&&|\|\||\|&))[|;&]{2}|[|;&]{3,}|(?:\|&?|&&|\|\|)\s*[)}]*\s*$/;

// 【補足】引用符（' と "）とバックスラッシュエスケープを追跡しながら 1 文字ずつ走査し、
// 引用符の外に `>` があれば書き込みリダイレクト（`>`, `>>`, `2>` など）とみなして true を返す。
// `echo "a > b"` のように引用符内の `>` は対象外。
function containsWriteRedirection(command: string): boolean {
  let inSingleQuotes = false;
  let inDoubleQuotes = false;
  let escapeNext = false;

  for (const char of command) {
    if (escapeNext) {
      escapeNext = false;
      continue;
    }

    if (char === '\\' && !inSingleQuotes) {
      escapeNext = true;
      continue;
    }

    if (char === "'" && !inDoubleQuotes) {
      inSingleQuotes = !inSingleQuotes;
      continue;
    }

    if (char === '"' && !inSingleQuotes) {
      inDoubleQuotes = !inDoubleQuotes;
      continue;
    }

    if (!inSingleQuotes && !inDoubleQuotes && char === '>') {
      return true;
    }
  }

  return false;
}

// 【補足】shell-quote の parse() でトークン列に分解する。
// 第 2 引数のコールバックで `$VAR` 展開を `\0VAR` という目印付き文字列に置き換え、
// グロブ（`*.ts` など）も `\0` 付きで残す。`\0` を含むトークンは「実行時に値が変わる不確定な引数」
// として、後段（evaluateShellSegment）で find/sed/awk/git の場合に拒否判定に使われる。
// 演算子オブジェクト（パイプ等）はここでは捨てる（分割は splitCommands() 済みのため）。
function normalizeTokens(segment: string): string[] {
  const parsed = parse(segment, (key) => `\0${key}`);
  const tokens: string[] = [];
  for (const token of parsed) {
    if (typeof token === 'string') {
      tokens.push(token);
    } else if ('op' in token && token.op === 'glob') {
      tokens.push(`\0${token.pattern}`);
    }
  }
  return tokens;
}

// 【補足】先頭の `KEY=value` 代入トークンを読み飛ばし、実際のコマンド名（root）と残り引数を返す。
// 代入だけで終わる場合（例: `FOO=1`）は root が undefined になる。
function skipEnvironmentAssignments(tokens: string[]): {
  root?: string;
  args: string[];
} {
  let index = 0;
  while (index < tokens.length && ENV_ASSIGNMENT_REGEX.test(tokens[index]!)) {
    index++;
  }

  if (index >= tokens.length) {
    return { args: [] };
  }

  return {
    root: tokens[index],
    args: tokens.slice(index + 1),
  };
}

// 【補足】find の引数を検査する。`const [, ...rest] = tokens` は先頭（コマンド名）を捨てる分割代入。
// 末尾が `-` で始まるトークン（値の欠けたオプション）は解釈が曖昧なので拒否する。
// 大文字小文字を無視して危険フラグと比較する（安全側に倒すため）。
function evaluateFindCommand(tokens: string[]): boolean {
  const [, ...rest] = tokens;
  if (rest.at(-1)?.startsWith('-')) return false;
  for (const token of rest) {
    const lower = token.toLowerCase();
    if (BLOCKED_FIND_FLAGS.has(lower)) {
      return false;
    }
    if (BLOCKED_FIND_PREFIXES.some((prefix) => lower.startsWith(prefix))) {
      return false;
    }
  }
  return true;
}

// 【補足】sed の判定。インプレース編集（-i / -I / --in-place）、スクリプトファイル指定（-f / --file）、
// および SAFE_SED_OPTION 以外のオプションを拒否する。その上でスクリプト本体に `w` コマンド
// （ファイル書き込み）や `e` コマンド（コマンド実行）が無いかを shell-safety-rules.ts の
// classifySedCommandSafety() で判定する。
function evaluateSedCommand(tokens: string[]): boolean {
  const [, ...rest] = tokens;
  for (const token of rest) {
    if (
      ['-i', '-I'].some((prefix) => token.startsWith(prefix)) ||
      token === '--in-place' ||
      token.startsWith('--in-place=') ||
      token === '-f' ||
      token === '--file' ||
      (token.startsWith('-f') && token.length > 2) ||
      token.startsWith('--file=') ||
      (token.startsWith('-') && !SAFE_SED_OPTION.test(token))
    ) {
      return false;
    }
  }

  return classifySedCommandSafety(rest) === 'read-only';
}

// 【補足】awk の判定は shell-safety-rules.ts の classifyAwkCommandSafety() に委譲する
// （system() 呼び出しやファイルへの print リダイレクト等を検出する）。
function evaluateAwkCommand(tokens: string[]): boolean {
  const [, ...rest] = tokens;
  return classifyAwkCommandSafety(rest) === 'read-only';
}

// 【補足】`git remote` は引数なし（一覧）または `show` / `get-url` のみ許可する。
// `?.` はオプショナルチェーン（find() の結果が undefined なら toLowerCase() を呼ばず undefined を返す）。
function evaluateGitRemoteArgs(args: string[]): boolean {
  const action = args.find((arg) => !arg.startsWith('-'))?.toLowerCase();
  if (action && !['show', 'get-url'].includes(action)) return false;
  for (const arg of args) {
    if (BLOCKED_GIT_REMOTE_ACTIONS.has(arg.toLowerCase())) return false;
  }
  return true;
}

// 【補足】`git branch` は引数なしか `--list` のみ許可（ブランチ名を渡すと作成になるため）。
function evaluateGitBranchArgs(args: string[]): boolean {
  return args.length === 0 || (args.length === 1 && args[0] === '--list');
}

// 【補足】git コマンドの判定手順:
//   1. サブコマンド前のグローバルオプションは `--version` と単独の `--help` のみ許可
//      （`-c key=value` などで設定を差し替えられるのを防ぐ）。while だが 1 周目で必ず return する。
//   2. サブコマンドが READ_ONLY_GIT_SUBCOMMANDS に含まれるか確認。
//   3. `--` より前のオプションに外部ヘルパー起動系や `git grep -O`（ページャーで開く）があれば拒否。
//   4. サブコマンド後の --help / --version も拒否（【推測】ヘルプはページャーや man を起動し得るため）。
//   5. remote / branch は専用関数で、blame/diff/log/show は `--output`（ファイル書き出し）を拒否。
function evaluateGitCommand(tokens: string[]): boolean {
  let index = 1;
  while (index < tokens.length && tokens[index]!.startsWith('-')) {
    const flag = tokens[index++]!.toLowerCase();
    if (flag === '--version') return true;
    if (flag === '--help') return tokens.length === 2;
    return false;
  }

  if (index >= tokens.length) {
    return true;
  }

  const subcommand = tokens[index]!.toLowerCase();
  if (!READ_ONLY_GIT_SUBCOMMANDS.has(subcommand)) {
    return false;
  }

  const args = tokens.slice(index + 1);
  const end = args.indexOf('--');
  const options = args.slice(0, end < 0 ? args.length : end);
  if (
    options.some((arg) => GIT_EXTERNAL_HELPER_OPTION.test(arg)) ||
    (subcommand === 'grep' && options.some((arg) => arg.startsWith('-O')))
  )
    return false;
  if (options.some((arg) => /^(?:--help|--version)$/i.test(arg))) return false;

  if (subcommand === 'remote') {
    return evaluateGitRemoteArgs(args);
  }

  if (subcommand === 'branch') {
    return evaluateGitBranchArgs(args);
  }

  if (['blame', 'diff', 'log', 'show'].includes(subcommand)) {
    return !options.some((arg) => /^--output(?:=|$)/.test(arg));
  }
  return true;
}

// 【補足】パイプや `&&` で分割された 1 区間（セグメント）を判定する。
// 処理順: コマンド置換の検出 → `bash -c '...'` 等のラッパー除去 → リダイレクト検出
// → トークン化 → 環境変数代入の除去 → コマンド名の許可リスト確認 → コマンド別の詳細検査。
function evaluateShellSegment(segment: string): boolean {
  if (!segment.trim()) {
    return true;
  }

  // Substitution check BEFORE stripShellWrapper: a leading
  // env-prefix like `FOO=$(curl evil) bash -c 'echo ok'` would have
  // its substitution-bearing env tokens discarded by
  // `stripShellWrapper`, leaving a substitution-free `echo ok` that
  // this fallback would then classify as read-only. Checking the raw
  // segment first keeps the regex-fallback path in lockstep with the
  // AST classifier and the L3 gates added in
  // PR #4386 R6 (cid 3298521039).
  //
  // 日本語
  // コマンド置換の検査は stripShellWrapper より「前」に行う。`FOO=$(curl evil) bash -c 'echo ok'`
  // のような先頭の環境変数プレフィックスは、stripShellWrapper によって置換を含む代入トークンごと
  // 捨てられ、置換を含まない `echo ok` だけが残る。するとこのフォールバック判定がそれを
  // 読み取り専用と誤判定してしまう。加工前のセグメントを先に検査することで、正規表現フォールバック経路を
  // AST 判定器および PR #4386 R6（cid 3298521039）で追加された L3 ゲートと同じ挙動に揃えている。
  if (detectCommandSubstitution(segment)) {
    return false;
  }

  const stripped = stripShellWrapper(segment);
  if (!stripped) {
    return true;
  }
  // 【補足】ラッパー（`bash -c` など）が剥がされた＝元の文字列と変わった場合は、
  // 中身を正しく評価できる保証がないので安全側に倒して拒否する。
  if (stripped !== segment.trim()) return false;

  if (detectCommandSubstitution(stripped)) {
    return false;
  }

  if (containsWriteRedirection(stripped)) {
    return false;
  }

  const tokens = normalizeTokens(stripped);
  if (tokens.length === 0) {
    return true;
  }

  const { root, args } = skipEnvironmentAssignments(tokens);
  if (!root) {
    return true;
  }
  // 【補足】先頭に環境変数代入があった（`FOO=1 cat x` 等）場合は拒否する。
  // `GIT_EXTERNAL_DIFF=...` や `PAGER=...` のように代入で挙動を変えられるため。
  if (root !== tokens[0]) return false;

  const normalizedRoot = root.toLowerCase();
  // 【補足】大文字を含むコマンド名（`CAT` 等）は拒否。【推測】大文字小文字を区別しない FS では別物を指し得るため。
  if (root !== normalizedRoot) return false;
  // 【補足】awk/find/git/sed では、空文字引数、変数展開やグロブ（`\0` 目印付き）、
  // ブレース展開（`{a,b}`）を含む引数を拒否する。展開後の値が静的に分からず、
  // 危険なフラグ（例: `-{exec,}`）が展開で生まれる可能性があるため。
  if (
    /^(awk|find|git|sed)$/.test(normalizedRoot) &&
    args.some(
      (arg) => !arg || arg.includes('\0') || hasShellBraceExpansion(arg),
    )
  )
    return false;
  if (!READ_ONLY_ROOT_COMMANDS.has(normalizedRoot)) {
    return false;
  }

  if (normalizedRoot === 'find') {
    return evaluateFindCommand([normalizedRoot, ...args]);
  }

  if (normalizedRoot === 'sed') {
    return evaluateSedCommand([normalizedRoot, ...args]);
  }

  if (normalizedRoot === 'awk') {
    return evaluateAwkCommand([normalizedRoot, ...args]);
  }

  if (normalizedRoot === 'git') {
    return evaluateGitCommand([normalizedRoot, ...args]);
  }

  return true;
}

/**
 * @deprecated Use `isShellCommandReadOnlyAST` from `./shellAstParser.js` instead.
 * This function uses regex + shell-quote for command parsing with known edge-case
 * limitations. The AST-based replacement provides accurate parsing via tree-sitter-bash.
 *
 * 日本語
 * 非推奨: 代わりに `./shellAstParser.js` の `isShellCommandReadOnlyAST` を使うこと。
 * この関数は正規表現と shell-quote でコマンドを解析しており、既知の境界ケースの制約がある。
 * AST ベースの後継実装は tree-sitter-bash による正確な構文解析を行う。
 *
 * 【補足】コマンド全体が読み取り専用なら true。空文字・不正な演算子配置・途中の環境変数代入を
 * 含む場合は false。splitCommands() で `&&`, `||`, `;`, `|` ごとに分割し、全セグメントが
 * 読み取り専用のときだけ true を返す（1 つでも不明なら false）。
 */
export function isShellCommandReadOnly(command: string): boolean {
  if (typeof command !== 'string' || !command.trim()) {
    return false;
  }
  if (MALFORMED_CONTROL_OPERATOR.test(command)) return false;
  // 【補足】`cmd; FOO=x other` のような演算子直後の代入、または先頭が代入で後ろに演算子が続く
  // コマンドは拒否する（代入が後続コマンドの挙動を変え得るため）。`/s` は `.` を改行にもマッチさせるフラグ。
  if (
    /[({;&|]\s*[A-Za-z_][A-Za-z0-9_]*=/.test(command) ||
    /^[A-Za-z_][A-Za-z0-9_]*=.*[;&|]/s.test(command)
  )
    return false;

  const segments = splitCommands(command);

  for (const segment of segments) {
    if (!evaluateShellSegment(segment)) {
      return false;
    }
  }

  return segments.length > 0;
}
