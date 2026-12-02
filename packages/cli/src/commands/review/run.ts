/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// `qwen review run`: execute a full /review non-interactively and report the
// verdict in a machine-readable way.
//
// The review pipeline already runs headless — `qwen --prompt "/review …"` expands
// the bundled skill, launches the dimension agents, and honors the approval mode.
// What that path does NOT give a caller is a contract: the verdict lives in the
// model's prose and in files whose names the caller would have to know, the exit
// code says nothing about the review's outcome, and a piped stdin silently
// defeats slash-command detection (the runner prepends piped input, and
// `isSlashCommand` requires the FIRST character to be `/`). Every consumer that
// wants "run a review, tell me what it decided" has been re-deriving those facts
// by scraping a terminal.
//
// This command is that contract, and nothing more: it assembles the /review
// invocation, runs the CLI's own non-interactive path in a child process with
// stdin closed, and then reads the verdict from the artifact `compose-review`
// wrote — the same JSON the skill treats as the verdict authority — rather than
// from anything the model said. Progress streams to stderr; stdout carries only
// the result; the exit code distinguishes "review completed" from "review never
// reached a verdict" from "blocking verdict" (opt-in via --fail-on).
//
// 日本語
// `qwen review run`: /review 全体を非対話で実行し、判定（verdict）を機械可読な形で報告する。
//
// レビューのパイプライン自体は既にヘッドレスで動く。`qwen --prompt "/review …"` は同梱スキルを展開し、観点別の
// エージェントを起動し、承認モードに従う。その経路が呼び出し側に与え「ない」のは契約である: 判定はモデルの文章や、
// 呼び出し側が名前を知っていなければならないファイルの中にあり、終了コードはレビューの結果について何も語らず、
// パイプされた stdin はスラッシュコマンドの検出を黙って無効にする（ランナーはパイプ入力を先頭に付け、`isSlashCommand` は
// 「最初の」文字が `/` であることを要求する）。「レビューを実行し、何を判定したか教えて」を望むすべての利用者は、
// 端末をスクレイピングしてそれらの事実を導き直してきた。
//
// このコマンドはその契約であり、それ以上のものではない: /review の呼び出しを組み立て、stdin を閉じた子プロセスで
// CLI 自身の非対話経路を走らせ、その後、モデルが言ったことからではなく `compose-review` が書いた成果物
// （スキルが判定の権威として扱うのと同じ JSON）から判定を読む。進捗は stderr に流れ、stdout は結果だけを運び、
// 終了コードは「レビュー完了」「レビューが判定に到達しなかった」「ブロッキングな判定」（--fail-on で有効化）を区別する。
//
// 【補足】このファイルの役割: `qwen review run [target]` サブコマンドの実装（review.ts で `.command(runCommand)` として登録）。
// CI などから「PR をレビューして結果を終了コードで返す」ために使う。全体の流れ:
//   1. buildReviewPrompt() で `/review <target> --effort … --comment …` を組み立てる
//   2. 自分自身の CLI（process.argv[1]）を `--prompt` 付きで子プロセスとして detached で起動（runReview）
//   3. 子の実行中、250ms ごとに `.qwen/tmp` をポーリングし、compose-review が書く判定 JSON と
//      停止サイドカー（stop.json）を runId で照合しながらスナップショットする（子が終了前に掃除で消すため）
//   4. タイムアウトや親へのシグナルでは子のプロセスグループごと kill する
//   5. 終了後、判定から RunReviewResult を作り、exitCodeFor() で 0/1/3 を決めて出力する
// 子への環境変数 QWEN_REVIEW_RUN_ID（実行ごとの乱数）で、並行実行の成果物を取り違えないようにしている。

import type { CommandModule } from 'yargs';
import {
  APPROVAL_MODES,
  isUnusableScriptEntry,
} from '@qwen-code/qwen-code-core';
import { spawn, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, normalize, resolve } from 'node:path';
import {
  writeStdoutLine,
  writeStderrLineSafe,
} from '../../utils/stdioHelpers.js';
import { REVIEW_TMP_DIR, REVIEWS_DIR, repoRelativeOf } from './lib/paths.js';
import { safeTarget } from '../../utils/paths.js';
import { gitOpt } from './lib/git.js';
import { EFFORT_LEVELS, parseReviewArgs } from './parse-args.js';
import {
  DEADLINE_ENV,
  DEFAULT_ROUND_SECONDS,
  RESERVE_ENV,
  planReserveSeconds,
  resolveReviewDeadline,
} from './lib/deadline.js';

// 【補足】handler が yargs の argv から組み立てる引数。failOn はリテラル型のユニオン（'none' か 'request-changes' のみ）。
// timeoutExplicit は --timeout-minutes が明示されたか（明示時だけ子に期限と予備時間を渡す）。
export interface RunReviewArgs {
  target?: string;
  effort?: string;
  comment: boolean;
  resume: boolean;
  json: boolean;
  failOn: 'none' | 'request-changes';
  timeoutMinutes: number;
  timeoutExplicit: boolean;
  approvalMode: string;
  quiet: boolean;
}

/**
 * The composed-verdict fields this command republishes (see compose-review).
 * `findings`, `model`, and `disclosures` (named by #7981) are deliberately
 * absent: compose-review does not emit them as discrete fields, so there is
 * nothing to republish until the composed artifact grows them.
 *
 * 日本語
 * このコマンドが再公開する、合成済み判定のフィールド（compose-review 参照）。`findings`、`model`、`disclosures`
 * （#7981 が挙げたもの）は意図的に含めていない: compose-review はそれらを個別のフィールドとして出力しないので、
 * 合成成果物がそれらを持つようになるまで再公開するものが無い。
 */
interface ComposedVerdict {
  event?: string;
  verdictLine?: string;
  baseEvent?: string;
  cappedBy?: string[];
  downgraded?: boolean;
  downgradedFrom?: string | null;
  remediation?: string[];
  waivedFixes?: string[];
}

// 【補足】`--json` 指定時に stdout へ出す結果の形（CI などの外部利用者との契約）。completed が判定到達の有無、
// event は判定イベントで、compose-review.ts の ReviewEvent 型（'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT'）の値をとる。
export interface RunReviewResult {
  completed: boolean;
  event: string | null;
  verdictLine: string | null;
  baseEvent: string | null;
  cappedBy: string[];
  downgraded: boolean;
  downgradedFrom: string | null;
  remediation: string[];
  /**
   * The repairs compose-review named and withheld: a FIX the wall would
   * refuse, or a selection-drift note, whose repair is not a mid-round one.
   *
   * 日本語
   * compose-review が名指ししたうえで差し控えた修正: 時間の壁が拒否する FIX や、選定のずれの注記で、
   * その修正がラウンド途中で行うものではないもの。
   */
  waivedFixes: string[];
  composedPath: string | null;
  /**
   * The exact `.qwen/tmp` filename this run's target class pins — named in
   * the result so a completed-but-uncaptured review (a naming drift between
   * this pin and the skill's template) is diagnosable after Step 9 has
   * swept the directory that would show the near-miss.
   *
   * 日本語
   * この実行の対象の種類が固定する、`.qwen/tmp` 内の正確なファイル名。結果に含めておくことで、完了したのに
   * 捕捉できなかったレビュー（この固定名とスキルのテンプレートの間の命名のずれ）を、惜しくも外れた名前を示すはずの
   * ディレクトリを Step 9 が掃除した後でも診断できる。
   */
  expectedComposedName: string;
  reportPath: string | null;
  childExitCode: number | null;
  childSignal: string | null;
  timedOut: boolean;
  durationMs: number;
}

/**
 * What a `review run` target IS, in the child's own terms. Classified by the
 * child's parser, not a local regex: the child names its artifacts after
 * what `parse-args` decided, so any second classifier here diverges exactly
 * where the shapes get interesting — `/pull/9014/files` (a PR to the parser,
 * unmatched by a $-anchored regex), `0042` (the parser writes `pr-42-`, a
 * verbatim pin looks for `pr-0042-`), `docs/pull/42` (a file path to the
 * parser). A run whose pin disagrees with the child reports a completed
 * review as "no verdict was produced".
 *
 * 日本語
 * `review run` の対象が「何であるか」を、子プロセス自身の言葉で表す。ローカルの正規表現ではなく子のパーサーで分類する:
 * 子は `parse-args` が決めた内容に基づいて成果物に名前を付けるので、ここに 2 つ目の分類器を置くと、形が微妙になる
 * まさにその所で食い違う。`/pull/9014/files`（パーサーにとっては PR だが、$ で終端を固定した正規表現には一致しない）、
 * `0042`（パーサーは `pr-42-` と書くが、逐語的な固定名は `pr-0042-` を探す）、`docs/pull/42`（パーサーにとってはファイルパス）。
 * 固定名が子と食い違う実行は、完了したレビューを「判定が作られなかった」と報告してしまう。
 * 【補足】判別可能なユニオン型。kind が 'pr' なら number、'file' なら base（成果物名に使う平坦化済みのトークン）を持つ。
 */
export type RunTargetClass =
  | { kind: 'pr'; number: string }
  | { kind: 'file'; base: string }
  | { kind: 'local' };

