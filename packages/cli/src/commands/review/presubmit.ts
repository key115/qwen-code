/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Pre-submission checks for /review Step 7. Runs three deterministic
// gh-API queries and emits a single JSON report describing self-PR status,
// CI / build status, existing Qwen Code comment classification, and the
// downgrade decisions the LLM should apply when constructing the review
// event. On an Aone target the command routes at the `a1` CLI instead and
// emits the SAME report shape through the same shared writer: self-PR
// detection (the gate's whoami account vs the MR author), head drift
// (`sourceBranch` is the live head; no compare API, so `compare` stays
// null), merge-gate classification, and the existing-comment dedup.
//
// 日本語
// /review の Step 7 用の提出前チェック。決定的な gh API 問い合わせを 3 つ実行し、自分の PR か
// どうか、CI/ビルドの状態、既存の Qwen Code コメントの分類、そして LLM がレビューイベントを
// 組み立てる際に適用すべき格下げ判断を記した JSON レポートを 1 つ出力する。Aone の対象では
// コマンドは代わりに `a1` CLI を使い、同じ共有ライターで「同じ」形のレポートを出力する:
// 自分の MR の検出（ゲートの whoami アカウントと MR 作者の比較）、head のずれ（`sourceBranch` が
// 現在の head。compare API がないので `compare` は null のまま）、マージゲートの分類、既存
// コメントの重複排除。

// 【補足】このファイルの役割:
// - `qwen review presubmit <pr_number> <commit_sha> <owner_repo> <out_path>` の実装。
//   packages/cli/src/commands/review.ts で yargs サブコマンドとして登録される。
// - /review スキルの Step 7（レビュー提出直前）で呼ばれ、出力 JSON
//   （downgradeApprove / downgradeReasons / existingComments など）は compose-review.ts と
//   スキル本文が読み、Approve を Comment に格下げするか、重複コメントを落とすかを決める。
// - 主な判断: classifyHeadDrift（レビュー中に PR の head が進んだか）、classifyCi /
//   classifyAoneChecks（CI 状態）、classifyExistingComments（既存コメントとの重複・再投稿判定）。
// - GitHub は runPresubmit()、Aone は runPresubmitAone() が担当し、どちらも
//   writePresubmitReport() で同じ形のレポートを書く。

import type { CommandModule } from 'yargs';
import { writeFileSync, readFileSync } from 'node:fs';
import { writeStdoutLine } from '../../utils/stdioHelpers.js';
import {
  gh,
  ghApiAll,
  ghApiAllNested,
  currentUser,
  ensureAuthenticated,
  isOwnerRepo,
  setGhHost,
} from './lib/gh.js';
import { detectPlatformKind } from './lib/platform/registry.js';
import { ensureAoneAuthenticated } from './lib/platform/aone-client.js';
import {
  bareClaimLine,
  readClaimHead,
  severityOf,
} from './lib/inline-counts.js';
import { carriesCommentMarker } from './lib/review-footer.js';
import {
  LEDGER_ID_SHAPE,
  LEDGER_ID_TOKEN,
  canonicalLedgerId,
} from './lib/ledger.js';
import { ledgerClaimLine } from './compose-review.js';
import {
  aoneAccountName,
  getMrAuthorAndHead,
  getMrStatusChecks,
  listMrComments,
  type AoneMrComment,
} from './lib/platform/aone.js';

// 【補足】これから投稿する指摘 1 件のアンカー（ファイルパスと行範囲）。--new-findings の
// JSON を parseFindingsFile() で検証して作る。
interface FindingAnchor {
  path: string;
  line: number;
  startLine?: number;
  /**
   * Ledger id (`R<round>-<n>`) — carried-forward findings ONLY. The
   * orchestrator omits it on fresh findings of the current round: a fresh id
   * can never appear in a comment posted before this round, and admitting one
   * here would let a brand-new claim ride the id-less exemption into an
   * unrelated thread, or crowd `wantedIds` past the single-carried-finding
   * precondition and disable the exemption for a genuine re-post (#9212
   * review). Matching a carried id against an existing comment at the same
   * location is what marks that comment a re-post target instead of a
   * duplicate (#9208).
   *
   * 日本語
   * 台帳 ID（`R<round>-<n>`）— 前ラウンドから繰り越された指摘「だけ」が持つ。オーケストレーターは
   * 今回ラウンドの新規の指摘では省略する。新規 ID はこのラウンドより前に投稿されたコメントに
   * 現れるはずがなく、ここで受け入れると、全く新しい主張が「ID なし免除」に乗って無関係な
   * スレッドへ入り込んだり、`wantedIds` を膨らませて「繰り越し指摘が 1 件だけ」という前提を崩し、
   * 本物の再投稿の免除を無効化してしまう（#9212 レビュー）。同じ位置の既存コメントと繰り越し ID が
   * 一致することが、そのコメントを重複ではなく再投稿先として印づける（#9208）。
   */
  id?: string;
}

// 【補足】既存コメント 1 件の要約。classifyExistingComments() が各バケット
// （stale / resolved / overlap / repost / noConflict）に入れ、レポート JSON にそのまま出る。
interface CommentSummary {
  id: number;
  path: string;
  line: number;
  commit_id: string;
  body: string;
  /**
   * The comment author's login, when known. The authorship gate refuses
   * re-post exemptions on another account's comment; naming the author in the
   * report is what makes that refusal self-explanatory — without it the drop
   * line quotes a comment whose visible id matches the dropped finding, and
   * nothing in the report says authorship is why (#9212 review).
   *
   * 日本語
   * コメント作者のログイン名（分かる場合）。作者ゲートは他アカウントのコメントへの再投稿免除を
   * 拒否する。レポートに作者を書くことで、その拒否が自己説明的になる。これがないと、ドロップ行は
   * 表示上の ID が落とされた指摘と一致するコメントを引用するのに、作者が理由だとはレポートの
   * どこにも書かれない（#9212 レビュー）。
   */
  user?: string;
  /**
   * Set only on `repost` entries: the carried ledger ids a new finding
   * re-posts into this comment's thread (#9208). Usually the ids carried in
   * this comment's body; on the id-less fallback (a truly id-less own-account
   * original at an unambiguous location) it is the location's single wanted
   * id instead (#9212 review). A root leg matches at the finding's own
   * `(path, line)`;
   * the pipeline's own carry-REPLY leg matches on the id alone, and its
   * `path`/`line` are the reply's own — an anchor GitHub may have unmapped
   * (`line: null`) or a line the finding no longer sits on — so the
   * orchestrator's exemption joins on the id, never on the entry's location
   * (#9940 review, round 29).
   *
   * 日本語
   * `repost` エントリにだけ設定される: 新しい指摘がこのコメントのスレッドへ再投稿する、繰り越し
   * 台帳 ID（#9208）。通常はこのコメント本文が持つ ID だが、ID なしフォールバック（曖昧さのない
   * 位置にある、本当に ID を持たない自アカウントの元コメント）の場合は、その位置で求められている
   * 唯一の ID になる（#9212 レビュー）。ルート側は指摘自身の `(path, line)` で一致させ、パイプライン
   * 自身の繰り越し「返信」側は ID だけで一致させる。その `path`/`line` は返信自身のもの — GitHub が
   * 対応を外したかもしれないアンカー（`line: null`）や、指摘がもう存在しない行 — なので、
   * オーケストレーターの免除はエントリの位置ではなく常に ID で結合する（#9940 レビュー、ラウンド 29）。
   */
  matchedIds?: string[];
}

/**
 * The carried id this comment's claim line leads with, if any — read
 * through the SAME projection every other consumer of a carried id applies
 * (`ledgerClaimLine`: forged footer spans, comment-marker lines and leading
 * render-nothing residue stripped; the head-slot tokeniser for the id), so
 * this end can never call a posted comment id-less while the ledger
 * builder, the contradiction gate and the thread matcher carry it. It did:
 * a re-report drafted `**[Critical]** _— via Qwen Code /review_ R1-2: …`
 * posts with the span intact under attribution on, and the plain claim
 * line read here stopped at the `_` — the standing re-post landed in the
 * overlap bucket and was dedup-dropped every round while the ledger kept
 * carrying R1-2 (#9940 review, round 21). The marked leg keeps the
 * `null` shape the bare-leg guard keys on.
 *
 * 日本語
 * このコメントの主張行の先頭にある繰り越し ID（あれば）。繰り越し ID の他のすべての利用者が
 * 適用するのと「同じ」射影（`ledgerClaimLine`: 偽造されたフッター部分・コメントマーカー行・
 * 先頭の何も描画されない残骸を除去し、ID は先頭スロットのトークナイザーで読む）を通して読む。
 * これで、台帳ビルダー・矛盾ゲート・スレッド照合器が ID を持つと扱うコメントを、こちらだけが
 * ID なしと呼ぶことがなくなる。実際にそうなっていた: `**[Critical]** _— via Qwen Code /review_ R1-2: …`
 * と書かれた再報告は、帰属表示オンだとその部分をそのまま残して投稿され、ここで読む素の主張行は
 * `_` で止まった — 残存する再投稿は overlap バケットに入り、台帳が R1-2 を繰り越し続ける間、
 * 毎ラウンド重複として落とされた（#9940 レビュー、ラウンド 21）。マーカー付き側は、素の側の
 * ガードが頼る `null` の形を保つ。
 */
function extractCarriedIds(body: string): string[] {
  const marked = ledgerClaimLine(body);
  let line: string | null = marked === '' ? null : marked;
  if (line === null && carriesCommentMarker(body)) {
    // The attribution-off POSTED shape: `submit` strips the severity
    // prefix before posting, so the marker-less body carries the claim on
    // its first line and the severity in the trailing invisible marker.
    // Without reading the id back off that line, a carried re-post lands
    // as a plain overlap and is dedup-dropped from round 3 onward, while
    // the surviving id token bars the id-less fallback. The ONE bare-leg
    // read, shared with the thread matcher (`bareClaimLine`): an indented
    // code block on the first line carries no claim (#9940 review, audit).
    //
    // 日本語
    // 帰属表示オフで「投稿された」形: `submit` は投稿前に重大度プレフィックスを剥がすので、
    // マーカーを除いた本文は 1 行目に主張を、末尾の不可視マーカーに重大度を持つ。その行から ID を
    // 読み戻さないと、繰り越し再投稿は単なる overlap になってラウンド 3 以降重複として落とされ、
    // しかも残った ID トークンが ID なしフォールバックを阻む。素の側の読み取りは 1 か所だけで、
    // スレッド照合器と共有する（`bareClaimLine`）: 1 行目のインデントされたコードブロックは主張を
    // 持たない（#9940 レビュー、監査）。
    line = bareClaimLine(body);
  }
  // Through the head-slot tokeniser's own id read, the read the ledger
  // builder, the contradiction gate and the closure mint apply (#10291):
  // a re-post whose claim line leads with the axis tags OR a source tag
  // (`[probe] R1-2: …`) before its carried id must still read as that
  // id's re-post, or it lands in the plain overlap bucket and is
  // dedup-dropped every round. The anchored read over `.stripped` kept
  // the source tag at position 0 and read no id there (#9940 review,
  // round 21). The slot grammar keeps a mid-body mention ("see R3-2 for
  // context") non-carried, so the id-less fallback below stays safe.
  //
  // 日本語
  // 先頭スロットのトークナイザー自身の ID 読み取り（台帳ビルダー、矛盾ゲート、closure 生成が
  // 適用するもの。#10291）を通す: 主張行が繰り越し ID の前に軸タグやソースタグ（`[probe] R1-2: …`）を
  // 持つ再投稿も、その ID の再投稿として読まねばならない。さもないと単なる overlap バケットに入り
  // 毎ラウンド重複として落とされる。`.stripped` に対する先頭固定の読み取りは、ソースタグを位置 0 に
  // 残してそこで ID を読めなかった（#9940 レビュー、ラウンド 21）。スロット文法は本文途中の言及
  // （「see R3-2 for context」）を繰り越しにしないので、下の ID なしフォールバックは安全なまま。
  const carried = readClaimHead(line ?? '').id;
  return carried === undefined ? [] : [carried];
}

/**
 * ANY ledger-id-shaped token, anywhere in the body — deliberately UNBOUNDED.
 * The id-less fallback may only fire for a comment with NO id token at all,
 * so any mention keeps the comment out of it: a mid-body cross-reference
 * ("see R3-2 for context"), a hyphen run ("R3-2-1"), or a Markdown-emphasised
 * `_R3-2_` (the `\b` anchors miss it — `_` is a word character). The prefix
 * extractor returning [] cannot tell those apart from a truly id-less
 * original, and a false positive here is the safe direction: the finding
 * stays dropped and VISIBLE in the drop log instead of riding the fallback
 * into an unrelated thread (#9212 review).
 *
 * 日本語
 * 本文のどこかにある、台帳 ID の形をした任意のトークン — 意図的に境界なし。ID なしフォール
 * バックは ID トークンを一切持たないコメントにだけ発動してよいので、どんな言及でもコメントを
 * そこから外す: 本文途中の相互参照（「see R3-2 for context」）、ハイフンの連続（「R3-2-1」）、
 * Markdown で強調された `_R3-2_`（`\b` アンカーは取りこぼす — `_` は単語文字）。[] を返す
 * 先頭抽出器はこれらと本当に ID のない元コメントを区別できず、ここでの偽陽性は安全な方向:
 * 指摘は落とされたまま、フォールバックに乗って無関係なスレッドへ入るのではなく、ドロップログで
 * 「見える」状態に留まる（#9212 レビュー）。
 */
