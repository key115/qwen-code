/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

import type {
  PermissionBehavior,
  PermissionRule,
} from '../../permissions/manager/decision/index.js';
import type {
  PathPermissionContext,
  PermissionUpdate,
} from '../tool-checkers/checker-reasons.js';
import {
  applyManagedRuleResult,
  preferAutoPathAsk,
  autoPathAskPriority,
  checkManagedContentRules,
  denyByRule,
  type ToolPermissionResult,
} from '../tool-checkers/rule-precedence.js';
import { posix } from 'node:path';
import { parse, type ParseEntry } from 'shell-quote';
import {
  PermissionModes,
  permissionRuleValueFromString,
} from '../../permissions/manager/decision/index.js';
import {
  parsePermissionRule,
  matchWildcardPattern,
  suggestionForExactCommand,
  suggestionForPrefix,
} from './shellRuleMatching.js';
import { isDangerousShellCommand } from './dangerousCommandDetection.js';
import { checkDangerousRemoval } from './dangerousRemoval.js';
import {
  classifyPathShape,
  isNetworkPathEnforced,
} from '../../utils/pathShape.js';
import {
  analyzeShellCommand,
  scanShellShape,
  type ShellCommandAnalysis,
} from './shellCommandAnalysis.js';
import { checkReadOnlyShellCommand } from './shellReadOnlyValidation.js';
import type { ShellReadOnlyContext } from './gitReadOnlySafety.js';
import { checkReadOnlyShellPathConstraints } from './shellPathConstraints.js';
import { checkWritePermissionForPath } from '../filesystem-permissions/filesystem.js';
import { isSpecialDeviceTarget } from '../../utils/specialDevicePaths.js';
import { expandTilde } from '../filesystem-permissions/pathValidation.js';
import { getPlatform } from '../../utils/platform.js';
import { windowsPathToPosixPath } from '../../utils/windowsPaths.js';

// 【補足】このファイルの役割:
// Bash（シェル）ツールの「コマンド内容に対する権限判定」の本体。モデルが `rm -rf build` のようなコマンドを
// 実行しようとしたとき、設定の許可/拒否/確認ルール（例: "Bash(npm:*)"）と照合して allow / ask / deny を決める。
// 入口は checkShellPermission()。tools/tool-checkers/checkers/bash-checker.ts から呼ばれる。
// 主な構成:
//   - ラッパー・環境変数の除去（stripSafeWrappers / stripAllLeadingEnvVars / stripWrapperHead）:
//     `nohup FOO=1 timeout 5 rm x` の本体 `rm x` をルールと照合できるようにする
//   - ルール照合（commandMatchesRule / findMatching*Rule）
//   - 「常に許可」用のルール提案生成（getSimpleCommandPrefix / getFirstWordPrefix）
//   - 出力リダイレクト先のファイル書き込み権限チェック（findOutputWriteTargets）
//   - checkShellPermissionInner(): deny → 危険な削除 → ask → allow → 読み取り専用の自動許可 → 書き込み先 → 既定の ask の順に判定
// 基本方針: deny/ask ルールは「広く」照合して取りこぼさない、allow ルールは「狭く」照合して過剰に許可しない。
// stripSafeWrappers() は shell-exit-status.ts や permissions/agent-tool-constraints.ts でも使われる。

// Re-export analyzeShellCommand for external consumers
// 外部の利用者向けに analyzeShellCommand を再エクスポートする
export { analyzeShellCommand } from './shellCommandAnalysis.js';

// ============================================================================
// Types
// ============================================================================
// （型定義）

/**
 * Input shape for shell/command tool permission checks.
 * Matches the subset of ShellToolParams needed for permission evaluation.
 *
 * 日本語
 * シェル/コマンド系ツールの権限チェックに渡す入力の形。
 * ShellToolParams のうち、権限評価に必要な部分集合に対応する。
 * 【補足】`extends Record<string, unknown>` により、ここに列挙していない任意のプロパティも持てる。
 */
export interface ShellPermissionInput extends Record<string, unknown> {
  command: string;
  description?: string;
  /** Backward-compatible cwd used for both execution and permission root. */
  // 後方互換用の cwd。実行ディレクトリと権限の基準ディレクトリの両方として使われる。
  cwd?: string;
  /** Real cwd used by shell execution; relative command paths resolve here. */
  // シェルが実際に実行される cwd。コマンド中の相対パスはここを基準に解決する。
  executionCwd?: string;
  /** Permission boundary root, independent of the shell working directory. */
  // 権限の境界（許可範囲）のルートディレクトリ。シェルの作業ディレクトリとは独立している。
  // 【補足】bash-checker.ts では、セッション中に cd で作業ディレクトリが移動してもプロジェクトルートを境界として渡している。
  permissionCwd?: string;
}

// ============================================================================
// Safe Environment Variables and Wrappers
// ============================================================================
// （安全な環境変数とラッパーコマンド）

/**
 * Regex to match environment variable assignment at the start of a command.
 * e.g., "NODE_ENV=prod" or "HOME=/tmp"
 *
 * 日本語
 * コマンド先頭の環境変数代入にマッチする正規表現（例: "NODE_ENV=prod"、"HOME=/tmp"）。
 * 【補足】ルール提案（getSimpleCommandPrefix 等）でトークン単位に判定するときに使う。
 */
const ENV_VAR_ASSIGN_RE = /^[A-Z_][A-Z0-9_]*=/;

/**
 * Set of env var names considered safe to skip when extracting prefixes
 * or stripping env vars. Only safe, non-privileged environment variables.
 *
 * 日本語
 * プレフィックス抽出や環境変数除去の際に読み飛ばしても安全とみなす環境変数名の集合。
 * 安全で、権限に関わらない環境変数だけを入れる。
 * 【補足】LD_PRELOAD や DYLD_* のように実行される処理自体を変えうる変数は含めない。
 * これを allow 判定で読み飛ばすと「`LD_PRELOAD=evil.so npm test` が npm:* の許可で通る」ことになるため。
 */
const SAFE_ENV_VARS = new Set([
  'NODE_ENV',
  'CI',
  'DEBUG',
  'VERBOSE',
  'LANG',
  'LC_ALL',
  'TZ',
  'HOME',
  'PATH',
  'TERM',
  'SHELL',
  'EDITOR',
  'VISUAL',
  'PAGER',
  'FORCE_COLOR',
  'NO_COLOR',
  'NPM_CONFIG_YES',
]);

/**
 * Pattern for environment variables with safe character values.
 *
 * SECURITY: Trailing whitespace MUST be [ \t]+ (horizontal only), NOT \s+.
 * \s matches \n/\r which are command separators in bash. Matching across a
 * newline would strip the env var from one line and leave a different command
 * on the next line for bash to execute.
 *
 * SECURITY: Only matches unquoted values with safe characters (no $(), `, $var, ;|&).
 *
 * 日本語
 * 安全な文字だけから成る値を持つ環境変数代入のパターン。
 *
 * セキュリティ: 末尾の空白は必ず [ \t]+（水平方向の空白のみ）とし、\s+ にしてはならない。
 * \s は bash でコマンド区切りとなる \n/\r にも一致してしまう。改行をまたいで一致すると、
 * 1 行目の環境変数だけが除去され、次の行の別コマンドが bash で実行されることになる。
 *
 * セキュリティ: 引用符なしで安全な文字だけの値にのみ一致する（$()、`、$var、;|& を含まない）。
 */
const ENV_VAR_PATTERN = /^([A-Za-z_][A-Za-z0-9_]*)=([A-Za-z0-9_./:-]+)[ \t]+/;

/**
 * Safe wrapper command patterns for stripping.
 *
 * These are commands that use execvp to run their arguments, so they
 * are transparent wrappers that don't change command semantics.
 *
 * SECURITY: Use [ \t]+ NOT \s+ — \s matches \n/\r which are command
 * separators in bash. Matching across a newline would strip the wrapper
 * from one line and leave a different command on the next line.
 *
 * SECURITY: `(?:--[ \t]+)?` consumes the wrapper's own `--` so
 * `nohup -- rm -- -/../foo` strips to `rm -- -/../foo`.
 *
 * 日本語
 * 除去してよい安全なラッパーコマンドのパターン。
 *
 * これらは execvp で引数をそのまま実行するコマンドであり、コマンドの意味を変えない「透過的なラッパー」である。
 *
 * セキュリティ: \s+ ではなく [ \t]+ を使うこと — \s は bash のコマンド区切りである \n/\r にも一致する。
 * 改行をまたいで一致すると、1 行目のラッパーだけが除去され、次の行に別のコマンドが残ってしまう。
 *
 * セキュリティ: `(?:--[ \t]+)?` はラッパー自身の `--` を消費する。これにより
 * `nohup -- rm -- -/../foo` は `rm -- -/../foo` に除去される。
 * 【補足】`as const` は配列を読み取り専用のタプル型として扱わせる指定（Java の不変リストに近い）。
 */
const SAFE_WRAPPER_PATTERNS = [
  // timeout: enumerate GNU long flags — no-value (--foreground,
  // --preserve-status, --verbose), value-taking in both =fused and
  // space-separated forms (--kill-after=5, --signal=TERM).
  // Short: -v (no-arg), -k/-s with separate or fused value.
  // SECURITY: flag VALUES use allowlist [A-Za-z0-9_.+-] to prevent
  // injection via $(), `, etc.
  // timeout: GNU の長いフラグを列挙する — 値なし（--foreground, --preserve-status, --verbose）と、
  // 値ありを `=` 連結形式と空白区切り形式の両方で（--kill-after=5, --signal=TERM）。
  // 短いフラグ: -v（引数なし）、-k/-s は値を空白区切りまたは連結で取る。
  // セキュリティ: フラグの値は許可リスト [A-Za-z0-9_.+-] に限定し、$() や ` などによるインジェクションを防ぐ。
  // 【補足】最後の `\d+(?:\.\d+)?[smhd]?` は timeout の秒数（例: 5, 1.5, 10m）。
  /^timeout[ \t]+(?:(?:--(?:foreground|preserve-status|verbose)|--(?:kill-after|signal)=[A-Za-z0-9_.+-]+|--(?:kill-after|signal)[ \t]+[A-Za-z0-9_.+-]+|-v|-[ks][ \t]+[A-Za-z0-9_.+-]+|-[ks][A-Za-z0-9_.+-]+)[ \t]+)*(?:--[ \t]+)?\d+(?:\.\d+)?[smhd]?[ \t]+/,
  /^time[ \t]+(?:--[ \t]+)?/,
  // nice: matches bare `nice cmd`, `nice -n N cmd`, `nice -N cmd`
  // nice: 素の `nice cmd`、`nice -n N cmd`、`nice -N cmd` に一致する
  /^nice(?:[ \t]+-n[ \t]+-?\d+|[ \t]+-\d+)?[ \t]+(?:--[ \t]+)?/,
  // stdbuf: fused short flags only (-o0, -eL)
  // stdbuf: 連結形式の短いフラグのみ（-o0, -eL）
  /^stdbuf(?:[ \t]+-[ioe][LN0-9]+)+[ \t]+(?:--[ \t]+)?/,
  /^nohup[ \t]+(?:--[ \t]+)?/,
] as const;

