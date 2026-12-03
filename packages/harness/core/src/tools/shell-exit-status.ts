/**
 * @license
 * Copyright 2026 Google LLC
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: シェルコマンドの終了コード（exit code）とシグナルを解釈し、
// モデルに「失敗（isError）」として伝えるか、「想定内の非ゼロ終了（例: grep のマッチなし）」として伝えるかを決める。
// 例えば `grep foo file` が exit 1 を返すのは「見つからなかった」という正常な答えであり、エラー扱いすると
// モデルが不要なリトライや誤った原因調査を始めてしまう。それを防ぐのが目的。
// 主な呼び出し元: shell.ts（interpretShellExitStatus）、powerShell.ts（interpretKnownShellExitStatus）、
// user-shell-command-runner.ts（shellStatusText）など。
import {
  findGitSubcommand,
  getEffectiveCommandDetail,
  normalizeCommand,
  stripShellWrapper,
} from '../utils/shell-utils.js';
import { stripSafeWrappers } from './shell-permissions/shellPermissions.js';

/**
 * The mutually exclusive result fields a shell-family payload carries: a failure
 * sets `isError`, an expected non-zero exit sets `returnCodeInterpretation`, and
 * a plain success sets neither. Declared once, and produced only by
 * `interpretShellExitStatus`, so the two fields cannot drift apart between the
 * payload types that spread them in.
 *
 * 日本語
 * シェル系ツールの結果ペイロードが持つ、互いに排他的な 2 つのフィールド。
 * 失敗なら `isError`、想定内の非ゼロ終了なら `returnCodeInterpretation`（その意味の説明文）を設定し、
 * 単純な成功ならどちらも設定しない。定義をここ 1 か所にまとめ、生成も `interpretShellExitStatus` だけが行うことで、
 * これをスプレッド構文で取り込む各ペイロード型の間で 2 つのフィールドの扱いがずれないようにしている。
 * 【補足】`isError?: true` は「true か未設定」しか取れないリテラル型。false を明示的に入れる余地をなくしている。
 */
export interface ShellExitStatusFields {
  isError?: true;
  returnCodeInterpretation?: string;
}

/**
 * Commands that document exit 1 as a normal answer, and what it means. `git`
 * entries use a `git <subcommand>` composite key so subcommand semantics
 * register the same way plain commands do. Exit codes >= 2 stay errors: for
 * every command here that is a usage or I/O failure, not an answer.
 *
 * 日本語
 * exit 1 を「正常な答え」としてドキュメント化しているコマンドと、その意味の対応表。
 * `git` 系は `git <サブコマンド>` という複合キーで登録し、通常のコマンドと同じ仕組みで扱えるようにしている。
 * exit 2 以上は引き続きエラー扱い: ここに載っているどのコマンドでも、それは使い方の誤りや I/O 障害であって答えではないため。
 */
const EXPECTED_EXIT_ONE = new Map<string, string>([
  ['grep', 'No matches found'],
  ['rg', 'No matches found'],
  ['egrep', 'No matches found'],
  ['fgrep', 'No matches found'],
  ['git grep', 'No matches found'],
  ['find', 'Some directories were inaccessible'],
  ['diff', 'Files differ'],
  ['git diff', 'Files differ'],
  ['test', 'Condition is false'],
  ['[', 'Condition is false'],
]);

// 【補足】上の表から git 系キーだけを抜き出し、サブコマンド名の配列にしたもの（例: ['grep', 'diff']）。
// getInterpreterKey() で findGitSubcommand() に渡し、`git -C dir diff` のような形からサブコマンドを特定する。
const GIT_SUBCOMMANDS = [...EXPECTED_EXIT_ONE.keys()]
  .filter((key) => key.startsWith('git '))
  .map((key) => key.slice('git '.length));

/**
 * Cheap prefilter: only these names can change the answer, so a command that
 * mentions none of them skips the shell parse entirely. Deliberately loose —
 * `npm test` passes it and then fails the real lookup — because its only job is
 * to keep the common failure (a build or test command exiting 1) off the parser.
 *
 * 日本語
 * 安価な事前フィルタ: 結果を変えうるのはこれらのコマンド名だけなので、どれも含まないコマンドはシェル構文解析を丸ごと省略する。
 * 意図的に緩くしてある — `npm test` は（"test" を含むので）このフィルタを通過し、その後の本当の照合で外れる —
 * なぜなら役割は、よくある失敗（ビルドやテストのコマンドが exit 1 で終わるケース）を重いパーサーに通さないことだけだから。
 * 【補足】生成される正規表現は概ね `(?:^|[\s;&|(])(?:grep|rg|...|\[)(?=$|[\s;&|)])` のような形。
 * コマンド名の前後が空白・`;`・`&`・`|`・括弧・行頭/行末であることを要求する。
 * `[` などの正規表現メタ文字は replace() でエスケープしている。
 */