const ANY_CARRIED_ID = new RegExp(LEDGER_ID_TOKEN);

// 【補足】GitHub の PR レビューコメント API（pulls/{n}/comments）の応答 1 件の必要部分。
// Aone のコメントも aoneCommentToPresubmitComment() でこの形に変換される。
// （pr-context.ts にも同名の RawComment があるが、こちらはファイル内専用の別定義。）
interface RawComment {
  id: number;
  body?: string;
  path?: string;
  line?: number;
  start_line?: number;
  /** The anchor's line at posting time — what GitHub keeps when a later commit unmaps `line`. （投稿時点のアンカー行。後のコミットで `line` の対応が外れても GitHub が保持する値。） */
  original_line?: number;
  commit_id?: string;
  in_reply_to_id?: number;
  user?: { login?: string };
}

// 【補足】GitHub Checks API（commits/{sha}/check-runs）の check run 1 件。
// status は進行状態（queued / in_progress / completed …）、conclusion は完了時の結果
// （success / failure / skipped …）。
interface CheckRun {
  name: string;
  status: string;
  conclusion: string | null;
  /** ISO timestamps from the API — how re-runs of one name are ordered. （API の ISO タイムスタンプ。同名の再実行をこれで順序付ける。） */
  started_at?: string | null;
  completed_at?: string | null;
  details_url?: string;
  html_url?: string;
}

/**
 * When this run's verdict was reached, for ordering re-runs of one name.
 * ISO-8601 strings compare correctly as strings; a run with no timestamp
 * sorts earliest, so it can never displace a dated verdict.
 *
 * 日本語
 * 同名の再実行を順序付けるための、この実行の判定が出た時刻。ISO-8601 文字列は文字列のまま
 * 正しく比較できる。タイムスタンプのない実行は最も古いものとして並ぶので、日時付きの判定を
 * 押しのけることはない。
 */
function verdictStamp(run: CheckRun): string {
  return run.completed_at ?? run.started_at ?? '';
}

// 【補足】旧来の Commit Status API（commits/{sha}/status）の 1 件。context が名前、state が
// success / failure / error / pending。Checks API とは別系統なので両方を見る。
interface CommitStatus {
  context: string;
  state: string;
}

const FAIL_CONCLUSIONS = new Set([
  'failure',
  'cancelled',
  'timed_out',
  'action_required',
  // GitHub reports a workflow that could not start as `startup_failure`. It is
  // a failure, and leaving it out let it count as an execution that added no
  // failed name — an all_pass on a commit whose CI never ran.
  // （GitHub は開始できなかったワークフローを `startup_failure` と報告する。これは失敗であり、
  // 除外していたせいで「失敗名を追加しない実行」として数えられ、CI が一度も走っていないコミットが
  // all_pass になっていた。）
  'startup_failure',
]);
const FAIL_STATUS_STATES = new Set(['failure', 'error']);
// GitHub check-run statuses that mean "still going". `waiting` and `requested`
// are real active states — omitting them mislabels a commit whose only check is
// waiting as `no_checks` with a spurious "every check was skipped" reason.
// （「まだ進行中」を意味する GitHub の check run の status。`waiting` と `requested` も本物の
// 進行中状態で、除外すると唯一のチェックが待機中のコミットを `no_checks` と誤分類し、
// 「すべてのチェックがスキップされた」という誤った理由を付けてしまう。）
const PENDING_STATES = new Set([
  'queued',
  'in_progress',
  'pending',
  'waiting',
  'requested',
]);

/**
 * Conclusions that mean the job did not execute. GitHub reports these with
 * `status: completed`, so they used to fall through both branches of the
 * classifier and land the run in `all_pass` — a job that never ran was scored
 * as a job that passed.
 *
 * This is not a theoretical hole. `/review` treats green CI as its licence to
 * approve (see "Why downgrade APPROVE when CI is non-green" in DESIGN.md), and
 * the whole design delegates runtime truth to CI because the LLM pipeline reads
 * code statically. On PR #6486 the one job that would have exercised the new
 * hotkey — `Integration Tests (CLI, No Sandbox)` — was `skipped`, as were the
 * macOS and Windows `Test` jobs. The delegation returned nothing, and returned
 * it looking like a pass.
 *
 * 日本語
 * ジョブが実行されなかったことを意味する conclusion。GitHub はこれらを `status: completed` で
 * 報告するので、以前は分類器のどちらの分岐もすり抜けて `all_pass` に入っていた — 実行されて
 * いないジョブが合格扱いされていた。
 *
 * 理論上の穴ではない。`/review` は緑の CI を承認の許可証として扱い（DESIGN.md の「Why downgrade
 * APPROVE when CI is non-green」参照）、LLM パイプラインはコードを静的に読むだけなので、実行時の
 * 真実は設計全体として CI に委ねている。PR #6486 では、新しいホットキーを実際に動かすはずの唯一の
 * ジョブ `Integration Tests (CLI, No Sandbox)` が `skipped` で、macOS と Windows の `Test` ジョブも
 * 同様だった。委任先は何も返さず、しかもそれが合格のように見えていた。
 */
const NOT_RUN_CONCLUSIONS = new Set(['skipped', 'neutral', 'stale']);

// 【補足】この presubmit 自体が GitHub Actions 上で動いている場合、その実行（GITHUB_RUN_ID）に
// 属する check run を判定から除外するための判定関数。【推測】自分自身は当然まだ実行中なので、
// 含めると常に「CI 実行中」で Approve が格下げされてしまう。
function isCurrentActionsRunCheck(run: CheckRun): boolean {
  const runId = process.env['GITHUB_RUN_ID'];
  if (!runId) return false;

  const runUrlMarker = `/actions/runs/${runId}/`;
  return [run.details_url, run.html_url].some(
    (url) => typeof url === 'string' && url.includes(runUrlMarker),
  );
}

// 【補足】yargs が解析した CLI 引数。'new-findings' はハイフンを含むのでクォート付きのキー名。
interface PresubmitArgs {
  pr_number: string;
  commit_sha: string;
  owner_repo: string;
  out_path: string;
  'new-findings'?: string;
}

/**
 * Read the `--new-findings` file into a validated anchor list, or `null` when
 * it cannot be trusted. `null` is the fail-safe value: `classifyHeadDrift`
 * treats an unknown finding set as at-risk, so a malformed file downgrades
 * the verdict rather than proving a false all-clear. A shorter-than-real list
 * would be the dangerous outcome (a dropped finding reads as disjoint), so
 * any entry lacking a string `path` — or carrying a non-null, non-string
 * or misshapen `id` — rejects the WHOLE file rather than being skipped.
 *
 * This input is deliberately NOT the canonical findings artifact Step 6
 * writes, and accepting that file was implemented, reviewed and reverted
 * (#9218). Two of its fields do not mean here what they mean upstream, and
 * both feed the overlap leg — so adopting them would trade a loud rejection
 * for a silent one:
 *
 *  - `locations[].line` is the agent's CLAIM. The posted line is the one
 *    `resolve-anchors` computes into `…-anchors-resolved.json`, and nothing
 *    writes it back into the artifact, so a claimed or absent line would key
 *    the overlap test on a number the comment was never placed at — a
 *    duplicate then reads as disjoint.
 *  - `id` is required on every finding — `isPostable` filters what posts, not
 *    what carries an id — while `FindingAnchor.id` is the carried-re-post
 *    signal alone, and the id-less fallback in `classifyExistingComments`
 *    reads a fresh id at an unambiguous location as one of those signals.
 *
 * The skill therefore writes this file from the RESOLVED anchors; the artifact
 * is what `findings` and `resolve-anchors` read, never what this reads.
 *
 * Neither raw resolver file is this list: both input and resolved entries
 * carry `anchor`, and resolved entries also carry metadata such as `status`
 * and `claimedLine`. Only the minimal list's keys are accepted, so a missed
 * `startLine` rename cannot silently collapse a range to a single line.
 *
 * 日本語
 * `--new-findings` ファイルを検証済みのアンカー一覧として読む。信頼できなければ `null`。`null` は
 * フェイルセーフな値: `classifyHeadDrift` は不明な指摘集合を「危険あり」として扱うので、不正な
 * ファイルは誤った「問題なし」を証明するのではなく判定を格下げする。実際より短いリストこそ危険な
 * 結果（落とされた指摘は「交差なし」に見える）なので、文字列の `path` を持たない、または null でも
 * 文字列でもない/形の崩れた `id` を持つエントリが 1 つでもあれば、スキップせずにファイル「全体」を
 * 拒否する。
 *
 * この入力は意図的に、Step 6 が書く正規の指摘成果物（findings artifact）では「ない」。それを
 * 受け入れる実装は作られ、レビューされ、差し戻された（#9218）。そのフィールドのうち 2 つは、
 * 上流での意味とここでの意味が異なり、どちらも overlap 判定に入る。採用すれば、目立つ拒否を
 * 目立たない拒否に置き換えることになる:
 *
 *  - `locations[].line` はエージェントの「主張」。投稿される行は `resolve-anchors` が
 *    `…-anchors-resolved.json` に計算したもので、成果物には書き戻されないので、主張された行や
 *    欠けた行で overlap 判定をすると、コメントが実際には置かれていない番号で比較することになり、
 *    重複が「交差なし」に見えてしまう。
 *  - `id` はすべての指摘に必須（`isPostable` が絞るのは投稿されるものであって ID を持つものでは
 *    ない）だが、`FindingAnchor.id` は「繰り越し再投稿」のシグナルそのもの。`classifyExistingComments`
 *    の ID なしフォールバックは、曖昧さのない位置にある新規 ID をそのシグナルの 1 つとして読んでしまう。
 *
 * だからスキルはこのファイルを「解決済み」アンカーから書く。成果物は `findings` と
 * `resolve-anchors` が読むもので、これが読むものではない。
 *
 * 生のリゾルバーファイルのどちらもこのリストではない: 入力エントリも解決済みエントリも `anchor` を
 * 持ち、解決済みエントリはさらに `status` や `claimedLine` などのメタデータを持つ。最小リストの
 * キーだけを受け入れるので、`startLine` の改名漏れで範囲が黙って 1 行に潰れることはない。
 * 【補足】期待する形式: `[{ "path": "a.ts", "line": 10, "start_line": 8, "id": "R2-1" }, ...]`。
 * onInvalid コールバックは不正理由の詳細文字列を受け取り、レポートの格下げ理由に載る。
 */
export function parseFindingsFile(
  path: string,
  onInvalid?: (detail: string) => void,
): FindingAnchor[] | null {
  const invalid = (detail: string): null => {
    onInvalid?.(detail);
    return null;
  };
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return invalid('could not read a JSON file');
  }
  if (!Array.isArray(parsed)) return invalid('expected an array');
  const out: FindingAnchor[] = [];
  for (const entry of parsed) {
    if (
      typeof entry !== 'object' ||
      entry === null ||
      typeof (entry as { path?: unknown }).path !== 'string'
    ) {
      return invalid('each entry needs a string path');
    }
    const e = entry as {
      path: string;
      line?: unknown;
      start_line?: unknown;
      id?: unknown;
    };
    // Null optional fields are absent, as with `id` below; other metadata
    // must not be silently discarded from either resolver file.
    // （null のオプションフィールドは、下の `id` と同様に「無い」とみなす。それ以外のメタデータを
    // どちらのリゾルバーファイルからも黙って捨ててはならない。）
    const unexpectedKey = Object.entries(entry).find(
      ([key, value]) =>
        value != null && !['path', 'line', 'start_line', 'id'].includes(key),
    )?.[0];
    if (unexpectedKey !== undefined) {
      return invalid(`unexpected key ${quoteFindingValue(unexpectedKey)}`);
    }
    if (
      e.line != null &&
      (typeof e.line !== 'number' || !Number.isInteger(e.line) || e.line < 0)
    ) {
      return invalid('line must be a nonnegative integer');
    }
    if (
      e.start_line != null &&
      (typeof e.start_line !== 'number' ||
        !Number.isInteger(e.start_line) ||
        e.start_line <= 0 ||
        typeof e.line !== 'number' ||
        e.line <= 0)
    ) {
      return invalid('start_line needs a positive integer and a positive line');
    }
    // Same fail-safe as `path`: an `id` of the wrong type or shape is a
    // malformed file, and silently ignoring it would let a carried re-post
    // read as a fresh duplicate at the very location it belongs (a typo'd
    // id can never match the extractor, silently disabling the exemption).
    // `null` means "no id" — JSON has no `undefined`, so a producer that
    // emits the key uniformly uses null for id-less findings; that is a
    // missing optional field, not a malformed file.
    // （`path` と同じフェイルセーフ: 型や形の誤った `id` は不正なファイルで、黙って無視すると
    // 繰り越し再投稿が、まさに属すべき位置で新規の重複として読まれてしまう（打ち間違えた ID は
    // 抽出器と決して一致せず、免除が黙って無効になる）。`null` は「ID なし」を意味する — JSON には
    // `undefined` がないので、キーを一律に出力する生成側は ID のない指摘に null を使う。それは
    // 欠けたオプションフィールドであって不正なファイルではない。）
    if (
      e.id !== undefined &&
      e.id !== null &&
      (typeof e.id !== 'string' || !LEDGER_ID_SHAPE.test(e.id))
    ) {
      return invalid(
        `id must be R<round>-<n>${typeof e.id === 'string' ? `: ${quoteFindingValue(e.id, 30)}` : ''}`,
      );
    }
    out.push({
      path: e.path,
      line: typeof e.line === 'number' ? e.line : 0,
      ...(typeof e.start_line === 'number' ? { startLine: e.start_line } : {}),
      ...(typeof e.id === 'string' ? { id: e.id } : {}),
    });
  }
  return out;
}