/**
 * Wrappers whose real command NAME becomes visible once the wrapper head and
 * its options are skipped, but whose full argv/behavior is not statically
 * fixed:
 *   - `xargs` / `parallel` append arguments at runtime (stdin, or `:::` lists)
 *   - `watch` runs its command through `sh -c`, so metacharacters in it are
 *     shell-interpreted rather than passed verbatim
 *
 * SECURITY: deny/ask must see through all of them (a user who denies Bash(rm:*)
 * expects `find . | xargs rm` to be denied).
 *
 * 日本語
 * ラッパー本体とそのオプションを読み飛ばせば「実際に実行されるコマンド名」は見えるが、
 * 引数列や動作全体は静的に確定しないラッパー:
 *   - `xargs` / `parallel` は実行時に引数を追加する（標準入力、または `:::` リストから）
 *   - `watch` はコマンドを `sh -c` 経由で実行するため、中のメタ文字はそのまま渡されずシェルに解釈される
 *
 * セキュリティ: deny/ask はこれらすべてを透かして中身を見なければならない
 * （Bash(rm:*) を拒否したユーザーは `find . | xargs rm` も拒否されることを期待する）。
 */
const DENY_ASK_WRAPPERS = new Set(['xargs', 'parallel', 'watch']);

/**
 * The subset of DENY_ASK_WRAPPERS that is ALSO safe to widen allow for
 * prefix/wildcard rules.
 *
 * SECURITY: `xargs` uses execvp — it runs the wrapped program unchanged and can
 * only append LITERAL argv from stdin (no shell). So a prefix rule that already
 * grants any arguments, like Bash(grep:*), soundly covers `xargs grep foo`.
 * `parallel` and `watch` run their command through a shell, so widening allow
 * through them could let injected metacharacters run — they must NEVER widen
 * allow and stay out of this set. Exact allow rules are never widened either
 * (xargs appends stdin args, so the command is not byte-equal to any exact
 * rule); see findMatchingContentRule.
 *
 * 日本語
 * DENY_ASK_WRAPPERS のうち、prefix/wildcard ルールによる allow を「広げて」適用しても安全なもの。
 *
 * セキュリティ: `xargs` は execvp を使う — 包んだプログラムをそのまま実行し、標準入力から
 * リテラルの引数を追加できるだけ（シェルを介さない）。したがって、もともと任意の引数を許している
 * prefix ルール（例: Bash(grep:*)）なら `xargs grep foo` も正しくカバーできる。
 * `parallel` と `watch` はシェル経由でコマンドを実行するため、それらを透かして allow を広げると
 * 注入されたメタ文字が実行されうる — 決して allow を広げてはならず、この集合には入れない。
 * 完全一致（exact）の allow ルールも広げない（xargs は標準入力の引数を追加するので、実行されるコマンドは
 * どの完全一致ルールともバイト単位で一致しない）。findMatchingContentRule を参照。
 */
const ALLOW_WIDENING_WRAPPERS = new Set(['xargs']);

// Head must be a bare wrapper name followed by horizontal whitespace, on a
// single line. `([^\n\r]*)$` refuses to span a newline (a command separator),
// so `xargs\nrm` never strips.
// 先頭は、単一行上の「素のラッパー名 + 水平方向の空白」でなければならない。
// `([^\n\r]*)$` は改行（コマンド区切り）をまたがないので、`xargs\nrm` は決して除去されない。
const WRAPPER_HEAD_PATTERN = /^([A-Za-z][A-Za-z0-9_-]*)[ \t]+([^\n\r]*)$/;

// One leading option token: starts with `-`, runs until whitespace, and
// excludes shell metacharacters so a fused injection like `-d$(x)` fails to
// match (leaving the command unstripped rather than mis-parsed).
// 先頭のオプショントークン 1 つ分: `-` で始まり空白まで続く。シェルのメタ文字は除外するので、
// `-d$(x)` のような連結されたインジェクションは一致しない（誤解析せず、除去しないままにする）。
const LEADING_OPTION_PATTERN = /^-[^ \t\n\r$`;|&()<>'"\\]*[ \t]+([^\n\r]*)$/;

/**
 * Strips comment lines from a command string.
 * Keeps non-empty lines that don't start with #.
 * If all lines are comments/empty, returns the original.
 *
 * 日本語
 * コマンド文字列からコメント行を取り除く。
 * 空でなく `#` で始まらない行だけを残す。すべての行がコメントか空行なら、元の文字列を返す。
 * 【補足】行頭 `#` の行だけが対象で、行末コメント（`ls # list`）は除去しない。
 */
function stripCommentLines(command: string): string {
  const lines = command.split('\n');
  const nonCommentLines = lines.filter((line) => {
    const trimmed = line.trim();
    return trimmed !== '' && !trimmed.startsWith('#');
  });

  if (nonCommentLines.length === 0) {
    return command;
  }

  return nonCommentLines.join('\n');
}

/**
 * Strips safe wrappers and environment variables from a command string
 * for permission rule matching.
 *
 * Two-phase stripping (security: HackerOne #3543050):
 * - Phase 1: Strip leading env vars only (VAR=val before command)
 * - Phase 2: Strip wrapper commands only (timeout, time, nice, stdbuf, nohup)
 *
 * The separation prevents mismatch between what the parser sees and what
 * actually executes. After a wrapper, VAR=val is treated as the COMMAND
 * to execute, not as an env var assignment.
 *
 * 日本語
 * 権限ルールとの照合用に、コマンド文字列から安全なラッパーと環境変数を取り除く。
 *
 * 2 段階の除去（セキュリティ: HackerOne #3543050 の脆弱性報告への対策）:
 * - 段階 1: 先頭の環境変数（コマンド前の VAR=val）だけを除去
 * - 段階 2: ラッパーコマンド（timeout, time, nice, stdbuf, nohup）だけを除去
 *
 * 段階を分けることで、パーサーが見るものと実際に実行されるものの食い違いを防ぐ。
 * ラッパーの後ろにある VAR=val は、環境変数代入ではなく「実行するコマンド」として扱われる。
 * 【補足】例: `NODE_ENV=prod timeout 5 npm test` → `npm test`。
 * 一方 `timeout 5 FOO=bar cmd` は timeout が "FOO=bar" という名前のプログラムを実行しようとするので、
 * 段階 2 の後に環境変数を除去してはいけない。allow 判定（findMatchingContentRule）用の安全な除去関数。
 *
 * @param command The shell command to normalize （正規化するシェルコマンド）
 * @returns The command with safe wrappers and env vars stripped （安全なラッパーと環境変数を除去したコマンド）
 */
export function stripSafeWrappers(command: string): string {
  // Strip comments once upfront — stripping env vars and wrappers cannot
  // introduce new comment lines, so repeating inside the loop is wasted work.
  // コメントは最初に一度だけ除去する — 環境変数やラッパーの除去で新たなコメント行が生じることはないので、
  // ループ内で繰り返すのは無駄。
  let stripped = stripCommentLines(command);
  let previousStripped = '';

  // Phase 1: Strip leading env vars only.
  // In bash, env var assignments before a command (VAR=val cmd) are genuine
  // shell-level assignments. These are safe to strip for permission matching.
  // 段階 1: 先頭の環境変数だけを除去する。
  // bash では、コマンド前の環境変数代入（VAR=val cmd）は本物のシェルレベルの代入である。
  // 権限照合のために除去しても安全。
  // 【補足】ただし SAFE_ENV_VARS に含まれる変数だけ。含まれない変数があればそこで止まる（変化なし→ループ終了）。
  while (stripped !== previousStripped) {
    previousStripped = stripped;

    const envVarMatch = stripped.match(ENV_VAR_PATTERN);
    if (envVarMatch) {
      const varName = envVarMatch[1];
      if (SAFE_ENV_VARS.has(varName)) {
        stripped = stripped.replace(ENV_VAR_PATTERN, '');
      }
    }
  }

  // Phase 2: Strip wrapper commands only. Do NOT strip env vars.
  // Wrapper commands use execvp to run their arguments, so VAR=val after a
  // wrapper is treated as the COMMAND to execute, not as an env var assignment.
  // 段階 2: ラッパーコマンドだけを除去する。環境変数は除去しない。
  // ラッパーコマンドは execvp で引数を実行するので、ラッパーの後ろの VAR=val は環境変数代入ではなく
  // 実行するコマンドとして扱われる。
  // 【補足】`nohup time nice cmd` のような多重ラッパーに対応するため、変化がなくなるまで繰り返す（不動点ループ）。
  previousStripped = '';
  while (stripped !== previousStripped) {
    previousStripped = stripped;

    for (const pattern of SAFE_WRAPPER_PATTERNS) {
      stripped = stripped.replace(pattern, '');
    }
  }

  return stripped.trim();
}

/**
 * Strips all leading environment variable assignments from a command.
 * Unlike stripSafeWrappers Phase 1, this strips ALL env vars, not just
 * safe ones. Used for deny-rule matching where we want to see through
 * env var prefixes.
 *
 * 日本語
 * コマンド先頭のすべての環境変数代入を取り除く。stripSafeWrappers の段階 1 と違い、
 * 安全なものだけでなく「すべて」の環境変数を除去する。環境変数の接頭辞を透かして見たい
 * deny ルールの照合に使う。
 * 【補足】例: `LD_PRELOAD=x FOO='a b' rm -rf x` → `rm -rf x`。
 *
 * @param command The shell command to strip （除去対象のシェルコマンド）
 * @param blocklist Optional regex — if the var name matches, stop stripping （省略可。変数名がこの正規表現に一致したら除去を止める）
 * @returns The command with leading env vars stripped （先頭の環境変数を除去したコマンド）
 */
export function stripAllLeadingEnvVars(
  command: string,
  blocklist?: RegExp,
): string {
  // Broader value pattern for deny-rule stripping. Handles:
  // - Standard assignment (FOO=bar), append (FOO+=bar), array (FOO[0]=bar)
  // - Single-quoted values: '[^'\n\r]*'
  // - Double-quoted values with backslash escapes
  // - Unquoted values: excludes shell metacharacters
  // - Concatenated segments: FOO='x'y"z"
  //
  // SECURITY: Trailing whitespace MUST be [ \t]+ (horizontal only), NOT \s+.
  // deny ルール用の除去のための、より広い値のパターン。次を扱う:
  // - 通常の代入（FOO=bar）、追記（FOO+=bar）、配列（FOO[0]=bar）
  // - シングルクォートの値: '[^'\n\r]*'
  // - バックスラッシュエスケープを含むダブルクォートの値
  // - 引用符なしの値: シェルのメタ文字を除く
  // - 連結されたセグメント: FOO='x'y"z"
  //
  // セキュリティ: 末尾の空白は必ず [ \t]+（水平方向のみ）とし、\s+ にしてはならない。
  const BROAD_ENV_VAR_PATTERN =
    /^([A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]*\])?)\+?=(?:'[^'\n\r]*'|"(?:\\.|[^"$`\\\n\r])*"|\\.|[^ \t\n\r$`;|&()<>\\\\'"])*[ \t]+/;

  // Strip comments once upfront — env var stripping cannot introduce new
  // comment lines, so repeating inside the loop is wasted work.
  // コメントは最初に一度だけ除去する — 環境変数の除去で新たなコメント行が生じることはないので、
  // ループ内で繰り返すのは無駄。
  let stripped = stripCommentLines(command);
  let previousStripped = '';

  while (stripped !== previousStripped) {
    previousStripped = stripped;

    const m = stripped.match(BROAD_ENV_VAR_PATTERN);
    if (!m) continue;
    if (blocklist?.test(m[1])) break;
    stripped = stripped.slice(m[0].length);
  }

  return stripped.trim();
}