const INTERPRETED_COMMAND_PREFILTER = new RegExp(
  `(?:^|[\\s;&|(])(?:${[...EXPECTED_EXIT_ONE.keys()]
    .map((key) => key.split(' ')[0])
    .map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('|')})(?=$|[\\s;&|)])`,
);

/**
 * The lookup key for a command's exit-code semantics: the effective command's
 * normalized name, or `git <subcommand>` for git.
 *
 * The whitespace-split fallbacks are not dead weight: `parseBashCommandDetails`
 * returns null until the tree-sitter grammar finishes loading, so the first
 * calls in a process get no parse at all. Splitting on whitespace still resolves
 * the plain `grep needle file` shape correctly, and anything it gets wrong just
 * misses the map and reports the plain failure.
 *
 * 日本語
 * コマンドの終了コード解釈に使う照合キーを求める: 実際に実行されるコマンド（effective command）の正規化名、
 * git の場合は `git <サブコマンド>`。
 *
 * 空白分割によるフォールバックは無駄ではない: `parseBashCommandDetails` は tree-sitter の文法（grammar）の
 * 読み込みが終わるまで null を返すため、プロセス起動直後の数回の呼び出しでは構文解析結果がまったく得られない。
 * 空白分割でも素朴な `grep needle file` の形なら正しく判定でき、誤判定したものは表に載っていないだけで
 * 通常の失敗として報告されるだけ（安全側に倒れる）。
 * 【補足】処理手順:
 *   1. stripShellWrapper() で `bash -c "..."` のような外側のラッパーを外す
 *   2. stripSafeWrappers() で `timeout 10 grep ...` のような安全なラッパーコマンドを外す
 *   3. 構文解析で実効コマンド名を得る（失敗したら先頭トークンを正規化して使う）
 *   4. git なら引数からサブコマンドを探して `git diff` などのキーにする
 */
function getInterpreterKey(command: string): string {
  // Parse as bash: the shell tool runs Git Bash even on Windows, and leaving the
  // parser unset would spawn PowerShell on this path.
  // bash として解析する: シェルツールは Windows でも Git Bash で実行するため。パーサー種別を未指定にすると、
  // この経路で PowerShell（の解析プロセス）が起動されてしまう。
  const strippedCommand = stripSafeWrappers(stripShellWrapper(command));
  const detail = getEffectiveCommandDetail(strippedCommand, 'bash');
  const name =
    detail?.name ??
    normalizeCommand(strippedCommand.trim().match(/^\S+/)?.[0] ?? '');
  if (name !== 'git') return name;

  // findGitSubcommand expects the argv form, with the command itself at [0].
  // findGitSubcommand は argv 形式（[0] にコマンド名自身が入る配列）を期待している。
  const args = detail?.args ?? strippedCommand.trim().split(/\s+/).slice(1);
  const { subcommand } = findGitSubcommand(['git', ...args], GIT_SUBCOMMANDS);
  return subcommand ? `git ${subcommand}` : 'git';
}

/**
 * Interprets the final shell status using the effective command's documented
 * exit-code semantics. This intentionally does not inspect stdout/stderr:
 * output text is not a reliable process-status signal.
 *
 * 日本語
 * 実効コマンドについてドキュメント化された終了コードの意味に基づき、シェルの最終ステータスを解釈する。
 * 意図的に stdout/stderr は見ない: 出力テキストはプロセスの状態を示す信号として信頼できないため。
 * 【補足】判定順序:
 *   1. シグナルで終了 → 常にエラー
 *   2. exit 0（または null）→ 成功（空オブジェクト）
 *   3. exit が 1 以外、または事前フィルタに引っかからない → エラー
 *   4. exit 1 で、表に載ったコマンドなら returnCodeInterpretation を返し、載っていなければエラー
 * shell.ts の実行完了処理から呼ばれ、結果はツール結果の表示やモデルへの返却文に反映される。
 */