// 【補足】不正な値をエラー文に安全に埋め込むため、JSON 文字列としてクォートし、maxLength を
// 超えるなら「…」付きで切り詰める。`for (const point of value)` はコードポイント単位で回るので、
// サロゲートペア（絵文字など）や JSON エスケープを途中で切らない。
function quoteFindingValue(value: string, maxLength = 40): string {
  const quoted = JSON.stringify(value);
  if (quoted.length <= maxLength) return quoted;
  let prefix = '';
  for (const point of value) {
    if (JSON.stringify(`${prefix}${point}…`).length > maxLength) break;
    prefix += point;
  }
  return JSON.stringify(`${prefix}…`);
}

/** Best-effort delta between the reviewed SHA and the live head. （レビューした SHA と現在の head の差分（ベストエフォート）。） */
export interface CompareSummary {
  /** GitHub compare `status`: ahead | behind | diverged | identical.
   * `diverged` means the reviewed commit is no longer an ancestor — a
   * force-push rewrote the history the review read.
   * （GitHub compare の `status`。`diverged` はレビューしたコミットがもう祖先でない、つまり
   * force-push がレビュー時に読んだ履歴を書き換えたことを意味する。） */
  status: string;
  aheadBy: number;
  /** Files the unreviewed commits touched (capped at FILES_TOUCHED_CAP). （未レビューのコミットが触ったファイル（FILES_TOUCHED_CAP で上限）。） */
  filesTouched: string[];
  /** Count before the cap. When it exceeds `filesTouched.length` the list
   * was cut — and the compare endpoint itself caps at 300, so a total of
   * 300 may also be incomplete. `anchorsAtRisk` accounts for both.
   * （上限適用前の件数。`filesTouched.length` を超えていればリストは切られている。compare
   * エンドポイント自体も 300 件で打ち切るので、合計 300 も不完全かもしれない。`anchorsAtRisk` は
   * 両方を考慮する。） */
  filesTotal: number;
}

/** GitHub's compare endpoint returns at most this many files. （GitHub の compare エンドポイントが返す最大ファイル数。） */
const COMPARE_API_FILES_CAP = 300;
const FILES_TOUCHED_CAP = 50;

// 【補足】head のずれ判定の結果。レポート JSON の `headDrift` にそのまま出力される。
export interface HeadDrift {
  reviewedSha: string;
  liveHeadSha: string;
  drifted: boolean;
  compare: CompareSummary | null;
  /**
   * The submit-or-restart decision, computed here rather than delegated to
   * prose: could the unreviewed commits have invalidated the review's inline
   * anchors? True whenever the answer cannot be PROVEN no — compare
   * unavailable, history diverged (force-push), the touched-file list
   * truncated (locally or by the API's own 300 cap), or no findings list
   * supplied to intersect against. A dropped path cannot intersect, so a
   * naive intersection over a truncated list fails open — measured on a real
   * 283-file base-merge drift where the 50 surviving alphabetically-first
   * paths contained no packages/cli or packages/core file at all, i.e. the
   * gate read "safe" on exactly the largest drifts.
   *
   * 日本語
   * 「提出するか、やり直すか」の判断。文章に委ねずここで計算する: 未レビューのコミットが
   * レビューのインラインアンカーを無効にしえたか？ 答えが「いいえ」と「証明」できない限り
   * true — compare が使えない、履歴が分岐した（force-push）、触ったファイルの一覧が切り詰め
   * られた（ローカルで、または API 自身の 300 件上限で）、交差させる指摘一覧が渡されていない。
   * 落とされたパスは交差しえないので、切り詰められた一覧での素朴な交差判定はフェイルオープンに
   * なる — 実際の 283 ファイルのベースマージによるずれで計測したところ、アルファベット順で残った
   * 先頭 50 パスには packages/cli も packages/core のファイルも 1 つもなく、つまりゲートはまさに
   * 最大のずれで「安全」と判定していた。
   */
  anchorsAtRisk: boolean;
}

/**
 * Did the PR advance while the review ran, and what does that do to the
 * verdict?
 *
 * A drifted head means commits exist on the PR that no agent read; an
 * Approve issued past them certifies code nobody reviewed. Dogfooded on a
 * live PR whose head moved four times in one day: the run that noticed did
 * so by luck (a context compression happened to trigger a re-fetch), and
 * runs that would not have noticed had no gate. So drift is detected here,
 * at the submission gate, and the downgrade rides the machinery that
 * already exists rather than a new rule the model must remember.
 *
 * `findingPaths` is the file set the review's inline comments anchor to
 * (null = unknown, which is fail-safe). Kept pure for unit testing; the gh
 * calls stay in `runPresubmit`.
 *
 * 日本語
 * レビュー実行中に PR は進んだか、そしてそれは判定にどう影響するか？
 *
 * head がずれているということは、どのエージェントも読んでいないコミットが PR 上にあるということ。
 * それらを越えて出した Approve は、誰もレビューしていないコードを認定してしまう。1 日に 4 回
 * head が動いた実際の PR でドッグフーディングしたところ、気づいた実行は運が良かっただけ（コンテキスト
 * 圧縮がたまたま再取得を引き起こした）で、気づかなかったはずの実行にはゲートがなかった。だから
 * ずれは提出ゲートであるここで検出し、格下げはモデルが覚えておくべき新ルールではなく、既存の
 * 仕組みに乗せる。
 *
 * `findingPaths` はレビューのインラインコメントが固定されるファイルの集合（null = 不明で、
 * フェイルセーフ）。単体テストのため純粋関数に保ち、gh 呼び出しは `runPresubmit` に置く。
 */
export function classifyHeadDrift(
  reviewedSha: string,
  liveHeadSha: string,
  compare: CompareSummary | null,
  findingPaths: string[] | null,
): { headDrift: HeadDrift; downgradeReason?: string } {
  // `identical` is the only status that proves the reviewed SHA and the live
  // head are the SAME commit (an abbreviated SHA vs its full form) — a
  // SHA-string mismatch must not cap the verdict against that. `behind` is
  // NOT proof of sameness: it means the head force-pushed BACK to an earlier
  // commit, so the reviewed SHA is ahead of the head and no longer on the
  // PR's line — its anchors may not exist in the head at all. That is drift.
  // （レビューした SHA と現在の head が「同じ」コミットであることを証明できる status は
  // `identical` だけ（省略形 SHA と完全形の比較など）— SHA 文字列が違うだけで判定を制限しては
  // ならない。`behind` は同一性の証明では「ない」: head がより前のコミットへ force-push で戻された
  // ことを意味し、レビューした SHA は head より先にあって PR の系列から外れている。そのアンカーは
  // head に全く存在しないかもしれない。それはずれである。）
  const provedSame = compare !== null && compare.status === 'identical';
  const drifted =
    liveHeadSha !== '' && reviewedSha !== liveHeadSha && !provedSame;
  if (!drifted) {
    return {
      headDrift: {
        reviewedSha,
        liveHeadSha,
        drifted: false,
        compare: null,
        anchorsAtRisk: false,
      },
    };
  }
  const truncated =
    compare !== null &&
    (compare.filesTotal > compare.filesTouched.length ||
      compare.filesTotal >= COMPARE_API_FILES_CAP);
  const anchorsAtRisk =
    compare === null ||
    compare.status === 'diverged' ||
    // `behind` moved the head off the reviewed commit's line — treat its
    // anchors as at risk like a force-push, regardless of the touched files.
    // （`behind` は head をレビューしたコミットの系列から外したので、触ったファイルに関係なく
    // force-push と同様にアンカーを危険ありとして扱う。）
    compare.status === 'behind' ||
    truncated ||
    findingPaths === null ||
    findingPaths.some((p) => compare.filesTouched.includes(p));
  // GitHub's compare caps `files` at 300, so a total AT the cap may be an
  // undercount — render it as a lower bound rather than a precise (and
  // possibly wrong) public number.
  // （GitHub の compare は `files` を 300 件で打ち切るので、上限ちょうどの合計は過少かもしれない。
  // 正確な（そして誤りかもしれない）公開数値ではなく、下限として「300+」と表示する。）
  const fileCount =
    compare !== null && compare.filesTotal >= COMPARE_API_FILES_CAP
      ? `${COMPARE_API_FILES_CAP}+`
      : `${compare?.filesTotal ?? 0}`;
  const detail =
    compare === null
      ? ''
      : compare.status === 'diverged'
        ? ' (history rewritten — the reviewed commit is no longer on the PR)'
        : compare.status === 'behind'
          ? ' (PR head moved to an earlier commit — the reviewed commit is no longer the head)'
          : ` (+${compare.aheadBy} unreviewed commit(s) touching ${fileCount} file(s))`;
  return {
    headDrift: {
      reviewedSha,
      liveHeadSha,
      drifted: true,
      compare,
      anchorsAtRisk,
    },
    downgradeReason:
      `PR head advanced during review: reviewed ${reviewedSha.slice(0, 8)}, ` +
      `PR is now at ${liveHeadSha.slice(0, 8)}${detail}`,
  };
}

// 【補足】GitHub の check run と commit status から CI 全体の状態を 4 クラスに分類する:
// any_failure（失敗あり）> no_checks（チェックが 1 件もない）> all_pending（実行中あり）
// > no_checks（全部スキップされ何も実行されていない）> all_pass の順に判定する。
// 戻り値は writePresubmitReport() の格下げ判断に使われる。
// 戻り値型は明示せず推論に任せている（TypeScript は関数本体から戻り値型を推論できる）。
export function classifyCi(checkRuns: CheckRun[], statuses: CommitStatus[]) {
  const failedCheckNames: string[] = [];
  let hasPending = false;
  const relevantCheckRuns = checkRuns.filter(
    (run) => !isCurrentActionsRunCheck(run),
  );

  // A job that ran and a job that was skipped can share a name — GitHub emits
  // one check run per matrix leg and per re-dispatch, and this repo's routing
  // workflows (`authorize`, `review-pr`, `precheck-pr`) routinely produce both.
  // So "did it run" is a question about the NAME, not about any single run:
  // a name counts as executed if ANY of its runs reached a real conclusion.
  // Without this, every review would disclose a dozen routing jobs as unrun.
  //
  // 日本語
  // 実行されたジョブとスキップされたジョブが同じ名前を共有することがある — GitHub はマトリクスの
  // 脚ごと・再ディスパッチごとに check run を 1 つ出し、このリポジトリのルーティングワークフロー
  // （`authorize`、`review-pr`、`precheck-pr`）は日常的に両方を生む。だから「実行されたか」は個々の
  // 実行ではなく「名前」についての問い: 名前は、その実行のどれかが本物の conclusion に達していれば
  // 実行済みとみなす。これがないと、すべてのレビューが十数個のルーティングジョブを未実行として
  // 開示してしまう。
  const executedNames = new Set<string>();
  const notRunNames = new Set<string>();
  for (const run of relevantCheckRuns) {
    if (run.status !== 'completed') continue;
    if (!run.conclusion || NOT_RUN_CONCLUSIONS.has(run.conclusion)) {
      // A completed run with NO conclusion produced no verdict about this
      // commit, which is the same thing `skipped` means for a review. Leaving it
      // invisible to both tallies made the class fall through to `no_checks`
      // while `skippedCheckNames` stayed empty — the downgrade then read
      // "every check was skipped ()", naming nothing.
      // （conclusion の「ない」完了済み実行は、このコミットについて何の判定も出していない。それは
      // レビューにとって `skipped` と同じ意味。どちらの集計からも見えないままにすると、クラスは
      // `no_checks` に落ちる一方で `skippedCheckNames` は空のままになり、格下げ理由が
      // 「every check was skipped ()」と何も名指さない文になっていた。）
      notRunNames.add(run.name);
    } else {
      executedNames.add(run.name);
    }
  }
  const skippedCheckNames = [...notRunNames]
    .filter((n) => !executedNames.has(n))
    .sort();

  // Failure is judged per NAME, like execution above — and by the name's
  // LATEST verdict, because a name's runs supersede each other: this repo's
  // routing workflows re-dispatch a name several times per commit and cancel
  // the displaced runs, and a flaky job re-run to green leaves its failed
  // attempt behind. Any single failing run used to push its name into
  // `failedCheckNames`, so a check whose newest run PASSED was reported as
  // "CI failing" — two real reviews were downgraded from Approve over exactly
  // that (`route` at #7150, seven routing names at #7171), each on a commit
  // whose every live check was green. The latest run per name is also what
  // GitHub's own PR page shows, so this judges the same evidence a human
  // reviewer sees there. Skipped/neutral/stale runs stay non-verdicts: a
  // re-dispatch that skipped must not erase a real failure beside it.
  //
  // 日本語
  // 失敗は上の実行判定と同様に「名前」単位で、しかもその名前の「最新の」判定で判断する。同名の
  // 実行は互いに置き換わるからだ: このリポジトリのルーティングワークフローはコミットごとに同じ名前を
  // 何度も再ディスパッチして置き換えられた実行をキャンセルし、不安定なジョブを再実行して緑にすると
  // 失敗した試行が残る。以前は失敗した実行が 1 つでもあればその名前を `failedCheckNames` に入れて
  // いたため、最新の実行が「合格」したチェックが「CI failing」と報告された — 実際に 2 件のレビューが
  // まさにそれで Approve から格下げされた（#7150 の `route`、#7171 の 7 つのルーティング名）。どちらも
  // 有効なチェックはすべて緑のコミットだった。名前ごとの最新実行は GitHub 自身の PR ページが表示する
  // ものでもあり、人間のレビュアーがそこで見るのと同じ証拠で判断することになる。
  // skipped/neutral/stale の実行は引き続き判定扱いしない: スキップされた再ディスパッチが、隣の本物の
  // 失敗を消してはならない。
  const latestVerdicts = new Map<string, CheckRun>();
  for (const run of relevantCheckRuns) {
    if (run.status !== 'completed') {
      if (PENDING_STATES.has(run.status)) hasPending = true;
      continue;
    }
    if (!run.conclusion || NOT_RUN_CONCLUSIONS.has(run.conclusion)) continue;
    const prev = latestVerdicts.get(run.name);
    // Strict `>`: on equal (or absent) stamps the first-seen run keeps the
    // name, and the API lists newest first.
    // （厳密な `>`: タイムスタンプが等しい（または無い）場合は最初に見た実行がその名前を保持する。
    // API は新しい順に並べて返す。）
    if (!prev || verdictStamp(run) > verdictStamp(prev)) {
      latestVerdicts.set(run.name, run);
    }
  }
  for (const [name, run] of latestVerdicts) {
    if (FAIL_CONCLUSIONS.has(run.conclusion as string)) {
      failedCheckNames.push(name);
    }
  }
  for (const s of statuses) {
    if (FAIL_STATUS_STATES.has(s.state)) {
      failedCheckNames.push(s.context);
    } else if (PENDING_STATES.has(s.state)) {
      hasPending = true;
    }
  }

  let cls: 'all_pass' | 'any_failure' | 'all_pending' | 'no_checks';
  if (failedCheckNames.length > 0) {
    cls = 'any_failure';
  } else if (relevantCheckRuns.length === 0 && statuses.length === 0) {
    cls = 'no_checks';
  } else if (hasPending) {
    cls = 'all_pending';
  } else if (executedNames.size === 0 && statuses.length === 0) {
    // Every check was skipped. Nothing ran, nothing failed — and the old
    // classifier called that `all_pass`, licensing an approval on the strength
    // of a CI run that did not happen.
    // （すべてのチェックがスキップされた。何も実行されず、何も失敗していない — 古い分類器はそれを
    // `all_pass` と呼び、起きていない CI 実行を根拠に承認を許可していた。）
    cls = 'no_checks';
  } else {
    cls = 'all_pass';
  }

  return {
    class: cls,
    // Dedupe: a matrix job failing on N platforms pushes its name N times,
    // and `skippedCheckNames` already dedupes — keep the message consistent.
    // （重複除去: N 個のプラットフォームで失敗したマトリクスジョブは名前を N 回追加する。
    // `skippedCheckNames` は既に重複除去しているので、メッセージを一貫させる。）
    failedCheckNames: [...new Set(failedCheckNames)],
    /**
     * Checks that never executed at this commit. NOT a downgrade on its own —
     * most are routing jobs, and a docs-only PR legitimately skips the test
     * matrix. It is a disclosure: Step 7 rules on whether a skipped check is
     * one that would have exercised THIS diff, which presubmit cannot know.
     *
     * 日本語
     * このコミットで一度も実行されなかったチェック。これ単体では格下げしない — ほとんどは
     * ルーティングジョブで、ドキュメントだけの PR は正当にテストマトリクスをスキップする。これは
     * 開示であり、スキップされたチェックが「この」差分を動かしたはずのものかどうかは Step 7 が
     * 判断する（presubmit には分からない）。
     */
    skippedCheckNames,
    totalChecks: relevantCheckRuns.length + statuses.length,
  };
}