/**
 * Strips a recognized wrapper head (see DENY_ASK_WRAPPERS /
 * ALLOW_WIDENING_WRAPPERS) from the front of a command, revealing the wrapped
 * command name for rule matching. The caller passes which wrapper set applies
 * (deny/ask uses the full set; the allow path uses the narrower subset).
 *
 * Generic, not per-command: after a wrapper head it skips a run of leading
 * option tokens (anything starting with `-`) to reach the wrapped command. It
 * deliberately does NOT model per-option arity, so a separate-form option value
 * — the `1` in `xargs -n 1 rm` — halts stripping and the command is left
 * unstripped rather than mis-parsed. Fused forms (`xargs -n1 rm`) are covered.
 * Under-stripping only weakens a guardrail / narrows an allow; it never causes
 * a false match.
 *
 * 日本語
 * コマンド先頭の既知のラッパー（DENY_ASK_WRAPPERS / ALLOW_WIDENING_WRAPPERS を参照）を取り除き、
 * ルール照合のために包まれたコマンド名を露出させる。どのラッパー集合を使うかは呼び出し側が渡す
 * （deny/ask は全集合、allow は狭い部分集合を使う）。
 *
 * コマンドごとではなく汎用の処理: ラッパー名の後ろに続く先頭のオプショントークン（`-` で始まるもの）を
 * 読み飛ばして、包まれたコマンドにたどり着く。オプションごとの引数の数（arity）はあえてモデル化しないので、
 * 空白区切りのオプション値 — `xargs -n 1 rm` の `1` — があるとそこで除去が止まり、誤解析せずに
 * 除去しないまま残す。連結形式（`xargs -n1 rm`）は対応している。
 * 除去が足りない場合はガードが弱まる／allow が狭まるだけで、誤って一致することは決してない。
 *
 * @param command The shell command or segment to strip （除去対象のシェルコマンドまたはセグメント）
 * @param wrappers The set of wrapper names eligible for stripping （除去対象とするラッパー名の集合）
 * @returns The command with a recognized wrapper prefix stripped （既知のラッパー接頭辞を除去したコマンド）
 */
function stripWrapperHead(command: string, wrappers: Set<string>): string {
  const head = command.trim().match(WRAPPER_HEAD_PATTERN);
  if (!head || !wrappers.has(head[1])) return command.trim();

  let rest = head[2];
  for (;;) {
    const opt = rest.match(LEADING_OPTION_PATTERN);
    if (!opt) break;
    rest = opt[1];
  }

  rest = rest.trim();
  // The wrapped command must be a plain word. An empty or still-option-looking
  // remainder means we could not locate it (e.g. `xargs -d $(x) rm`, `xargs -n`
  // with a dangling value) — leave the command unstripped rather than guess.
  // 包まれたコマンドは素の単語でなければならない。空、またはまだオプションに見える残りは、
  // コマンドの位置を特定できなかったことを意味する（例: `xargs -d $(x) rm`、値の欠けた `xargs -n`）
  // — 推測せず、除去しないまま残す。
  if (rest === '' || rest.startsWith('-')) return command.trim();
  return rest;
}

/**
 * Builds all candidate strings that deny/ask rules should match against
 * for a single command or segment.
 *
 * Uses an alternating fixed-point loop that interleaves:
 * 1. `stripSafeWrappers()` — strips safe env vars + wrapper commands
 * 2. `stripAllLeadingEnvVars()` — strips ALL env vars (broad, for deny/ask)
 * 3. `stripWrapperHead(_, DENY_ASK_WRAPPERS)` — strips name-transparent
 *    wrappers (xargs/parallel/watch), which reveal the real command name but
 *    not their full argv
 *
 * This handles interleaved wrappers and env assignments such as:
 *   `nohup FOO=bar timeout 5 BAZ=qux rm -rf x`
 *
 * SECURITY: deny/ask candidates use the broad `stripAllLeadingEnvVars()`
 * matcher. Allow candidates should NOT use this function — they must use
 * the safe-list-only `stripSafeWrappers()` to prevent env var hijack.
 *
 * 日本語
 * 1 つのコマンドまたはセグメントについて、deny/ask ルールが照合すべき候補文字列をすべて作る。
 *
 * 次の 3 つを交互に適用する不動点ループ（fixed-point loop）を使う:
 * 1. `stripSafeWrappers()` — 安全な環境変数とラッパーコマンドを除去
 * 2. `stripAllLeadingEnvVars()` — すべての環境変数を除去（deny/ask 用の広い除去）
 * 3. `stripWrapperHead(_, DENY_ASK_WRAPPERS)` — 名前を透過するラッパー（xargs/parallel/watch）を除去。
 *    実際のコマンド名は見えるが、引数全体は見えない
 *
 * これにより、ラッパーと環境変数代入が入り混じった次のような例も扱える:
 *   `nohup FOO=bar timeout 5 BAZ=qux rm -rf x`
 * 【補足】この例の候補: 元のコマンド → `FOO=bar timeout 5 BAZ=qux rm -rf x` → `timeout 5 BAZ=qux rm -rf x`
 * → `BAZ=qux rm -rf x` → `rm -rf x`。どれか 1 つでも deny ルールに一致すれば拒否される。
 *
 * セキュリティ: deny/ask の候補は広い `stripAllLeadingEnvVars()` で作る。allow の候補にこの関数を
 * 使ってはならない — 環境変数による乗っ取りを防ぐため、安全リスト限定の `stripSafeWrappers()` を使うこと。
 *
 * @param command A single command or segment to generate candidates for （候補を作る対象の単一コマンドまたはセグメント）
 * @returns De-duplicated array of candidate strings (original first) （重複を除いた候補文字列の配列。先頭は元のコマンド）
 */
export function buildDenyAskCandidates(command: string): string[] {
  const seen = new Set<string>();
  const candidates: string[] = [];

  function add(s: string): void {
    const trimmed = s.trim();
    if (trimmed && !seen.has(trimmed)) {
      seen.add(trimmed);
      candidates.push(trimmed);
    }
  }

  add(command);

  // Alternating fixed-point: keep stripping until nothing changes.
  // 交互に適用する不動点ループ: 何も変わらなくなるまで除去を続ける。
  let current = command.trim();
  let changed = true;
  while (changed) {
    changed = false;

    // Phase A: strip safe wrappers (safe env vars + wrapper commands)
    // 段階 A: 安全なラッパーを除去（安全な環境変数 + ラッパーコマンド）
    const afterWrappers = stripSafeWrappers(current);
    if (afterWrappers !== current) {
      add(afterWrappers);
      current = afterWrappers;
      changed = true;
    }

    // Phase B: strip ALL leading env vars (broad, for deny/ask).
    // No blocklist — deny/ask must see through all env var prefixes including
    // LD_PRELOAD, DYLD_*, PATH. A user who denies Bash(rm:*) expects
    // LD_PRELOAD=x rm -rf x to also be denied.
    // 段階 B: 先頭のすべての環境変数を除去（deny/ask 用の広い除去）。
    // ブロックリストは使わない — deny/ask は LD_PRELOAD、DYLD_*、PATH を含むすべての環境変数接頭辞を
    // 透かして見る必要がある。Bash(rm:*) を拒否したユーザーは `LD_PRELOAD=x rm -rf x` も拒否されると期待する。
    const afterEnv = stripAllLeadingEnvVars(current);
    if (afterEnv !== current) {
      add(afterEnv);
      current = afterEnv;
      changed = true;
    }

    // Phase C: strip name-transparent wrappers (xargs/parallel/watch) for
    // deny/ask. The allow path strips only the ALLOW_WIDENING_WRAPPERS subset,
    // at its own call site — not here.
    // 段階 C: 名前を透過するラッパー（xargs/parallel/watch）を deny/ask 用に除去する。
    // allow 側は ALLOW_WIDENING_WRAPPERS の部分集合だけを、自身の呼び出し箇所で除去する — ここではない。
    const afterDenyAskWrappers = stripWrapperHead(current, DENY_ASK_WRAPPERS);
    if (afterDenyAskWrappers !== current) {
      add(afterDenyAskWrappers);
      current = afterDenyAskWrappers;
      changed = true;
    }
  }

  return candidates;
}

// ============================================================================
// Rule Collection Helpers
// ============================================================================
// （ルール収集のヘルパー）

/**
 * Collects content-level rules for a tool from the permission context.
 *
 * 日本語
 * 権限コンテキストから、指定ツールのコンテンツレベルのルール（括弧付きルール。例: "Bash(npm:*)"）を集める。
 * 【補足】context.rules[behavior] は「ルールの出所（source。ユーザー設定・プロジェクト設定など）→ ルール文字列の配列」。
 * ツール名が一致するか、ワイルドカード '*' のルールだけを対象にする。括弧なしの "Bash"（ツール全体のルール）は
 * ここでは扱わず、外側のパイプラインが処理する。
 *
 * @param context The permission context （権限コンテキスト）
 * @param toolName The tool name to match （照合するツール名）
 * @param behavior Which rule behavior to collect ('allow' | 'deny' | 'ask') （集めるルールの種類）
 * @returns Array of content rules with their parsed rule values （コンテンツルールと、その解析済みルール値の配列）
 */
function collectContentRulesForTool(
  context: PathPermissionContext,
  toolName: string,
  behavior: PermissionBehavior,
): PermissionRule[] {
  const rules: PermissionRule[] = [];
  const rulesBySource = context.rules[behavior];

  for (const [source, ruleStrings] of Object.entries(rulesBySource)) {
    if (!ruleStrings) continue;
    for (const ruleString of ruleStrings) {
      const parsed = permissionRuleValueFromString(ruleString);

      // Only content-level rules (must have ruleContent)
      // コンテンツレベルのルールだけ（ruleContent を持つこと）
      if (!parsed.ruleContent) continue;

      // Must match the tool name
      // ツール名が一致すること
      if (parsed.toolName !== toolName && parsed.toolName !== '*') continue;

      rules.push({
        source: source as PermissionRule['source'],
        ruleBehavior: behavior,
        ruleValue: parsed,
      });
    }
  }

  return rules;
}

// ============================================================================
// Command Matching
// ============================================================================
// （コマンドの照合）

/**
 * Checks whether a command matches a rule's content pattern.
 *
 * Uses the shellRuleMatching primitives to handle:
 * - Exact match
 * - Legacy prefix match (:*)
 * - Wildcard match (glob-style *)
 *
 * 日本語
 * コマンドがルールのコンテンツパターンに一致するか判定する。
 *
 * shellRuleMatching の基本関数を使って次を扱う:
 * - 完全一致
 * - 旧来の接頭辞一致（:*）
 * - ワイルドカード一致（glob 風の *）
 * 【補足】blockCompound=true（allow 用）のとき、prefix/wildcard ルールは一致させない。
 * 呼び出し側は複合コマンド等（blocksBroadAllow）のときだけ true を渡す。
 */