/**
 * The repo-relative, normalised spelling of a user-typed path — the same
 * identity `capture-local --file` derives before the child names anything.
 *
 * Falls back to a plain normalisation when the repo root cannot be resolved
 * (no git, a detached invocation): the pin is then whatever the token
 * spells, which is the pre-canonicalisation behaviour and no worse than it.
 *
 * 日本語
 * 利用者が入力したパスの、リポジトリ相対で正規化された綴り。子が何かに名前を付ける前に `capture-local --file` が
 * 導くのと同じ識別子である。
 *
 * リポジトリのルートが解決できない場合（git が無い、切り離された呼び出し）は単純な正規化に戻る: その場合の固定名は
 * トークンの綴りそのままで、これは正規化導入前の挙動であり、それより悪くはない。
 */
function repoRelative(target: string): string {
  const normalised = normalize(target).replace(/^\.\//, '');
  const root = gitOpt('rev-parse', '--show-toplevel');
  if (root === null) return normalised;
  // Shared with `capture-local`'s own pathspec derivation (`repoRelativeOf`
  // in lib/paths.ts) so the pin and the artifact it waits for cannot spell
  // one file two ways — see that function for the two corners, a symlinked
  // root prefix and a root-level `..foo.ts`, that a re-derivation here got
  // wrong. A path genuinely outside the repo has no repo-relative spelling;
  // leave it as the user typed it rather than pinning on a `..` walk.
  // `capture-local` 自身の pathspec の導出（lib/paths.ts の `repoRelativeOf`）と共有しているので、固定名とそれが待つ
  // 成果物が 1 つのファイルを 2 通りに綴ることはない。ここでの導き直しが誤った 2 つの隅（シンボリックリンクを含む
  // ルートの接頭辞と、ルート直下の `..foo.ts`）についてはその関数を参照。本当にリポジトリ外のパスはリポジトリ相対の
  // 綴りを持たないので、`..` をたどった形で固定するのではなく、利用者が入力したままにする。
  const { rel, escapes } = repoRelativeOf(root, normalised);
  return escapes ? normalised : rel;
}

// 【補足】対象文字列を parse-args.ts の parseReviewArgs() で分類する。PR 番号/URL → pr、ファイル → file
// （リポジトリ相対に正規化し safeTarget で平坦化した名前）、それ以外や省略 → local。
export function classifyRunTarget(target?: string): RunTargetClass {
  if (!target) return { kind: 'local' };
  const { target: t } = parseReviewArgs(target);
  if (t.type === 'pr-number' || t.type === 'pr-url') {
    return { kind: 'pr', number: String(t.number) };
  }
  if (t.type === 'file') {
    // The skill's `{target}` token for a file review is the file's
    // repo-relative path put through `safeTarget` — the same normalization
    // the CLI applies when it derives filenames — so that is the identity
    // the child's artifact names carry. It used to be the BASENAME, and the
    // two diverge for every file in a subdirectory: the child would write
    // `qwen-review-src_index.ts-composed.json` while the parent polled
    // `qwen-review-index.ts-composed.json`, never matched, and reported "no
    // composed verdict was produced" over a review that had already run (and
    // with `--comment`, already posted). Trailing slashes are stripped
    // first: a tab-completed `src/` classifies as a file target and reviews
    // the directory, and the empty remainder would pin a name no child
    // artifact can ever carry.
    // The token is CANONICALISED before flattening, because the child
    // canonicalises too: `capture-local --file` resolves the path against
    // the caller's directory and re-bases it on the repo root, and SKILL.md
    // names the artifacts from THAT. Flattening the raw token agreed only
    // when the user typed the canonical repo-relative spelling — an absolute
    // path, a `src/../src/foo.ts`, or a path typed from a subdirectory each
    // produced a pin the child never writes: the same never-matching poll
    // this pin was just fixed to avoid, for a new input class.
    //
    // Trailing FORWARD slashes only: the child's derivation never strips,
    // and on POSIX a backslash is an ordinary filename character — stripping
    // it spelled one file two ways (a file literally named `notes\` pinned
    // `notes` while every child artifact carried `notes_`), so the poll
    // never matched and a review that ran — and with --comment posted —
    // reported no verdict, every run, for that target. On Windows
    // `resolve` normalizes a trailing backslash away, so nothing needs it
    // stripped here.
    //
    // 日本語
    // ファイルレビューに対するスキルの `{target}` トークンは、ファイルのリポジトリ相対パスを `safeTarget` に通したもの
    // （CLI がファイル名を導くときに適用するのと同じ正規化）なので、子の成果物名が持つのはその識別子である。以前は
    // 「ベース名」で、サブディレクトリ内のすべてのファイルで両者が食い違った: 子は `qwen-review-src_index.ts-composed.json` を
    // 書く一方、親は `qwen-review-index.ts-composed.json` をポーリングし続けて一致せず、既に実行済みの（`--comment` 付きなら
    // 既に投稿済みの）レビューについて「合成済み判定が作られなかった」と報告していた。末尾のスラッシュは先に取り除く:
    // タブ補完された `src/` はファイル対象に分類されてディレクトリをレビューし、空の残りはどの子の成果物も持ちえない名前を固定してしまう。
    // トークンは平坦化の前に「正規化」する。子も正規化するからである: `capture-local --file` はパスを呼び出し側の
    // ディレクトリ基準で解決してリポジトリのルート基準に直し、SKILL.md は「それ」から成果物に名前を付ける。生のトークンを
    // 平坦化して一致したのは、利用者が正規のリポジトリ相対の綴りを入力した場合だけだった。絶対パス、`src/../src/foo.ts`、
    // サブディレクトリから入力したパスはどれも子が決して書かない固定名を生み、この固定名がちょうど避けるよう直された
    // 「決して一致しないポーリング」を、新しい入力の類で再発させた。
    //
    // 末尾の「スラッシュ（/）」だけを取り除く: 子の導出は取り除かず、POSIX ではバックスラッシュは普通のファイル名の文字である。
    // それを取り除くと 1 つのファイルが 2 通りに綴られ（文字どおり `notes\` という名前のファイルは `notes` を固定名にする一方、
    // 子の成果物はすべて `notes_` を持つ）、ポーリングは決して一致せず、実行された（--comment 付きなら投稿された）レビューが
    // その対象では毎回判定なしと報告された。Windows では `resolve` が末尾のバックスラッシュを正規化で消すので、
    // ここで取り除く必要は無い。
    const trimmed = t.path.replace(/\/+$/, '') || t.path;
    return { kind: 'file', base: safeTarget(repoRelative(trimmed)) };
  }
  return { kind: 'local' };
}

// 【補足】文字列中の正規表現の特殊文字をエスケープし、RegExp に埋め込んでも文字どおりに一致させる。
const escapeRe = (s: string): string =>
  s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/**
 * The one composed-verdict filename this run's target class produces, per
 * the skill's literal `--out .qwen/tmp/qwen-review-{target}-composed.json`
 * template: `pr-<n>` for a PR, the file's basename for a file review, the
 * fixed token `local` for a bare run. Exact names, not shape heuristics —
 * a name-shape pin (`(?!pr-\d+-)…`) rejected a file run's OWN artifact
 * whenever the reviewed file was named `pr-<digits>-…`, and conversely let
 * a PR pin claim that file run's artifact. Two concurrent `review run`s
 * share `.qwen/tmp`, and the pre-pin newest-composed scan captured the
 * OTHER run's verdict the moment it appeared (measured: two of three
 * parallel PR reviews republished a neighbour's `composedPath`).
 *
 * Known residual races, accepted — the pin separates composed FILENAMES,
 * which is as much identity as the child's naming carries; do not diagnose
 * any of these as a pin failure:
 *
 *  - same target twice (two bare runs, or the same PR twice) — the same
 *    filename, so whichever child composes last wins for both parents;
 *  - two FILE targets with different paths but one basename (a monorepo's
 *    two `index.ts`) — the child names by basename, so their filenames
 *    collide the same way;
 *  - a FILE target whose basename is literally `local` or `pr-<digits>` —
 *    its filename is byte-identical to the local/PR pin.
 *
 * Only a per-run nonce in the child's artifact names could key these
 * apart, and the bundled skill, not this command, would have to mint it.
 *
 * 日本語
 * この実行の対象の種類が生む、ただ 1 つの合成済み判定のファイル名。スキルの文字どおりの
 * `--out .qwen/tmp/qwen-review-{target}-composed.json` テンプレートに従う: PR なら `pr-<n>`、ファイルレビューなら
 * ファイルのベース名、引数なしの実行なら固定のトークン `local`。形の推測ではなく正確な名前を使う: 名前の形による固定
 * （`(?!pr-\d+-)…`）は、レビュー対象のファイル名が `pr-<数字>-…` のとき、ファイル実行の「自分自身の」成果物を拒否し、
 * 逆に PR の固定名がそのファイル実行の成果物を横取りした。並行する 2 つの `review run` は `.qwen/tmp` を共有し、固定名
 * 導入前の「最新の合成済みファイル」の走査は、「他の」実行の判定が現れた瞬間にそれを捕捉していた（計測: 3 つの並行した
 * PR レビューのうち 2 つが隣の `composedPath` を再公開した）。
 *
 * 既知の残存する競合（受け入れ済み）。固定名が区別するのは合成済みの「ファイル名」で、それは子の命名が持つ識別情報の
 * すべてである。以下のどれも固定名の失敗と診断しないこと:
 *
 *  - 同じ対象を 2 回（引数なしの実行 2 つ、または同じ PR を 2 回）— 同じファイル名なので、最後に合成した子が両方の親に勝つ。
 *  - パスは異なるがベース名が同じ 2 つのファイル対象（モノレポの 2 つの `index.ts`）— 子はベース名で名付けるので、
 *    ファイル名が同じように衝突する。
 *  - ベース名が文字どおり `local` や `pr-<数字>` のファイル対象 — そのファイル名は local/PR の固定名とバイト単位で同一になる。
 *
 * これらを区別できるのは子の成果物名に実行ごとのノンスを入れることだけで、それを発行すべきはこのコマンドではなく同梱スキルである。
 *
 * 【注意: 実装との差異】この JSDoc は内容上 composedNameFor() の説明だが、直後の stopNameFor() の JSDoc の直前に置かれている。
 * また「ファイルレビューならベース名」「子はベース名で名付ける」とあるが、classifyRunTarget() の現在の実装は
 * リポジトリ相対パスを safeTarget で平坦化した名前を使う（同関数内のコメント参照）。そのため「同じベース名の 2 ファイルが
 * 衝突する」という残存競合は、少なくともその形では当てはまらない可能性がある。
 * なお、ファイル名だけでは区別できない並行実行の問題は、現在は QWEN_REVIEW_RUN_ID（runId）の照合で別途防いでいる（readComposed 参照）。
 */
/** The stop sidecar's exact filename for a target class. （対象の種類ごとの、停止サイドカーの正確なファイル名） */
// 【補足】停止サイドカー（stop.json）は、capture 段階が「レビューするものが無い」（up-to-date、empty-diff など）と
// 判断したときに CLI が書くファイルで、親がその決定を読み取るために使う。
function stopNameFor(cls: RunTargetClass): string {
  // The capture's sidecar, not the plan: `--out` is the orchestrator's to
  // choose, so the plan has no name the parent can predict. This one is
  // derived from the same target the parent derives.
  // plan ではなく取得処理のサイドカーを使う: `--out` はオーケストレーターが選ぶので、plan には親が予測できる名前が無い。
  // こちらは親が導くのと同じ対象から導かれる。
  return `qwen-review-${planStemFor(cls)}-stop.json`;
}

/** The stop sidecar's verdict-bearing shape. （停止サイドカーのうち、判定を担う部分の形） */
interface StopVerdict {
  reason: string;
}

/**
 * The sidecar's verdict, fenced by the run that asks.
 *
 * Stamped by THIS run, or it is not this run's verdict. The name is a
 * flattened target token and that token is not injective, so a concurrent
 * review whose path flattens alike writes the same file — and its verdict
 * would decide this run's exit code. Absent stamp, foreign stamp,
 * unreadable or not JSON: no claim either way.
 *
 * 日本語
 * サイドカーの判定を、尋ねている実行で柵を張って読む。
 *
 * 「この」実行が刻印したものでなければ、この実行の判定ではない。名前は平坦化した対象のトークンで、そのトークンは
 * 単射ではないので、パスが同じように平坦化される並行レビューが同じファイルを書き、その判定がこの実行の終了コードを
 * 決めてしまう。刻印が無い、他の刻印、読めない、JSON でない: いずれもどちらとも主張しない（null）。
 */
function readStopSidecar(path: string, runId: string): StopVerdict | null {
  try {
    const stop = JSON.parse(readFileSync(path, 'utf8')) as {
      reason?: unknown;
      runId?: unknown;
    };
    if (stop.runId !== runId) return null;
    if (typeof stop.reason !== 'string' || stop.reason === '') return null;
    return { reason: stop.reason };
  } catch {
    return null;
  }
}

/**
 * The capture's own "nothing to review" verdict for this target, if it wrote
 * one this run.
 *
 * Read off a sidecar the CLI writes beside the plan, and fenced by the run
 * epoch the same way every other artifact here is: a stop left by an earlier
 * run must not make this one look decided. This POST-CLOSE read is only the
 * fallback — the sidecar is snapshotted in-run first, because a concurrent
 * run of the same target can truncate-overwrite the shared name (and a
 * same-stem cleanup sweep can unlink it) any time before this read: the
 * fence correctly refuses a foreign stamp, but that refusal turns a round
 * the capture decided into "Review did not complete".
 *
 * 日本語
 * この対象について、取得処理自身がこの実行で書いた「レビューするものが無い」という判定（あれば）。
 *
 * CLI が plan の隣に書くサイドカーから読み、ここの他のすべての成果物と同じ方法で実行起点の柵を張る: 以前の実行が
 * 残した停止で、この実行が決定済みに見えてはならない。この「終了後」の読み取りは予備にすぎない。サイドカーはまず
 * 実行中にスナップショットされる。同じ対象の並行実行は共有の名前を切り詰めて上書きでき（同じ語幹の掃除処理は削除できる）、
 * それはこの読み取りの前のいつでも起こりうるからである: 柵は他の刻印を正しく拒否するが、その拒否は取得処理が決定した
 * ラウンドを「Review did not complete」に変えてしまう。
 */
function nothingToReviewFrom(
  cls: RunTargetClass,
  cutoffMs: number,
  runId: string,
): StopVerdict | null {
  const found = newestArtifactSince(
    REVIEW_TMP_DIR,
    new RegExp(`^${escapeRe(stopNameFor(cls))}$`),
    cutoffMs,
  );
  if (!found) return null;
  return readStopSidecar(found.path, runId);
}

/** The `<target>` slot in the plan's filename, per target class. （対象の種類ごとの、plan のファイル名中の `<target>` 部分） */
function planStemFor(cls: RunTargetClass): string {
  switch (cls.kind) {
    case 'pr':
      return `pr-${cls.number}`;
    case 'file':
      return cls.base;
    case 'local':
    default:
      return 'local';
  }
}

// 【補足】合成済み判定のファイル名（上の長い JSDoc の説明対象）。compose-review が SKILL.md のテンプレートに従って書く名前と
// 一致していなければならない。composedPatternFor はそれを完全一致の正規表現にしたもの。
export function composedNameFor(cls: RunTargetClass): string {
  switch (cls.kind) {
    case 'pr':
      return `qwen-review-pr-${cls.number}-composed.json`;
    case 'file':
      return `qwen-review-${cls.base}-composed.json`;
    case 'local':
    default:
      return 'qwen-review-local-composed.json';
  }
}

export function composedPatternFor(cls: RunTargetClass): RegExp {
  return new RegExp(`^${escapeRe(composedNameFor(cls))}$`);
}

/**
 * The saved report under `.qwen/reviews/`, pinned as far as its naming
 * allows. PR reports reliably end `-pr-<n>.md`, and file reports carry the
 * target token in the same slot (`<date>-<time>-<target>.md`, the `.md` not
 * doubled) — so a file target named `pr-1234.md` claims its OWN report
 * instead of tripping the local branch's PR exclusion. Local report stems
 * are model-chosen (three date formats observed in one day), so a bare run
 * claims any report EXCEPT a PR-suffixed one — concurrent local runs can
 * still pool reports, and a PR run cannot be told from a file run whose
 * basename is `pr-<n>.md` by name alone. The report is informational; the
 * verdict (`composedPatternFor`) is what carries the exit code, and it is
 * exact.
 *
 * 日本語
 * `.qwen/reviews/` 配下の保存済みレポート。命名が許す範囲で固定する。PR のレポートは確実に `-pr-<n>.md` で終わり、
 * ファイルのレポートは同じ位置に対象のトークンを持つ（`<date>-<time>-<target>.md`、`.md` は重ねない）。そのため
 * `pr-1234.md` という名前のファイル対象は、local 分岐の PR 除外に引っかかるのではなく、「自分自身の」レポートを取得する。
 * ローカルのレポートの語幹はモデルが選ぶ（1 日で 3 種類の日付形式が観測された）ので、引数なしの実行は PR 接尾辞の付いた
 * もの「以外」の任意のレポートを取得する。並行するローカル実行はレポートを取り合いうるし、名前だけでは PR 実行と、
 * ベース名が `pr-<n>.md` のファイル実行を区別できない。レポートは参考情報であり、終了コードを担うのは判定
 * （`composedPatternFor`）で、そちらは厳密である。
 * 【補足】`(?!...)` は否定先読み。local の正規表現は「`-pr-<数字>.md` で終わらない任意の .md」に一致する。
 */
export function reportPatternFor(cls: RunTargetClass): RegExp {
  switch (cls.kind) {
    case 'pr':
      return new RegExp(`-pr-${cls.number}\\.md$`);
    case 'file':
      return new RegExp(
        cls.base.toLowerCase().endsWith('.md')
          ? `-${escapeRe(cls.base)}$`
          : `-${escapeRe(cls.base)}\\.md$`,
      );
    case 'local':
    default:
      return /^(?!.*-pr-\d+\.md$).*\.md$/;
  }
}

// How often to poll for the composed verdict while the child runs. The verdict
// sits on disk from Step 6 (compose-review) until Step 9 (cleanup) — a window
// spanning the model's between-step narration and the report write, i.e.
// seconds — so a quarter-second poll catches it with a wide margin.
// 子の実行中に合成済み判定をポーリングする間隔。判定は Step 6（compose-review）から Step 9（cleanup）までディスク上に
// ある。その時間幅はモデルのステップ間の語りとレポートの書き込みにまたがる、つまり数秒なので、0.25 秒のポーリングで
// 十分な余裕を持って捕まえられる。
const COMPOSED_POLL_MS = 250;

// Conventional exit codes for a run cancelled by a signal (128 + signum).
// シグナルで取り消された実行の慣例的な終了コード（128 + シグナル番号）。
// 【補足】PARENT_SIGNALS はこの 3 つのシグナル名の配列で、親がこれらを受けたら子のプロセスグループも終了させる。
const SIGNAL_EXIT_CODES: Record<string, number> = {
  SIGHUP: 129,
  SIGINT: 130,
  SIGTERM: 143,
};
const PARENT_SIGNALS = Object.keys(SIGNAL_EXIT_CODES) as NodeJS.Signals[];

/** The /review invocation the child runs — built from flags, never hand-typed. （子が実行する /review の呼び出し文字列。フラグから組み立て、手入力はしない） */
export function buildReviewPrompt(args: {
  target?: string;
  effort?: string;
  comment?: boolean;
  resume?: boolean;
}): string {
  const parts = ['/review'];
  // Presence, not truthiness: an EMPTY target is a target the caller named
  // and got wrong — `qwen review run "$TARGET"` with `TARGET` unset — and
  // treating it as "no target given" silently launches a full local review
  // on the caller's tree, at the 120-minute default timeout and real model
  // spend, instead of the error its siblings `/`, `//`, `\` now get.
  // 真偽ではなく「存在」で判定する: 「空の」対象は、呼び出し側が指定して間違えたものである（`TARGET` が未設定の
  // `qwen review run "$TARGET"`）。それを「対象の指定なし」として扱うと、兄弟の `/`、`//`、`\` が今受けるエラーの代わりに、
  // 呼び出し側のツリーに対するローカルのフルレビューを、120 分の既定タイムアウトと実際のモデル費用で黙って開始してしまう。
  if (args.target !== undefined) {
    // The child re-tokenizes this string; a target carrying whitespace or a
    // leading dash would split into extra tokens (`123 --comment` would
    // silently authorise posting), and a quote is stripped by the tokenizer
    // (`src/it's.ts` would re-target to `src/its.ts`) — refuse anything but a
    // single clean token.
    // 子はこの文字列を再びトークン分割する。空白や先頭のダッシュを含む対象は余分なトークンに分かれ（`123 --comment` は
    // 黙って投稿を認可してしまう）、引用符はトークナイザーに取り除かれる（`src/it's.ts` は `src/its.ts` に対象が変わる）。
    // 1 つのきれいなトークン以外はすべて拒否する。
    if (
      args.target.trim() === '' ||
      /\s/.test(args.target) ||
      args.target.startsWith('-') ||
      /['"]/.test(args.target) ||
      // A separators-only path (`/`, `//`, `\`) names no file: it survives
      // basename extraction as the empty string, which pins the unmatchable
      // `qwen-review--composed.json` and burns a whole child review before
      // reporting "no composed verdict". Refuse it here instead.
      // 区切り文字だけのパス（`/`、`//`、`\`）はファイルを指さない: ベース名の抽出で空文字列として残り、一致しえない
      // `qwen-review--composed.json` を固定名にして、「合成済み判定なし」と報告する前に子のレビューを丸ごと消費してしまう。
      // 代わりにここで拒否する。
      /^[\\/]+$/.test(args.target)
    ) {
      throw new Error(
        `Invalid review target ${JSON.stringify(args.target)}: expected a single PR number, PR URL, or file path`,
      );
    }
    parts.push(args.target);
  }
  if (args.effort) parts.push(`--effort ${args.effort}`);
  if (args.comment) parts.push('--comment');
  if (args.resume) parts.push('--resume');
  return parts.join(' ');
}

/**
 * The newest file under `dir` matching `pattern` whose mtime is at or after
 * `startMs`, or null. Pre-existing artifacts from earlier reviews in the same
 * repo must not be mistaken for this run's verdict — a stale composed JSON says
 * whatever the LAST review decided, which is exactly the wrong thing to
 * republish — so anything older than the run is invisible here. The mtime
 * rides along with the path: the capture poll compares it against what it
 * already holds, and re-statting the path here would race the child's Step 9
 * sweep, which unlinks these files while the parent may still be polling.
 *
 * 日本語
 * `dir` 配下で `pattern` に一致し、mtime が `startMs` 以降のファイルのうち最新のもの。無ければ null。同じリポジトリでの
 * 以前のレビューの成果物を、この実行の判定と取り違えてはならない。古い合成済み JSON は「前回の」レビューの判定を
 * 述べており、それを再公開するのはまさに間違いだからである。そのため実行より古いものはここでは見えない。mtime はパスと
 * 一緒に返す: 取得のポーリングはそれを既に持っている値と比較するが、ここでパスを stat し直すと、親がまだポーリングしている
 * 間にこれらのファイルを削除する子の Step 9 の掃除と競合してしまう。
 */
export function newestArtifactSince(
  dir: string,
  pattern: RegExp,
  startMs: number,
): { path: string; mtime: number } | null {
  let best: { path: string; mtime: number } | null = null;
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return null; // no directory — the review never got far enough to create it （ディレクトリが無い: レビューがそれを作るところまで進まなかった）
  }
  for (const name of names) {
    if (!pattern.test(name)) continue;
    const path = join(dir, name);
    let mtime: number;
    try {
      mtime = statSync(path).mtimeMs;
    } catch {
      continue;
    }
    if (mtime < startMs) continue;
    if (!best || mtime > best.mtime) best = { path, mtime };
  }
  return best;
}

/**
 * Exit code contract: 0 = the review completed (whatever it decided); 1 = it
 * never reached a verdict (child failed, timed out with no verdict captured,
 * or left no composed artifact); 3 = it completed AND the caller asked
 * --fail-on request-changes AND the event is REQUEST_CHANGES. A
 * capture-stop round whose cache ledger holds open Criticals composes a REAL
 * verdict now — the orchestrator's re-rule of those findings (deduced on the
 * two incremental stops, judged on clean-tree; SKILL Step 1's capture-stop
 * branches, machine-checked by compose-review's stopReRule gate) — and gates
 * here exactly like a full round; a stop whose ledger holds nothing open
 * composes a no-event Comment the same way, so a decided stop with NO
 * composed artifact is a re-rule the compose gate refused — no verdict,
 * never a silent completion. Known residual: the PR-target stops
 * (up-to-date, empty-diff) write only the stop sidecar — they consume no
 * plan, so the stopReRule grant is unreachable there and no verdict composes;
 * a gate-only PR re-run exits 0 even when the PR cache still holds open
 * Criticals. No verdict is ever synthesised from a ledger COUNT: that count is
 * rewritten only by a cache-writing round, so a blocker fixed and committed
 * stays `open` in it, and an exit code keyed on it is a failure no action
 * clears (#9659's deleted blocker-dating chain). 3, not 2 — yargs exits 1 on usage errors and
 * some shells reserve 2, so a CI gate can tell "review is blocking" from
 * "the tool broke" without parsing anything.
 *
 * 日本語
 * 終了コードの契約: 0 = レビューが完了した（判定の内容は問わない）。1 = 判定に到達しなかった（子が失敗した、判定を
 * 捕捉できずにタイムアウトした、合成済み成果物を残さなかった）。3 = 完了し、「かつ」呼び出し側が --fail-on request-changes を
 * 指定し、「かつ」イベントが REQUEST_CHANGES だった。キャッシュ台帳に未解決の Critical を持つ取得停止のラウンドは、現在は
 * 「本物の」判定を合成する。オーケストレーターがそれらの指摘を判定し直したもので（2 つの増分停止では推論、clean-tree では判断。
 * SKILL の Step 1 の取得停止の分岐で、compose-review の stopReRule ゲートが機械的に検査する）、ここではフルのラウンドと全く
 * 同じように判定のゲートを通る。台帳に何も未解決が無い停止は同様にイベントなしの Comment を合成するので、合成済み成果物の
 * 「無い」決定済みの停止は、合成ゲートが拒否した判定し直しであり、判定なしである。黙って完了とすることは決してない。
 * 既知の残存事項: PR 対象の停止（up-to-date、empty-diff）は停止サイドカーだけを書く。それらは plan を消費しないので、
 * stopReRule の許可には到達できず、判定は合成されない。ゲートだけの PR の再実行は、PR のキャッシュが未解決の Critical を
 * まだ持っていても exit 0 になる。台帳の「件数」から判定を合成することは決してない: その件数はキャッシュを書くラウンドでしか
 * 書き換えられないので、修正してコミットしたブロッカーも `open` のまま残り、それに基づく終了コードはどんな行動でも解消
 * できない失敗になる（#9659 で削除されたブロッカーの日付付けの連鎖）。2 ではなく 3 にするのは、yargs が使い方の誤りで
 * exit 1 にし、一部のシェルが 2 を予約しているからで、CI のゲートは何も解析せずに「レビューがブロックしている」と
 * 「ツールが壊れた」を区別できる。
 */
export function exitCodeFor(
  completed: boolean,
  event: string | null,
  failOn: 'none' | 'request-changes',
): number {
  if (!completed) return 1;
  if (failOn === 'request-changes' && event === 'REQUEST_CHANGES') return 3;
  return 0;
}

// 【補足】合成済み判定 JSON を読む。runId が一致し、event が文字列のときだけ返し、それ以外（書きかけで JSON として
// 不正、他の実行の刻印など）は null。`ComposedVerdict & { runId?: unknown }` は交差型で、両方のプロパティを持つ型になる。
function readComposed(path: string, runId: string): ComposedVerdict | null {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as ComposedVerdict & {
      runId?: unknown;
    };
    // Stamped by THIS run, or it is not this run's verdict — the same fence
    // the stop sidecar carries (`readStopSidecar`), because this artifact is
    // MORE verdict-bearing than the sidecar, not less: it alone decides the
    // event a `--fail-on` gate acts on, its name is the same non-injective
    // flattened target token, and the mtime window alone admitted any file a
    // concurrent same-stem run — or something that skipped `compose-review`
    // entirely — wrote into it. compose-review stamps the id it inherited
    // from this parent's `childEnv`.
    // 「この」実行が刻印したものでなければ、この実行の判定ではない。停止サイドカーが持つのと同じ柵（`readStopSidecar`）で
    // ある。この成果物はサイドカーより判定を担う度合いが「高い」からだ: `--fail-on` のゲートが作用するイベントを決めるのは
    // これだけで、その名前は同じく単射でない平坦化済みの対象トークンであり、mtime の時間窓だけでは、同じ語幹の並行実行
    // ―あるいは `compose-review` を丸ごと飛ばした何か―がそこに書いたどんなファイルも受け入れてしまう。compose-review は、
    // この親の `childEnv` から受け継いだ ID を刻印する。
    if (parsed.runId !== runId) return null;
    // The one field everything downstream keys on. A file without it is not a
    // composed verdict, whatever its name says.
    // 下流のすべてが判定に使う唯一のフィールド。それを持たないファイルは、名前が何であれ合成済み判定ではない。
    return typeof parsed.event === 'string' ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Terminate the child's process group — the detached relaunch wrapper AND the
 * real review it spawned. On POSIX a negative pid names the group; on Windows
 * there are no POSIX process groups and a negative pid is meaningless, so fall
 * back to `taskkill /T`, which walks the tree the detached child spawned. Both
 * are best-effort: killing a group that is already gone throws, and that is
 * fine.
 *
 * 日本語
 * 子のプロセスグループを終了させる。切り離された再起動ラッパー「と」、それが起動した本物のレビューの両方である。
 * POSIX では負の pid がグループを表す。Windows には POSIX のプロセスグループが無く負の pid は無意味なので、
 * 切り離された子が起動したツリーをたどる `taskkill /T` に切り替える。どちらもベストエフォートで、既に存在しない
 * グループを kill すると例外が投げられるが、それで問題ない。
 */
export function killProcessGroup(pid: number, signal: NodeJS.Signals): void {
  if (process.platform === 'win32') {
    try {
      execFileSync('taskkill', ['/pid', String(pid), '/T', '/F'], {
        stdio: 'ignore',
      });
    } catch {
      // Already dead, or taskkill unavailable.
      // 既に終了しているか、taskkill が使えない。
    }
    return;
  }
  try {
    process.kill(-pid, signal);
  } catch {
    // Already dead.
    // 既に終了している。
  }
}

/**
 * The child review's environment, with one correction: QWEN_CODE_CLI.
 *
 * An UNSET slot is corrected too, and that case is not hypothetical: cli.ts
 * stamps a *derived* `../index.js`, which does not exist beside the bundle, so
 * a `node dist/cli.js review run <pr>` never stamps anything and the child
 * review inherits nothing. Measured on PR #9113: the skill's second subcommand,
 * `"${QWEN_CODE_CLI:-qwen}" review match-remote`, resolved `qwen` off PATH,
 * landed in an older global install whose `review` has no `match-remote`, and
 * came back `Unknown arguments: owner, repo, host, match-remote` — the review
 * then spent minutes diagnosing its own harness instead of reading the diff.
 * `review run` is the one place that can close this without guessing: it is
 * about to re-enter `process.argv[1]` as the review CLI, so argv[1] IS this
 * build's entry, no derivation involved.
 *
 * The stamp is only written when a shell could exec it — the same test the
 * consumer applies at spawn time (isUnusableScriptEntry). A stamp that fails
 * that test is worse than none: `${QWEN_CODE_CLI:-qwen}` falls back on empty,
 * but a set-and-unusable path dies on exit 126.
 *
 * cli.ts stamps QWEN_CODE_CLI first-writer-wins, so a `review run` launched
 * from INSIDE a parent Qwen session inherits the parent's entry — and the
 * skill's every `"${QWEN_CODE_CLI:-qwen}" review …` subcommand then runs the
 * PARENT's build for the entire review. Measured: a working-tree `review run`
 * issued from a 0.21.3 session had its whole prompt roster built by 0.21.3 —
 * the review ran one version of the skill while its subcommands answered to
 * another, and nothing raised an error.
 *
 * The inherited value is right only when it reaches THIS build (an outer
 * launcher of the same install: the npm bin shim, cli-entry.js, the desktop
 * bundle). The child runs argv[1], so compare the resolved package roots
 * (dirname of realpathSync): cli-entry.js stamps itself but spawns cli.js,
 * so an exact-file comparison would blank a valid same-install stamp. On a
 * root mismatch, an inherited path that does not resolve, or an UNSET slot,
 * stamp this build's own `argv[1]` — the entry this command is about to
 * re-enter — when a shell could exec it; write '' only when that entry fails
 * `isUnusableScriptEntry`, preserving the bare-`qwen` fallback instead of a
 * stamp that dies on exit 126.
 *
 * 日本語
 * 子のレビューの環境変数。ただし QWEN_CODE_CLI を 1 つ補正する。
 *
 * 「未設定」の場合も補正する。これは仮定の話ではない: cli.ts は「導出した」`../index.js` を刻印するが、それはバンドルの隣には
 * 存在しないので、`node dist/cli.js review run <pr>` は何も刻印せず、子のレビューは何も受け継がない。PR #9113 で計測された例:
 * スキルの 2 つ目のサブコマンド `"${QWEN_CODE_CLI:-qwen}" review match-remote` が PATH から `qwen` を解決し、`review` に
 * `match-remote` の無い古いグローバルインストールに着地して `Unknown arguments: owner, repo, host, match-remote` を返した。
 * レビューはその後、差分を読む代わりに自分のハーネスの診断に何分も費やした。`review run` は、これを推測なしで塞げる唯一の
 * 場所である: これからレビュー CLI として `process.argv[1]` に再入するので、argv[1] こそがこのビルドの入口であり、導出は要らない。
 *
 * 刻印は、シェルが実行できるときだけ書く。利用側が起動時に適用するのと同じ検査（isUnusableScriptEntry）である。
 * その検査に落ちる刻印は無いより悪い: `${QWEN_CODE_CLI:-qwen}` は空なら代替に戻るが、設定されていて使えないパスは
 * exit 126 で死ぬ。
 *
 * cli.ts は QWEN_CODE_CLI を「最初に書いた者勝ち」で刻印するので、親の Qwen セッションの「内側から」起動された
 * `review run` は親の入口を受け継ぎ、スキルのあらゆる `"${QWEN_CODE_CLI:-qwen}" review …` サブコマンドは、レビュー全体を
 * 通して「親の」ビルドで走ってしまう。計測例: 0.21.3 のセッションから発行された作業ツリーの `review run` は、プロンプトの
 * 担当者一覧全体を 0.21.3 で組み立てた。レビューはスキルのある版で走り、サブコマンドは別の版で答え、何のエラーも出なかった。
 *
 * 受け継いだ値が正しいのは、それが「この」ビルドに到達する場合（同じインストールの外側のランチャー: npm の bin シム、
 * cli-entry.js、デスクトップのバンドル）だけである。子は argv[1] を実行するので、解決したパッケージのルート
 * （realpathSync の dirname）を比較する: cli-entry.js は自分自身を刻印するが cli.js を起動するので、ファイルの完全一致で
 * 比較すると、同じインストールの正当な刻印を消してしまう。ルートが一致しない、受け継いだパスが解決できない、または
 * 「未設定」の場合は、シェルが実行できるならこのビルド自身の `argv[1]`（このコマンドがこれから再入する入口）を刻印する。
 * その入口が `isUnusableScriptEntry` に落ちる場合だけ '' を書き、exit 126 で死ぬ刻印の代わりに素の `qwen` への代替を残す。
 *
 * 【補足】加えて、--timeout-minutes が明示された場合（deadline 引数あり）は、子のゲートが使う期限（DEADLINE_ENV）と
 * 予備時間（RESERVE_ENV）も設定し、実行ごとの QWEN_REVIEW_RUN_ID も必ず設定する。
 */
function childEnv(
  runId: string,
  deadline?: { startMs: number; timeoutAtMs: number },
): NodeJS.ProcessEnv {
  const env = { ...process.env };
  if (deadline !== undefined) {
    const deadlineEpoch = deadline.timeoutAtMs / 1000;
    const inheritedDeadline = resolveReviewDeadline(env)?.epochSeconds;
    // The child's gates must not outlive either this run or an earlier CI wall.
    // 子のゲートは、この実行と、より前に設定された CI の時間の壁のどちらよりも長く生きてはならない（両者の早い方を採用）。
    const effectiveDeadline = Math.min(
      deadlineEpoch,
      inheritedDeadline ?? deadlineEpoch,
    );
    env[DEADLINE_ENV] = String(effectiveDeadline);
    const reserve = env[RESERVE_ENV];
    if (
      reserve === undefined ||
      reserve.trim() === '' ||
      !Number.isFinite(Number(reserve)) ||
      Number(reserve) < 0
    ) {
      env[RESERVE_ENV] = String(
        planReserveSeconds(effectiveDeadline - deadline.startMs / 1000, env),
      );
    }
  }
  // Ties every artifact this run's child writes back to THIS run. The stop
  // sidecar is verdict-bearing — it decides `completed` and can carry a
  // REQUEST_CHANGES event — and its name is the flattened target token, which
  // is not injective: two concurrent file reviews whose paths flatten alike
  // share the path, and the epoch fence separates earlier runs, not
  // concurrent ones. A nonce is what a name cannot be.
  // この実行の子が書くすべての成果物を「この」実行に結び付ける。停止サイドカーは判定を担い（`completed` を決め、
  // REQUEST_CHANGES のイベントを運びうる）、その名前は単射でない平坦化済みの対象トークンである: パスが同じように
  // 平坦化される 2 つの並行ファイルレビューは同じパスを共有し、実行起点の柵が分けるのは以前の実行であって並行する実行
  // ではない。ノンス（使い捨ての乱数）は、名前には担えない役割を果たす。
  env['QWEN_REVIEW_RUN_ID'] = runId;
  const inherited = env['QWEN_CODE_CLI'];
  const ownEntry = process.argv[1];
  if (!ownEntry) {
    return env;
  }
  if (inherited) {
    try {
      if (
        dirname(realpathSync(inherited)) === dirname(realpathSync(ownEntry))
      ) {
        return env;
      }
    } catch {
      // An inherited entry that does not resolve cannot be this build's.
      // 解決できない受け継いだ入口は、このビルドのものではありえない。
    }
  }
  // Either nothing was stamped, or what was stamped belongs to another install.
  // Both are answered by this build's own entry — when a shell can exec it.
  // 何も刻印されていないか、刻印されたものが別のインストールのものである。どちらもこのビルド自身の入口で答える
  // （シェルが実行できる場合に限る）。
  env['QWEN_CODE_CLI'] = isUnusableScriptEntry(resolve(ownEntry))
    ? ''
    : resolve(ownEntry);
  return env;
}

// 【補足】コマンド本体（async 関数）。子プロセスの終了を Promise で待つ間も、setInterval のポーリングと setTimeout の
// タイムアウトがイベントループ上で並行に動く（Node.js はシングルスレッドで、これらのコールバックは await の待ち時間中に実行される）。
async function runReview(args: RunReviewArgs): Promise<void> {
  const startMs = Date.now();
  const timeoutAtMs = startMs + args.timeoutMinutes * 60_000;
  const prompt = buildReviewPrompt(args);

  if (args.timeoutExplicit) {
    const timeoutSeconds = args.timeoutMinutes * 60;
    const reserveSeconds = planReserveSeconds(timeoutSeconds);
    if (timeoutSeconds < reserveSeconds + DEFAULT_ROUND_SECONDS) {
      writeStderrLineSafe(
        `review run: under the default budget estimates, the ${args.timeoutMinutes}-minute timeout cannot fit the ${reserveSeconds / 60}-minute reserve plus a ${DEFAULT_ROUND_SECONDS / 60}-minute audit round. Reverse audit may be skipped and an otherwise-Approve verdict capped at Comment; environment overrides can change admission. The hard timeout is unchanged.`,
      );
    }
  }

  // The verdict cutoff carries slack: a coarse filesystem clock can stamp a
  // file a moment BEFORE the Date.now() captured at run start, and a review's
  // own verdict must not be discarded over clock granularity. Artifacts from a
  // previous review are minutes old, far outside any slack.
  // 判定の締め切り時刻には余裕を持たせる: 粗いファイルシステムの時計は、実行開始時に取った Date.now() より少し「前の」
  // 時刻をファイルに刻むことがあり、レビュー自身の判定を時計の粒度のせいで捨ててはならない。以前のレビューの成果物は
  // 数分前のもので、どんな余裕よりもはるかに外側にある。
  const cutoffMs = startMs - 2_000;
  // Names cannot separate concurrent runs — the stop sidecar's is a flattened
  // target token, and that token is not injective — so this run stamps its
  // child and accepts only artifacts stamped back.
  // 名前では並行する実行を区別できない（停止サイドカーの名前は平坦化済みの対象トークンで、そのトークンは単射でない）。
  // そこでこの実行は子に刻印を渡し、その刻印が返ってきた成果物だけを受け入れる。
  const runId = randomUUID();

  // Re-enter THIS build's CLI, not whatever `qwen` PATH resolves to — the same
  // version-skew rule the skill's own subprocesses follow via QWEN_CODE_CLI.
  // process.argv[1] is the entry that is already running this command.
  // --expose-gc comes first, exactly as the relaunch wrapper passes it
  // (cli-entry.js): a full review is the longest, most memory-hungry session
  // the CLI runs, and spawning argv[1] directly would silently drop the flag
  // the memory-pressure monitor's critical tier needs to call global.gc().
  // PATH が解決する `qwen` ではなく「この」ビルドの CLI に再入する。スキル自身のサブプロセスが QWEN_CODE_CLI 経由で従うのと
  // 同じ版ずれ防止の規則である。process.argv[1] は、このコマンドを既に実行している入口である。
  // --expose-gc を先頭に置くのは、再起動ラッパー（cli-entry.js）が渡すのと全く同じ: フルレビューは CLI が実行する中で最も長く、
  // 最もメモリを食うセッションであり、argv[1] を直接起動すると、メモリ逼迫監視の危険段階が global.gc() を呼ぶのに必要な
  // フラグを黙って落としてしまう。
  const child = spawn(
    process.execPath,
    [
      '--expose-gc',
      process.argv[1],
      '--prompt',
      prompt,
      '--approval-mode',
      args.approvalMode,
    ],
    {
      env: childEnv(
        runId,
        args.timeoutExplicit ? { startMs, timeoutAtMs } : undefined,
      ),
      // stdin CLOSED, not inherited: piped input would be prepended to the
      // prompt and the leading `/` would no longer be the first character —
      // the slash command would reach the model as plain text.
      // stdin は継承ではなく「閉じる」: パイプ入力はプロンプトの先頭に付けられ、先頭の `/` が最初の文字ではなくなり、
      // スラッシュコマンドが普通のテキストとしてモデルに届いてしまう。
      stdio: ['ignore', 'pipe', 'pipe'],
      // The CLI relaunches itself in a child (for --max-old-space-size), so
      // the pid we spawn is a wrapper whose grandchild is the real review.
      // A new process group lets the timeout kill reach both.
      // CLI は（--max-old-space-size のために）自分自身を子として再起動するので、起動した pid はラッパーで、その孫が
      // 本物のレビューである。新しいプロセスグループにすれば、タイムアウトの kill が両方に届く。
      detached: true,
    },
  );

  if (!args.quiet) {
    // Progress belongs on stderr; stdout is reserved for the result. A throw
    // here (EPIPE once the pipe reader exits) would crash the parent and orphan
    // the child review, so the write stays incidental.
    // 進捗は stderr に属し、stdout は結果のために取っておく。ここで例外が投げられると（パイプの読み手が終了した後の EPIPE）
    // 親がクラッシュして子のレビューが孤児になるので、書き込みは付随的なものにとどめる（例外を握りつぶす）。
    const writeProgress = (chunk: Buffer): void => {
      try {
        process.stderr.write(chunk);
      } catch {
        // stderr is gone; the verdict, not the progress, is what matters.
        // stderr は失われた。重要なのは進捗ではなく判定である。
      }
    };
    child.stdout?.on('data', writeProgress);
    child.stderr?.on('data', writeProgress);
  } else {
    // 【補足】--quiet でも出力ストリームを読み捨てる（resume）。読まないとパイプのバッファが埋まり、子が書き込みで止まるため。
    child.stdout?.resume();
    child.stderr?.resume();
  }

  // The composed verdict is transient: the child's Step 9 `cleanup` sweeps
  // every `.qwen/tmp/qwen-review-<target>-*` file — including it — before the
  // child exits. Reading it only AFTER `close` therefore sees nothing and
  // reports a review that completed as one that failed. Snapshot it the moment
  // compose-review writes it, and keep re-reading while the child runs: a
  // coverage re-check can legitimately recompose the verdict (measured: a live
  // run rewrote its composed artifact twelve minutes after the first write),
  // and the FIRST snapshot would republish the superseded one.
  // 合成済み判定は一時的なものである: 子の Step 9 の `cleanup` は、子が終了する前に `.qwen/tmp/qwen-review-<target>-*` の
  // すべてのファイル（それを含む）を掃除する。そのため `close` の「後で」だけ読むと何も見えず、完了したレビューを失敗した
  // ものとして報告してしまう。compose-review が書いた瞬間にスナップショットを取り、子の実行中は読み直し続ける: カバレッジの
  // 再確認は正当に判定を合成し直すことがあり（計測: ある実行は最初の書き込みの 12 分後に合成済み成果物を書き直した）、
  // 「最初の」スナップショットだと置き換えられた古い方を再公開してしまう。
  const targetClass = classifyRunTarget(args.target);
  const composedPattern = composedPatternFor(targetClass);
  let capturedPath: string | null = null;
  let capturedVerdict: ComposedVerdict | null = null;
  let capturedMtime = -Infinity;
  // The stop sidecar needs the same in-run snapshot as the composed verdict:
  // it sits under the same shared, non-injective target name and the child
  // writes it with plain `writeFileSync` — no per-run name, no O_EXCL — so
  // a concurrent run of the same target can truncate-overwrite it, and a
  // same-stem cleanup sweep can unlink it, any time during this child's
  // session. The post-close read alone turned that foreign stamp or missing
  // file into "Review did not complete" over a round the capture decided.
  // 停止サイドカーにも、合成済み判定と同じ実行中のスナップショットが必要である: それは同じ共有の単射でない対象名の下にあり、
  // 子は素の `writeFileSync` で書く（実行ごとの名前も O_EXCL も無い）。そのため同じ対象の並行実行はそれを切り詰めて上書きでき、
  // 同じ語幹の掃除処理は削除でき、それはこの子のセッション中のいつでも起こりうる。終了後の読み取りだけでは、その他者の刻印や
  // 失われたファイルが、取得処理が決定したラウンドを「Review did not complete」に変えてしまった。
  const stopPattern = new RegExp(`^${escapeRe(stopNameFor(targetClass))}$`);
  let capturedStop: StopVerdict | null = null;
  const captureTimer = setInterval(() => {
    if (capturedStop === null) {
      const stopHit = newestArtifactSince(
        REVIEW_TMP_DIR,
        stopPattern,
        cutoffMs,
      );
      if (stopHit !== null) {
        capturedStop = readStopSidecar(stopHit.path, runId);
      }
    }
    const best = newestArtifactSince(REVIEW_TMP_DIR, composedPattern, cutoffMs);
    if (best === null || best.mtime <= capturedMtime) return;
    // A half-written file fails to parse; the next tick retries it.
    // 書きかけのファイルは解析に失敗するが、次の周期で再試行する。
    const verdict = readComposed(best.path, runId);
    if (verdict !== null) {
      capturedPath = best.path;
      capturedVerdict = verdict;
      capturedMtime = best.mtime;
    }
  }, COMPOSED_POLL_MS);

  let timedOut = false;
  const timer = setTimeout(
    () => {
      timedOut = true;
      // Safe write: a throw on EPIPE would skip the kill below and leave the
      // child review running on, burning compute and model API calls.
      // 安全な書き込み: EPIPE で例外が投げられると下の kill を飛ばし、子のレビューが計算資源とモデル API 呼び出しを
      // 消費しながら走り続けてしまう。
      writeStderrLineSafe(
        `review run: timeout after ${args.timeoutMinutes} minutes — terminating the review`,
      );
      // Kill the process group, not just the wrapper: child.kill() would only
      // reach the relaunch wrapper, leaving the real review reparented to PID 1
      // and still burning API calls.
      // ラッパーだけでなくプロセスグループを kill する: child.kill() は再起動ラッパーにしか届かず、本物のレビューは PID 1 の
      // 子に付け替えられて API 呼び出しを消費し続けてしまう。
      // 【補足】まず SIGTERM、10 秒後に SIGKILL で確実に止める。`.unref()` はこのタイマーがプロセスの終了を妨げないようにする。
      const pid = child.pid;
      if (pid !== undefined) {
        killProcessGroup(pid, 'SIGTERM');
        setTimeout(() => killProcessGroup(pid, 'SIGKILL'), 10_000).unref();
      }
    },
    Math.max(0, timeoutAtMs - Date.now()),
  );

  // The child is detached (its own process group) so the timeout kill can reach
  // the relaunch wrapper's grandchild — but that also puts it outside the
  // foreground group a terminal's Ctrl+C signals, and a cancelled CI job sends
  // the parent SIGTERM. Without forwarding, the parent dies and the review is
  // reparented to PID 1, burning model API calls for up to the full timeout
  // (and, with --comment, can still post after the job that spawned it is
  // gone). Terminate the group on the way out, mirroring the timeout path.
  // 子は（タイムアウトの kill が再起動ラッパーの孫に届くよう）切り離されて自分のプロセスグループにいるが、そのため端末の
  // Ctrl+C が送られる前面のグループの外にもいる。また取り消された CI ジョブは親に SIGTERM を送る。転送しないと親は死に、
  // レビューは PID 1 の子に付け替えられ、最大でタイムアウトいっぱいまでモデル API 呼び出しを消費する（--comment 付きなら、
  // それを起動したジョブが消えた後でも投稿しうる）。タイムアウトの経路と同様に、終了時にグループを終了させる。
  const onParentSignal = (signal: NodeJS.Signals): void => {
    clearTimeout(timer);
    clearInterval(captureTimer);
    const pid = child.pid;
    if (pid !== undefined) {
      // SIGTERM's default action terminates the node group; the parent exits
      // immediately, so there is no later moment to escalate to SIGKILL.
      // SIGTERM の既定動作は node のグループを終了させる。親は直ちに終了するので、後で SIGKILL に格上げする機会は無い。
      killProcessGroup(pid, 'SIGTERM');
    }
    process.exit(SIGNAL_EXIT_CODES[signal] ?? 1);
  };
  for (const signal of PARENT_SIGNALS) process.on(signal, onParentSignal);

  // 【補足】子の 'close'（終了しストリームも閉じた）か 'error'（起動失敗）のどちらかで解決する Promise を作り、await で待つ。
  // コールバック型のイベント API を async/await で扱うための定石。
  const childOutcome = await new Promise<{
    code: number | null;
    signal: string | null;
  }>((resolvePromise) => {
    child.on('close', (code, signal) => resolvePromise({ code, signal }));
    child.on('error', (err) => {
      writeStderrLineSafe(
        `review run: failed to launch the CLI: ${err.message}`,
      );
      resolvePromise({ code: null, signal: null });
    });
  });
  const childExitCode = childOutcome.code;
  const childSignal = childOutcome.signal;
  clearTimeout(timer);
  clearInterval(captureTimer);
  for (const signal of PARENT_SIGNALS) process.off(signal, onParentSignal);

  // The verdict is what compose-review wrote, not what the child printed. A
  // clean child exit without a composed artifact means the run wandered off
  // before Step 7 — that is "no verdict", not "approve". Prefer the verdict
  // captured during the run (Step 9 cleanup has usually swept the file by now);
  // fall back to a disk scan for a child that died before cleanup ran.
  // Annotated, not inferred: capturedPath/capturedVerdict are mutated only
  // inside the poll closure, so control-flow analysis would narrow them to
  // their `null` initializer and reject the fallback reassignment below.
  // 判定は、子が出力したものではなく compose-review が書いたものである。合成済み成果物の無いきれいな子の終了は、実行が
  // Step 7 の前に脱線したことを意味する。それは「承認」ではなく「判定なし」である。実行中に捕捉した判定を優先し（この時点では
  // 通常 Step 9 の cleanup がファイルを掃除済み）、掃除の前に死んだ子のためにディスクの走査に戻る。
  // 型注釈は推論に任せず明示する: capturedPath/capturedVerdict はポーリングのクロージャの内側でしか変更されないので、
  // 制御フロー解析はそれらを初期値の `null` に絞り込み、下の予備の再代入を拒否してしまう。
  let composedPath: string | null = capturedPath;
  let composed: ComposedVerdict | null = capturedVerdict;
  if (composed === null) {
    const best = newestArtifactSince(REVIEW_TMP_DIR, composedPattern, cutoffMs);
    composedPath = best?.path ?? null;
    composed = composedPath ? readComposed(composedPath, runId) : null;
  }
  const reportPath =
    newestArtifactSince(REVIEWS_DIR, reportPatternFor(targetClass), cutoffMs)
      ?.path ?? null;

  // The capture's decided-stop signal, read so the completion check below
  // can tell "the capture decided this round" from "the run wandered off".
  // Every decided capture stop composes a verdict via Step 1's re-rule (a
  // REQUEST_CHANGES over standing blockers, or a no-event Comment when the
  // ledger holds no open Criticals) — the sidecar alone never completes one
  // (see the exit-contract comment on `exitCodeFor`); only the two PR stops
  // ride on the sidecar by itself. The signal is a file the CLI wrote, not
  // a sentence the model chose. The in-run snapshot first: it holds the
  // stamped verdict even if a concurrent run overwrote or swept the shared
  // sidecar since. The post-close scan covers a child that wrote the
  // sidecar and exited inside one poll tick.
  //
  // 日本語
  // 取得処理の「決定済みの停止」の合図を読み、下の完了判定が「取得処理がこのラウンドを決定した」と「実行が脱線した」を
  // 区別できるようにする。決定済みの取得停止はすべて、Step 1 の判定し直しによって判定を合成する（未解決のブロッカーに対する
  // REQUEST_CHANGES、または台帳に未解決の Critical が無ければイベントなしの Comment）。サイドカーだけで完了することは無い
  // （`exitCodeFor` の終了契約のコメント参照）。サイドカーだけで成り立つのは 2 つの PR の停止だけである。その合図はモデルが
  // 選んだ文ではなく CLI が書いたファイルである。まず実行中のスナップショット: 並行実行が共有のサイドカーをその後上書きしたり
  // 掃除したりしても、刻印済みの判定を保持している。終了後の走査は、サイドカーを書いて 1 回のポーリング周期内に終了した子を補う。
  const stop =
    capturedStop ?? nothingToReviewFrom(targetClass, cutoffMs, runId);
  // The PR stops (up-to-date, empty-diff) consume no plan and compose no
  // verdict — the sidecar alone completes the round. Every DECIDED capture
  // stop composes one: the re-rule of the ledger's open Criticals, or a
  // no-event Comment when nothing is open (SKILL Step 1's stop branches).
  // A decided stop with no composed artifact is therefore a re-rule the
  // compose gate REFUSED — no verdict was produced, and the round must not
  // exit 0 over the ledger's still-open Criticals like a clean stop. The
  // exemption is keyed on the TARGET CLASS beside the reason string: only
  // the PR path ever writes these two reasons (capture-local stamps only
  // the three decided ones), so a local/file sidecar wearing `up-to-date`
  // is a forged or drifted stamp, not a PR stop, and completing on it
  // would let the local cache's open Criticals slip an exit 0.
  //
  // 日本語
  // PR の停止（up-to-date、empty-diff）は plan を消費せず判定も合成しない。サイドカーだけでラウンドを完了する。
  // それ以外の「決定済みの」取得停止はすべて判定を合成する: 台帳の未解決の Critical の判定し直しか、何も未解決でなければ
  // イベントなしの Comment である（SKILL の Step 1 の停止の分岐）。したがって合成済み成果物の無い決定済みの停止は、合成ゲートが
  // 「拒否した」判定し直しであり、判定は作られておらず、そのラウンドはきれいな停止のように台帳のまだ未解決の Critical を
  // 放置して exit 0 になってはならない。例外は理由の文字列と並んで「対象の種類」で判定する: この 2 つの理由を書くのは PR の
  // 経路だけなので（capture-local は決定済みの 3 つしか刻印しない）、`up-to-date` を名乗る local/file のサイドカーは
  // 偽造かずれた刻印であって PR の停止ではない。それで完了とすると、ローカルのキャッシュの未解決の Critical が exit 0 を
  // すり抜けてしまう。
  const completed =
    composed !== null ||
    (stop !== null &&
      targetClass.kind === 'pr' &&
      (stop.reason === 'up-to-date' || stop.reason === 'empty-diff'));
  // A stop carries no synthesised event, deliberately: the stop's rendered
  // blocker list comes from the cache ledger, which only a cache-writing
  // round rewrites — a stop never does — so a blocker fixed and committed
  // stays `open` there, and an exit code keyed on it is a failure no action
  // clears. The gate on the capture-stop path is the composed verdict read
  // above: Step 1's capture-stop branches re-rule the ledger's open
  // Criticals and call compose-review (its stopReRule gate machine-checks
  // the dispositions), so a standing blocker arrives here as a real
  // REQUEST_CHANGES and a ledger with nothing open completes with no event.
  // The PR stops (up-to-date, empty-diff) are the disclosed residual: they
  // write only the sidecar and exit 0 over whatever the PR cache holds open.
  //
  // 日本語
  // 停止は意図的に合成したイベントを持たない: 停止で描画されるブロッカーの一覧はキャッシュ台帳から来るが、それを書き換える
  // のはキャッシュを書くラウンドだけで、停止は決して書き換えない。そのため修正してコミットしたブロッカーもそこでは `open` の
  // まま残り、それに基づく終了コードはどんな行動でも解消できない失敗になる。取得停止の経路のゲートは、上で読んだ合成済み判定
  // である: Step 1 の取得停止の分岐が台帳の未解決の Critical を判定し直して compose-review を呼び（その stopReRule ゲートが
  // 処置を機械的に検査する）、未解決のブロッカーはここに本物の REQUEST_CHANGES として届き、何も未解決でない台帳は
  // イベントなしで完了する。PR の停止（up-to-date、empty-diff）が開示済みの残存事項である: それらはサイドカーだけを書き、
  // PR のキャッシュが何を未解決として持っていても exit 0 になる。

  const result: RunReviewResult = {
    completed,
    event: composed?.event ?? null,
    verdictLine: composed?.verdictLine ?? null,
    baseEvent: composed?.baseEvent ?? null,
    cappedBy: composed?.cappedBy ?? [],
    downgraded: composed?.downgraded ?? false,
    downgradedFrom: composed?.downgradedFrom ?? null,
    remediation: composed?.remediation ?? [],
    waivedFixes: composed?.waivedFixes ?? [],
    composedPath: composedPath ? resolve(composedPath) : null,
    expectedComposedName: composedNameFor(targetClass),
    reportPath: reportPath ? resolve(reportPath) : null,
    childExitCode,
    childSignal,
    timedOut,
    durationMs: Date.now() - startMs,
  };

  // Assign the exit code BEFORE writing the result: a stdout write can throw
  // (EPIPE once the pipe reader exits), and the exit code — not the prose — is
  // the contract a CI gate reads. A throw must not downgrade a blocking verdict
  // (exit 3) to yargs' generic failure (exit 1).
  // 結果を書く「前に」終了コードを設定する: stdout への書き込みは例外を投げうる（パイプの読み手が終了した後の EPIPE）。
  // CI のゲートが読む契約は文章ではなく終了コードであり、例外によってブロッキングな判定（exit 3）が yargs の汎用的な失敗
  // （exit 1）に格下げされてはならない。
  process.exitCode = exitCodeFor(completed, result.event, args.failOn);

  try {
    if (args.json) {
      writeStdoutLine(JSON.stringify(result, null, 2));
    } else if (completed) {
      writeStdoutLine(result.verdictLine ?? `Event: ${result.event}`);
      if (result.reportPath) writeStdoutLine(`Report: ${result.reportPath}`);
    } else {
      // Name the expectation: the pin is an exact-filename contract with the
      // skill's naming template, and by the time anyone investigates, Step 9
      // has swept `.qwen/tmp` — the near-miss name is gone. A no-verdict
      // report that does not say which file it was waiting for cannot be
      // diagnosed as a naming drift.
      // 期待していたものを名指しする: 固定名はスキルの命名テンプレートとの正確なファイル名の契約であり、誰かが調べる頃には
      // Step 9 が `.qwen/tmp` を掃除していて、惜しくも外れた名前は消えている。どのファイルを待っていたかを言わない判定なしの
      // 報告は、命名のずれとして診断できない。
      const detail =
        composedPath !== null
          ? `a composed verdict was found at ${resolve(composedPath)} but could not be parsed`
          : `no composed verdict was produced (expected ${join(
              REVIEW_TMP_DIR,
              composedNameFor(targetClass),
            )})`;
      writeStdoutLine(
        timedOut
          ? 'Review did not complete: timed out.'
          : `Review did not complete: ${detail}` +
              `${childExitCode !== null ? ` (CLI exit ${childExitCode})` : ''}` +
              `${childSignal !== null ? ` (killed by ${childSignal})` : ''}.`,
      );
    }
  } catch {
    // stdout is gone; the exit code above is the contract, not this prose.
    // stdout は失われた。契約は上の終了コードであり、この文章ではない。
  }
}

// 【補足】yargs のサブコマンド定義。`run [target]` の `[target]` は省略可能な位置引数。
// --approval-mode の既定が yolo なのは、ヘッドレス実行では確認プロンプトに答えられないため（describe 参照）。
export const runCommand: CommandModule = {
  command: 'run [target]',
  describe:
    'Run a full /review non-interactively and print the verdict (machine-readable with --json)',
  builder: (yargs) =>
    yargs
      .positional('target', {
        type: 'string',
        describe:
          'What to review: a PR number, a PR URL, or a file path; omit to review the local working tree',
      })
      .option('effort', {
        type: 'string',
        choices: [...EFFORT_LEVELS],
        describe:
          'The review effort. Defaults to the skill default for the target (high for a PR, medium locally).',
      })
      .option('comment', {
        type: 'boolean',
        default: false,
        describe:
          'Authorise posting the review to GitHub (PR targets only) — same meaning as `/review <pr> --comment`',
      })
      .option('resume', {
        type: 'boolean',
        default: false,
        describe:
          'Continue an interrupted review of this PR when its on-disk state still matches, instead of starting over (PR targets only) — same meaning as `/review <pr> --resume`. Falls back to a fresh review when nothing can be resumed. Not for a re-review after new commits — that is a plain run whose delta the incremental check scopes at high effort.',
      })
      .option('json', {
        type: 'boolean',
        default: false,
        describe: 'Print the full result as JSON on stdout',
      })
      .option('fail-on', {
        type: 'string',
        choices: ['none', 'request-changes'],
        default: 'none',
        describe:
          'Exit 3 when the review completes with this outcome — lets CI gate on the verdict without parsing output',
      })
      .option('timeout-minutes', {
        type: 'number',
        defaultDescription: '120',
        describe:
          'Terminate the review after this long without a verdict (exit 1). An explicit value also sets the soft deadline and tail reserve; huge reviews use at most 3 audit rounds, and a budget-stopped audit caps an otherwise-Approve verdict at Comment.',
      })
      .option('approval-mode', {
        type: 'string',
        default: 'yolo',
        choices: APPROVAL_MODES,
        describe:
          'Approval mode for the child CLI. The default is yolo: headless runs cannot answer ' +
          'confirmation prompts, and anything still unapproved would be auto-denied mid-review.',
      })
      .option('quiet', {
        type: 'boolean',
        default: false,
        describe: 'Suppress the child CLI progress stream on stderr',
      }),
  handler: async (argv) => {
    const timeout = Number(argv['timeout-minutes']);
    await runReview({
      target: argv['target'] as string | undefined,
      effort: argv['effort'] as string | undefined,
      comment: Boolean(argv['comment']),
      resume: Boolean(argv['resume']),
      json: Boolean(argv['json']),
      failOn: (argv['fail-on'] as 'none' | 'request-changes') ?? 'none',
      // `|| 120` would treat an explicit `--timeout-minutes 0` as falsy and
      // silently substitute the default; decide default-vs-value by finiteness
      // so 0 still reaches the 1-minute floor.
      // `|| 120` だと明示的な `--timeout-minutes 0` を偽値として扱い、黙って既定値に置き換えてしまう。既定値か指定値かを
      // 有限数かどうかで決めるので、0 も 1 分の下限に到達する。
      timeoutMinutes: Number.isFinite(timeout) ? Math.max(1, timeout) : 120,
      // Leave the absent default implicit: an explicit clock also changes the
      // huge-review round cap, which ordinary runs must continue to retain.
      // 指定が無いときの既定は暗黙のままにする: 明示的な時間指定は巨大レビューのラウンド上限も変えるが、通常の実行は
      // それを従来どおり保たなければならない。
      timeoutExplicit:
        argv['timeout-minutes'] !== undefined && Number.isFinite(timeout),
      approvalMode: String(argv['approval-mode'] ?? 'yolo'),
      quiet: Boolean(argv['quiet']),
    });
  },
};