/**
 * Aone merge-gate / CI states → the same verdict classes classifyCi emits.
 * `a1 repo mr status` reports the gates that decide `readyToMerge`
 * (discussion, approver_number, test, ai_comment, …); the classifier reads
 * whatever entries arrive, tolerant on key spelling, and never lets an
 * unreadable state read as a pass — an unrecognized word lands with the
 * pending class, which caps an Approve exactly like a still-running check.
 *
 * 日本語
 * Aone のマージゲート / CI の状態 → classifyCi が出すのと同じ判定クラスへの対応付け。
 * `a1 repo mr status` は `readyToMerge` を決めるゲート（discussion、approver_number、test、
 * ai_comment、…）を報告する。分類器は届いたエントリを何でも読み、キー名の綴りの違いに寛容で、
 * 読めない状態を決して合格扱いしない — 認識できない語は pending クラスに入り、まだ実行中の
 * チェックと全く同じく Approve を制限する。
 */
const AONE_CHECK_PASS = new Set([
  'success',
  'succeeded',
  'pass',
  'passed',
  'ok',
  'satisfied',
  'green',
  'done',
]);
const AONE_CHECK_FAIL = new Set([
  'failure',
  'failed',
  'fail',
  'error',
  'errored',
  'unsatisfied',
  'blocked',
  'red',
  'rejected',
]);
const AONE_CHECK_NOT_RUN = new Set([
  'skipped',
  'neutral',
  'stale',
  'waived',
  'disabled',
  'not_applicable',
]);

// 【補足】Aone のチェック 1 件から表示名を取り出す。キー名が一定しないので候補を順に試し、
// 何もなければ `check-<番号>` を使う。`Record<string, unknown>` は「任意キーで値の型は不明」な
// オブジェクト型（Java の Map<String, Object> に近い）。
function aoneCheckName(c: Record<string, unknown>, index: number): string {
  for (const key of ['name', 'context', 'check', 'title']) {
    const v = c[key];
    if (typeof v === 'string' && v.trim() !== '') return v.trim();
  }
  return `check-${index + 1}`;
}

function aoneCheckState(c: Record<string, unknown>): string {
  // A value that lands in a known word set beats an unrecognized word in
  // another key: `status: 'completed'` beside `conclusion: 'success'` must
  // read as passed, not as still-running (the lifecycle-words-first reading
  // would cap every Approve on that MR forever). Verdict keys lead; when no
  // value is recognized the first non-empty one is returned, and the
  // classifier's pending bucket keeps that shape fail-closed.
  // （既知の語集合に入る値は、別キーの認識できない語より優先する: `conclusion: 'success'` の横の
  // `status: 'completed'` は実行中ではなく合格と読まねばならない（ライフサイクル語を優先すると、
  // その MR のすべての Approve が永久に制限される）。判定系のキーを先に見る。どの値も認識できなければ
  // 最初の空でない値を返し、分類器の pending バケットがその形をフェイルクローズに保つ。）
  let fallback = '';
  for (const key of ['conclusion', 'result', 'state', 'status']) {
    const v = c[key];
    if (typeof v !== 'string' || v.trim() === '') continue;
    const norm = v.trim().toLowerCase();
    if (
      AONE_CHECK_PASS.has(norm) ||
      AONE_CHECK_FAIL.has(norm) ||
      AONE_CHECK_NOT_RUN.has(norm)
    ) {
      return norm;
    }
    if (fallback === '') fallback = norm;
  }
  return fallback;
}

// 【補足】Aone 版の CI 分類。classifyCi と同じ 4 クラス・同じ優先順位で返す。
// runPresubmitAone() から呼ばれる。
export function classifyAoneChecks(
  checks: ReadonlyArray<Record<string, unknown>>,
): {
  class: 'all_pass' | 'any_failure' | 'all_pending' | 'no_checks';
  failedCheckNames: string[];
  skippedCheckNames: string[];
  totalChecks: number;
} {
  const failedCheckNames: string[] = [];
  const skippedCheckNames: string[] = [];
  let hasPending = false;
  let executed = 0;
  checks.forEach((c, i) => {
    const name = aoneCheckName(c, i);
    const state = aoneCheckState(c);
    if (AONE_CHECK_FAIL.has(state)) {
      failedCheckNames.push(name);
    } else if (AONE_CHECK_NOT_RUN.has(state)) {
      skippedCheckNames.push(name);
    } else if (AONE_CHECK_PASS.has(state)) {
      executed += 1;
    } else {
      // pending or unrecognized — neither is a pass.
      // （実行中、または認識できない状態 — どちらも合格ではない。）
      hasPending = true;
    }
  });
  let cls: 'all_pass' | 'any_failure' | 'all_pending' | 'no_checks';
  if (failedCheckNames.length > 0) {
    cls = 'any_failure';
  } else if (checks.length === 0) {
    cls = 'no_checks';
  } else if (hasPending) {
    cls = 'all_pending';
  } else if (executed === 0) {
    cls = 'no_checks';
  } else {
    cls = 'all_pass';
  }
  return {
    class: cls,
    failedCheckNames: [...new Set(failedCheckNames)],
    skippedCheckNames: [...new Set(skippedCheckNames)],
    totalChecks: checks.length,
  };
}

/**
 * One `a1 repo mr comment list` entry mapped into the GitHub-shaped input
 * `classifyExistingComments` reads. a1 comments carry NO commit anchor, and
 * an Aone thread is a live MR discussion across amends — so a thread whose
 * line still maps rides `commit_id === commitSha` (current, overlap-eligible:
 * the dedup this backing exists for), while a thread the platform marks
 * `outdated` (its code was replaced by a past amend) takes the stale bucket —
 * the same bucket GitHub's commit_id comparison hands a prior-commit anchor,
 * so a genuinely new finding at the rewritten line still posts.
 *
 * 日本語
 * `a1 repo mr comment list` のエントリ 1 件を、`classifyExistingComments` が読む GitHub 形式の
 * 入力に変換する。a1 のコメントはコミットのアンカーを持たず、Aone のスレッドは amend をまたいで
 * 続く生きた MR の議論。だから行がまだ対応しているスレッドは `commit_id === commitSha`（現在の
 * もの、overlap 対象: このバックエンドが存在する理由である重複排除）とし、プラットフォームが
 * `outdated`（過去の amend でコードが置き換わった）と印したスレッドは stale バケットに入れる —
 * GitHub の commit_id 比較が以前のコミットのアンカーを入れるのと同じバケットなので、書き換えられた
 * 行での本当に新しい指摘は投稿される。
 */
export function aoneCommentToPresubmitComment(
  c: AoneMrComment,
  commitSha: string,
): RawComment {
  return {
    id: c.id,
    body: c.note ?? c.body ?? '',
    path: c.path,
    line: typeof c.line === 'number' ? c.line : undefined,
    commit_id: c.outdated === true ? '' : commitSha,
    in_reply_to_id: c.parentNoteId ?? undefined,
    user: { login: aoneAccountName(c.author) },
  };
}