export function commandMatchesRule(
  command: string,
  ruleContent: string,
  blockCompound: boolean,
): boolean {
  const parsed = parsePermissionRule(ruleContent);

  switch (parsed.type) {
    case 'exact':
      return command === parsed.command;

    case 'prefix':
      // For allow rules, prefix must NOT match compound commands — a "cd:*"
      // allow rule should not auto-approve "cd /foo && rm -rf /".
      // Deny/ask rules still need to match so they can block or flag compounds.
      // allow ルールでは、接頭辞が複合コマンドに一致してはならない — "cd:*" の allow ルールで
      // "cd /foo && rm -rf /" を自動承認してはいけない。
      // deny/ask ルールは複合コマンドもブロック・警告できるよう、引き続き一致させる必要がある。
      // 【補足】`git` が `github ...` に一致しないよう、接頭辞の後ろは空白であることを要求している。
      if (blockCompound) return false;
      return (
        command === parsed.prefix || command.startsWith(parsed.prefix + ' ')
      );

    case 'wildcard':
      // Same logic: only block compound matching for allow rules.
      // 同じ理屈: allow ルールの場合だけ複合コマンドへの一致を止める。
      if (blockCompound) return false;
      return matchWildcardPattern(parsed.pattern, command);

    default:
      return false;
  }
}

/**
 * Finds the first content-level rule that matches a command.
 * Matches against both the original command and the stripped (wrapper-free) version.
 *
 * 日本語
 * コマンドに一致する最初のコンテンツレベルのルールを探す（allow 用）。
 * 元のコマンドと、除去済み（ラッパーなし）のコマンドの両方で照合する。
 *
 * @param blockCompound When true, prefix/wildcard rules skip compound commands.
 *   Pass true for allow rules, false for deny/ask rules. （true なら prefix/wildcard ルールは複合コマンドに一致しない。allow ルールでは true、deny/ask ルールでは false を渡す）
 * @param strippedCommand Pre-computed wrapper-stripped version of command. （事前に計算した、ラッパー除去済みのコマンド）
 * 【補足】wrapperStripped は xargs を除去した変種（例: `xargs grep foo` → `grep foo`）。prefix/wildcard ルールにだけ使う。
 */
function findMatchingContentRule(
  command: string,
  rules: PermissionRule[],
  blockCompound: boolean,
  strippedCommand: string,
  wrapperStripped?: string,
): PermissionRule | null {
  // The stripped variant inherits the caller's blockCompound flag. If the
  // original command blocks broad allow, stripping wrappers cannot make it
  // safe — the execution boundaries are still present. Re-scanning the
  // stripped variant would be both redundant and logically inconsistent.
  // 除去済みの変種も呼び出し元の blockCompound フラグを引き継ぐ。元のコマンドが広い allow を
  // ブロックするなら、ラッパーを除去しても安全にはならない — 実行境界は残っているため。
  // 除去済みの変種を再スキャンするのは冗長であり、論理的にも一貫しない。
  for (const rule of rules) {
    if (!rule.ruleValue.ruleContent) continue;
    // Match against original command
    // 元のコマンドで照合
    if (
      commandMatchesRule(command, rule.ruleValue.ruleContent, blockCompound)
    ) {
      return rule;
    }
    // Match against stripped command (if different)
    // 除去済みのコマンドで照合（元と異なる場合）
    if (
      strippedCommand !== command &&
      commandMatchesRule(
        strippedCommand,
        rule.ruleValue.ruleContent,
        blockCompound,
      )
    ) {
      return rule;
    }
    // Match against the allow-widening wrapper-stripped variant, e.g.
    // `xargs grep foo` -> `grep foo`. SECURITY: prefix/wildcard rules ONLY —
    // never exact. xargs appends stdin args at runtime, so the running command
    // is not byte-equal to any exact rule; only a rule that already grants
    // arbitrary arguments (Bash(grep:*)) soundly covers it.
    // allow を広げるラッパーを除去した変種で照合する（例: `xargs grep foo` → `grep foo`）。
    // セキュリティ: prefix/wildcard ルールのみ — exact は決して使わない。xargs は実行時に標準入力の引数を
    // 追加するので、実際に動くコマンドはどの完全一致ルールともバイト単位で一致しない。任意の引数を
    // もともと許しているルール（Bash(grep:*)）だけが正しくカバーできる。
    if (
      wrapperStripped !== undefined &&
      wrapperStripped !== command &&
      wrapperStripped !== strippedCommand &&
      parsePermissionRule(rule.ruleValue.ruleContent).type !== 'exact' &&
      commandMatchesRule(
        wrapperStripped,
        rule.ruleValue.ruleContent,
        blockCompound,
      )
    ) {
      return rule;
    }
  }
  return null;
}

/**
 * Finds the first rule whose content is an exact match for the command.
 * Used as a fast-path before building deny/ask candidates (which involves
 * expensive stripping). Exact rules don't need stripping since they match
 * the full command string literally.
 *
 * 日本語
 * コマンドに完全一致するルールのうち最初のものを探す。
 * deny/ask の候補作成（重い除去処理を伴う）の前の高速経路（fast path）として使う。
 * 完全一致ルールはコマンド文字列全体とそのまま照合するので、除去は不要。
 */
function findExactMatchRule(
  command: string,
  rules: PermissionRule[],
): PermissionRule | null {
  for (const rule of rules) {
    if (!rule.ruleValue.ruleContent) continue;
    const parsed = parsePermissionRule(rule.ruleValue.ruleContent);
    if (parsed.type === 'exact' && command === parsed.command) return rule;
  }
  return null;
}

/**
 * Finds the first deny/ask rule matching any of the given candidate strings.
 *
 * For deny/ask rules, `blockCompound` is always false (deny/ask rules must
 * fire even on compound commands). Each candidate is checked against each
 * rule, and candidates include the original command plus all aggressively
 * stripped variants from `buildDenyAskCandidates()`.
 *
 * 日本語
 * 与えられた候補文字列のいずれかに一致する最初の deny/ask ルールを探す。
 *
 * deny/ask ルールでは `blockCompound` は常に false（deny/ask ルールは複合コマンドにも発動しなければならない）。
 * 各候補を各ルールと照合する。候補には、元のコマンドと `buildDenyAskCandidates()` で積極的に除去した
 * すべての変種が含まれる。
 *
 * @param candidates Array of candidate strings to match against rules （ルールと照合する候補文字列の配列）
 * @param rules The deny/ask rules to check （確認する deny/ask ルール）
 * @returns The first matching rule, or null （最初に一致したルール。なければ null）
 */
function findMatchingDenyAskRule(
  candidates: string[],
  rules: PermissionRule[],
): PermissionRule | null {
  for (const rule of rules) {
    if (!rule.ruleValue.ruleContent) continue;
    for (const candidate of candidates) {
      if (commandMatchesRule(candidate, rule.ruleValue.ruleContent, false)) {
        return rule;
      }
    }
  }
  return null;
}

// ============================================================================
// Suggestion Generation
// ============================================================================
// （許可ルール提案の生成）

/**
 * Bare shell prefixes that must NOT be suggested as permission rule prefixes.
 *
 * Rationale:
 * - Shell interpreters: `bash:*`, `sh:*`, etc. would allow arbitrary code via `-c`.
 * - Exec wrappers: `env:*`, `xargs:*` can run arbitrary commands.
 * - Process wrappers: `nice:*`, `nohup:*`, `timeout:*`, `time:*`, `stdbuf:*`
 *   are transparent wrappers — suggesting them effectively grants `Bash(*)`.
 * - Privilege escalation: `sudo:*`, `doas:*`, `pkexec:*` would elevate any command.
 *
 * 日本語
 * 権限ルールの接頭辞として提案してはならない、素のシェル系コマンド。
 *
 * 理由:
 * - シェルインタープリター: `bash:*`、`sh:*` などは `-c` で任意のコードを実行できてしまう。
 * - 実行ラッパー: `env:*`、`xargs:*` は任意のコマンドを実行できる。
 * - プロセスラッパー: `nice:*`、`nohup:*`、`timeout:*`、`time:*`、`stdbuf:*` は透過的なラッパーなので、
 *   提案すると実質的に `Bash(*)`（すべて許可）を与えることになる。
 * - 権限昇格: `sudo:*`、`doas:*`、`pkexec:*` はあらゆるコマンドを昇格させてしまう。
 */
const BARE_SHELL_PREFIXES = new Set([
  // Shell interpreters
  // シェルインタープリター
  'sh',
  'bash',
  'zsh',
  'fish',
  'csh',
  'tcsh',
  'ksh',
  'dash',
  'cmd',
  'powershell',
  'pwsh',
  // Wrappers that exec their args as a command
  // 引数をコマンドとして実行するラッパー
  'env',
  'xargs',
  // Process wrappers (transparent — suggesting them is equivalent to Bash(*))
  // プロセスラッパー（透過的 — 提案すると Bash(*) と同等になる）
  'nice',
  'stdbuf',
  'nohup',
  'timeout',
  'time',
  // Privilege escalation
  // 権限昇格（特権での実行）
  'sudo',
  'doas',
  'pkexec',
]);

/**
 * Regex to validate that a token looks like a valid subcommand name:
 * lowercase alphanumeric with optional hyphens (e.g., "commit", "run", "list-files").
 * Rejects flags (-v), paths (/usr), URLs, numbers, etc.
 *
 * 日本語
 * トークンが妥当なサブコマンド名に見えるかを検証する正規表現:
 * 小文字英数字と、省略可能なハイフン区切り（例: "commit"、"run"、"list-files"）。
 * フラグ（-v）、パス（/usr）、URL、数値などは拒否する。
 */
const SUBCOMMAND_RE = /^[a-z][a-z0-9]*(-[a-z0-9]+)*$/;

// ============================================================================
// Compound Command Detection (Compatibility Wrappers)
// ============================================================================
// （複合コマンドの検出: 互換性のためのラッパー）

/**
 * Compatibility wrapper: detects whether a command has any execution boundary
 * that should block broad prefix/wildcard allow rules.
 *
 * Delegates to `analyzeShellCommand().blocksBroadAllow`. New code should use
 * `analyzeShellCommand()` directly.
 *
 * 日本語
 * 互換性のためのラッパー: 広い prefix/wildcard の allow ルールをブロックすべき実行境界
 * （`&&`、パイプ、コマンド置換など）がコマンドにあるかを検出する。
 * `analyzeShellCommand().blocksBroadAllow` に委譲する。新しいコードは `analyzeShellCommand()` を直接使うこと。
 * 【補足】tools/confirmation-details-builder.ts（確認ダイアログの内容作成）から呼ばれている。
 * 【注意: 実装との差異】説明では analyzeShellCommand() に委譲とあるが、実装は scanShellShape() を呼んでいる。
 *
 * @deprecated Use `analyzeShellCommand(command).blocksBroadAllow` instead. （非推奨: 代わりに `analyzeShellCommand(command).blocksBroadAllow` を使うこと）
 */
export function isCompoundCommand(command: string): boolean {
  return scanShellShape(command).blocksBroadAllow;
}

/**
 * Compatibility wrapper: splits a command at top-level shell operators.
 *
 * Delegates to `analyzeShellCommand().topLevelSegments`. New code should use
 * `analyzeShellCommand()` directly.
 *
 * 日本語
 * 互換性のためのラッパー: コマンドをトップレベルのシェル演算子で分割する。
 * `analyzeShellCommand().topLevelSegments` に委譲する。新しいコードは `analyzeShellCommand()` を直接使うこと。
 * 【注意: 実装との差異】実装は analyzeShellCommand() ではなく scanShellShape() を呼んでいる。
 *
 * @deprecated Use `analyzeShellCommand(command).topLevelSegments` instead. （非推奨: 代わりに `analyzeShellCommand(command).topLevelSegments` を使うこと）
 */