export function interpretShellExitStatus(
  command: string,
  exitCode: number | null,
  signal: number | null,
): ShellExitStatusFields {
  // A signal is a hard failure regardless of which command ran.
  // シグナル（SIGKILL など）による終了は、どのコマンドであっても明確な失敗とみなす。
  if (signal !== null) {
    return { isError: true };
  }

  // Exit 0 is always a success, so skip the shell parse on the dominant path.
  // exit 0 は常に成功。最も多いこの経路ではシェル構文解析を省略する。
  if (exitCode === null || exitCode === 0) {
    return {};
  }

  if (exitCode !== 1 || !INTERPRETED_COMMAND_PREFILTER.test(command)) {
    return { isError: true };
  }

  const message = EXPECTED_EXIT_ONE.get(getInterpreterKey(command));
  return message ? { returnCodeInterpretation: message } : { isError: true };
}

/** Shell-specific parsers supply a verified command identity, never source text. （シェル固有のパーサーが検証済みのコマンド識別子を渡す。ソース文字列は渡さない。） */
// 【補足】PowerShell など bash 以外のシェル向けの版。呼び出し側（powerShell.ts）が自前の解析で
// コマンド名（key）を特定済みなので、ここでは文字列解析を行わない。Windows 固有の特例:
//   - robocopy: exit 1〜7 は「コピー失敗なし」（robocopy はビットフラグで結果を返し、8 以上が失敗）
//   - msiexec: 3010=成功・再起動が必要、1641=成功・再起動を開始した
//   - findstr: exit 1 は「マッチなし」（Windows 版 grep）
export function interpretKnownShellExitStatus(
  key: string | undefined,
  exitCode: number | null,
  signal: number | null,
): ShellExitStatusFields {
  if (signal !== null) return { isError: true };
  if (exitCode === null || exitCode === 0) return {};
  if (key === 'robocopy' && exitCode > 0 && exitCode < 8)
    return {
      returnCodeInterpretation: 'Copy completed without a copy failure.',
    };
  if (key === 'msiexec' && (exitCode === 3010 || exitCode === 1641))
    return {
      returnCodeInterpretation:
        exitCode === 3010
          ? 'The operation succeeded and a restart is required.'
          : 'The operation succeeded and initiated a restart.',
    };
  const message =
    exitCode === 1 && key
      ? key === 'findstr'
        ? 'No matches found'
        : EXPECTED_EXIT_ONE.get(key)
      : undefined;
  return message ? { returnCodeInterpretation: message } : { isError: true };
}

/**
 * Renders the deterministic process-status lines for a failed command. Shared
 * so every shell-family tool reports the same wording to the model.
 *
 * 日本語
 * 失敗したコマンドについて、決定的な（毎回同じ形式の）プロセス状態行を生成する。
 * 共通化してあるので、どのシェル系ツールもモデルに同じ文言で報告する。
 * 【補足】例: "Exit code 2" や "Signal: 9"。どちらにも該当しなければ undefined。
 */
export function formatShellExitStatusPrefix(
  exitCode: number | null,
  signal: number | null,
): string | undefined {
  const lines: string[] = [];
  if (exitCode !== null && exitCode !== 0) lines.push(`Exit code ${exitCode}`);
  if (signal !== null) lines.push(`Signal: ${signal}`);
  return lines.length > 0 ? lines.join('\n') : undefined;
}

/**
 * The one line of status a shell-family tool shows the model: a failure reports
 * the deterministic exit status, an expected non-zero exit reports what it
 * means. Never both — they say the same thing.
 *
 * 日本語
 * シェル系ツールがモデルに見せる 1 行のステータス: 失敗なら決定的な終了状態を、
 * 想定内の非ゼロ終了ならその意味を報告する。両方は出さない — 同じことを言っているので。
 */
export function shellStatusText(
  fields: ShellExitStatusFields,
  exitCode: number | null,
  signal: number | null,
): string | undefined {
  return fields.isError
    ? formatShellExitStatusPrefix(exitCode, signal)
    : fields.returnCodeInterpretation;
}

/** Prepends the status lines unless `content` already leads with them. （`content` の先頭に既にステータス行が付いていない場合だけ、先頭に追加する。） */
// 【補足】`${content}\n` と `${prefix}\n` で比較しているのは、"Exit code 1" が "Exit code 12" の
// 前方一致と誤判定されるのを防ぐため（行単位での一致を確認している）。
export function prependShellExitStatus(
  content: string,
  exitCode: number | null,
  signal: number | null,
): string {
  const prefix = formatShellExitStatusPrefix(exitCode, signal);
  if (!prefix || `${content}\n`.startsWith(`${prefix}\n`)) {
    return content;
  }
  return content ? `${prefix}\n${content}` : prefix;
}