// 【補足】既存の Qwen Code コメントを 5 つのバケットに分類する中心関数。
// 優先順位: stale（古いコミットに付いた）> resolved（返信済み）> overlap（新しい指摘と位置が
// 重なる。重複として新指摘を落とす根拠になる）> noConflict。overlap のうち、同じ台帳 ID を持つ
// 自アカウントのコメントは repost（再投稿先）にも入り、その指摘は落とされずに済む。
// 呼び出し元は runPresubmit() と runPresubmitAone()。結果は writePresubmitReport() で
// レポートの existingComments と blockOnExistingComments になる。
function classifyExistingComments(
  qwenComments: RawComment[],
  repliedToIds: Set<number>,
  newFindings: FindingAnchor[],
  commitSha: string,
  currentUserLogin: string,
  /**
   * The reviewing account's own REPLIES that carry a posting signal —
   * the thread lifecycle's carry re-posts (`submit`, #9906). Re-post
   * carriers only: see the leg at the end of this function.
   * （レビュー実行アカウント自身の、投稿シグナルを持つ「返信」— スレッドライフサイクルの
   * 繰り越し再投稿（`submit`、#9906）。再投稿キャリアとしてのみ使う。関数末尾の処理を参照。）
   */
  ownReplies: RawComment[] = [],
) {
  const buckets: Record<
    'stale' | 'resolved' | 'overlap' | 'repost' | 'noConflict',
    CommentSummary[]
  > = { stale: [], resolved: [], overlap: [], repost: [], noConflict: [] };

  // Location → carried ids of the findings anchored there. Only findings with
  // an id participate, and the orchestrator writes ids ONLY on carried
  // findings (SKILL.md — the findings file): a fresh `R<this-round>-<n>`
  // cannot appear in a comment posted before this round, so every id here is
  // a genuine re-post signal, and `wantedIds.size === 1` below means exactly
  // one CARRIED finding at the location (#9212 review).
  // Keyed by the CANONICAL spelling the readback compares against, each
  // carrying the spellings the findings file actually wrote: the
  // orchestrator exempts a finding by ITS id appearing in `matchedIds`, so
  // a match found under `R3-2` must be reported as the `R03-2` the file
  // said (and as `R3-2`, for a canonical reader) (#9940 review, audit).
  //
  // 日本語
  // 位置 → そこに固定された指摘の繰り越し ID。ID を持つ指摘だけが参加し、オーケストレーターは
  // 繰り越し指摘に「だけ」ID を書く（SKILL.md — findings ファイル）: 新規の `R<今回>-<n>` はこの
  // ラウンドより前に投稿されたコメントに現れえないので、ここの ID はすべて本物の再投稿シグナルで、
  // 下の `wantedIds.size === 1` はその位置にちょうど 1 件の「繰り越し」指摘があることを意味する
  // （#9212 レビュー）。
  // キーは読み戻し時に比較する「正規の」綴りで、値は findings ファイルが実際に書いた綴りを持つ:
  // オーケストレーターは「その指摘自身の」ID が `matchedIds` に現れることで免除するので、`R3-2` で
  // 見つかった一致は、ファイルに書かれた `R03-2` として（正規形を読む側のために `R3-2` としても）
  // 報告しなければならない（#9940 レビュー、監査）。
  // 【補足】型は Map<"path:line", Map<正規ID, Set<実際の綴り>>> の 2 段の Map。
  const carriedIdsByLocation = new Map<string, Map<string, Set<string>>>();
  for (const f of newFindings) {
    if (f.id === undefined) continue;
    const key = `${f.path}:${f.line}`;
    const ids = carriedIdsByLocation.get(key) ?? new Map<string, Set<string>>();
    const canonical = canonicalLedgerId(f.id);
    const raws = ids.get(canonical) ?? new Set<string>([canonical]);
    raws.add(f.id);
    ids.set(canonical, raws);
    carriedIdsByLocation.set(key, ids);
  }
  // Every wanted id regardless of location — the reply carrier's join
  // (#9940 review, round 28): a later commit that ages a thread's root
  // also unmaps its anchor, and GitHub then reports `line: null` on the
  // root AND its replies, so a location key never matched the reply and
  // the still-standing carry was dedup-dropped as its sibling's duplicate.
  // A carry reply is posted in the thread of the id it carries, so the id
  // is the join; the ROOT legs keep their location discipline.
  // （位置に関係なく、求められているすべての ID — 返信キャリアの結合キー（#9940 レビュー、
  // ラウンド 28）: スレッドのルートを古くする後のコミットはアンカーの対応も外し、GitHub はルート
  // とその返信の両方で `line: null` を報告する。そのため位置キーは返信と決して一致せず、残存する
  // 繰り越しが兄弟の重複として落とされていた。繰り越し返信は、それが運ぶ ID のスレッドに投稿される
  // ので ID が結合キーになる。ルート側は引き続き位置の規律を守る。）
  const wantedById = new Map<string, Set<string>>();
  for (const ids of carriedIdsByLocation.values()) {
    for (const [canonical, raws] of ids) {
      const all = wantedById.get(canonical) ?? new Set<string>();
      for (const raw of raws) all.add(raw);
      wantedById.set(canonical, all);
    }
  }
  /** Every spelling to report for a set of matched canonical ids. （一致した正規 ID の集合について、報告すべきすべての綴り。） */
  const spellings = (
    wanted: Map<string, Set<string>>,
    canonicals: Iterable<string>,
  ): string[] => [
    ...new Set([...canonicals].flatMap((c) => [...(wanted.get(c) ?? [c])])),
  ];

  // Own-account Qwen comments per location at the current SHA. A count of
  // exactly one makes an id-less original unambiguous as a re-post target
  // (#9212 review). Replied-to comments COUNT: a replied-to original is
  // still an original, and leaving it out of the ambiguity count handed the
  // id-less exemption to a sibling comment belonging to a different finding
  // (#9212 review).
  //
  // The unknown-login skip is a deliberate short-circuit, not a correctness
  // boundary: the count is consumed at exactly ONE site — the id-less
  // fallback inside the repost gate — and that gate itself requires a known
  // login, so while the login is unknown the map built here is never
  // consulted. The mutant that forces this guard true is provably
  // equivalent (R6-7, #9212 review); keep the guard as defense in depth
  // against a future move of the read site out of the gate.
  //
  // 日本語
  // 現在の SHA における、位置ごとの自アカウントの Qwen コメント数。ちょうど 1 件なら、ID のない
  // 元コメントを再投稿先として曖昧さなく特定できる（#9212 レビュー）。返信済みのコメントも「数える」:
  // 返信済みの元コメントも元コメントであり、曖昧さの件数から外すと、別の指摘に属する兄弟コメントに
  // ID なし免除を渡してしまっていた（#9212 レビュー）。
  //
  // ログイン不明時のスキップは意図的な近道で、正しさの境界ではない: この件数を使うのはただ 1 か所
  // — 再投稿ゲート内の ID なしフォールバック — で、そのゲート自体が既知のログインを要求するので、
  // ログインが不明な間はここで作った Map が参照されることはない。このガードを強制的に true にする
  // 変異体は等価だと証明済み（R6-7、#9212 レビュー）。読み取り箇所が将来ゲートの外へ移された場合に
  // 備え、多層防御としてガードを残す。
  const ownOverlapCountByLocation = new Map<string, number>();
  if (currentUserLogin !== '') {
    for (const c of qwenComments) {
      if (
        c.commit_id === commitSha &&
        (c.user?.login ?? '').toLowerCase() === currentUserLogin.toLowerCase()
      ) {
        const key = `${c.path ?? ''}:${c.line ?? 0}`;
        ownOverlapCountByLocation.set(
          key,
          (ownOverlapCountByLocation.get(key) ?? 0) + 1,
        );
      }
    }
  }

  // 【補足】各コメントについて、行範囲 [start_line, line] が同じファイルのどれかの新指摘の
  // 行範囲と重なるか（閉区間の交差判定 a.start <= b.end && b.start <= a.end）を調べる。
  for (const c of qwenComments) {
    const commentLine = c.line ?? 0;
    const commentStartLine = c.start_line ?? commentLine;
    const commentRangeStart = Math.min(commentStartLine, commentLine);
    const commentRangeEnd = Math.max(commentStartLine, commentLine);
    const overlapsNewFinding = newFindings.some((finding) => {
      if (finding.path !== (c.path ?? '')) return false;
      const findingStartLine = finding.startLine ?? finding.line;
      const findingRangeStart = Math.min(findingStartLine, finding.line);
      const findingRangeEnd = Math.max(findingStartLine, finding.line);
      return (
        findingRangeStart <= commentRangeEnd &&
        commentRangeStart <= findingRangeEnd
      );
    });
    const summary: CommentSummary = {
      id: c.id,
      path: c.path ?? '',
      line: c.line ?? 0,
      commit_id: c.commit_id ?? '',
      body: (c.body || '').slice(0, 80),
      ...(c.user?.login ? { user: c.user.login } : {}),
    };
    // Priority: Stale > Resolved > Overlap (+ Repost) > NoConflict.
    // （分類の優先順位は Stale > Resolved > Overlap（＋Repost）> NoConflict の順。）
    if (c.commit_id !== commitSha) {
      buckets.stale.push(summary);
    } else if (repliedToIds.has(c.id)) {
      buckets.resolved.push(summary);
    } else if (overlapsNewFinding) {
      // Overlap stays location-based: an intersecting same-file finding with
      // a DIFFERENT claim is still dropped (the drop log names this comment so
      // the false positive is visible — #9208). Repost remains exact-line and
      // id-based: a Step 6 ledger re-post lands on the original thread's line
      // by construction and carries the original id in its prefix, so an id
      // match marks the re-post target and exempts that finding from the drop.
      // （Overlap は位置ベースのまま: 交差する同一ファイルの指摘は、主張が「異なって」いても落とされる
      // （ドロップログがこのコメントを名指すので偽陽性は見える — #9208）。Repost は行の完全一致かつ
      // ID ベース: Step 6 の台帳による再投稿は構造上、元スレッドの行に着地し、プレフィックスに元の
      // ID を持つので、ID の一致が再投稿先を示し、その指摘をドロップから免除する。）
      buckets.overlap.push(summary);
      const wantedIds = carriedIdsByLocation.get(`${c.path}:${c.line}`);
      // Ledger ids are per-account — two reviewers of the same PR keep two
      // independent ledgers, each with its own `R2-1` — so only THIS
      // account's comments can carry a re-post of its own finding. A
      // different account's colliding id at the same line must stay a
      // plain location overlap (#9212 review).
      // （台帳 ID はアカウントごと — 同じ PR の 2 人のレビュアーは独立した 2 つの台帳を持ち、それぞれに
      // `R2-1` がある — なので、自分の指摘の再投稿を運べるのは「この」アカウントのコメントだけ。別
      // アカウントの同じ行で衝突する ID は、単なる位置の overlap のままにする（#9212 レビュー）。）
      if (
        wantedIds &&
        currentUserLogin !== '' &&
        (c.user?.login ?? '').toLowerCase() === currentUserLogin.toLowerCase()
      ) {
        const matched = extractCarriedIds(c.body || '').filter((id) =>
          wantedIds.has(id),
        );
        if (matched.length > 0) {
          buckets.repost.push({
            ...summary,
            matchedIds: spellings(wantedIds, matched),
          });
        } else if (
          !ANY_CARRIED_ID.test(c.body || '') &&
          wantedIds.size === 1 &&
          ownOverlapCountByLocation.get(`${c.path}:${c.line}`) === 1
        ) {
          // First-round originals can carry NO id token in their body
          // (buildLedger assigns first-round ids positionally), so the body
          // match alone would drop exactly the re-post this gate protects.
          // When the target is unambiguous — a TRULY id-less own comment (no
          // carried id at all, so it cannot belong to a different finding),
          // one carried finding, and exactly one own-account comment at this
          // location — treat it as the re-post target. A comment carrying
          // SOME OTHER id is a different finding's thread and keeps the
          // strict match; ambiguous cases (several id-less comments or
          // several carried ids at one line) keep the strict body match too,
          // staying dropped and visible in the drop log (#9212 review).
          //
          // 日本語
          // 初回ラウンドの元コメントは本文に ID トークンを持たないことがある（buildLedger は初回の ID を
          // 位置で割り当てる）ので、本文の一致だけでは、このゲートが守るべき再投稿そのものを落として
          // しまう。対象が曖昧でないとき — 本当に ID のない自コメント（繰り越し ID を一切持たないので
          // 別の指摘に属しえない）、繰り越し指摘が 1 件、この位置の自アカウントのコメントがちょうど 1 件
          // — は、それを再投稿先として扱う。「別の」ID を持つコメントは別の指摘のスレッドなので厳密な
          // 一致のままにし、曖昧なケース（1 行に ID なしコメントが複数、または繰り越し ID が複数）も
          // 厳密な本文一致のまま、落とされてドロップログに見える状態にする（#9212 レビュー）。
          buckets.repost.push({
            ...summary,
            matchedIds: spellings(wantedIds, wantedIds.keys()),
          });
        }
      }
    } else {
      buckets.noConflict.push(summary);
    }
  }

  // Own-account REPLIES as re-post carriers — never as overlap carriers.
  // The thread lifecycle answers a still-standing carry INSIDE its
  // original thread (`submit`, #9906), which makes the root replied-to —
  // bucketed `resolved` above, never a target — while the reply, now the
  // only comment at the location still carrying the id, is excluded from
  // the top-level set (a fixed-ruling reply must not act as an overlap
  // drop carrier — #9940 review, round 16). With another own root
  // overlapping the location, the carried finding then had NO carrier and
  // the deterministic drop discarded its re-post as that root's duplicate
  // every round while the ledger kept carrying it (#9940 review, round
  // 24). A reply contributes exactly what a root's id match contributes —
  // a `repost` entry keyed on the ids it carries — and nothing else: not
  // the overlap bucket (a reply is not a finding at the location), not
  // the id-less ambiguity count (it is not an original), not the id-less
  // fallback (a reply carrying no id names nothing). Two gates from the
  // root match — this account only (ledger ids are per-account) and an
  // id the findings actually carry, at ANY location (see `wantedById`)
  // — and deliberately NOT the SHA gate:
  // a reply inherits its ROOT's commit id, so after any new commit the
  // carry-reply would fail a current-SHA test forever while its root
  // buckets `stale`, and a still-standing carried finding would be
  // dedup-dropped whenever any current-SHA own comment overlapped its
  // location (#9940 review, round 25). The wanted-id match is the
  // evidence that matters: the current round still carries the finding
  // at that location, and the lifecycle answers it inside the same
  // thread whatever commit the root was posted at. A fixed-ruling reply
  // stays inert either way: it carries no POSTING marker (its own
  // `FIXED_RULING_MARKER` is not the comment-marker shape), and its id is
  // retired — no finding wants it.
  //
  // 日本語
  // 自アカウントの「返信」を再投稿キャリアとして使う — overlap キャリアとしては決して使わない。
  // スレッドライフサイクルは残存する繰り越しに元スレッドの「中で」答える（`submit`、#9906）ので、
  // ルートは返信済みになり（上で `resolved` に分類され、再投稿先にはならない）、一方その返信は、
  // その位置で ID を持つ唯一のコメントなのにトップレベルの集合から除外されている（fixed 判定の
  // 返信を overlap のドロップキャリアにしてはならない — #9940 レビュー、ラウンド 16）。その位置に
  // 別の自ルートが重なっていると、繰り越し指摘にはキャリアが「なく」、決定的なドロップ処理が、
  // 台帳が繰り越し続ける間、その再投稿を毎ラウンドそのルートの重複として捨てていた（#9940 レビュー、
  // ラウンド 24）。返信が寄与するのは、ルートの ID 一致が寄与するもの — 運ぶ ID をキーにした
  // `repost` エントリ — だけで、それ以外は何もない: overlap バケットでも（返信はその位置の指摘では
  // ない）、ID なしの曖昧さ件数でも（元コメントではない）、ID なしフォールバックでも（ID を持たない
  // 返信は何も名指さない）ない。ルート側の一致から引き継ぐゲートは 2 つ — このアカウントのみ
  // （台帳 ID はアカウントごと）と、指摘が実際に持つ ID であること（位置は問わない。`wantedById`
  // 参照）— で、SHA ゲートは意図的に「引き継がない」: 返信はルートの commit id を継承するので、
  // 新しいコミットの後は繰り越し返信が現在 SHA のテストに永遠に失敗し（ルートは `stale` に入る）、
  // 残存する繰り越し指摘は、現在 SHA の自コメントがその位置に重なるたびに重複として落とされていた
  // （#9940 レビュー、ラウンド 25）。重要な証拠は求められている ID との一致: 今回のラウンドはその
  // 位置で指摘をまだ繰り越しており、ライフサイクルはルートがどのコミットで投稿されたかに関係なく
  // 同じスレッドの中で答える。fixed 判定の返信はどちらにせよ無害: 投稿マーカーを持たず（それ自身の
  // `FIXED_RULING_MARKER` はコメントマーカーの形ではない）、その ID は引退済みで、どの指摘も求めない。
  if (currentUserLogin !== '') {
    for (const c of ownReplies) {
      if (
        (c.user?.login ?? '').toLowerCase() !== currentUserLogin.toLowerCase()
      )
        continue;
      const matched = extractCarriedIds(c.body || '').filter((id) =>
        wantedById.has(id),
      );
      if (matched.length === 0) continue;
      buckets.repost.push({
        id: c.id,
        path: c.path ?? '',
        line: c.line ?? c.original_line ?? 0,
        commit_id: c.commit_id ?? '',
        body: (c.body || '').slice(0, 80),
        ...(c.user?.login ? { user: c.user.login } : {}),
        matchedIds: spellings(wantedById, matched),
      });
    }
  }
  return buckets;
}