export function splitCommandSync(command: string): string[] {
  return scanShellShape(command).topLevelSegments;
}

// ============================================================================
// Shell Output Redirection Targets
// ============================================================================
// （シェルの出力リダイレクト先）
// 【補足】`echo x > out.txt` のようなコマンドは、ファイル書き込みツールと同じ「書き込み権限」の
// ルール（パスごとの許可・拒否）でチェックする必要がある。以下はリダイレクト先パスを取り出す処理。

const OUTPUT_REDIRECTION_OPS = new Set(['>', '>>']);

// 【補足】リダイレクト先 1 件分。path は解決済みの書き込み先パス、ruleContent は「常に許可」で提案する
// ルール文字列（リダイレクト直前までのコマンド + ` *`）。
type ShellOutputWriteTarget = {
  path: string;
  ruleContent: string;
};

// 【補足】shell-quote でコマンドをトークン列に分解する。第 2 引数で `$VAR` を展開せず `$VAR` のまま残す。
// 構文エラー等で例外になったら null（呼び出し側は「書き込み先不明」として扱う）。
function parseShellEntries(command: string): ParseEntry[] | null {
  try {
    return parse(command, (env) => `$${env}`);
  } catch {
    return null;
  }
}

// 【補足】shell-quote のトークンが演算子（{ op: '>' } のようなオブジェクト）ならその文字列を返す。
// ParseEntry は「文字列 | 演算子オブジェクト | glob オブジェクト | コメント」のユニオン型なので、実行時に形を確かめている。
function shellOperator(entry: ParseEntry | undefined): string | undefined {
  return typeof entry === 'object' &&
    entry !== null &&
    'op' in entry &&
    typeof (entry as { op?: unknown }).op === 'string'
    ? (entry as { op: string }).op
    : undefined;
}

// 【補足】パスに変数展開（エスケープされていない `$`）やバッククォートが含まれるか。含まれれば実行時まで書き込み先が確定しない。
function hasDynamicPathSyntax(pathValue: string): boolean {
  return /(^|[^\\])\$/.test(pathValue) || pathValue.includes('`');
}

// 【補足】リダイレクト先を実行ディレクトリ基準の絶対パスに解決する。Windows では POSIX 形式に変換してから扱う。
// `~` で始まるパスはここでは展開せずそのまま返す（後段の権限チェックで扱われる【推測】）。
function resolveShellWritePath(
  pathValue: string,
  executionCwd: string,
): string {
  let target = pathValue;
  let cwd = executionCwd;
  if (getPlatform() === 'windows') {
    target = windowsPathToPosixPath(target);
    cwd = windowsPathToPosixPath(cwd);
  }
  if (target.startsWith('~') || posix.isAbsolute(target)) {
    return target;
  }
  return posix.resolve(expandTilde(cwd), target);
}

// 【補足】例: `npm test > log.txt` → "npm test *"。リダイレクトより前に何もなければコマンド全体を使う。
function ruleContentForOutputRedirection(
  command: string,
  redirectionIndex: number,
): string {
  const beforeRedirection = command.slice(0, redirectionIndex).trim();
  return beforeRedirection ? `${beforeRedirection} *` : command;
}

// 【補足】コマンド中の `>` / `>>` によるすべての書き込み先を取り出す。
// 戻り値の hasUnknownTargets は「変数を含むなど、静的に決まらない書き込み先が 1 つ以上ある」ことを示す。
// トークン化自体に失敗したら null。
function findOutputWriteTargets(
  command: string,
  executionCwd: string,
): { targets: ShellOutputWriteTarget[]; hasUnknownTargets: boolean } | null {
  const entries = parseShellEntries(command);
  if (!entries) {
    return null;
  }

  const targets: ShellOutputWriteTarget[] = [];
  let hasUnknownTargets = false;
  let searchFrom = 0;

  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i];
    const op = shellOperator(entry);
    if (!op || !OUTPUT_REDIRECTION_OPS.has(op)) {
      continue;
    }

    let targetIndex = i + 1;
    // shell-quote tokenizes >| as ">" followed by "|".
    // shell-quote は `>|`（noclobber を無視する上書きリダイレクト）を ">" と "|" に分けてトークン化する。
    if (shellOperator(entries[targetIndex]) === '|') {
      targetIndex++;
    }

    const redirectionIndex = command.indexOf(op, searchFrom);
    if (redirectionIndex < 0) {
      hasUnknownTargets = true;
      continue;
    }
    searchFrom = redirectionIndex + op.length;

    const target = entries[targetIndex];
    if (
      typeof target !== 'string' ||
      target.length === 0 ||
      hasDynamicPathSyntax(target)
    ) {
      hasUnknownTargets = true;
      continue;
    }
    // Special devices (e.g. /dev/null, NUL) don't write to the real
    // filesystem — skip them as write targets.
    // 特殊デバイス（例: /dev/null、NUL）は実際のファイルシステムに書き込まない — 書き込み先から除外する。
    if (isSpecialDeviceTarget(target)) {
      continue;
    }

    targets.push({
      path: resolveShellWritePath(target, executionCwd),
      ruleContent: ruleContentForOutputRedirection(command, redirectionIndex),
    });
  }

  return { targets, hasUnknownTargets };
}

// 【補足】任意のルール文字列で「localSettings に allow ルールを追加する」提案を 1 件作る。
function suggestionForShellRuleContent(
  toolName: string,
  ruleContent: string,
): PermissionUpdate[] {
  return [
    {
      type: 'addRules',
      rules: [{ toolName, ruleContent }],
      behavior: 'allow',
      destination: 'localSettings',
    },
  ];
}

// 【補足】書き込み先に関する確認（ask）時の提案を組み立てる。
// - 複合コマンド等（blocksBroadAllow）なら完全一致ルールのみを提案
// - そうでなければリダイレクト先ごとに `コマンド *` 形式のルールを提案
// さらにパス側の提案（ファイル書き込み権限の追加など）を足す。ただしモード変更（setMode）の提案は除外する。
function suggestionsForShellOutputWrite(
  toolName: string,
  command: string,
  blocksBroadAllow: boolean,
  targets: readonly ShellOutputWriteTarget[],
  writeSuggestions: readonly PermissionUpdate[] | undefined,
): PermissionUpdate[] {
  const shellSuggestions = blocksBroadAllow
    ? suggestionForExactCommand(toolName, command)
    : targets.flatMap((target) =>
        suggestionForShellRuleContent(toolName, target.ruleContent),
      );
  const pathSuggestions = (writeSuggestions ?? []).filter(
    (suggestion) => suggestion.type !== 'setMode',
  );
  return [...shellSuggestions, ...pathSuggestions];
}

// ============================================================================
// Prefix Extraction
// ============================================================================
// （プレフィックスの抽出）

/**
 * Extracts a 2-word command prefix suitable for permission rule suggestions.
 *
 * Handles leading safe env var assignments, validates the second token as a
 * subcommand (not a flag, path, or URL), and returns `command subcommand`.
 *
 * 日本語
 * 権限ルールの提案に適した 2 単語のコマンド接頭辞を取り出す。
 *
 * 先頭の安全な環境変数代入を読み飛ばし、2 番目のトークンがサブコマンド（フラグ・パス・URL ではない）で
 * あることを確認してから、`command subcommand` を返す。
 * 【補足】結果は suggestionForPrefix() で "git commit:*" のようなルール提案になる。
 *
 * @example
 * getSimpleCommandPrefix('git commit -m "fix"') // => 'git commit'
 * getSimpleCommandPrefix('NODE_ENV=prod npm run build') // => 'npm run'
 * getSimpleCommandPrefix('ls -la') // => null (flag, not subcommand)
 * getSimpleCommandPrefix('echo hello') // => null ('hello' is not a subcommand)
 */
export function getSimpleCommandPrefix(command: string): string | null {
  const tokens = command.trim().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return null;

  // Skip leading safe env var assignments
  // 先頭の安全な環境変数代入を読み飛ばす
  let i = 0;
  while (i < tokens.length && ENV_VAR_ASSIGN_RE.test(tokens[i])) {
    const varName = tokens[i].split('=')[0];
    if (!SAFE_ENV_VARS.has(varName)) {
      return null; // Unsafe env var — don't generate prefix suggestions （安全でない環境変数 — 接頭辞の提案を生成しない）
    }
    i++;
  }

  const remaining = tokens.slice(i);
  // Need at least 2 tokens (command + subcommand) for a meaningful prefix
  // 意味のある接頭辞にはトークンが 2 つ以上（コマンド + サブコマンド）必要
  if (remaining.length < 2) return null;

  const subcmd = remaining[1];
  // Validate the second token looks like a subcommand
  // 2 番目のトークンがサブコマンドらしいことを確認する
  if (!SUBCOMMAND_RE.test(subcmd)) return null;

  return remaining.slice(0, 2).join(' ');
}

/**
 * Extracts a single-word command prefix as a fallback.
 * Used for the editable suggestion field when 2-word extraction fails.
 *
 * Only returns a prefix when the command has arguments (at least 2 tokens),
 * since a bare command doesn't need a prefix rule.
 *
 * Applies the same env var safety gate and blocks dangerous bare commands
 * via BARE_SHELL_PREFIXES.
 *
 * 日本語
 * フォールバックとして 1 単語のコマンド接頭辞を取り出す。
 * 2 単語の抽出に失敗したとき、編集可能な提案欄に使う。
 *
 * コマンドに引数がある場合（トークン 2 つ以上）だけ接頭辞を返す。素のコマンドには接頭辞ルールが不要なため。
 *
 * 同じ環境変数の安全チェックを適用し、BARE_SHELL_PREFIXES で危険な素のコマンドをブロックする。
 *
 * @example
 * getFirstWordPrefix('npm install foo') // => 'npm'
 * getFirstWordPrefix('bash -c "evil"') // => null (blocked by BARE_SHELL_PREFIXES)
 * getFirstWordPrefix('sudo rm -rf /') // => null (blocked by BARE_SHELL_PREFIXES)
 * getFirstWordPrefix('ls') // => null (single-word, no prefix needed)
 */
export function getFirstWordPrefix(command: string): string | null {
  const tokens = command.trim().split(/\s+/).filter(Boolean);

  // Skip leading safe env var assignments
  // 先頭の安全な環境変数代入を読み飛ばす
  let i = 0;
  while (i < tokens.length && ENV_VAR_ASSIGN_RE.test(tokens[i])) {
    const varName = tokens[i].split('=')[0];
    if (!SAFE_ENV_VARS.has(varName)) {
      return null;
    }
    i++;
  }

  const remaining = tokens.slice(i);
  // Need at least 2 tokens for a prefix to be meaningful
  // 接頭辞に意味を持たせるにはトークンが 2 つ以上必要
  if (remaining.length < 2) return null;

  const cmd = remaining[0];
  // Must look like a command name
  // コマンド名らしい形であること
  if (!SUBCOMMAND_RE.test(cmd)) return null;
  // Block dangerous bare prefixes
  // 危険な素の接頭辞をブロックする
  if (BARE_SHELL_PREFIXES.has(cmd)) return null;
  return cmd;
}

// ============================================================================
// Dangerous Command Override
// ============================================================================
// （危険コマンドによる上書き）

/**
 * Returns an 'ask' result if the command is dangerous (rm -rf, git push --force,
 * etc.), otherwise null. Used as a guard after any allow decision — even explicit
 * allow rules must not silently permit destructive operations.
 *
 * 日本語
 * コマンドが危険（rm -rf、git push --force など）なら 'ask' の結果を返し、そうでなければ null を返す。
 * あらゆる allow 判定の後のガードとして使う — 明示的な allow ルールでも、破壊的な操作を黙って許可してはならない。
 * 【補足】classifierApprovable: false は、自動判定（Auto モードの分類器）では承認できない＝必ずユーザーに確認する、という指定。
 */
function dangerousCommandOverride(
  command: string,
  toolName: string,
  analysis?: ShellCommandAnalysis,
): ToolPermissionResult | null {
  const warning = isDangerousShellCommand({ command }, analysis);
  if (!warning) return null;
  return {
    kind: 'ask',
    reason: {
      message: `Dangerous command detected (${warning}): ${command}`,
      attribution: {
        type: 'safetyCheck',
        reason: `Dangerous command: ${warning}`,
        safetyCheckKind: 'dangerousCommand',
        classifierApprovable: false,
      },
      decisionPoint: 'shell.dangerous_command.ask',
    },
    suggestions: suggestionForExactCommand(toolName, command),
  };
}

// ============================================================================
// Shell Permission Check
// ============================================================================
// （シェルの権限チェック本体）

/**
 * Checks permission for a shell command.
 *
 * This is the tool-specific permission check for shell/command execution tools.
 * It evaluates content-level rules (rules with ruleContent) against the
 * command string using shell-aware matching:
 *
 * Pipeline:
 * 1. Check content-level deny rules
 * 2. Check content-level ask rules
 * 3. Check content-level allow rules → passthrough (let pipeline decide)
 * 4. Default: passthrough with suggestions
 *
 * Note: Tool-level rules (without content) are handled by the outer pipeline
 * in `hasPermissionsToUseToolInner`. This function only handles content-level
 * matching specific to shell commands.
 *
 * 日本語
 * シェルコマンドの権限をチェックする。
 *
 * シェル/コマンド実行ツール専用の権限チェック。コンテンツレベルのルール（ruleContent を持つルール）を、
 * シェルを意識した照合でコマンド文字列と照らし合わせる:
 *
 * パイプライン:
 * 1. コンテンツレベルの deny ルールを確認
 * 2. コンテンツレベルの ask ルールを確認
 * 3. コンテンツレベルの allow ルールを確認 → passthrough（判断をパイプラインに任せる）
 * 4. 既定: 提案付きで passthrough
 *
 * 注: ツールレベルのルール（コンテンツなし）は、外側のパイプラインの `hasPermissionsToUseToolInner` で扱われる。
 * この関数はシェルコマンド固有のコンテンツレベル照合だけを扱う。
 *
 * 【注意: 実装との差異】現在の実装は passthrough を返さず、allow / ask / deny のいずれかを返す。
 * また「危険な削除」「読み取り専用の自動許可」「書き込み先チェック」など上記にない段階もある
 * （詳細は checkShellPermissionInner のコメント）。`hasPermissionsToUseToolInner` という関数も現在のソースには見当たらない。
 * 【補足】処理の概要:
 *   1. analyzeShellCommand() でコマンドを一度だけ解析し、以降の判定で使い回す。
 *   2. 組織が管理するルール（context.globalRules。managed ルール）が無ければ、ローカルの判定だけを行う。
 *   3. managed ルールがあれば、全体・セグメントごとの候補で照合する。managed の deny は即拒否。
 *      それ以外はローカルの deny を優先した上で、applyManagedRuleResult() でローカル結果と合成する。
 * 呼び出し元: tools/tool-checkers/checkers/bash-checker.ts。readOnlyContext は git の安全確認用の cwd、
 * preserveProtectedPathAsk は Auto モードのレビュー時に保護パスの ask を残すためのフラグ（bash-checker.ts では autoReview を渡す）。
 *
 * @param input The shell command input （シェルコマンドの入力）
 * @param context The permission context （権限コンテキスト）
 * @param toolName The tool name (e.g., 'Bash') （ツール名）
 * @returns Permission result （権限判定の結果）
 */
export function checkShellPermission(
  input: ShellPermissionInput,
  context: PathPermissionContext,
  toolName: string,
  readOnlyContext?: ShellReadOnlyContext,
  preserveProtectedPathAsk = false,
): ToolPermissionResult {
  const analysis = analyzeShellCommand(input.command);
  const runLocal = () =>
    checkShellPermissionInner(
      input,
      context,
      toolName,
      analysis,
      readOnlyContext,
      preserveProtectedPathAsk,
    );
  if (!context.globalRules) return runLocal();

  // The same full-command and executable-segment candidates used by local deny/ask.
  // ローカルの deny/ask と同じ、コマンド全体と実行可能セグメントごとの候補。
  // 【補足】`[...new Set([...])]` は配列の重複除去の定番イディオム（Set に入れて配列に戻す）。
  const candidates = [
    ...new Set([
      ...buildDenyAskCandidates(input.command),
      ...analysis.executableSegments.flatMap(buildDenyAskCandidates),
    ]),
  ];
  const managed = checkManagedContentRules(
    toolName,
    context.globalRules,
    (content) =>
      candidates.some((candidate) =>
        commandMatchesRule(candidate, content, false),
      ),
  );
  if (!managed) return runLocal();
  if (managed.kind === 'deny') return managed;

  // A local deny must not be hidden by an exact-ask or safety-ask fast path.
  // ローカルの deny が、完全一致 ask や安全性 ask の高速経路に隠されてはならない。
  const localDeny = findMatchingDenyAskRule(
    candidates,
    collectContentRulesForTool(context, toolName, 'deny'),
  );
  if (localDeny) return denyByRule(toolName, localDeny);
  // This layer matches rules; the outer mode layer decides whether prompting is possible.
  // この層はルールを照合するだけ。プロンプト（確認ダイアログ）を出せるかどうかは外側のモード層が決める。
  return applyManagedRuleResult(runLocal(), managed, PermissionModes.Default);
}