/**
 * The reviewing account's own replies that carry a posting signal — the
 * shape the thread lifecycle's carry re-post has (a severity marker, or
 * the attribution-off trailing marker, or the footer). Stated once for
 * both platform paths; the account gate is what keeps a foreign reply
 * from ever carrying an exemption.
 *
 * 日本語
 * レビュー実行アカウント自身の、投稿シグナルを持つ返信 — スレッドライフサイクルの繰り越し
 * 再投稿が持つ形（重大度マーカー、帰属表示オフ時の末尾マーカー、またはフッター）。両プラット
 * フォームの経路で 1 か所に定義する。アカウントのゲートが、他人の返信が免除を運ぶことを防ぐ。
 */
function ownSignalReplies(comments: RawComment[], me: string): RawComment[] {
  if (me === '') return [];
  return comments.filter(
    (c) =>
      !!c.in_reply_to_id &&
      (c.user?.login ?? '').toLowerCase() === me.toLowerCase() &&
      (/via Qwen Code \/review/.test(c.body ?? '') ||
        carriesCommentMarker(c.body ?? '') ||
        severityOf(c) !== null),
  );
}

/**
 * The self-PR test both platform paths run: a case-insensitive match of the
 * PR author against the reviewing account. The `author !== ''` guard is the
 * load-bearing half — a deleted-author MR and an unreadable reviewer account
 * are BOTH reachable, and without it the comparison computes '' === '' and
 * downgrades a stranger's PR as a self-review (house-pinned on the GitHub
 * path since #9212). Stated once so the next normalization rule cannot be
 * applied to one platform's copy only and silently diverge the paths.
 *
 * 日本語
 * 両プラットフォームの経路が行う自分の PR 判定: PR 作者とレビュー実行アカウントの大文字小文字を
 * 区別しない一致。`author !== ''` のガードが要となる半分 — 作者が削除された MR も、読めない
 * レビュアーアカウントも「両方」起こりうるので、これがないと '' === '' と計算され、他人の PR を
 * 自己レビューとして格下げしてしまう（GitHub 経路では #9212 以来テストで固定）。次の正規化ルールが
 * 片方のプラットフォームのコピーにだけ適用されて経路が黙って食い違わないよう、1 か所に定義する。
 */
function isSelfReview(author: string, me: string): boolean {
  return author !== '' && author.toLowerCase() === me.toLowerCase();
}

// 【補足】GitHub 用のコマンド本体。処理の流れ:
// 1. PR メタデータ（作者・head SHA）取得 → 自分の PR か判定。失敗はフェイルクローズ。
// 2. head がレビューした SHA と違えば compare API で差分ファイルを取得し、classifyHeadDrift() で判定。
// 3. check-runs と commit status を全ページ取得して classifyCi()。
// 4. PR のレビューコメントを全ページ取得し、Qwen の投稿を識別して classifyExistingComments()。
// 5. writePresubmitReport() で JSON レポートを書く。
// gh(...) は同期的に gh CLI を実行して標準出力を返すヘルパー（./lib/gh.ts）。
async function runPresubmit(args: PresubmitArgs): Promise<void> {
  const {
    pr_number: prNumber,
    commit_sha: commitSha,
    owner_repo: ownerRepo,
    out_path: outPath,
  } = args;
  const newFindingsPath = args['new-findings'];

  const slash = ownerRepo.indexOf('/');
  if (slash < 0) {
    throw new Error('owner_repo must look like "owner/repo"');
  }
  const owner = ownerRepo.slice(0, slash);
  const repo = ownerRepo.slice(slash + 1);

  ensureAuthenticated();

  // --- Self-PR detection + live head (one fetch) -------------------------
  // Two different failures, two different responses. A SUCCESSFUL response
  // with `author: null` (deleted account) is fail-SOFT — isSelfPr false is
  // the right answer and the unguarded dereference here once killed the whole
  // presubmit. A THROWN call (transport, auth, rate limit, a 404 on this one
  // endpoint) is fail-CLOSED: with no head to compare, self-PR and drift are
  // both undetectable, so the run must not silently proceed as if it had
  // checked. It emits a downgrade reason and caps the Approve.
  //
  // 日本語
  // --- 自分の PR の検出＋現在の head（1 回の取得）---
  // 2 種類の失敗に 2 種類の対応。`author: null`（削除されたアカウント）を含む「成功」応答は
  // フェイルソフト — isSelfPr が false なのが正しい答えで、ここでのガードなしの参照外しはかつて
  // presubmit 全体を落とした。呼び出しが例外を「投げた」場合（通信、認証、レート制限、この
  // エンドポイントだけの 404）はフェイルクローズ: 比較する head がなければ自分の PR もずれも
  // 検出できないので、確認したかのように黙って進んではならない。格下げ理由を出して Approve を制限する。
  let prMeta: { author?: string | null; headSha?: string | null } = {};
  let metaUnavailable = false;
  try {
    prMeta = JSON.parse(
      gh(
        'api',
        `repos/${owner}/${repo}/pulls/${prNumber}`,
        '--jq',
        '{author: .user.login, headSha: .head.sha}',
      ),
    ) as { author?: string | null; headSha?: string | null };
  } catch {
    metaUnavailable = true;
  }
  const author = prMeta.author ?? '';
  const liveHeadSha = prMeta.headSha ?? '';
  const me = currentUser();
  const isSelfPr = isSelfReview(author, me);

  // --- Head drift ---------------------------------------------------------
  // Detail is best-effort: the drift itself (and its downgrade) never
  // depends on the compare call succeeding — a force-pushed-away reviewed
  // SHA can make compare 404, and that case is precisely `drifted`.
  // （--- head のずれ --- 詳細はベストエフォート: ずれ自体（とその格下げ）は compare 呼び出しの
  // 成功に決して依存しない。force-push で消えたレビュー済み SHA は compare を 404 にしうるが、
  // そのケースこそまさに `drifted` である。）
  let compare: CompareSummary | null = null;
  if (liveHeadSha && liveHeadSha !== commitSha) {
    try {
      const c = JSON.parse(
        gh(
          'api',
          `repos/${owner}/${repo}/compare/${commitSha}...${liveHeadSha}`,
          // Both the new path AND `previous_filename`: an unreviewed commit
          // that RENAMED a file a finding anchors to (under its old path)
          // would otherwise miss the intersection — the rename bypasses the
          // at-risk check and the stale anchor reads as safe.
          // （新しいパス「と」`previous_filename` の両方: 指摘が（旧パスで）固定されたファイルを
          // 未レビューのコミットが「リネーム」した場合、交差判定を取りこぼす — リネームが危険判定を
          // すり抜け、古いアンカーが安全に見えてしまう。）
          '--jq',
          '{status, aheadBy: .ahead_by, files: [.files[] | .filename, .previous_filename] | map(select(. != null))}',
        ),
      ) as { status: string; aheadBy: number; files: string[] };
      const allFiles = [...new Set(c.files ?? [])];
      compare = {
        status: c.status,
        aheadBy: c.aheadBy,
        filesTouched: allFiles.slice(0, FILES_TOUCHED_CAP),
        filesTotal: allFiles.length,
      };
    } catch {
      /* detail only — drift stands without it （詳細情報にすぎない。ずれ判定はこれなしでも成立する） */
    }
  }

  // Parsed before drift classification: the findings' file set is what
  // anchorsAtRisk intersects against (absent file = unknown = fail-safe).
  // This list is used as a SAFETY PROOF — a disjoint intersection lets the
  // review submit past drift — so it is validated, not trusted: a file that
  // will not parse, is not an array, or holds an entry without a string
  // `path` collapses to `null` (unknown → fail-safe at-risk), never to a
  // silently-shorter set that could make a real overlap read as disjoint.
  // （ずれの分類より前に解析する: 指摘のファイル集合が anchorsAtRisk の交差対象だから（ファイル
  // なし = 不明 = フェイルセーフ）。この一覧は「安全の証明」として使われる — 交差なしならずれを
  // 越えて提出できる — ので、信頼せず検証する: 解析できない、配列でない、文字列の `path` のない
  // エントリを含むファイルは `null`（不明 → フェイルセーフで危険あり）に潰し、本当の overlap が
  // 「交差なし」に見えうる黙って短くなった集合には決してしない。）
  let invalidFindingsDetail: string | undefined;
  const newFindings = newFindingsPath
    ? parseFindingsFile(newFindingsPath, (detail) => {
        invalidFindingsDetail = detail;
      })
    : null;
  // A path was given but did not parse into a usable list. The drift path
  // already fails safe (findingPaths=null → anchorsAtRisk true), but the SAME
  // null collapses to an empty finding list below, disabling the existing-
  // comment overlap check — a run then can't tell "no overlaps" from "the
  // dedup input was garbage", and may re-post comments a prior run already
  // made. Surface it (report flag + downgrade reason) instead of degrading in
  // two directions in silence.
  // （パスは渡されたが、使える一覧に解析できなかった。ずれの経路は既にフェイルセーフ
  // （findingPaths=null → anchorsAtRisk true）だが、「同じ」null が下で空の指摘一覧に潰れ、
  // 既存コメントの overlap チェックを無効にする — 実行は「overlap なし」と「重複排除の入力が
  // ゴミだった」を区別できず、以前の実行が既に投稿したコメントを再投稿しうる。2 方向へ黙って
  // 劣化するのではなく、表に出す（レポートのフラグ＋格下げ理由）。）
  const findingsFileInvalid =
    newFindingsPath !== undefined && newFindings === null;

  const { headDrift, downgradeReason: driftReason } = classifyHeadDrift(
    commitSha,
    liveHeadSha,
    compare,
    newFindings === null ? null : newFindings.map((f) => f.path),
  );

  // --- CI status ---------------------------------------------------------
  // Paginate: a busy CI matrix produces more than 30 check runs on one commit,
  // and the first-page-only call could hide a failing or skipped job behind the
  // cut, letting the review approve past it.
  // （--- CI 状態 --- ページングする: 忙しい CI マトリクスは 1 コミットで 30 を超える check run を
  // 生み、最初のページだけの呼び出しは失敗やスキップのジョブを切れ目の向こうに隠し、レビューが
  // それを越えて承認しかねない。）
  const checkRuns = ghApiAllNested(
    `repos/${owner}/${repo}/commits/${commitSha}/check-runs`,
    'check_runs',
  ) as CheckRun[];
  // Paginate the legacy combined-status endpoint too (default 30 per page):
  // same first-page-only gap as check-runs — a failing or pending status on
  // page 2 would otherwise be invisible and let the review approve past it.
  // （旧来の結合ステータスエンドポイントもページングする（既定 1 ページ 30 件）: check-runs と同じ
  // 「最初のページだけ」の穴 — 2 ページ目の失敗や pending のステータスが見えず、レビューがそれを
  // 越えて承認してしまう。）
  const statuses = ghApiAllNested(
    `repos/${owner}/${repo}/commits/${commitSha}/status`,
    'statuses',
  ) as CommitStatus[];
  const ciStatus = classifyCi(checkRuns, statuses);

  // --- Existing Qwen Code comments --------------------------------------
  // Paginate: PRs can have >30 inline comments and the latest pages carry
  // the most recent (and most likely to overlap with new findings).
  // （--- 既存の Qwen Code コメント --- ページングする: PR は 30 件を超えるインラインコメントを
  // 持ちうるし、最後のページほど最近の（新しい指摘と重なりやすい）コメントを含む。）
  const allComments = ghApiAll(
    `repos/${owner}/${repo}/pulls/${prNumber}/comments`,
  ) as RawComment[];
  // Recognize a posted finding by any of the three signals it carries, at
  // different trust levels. The visible footer is qwen's own provenance
  // string — long, model- and version-stamped, not something a hand comment
  // carries — so it matches regardless of account, even when the login is
  // unknown (#9212 pins exactly this). The invisible marker and the finding
  // shape are short and plantable, so they match only for the reviewing
  // account's own top-level comments: an ungated match on either lets anyone
  // plant one on the line they expect a blocker on and have the next round
  // silently withhold that blocker as a duplicate — provenance the commenter
  // cannot fake is the account, not the string. The marker disjunct catches
  // attribution-off posts in the exact shape `submit` posts (marker trailing
  // the body); the `severityOf` disjunct remains for this account's posts
  // made before the marker existed, gated on the finding shape — the same
  // trimmed predicate `submit` posts through (a body that leaves with leading
  // whitespace must still be recognized here) — while a hand-written comment
  // by the same account is not a posted finding: admitting one lets a
  // same-line hand comment trip the overlap gate into silently dropping a
  // genuinely new finding. Replies stay excluded either way — the footer
  // disjunct included: the thread lifecycle's fixed-ruling REPLY carries
  // the same footer (`R<id> fixed by …`), inherits its thread's commit_id,
  // and an ungated footer match bucketed it into `overlap`, where the drop
  // rule discarded a genuinely NEW finding at the location citing the fixed
  // note (#9940 review, round 16). Own-account replies still reach the
  // classifier separately, as re-post EXEMPTION carriers only (round 24 —
  // see `ownSignalReplies`). Attribution-off
  // posts from OTHER accounts still escape detection — no footer, no
  // authorship signal — and the setting's description says so.
  //
  // 日本語
  // 投稿済みの指摘を、それが持つ 3 つのシグナルのどれかで、異なる信頼レベルで認識する。見える
  // フッターは qwen 自身の来歴文字列 — 長く、モデル名とバージョンが刻まれ、手書きコメントが持つもの
  // ではない — なので、アカウントに関係なく、ログインが不明でも一致させる（#9212 がまさにこれを
  // 固定している）。不可視マーカーと指摘の形は短く仕込めるので、レビュー実行アカウント自身の
  // トップレベルコメントでだけ一致させる: どちらかを無条件に一致させると、誰でもブロッカーが付き
  // そうな行に仕込み、次のラウンドにそのブロッカーを重複として黙って保留させられる — コメント者が
  // 偽造できない来歴は文字列ではなくアカウントである。マーカー条件は帰属表示オフの投稿を、`submit` が
  // 投稿する形そのもの（本文末尾のマーカー）で捕まえる。`severityOf` 条件は、マーカー導入前に投稿
  // されたこのアカウントの投稿のために残してあり、指摘の形 — `submit` が投稿に使うのと同じトリム
  // 済みの述語（先頭に空白を持って送られた本文もここで認識されねばならない）— で絞る。同じアカウントの
  // 手書きコメントは投稿された指摘ではない: 受け入れると、同じ行の手書きコメントが overlap ゲートを
  // 作動させ、本当に新しい指摘を黙って落としてしまう。返信はどの条件でも除外する — フッター条件も
  // 含めて: スレッドライフサイクルの fixed 判定「返信」は同じフッター（`R<id> fixed by …`）を持ち、
  // スレッドの commit_id を継承するので、無条件のフッター一致はそれを `overlap` に分類し、ドロップ
  // 規則が、fixed ノートを引用する位置での本当に新しい指摘を捨てていた（#9940 レビュー、ラウンド 16）。
  // 自アカウントの返信は、再投稿の「免除」キャリアとしてのみ、別途分類器に届く（ラウンド 24 —
  // `ownSignalReplies` 参照）。「他」アカウントからの帰属表示オフの投稿は依然として検出を逃れる —
  // フッターも作者シグナルもない — ことは、設定の説明文にも明記されている。
  const qwenComments = allComments.filter(
    (c) =>
      (!c.in_reply_to_id && /via Qwen Code \/review/.test(c.body ?? '')) ||
      (!c.in_reply_to_id &&
        me !== '' &&
        (c.user?.login ?? '').toLowerCase() === me.toLowerCase() &&
        (carriesCommentMarker(c.body ?? '') || severityOf(c) !== null)),
  );

  const repliedToIds = new Set<number>();
  for (const c of allComments) {
    if (c.in_reply_to_id) repliedToIds.add(c.in_reply_to_id);
  }

  const buckets = classifyExistingComments(
    qwenComments,
    repliedToIds,
    newFindings ?? [],
    commitSha,
    me,
    ownSignalReplies(allComments, me),
  );

  writePresubmitReport({
    prNumber,
    commitSha,
    ownerRepo,
    outPath,
    isSelfPr,
    ciStatus,
    qwenCommentCount: qwenComments.length,
    buckets,
    headDrift,
    driftReason,
    metaUnavailable,
    findingsFileInvalid,
    invalidFindingsDetail,
  });
}