// 【補足】ローカルのルールと安全性チェックによる判定本体。上から順に評価し、最初に決まった結果を返す:
//   0. ネットワークパス（UNC パス）を含むなら ask（Windows のみ強制）
//   高速経路: 完全一致の deny → 完全一致の ask
//   1. deny ルール（コマンド全体 → セグメントごと）  1c. 壊滅的な削除（rm -rf / 等）なら ask
//   2. ask ルール（全体 → セグメントごと）            コールドスタート時の安全策
//   3. allow ルール（完全一致 → prefix/wildcard → 全セグメントが個別に許可されているか）
//   4. 読み取り専用コマンドの自動許可（パス制約つき）
//   4.5 出力リダイレクトの書き込み先の権限チェック
//   5. どれにも当たらなければ、提案付きで ask
// allow になる経路では必ず dangerousCommandOverride() を通し、危険なコマンドは ask に戻す。
function checkShellPermissionInner(
  input: ShellPermissionInput,
  context: PathPermissionContext,
  toolName: string,
  analysis: ReturnType<typeof analyzeShellCommand>,
  readOnlyContext?: ShellReadOnlyContext,
  preserveProtectedPathAsk = false,
): ToolPermissionResult {
  const command = input.command;

  // The boundary and the execution directory, for every step that resolves a
  // path. `cwd` is the backward-compatible single value.
  // 権限の境界と実行ディレクトリ。パスを解決するすべての段階で使う。`cwd` は後方互換用の単一の値。
  const permissionCwd = input.permissionCwd ?? input.cwd;
  const executionCwd = input.executionCwd ?? input.cwd ?? permissionCwd;

  // ── Command string must not carry a network location ──
  // Intentionally use the original whitespace-delimited scan. Parsing quoted,
  // fused, or nested payloads here can mistake heredoc/source text for a path.
  // Keep the Windows-only enforcement and ask behavior below unchanged.
  // ── コマンド文字列にネットワーク上の場所を含めてはならない ──
  // 意図的に、元の「空白区切り」のスキャンを使う。引用符付き・連結・入れ子のペイロードをここで解析すると、
  // ヒアドキュメントやソースのテキストをパスと誤認しうる。
  // Windows 限定の強制と、下の ask の動作は変えないこと。
  // 【補足】UNC パス（\\host\share）にアクセスすると、Windows は SMB 接続を試み認証情報が漏れうるため確認を求める。
  if (isNetworkPathEnforced()) {
    for (const token of stripCommentLines(command).split(/\s+/)) {
      const shape = classifyPathShape(token);
      if (shape.network.kind === 'network' && shape.network.host !== null) {
        // This ask is not bypass-immune, so a catastrophic removal sharing
        // the command must answer first or Yolo would wave both through.
        // この ask は bypass 不可（bypass-immune）ではないので、同じコマンドに含まれる壊滅的な削除を
        // 先に判定しないと、Yolo モードで両方とも素通りしてしまう。
        const removal = checkDangerousRemoval(command, analysis, {
          executionCwd,
          permissionCwd,
          additionalDirectories: context.additionalDirectories,
        });
        if (removal) return removal;
        return {
          kind: 'ask',
          reason: {
            message: `Command contains a UNC path that requires confirmation: ${token}`,
            attribution: {
              type: 'other',
              reason:
                'Command contains a UNC path that could trigger network requests',
            },
            decisionPoint: 'shell.network_path.ask',
          },
        };
      }
    }
  }

  // topLevelSegments for allow: only top-level splits, no nested extraction.
  // allow 用の topLevelSegments: トップレベルの分割のみで、入れ子の抽出はしない。
  const topLevelSubs = analysis.topLevelSegments;
  const hasMultipleTopLevel = topLevelSubs.length > 1;

  // ── Fast-path: exact deny → exact ask before expensive stripping ──
  // Exact rules match the full command string literally and don't need
  // candidate building or stripping. This avoids buildDenyAskCandidates()
  // cost for the common case where an exact deny/ask rule matches.
  // ── 高速経路: 重い除去処理の前に、完全一致の deny → 完全一致の ask を確認 ──
  // 完全一致ルールはコマンド文字列全体とそのまま照合するので、候補作成や除去は不要。
  // 完全一致の deny/ask ルールに当たるよくあるケースで buildDenyAskCandidates() のコストを省ける。
  const denyRules = collectContentRulesForTool(context, toolName, 'deny');
  const exactDeny = findExactMatchRule(command, denyRules);
  if (exactDeny) {
    return {
      kind: 'deny',
      extra: {
        denialReason: {
          message: `Command denied by ${exactDeny.source} rule: ${command}`,
          attribution: { type: 'rule', rule: exactDeny },
          denialKind: 'permission-rule',
          decisionPoint: 'shell.rule_exact.deny',
        },
        decisionPoint: 'shell.rule_exact.deny',
      },
    };
  }

  const askRules = collectContentRulesForTool(context, toolName, 'ask');
  const exactAsk = findExactMatchRule(command, askRules);
  if (exactAsk) {
    return {
      kind: 'ask',
      reason: {
        message: `Command requires confirmation per ${exactAsk.source} rule: ${command}`,
        attribution: { type: 'rule', rule: exactAsk },
        decisionPoint: 'shell.rule_exact.ask',
      },
      suggestions: suggestionForExactCommand(toolName, command),
    };
  }

  // ── Build deny/ask candidates for full command and all executable segments ──
  // Uses aggressive stripping (all env vars + wrapper interleave) so deny/ask
  // rules can see through wrappers and env var prefixes.
  // ── コマンド全体とすべての実行可能セグメントについて deny/ask の候補を作る ──
  // 積極的な除去（すべての環境変数 + ラッパーの交互除去）を使い、deny/ask ルールがラッパーや
  // 環境変数の接頭辞を透かして見られるようにする。
  // 【補足】executableSegments は、`$(...)` の中身なども含めた「実行されうる」すべてのコマンド断片。
  const fullCmdCandidates = buildDenyAskCandidates(command);
  // Skip per-segment candidate building when executable segments are just the
  // original command — the full-command candidates already cover it.
  // 実行可能セグメントが元のコマンドそのものなら、セグメントごとの候補作成は省く — 全体の候補で既にカバーされている。
  const segmentCandidateSets: string[][] = [];
  const trimmedCmd = command.trim();
  for (const seg of analysis.executableSegments) {
    if (seg === trimmedCmd) continue;
    segmentCandidateSets.push(buildDenyAskCandidates(seg));
  }

  // Step 1: Prefix/wildcard deny rules — check full command candidates first,
  // then per-segment candidates. This ensures Bash(rm:*) deny catches both
  // "rm -rf x && echo ok" and "echo ok && rm -rf x", as well as
  // "FOO=bar rm -rf x" and "nohup FOO=bar timeout 5 rm -rf x".
  // 段階 1: prefix/wildcard の deny ルール — まずコマンド全体の候補、次にセグメントごとの候補を確認する。
  // これにより Bash(rm:*) の deny が "rm -rf x && echo ok" と "echo ok && rm -rf x" の両方、
  // さらに "FOO=bar rm -rf x" や "nohup FOO=bar timeout 5 rm -rf x" も捕まえる。
  const denyMatch = findMatchingDenyAskRule(fullCmdCandidates, denyRules);
  if (denyMatch) {
    return {
      kind: 'deny',
      extra: {
        denialReason: {
          message: `Command denied by ${denyMatch.source} rule: ${command}`,
          attribution: { type: 'rule', rule: denyMatch },
          denialKind: 'permission-rule',
          decisionPoint: 'shell.rule_prefix.deny',
        },
        decisionPoint: 'shell.rule_prefix.deny',
      },
    };
  }

  // Step 1b: Per-segment deny — check all executable segments with their
  // aggressively stripped candidates.
  // 段階 1b: セグメントごとの deny — すべての実行可能セグメントを、積極的に除去した候補で確認する。
  for (const segCandidates of segmentCandidateSets) {
    const subDenyMatch = findMatchingDenyAskRule(segCandidates, denyRules);
    if (subDenyMatch) {
      return {
        kind: 'deny',
        extra: {
          denialReason: {
            message: `Command denied by ${subDenyMatch.source} rule: ${command}`,
            attribution: { type: 'rule', rule: subDenyMatch },
            denialKind: 'permission-rule',
            decisionPoint: 'shell.rule_segment.deny',
          },
          decisionPoint: 'shell.rule_segment.deny',
        },
      };
    }
  }

  // Step 1c: Catastrophic removal. Judged before any ask rule so that its
  // attribution — the one thing that keeps the prompt alive under Yolo and
  // out of reach of allow rules — is not replaced by a rule ask. Deny rules
  // above still win.
  // 段階 1c: 壊滅的な削除。どの ask ルールよりも前に判定する。その帰属情報（attribution）こそが、
  // Yolo モードでもプロンプトを残し、allow ルールでも通らないようにする唯一のものなので、
  // ルールによる ask に置き換えられてはならない。上の deny ルールは引き続き優先される。
  const removal = checkDangerousRemoval(command, analysis, {
    executionCwd,
    permissionCwd,
    additionalDirectories: context.additionalDirectories,
  });
  if (removal) return removal;

  // Step 2: Content-level ask rules — same aggressive matching as deny.
  // 段階 2: コンテンツレベルの ask ルール — deny と同じく積極的に照合する。
  const askMatch = findMatchingDenyAskRule(fullCmdCandidates, askRules);
  if (askMatch) {
    return {
      kind: 'ask',
      reason: {
        message: `Command requires confirmation per ${askMatch.source} rule: ${command}`,
        attribution: { type: 'rule', rule: askMatch },
        decisionPoint: 'shell.rule_prefix.ask',
      },
      suggestions: suggestionForExactCommand(toolName, command),
    };
  }

  // Step 2b: Per-segment ask.
  // 段階 2b: セグメントごとの ask。
  for (const segCandidates of segmentCandidateSets) {
    const subAskMatch = findMatchingDenyAskRule(segCandidates, askRules);
    if (subAskMatch) {
      return {
        kind: 'ask',
        reason: {
          message: `Command requires confirmation per ${subAskMatch.source} rule: ${command}`,
          attribution: { type: 'rule', rule: subAskMatch },
          decisionPoint: 'shell.rule_segment.ask',
        },
        suggestions: suggestionForExactCommand(toolName, command),
      };
    }
  }

  // SECURITY: Cold-start safety fallback.
  // Nested execution + missing parser segments means deny/ask rules weren't
  // checked against inner commands. Force bypass-immune ask to prevent
  // tool-level allow from silently consuming passthrough or exact allow.
  // セキュリティ: コールドスタート時の安全策。
  // 入れ子の実行があり、かつパーサーによるセグメントが無いということは、deny/ask ルールが内側のコマンドと
  // 照合されていないことを意味する。bypass 不可の ask を強制し、ツールレベルの allow が passthrough や
  // 完全一致 allow を黙って通してしまうのを防ぐ。
  // 【補足】tree-sitter パーサーは非同期に初期化されるため、起動直後は `$(...)` の中身を取り出せないことがある。
  if (
    analysis.features.hasNestedExecution &&
    !analysis.hasParserSegments &&
    denyRules.length + askRules.length > 0
  ) {
    return {
      kind: 'ask',
      reason: {
        message: `Command contains nested execution that could not be fully analyzed for deny/ask rules: ${command}`,
        attribution: {
          type: 'safetyCheck',
          reason:
            'Parser unavailable during cold start; nested commands not checked against deny/ask rules',
          classifierApprovable: false,
        },
        decisionPoint: 'shell.nested_execution.ask',
      },
      suggestions: suggestionForExactCommand(toolName, command),
    };
  }

  // Step 3: Content-level allow rules.
  // Exact allow is checked first as an escape hatch from blocksBroadAllow
  // (e.g., allowing `echo $(date)` with an exact rule), but it comes AFTER
  // all deny/ask checks and the cold-start safety fallback.
  // 段階 3: コンテンツレベルの allow ルール。
  // 完全一致の allow は blocksBroadAllow からの「抜け道」として最初に確認する
  // （例: `echo $(date)` を完全一致ルールで許可する）。ただし、すべての deny/ask チェックと
  // コールドスタートの安全策の「後」に行う。
  const allowRules = collectContentRulesForTool(context, toolName, 'allow');
  const exactAllow = findExactMatchRule(command, allowRules);
  if (exactAllow) {
    const override = dangerousCommandOverride(command, toolName, analysis);
    if (override) return override;
    return {
      kind: 'allow',
      extra: {
        decisionPoint: 'shell.rule_exact.allow',
        explicitAllow: true,
      },
    };
  }

  // Step 3b: Prefix/wildcard allow — must NOT match when blocksBroadAllow is
  // true (compound commands, command substitution, process substitution,
  // eval-like builtins, etc.)
  // strippedCommand is only needed for the allow path.
  // 段階 3b: prefix/wildcard の allow — blocksBroadAllow が true（複合コマンド、コマンド置換、
  // プロセス置換、eval 系の組み込みコマンドなど）のときは一致させてはならない。
  // strippedCommand は allow の経路でしか必要ない。
  const strippedCommand = stripSafeWrappers(command);
  // Allow-widening variant: `xargs grep foo` -> `grep foo` (xargs only; see
  // ALLOW_WIDENING_WRAPPERS). Matched against prefix/wildcard rules only.
  // allow を広げる変種: `xargs grep foo` → `grep foo`（xargs のみ。ALLOW_WIDENING_WRAPPERS を参照）。
  // prefix/wildcard ルールとだけ照合する。
  const allowWrapperStripped = stripWrapperHead(
    command,
    ALLOW_WIDENING_WRAPPERS,
  );
  const allowMatch = findMatchingContentRule(
    command,
    allowRules,
    analysis.blocksBroadAllow,
    strippedCommand,
    allowWrapperStripped,
  );
  if (allowMatch) {
    const override = dangerousCommandOverride(command, toolName, analysis);
    if (override) return override;

    return {
      kind: 'allow',
      extra: {
        decisionPoint: 'shell.rule_prefix.allow',
        explicitAllow: true,
      },
    };
  }

  // Step 3c: Per-subcommand allow — ALL top-level segments must be
  // independently allowed. Uses topLevelSegments (not executableSegments)
  // to ensure nested command substitutions like $(rm -rf /) are not
  // extracted as separate allow candidates.
  // 段階 3c: サブコマンドごとの allow — すべてのトップレベルセグメントがそれぞれ独立に許可されている必要がある。
  // executableSegments ではなく topLevelSegments を使い、$(rm -rf /) のような入れ子のコマンド置換が
  // 個別の allow 候補として取り出されないようにする。
  // 【補足】例: Bash(git status:*) と Bash(grep:*) が許可されていれば `git status | grep foo` は許可される。
  // subResults は現状、結果を記録しているだけで読み出されていない。
  if (analysis.blocksBroadAllow && hasMultipleTopLevel) {
    let allAllowed = true;
    const subResults = new Map<string, ToolPermissionResult>();

    for (const sub of topLevelSubs) {
      const strippedSub = stripSafeWrappers(sub);
      // SECURITY: Each sub-segment may itself contain execution boundaries
      // (e.g., command substitution). Must check per-segment blocksBroadAllow
      // so that `echo $(rm -rf x) | grep foo` is not allowed by echo:* + grep:*.
      // セキュリティ: 各セグメント自体が実行境界（コマンド置換など）を含みうる。セグメントごとに
      // blocksBroadAllow を確認し、`echo $(rm -rf x) | grep foo` が echo:* + grep:* で許可されないようにする。
      const subBlockCompound = scanShellShape(sub).blocksBroadAllow;
      const subWrapperStripped = stripWrapperHead(sub, ALLOW_WIDENING_WRAPPERS);
      const subAllowMatch = findMatchingContentRule(
        sub,
        allowRules,
        subBlockCompound,
        strippedSub,
        subWrapperStripped,
      );
      if (subAllowMatch) {
        subResults.set(sub, {
          kind: 'allow',
          extra: { decisionPoint: 'shell.subcommand_rule.allow' },
        });
      } else {
        allAllowed = false;
        break;
      }
    }

    if (allAllowed) {
      const override = dangerousCommandOverride(command, toolName, analysis);
      if (override) return override;

      return {
        kind: 'allow',
        extra: {
          decisionPoint: 'shell.subcommand_all.allow',
          explicitAllow: true,
        },
      };
    }
  }

  // Step 4: Read-only command auto-allow.
  // Before falling through to passthrough, check if the command is provably
  // read-only. This runs AFTER all deny/ask/allow rules and dangerous command
  // checks, so explicit rules always take precedence.
  // Pass pre-computed analysis to avoid redundant shell-shape scanning.
  // 段階 4: 読み取り専用コマンドの自動許可。
  // passthrough に落ちる前に、コマンドが読み取り専用だと証明できるか確認する。これはすべての
  // deny/ask/allow ルールと危険コマンドのチェックの「後」に実行されるので、明示的なルールが常に優先される。
  // 事前計算済みの解析結果を渡し、シェル構造の重複スキャンを避ける。
  const readOnlyDecision = checkReadOnlyShellCommand(
    command,
    analysis,
    readOnlyContext,
  );
  if (readOnlyDecision.readonly) {
    // Final safety net: check dangerous command override even for read-only
    // 最後の安全網: 読み取り専用でも危険コマンドの上書きチェックを行う
    const override = dangerousCommandOverride(command, toolName, analysis);
    if (override) return override;

    // Path constraints: if cwd is provided, verify all read paths are within
    // allowed working directories. This prevents auto-allowing commands that
    // read sensitive files outside the workspace (e.g., cat ~/.ssh/id_rsa).
    // パス制約: cwd が与えられていれば、読み取るすべてのパスが許可された作業ディレクトリ内にあるか確認する。
    // これにより、ワークスペース外の機密ファイルを読むコマンド（例: cat ~/.ssh/id_rsa）の自動許可を防ぐ。
    // 【補足】Extract<Union, 条件> は、ユニオン型から条件に合うメンバーだけを取り出す型（ここでは kind が deny / ask のもの）。
    if (permissionCwd && executionCwd) {
      const segments = readOnlyDecision.segments;
      let allPathsAllowed = true;
      let denyDecision:
        | Extract<ToolPermissionResult, { kind: 'deny' }>
        | undefined;
      let askDecision:
        | Extract<ToolPermissionResult, { kind: 'ask' }>
        | undefined;

      // Must check ALL segments (not short-circuit) to find the strictest behavior
      // 最も厳しい結果を見つけるため、短絡せずにすべてのセグメントを確認する
      // 【補足】`??=` は「左辺が null/undefined のときだけ代入」。最初に見つかった deny/ask を保持する。
      for (const segment of segments) {
        const trimmed = segment.trim();
        if (!trimmed) continue;
        const r = checkReadOnlyShellPathConstraints(
          trimmed,
          context,
          executionCwd,
          permissionCwd,
        );
        if (r.allowed === false) {
          allPathsAllowed = false;
          if (r.decision?.kind === 'deny') {
            denyDecision ??= r.decision;
          } else if (r.decision?.kind === 'ask') {
            askDecision ??= r.decision;
          } else if (r.behavior === 'deny') {
            denyDecision ??= {
              kind: 'deny',
              extra: {
                denialReason: {
                  message: r.reason,
                  attribution: {
                    type: 'other',
                    reason: 'Path constraint: read target denied',
                  },
                  denialKind: 'permission-rule',
                  decisionPoint: 'shell.readonly_path.deny',
                },
                decisionPoint: 'shell.readonly_path.deny',
              },
            };
          }
        }
      }

      if (allPathsAllowed) {
        return {
          kind: 'allow',
          extra: { decisionPoint: 'shell.readonly.allow' },
        };
      }
      // Path constraint failed — honor deny if any segment targeted a denied path
      // パス制約に失敗 — いずれかのセグメントが拒否されたパスを対象にしていれば deny に従う
      if (denyDecision) {
        // The decision may come from the path check itself, which names its own
        // point; only unnamed ones are attributed here.
        // この判定はパスチェック自体から来ていることがあり、その場合は自身の判定ポイント名を持つ。
        // 名前のないものだけ、ここで帰属させる。
        return {
          ...denyDecision,
          extra: {
            ...denyDecision.extra,
            decisionPoint:
              denyDecision.extra?.decisionPoint ?? 'shell.readonly_path.deny',
          },
        };
      }
      if (askDecision) {
        const suggestions = [
          ...suggestionForExactCommand(toolName, command),
          ...(askDecision.suggestions ?? []),
        ];
        // A workingDir attribution says "outside the working directory", which is
        // the reason this step is asking at all — keep the shell-level framing.
        // workingDir の帰属は「作業ディレクトリ外」を意味し、まさにこの段階が確認を求める理由そのもの —
        // シェルレベルの説明に置き換える。
        const keepAttribution =
          askDecision.reason.attribution.type !== 'workingDir';
        return {
          ...askDecision,
          reason: {
            ...askDecision.reason,
            message:
              askDecision.reason.message ||
              `Read-only command reads a path that requires confirmation: ${command}`,
            attribution: keepAttribution
              ? askDecision.reason.attribution
              : {
                  type: 'other',
                  reason: 'Read-only command reads outside the workspace',
                },
            decisionPoint:
              askDecision.reason.decisionPoint ?? 'shell.readonly_path.ask',
          },
          suggestions,
        };
      }
      // Ambiguous path extraction failures fall through to the normal Bash prompt.
      // 曖昧なパス抽出の失敗は、通常の Bash のプロンプトにフォールスルーする。
      return {
        kind: 'ask',
        reason: {
          message: `Read-only command reads paths outside workspace: ${command}`,
          attribution: {
            type: 'other',
            reason: 'Read-only command path extraction was ambiguous',
          },
          decisionPoint: 'shell.readonly_outside_workspace.ask',
        },
        suggestions: suggestionForExactCommand(toolName, command),
      };
    } else {
      // No cwd provided — allow without path constraints (backward compat)
      // cwd が与えられていない — パス制約なしで許可する（後方互換）
      return {
        kind: 'allow',
        extra: { decisionPoint: 'shell.readonly_no_cwd.allow' },
      };
    }
  }

  // Step 4.5: Shell output redirection writes a file, so permission must be
  // checked against the write-path domain before falling back to a plain Bash
  // prompt.
  // 段階 4.5: シェルの出力リダイレクトはファイルに書き込むので、単なる Bash のプロンプトに
  // フォールバックする前に、書き込みパスの権限ドメインで権限を確認する必要がある。
  // 【補足】書き込み先ごとに checkWritePermissionForPath()（ファイル書き込みツールと同じ判定）を呼ぶ。
  // 書き込み先が不明（変数を含む等）な場合は、preserveProtectedPathAsk のとき以外は個別チェックせず「不明」として ask にする。
  if (permissionCwd && executionCwd) {
    const extracted = findOutputWriteTargets(command, executionCwd);
    const unknownTargets = !extracted || extracted.hasUnknownTargets;
    const writeTargets =
      extracted && (preserveProtectedPathAsk || !unknownTargets)
        ? extracted.targets
        : [];
    let denyDecision:
      | Extract<ToolPermissionResult, { kind: 'deny' }>
      | undefined;
    let askDecision: Extract<ToolPermissionResult, { kind: 'ask' }> | undefined;
    for (const target of writeTargets) {
      const decision = checkWritePermissionForPath(
        target.path,
        context,
        permissionCwd,
      );
      if (decision.kind === 'deny') {
        denyDecision ??= decision;
      } else if (decision.kind === 'ask') {
        const decorated = {
          ...decision,
          reason: {
            ...decision.reason,
            blockedPath: decision.reason.blockedPath ?? target.path,
          },
        };
        askDecision = preserveProtectedPathAsk
          ? preferAutoPathAsk(askDecision, decorated)
          : (askDecision ?? decorated);
      }
    }
    if (denyDecision) {
      return {
        ...denyDecision,
        extra: {
          ...denyDecision.extra,
          decisionPoint:
            denyDecision.extra?.decisionPoint ?? 'shell.write_path.deny',
        },
      };
    }
    if (
      unknownTargets &&
      !(
        preserveProtectedPathAsk &&
        askDecision &&
        autoPathAskPriority(askDecision) > 0
      )
    ) {
      // Same hole as the no-match fallback: an 'other' ask is endorsable, so a
      // dangerous command must leave as a safety objection instead.
      // no-match のフォールバックと同じ穴: 'other' の ask は（ツールレベルの allow で）承認されうるので、
      // 危険なコマンドは安全性の異議（safety objection）として返さなければならない。
      // 【補足】fillableByAllow: true は「ツールレベルの allow ルールがあれば、この ask を allow で埋めてよい」という印【推測】。
      const override = dangerousCommandOverride(command, toolName, analysis);
      if (override) return override;
      return {
        kind: 'ask',
        reason: {
          message: `Allow ${toolName} to run: ${command}?`,
          attribution: {
            type: 'other',
            reason: 'Shell redirection targets could not be determined',
          },
          decisionPoint: 'shell.write_target_unknown.ask',
        },
        extra: { fillableByAllow: true },
        suggestions: suggestionForExactCommand(toolName, command),
      };
    }
    if (askDecision) {
      return {
        ...askDecision,
        reason: {
          ...askDecision.reason,
          message:
            askDecision.reason.message ||
            `Shell command writes to a path that requires confirmation: ${command}`,
          decisionPoint:
            askDecision.reason.decisionPoint ?? 'shell.write_path.ask',
        },
        suggestions: unknownTargets
          ? suggestionForExactCommand(toolName, command)
          : suggestionsForShellOutputWrite(
              toolName,
              command,
              analysis.blocksBroadAllow,
              writeTargets,
              askDecision.suggestions,
            ),
      };
    }
  }

  // Step 5: Nothing matched — ask, offering the narrowest rule that would cover
  // this command next time. A dangerous command must not ride a tool-level
  // allow endorsement out of this fallback: the override makes the ask a safety
  // objection, so the prompt always happens (the old outer guard did this for
  // recorded allows).
  // 段階 5: 何にも一致しなかった — ask し、次回このコマンドをカバーできる最も狭いルールを提案する。
  // 危険なコマンドが、このフォールバックからツールレベルの allow の承認に乗って通ってはならない:
  // 上書きにより ask が安全性の異議になるので、プロンプトは必ず表示される（以前は外側のガードが
  // 記録済みの allow に対してこれを行っていた）。
  const fallbackOverride = dangerousCommandOverride(
    command,
    toolName,
    analysis,
  );
  if (fallbackOverride) return fallbackOverride;

  let suggestions;
  if (analysis.blocksBroadAllow) {
    // Commands with execution boundaries: only suggest exact match.
    // 実行境界のあるコマンド: 完全一致のみを提案する。
    suggestions = suggestionForExactCommand(toolName, command);
  } else {
    // Single commands: prefer prefix rule (broader, covers future invocations
    // with same root), fall back to exact command if no prefix can be extracted.
    // 単一コマンド: 接頭辞ルール（より広く、同じ起点の今後の呼び出しもカバーする）を優先し、
    // 接頭辞が取り出せなければ完全一致のコマンドにフォールバックする。
    // 【補足】優先順: 2 単語（"git commit:*"）→ 1 単語（"npm:*"）→ 完全一致。
    const twoWordPrefix = getSimpleCommandPrefix(command);
    if (twoWordPrefix) {
      suggestions = suggestionForPrefix(toolName, twoWordPrefix);
    } else {
      const oneWordPrefix = getFirstWordPrefix(command);
      if (oneWordPrefix) {
        suggestions = suggestionForPrefix(toolName, oneWordPrefix);
      } else {
        suggestions = suggestionForExactCommand(toolName, command);
      }
    }
  }

  return {
    kind: 'ask',
    reason: {
      message: `Allow ${toolName} to run: ${command}?`,
      attribution: { type: 'other', reason: 'No rule covers this command' },
      decisionPoint: 'shell.no_match.ask',
    },
    extra: { fillableByAllow: true },
    suggestions,
  };
}