/** The CI/gate classification shape both platform classifiers emit. （両プラットフォームの分類器が出力する CI/ゲート分類の形。） */
interface CiClassification {
  class: 'all_pass' | 'any_failure' | 'all_pending' | 'no_checks';
  failedCheckNames: string[];
  skippedCheckNames: string[];
  totalChecks: number;
}

/**
 * The downgrade decisions + report write, shared by both platform runners:
 * the semantics the skill's Step 7 reads are one computation, never two
 * copies that could drift between GitHub and Aone.
 *
 * 日本語
 * 格下げ判断＋レポート書き込み。両プラットフォームの実行処理が共有する: スキルの Step 7 が読む
 * 意味論は 1 つの計算であり、GitHub と Aone の間で食い違いうる 2 つのコピーではない。
 * 【補足】出力 JSON の主なキー:
 * - downgradeApprove: true なら Approve してはならない（自分の PR、CI 失敗/実行中/未実行、
 *   head のずれ、メタデータ取得不可、findings ファイル不正）。
 * - downgradeRequestChanges: 自分の PR では Request changes も出せない（GitHub の制約）。
 * - downgradeReasons: 人間・LLM 向けの理由文の配列。
 * - blockOnExistingComments: 既存コメントと重なる新指摘がある（重複として落とす対象）。
 * - existingComments: バケットごとの件数と明細。
 */
function writePresubmitReport(input: {
  prNumber: string;
  commitSha: string;
  ownerRepo: string;
  outPath: string;
  isSelfPr: boolean;
  ciStatus: CiClassification;
  qwenCommentCount: number;
  buckets: ReturnType<typeof classifyExistingComments>;
  headDrift: HeadDrift;
  driftReason?: string;
  metaUnavailable: boolean;
  findingsFileInvalid: boolean;
  invalidFindingsDetail?: string;
}): void {
  const {
    prNumber,
    commitSha,
    ownerRepo,
    outPath,
    isSelfPr,
    ciStatus,
    qwenCommentCount,
    buckets,
    headDrift,
    driftReason,
    metaUnavailable,
    findingsFileInvalid,
    invalidFindingsDetail,
  } = input;

  const downgradeReasons: string[] = [];
  if (isSelfPr) downgradeReasons.push('self-PR');
  if (ciStatus.class === 'any_failure') {
    downgradeReasons.push(
      `CI failing: ${ciStatus.failedCheckNames.join(', ')}`,
    );
  }
  if (ciStatus.class === 'all_pending') {
    downgradeReasons.push('CI still running');
  }
  // Checks exist at this commit and NOT ONE of them executed. There is no
  // green to approve on. (A repo with no CI at all is `no_checks` with
  // `totalChecks === 0` and is not downgraded — that is a different claim.)
  // （このコミットにチェックは存在するのに、その「1 つも」実行されていない。承認の根拠となる緑が
  // ない。（CI が全くないリポジトリは `totalChecks === 0` の `no_checks` で、格下げしない — それは
  // 別の主張である。））
  if (ciStatus.class === 'no_checks' && ciStatus.totalChecks > 0) {
    downgradeReasons.push(
      `CI did not run: every check was skipped (${ciStatus.skippedCheckNames.join(', ')})`,
    );
  }
  if (driftReason) downgradeReasons.push(driftReason);
  if (metaUnavailable) {
    downgradeReasons.push(
      'PR metadata unavailable — could not verify self-PR status or head drift',
    );
  }
  if (findingsFileInvalid) {
    // Parser details bound escaped values so this remedy survives the downstream
    // 400-code-point per-reason limit without cutting a JSON escape or surrogate.
    // （パーサーの詳細はエスケープ済みの値の長さを制限しているので、この対処方法の文は、下流の
    // 「理由 1 件あたり 400 コードポイント」の制限を、JSON エスケープやサロゲートを切ることなく
    // 生き延びる。）
    const detail =
      invalidFindingsDetail === undefined ? '' : ` (${invalidFindingsDetail})`;
    downgradeReasons.push(
      `the --new-findings file was malformed${detail} — overlap dedup disabled; ` +
        'anchor-risk at-risk. Expected [{path, line, start_line?, id?}]: use ' +
        'resolved lines, rename startLine, strip other keys; id only on carried ' +
        'findings, plus an id-less placeholder per body-only Critical. Not the ' +
        'artifact or raw anchor files; regenerate and re-run',
    );
  }

  const result = {
    prNumber,
    commitSha,
    ownerRepo,
    isSelfPr,
    ciStatus,
    existingComments: {
      total: qwenCommentCount,
      byBucket: {
        stale: buckets.stale.length,
        resolved: buckets.resolved.length,
        overlap: buckets.overlap.length,
        repost: buckets.repost.length,
        noConflict: buckets.noConflict.length,
      },
      overlap: buckets.overlap,
      // Comments a new finding re-posts into — the drop rule exempts those
      // findings by id (#9208). A top-level comment matches at the finding's
      // location, by the carried ledger id its claim line leads with, or —
      // when the target is unambiguous — by the id-less fallback for a truly
      // id-less own-account original (#9212 review), and appears here IN
      // ADDITION TO `overlap`; the double count is deliberate (one comment,
      // two roles). An own-account REPLY carrying a wanted id matches on the
      // id alone, at any location, and appears here ONLY — the thread
      // lifecycle's carry re-post is an exemption carrier, never an overlap
      // (#9940 review, rounds 24 and 29).
      //
      // 日本語
      // 新しい指摘が再投稿する先のコメント — ドロップ規則はそれらの指摘を ID で免除する（#9208）。
      // トップレベルコメントは、指摘の位置で、主張行の先頭にある繰り越し台帳 ID で、または対象が
      // 曖昧でなければ、本当に ID のない自アカウントの元コメントに対する ID なしフォールバックで
      // 一致し、`overlap` に「加えて」ここに現れる。二重計上は意図的（1 つのコメントが 2 つの役割を
      // 持つ）。求められた ID を持つ自アカウントの「返信」は、位置に関係なく ID だけで一致し、ここに
      // 「だけ」現れる — スレッドライフサイクルの繰り越し再投稿は免除キャリアであって、overlap では
      // ない（#9940 レビュー、ラウンド 24 と 29）。
      repost: buckets.repost,
      stale: buckets.stale,
      resolved: buckets.resolved,
      noConflict: buckets.noConflict,
    },
    // `no_checks` with checks present means not one of them ran — the
    // downgradeReasons entry above says so, and this is the boolean that makes
    // compose-review act on it. Omitting it made the whole disclosure inert:
    // the reason was written and the downgrade never fired.
    // （チェックが存在する `no_checks` は、その 1 つも実行されなかったことを意味する — 上の
    // downgradeReasons のエントリがそれを述べ、これが compose-review にそれを実行させる boolean。
    // これを省くと開示全体が無効になっていた: 理由は書かれたのに格下げは発動しなかった。）
    downgradeApprove:
      isSelfPr ||
      ciStatus.class === 'any_failure' ||
      ciStatus.class === 'all_pending' ||
      (ciStatus.class === 'no_checks' && ciStatus.totalChecks > 0) ||
      // Commits nobody reviewed are on the PR — an Approve would certify them.
      // （誰もレビューしていないコミットが PR にある — Approve はそれらを認定してしまう。）
      headDrift.drifted ||
      // Could not read the PR head at all: neither self-PR nor drift could be
      // checked, so an Approve would rest on unverified state.
      // （PR の head を全く読めなかった: 自分の PR もずれも確認できないので、Approve は未検証の
      // 状態に依拠することになる。）
      metaUnavailable ||
      // The findings input the anchor-risk and overlap checks both rely on was
      // unreadable — the run cannot certify against inputs it could not read.
      // （アンカー危険判定と overlap チェックの両方が依拠する findings 入力が読めなかった — 読めない
      // 入力に対して実行は認定できない。）
      findingsFileInvalid,
    downgradeRequestChanges: isSelfPr,
    downgradeReasons,
    blockOnExistingComments: buckets.overlap.length > 0,
    // Distinguishes "no overlaps" from "the dedup input was garbage": a true
    // value means the overlap check ran on an empty set and duplicate comments
    // are possible, so the skill should regenerate the findings file.
    // （「overlap なし」と「重複排除の入力がゴミだった」を区別する: true なら overlap チェックは
    // 空集合で実行され重複コメントがありうるので、スキルは findings ファイルを作り直すべき。）
    findingsFileInvalid,
    headDrift,
  };

  writeFileSync(outPath, JSON.stringify(result, null, 2) + '\n', 'utf8');
  writeStdoutLine(`Wrote presubmit report to ${outPath}`);
}

/**
 * The Aone runner. The platform differences: identity and head come from
 * `mr view` (author username + `sourceBranch`), CI/gate state from
 * `mr status`, existing comments from `mr comment list` — and there is no
 * compare API, so a drifted head carries `compare: null` and the anchor-risk
 * ruling fails safe to at-risk (the skill restarts at the new head — under
 * AGit-Flow a moved head IS an amend that wants a re-review).
 *
 * 日本語
 * Aone 用の実行処理。プラットフォームの違い: ID と head は `mr view`（作者ユーザー名＋
 * `sourceBranch`）から、CI/ゲート状態は `mr status` から、既存コメントは `mr comment list` から
 * 取得する。compare API がないので、ずれた head は `compare: null` を持ち、アンカー危険判定は
 * フェイルセーフで「危険あり」になる（スキルは新しい head でやり直す — AGit-Flow では動いた head は
 * 再レビューを求める amend そのもの）。
 */
async function runPresubmitAone(args: PresubmitArgs): Promise<void> {
  const {
    pr_number: prNumber,
    commit_sha: commitSha,
    owner_repo: ownerRepo,
    out_path: outPath,
  } = args;
  const newFindingsPath = args['new-findings'];

  // Usage errors surface BEFORE the auth gate and the platform-fetch
  // try/catch: a malformed positional is a deterministic invocation
  // problem, not a metadata blip — catching it below would emit a
  // "metadata unavailable" downgrade report instead of failing the call.
  // The id grammar matches the comment-status twin (fetch-pr's digit
  // grammar): Number() alone accepts '012'/'1e3'/' 12'/'12.0' and would
  // compute this MR's dedup state from a different MR than the report's
  // label carries; the id also reaches `a1 repo mr view` as a positional,
  // and a `-1` would parse as a flag if it rode through.
  //
  // 日本語
  // 使い方の誤りは認証ゲートとプラットフォーム取得の try/catch より「前に」表に出す: 不正な位置
  // 引数は決定的な呼び出しの問題であってメタデータの一時的な不調ではなく、下で捕まえると呼び出しを
  // 失敗させる代わりに「metadata unavailable」の格下げレポートを出してしまう。ID の文法は
  // comment-status の対になる処理（fetch-pr の数字文法）と一致させる: Number() だけでは
  // '012'/'1e3'/' 12'/'12.0' を受け入れ、レポートのラベルとは別の MR から重複排除状態を計算して
  // しまう。ID は `a1 repo mr view` に位置引数としても渡るので、`-1` が通るとフラグとして解析される。
  if (!/^[1-9]\d*$/.test(prNumber)) {
    throw new Error(
      'pr_number must be a positive integer (the Aone global MR id)',
    );
  }
  // The same shape check the Aone reader seam applies (meta/fetch-pr
  // already refused anything else before this command could run).
  // （Aone の reader の継ぎ目が適用するのと同じ形チェック（meta/fetch-pr はこのコマンドが動く前に
  // それ以外を既に拒否している）。）
  if (!isOwnerRepo(ownerRepo)) {
    throw new TypeError(
      `expected owner/repo, got ${JSON.stringify(ownerRepo)}`,
    );
  }
  const mrId = Number(prNumber);

  // The auth gate doubles as the account read: ONE whoami per run, run
  // BEFORE the MR fetch — a whoami failure aborts at the gate's
  // actionable error, and no account fetch remains after the MR fetch
  // that could throw uncaught and orphan the graceful metaUnavailable
  // report below (#9629 review).
  // （認証ゲートがアカウントの読み取りも兼ねる: 実行ごとに whoami は 1 回だけで、MR 取得の「前」に
  // 行う — whoami の失敗はゲートの対処可能なエラーで中断し、MR 取得の後にアカウント取得が残って
  // 未捕捉の例外を投げ、下の穏当な metaUnavailable レポートを宙に浮かせることがない（#9629 レビュー）。）
  const me = ensureAoneAuthenticated();

  // --- Self-MR detection + live head (one mr view) ----------------------
  // Same two failure classes as the GitHub path: an UNREADABLE mr view is
  // fail-CLOSED (metaUnavailable — neither self-PR nor drift can be
  // checked, so the Approve caps); a readable view with an absent author
  // (deleted account) is fail-soft (isSelfPr false).
  // （--- 自分の MR の検出＋現在の head（mr view 1 回）--- GitHub 経路と同じ 2 種類の失敗: 「読めない」
  // mr view はフェイルクローズ（metaUnavailable — 自分の PR もずれも確認できないので Approve を制限）。
  // 作者のない読める view（削除されたアカウント）はフェイルソフト（isSelfPr は false）。）
  let mrAuthor = '';
  let liveHeadSha = '';
  let metaUnavailable = false;
  try {
    const facts = getMrAuthorAndHead(mrId, ownerRepo);
    mrAuthor = facts.author;
    liveHeadSha = facts.headSha;
  } catch {
    metaUnavailable = true;
  }
  const isSelfPr = isSelfReview(mrAuthor, me);

  // --- Head drift ---------------------------------------------------------
  // Aone has no compare endpoint — the delta would be a local
  // `git diff <reviewed>..<live>` after re-fetching the ref (design D7),
  // but presubmit does not re-fetch: `compare` stays null, which rules
  // `anchorsAtRisk` true on ANY drift — the fail-safe default that sends
  // the skill back to re-review the amended head.
  // （--- head のずれ --- Aone には compare エンドポイントがない — 差分は ref を再取得した後のローカルの
  // `git diff <reviewed>..<live>` になる（設計 D7）が、presubmit は再取得しない: `compare` は null の
  // ままで、「どんな」ずれでも `anchorsAtRisk` が true になる — amend された head の再レビューへ
  // スキルを戻すフェイルセーフな既定値。）
  let invalidFindingsDetail: string | undefined;
  const newFindings = newFindingsPath
    ? parseFindingsFile(newFindingsPath, (detail) => {
        invalidFindingsDetail = detail;
      })
    : null;
  const findingsFileInvalid =
    newFindingsPath !== undefined && newFindings === null;
  const { headDrift, downgradeReason: driftReason } = classifyHeadDrift(
    commitSha,
    liveHeadSha,
    null,
    newFindings === null ? null : newFindings.map((f) => f.path),
  );

  // --- CI / merge-gate status ---------------------------------------------
  // An unreadable gate state (a1 answered but no recognizable checks array)
  // must not collapse to `no_checks` with zero totals — that is the
  // all-clear shape. It reads as pending instead, capping an Approve the
  // same way a still-running check does. A TRANSPORT failure rethrows, the
  // same shape the gh path gives its check-run fetch.
  // （--- CI / マージゲート状態 --- 読めないゲート状態（a1 は応答したが認識できる checks 配列がない）を
  // 合計 0 の `no_checks` に潰してはならない — それは「問題なし」の形だ。代わりに pending と読み、
  // 実行中のチェックと同じく Approve を制限する。「通信」の失敗は再スローする（gh 経路の check-run
  // 取得と同じ形）。）
  const checks = getMrStatusChecks(mrId, ownerRepo);
  const ciStatus: CiClassification =
    checks === undefined
      ? {
          class: 'all_pending',
          failedCheckNames: [],
          skippedCheckNames: [],
          totalChecks: 0,
        }
      : classifyAoneChecks(checks);

  // --- Existing Qwen Code comments --------------------------------------
  // One flat a1 list carries inline findings, replies, AND global summary
  // comments; the mapping and recognition signals are the GitHub ones (the
  // footer is qwen's own provenance string and matches regardless of
  // account; the short marker/severity shapes match only the reviewing
  // account's own top-level comments; replies stay excluded on every
  // disjunct, the footer one included — the fixed-ruling reply carries the
  // footer too, #9940 review, round 16 — and reach the classifier only as
  // re-post exemption carriers, round 24).
  // （--- 既存の Qwen Code コメント --- 1 つのフラットな a1 一覧がインラインの指摘・返信・グローバルな
  // サマリーコメントをすべて含む。変換と認識シグナルは GitHub のものと同じ（フッターは qwen 自身の
  // 来歴文字列でアカウントに関係なく一致。短いマーカー/重大度の形はレビュー実行アカウント自身の
  // トップレベルコメントでだけ一致。返信はフッター条件も含めすべての条件で除外 — fixed 判定の返信も
  // フッターを持つ、#9940 レビュー、ラウンド 16 — し、再投稿免除キャリアとしてのみ分類器に届く、
  // ラウンド 24）。）
  const allRaw = listMrComments(mrId, ownerRepo);
  const allComments = allRaw.map((c) =>
    aoneCommentToPresubmitComment(c, commitSha),
  );
  const qwenComments = allComments.filter(
    (c) =>
      (!c.in_reply_to_id && /via Qwen Code \/review/.test(c.body ?? '')) ||
      (!c.in_reply_to_id &&
        me !== '' &&
        (c.user?.login ?? '').toLowerCase() === me.toLowerCase() &&
        (carriesCommentMarker(c.body ?? '') || severityOf(c) !== null)),
  );

  const repliedToIds = new Set<number>();
  for (const c of allRaw) {
    if (typeof c.parentNoteId === 'number' && c.parentNoteId !== 0) {
      repliedToIds.add(c.parentNoteId);
    }
    // Aone's `closed` marks a RESOLVED discussion — the engaged-thread
    // equivalent of GitHub's replied-to. It lands in the resolved bucket,
    // which the priority order above keeps OUT of the overlap drop: a
    // resolved thread at a location does not bar a new finding there. The
    // measured payload stamps the numeric 1; a boolean stays tolerated.
    // （Aone の `closed` は「解決済み」の議論を示す — GitHub の「返信済み」に相当する関与済みスレッド。
    // resolved バケットに入り、上の優先順位により overlap のドロップから「外れる」: ある位置の解決済み
    // スレッドは、そこでの新しい指摘を妨げない。計測したペイロードは数値の 1 を刻むが、boolean も
    // 許容する。）
    if (c.closed === 1 || c.closed === true) {
      repliedToIds.add(
        typeof c.parentNoteId === 'number' && c.parentNoteId !== 0
          ? c.parentNoteId
          : c.id,
      );
    }
  }

  const buckets = classifyExistingComments(
    qwenComments,
    repliedToIds,
    newFindings ?? [],
    commitSha,
    me,
    ownSignalReplies(allComments, me),
  );

  writePresubmitReport({
    prNumber,
    commitSha,
    ownerRepo,
    outPath,
    isSelfPr,
    ciStatus,
    qwenCommentCount: qwenComments.length,
    buckets,
    headDrift,
    driftReason,
    metaUnavailable,
    findingsFileInvalid,
    invalidFindingsDetail,
  });
}

// 【補足】yargs のコマンド定義。packages/cli/src/commands/review.ts で登録される。handler は
// detectPlatformKind() で Aone かを判定し、Aone なら runPresubmitAone()、それ以外は --host を
// setGhHost() に反映してから runPresubmit() を呼ぶ。
export const presubmitCommand: CommandModule = {
  command: 'presubmit <pr_number> <commit_sha> <owner_repo> <out_path>',
  describe:
    'Pre-submission checks for /review Step 7 (self-PR detection, CI status, existing-comments classification)',
  builder: (yargs) =>
    yargs
      .positional('pr_number', {
        type: 'string',
        demandOption: true,
        describe: 'PR number',
      })
      .positional('commit_sha', {
        type: 'string',
        demandOption: true,
        describe: 'PR HEAD commit SHA',
      })
      .positional('owner_repo', {
        type: 'string',
        demandOption: true,
        describe:
          'Target coordinate: GitHub "owner/repo" or Aone "group/project"',
      })
      .positional('out_path', {
        type: 'string',
        demandOption: true,
        describe: 'Output JSON path (will be overwritten)',
      })
      .option('host', {
        type: 'string',
        describe:
          "The host the target lives on. An Aone host (*.alibaba-inc.com) selects the a1 backend; omitted: detected from the clone's origin, else GitHub (GH_HOST, then github.com).",
      })
      .option('new-findings', {
        type: 'string',
        describe:
          "Path to a JSON file shaped as [{path, line, start_line?, id?}] — the anchors of the comments you are about to post, one entry per location plus one id-less placeholder per body-only Critical. `line`/`start_line` come from the RESOLVED anchors (`resolve-anchors` writes them to `…-anchors-resolved.json` and names the range field `startLine`); rename `startLine` to `start_line` and keep only the four listed keys, dropping `anchor` and all other resolver metadata. An unexpected non-null key is refused and named in the report. `line` must be a nonnegative integer (missing/null means 0); `start_line`, when present, must be a positive integer with a positive `line`. `id` is the FINDING's carried ledger id (`R<round>-<n>`, from the carried-ledger set): join an aggregate's `<id>-k` back to the artifact's actual finding IDs, never blindly strip a trailing `-<n>`, and omit id on fresh findings. This is NOT the canonical findings artifact or either raw resolver file. When provided, existing comments are checked for same-(path, line) overlap with the new findings: an id-matched own-account comment — a root at the same location, or the pipeline's own carry-reply in that id's thread at any location — is reported in `repost` so the drop rule can exempt the re-post, and a fresh id could only corrupt that match.",
      }),
  handler: async (argv) => {
    const host = (argv as { host?: string }).host;
    if (detectPlatformKind({ host }) === 'aone') {
      await runPresubmitAone(argv as unknown as PresubmitArgs);
      return;
    }
    setGhHost(host);
    await runPresubmit(argv as unknown as PresubmitArgs);
  },
};
