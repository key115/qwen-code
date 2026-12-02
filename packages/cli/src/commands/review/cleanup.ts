/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Post-review cleanup for /review Step 9.
//   - Audit the PR for writes that bypassed `qwen review submit` (PR targets).
//   - Remove the temporary worktree at .qwen/tmp/review-pr-<n>.
//   - Delete the local branch ref qwen-review/pr-<n>.
//   - Remove any .qwen/tmp/qwen-review-<target>-* side files.
//
// The command is idempotent — missing files / branches are silent OK.
//
// 日本語
// /review のステップ 9 で行うレビュー後の後片付け。
//   - PR が対象なら、`qwen review submit` を経由しない書き込みがなかったか PR を監査する。
//   - 一時ワークツリー .qwen/tmp/review-pr-<n> を削除する。
//   - ローカルのブランチ参照 qwen-review/pr-<n> を削除する。
//   - .qwen/tmp/qwen-review-<target>-* の付随ファイルを削除する。
//
// このコマンドは冪等（idempotent）で、ファイルやブランチが既にない場合も黙って成功とする。

// 【補足】このファイルの役割: `qwen review cleanup <target>` サブコマンドの実装。
// `/review` スキル（packages/core/src/skills/bundled/review/SKILL.md）の最終ステップで呼ばれ、
// packages/cli/src/commands/review.ts で yargs のサブコマンドとして登録される。
// runCleanup() が本体で、おおまかな順序は次のとおり:
//   1) reapOrphanedCaptureServers(): 異常終了した capture-tui の tmux サーバーをホスト全体で回収
//   2) 対象名・作業ディレクトリ・.qwen/tmp のシンボリックリンクを検査し、危険なら中止
//   3) PR 対象（pr-<n>）なら、他セッションのリース（lease）確認 → auditPrWrites() による書き込み監査
//      → ワークツリー群・ベースツリーのロック・ブランチ参照の削除
//   4) .qwen/tmp/qwen-review-<target>-* の付随ファイルを削除（診断用の証拠は保持）
//   5) 破棄に失敗がなければワークツリーのリースを解放（services/review-worktree-lease.ts）
// 書き込み監査は「submit 以外での書き込み」を検出する仕掛け線（tripwire）で、GitHub は gh、Aone は a1 CLI を使う。

import type { CommandModule } from 'yargs';
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  lstatSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  statSync,
  type Stats,
} from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { writeStdoutLine, writeStderrLine } from '../../utils/stdioHelpers.js';
import {
  CAPTURE_SERVER_NAME_RE,
  isNothingToKill,
  isSocketDirUnusable,
  resolveOnPath,
} from './lib/tui-capture.js';
import {
  clearReviewWorktreeLease,
  isReviewLeaseFile,
  readReviewWorktreeLease,
  readReviewWorktreeLeaseAt,
  reviewLeaseHeldByAnotherSession,
} from '../../services/review-worktree-lease.js';
import { redirectedAncestor } from './lib/worktree.js';
import { currentUser, getGhHost, ghApiAll, setGhHost } from './lib/gh.js';
import { parseReceiptCommentIds, parseReceiptIds } from './lib/receipt.js';
import { detectPlatformKind } from './lib/platform/registry.js';
import { a1Json, aoneWhoamiAccount } from './lib/platform/aone-client.js';
import { git, gitProbe, releaseWorktree } from './lib/git.js';
import {
  baseTreeLockPath,
  releaseBaseTreeLock,
} from './lib/base-tree-trust.js';
import { readBudgetStopUnfenced } from './lib/deadline.js';
import { promptRecordDir, runEpochMs } from './lib/prompt-record.js';
import {
  worktreePath,
  probeWorktreePath,
  baseWorktreePath,
  scratchWorktreePrefix,
  reviewBranch,
  inertPath,
  REVIEW_TMP_DIR,
  tmpFile,
  tmpPrefix,
} from './lib/paths.js';
import { safeTarget } from '../../utils/paths.js';

interface CleanupArgs {
  target: string;
}

/** An issue comment, as listed by `GET /issues/{n}/comments`. （`GET /issues/{n}/comments` が返す Issue コメント。PR の通常の会話コメントもこの API で取得する） */
export interface RawIssueComment {
  id: number;
  user?: { login: string } | null;
  body?: string | null;
  created_at?: string;
  updated_at?: string;
  html_url?: string;
}

/**
 * Marker prefix every bot comment in this repo's own automation carries
 * (`<!-- qwen-review-ack -->`, `<!-- qwen-pr-precheck:… -->`,
 * `<!-- qwen-triage:… -->`, …). In CI the review runs under the same bot
 * account those workflows post from, and a push mid-review triggers them —
 * without this filter every such comment would be flagged as a bypass.
 *
 * 日本語
 * このリポジトリ自身の自動化が付けるボットコメントの目印の接頭辞
 * （`<!-- qwen-review-ack -->`、`<!-- qwen-pr-precheck:… -->`、`<!-- qwen-triage:… -->` など）。
 * CI ではレビューがそれらのワークフローと同じボットアカウントで動き、レビュー中のプッシュで
 * それらが起動する。このフィルタがないと、そうしたコメントがすべて迂回（bypass）として報告される。
 */
const AUTOMATION_MARKER = '<!-- qwen-';

/**
 * The bot workflows put their marker on the FIRST line of the body; anchoring
 * the test there keeps a hand-posted summary that merely QUOTES a marked
 * comment (or deliberately embeds the marker mid-body to hide) visible to
 * the tripwire.
 *
 * 日本語
 * ボットのワークフローは目印を本文の「1 行目」に置く。判定を先頭に固定することで、目印付きコメントを
 * 引用しただけの手動投稿の要約（あるいは隠れるために目印を本文の途中へ意図的に埋め込んだもの）を、
 * 仕掛け線（tripwire）から見えるままにしておける。
 */
function isAutomationComment(body: string | null | undefined): boolean {
  return (body ?? '').trimStart().startsWith(AUTOMATION_MARKER);
}

/**
 * Clock-skew allowance subtracted from the recorded window opening before it
 * is used as the audit boundary. `fetchedAt` is a LOCAL timestamp compared
 * against GitHub's SERVER timestamps: a fast local clock would otherwise
 * hide bypass writes made in the first moments of the review. Two minutes
 * errs toward over-flagging (fail-safe — the warning copy frames a flagged
 * write as most likely an external same-account one, not a bypass).
 *
 * 日本語
 * 記録された監査期間の開始時刻から差し引く時計ずれ（clock skew）の許容幅。`fetchedAt` はローカルの
 * 時刻で、GitHub サーバー側の時刻と比較される。ローカル時計が進んでいると、レビュー開始直後に行われた
 * 迂回書き込みが見えなくなってしまう。2 分という値は過剰報告寄り（fail-safe）に倒している
 * （警告文は、検出した書き込みを迂回というより同一アカウントによる外部の書き込みである可能性が高いと伝える）。
 */
const CLOCK_SKEW_MS = 2 * 60 * 1000;

export interface WindowWrites<T> {
  /** Created inside the window by the reviewing account — the incident shape. （レビュー実行アカウントが期間内に作成したもの。問題となる典型的な形） */
  posted: T[];
  /** Created before the window but edited inside it. On GitHub, reactions do
   * NOT bump an issue comment's `updated_at` (verified empirically), so an
   * entry here is a real body edit. On Aone the edited arm additionally sees
   * only UNRESOLVED comments — a resolution bumps `updatedAt` exactly like
   * an edit, so a resolved comment's `updatedAt` is not an edit signal (see
   * findUnsanctionedAoneComments); what else bumps it there is unverified. */
  // 期間より前に作成され、期間内に編集されたもの。GitHub ではリアクションで Issue コメントの
  // `updated_at` は更新されない（実測済み）ため、ここに入るのは本文の実際の編集である。
  // Aone の edited 側はさらに「未解決（UNRESOLVED）」のコメントだけを見る。解決操作も編集と同じく
  // `updatedAt` を更新するため、解決済みコメントの `updatedAt` は編集の印にならない
  // （findUnsanctionedAoneComments 参照）。Aone で他に何が更新するかは未検証。
  edited: T[];
}

/**
 * Issue-comment writes by the reviewing account inside the review window.
 *
 * `qwen review submit` is the ONLY sanctioned write in `/review`, and it
 * posts a *review* — never an issue comment. So an issue comment the
 * reviewing account created (or edited — the Step 7 ban covers edits too,
 * and `?since=` filters on `updated_at`, so edited rows are already in the
 * response) inside the window is a write that bypassed the submit gate,
 * something the user did by hand from another terminal, or another workflow
 * running under the same account; the warning below names all three
 * readings and lets the human decide. Zero overlap with sanctioned output
 * means zero correlation bookkeeping. Comments carrying this repo's own
 * automation marker are dropped: in CI the reviewing account IS the bot
 * that precheck/triage post from.
 *
 * This is a tripwire, not a wall. The gate itself lives in `submit` (it
 * refuses unauthorised posts), but a model that stops *calling* submit walks
 * around it — dogfooded: after four context compressions a run hand-posted
 * its summary with `gh pr comment`, printed no completion line, and nothing
 * anywhere noticed. Prose bans are exactly what compression loses, so the
 * detection has to live in the deterministic layer that always runs.
 *
 * 日本語
 * レビュー期間内にレビュー実行アカウントが行った Issue コメントの書き込みを返す。
 *
 * `/review` で認められた書き込みは `qwen review submit` だけで、これは「レビュー」を投稿し、
 * Issue コメントは決して投稿しない。したがって、期間内にレビュー実行アカウントが作成した
 * （または編集した。ステップ 7 の禁止は編集も対象で、`?since=` は `updated_at` で絞り込むため
 * 編集された行も応答に含まれる）Issue コメントは、submit の関門を迂回した書き込み、ユーザーが別の
 * 端末から手で行ったもの、同じアカウントで動く別のワークフローのいずれかである。下の警告は
 * この 3 つの解釈を示し、人間に判断を委ねる。認められた出力と重なりがないので、突き合わせの
 * 記録も不要。このリポジトリ自身の自動化の目印を持つコメントは除外する。CI ではレビュー実行
 * アカウントが precheck/triage の投稿に使うボットそのものだからである。
 *
 * これは壁ではなく仕掛け線（tripwire）である。関門自体は `submit` にある（許可のない投稿を拒否する）が、
 * モデルが submit を「呼ばなく」なれば回り込める。実際に社内利用（dogfooding）で、コンテキスト圧縮が
 * 4 回起きた後の実行が `gh pr comment` で要約を手動投稿し、完了行も出さず、どこも気付かなかった。
 * 文章による禁止は圧縮でまさに失われるものなので、検出は常に実行される決定的な層に置く必要がある。
 */
export function findUnsanctionedIssueComments(
  comments: RawIssueComment[],
  reviewer: string,
  sinceIso: string,
): WindowWrites<RawIssueComment> {
  const reviewerLc = reviewer.toLowerCase();
  const relevant = comments.filter(
    (c) =>
      (c.user?.login ?? '').toLowerCase() === reviewerLc &&
      typeof c.created_at === 'string' &&
      !isAutomationComment(c.body),
  );
  // 【補足】GitHub の時刻はすべて `Z`（UTC）付きの同じ書式の ISO-8601 なので、文字列の大小比較が
  // そのまま時刻の前後比較になる（Aone 版はオフセットが異なるため Date.parse で数値化している）。
  // `c.created_at!` の `!` は非 null アサーションで、直前の filter で string と確認済みであることを
  // コンパイラに伝えるだけ（実行時の検査はない）。
  return {
    posted: relevant.filter((c) => c.created_at! >= sinceIso),
    edited: relevant.filter(
      (c) =>
        c.created_at! < sinceIso &&
        typeof c.updated_at === 'string' &&
        c.updated_at >= sinceIso,
    ),
  };
}

/** An MR comment, as listed by `a1 repo mr comment list --format json`. （`a1 repo mr comment list --format json` が返す Aone の MR コメント） */
export interface RawAoneComment {
  id: number;
  note?: string;
  author?: { username?: string } | null;
  /** ISO-8601 with a NUMERIC utc offset — Aone stamps `+08:00`, not `Z`. （数値の UTC オフセット付き ISO-8601。Aone は `Z` ではなく `+08:00` を付ける） */
  createdAt?: string;
  updatedAt?: string;
  /** 1 when the discussion is resolved. The DEFAULT comment list excludes
   * resolved comments; the `--resolved` query returns (only) the resolved
   * root inline ones (measured). */
  // 議論（discussion）が解決済みなら 1。既定のコメント一覧は解決済みコメントを含まない。
  // `--resolved` 指定の問い合わせは、解決済みのルートの行内コメント「だけ」を返す（実測）。
  closed?: number;
  /** Present on inline comments, absent on global ones. （行内コメントにはあり、MR 全体へのコメントにはない） */
  path?: string;
  line?: number;
}

/**
 * MR-comment writes by the authenticated account inside the review window
 * that the submit receipt does not vouch for — the Aone twin of
 * {@link findUnsanctionedIssueComments}, differing where the platform
 * differs. One: on Aone the sanctioned submit POSTS COMMENTS (the inline
 * findings and the summary — Aone has no review object), so
 * sanctioned-vs-bypass is decided by id against the receipt submit wrote;
 * the GitHub twin needs no receipt for comments because submit never posts
 * one there. (The vouch is post-time only: an EDIT of a vouched comment
 * inside the window is outside this tripwire's sight — its `updatedAt`
 * bump cannot be told from a resolution or other state flip, so detecting
 * it would flag healthy runs; aone has no comment-edit subcommand to begin
 * with. Disclosed residual, design doc #9617.) Two: Aone timestamps carry a
 * numeric utc offset (`+08:00`), so the window comparison parses to epoch
 * milliseconds — a lexicographic comparison across differing offsets orders
 * by local wall clock, not by instant (`07:30+08:00` is 23:30Z the PREVIOUS
 * day, yet sorts after any `…T23:00Z` boundary string). Three: a resolved
 * comment's `updatedAt` is the resolution instant, indistinguishable from a
 * body edit — so the edited arm skips resolved comments entirely; a
 * posted-then-resolved bypass is still caught by the posted arm. That skip
 * opens the third disclosed residual: an EDIT of an UNVOUCHED pre-window
 * comment is invisible once its discussion is resolved — the `--resolved`
 * union lists it, but the posted arm keys on creation inside the window and
 * the edited arm drops resolved comments, so a resolved comment is judged
 * by creation only (design doc #9617).
 *
 * 日本語
 * 認証済みアカウントが期間内に行った MR コメントの書き込みのうち、submit の受領記録（receipt）が
 * 保証しないものを返す。{@link findUnsanctionedIssueComments} の Aone 版で、プラットフォームの違う点だけが異なる。
 * 1 つ目: Aone では認められた submit が「コメント」を投稿する（行内の指摘と要約。Aone にはレビュー
 * オブジェクトがない）。そのため、認められたものか迂回かは submit が書いた受領記録との ID 照合で決める。
 * GitHub 版は submit がコメントを投稿しないので、コメントについて受領記録を必要としない。
 * （保証は投稿時点のみ: 保証済みコメントを期間内に「編集」した場合はこの仕掛け線から見えない。
 * その `updatedAt` の更新は解決などの状態変化と区別できず、検出すると正常な実行まで報告してしまうため。
 * そもそも a1 にはコメント編集のサブコマンドがない。設計書 #9617 で明示された残存リスク。）
 * 2 つ目: Aone の時刻は数値オフセット（`+08:00`）を持つので、期間の比較はエポックミリ秒に変換して行う。
 * 異なるオフセット同士の文字列比較は時刻そのものではなく現地の壁時計の順になってしまう
 * （`07:30+08:00` は「前日」の 23:30Z なのに、`…T23:00Z` の境界文字列より後ろに並ぶ）。
 * 3 つ目: 解決済みコメントの `updatedAt` は解決した時刻で、本文編集と区別できない。そのため edited 側は
 * 解決済みコメントを完全に除外する。投稿後に解決された迂回は posted 側で検出できる。
 * この除外により 3 つ目の残存リスクが生じる: 期間前に作られ保証されていないコメントの「編集」は、
 * その議論が解決されると見えなくなる。`--resolved` との和集合には載るが、posted 側は期間内の作成を、
 * edited 側は解決済みを除外するので、解決済みコメントは作成時刻だけで判定される（設計書 #9617）。
 */
export function findUnsanctionedAoneComments(
  comments: RawAoneComment[],
  account: string,
  sinceMs: number,
  receiptCommentIds: ReadonlySet<number>,
): WindowWrites<RawAoneComment> {
  const accountLc = account.toLowerCase();
  const relevant = comments.filter(
    (c) =>
      typeof c.id === 'number' &&
      (c.author?.username ?? '').toLowerCase() === accountLc &&
      typeof c.createdAt === 'string' &&
      !Number.isNaN(Date.parse(c.createdAt)) &&
      !isAutomationComment(c.note) &&
      !receiptCommentIds.has(c.id),
  );
  return {
    posted: relevant.filter((c) => Date.parse(c.createdAt!) >= sinceMs),
    edited: relevant.filter(
      (c) =>
        Date.parse(c.createdAt!) < sinceMs &&
        c.closed !== 1 &&
        typeof c.updatedAt === 'string' &&
        Date.parse(c.updatedAt) >= sinceMs,
    ),
  };
}

/**
 * Fields the audit needs from the fetch report. The report is the carrier
 * (not the worktree lease) because it is written on every PR run — the lease
 * only exists when the session env vars are set.
 *
 * 日本語
 * 監査が fetch レポート（fetch-pr が書く JSON）から必要とする項目。運び手がワークツリーのリースではなく
 * このレポートなのは、レポートが PR の実行ごとに必ず書かれるのに対し、リースはセッション用の
 * 環境変数が設定されたときにしか存在しないため。
 */
interface AuditWindow {
  prNumber: string;
  ownerRepo: string;
  fetchedAt: string;
  /** Earliest window opening across drift restarts (fetch-pr preserves it);
   * falls back to fetchedAt for reports written before it existed. A restart
   * must not blind the audit to writes made during the abandoned attempt. */
  // ドリフト（PR 先端の変化）による再開をまたいだ最も早い期間開始時刻（fetch-pr が保持する）。
  // この項目がない古いレポートでは fetchedAt で代用する。再開によって、放棄された試行中に行われた
  // 書き込みが監査から見えなくなってはならない。
  auditSince: string;
  host: string | null;
}

/** A review, as listed by `GET /pulls/{n}/reviews`. （`GET /pulls/{n}/reviews` が返す PR レビュー） */
export interface RawReview {
  id: number;
  user?: { login: string } | null;
  state?: string;
  submitted_at?: string;
  html_url?: string;
}

/**
 * Reviews the reviewing account submitted inside the window that the submit
 * receipt does not vouch for. Step 7's ban covers this channel too (`gh pr
 * review`, direct POSTs to `pulls/<n>/reviews`), and unlike issue comments
 * a review CAN legitimately appear here — the sanctioned submit posts one —
 * so sanctioned-vs-bypass is decided by id against the receipt submit wrote.
 * The receipt vouches for a SET of ids, not one: the window spans drift
 * restarts, so two sanctioned submits can fall in it, and excluding only the
 * last would flag the earlier legitimate review as a bypass. No receipt
 * vouches for nothing: with zero sanctioned writes recorded, every in-window
 * review by the account is flagged (fail-safe).
 *
 * 日本語
 * レビュー実行アカウントが期間内に提出したレビューのうち、submit の受領記録が保証しないものを返す。
 * ステップ 7 の禁止はこの経路（`gh pr review` や `pulls/<n>/reviews` への直接 POST）も対象とする。
 * Issue コメントと違い、ここには正当なレビューも現れうる（認められた submit が 1 件投稿する）ので、
 * 認められたものか迂回かは submit が書いた受領記録との ID 照合で決める。
 * 受領記録が保証するのは 1 件ではなく ID の「集合」である。期間はドリフトによる再開をまたぐため、
 * 認められた submit が 2 回含まれることがあり、最後の 1 件だけを除外すると前の正当なレビューが
 * 迂回として報告されてしまう。受領記録がなければ何も保証しない。認められた書き込みの記録が
 * ゼロなら、期間内のそのアカウントのレビューはすべて報告する（fail-safe）。
 */
export function findUnsanctionedReviews(
  reviews: RawReview[],
  reviewer: string,
  sinceIso: string,
  receiptReviewIds: ReadonlySet<number>,
): RawReview[] {
  const reviewerLc = reviewer.toLowerCase();
  return reviews.filter(
    (r) =>
      (r.user?.login ?? '').toLowerCase() === reviewerLc &&
      typeof r.submitted_at === 'string' &&
      r.submitted_at >= sinceIso &&
      !receiptReviewIds.has(r.id),
  );
}

// 【補足】fetch レポートの ownerRepo が `owner/repo` 形式かを検査する正規表現。値は gh api の URL パスに
// 埋め込まれるため、`../` などのパス操作を混入させないための入力検証として使う。
const OWNER_REPO_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;

// 【補足】fetch-pr が書いた `.qwen/tmp/qwen-review-<target>-fetch.json` から監査期間を読む。
// 戻り値は `{ window } | { skip }` のユニオン型で、呼び出し側（auditPrWrites）は `'skip' in read` で
// どちらかを判別する（Java なら Either 型や sealed interface に相当）。例外は投げず、理由を skip に入れて返す。
function readAuditWindow(
  target: string,
  expectedPrNumber: string,
): { window: AuditWindow } | { skip: string } {
  let raw: string;
  try {
    raw = readFileSync(tmpFile(target, 'fetch.json'), 'utf8');
  } catch (err) {
    // Only ENOENT means "no report"; any other failure (permissions, EISDIR,
    // I/O) is a different problem and pointing the operator at "no fetch
    // report" sends them the wrong way.
    //
    // 日本語
    // 「レポートがない」を意味するのは ENOENT だけ。それ以外の失敗（権限、EISDIR、I/O）は
    // 別の問題で、操作者を「fetch レポートがない」へ誘導すると見当違いの方向に向かわせてしまう。
    const code = (err as NodeJS.ErrnoException).code;
    return code === 'ENOENT'
      ? { skip: 'no fetch report' }
      : {
          skip: `cannot read fetch report (${code ?? (err as Error).message})`,
        };
  }
  try {
    const report = JSON.parse(raw) as Partial<AuditWindow>;
    if (typeof report.fetchedAt !== 'string') {
      return {
        skip: 'fetch report has no fetchedAt (written by an older CLI)',
      };
    }
    if (
      typeof report.prNumber !== 'string' ||
      typeof report.ownerRepo !== 'string'
    ) {
      return { skip: 'fetch report is missing prNumber/ownerRepo' };
    }
    // The report is a file on disk; before its values reach a gh api path,
    // hold them to the same standard the rest of this surface applies
    // (HOSTNAME_RE in setGhHost, safeTarget in paths). The cross-check
    // against the cleanup target is strictly stronger than a shape test.
    //
    // 日本語
    // レポートはディスク上のファイルなので、その値を gh api のパスに使う前に、このコマンド群の他の箇所と
    // 同じ基準（setGhHost の HOSTNAME_RE、paths の safeTarget）で検査する。
    // cleanup の対象との突き合わせは、形式の検査より厳密に強い。
    if (report.prNumber !== expectedPrNumber) {
      return {
        skip: `fetch report is for PR ${report.prNumber}, not ${expectedPrNumber}`,
      };
    }
    if (!OWNER_REPO_RE.test(report.ownerRepo)) {
      return { skip: 'fetch report ownerRepo is not owner/repo-shaped' };
    }
    const auditSince =
      typeof report.auditSince === 'string' &&
      !Number.isNaN(Date.parse(report.auditSince))
        ? report.auditSince
        : report.fetchedAt;
    if (Number.isNaN(Date.parse(auditSince))) {
      return { skip: 'fetch report fetchedAt is not a timestamp' };
    }
    return {
      window: {
        prNumber: report.prNumber,
        ownerRepo: report.ownerRepo,
        fetchedAt: report.fetchedAt,
        auditSince,
        host: typeof report.host === 'string' ? report.host : null,
      },
    };
  } catch {
    return { skip: 'fetch report is not valid JSON' };
  }
}

/**
 * One receipt-read axis: parse the shared receipt file through the given
 * axis parser and collect the ids. Absent or unreadable is an EMPTY set —
 * vouching for nothing (fail-safe), never a throw.
 *
 * 日本語
 * 受領記録の読み取り軸 1 つ分: 共有の受領ファイルを指定された軸のパーサーで解析し、ID を集める。
 * ファイルがない・読めない場合は空集合で、何も保証しない扱い（fail-safe）。例外は投げない。
 */
function readReceiptAxis(
  target: string,
  parse: (raw: string) => number[],
): Set<number> {
  try {
    return new Set(
      parse(readFileSync(tmpFile(target, 'submit-receipt.json'), 'utf8')),
    );
  } catch {
    return new Set();
  }
}

/**
 * The set of review ids sanctioned submits recorded this session — empty when
 * none did. The shape parse is shared with submit's writer
 * (`lib/receipt.ts`); only the empty-case wrapper (a `Set` here, `[]` there)
 * differs.
 *
 * 日本語
 * このセッションで認められた submit が記録したレビュー ID の集合。記録がなければ空。
 * 形式の解析は submit 側の書き込み処理（`lib/receipt.ts`）と共有しており、空の場合の
 * 包み方（ここでは `Set`、あちらでは `[]`）だけが異なる。
 */
function readSubmitReceipt(target: string): Set<number> {
  return readReceiptAxis(target, parseReceiptIds);
}

/**
 * The comment ids Aone submits recorded this session — empty when none did.
 * The same file as {@link readSubmitReceipt}, read through the comment-id
 * half of the shared parse: on Aone the sanctioned write posts COMMENTS, so
 * the audit's sanctioned-vs-bypass ruling keys on comment ids. Empty
 * vouches for nothing: every in-window comment by the account is flagged
 * (fail-safe), exactly as an empty review-id set does on GitHub.
 *
 * 日本語
 * このセッションで Aone の submit が記録したコメント ID の集合。記録がなければ空。
 * {@link readSubmitReceipt} と同じファイルを、共有パーサーのコメント ID 側で読む。Aone では認められた
 * 書き込みが「コメント」を投稿するため、監査の判定はコメント ID を基準にする。空なら何も保証せず、
 * 期間内のそのアカウントのコメントはすべて報告される（fail-safe）。GitHub で空のレビュー ID 集合が
 * そうなるのと同じ。
 */
function readAoneSubmitReceipt(target: string): Set<number> {
  return readReceiptAxis(target, parseReceiptCommentIds);
}

/** First line that actually says something: gh puts the HTTP/auth/DNS cause
 * on stderr while `err.message` is often the generic "Command failed" wrap.
 * a1 fails differently — a pretty-printed JSON error OBJECT on stderr whose
 * first non-empty line is the opening brace; the `message` field is the
 * cause there, so it wins when present, and an object carrying no usable
 * one is flattened whole — the line scan would render just the brace. */
// 意味のある最初の行を返す。gh は HTTP・認証・DNS の原因を stderr に出し、`err.message` は
// 汎用の「Command failed」の包みであることが多い。a1 の失敗の仕方は違い、stderr に整形済みの
// JSON エラーオブジェクトを出すので、最初の空でない行は開き波括弧になる。そこでは `message`
// フィールドが原因なので、あればそれを優先する。使える message がないオブジェクトは全体を
// 1 行に平坦化する（行単位の走査では波括弧だけが表示されてしまう）。
function briefErrorLine(err: unknown): string {
  const stderr = (err as { stderr?: unknown }).stderr;
  if (typeof stderr === 'string') {
    try {
      const parsed = JSON.parse(stderr) as { message?: unknown };
      if (typeof parsed.message === 'string' && parsed.message.trim() !== '') {
        return parsed.message.trim();
      }
      return JSON.stringify(parsed);
    } catch {
      // Not a JSON error object — fall through to the line scan.
      // JSON のエラーオブジェクトではない。下の行単位の走査に進む。
    }
    const line = stderr.split('\n').find((l) => l.trim().length > 0);
    if (line) return line.trim();
  }
  return err instanceof Error
    ? (err.message.split('\n')[0] ?? String(err))
    : String(err);
}

/**
 * Best-effort by design: cleanup must stay idempotent and offline-safe, so
 * any failure here (no gh, no auth, no network, report missing) skips the
 * audit rather than failing the cleanup. Every skip is named on STDERR —
 * without that, a skipped audit and a clean window produce identical
 * output, and the tripwire's off state is indistinguishable from its
 * all-clear state.
 *
 * 日本語
 * 設計上ベストエフォート: cleanup は冪等でオフラインでも安全である必要があるので、ここでの失敗
 * （gh がない、認証なし、ネットワークなし、レポートなし）は cleanup を失敗させず監査を省略する。
 * 省略の理由は必ず STDERR に出す。そうしないと監査の省略と問題のない期間が同じ出力になり、
 * 仕掛け線が「無効」の状態と「異常なし」の状態を区別できなくなる。
 */
// 【補足】runCleanup() の PR 分岐から、付随ファイル（fetch レポート・受領記録）を消す前に呼ばれる。
// 処理: 監査期間を読む → ホストからプラットフォームを判定（Aone なら auditAoneMrWrites へ）
// → gh で Issue コメントとレビューを取得 → 本人のログイン名で絞り込み → 受領記録にない書き込みを
// `warning:` 行として stdout に出す。結果に関わらず cleanup の終了コードは変えない。
function auditPrWrites(target: string, prNumber: string): void {
  const skipNote = (reason: string) =>
    writeStderrLine(`note: bypass audit skipped (${reason})`);
  const read = readAuditWindow(target, prNumber);
  if ('skip' in read) {
    skipNote(read.skip);
    return;
  }
  const window = read.window;
  // The platform the FETCH ran on decides the audit's backend. The recorded
  // host is the primary evidence (the skill passes --host to every
  // platform-talking subcommand); a hostless report falls back to the cwd
  // clone's origin — the registry's own fall-through — so a bare-number Aone
  // run that omitted --host is still audited through a1 instead of querying
  // github.com's same-named repo. The misroute this replaced audited Aone
  // MRs against GitHub: a hostless report hit github.com, a recorded Aone
  // host pointed gh at a host it has no auth on — both skipped the audit,
  // leaving Aone with no tripwire at all (#9617).
  //
  // 日本語
  // 監査の実装先は fetch が動いたプラットフォームで決める。記録されたホストが第一の根拠
  // （スキルはプラットフォームと通信するすべてのサブコマンドに --host を渡す）。ホストのない
  // レポートでは、作業ディレクトリのクローンの origin で判定する（レジストリ自身の既定の判定順）。
  // これにより、--host を省いた番号だけの Aone 実行も、github.com の同名リポジトリを問い合わせる
  // のではなく a1 経由で監査される。以前の誤った振り分けでは Aone の MR を GitHub に対して監査していた:
  // ホストのないレポートは github.com に問い合わせ、Aone のホストが記録されていれば認証のない
  // ホストへ gh を向けた。どちらも監査を省略し、Aone には仕掛け線がまったくない状態だった（#9617）。
  if (detectPlatformKind({ host: window.host ?? undefined }) === 'aone') {
    try {
      auditAoneMrWrites(target, window);
    } catch (err) {
      skipNote(briefErrorLine(err));
    }
    return;
  }
  // The audit routes gh at the PR's host, but that override must not leak out
  // of this block — cleanup runs last today, but a future caller after it (or
  // a second auditPrWrites) would otherwise inherit the Enterprise host. Save
  // and restore around the block.
  //
  // 日本語
  // 監査は gh を PR のホストに向けるが、その上書きをこのブロックの外に漏らしてはならない。
  // 現在 cleanup は最後に実行されるが、将来この後に呼ばれる処理（あるいは 2 回目の auditPrWrites）が
  // Enterprise のホスト設定を引き継いでしまう。そこでブロックの前後で保存・復元する。
  const prevHost = getGhHost();
  try {
    setGhHost(window.host ?? undefined);
    // The boundary backs off from the recorded opening: fetchedAt is local
    // time compared against GitHub's server timestamps (see CLOCK_SKEW_MS),
    // and auditSince already reaches back across drift restarts.
    //
    // 日本語
    // 境界は記録された開始時刻から少し戻す。fetchedAt はローカル時刻で、GitHub サーバーの時刻と比べるため
    // （CLOCK_SKEW_MS 参照）。auditSince はドリフトによる再開をまたいで既に遡っている。
    const boundary = new Date(
      Date.parse(window.auditSince) - CLOCK_SKEW_MS,
    ).toISOString();
    const comments = ghApiAll(
      `repos/${window.ownerRepo}/issues/${window.prNumber}/comments?since=${encodeURIComponent(boundary)}&per_page=100`,
    ) as RawIssueComment[];
    const reviews = (
      ghApiAll(
        `repos/${window.ownerRepo}/pulls/${window.prNumber}/reviews?per_page=100`,
      ) as RawReview[]
    ).filter(
      (r) => typeof r.submitted_at === 'string' && r.submitted_at >= boundary,
    );
    // The common case; skipping currentUser() here saves a network round
    // trip on every clean cleanup.
    //
    // 日本語
    // よくあるケース。ここで currentUser() を省くと、問題のない cleanup のたびに
    // ネットワーク往復を 1 回節約できる。
    if (comments.length === 0 && reviews.length === 0) return;
    const me = currentUser();
    const { posted, edited } = findUnsanctionedIssueComments(
      comments,
      me,
      boundary,
    );
    const rogueReviews = findUnsanctionedReviews(
      reviews,
      me,
      boundary,
      readSubmitReceipt(target),
    );
    const total = posted.length + edited.length + rogueReviews.length;
    if (total === 0) return;
    writeStdoutLine(
      `warning: ${total} write(s) by the reviewing account on ` +
        `${window.ownerRepo}#${window.prNumber} during this review window were not made by ` +
        `\`qwen review submit\` — the only sanctioned write in /review:`,
    );
    for (const c of posted) {
      writeStdoutLine(
        `warning:   posted comment ${c.id} at ${c.created_at}${c.html_url ? ` — ${c.html_url}` : ''}`,
      );
    }
    for (const c of edited) {
      writeStdoutLine(
        `warning:   edited comment ${c.id} at ${c.updated_at}${c.html_url ? ` — ${c.html_url}` : ''}`,
      );
    }
    for (const r of rogueReviews) {
      writeStdoutLine(
        `warning:   review ${r.id} (${r.state ?? 'UNKNOWN'}) at ${r.submitted_at}${r.html_url ? ` — ${r.html_url}` : ''} — no submit receipt vouches for it`,
      );
    }
    writeStdoutLine(bypassAuditFooter(me, 'PR'));
  } catch (err) {
    skipNote(briefErrorLine(err));
  } finally {
    setGhHost(prevHost);
  }
}

/**
 * Reap the capture servers capture-tui's own reap could not reach: a
 * SIGKILL'd or OOM'd harness skips finally and the signal net alike, and
 * the private server then lives until its pane holder's bounded hold loop
 * expires (up to three hours) — the config-free server has nothing else to
 * destroy it, so this sweep (or a hand kill-server) is the only reaper in
 * that window. The launcher's pid rides in the socket name for exactly
 * this — a socket whose pid is dead is an orphan. A reap that fails is
 * noted on stderr and suppresses the "Nothing to clean" claim — but does
 * NOT hold the target-scoped worktree lease: the sweep is host-wide, and
 * an unrelated review's orphan would otherwise wedge this review's lease
 * with nothing connecting the two in the output.
 *
 * The orphan test is NAME plus a dead launcher pid, and that is sound only
 * for the model capture-tui states (see its header): absent an active
 * same-uid adversary, nothing but a crashed capture leaves a capture-named
 * socket whose launcher pid is dead. A same-uid process that RENAMES a live
 * foreign socket into a capture-shaped name with a chosen-dead pid defeats
 * it — the entry is then a plain socket indistinguishable from a real
 * orphan by every signal a name-addressed sweep can read, and no signal it
 * could add is out of that adversary's reach (an on-disk pid record is
 * same-uid writable; a live server's shape is same-uid craftable). That is
 * the stated non-goal, hardened in #9274, not a defect this sweep can close
 * from here. The type guard below rejects the redirections that arise
 * WITHOUT such a rename; it does not pretend to more.
 *
 * 日本語
 * capture-tui 自身の回収処理が届かなかったキャプチャ用 tmux サーバーを回収する。SIGKILL や OOM で
 * 落ちたハーネスは finally もシグナルハンドラーも通らず、専用サーバーはペイン保持プロセスの上限付き
 * 待機ループが切れるまで（最大 3 時間）生き続ける。設定を持たないこのサーバーを破棄するものは他になく、
 * その間の回収役はこの掃除（または手動の kill-server）だけである。起動プロセスの pid はまさにこのために
 * ソケット名に含まれており、pid が死んでいるソケットは孤児（orphan）である。
 * 回収に失敗した場合は stderr に記し、「Nothing to clean」の表示を抑止する。ただし対象単位の
 * ワークツリーのリースは保持しない。この掃除はホスト全体が対象で、無関係なレビューの孤児が、出力上
 * 何のつながりもないままこのレビューのリースを詰まらせてしまうため。
 *
 * 孤児の判定は「名前」と「起動 pid が死んでいること」で、これが正しいのは capture-tui が述べる
 * 前提（そのヘッダー参照）の下だけ: 同一 uid の能動的な攻撃者がいなければ、キャプチャ形式の名前で
 * 起動 pid が死んだソケットを残すのはクラッシュしたキャプチャだけである。同一 uid のプロセスが、生きている
 * 別のソケットをキャプチャ形式の名前（死んだ pid を選んだもの）に「リネーム」すると、この判定は破られる。
 * その項目は本物の孤児と、名前で探す掃除が読めるどの信号でも区別できない普通のソケットになり、追加できる
 * どの信号もその攻撃者の手が届く（ディスク上の pid 記録は同一 uid で書き換え可能、生きたサーバーの形も
 * 同一 uid で偽装可能）。これは #9274 で強化された明示的な非目標であり、ここから塞げる欠陥ではない。
 * 下の型ガードは、そうしたリネーム「なし」で生じるリダイレクトを拒否するもので、それ以上を装うものではない。
 */
// 【補足】処理手順: 1) 候補のソケットディレクトリ（TMUX_TMPDIR と /tmp の tmux-<uid>）を重複なく列挙
// 2) キャプチャ形式の名前に一致するソケットを抽出 3) 種類（普通のソケットか）と起動 pid の生死を確認
// 4) `tmux -L <name> kill-server` を最大 2 回試行 5) kill 後に項目が差し替えられていなければソケットを削除。
// 戻り値の failed は runCleanup() の「Nothing to clean」表示の抑止にだけ使われる。
function reapOrphanedCaptureServers(): { reaped: boolean; failed: boolean } {
  const uid = process.getuid?.();
  // tmux is POSIX-only, and so is the socket dir layout below.
  // tmux は POSIX 専用で、下のソケットディレクトリの構成も同様（Windows では getuid がなく何もしない）。
  if (uid === undefined) return { reaped: false, failed: false };
  // BOTH candidate socket dirs, not one: tmux's own resolution takes the
  // first USABLE base (TMUX_TMPDIR, else /tmp) — a stale profile-exported
  // TMUX_TMPDIR pointing at an unusable path means the real sockets live
  // under /tmp while a single-base sweep scans the wrong directory forever
  // (measured end-to-end: 'Nothing to clean' with a live orphan).
  // UNTRIMMED, matching tmux: a whitespace-padded TMUX_TMPDIR is used
  // verbatim by tmux (measured: socket under '/tmp/x /tmux-<uid>'), so a
  // trimming sweep scanned a directory tmux never used.
  //
  // 日本語
  // 候補のソケットディレクトリは 1 つではなく両方を見る。tmux 自身は最初に「使える」基点
  // （TMUX_TMPDIR、なければ /tmp）を採る。プロファイルで export された古い TMUX_TMPDIR が使えない
  // パスを指していると、実際のソケットは /tmp 配下にあるのに、基点 1 つだけの掃除は永遠に
  // 違うディレクトリを見続ける（端から端まで実測: 孤児が生きているのに「Nothing to clean」）。
  // 前後の空白は削らない（tmux に合わせる）。空白を含む TMUX_TMPDIR を tmux はそのまま使う
  // （実測: ソケットは '/tmp/x /tmux-<uid>' 配下）ので、空白を削る掃除は tmux が使わないディレクトリを見ていた。
  const envBase = process.env['TMUX_TMPDIR'];
  // De-duplicated by the directory the scan actually opens, not the raw
  // string: an alias of /tmp (`/tmp/`, `/tmp/.`, `//tmp` — the same
  // profile-exported family this fallback exists for) survived a
  // string-keyed Set, so both entries joined to the same tmux-<uid> dir and
  // every socket in it was listed, killed and reported TWICE.
  //
  // 日本語
  // 重複除去のキーは生の文字列ではなく、実際に開くディレクトリにする。/tmp の別名
  // （`/tmp/`、`/tmp/.`、`//tmp`。この代替処理が対象とする、プロファイルで export される値の系統）は
  // 文字列キーの Set では区別されたまま残り、両方が同じ tmux-<uid> ディレクトリに解決されて、
  // その中のソケットがすべて 2 回ずつ列挙・kill・報告された。
  const bases: string[] = [];
  const seen = new Set<string>();
  for (const base of [envBase || '/tmp', '/tmp']) {
    const dir = join(base, `tmux-${uid}`);
    // Keyed on the RESOLVED directory: string normalization collapses
    // `/tmp/`, `/tmp/.` and `//tmp`, but a TMUX_TMPDIR that is a symlink to
    // /tmp still named a different string while opening the same directory,
    // so every socket in it was listed, killed and reported twice.
    //
    // 日本語
    // キーは「解決後の」ディレクトリ。文字列の正規化で `/tmp/`、`/tmp/.`、`//tmp` はまとめられるが、
    // /tmp へのシンボリックリンクである TMUX_TMPDIR は別の文字列のまま同じディレクトリを開くため、
    // その中のソケットがすべて 2 回ずつ列挙・kill・報告された。
    let key = dir;
    try {
      key = realpathSync(dir);
    } catch {
      // Not there (or unreadable): the raw path is a fine key, and the
      // scan below reports what it cannot read.
      //
      // 日本語
      // 存在しない（または読めない）場合は生のパスをキーにしてよい。
      // 読めないものは下の走査が報告する。
    }
    if (seen.has(key)) continue;
    seen.add(key);
    bases.push(base);
  }
  let reapedAny = false;
  let failedAny = false;
  let entries: Array<{ dir: string; name: string }> = [];
  for (const base of bases) {
    const dir = join(base, `tmux-${uid}`);
    try {
      // readdirSync FIRST, with ENOENT as the only quiet answer: existsSync
      // swallows EACCES and returns false, so an untraversable ANCESTOR of
      // this directory made the base look absent and skipped it silently —
      // past the catch below that exists precisely to be loud about a
      // directory that could be hiding an orphan, and against both nearby
      // comments. "Not there" and "not allowed to look" are different
      // answers and only one of them is safe to ignore.
      //
      // 日本語
      // existsSync より先に readdirSync を呼び、静かに扱うのは ENOENT だけにする。existsSync は EACCES を
      // 握りつぶして false を返すため、辿れない「祖先」ディレクトリがあると基点が存在しないように見えて
      // 黙って飛ばされた。それは孤児を隠しうるディレクトリを大きく報告するために存在する下の catch を
      // すり抜けることになり、近くの 2 つのコメントにも反する。「存在しない」と「見る権限がない」は
      // 異なる答えで、無視してよいのは前者だけである。
      entries = entries.concat(readdirSync(dir).map((name) => ({ dir, name })));
    } catch (e) {
      // ENOENT, ENOTDIR and ELOOP are all definite "this base cannot hold a
      // socket" answers — a TMUX_TMPDIR that is a regular file or a symlink
      // loop is not a scan failure, and reporting it as one set sweepFailed
      // permanently and suppressed "Nothing to clean" on a host where there
      // was, in fact, nothing to clean. EACCES stays loud: that one CAN be
      // hiding an orphan.
      //
      // 日本語
      // ENOENT・ENOTDIR・ELOOP はいずれも「この基点にソケットはありえない」という確定した答え。
      // 通常ファイルやシンボリックリンクのループである TMUX_TMPDIR は走査の失敗ではない。失敗として
      // 報告すると sweepFailed が常に立ち、本当に掃除するものがないホストで「Nothing to clean」が
      // 抑止されていた。EACCES は大きく報告したまま: そちらは孤児を隠しうる。
      const code = (e as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'ELOOP') continue;
      // A directory we cannot READ can be hiding an orphan — that is a
      // failure to surface, not a silent nothing (the doc contract above:
      // noted on stderr AND surfaced as failed).
      //
      // 日本語
      // 「読めない」ディレクトリは孤児を隠しうるので、黙って何もなしとせず失敗として表に出す
      // （上のドキュメントの約束: stderr に記し、かつ failed として返す）。
      failedAny = true;
      writeStderrLine(
        `note: could not scan ${dir} for orphaned capture servers: ${
          e instanceof Error ? e.message : String(e)
        }`,
      );
    }
  }
  // The producer's own anchored shape, not a prefix — see its declaration
  // for why the whole name has to be matched and why the nonce is pinned by
  // alphabet rather than length.
  //
  // 日本語
  // 接頭辞ではなく、生成側自身のアンカー付きの形式で照合する。名前全体を照合しなければならない理由と、
  // ノンス（nonce）を長さではなく文字種で固定している理由は、その宣言を参照。
  const orphanRe = CAPTURE_SERVER_NAME_RE;
  for (const { dir, name } of entries) {
    const m = orphanRe.exec(name);
    if (!m) continue;
    // The sweep matches by NAME; inspect the entry's TYPE before anything
    // connects to it. A planted entry under a capture-shaped name
    // redirects the pinned kill-server to whatever socket it resolves to —
    // including the user's own tmux server — and the exit-0 success branch
    // then reports "Reaped" while the victim is destroyed (probe-verified
    // end to end; the planter class is this PR's own documented
    // daemonized descendant). Three entrances, all rejected here: a
    // SYMLINK (kill-server follows it to the target), a HARD LINK to a
    // foreign socket — link() succeeds on a socket and connect(2) is
    // inode-addressed, so the kill lands on the foreign server race-free
    // (measured on Linux) — and any non-socket entry. A tmux-created
    // socket has exactly one link, so nlink > 1 is never an orphan. A
    // gone entry is nothing to reap.
    //
    // What these checks do NOT catch, and cannot: a same-uid process that
    // RENAMEs a live foreign socket into a capture-shaped name BEFORE the
    // scan. The result is a plain socket, one link, sitting stably at the
    // name — nothing here distinguishes it from a real orphan, and nothing
    // could, because every identity signal is within that adversary's
    // reach (an on-disk server-pid record is same-uid writable; the
    // answering server's own shape is same-uid craftable). This is the
    // active-same-uid boundary capture-tui's header states as a non-goal
    // (#9274), not a hole these type checks leak: they close the
    // redirections that need no rename, which is all a name-addressed
    // sweep can close. The post-kill re-check below is for the narrower
    // TOCTOU where a swap WINS the race between this lstat and tmux's
    // connect() after the fork+exec — a rename already in place at scan
    // time changes nothing between the two reads, so that re-check is
    // silent on it by design, not by oversight.
    //
    // 日本語
    // 掃除は「名前」で照合するので、何かが接続する前に項目の「種類」を検査する。キャプチャ形式の名前で
    // 仕込まれた項目は、固定された kill-server をそれが解決される先のソケット（ユーザー自身の tmux
    // サーバーを含む）へ向け直し、終了コード 0 の成功分岐は被害者が破壊されたのに「Reaped」と報告する
    // （端から端までプローブで確認済み。仕込む側はこの PR 自身が文書化したデーモン化された子孫プロセス）。
    // 入口は 3 つで、すべてここで拒否する: シンボリックリンク（kill-server はリンク先を辿る）、別のソケットへの
    // ハードリンク（link() はソケットにも成功し、connect(2) は inode 単位で接続するので、kill は競合なしに
    // 別のサーバーに届く。Linux で実測）、そしてソケット以外の項目。tmux が作ったソケットのリンク数は
    // ちょうど 1 なので、nlink > 1 は決して孤児ではない。消えた項目は回収するものがない。
    //
    // これらの検査が捕まえないもの、そして捕まえられないもの: 走査「前」に、同一 uid のプロセスが生きている
    // 別のソケットをキャプチャ形式の名前にリネームした場合。結果はリンク数 1 の普通のソケットがその名前に
    // 安定して存在するだけで、ここで本物の孤児と区別できるものは何もなく、今後も区別できない。あらゆる
    // 同一性の信号がその攻撃者の手の届く範囲にあるからである（ディスク上のサーバー pid 記録は同一 uid で
    // 書き換え可能、応答するサーバー自体の形も同一 uid で偽装可能）。これは capture-tui のヘッダーが
    // 非目標と述べている能動的な同一 uid の境界（#9274）であり、この型検査が漏らす穴ではない: 型検査は
    // リネームを必要としないリダイレクトを塞ぎ、それが名前で探す掃除に塞げるすべてである。
    // 下の kill 後の再確認は、より狭い TOCTOU（検査時と使用時の競合）、つまりこの lstat と fork+exec 後の
    // tmux の connect() の間に差し替えが割り込んだ場合のためのもの。走査時点で既に行われたリネームは
    // 2 回の読み取りの間で何も変えないので、再確認がそれに反応しないのは設計上の意図で、見落としではない。
    let entryStat: Stats;
    try {
      entryStat = lstatSync(join(dir, name));
    } catch {
      continue;
    }
    if (
      entryStat.isSymbolicLink() ||
      !entryStat.isSocket() ||
      entryStat.nlink > 1
    ) {
      writeStderrLine(
        `note: not reaping ${name}: not a plain socket — kill-server ` +
          'would connect whatever this entry resolves to, which may be ' +
          'an unrelated server',
      );
      continue;
    }
    let alive = true;
    try {
      process.kill(Number(m[1]), 0);
    } catch (e) {
      // ESRCH = the pid is dead (the orphan signal). EPERM means the pid
      // is alive under another user. Both mean "leave it alone" here: the
      // socket named for it lives in this uid's mode-0700 tmux directory,
      // so a cross-user pid at that number is pid REUSE, not the launcher —
      // and reaping on that assumption would kill a server this sweep
      // cannot prove is ours. Anything else (an EINVAL, a host that
      // answers oddly) is likewise treated as alive: this sweep only ever
      // acts on a pid it positively knows is dead.
      //
      // 日本語
      // ESRCH = pid が死んでいる（孤児の印）。EPERM は pid が別ユーザーで生きていることを意味する。
      // どちらも、ここでは「手を出さない」。その名前のソケットはこの uid のモード 0700 の tmux ディレクトリに
      // あるので、その番号の別ユーザーの pid は起動プロセスではなく pid の再利用であり、その前提で回収すると
      // この掃除が自分のものと証明できないサーバーを kill してしまう。それ以外（EINVAL や、ホストの
      // 変わった応答）も同様に生きているとみなす。この掃除は死んでいると確実に分かった pid にしか作用しない。
      // 【補足】process.kill(pid, 0) はシグナルを送らず、プロセスの存在確認だけを行う Unix の慣用句。
      alive = (e as NodeJS.ErrnoException).code !== 'ESRCH';
    }
    if (alive) continue;
    // Same rules as capture-tui's own reap: unlink the socket ONLY when
    // the server is known dead — a kill that throws can leave it alive,
    // and an unlinked socket makes a live server unreachable forever — and
    // one retry before giving up: a transient client-spawn failure (EMFILE
    // after a long review's many spawns) is the named shape, and the
    // identical second attempt reaps what otherwise lives out the holder's
    // bounded three-hour window.
    // Resolved, never bare — the half the comment below used to claim from
    // capture-tui's control calls without carrying it. execvp honours the
    // empty-PATH-element → cwd rule, and `cleanup` runs with the reviewed
    // worktree as its cwd: on a host whose PATH has an empty element, a
    // `tmux` committed to the PR under review is what this kill executes,
    // with the reviewer's environment. Resolved HERE rather than at sweep
    // start so a host with no tmux and no orphans stays silent.
    //
    // 日本語
    // capture-tui 自身の回収と同じ規則: ソケットを unlink するのはサーバーが死んでいると分かっているときだけ
    // （例外を投げた kill はサーバーを生かしたままにしうるし、unlink されたソケットは生きたサーバーに
    // 永遠に到達できなくする）。諦める前に 1 回だけ再試行する: 一時的なクライアント起動の失敗
    // （長いレビューで多数のプロセスを起動した後の EMFILE）が想定される形で、同じ 2 回目の試行で回収
    // できなければ、保持側の上限 3 時間の期間を生き延びてしまう。
    // tmux のパスは常に解決済みのものを使い、素の名前は使わない（下のコメントがかつて capture-tui の
    // 制御呼び出しを根拠に主張しながら実際には持っていなかった半分）。execvp は PATH の空要素を
    // カレントディレクトリとして扱い、`cleanup` はレビュー対象のワークツリーを作業ディレクトリとして
    // 動く。PATH に空要素があるホストでは、レビュー中の PR にコミットされた `tmux` が、レビュアーの環境で
    // この kill として実行されてしまう。掃除の開始時ではなくここで解決するのは、tmux も孤児もない
    // ホストでは何も出力しないようにするため。
    const tmuxBin = resolveOnPath('tmux');
    if (tmuxBin === undefined) {
      failedAny = true;
      writeStderrLine(
        `note: could not reap orphaned capture server ${name}: tmux is not ` +
          'reachable at any absolute PATH element, and this sweep will not ' +
          'resolve it through the current directory',
      );
      continue;
    }
    let serverDead = false;
    let dirUnusable = false;
    for (let attempt = 0; attempt < 2 && !serverDead; attempt++) {
      // Same pause, same reason as capture-tui's own reap (whose comment
      // carries the probe): back-to-back, both attempts failed under fd
      // exhaustion in the same microsecond — the condition that makes the
      // CLIENT fail rather than the server — and the retry bought nothing.
      // Synchronous by necessity: this sweep is sync throughout.
      //
      // 日本語
      // capture-tui 自身の回収と同じ待機を同じ理由で入れる（根拠となるプローブはそちらのコメントにある）。
      // 間を空けずに実行すると、ファイル記述子枯渇の下で 2 回の試行が同じマイクロ秒に両方失敗した。これは
      // サーバーではなくクライアント側が失敗する条件で、再試行が何の役にも立たなかった。
      // この掃除は全体が同期処理なので、待機も同期である必要がある。
      // 【補足】Atomics.wait は SharedArrayBuffer 上で指定ミリ秒（ここでは 100ms）スレッドを同期的に停止させる。
      // Node.js で async を使わずに sleep する手段として使われている。
      if (attempt > 0) {
        try {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 100);
        } catch {
          // Blocking waits are disallowed on some hosts; the retry still
          // happens, just without the pause.
          //
          // 日本語
          // ブロッキング待機が禁止されているホストもある。その場合も
          // 待機なしで再試行は行う。
        }
      }
      try {
        execFileSync(tmuxBin, ['-L', name, 'kill-server'], {
          stdio: 'pipe',
          // The scan finds sockets under BOTH bases, but `-L` re-resolves
          // the socket directory from THIS process's environment — and tmux
          // does not fall back when the env base exists (it creates it).
          // The two sides then disagree: an orphan found under /tmp while a
          // stale profile-exported TMUX_TMPDIR points elsewhere answered
          // `error connecting to <env>/tmux-<uid>/<name>` and survived
          // (measured on 3.3a, with the same call succeeding under the base
          // it was found in). Kill it where it was FOUND — `dir` is
          // `<base>/tmux-<uid>`, so its parent is the base tmux wants.
          //
          // 日本語
          // 走査は「両方の」基点でソケットを見つけるが、`-L` はソケットディレクトリを「このプロセスの」環境から
          // 解決し直す。そして tmux は環境の基点が存在すれば代替を使わない（なければ作る）。結果として両者が
          // 食い違う: プロファイルで export された古い TMUX_TMPDIR が別の場所を指しているときに /tmp で見つけた
          // 孤児は、`error connecting to <env>/tmux-<uid>/<name>` と応答して生き残った（3.3a で実測。見つけた
          // 基点で同じ呼び出しをすると成功した）。見つけた「場所」で kill する。`dir` は `<base>/tmux-<uid>`
          // なので、その親が tmux に必要な基点である。
          env: { ...process.env, TMUX_TMPDIR: dirname(dir) },
          // Same belt as capture-tui's own control calls: a wedged server
          // must not hang the whole cleanup behind one socket — SIGKILL,
          // because a TERM-immune child blocks the sync call past any belt.
          //
          // 日本語
          // capture-tui 自身の制御呼び出しと同じ安全策: 応答しないサーバー 1 つのために cleanup 全体を
          // 止めてはならない。SIGTERM を無視する子プロセスは同期呼び出しをどんな時間制限より長く
          // 塞ぐので、SIGKILL を使う。
          timeout: 15_000,
          killSignal: 'SIGKILL',
        });
        serverDead = true;
      } catch (e) {
        const stderrText = String((e as { stderr?: unknown }).stderr ?? '');
        // Same rule as capture-tui's own reap: a client-side refusal
        // establishes nothing about the server, so it must not reach the
        // unlink below — a live orphan sits behind that socket, and
        // removing it makes the server unreachable forever while this
        // sweep reports "Reaped".
        //
        // 日本語
        // capture-tui 自身の回収と同じ規則: クライアント側の拒否はサーバーについて何も示さないので、
        // 下の unlink に進んではならない。そのソケットの背後には生きた孤児がいて、削除すると
        // この掃除が「Reaped」と報告する一方でサーバーには永遠に到達できなくなる。
        serverDead = isNothingToKill(stderrText);
        // ACCUMULATED, like capture-tui's own reap: the reassignment this
        // replaces let a second attempt that failed for another reason (an
        // EMFILE spawn failure, the 15s belt) reset the flag and drop the
        // note's one actionable parenthetical.
        //
        // 日本語
        // capture-tui 自身の回収と同様に「累積」する。以前の代入方式では、2 回目の試行が別の理由
        // （EMFILE による起動失敗、15 秒の時間制限）で失敗するとフラグがリセットされ、注記の中の
        // 唯一の対処可能な括弧書きが失われた。
        if (isSocketDirUnusable(stderrText)) dirUnusable = true;
      }
    }
    if (!serverDead) {
      failedAny = true;
      writeStderrLine(
        `note: could not reap orphaned capture server ${name}` +
          (dirUnusable
            ? ' (tmux refused before reaching the socket directory — its ' +
              'permissions or type, not the server)'
            : '') +
          ' ' +
          // WITH the base override: `-L` re-resolves the socket directory
          // from the invoking environment and does not fall back, so on
          // the very hosts where this note appears the bare command
          // resolves elsewhere and answers 'no server running' — reading
          // as "already gone" while the orphan runs out its window.
          // Shell-single-quoted, never JSON.stringify: a base carrying $
          // or a backtick expands at paste time and resolves the wrong
          // base — the same confusion this note exists to prevent.
          //
          // 日本語
          // 基点の上書き「付き」で示す: `-L` は呼び出した環境からソケットディレクトリを解決し直し、代替を
          // 使わないので、この注記が出るまさにそのホストでは、素のコマンドは別の場所を解決して
          // 「no server running」と応答する。それは「既に消えた」と読めるが、実際は孤児が期間を生き続ける。
          // JSON.stringify ではなくシェルの単一引用符でクォートする: $ やバッククォートを含む基点は
          // 貼り付け時に展開されて誤った基点を解決し、この注記が防ごうとしている混乱そのものを招く。
          `(TMUX_TMPDIR='${dirname(dir).replaceAll("'", "'\\''")}' ` +
          // The name is quoted for the same reason the base above it is, and
          // belt-and-braces on top of the anchored `orphanRe`: this line is
          // built to be PASTED, so anything reaching it that a shell would
          // read runs in the operator's cwd. The regex is the gate; this is
          // the second wall behind it.
          //
          // 日本語
          // 名前も上の基点と同じ理由でクォートする。アンカー付きの `orphanRe` に加えた二重の備え:
          // この行は「貼り付けて使う」ために作られているので、ここに届いたものでシェルが解釈するものは
          // 操作者のカレントディレクトリで実行される。正規表現が関門で、これはその後ろの第二の壁である。
          `tmux -L '${name.replaceAll("'", "'\\''")}' kill-server to reap it by hand)`,
      );
      continue;
    }
    // tmux re-resolves the entry at connect(), after the fork+exec, so a
    // racer can swap it between the guard's lstat and the kill — no
    // portable close exists on the connect itself. When the entry the
    // kill ran under is not the one the guard inspected, "Reaped" would
    // assert a certainty the sweep does not have; name the swap instead.
    //
    // 日本語
    // tmux は fork+exec の後の connect() で項目を解決し直すので、競合する者がガードの lstat と kill の間で
    // 項目を差し替えられる。connect そのものを塞ぐ移植性のある方法はない。kill が実行された項目が
    // ガードが検査したものと違う場合、「Reaped」はこの掃除が持っていない確信を主張することになるので、
    // 代わりに差し替えがあったことを示す。
    let entryChanged = false;
    try {
      const postKill = lstatSync(join(dir, name));
      entryChanged =
        postKill.ino !== entryStat.ino || postKill.mode !== entryStat.mode;
    } catch (e) {
      // Already GONE is the goal state, not a swap: tmux itself unlinks
      // the socket with the server it just killed ("does not always" —
      // it varies by version), and a host-wide sibling sweep can land
      // its rmSync between this kill and this re-check — the benign
      // remover this function's own hoisted-above-the-lease design
      // invites. A successful kill plus nothing at the path is the end
      // state achieved; folding ENOENT into entryChanged printed a
      // WARNING asserting "its socket was left in place" over a path
      // with nothing at all on it, withheld the Reaped line, and
      // suppressed the run's Nothing-to-clean claim for a host that was
      // clean (witnessed both directions). Every OTHER lstat failure —
      // EPERM on own-uid dirs is not one we know benign — keeps the
      // doubt.
      //
      // 日本語
      // 既に「消えている」のは目標の状態であって差し替えではない。tmux 自身が kill したサーバーと一緒に
      // ソケットを unlink する（「常にではない」。バージョンにより異なる）し、ホスト全体を対象とする
      // 兄弟の掃除の rmSync がこの kill と再確認の間に入ることもある。この関数自身がリースより前に
      // 移されている設計が招く、無害な削除者である。kill 成功かつパスに何もないのは達成された最終状態。
      // ENOENT を entryChanged に含めると、何もないパスについて「ソケットを残した」と主張する WARNING を出し、
      // Reaped 行を出さず、きれいなホストで「Nothing to clean」を抑止していた（両方向で確認済み）。
      // それ以外の lstat の失敗（自 uid のディレクトリでの EPERM は無害と分かっているものではない）は
      // 疑いを残す。
      entryChanged =
        (e as NodeJS.ErrnoException).code !== 'ENOENT' &&
        (e as NodeJS.ErrnoException).code !== 'ENOTDIR';
    }
    if (entryChanged) {
      // NEVER unlink here. The entry is no longer the plain socket the guard
      // inspected — a racer renamed something onto the name in the
      // connect→re-check window, and that something may be a live server
      // whose socket, once unlinked, is unreachable forever (no attach, no
      // `-L` control): the exact harm this function's own unlink rule
      // ("ONLY when the server is known dead") forbids. Leaving the entry is
      // self-healing — the next sweep re-examines it — so the WARNING stands
      // and the socket is left alone.
      //
      // 日本語
      // ここでは決して unlink しない。項目はもはやガードが検査した普通のソケットではない。connect から
      // 再確認までの間に競合する者が何かをその名前にリネームしており、それは生きたサーバーかもしれない。
      // そのソケットを unlink すると永遠に到達できなくなる（attach も `-L` での制御もできない）。これは
      // この関数自身の unlink の規則（「サーバーが死んでいると分かっているときだけ」）が禁じる害そのもの。
      // 項目を残せば自己回復する（次の掃除が再検査する）ので、WARNING を出してソケットはそのままにする。
      failedAny = true;
      writeStderrLine(
        `WARNING: ${name} changed between the type guard and the kill — ` +
          'the server killed may not be the orphan this sweep matched, so ' +
          'its socket was left in place; check your tmux servers',
      );
    } else {
      try {
        rmSync(join(dir, name), { force: true });
      } catch {
        // Litter is cosmetic; the server itself is already gone.
        // 残骸は見た目の問題にすぎず、サーバー自体は既に消えている。
      }
      writeStdoutLine(`Reaped orphaned capture server: ${name}`);
    }
    reapedAny = true;
  }
  return { reaped: reapedAny, failed: failedAny };
}

/**
 * The tripwire's closing guidance, shared by both platform halves — the
 * relay instruction is contract text SKILL.md tells the model to carry
 * verbatim, so it lives in one place (only the target noun differs).
 *
 * 日本語
 * 仕掛け線の締めくくりの案内文で、プラットフォームの両側で共有する。中継の指示は SKILL.md が
 * モデルにそのまま伝えるよう指示する契約上の文言なので、1 か所に置く（対象を表す名詞だけが異なる）。
 */
function bypassAuditFooter(me: string, target: 'PR' | 'MR'): string {
  return (
    `warning: The likely cause is benign — the user (from another terminal), ` +
    `another workflow, or a bot posting under the same account (${me}) produces ` +
    `exactly this shape. ` +
    `\`/review\` writes to the ${target} only through \`qwen review submit\`; a write ` +
    `here is a real bypass of that gate only if its content is this review's own ` +
    `output. Relay this warning verbatim in the terminal summary so a human can judge.`
  );
}

/**
 * One `a1 repo mr comment list` query, shape-checked. a1 signals command
 * failure by exit code (execFileSync throws), but it can also answer a
 * well-formed `a1.error/v1` error OBJECT with exit 0 (a backend auth
 * failure or a client timeout — measured) — returning that silently would
 * read exactly like a clean window, so it throws instead, surfacing the
 * error object's `message` when it carries one (the difference between
 * "auth outage" and "schema drift" for the paged human).
 *
 * 日本語
 * `a1 repo mr comment list` の問い合わせ 1 回分（形式の検査付き）。a1 はコマンドの失敗を終了コードで
 * 示す（execFileSync が例外を投げる）が、終了コード 0 のまま整形された `a1.error/v1` のエラー
 * オブジェクトを返すこともある（バックエンドの認証失敗やクライアントのタイムアウト。実測）。
 * それを黙って返すと問題のない期間とまったく同じに見えるので、代わりに例外を投げる。エラーオブジェクトに
 * `message` があればそれを示す（呼び出された人間にとって「認証障害」と「スキーマの変化」の違いになる）。
 */
function a1CommentList(...flags: string[]): RawAoneComment[] {
  const out = a1Json<unknown>('repo', 'mr', 'comment', 'list', ...flags);
  if (!Array.isArray(out)) {
    const cause = (out as { message?: unknown } | null)?.message;
    throw new Error(
      'a1 mr comment list returned an unexpected shape' +
        (typeof cause === 'string' && cause.trim() !== ''
          ? `: ${cause.trim()}`
          : ''),
    );
  }
  return out as RawAoneComment[];
}

/**
 * The Aone half of the tripwire (design D8: `cleanup`'s bypass audit maps
 * to `comment list` filtered by the authenticated account within the audit
 * window). Lists the MR's comments through a1 and flags every one the
 * account created — or edited — inside the window that the submit receipt
 * does not vouch for. Coverage stops at the comment channel: `a1 repo mr
 * approve` and `a1 repo mr edit` are banned by Step 7's write ban but
 * invisible here — the recorded a1 surface exposes no listing an audit
 * could query for them (disclosed residual, design doc #9617). Throws on
 * any failure; the caller names the skip, so a skipped audit is never
 * mistaken for a clean one (same contract as the gh half).
 *
 * 日本語
 * 仕掛け線の Aone 側（設計 D8: `cleanup` の迂回監査は、認証済みアカウントと監査期間で絞った
 * `comment list` に対応する）。a1 で MR のコメントを一覧し、そのアカウントが期間内に作成（または編集）
 * したもののうち、submit の受領記録が保証しないものをすべて報告する。対象はコメントの経路まで:
 * `a1 repo mr approve` と `a1 repo mr edit` はステップ 7 の書き込み禁止の対象だが、ここからは見えない。
 * 記録済みの a1 の機能には、監査が問い合わせられるそれらの一覧がないため（設計書 #9617 で明示された
 * 残存リスク）。失敗時は必ず例外を投げ、呼び出し元が省略理由を示すので、監査の省略が問題なしと
 * 取り違えられることはない（gh 側と同じ約束）。
 */
function auditAoneMrWrites(target: string, window: AuditWindow): void {
  // The same boundary the gh half applies, in epoch milliseconds: Aone
  // timestamps carry a numeric utc offset, so the window comparison is
  // numeric (see findUnsanctionedAoneComments).
  //
  // 日本語
  // gh 側と同じ境界をエポックミリ秒で表したもの。Aone の時刻は数値の UTC オフセットを持つので、
  // 期間の比較は数値で行う（findUnsanctionedAoneComments 参照）。
  const boundaryMs = Date.parse(window.auditSince) - CLOCK_SKEW_MS;
  // The DEFAULT list excludes RESOLVED comments (measured: the MR's
  // `comments` minus `closedComments` is exactly what it returns), so a
  // bypass posted-then-resolved inside the window would hide there. The
  // `--resolved` query returns the resolved ROOT INLINE comments — union
  // the two, dedupe by id. Resolved replies stay invisible: a1 exposes no
  // listing that includes them (disclosed residual, design doc #9617).
  // Both queries are one UNPAGED `comment list` each: a1 documents no
  // page-size guarantee, so if a cap exists, comments past it stay
  // invisible too (disclosed residual, design doc #9617).
  //
  // 日本語
  // 既定の一覧は「解決済み」コメントを含まない（実測: MR の `comments` から `closedComments` を
  // 引いたものがちょうど返る）ので、期間内に投稿して解決した迂回はそこに隠れてしまう。`--resolved` の
  // 問い合わせは解決済みのルートの行内コメントを返すので、両者の和集合を取り ID で重複を除く。解決済みの
  // 返信は見えないまま: a1 にはそれを含む一覧がない（設計書 #9617 で明示された残存リスク）。
  // どちらの問い合わせもページ分割なしの `comment list` 1 回。a1 は 1 ページの件数を保証していないので、
  // 上限があれば、それを超えたコメントも見えない（設計書 #9617 で明示された残存リスク）。
  const listed = a1CommentList(
    '--mr',
    window.prNumber,
    '--repo',
    window.ownerRepo,
  );
  const resolved = a1CommentList(
    '--mr',
    window.prNumber,
    '--repo',
    window.ownerRepo,
    '--resolved',
  );
  const byId = new Map<number, RawAoneComment>();
  for (const c of [...listed, ...resolved]) {
    if (typeof c.id === 'number' && !byId.has(c.id)) byId.set(c.id, c);
  }
  // The common case; skipping whoami here saves an a1 call on every clean
  // cleanup — the same fast path the gh half applies to currentUser().
  //
  // 日本語
  // よくあるケース。ここで whoami を省くと、問題のない cleanup のたびに a1 の呼び出しを 1 回節約できる。
  // gh 側が currentUser() に適用しているのと同じ高速経路。
  if (byId.size === 0) return;
  const me = aoneWhoamiAccount();
  const { posted, edited } = findUnsanctionedAoneComments(
    [...byId.values()],
    me,
    boundaryMs,
    readAoneSubmitReceipt(target),
  );
  const total = posted.length + edited.length;
  if (total === 0) return;
  writeStdoutLine(
    `warning: ${total} comment(s) by the reviewing account on ` +
      `${window.ownerRepo} MR ${window.prNumber} during this review window were not made by ` +
      `\`qwen review submit\` — the only sanctioned write in /review:`,
  );
  // The path is an MR-author-controlled filename reaching a terminal —
  // flatten it the way every other reviewer-facing path rendering does
  // (a legal git filename can carry control sequences).
  //
  // 日本語
  // パスは MR の作成者が制御できるファイル名で、端末に表示される。レビュアー向けに
  // パスを表示する他のすべての箇所と同じく無害化する（正当な git のファイル名でも制御シーケンスを含みうる）。
  const where = (c: RawAoneComment): string =>
    typeof c.path === 'string' && c.path !== ''
      ? ` on ${inertPath(c.path)}${typeof c.line === 'number' ? `:${c.line}` : ''}`
      : '';
  for (const c of posted) {
    writeStdoutLine(
      `warning:   posted comment ${c.id} at ${c.createdAt}${where(c)}`,
    );
  }
  for (const c of edited) {
    writeStdoutLine(
      `warning:   edited comment ${c.id} at ${c.updatedAt}${where(c)}`,
    );
  }
  writeStdoutLine(bypassAuditFooter(me, 'MR'));
}

/**
 * Every scratch worktree standing beside `worktree`, in name order.
 *
 * A verifier's scratch tree is named for the shard that owns it, so the sweeper
 * cannot reconstruct the names — it recognises the family instead. Reading the
 * directory rather than trusting a pattern is deliberate: these are paths this
 * function is about to delete, and a real directory entry that starts with the
 * review's own `<worktree>-scratch-` prefix is a much narrower thing than any
 * string that matches a glob.
 *
 * 日本語
 * `worktree` の隣にあるすべてのスクラッチ（作業用）ワークツリーを名前順で返す。
 * 検証者のスクラッチツリーはそれを所有するシャード（shard）の名前で命名されるので、掃除側は名前を
 * 再構成できず、代わりにその系統を認識する。パターンを信用せずディレクトリを実際に読むのは意図的:
 * これらはこの関数がこれから削除するパスであり、レビュー自身の `<worktree>-scratch-` 接頭辞で始まる
 * 実在のディレクトリ項目は、glob に一致する任意の文字列よりはるかに限定されたものだからである。
 */
function scratchWorktreesOf(
  worktree: string,
  stopAt: string,
): {
  paths: string[];
  failed: boolean;
} {
  const prefix = scratchWorktreePrefix(worktree);
  // Anchored at the captured root, never at the live cwd: `resolve(worktree)`
  // against the process cwd and `redirectedAncestor`'s default stop both read
  // it, and a cwd deleted mid-run threw uv_cwd out of the sweep here — past
  // the entry guard that exists to catch exactly that.
  //
  // 日本語
  // 基準は実行時のカレントディレクトリではなく、取得済みのルートに固定する。process の cwd に対する
  // `resolve(worktree)` も `redirectedAncestor` の既定の停止点も cwd を読むので、実行中に cwd が
  // 削除されると uv_cwd の例外がこの掃除から飛び出していた。まさにそれを捕まえるための入口のガードを
  // すり抜けて。
  const parent = dirname(resolve(stopAt, worktree));
  let entries: string[];
  try {
    entries = readdirSync(parent);
  } catch (err) {
    // ENOENT is the ordinary case: a review whose worktree was never created,
    // or one already cleaned. Anything else means the sweep did not happen —
    // and a silent skip leaks a full checkout per shard while stdout goes on to
    // announce "Nothing to clean", so it is disclosed the way the side-file
    // sweep below discloses its own read failures.
    //
    // 日本語
    // ENOENT は普通のケース: ワークツリーが作られなかったレビューか、既に片付け済みのもの。それ以外は
    // 掃除が行われなかったことを意味する。黙って飛ばすとシャードごとに完全なチェックアウトが残ったまま
    // stdout が「Nothing to clean」と告げることになるので、下の付随ファイルの掃除が読み取り失敗を
    // 開示するのと同じ方法で開示する。
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      writeStderrLine(
        `Failed to read ${parent} for scratch worktrees: ${(err as Error).message}`,
      );
      // Not merely disclosed: the caller must not go on to announce "Nothing to
      // clean" and clear the lease while N full checkouts stand unswept.
      //
      // 日本語
      // 開示するだけでなく、N 個の完全なチェックアウトが掃除されずに残っている間、呼び出し元が
      // 「Nothing to clean」と告げてリースを解放してはならない。
      return { paths: [], failed: true };
    }
    return { paths: [], failed: false };
  }
  // The LEAF checks below cannot see an ancestor: a symlink at `.qwen/tmp`
  // resolves for every path built under it, so the whole sweep — the `existsSync`
  // probes, `git worktree remove`, `releaseWorktree`'s recursive `rmSync` —
  // would run inside wherever that link points. Refusing the whole family is the
  // only answer that scopes: one entry cannot be trusted more than its parent.
  //
  // 日本語
  // 下の「末端」の検査は祖先を見られない。`.qwen/tmp` にシンボリックリンクがあると、その下に作る
  // すべてのパスがリンク先に解決されるので、掃除全体（`existsSync` の確認、`git worktree remove`、
  // `releaseWorktree` の再帰的な `rmSync`）がリンクの指す先で実行されてしまう。範囲を限定できる答えは
  // 系統全体を拒否することだけ: 1 つの項目をその親より信用することはできない。
  if (redirectedAncestor(parent, stopAt) !== null) {
    return { paths: [], failed: true };
  }
  return {
    paths: entries
      .map((name) => join(parent, name))
      .filter((path) => path.startsWith(prefix))
      .sort(),
    failed: false,
  };
}

/**
 * Clear registrations whose worktree directory is gone. A no-op when none are.
 * Returns why git could not be run at all, or null when it ran.
 *
 * `releaseWorktree` runs this after its own unlink and says why: a
 * registration whose tree once stood at a path wedges the next
 * `git worktree add` there with `already exists`, and holds its branch checked
 * out against `branch -D`. Best-effort like every other step on the cleanup
 * path — a prune that fails must not mask the error that got us here.
 *
 * 日本語
 * ワークツリーのディレクトリが消えた登録を解除する。該当がなければ何もしない。
 * git をまったく実行できなかった理由を返し、実行できたら null を返す。
 *
 * `releaseWorktree` は自身の unlink の後にこれを実行し、その理由を述べている: かつてツリーがあった
 * パスの登録は、そこへの次の `git worktree add` を `already exists` で詰まらせ、ブランチを
 * チェックアウト中のままにして `branch -D` を妨げる。cleanup の経路の他の手順と同様にベストエフォート:
 * 失敗した prune が、ここに至った元のエラーを覆い隠してはならない。
 */
function pruneWorktrees(): string | null {
  // Through `lib/git`'s wrapper, not a direct spawn: `worktree prune` finds its
  // repository from `process.cwd()`, and a launch directory inside a review
  // temp dir is one the reviewed code can point elsewhere — a `core.hooksPath`
  // in the plant's config then runs on the host. The sweep this exists to
  // provide is not what the gate costs: measured from a poisoned launch
  // directory, an ungated prune clears the PLANT's registrations and leaves the
  // real stale one standing, so it was never sweeping the repository the
  // registration belongs to. `rmSync` — the half that does clear the path — is
  // not a git call and still runs. A genuine prune failure stays swallowed —
  // it must not mask the error that got us here — but a refusal is the one
  // cause a user can act on, and `gitOpt` answered null for both.
  //
  // 日本語
  // 直接 spawn するのではなく `lib/git` のラッパーを通す: `worktree prune` は `process.cwd()` から
  // リポジトリを見つけ、レビューの一時ディレクトリ内の起動ディレクトリは、レビュー対象のコードが別の場所を
  // 指させられるものである。仕込まれた設定の `core.hooksPath` がホスト上で実行されてしまう。このゲートの
  // 代償として失うものは、この関数が提供すべき掃除ではない: 汚染された起動ディレクトリから実測すると、
  // ゲートのない prune は「仕込まれた側」の登録を消し、本物の古い登録は残したままだった。つまり登録が
  // 属するリポジトリを掃除してはいなかった。実際にパスを消すもう半分の `rmSync` は git の呼び出しでは
  // ないので、引き続き実行される。本当の prune の失敗は握りつぶしたまま（元のエラーを覆い隠さないため）だが、
  // 拒否（refusal）はユーザーが対処できる唯一の原因であり、`gitOpt` はどちらにも null を返していた。
  const probe = gitProbe('worktree', 'prune');
  if (probe.refusal !== null) return probe.refusal;
  // `{out: null, status: null, refusal: null}` is the probe's third shape:
  // git could not be run AT ALL (a spawn failure, the timeout kill, a deleted
  // cwd), so the prune did not happen and the registration outlives the link
  // — while the caller above announced "Removed ... link" and released the
  // lease, and the next `worktree add` met "missing but already registered"
  // with nobody told why. Only a genuine non-zero exit stays swallowed.
  //
  // 日本語
  // `{out: null, status: null, refusal: null}` はプローブの 3 つ目の形: git をまったく実行できなかった
  // （spawn の失敗、タイムアウトによる kill、削除された cwd）。prune は行われず、登録はリンクより長く残る。
  // その一方で上の呼び出し元は「Removed ... link」と告げてリースを解放し、次の `worktree add` は
  // 「missing but already registered」に当たり、理由は誰にも知らされなかった。握りつぶすのは
  // 本当のゼロ以外の終了コードだけにする。
  if (probe.status === null) {
    return 'git could not be run at all (a spawn failure or the timeout kill)';
  }
  return null;
}

// 【補足】cleanup の本体。戻り値は void で、結果は stdout/stderr の行と process.exitCode（危険な状態で
// 中止したときに 1）で伝える。stdout はスクリプトやモデルが読む「事実」、stderr は失敗や注記という
// 使い分けで、両者が矛盾しないよう removedAny / failedAny / failedDestruction の 3 つのフラグで集計する。
export function runCleanup(target: string): void {
  // --- Orphaned capture servers (capture-tui) ---------------------------
  // Host-wide and target-agnostic, run BEFORE the lease gate: a SIGKILL'd
  // or OOM'd harness — the shape this sweep exists for — leaves BOTH the
  // orphan and a lease held by the dead session, and the lease check is
  // session-id only, so a gated sweep skipped on exactly the cleanup calls
  // meant to reclaim the orphan and it lived out its bounded three hours
  // (probe-reproduced). The sweep only touches servers whose launcher pid
  // is dead — never a leased worktree — so hoisting it takes nothing from
  // the lease holder. Its reaps stay off removedAny: they are not
  // target-scoped facts, and a `cleanup pr-N` that found nothing of
  // pr-N's still answers "Nothing to clean" for pr-N beside the
  // host-wide "Reaped" line. Its failures DO still suppress that claim —
  // stderr saying "could not reap" next to stdout's "nothing to clean" is
  // the two streams contradicting each other, and stdout is the one a
  // script reads — but never gate the target-scoped lease release, which
  // keys on failedDestruction alone. It precedes the temp-dir refusal below
  // for that same reason: the sockets it reaps live under tmux's own socket
  // directory, never under REVIEW_TMP_DIR, so a redirected temp dir says
  // nothing about them — and a refusal there must not strand an orphan for
  // the whole of its bounded window.
  //
  // 日本語
  // --- 孤児化したキャプチャサーバー（capture-tui）---
  // ホスト全体が対象で対象名に依存せず、リースのゲート「より前」に実行する。SIGKILL や OOM で落ちた
  // ハーネス（この掃除が存在する理由の形）は、孤児と、死んだセッションが保持するリースの「両方」を残す。
  // リースの確認はセッション ID のみなので、ゲートの後に置くと孤児を回収するための cleanup 呼び出しで
  // まさに掃除が省略され、孤児は上限の 3 時間を生き延びた（プローブで再現）。この掃除は起動 pid が
  // 死んだサーバーにしか触れず、リース中のワークツリーには決して触れないので、前に移してもリース保持者から
  // 何も奪わない。回収結果は removedAny に含めない: 対象単位の事実ではなく、pr-N の物が何もなかった
  // `cleanup pr-N` は、ホスト全体の「Reaped」行と並んで pr-N について「Nothing to clean」と答える。
  // 一方、失敗はその表示を抑止する。stderr の「could not reap」と stdout の「nothing to clean」が並ぶのは
  // 2 つの出力の矛盾で、スクリプトが読むのは stdout だから。ただし対象単位のリース解放はゲートしない
  // （それは failedDestruction だけで決まる）。同じ理由で、下の一時ディレクトリの拒否より前に置く: 回収する
  // ソケットは tmux 自身のソケットディレクトリにあり REVIEW_TMP_DIR 配下ではないので、一時ディレクトリが
  // リダイレクトされていてもそれらについては何も分からない。そこで拒否しても孤児を期間いっぱい
  // 放置してはならない。
  const { failed: sweepFailed } = reapOrphanedCaptureServers();

  // A bare `pr` target's sweep prefix (`qwen-review-pr-`) is a strict prefix
  // of EVERY PR family, and the lease guard lives inside the `pr-<n>` branch
  // below — which a bare `pr` never enters — so one `cleanup pr` deleted
  // every PR round's artifacts at once, unguarded (R20-4 follow-up: a
  // repo-root file literally named `pr` derives exactly this token). Refused
  // outright: no target legitimately owns that family prefix.
  //
  // 日本語
  // 素の `pr` を対象にすると、掃除の接頭辞（`qwen-review-pr-`）はすべての PR 系統の厳密な接頭辞になる。
  // しかもリースのガードは下の `pr-<n>` 分岐の中にあり、素の `pr` はそこに入らない。そのため
  // `cleanup pr` 1 回で、すべての PR ラウンドの成果物がガードなしで一度に削除されていた（R20-4 の続き:
  // リポジトリ直下に文字どおり `pr` という名前のファイルがあると、まさにこのトークンが導かれる）。
  // そのような接頭辞を正当に所有する対象はないので、最初から拒否する。
  if (safeTarget(target) === 'pr') {
    writeStderrLine(
      `Refusing to clean target "pr": its sweep prefix would match every ` +
        `PR review's artifacts (qwen-review-pr-<n>-*), and PR leases are ` +
        `checked per-number. For a file review of a path named "pr", remove ` +
        `only the plan you wrote and its -prompts directory.`,
    );
    process.exitCode = 1;
    return;
  }
  // Capture the root once, at entry, and hand it to the walks below as an
  // explicit stopAt: `redirectedAncestor`'s default stop reads process.cwd()
  // in the CALLER's frame — outside the walk's own try — and REVIEW_TMP_DIR
  // is a relative spelling, so a launch directory deleted out from under the
  // process (an operator `rm -rf` mid-review, the nested geometry) threw
  // uv_cwd out of this best-effort sweep before any degradation could run.
  // With no live cwd the relative root cannot be resolved at all, so degrade
  // with an explanation rather than sweeping.
  //
  // 日本語
  // 入口でルートを一度だけ取得し、明示的な stopAt として下の走査に渡す。`redirectedAncestor` の既定の
  // 停止点は「呼び出し元の」フレームで、つまり走査自身の try の外で process.cwd() を読み、しかも
  // REVIEW_TMP_DIR は相対表記である。そのため起動ディレクトリがプロセスの下から削除されると（レビュー中の
  // 操作者の `rm -rf`、入れ子の配置）、劣化処理が動く前に uv_cwd の例外がこのベストエフォートの掃除から
  // 飛び出していた。有効な cwd がなければ相対ルートはまったく解決できないので、掃除せずに説明を出して
  // 処理を縮退させる。
  let repositoryRoot: string;
  try {
    repositoryRoot = process.cwd();
  } catch (err) {
    writeStderrLine(
      `Refusing to clean: the working directory no longer exists ` +
        `(${(err as Error).message}), and ${REVIEW_TMP_DIR} is resolved ` +
        `against it. Re-run from a live directory.`,
    );
    process.exitCode = 1;
    return;
  }
  // Before anything is deleted: the whole temp dir hangs off one path, and a
  // symlink anywhere above it redirects EVERY sweep below — the scratch family,
  // the base-tree lock, the side files. The scratch sweep alone used to answer
  // this, which announced the hazard and then kept deleting under it.
  //
  // 日本語
  // 何かを削除する前に: 一時ディレクトリ全体は 1 つのパスにぶら下がっており、その上のどこかにある
  // シンボリックリンクは下のすべての掃除（スクラッチの系統、ベースツリーのロック、付随ファイル）を
  // リダイレクトする。以前はスクラッチの掃除だけがこれに対処しており、危険を告げた後もその下で削除を続けていた。
  const redirected = redirectedAncestor(REVIEW_TMP_DIR, repositoryRoot);
  if (redirected !== null) {
    writeStderrLine(
      `Refusing to clean: ${redirected} is a symlink, so every delete under ` +
        `${REVIEW_TMP_DIR} would land wherever it points. Remove the link by ` +
        'hand, then re-run.',
    );
    process.exitCode = 1;
    return;
  }
  let removedAny = false;
  // Tracked separately from `removedAny`, because a failure is neither. Without
  // it, a run that could not delete something goes on to announce "Nothing to
  // clean" on stdout while stderr says it failed to remove a thing that is very
  // much still there — the two streams contradicting each other, and the stdout
  // half being the one a script reads.
  //
  // 日本語
  // `removedAny` とは別に追跡する。失敗はどちらでもないから。これがないと、何かを削除できなかった実行が
  // stdout で「Nothing to clean」と告げる一方、stderr はまだ確かに残っているものの削除に失敗したと言う。
  // 2 つの出力が矛盾し、しかもスクリプトが読むのは stdout 側である。
  let failedAny = false;
  // The lease guards the worktree and branch, so it releases once THOSE steps
  // are done: a side file that will not delete (EACCES on a read-only entry,
  // a Windows file handle) must not keep the lock held — a leftover lease
  // refuses every later fetch-pr of this PR and skips every later cleanup,
  // and nothing sweeps a finished session's lease automatically.
  //
  // 日本語
  // リースはワークツリーとブランチを守るので、「それらの」手順が終わった時点で解放する。削除できない
  // 付随ファイル（読み取り専用の項目での EACCES、Windows のファイルハンドル）がロックを保持させては
  // ならない。残ったリースはこの PR の以後の fetch-pr をすべて拒否し、以後の cleanup をすべて省略させ、
  // 終了したセッションのリースを自動で掃除するものは何もない。
  let failedDestruction = false;

  // --- Worktree + branch (only for PR targets) -------------------------
  // --- ワークツリーとブランチ（PR が対象の場合のみ）---
  const prMatch = /^pr-(\d+)$/.exec(target);
  if (prMatch) {
    const prNumber = prMatch[1];

    // The lease is also a lock (#9205). The worktree path, the side files,
    // and the fetch report carrying the audit window are all fixed per PR
    // number, so cleaning while ANOTHER session reviews the same PR deletes
    // its worktree, diff, and plan mid-run — and audits ITS window against
    // receipts it never wrote. Skip the whole target: worktree, siblings,
    // branch, side files, audit, and the lease itself all belong to the
    // holder until its own cleanup releases them.
    //
    // 日本語
    // リースはロックも兼ねる（#9205）。ワークツリーのパス、付随ファイル、監査期間を運ぶ fetch レポートは
    // どれも PR 番号ごとに固定なので、「別の」セッションが同じ PR をレビュー中に掃除すると、そのワークツリー・
    // 差分・計画を実行中に削除し、さらにその期間を自分が書いていない受領記録で監査してしまう。対象全体を
    // 省略する: ワークツリー、兄弟ツリー、ブランチ、付随ファイル、監査、リース自体のすべてが、保持者自身の
    // cleanup が解放するまで保持者のものである。
    const holder = readReviewWorktreeLeaseAt(repositoryRoot, target);
    if (holder && reviewLeaseHeldByAnotherSession(holder.lease)) {
      writeStdoutLine(
        `note: skipped cleanup for "${target}" — another review session ` +
          `(session ${holder.lease.sessionId}) still holds the worktree lease at ` +
          `${holder.path}. Its own cleanup ` +
          `releases the lease when it finishes; if that session is gone, ` +
          `delete the lease file and re-run to force cleanup.`,
      );
      return;
    }

    // Before the sweep below deletes the fetch report (the audit window's
    // carrier), check the PR for writes that bypassed `qwen review submit`.
    //
    // 日本語
    // 下の掃除が fetch レポート（監査期間の運び手）を削除する前に、`qwen review submit` を迂回した
    // 書き込みがないか PR を確認する。
    auditPrWrites(target, prNumber);

    // The audit is network-bound (seconds) — and the ancestor gate at the top
    // of this function ran BEFORE it. A link that appears at any component of
    // the temp path during that window redirects every delete below it, so the
    // same refusal is re-taken here rather than assumed to still hold.
    //
    // 日本語
    // 監査はネットワーク待ちで数秒かかり、この関数の冒頭の祖先ゲートはその「前」に実行された。その間に
    // 一時パスのいずれかの構成要素にリンクが現れると、その下のすべての削除がリダイレクトされるので、
    // まだ成り立つと仮定せずここで同じ拒否を再度行う。
    const redirectedAfterAudit = redirectedAncestor(
      REVIEW_TMP_DIR,
      repositoryRoot,
    );
    if (redirectedAfterAudit !== null) {
      writeStderrLine(
        `Refusing to clean: ${redirectedAfterAudit} became a symlink during ` +
          `the write audit, so every delete under ${REVIEW_TMP_DIR} would ` +
          'land wherever it points. Remove the link by hand, then re-run.',
      );
      process.exitCode = 1;
      return;
    }

    // A lease can appear during the same window (a review that started after
    // the gate above read none). Re-check before destroying anything and take
    // the same skip path (#9205).
    //
    // 日本語
    // 同じ期間中にリースが現れることもある（上のゲートが何も読まなかった後に始まったレビュー）。
    // 何かを破棄する前に再確認し、同じ省略経路を取る（#9205）。
    const holderAfterAudit = readReviewWorktreeLease(repositoryRoot, target);
    if (reviewLeaseHeldByAnotherSession(holderAfterAudit)) {
      writeStdoutLine(
        `note: skipped cleanup for "${target}" — a review session ` +
          `(session ${holderAfterAudit.sessionId}) acquired the lease ` +
          `during the audit; its own cleanup releases it.`,
      );
      return;
    }

    // Report what actually happened, in both directions. Announcing "Removed …"
    // off a path that is still on disk is a lie; saying nothing at all when we
    // could not remove it leaves a leftover that will wedge the next run's
    // `git worktree add` with nobody told why. Both have been shipped here.
    //
    // 日本語
    // 実際に起きたことを、両方向で報告する。まだディスク上にあるパスについて「Removed …」と告げるのは
    // 嘘であり、削除できなかったときに何も言わないと、残骸が次の実行の `git worktree add` を理由も
    // 知らされないまま詰まらせる。どちらも過去にここで実際に出荷されてしまった。
    const report = (label: string, path: string) => {
      // A symlink at ANY family path must never reach `releaseWorktree`: its
      // `existsSync` follows a LIVE link, and `git worktree remove --force`
      // resolves it — together they delete whichever registered worktree the
      // link points at (the user's own, another review's live tree) while
      // reporting this path as swept, measured against the real function. A
      // DANGLING link is invisible to it for the opposite reason (`existsSync`
      // reports "never existed"), survives, and wedges the next review's
      // `worktree add` with `already exists`. `lstatSync` sees the link
      // itself, and `rmSync` unlinks it rather than following it — the same
      // reasoning `discardWorktree` documents for its own leftovers.
      //
      // 日本語
      // 系統のどのパスであれ、シンボリックリンクを `releaseWorktree` に渡してはならない: その `existsSync` は
      // 「生きた」リンクを辿り、`git worktree remove --force` はそれを解決する。合わせると、リンクが指す
      // 登録済みワークツリー（ユーザー自身のもの、別のレビューの稼働中のツリー）を削除しつつ、このパスを
      // 掃除済みと報告する（実際の関数で実測）。「壊れた」リンクは逆の理由で見えず（`existsSync` は
      // 「存在しなかった」と報告する）、残って次のレビューの `worktree add` を `already exists` で詰まらせる。
      // `lstatSync` はリンク自体を見て、`rmSync` はリンクを辿らずに unlink する。`discardWorktree` が
      // 自身の残骸について述べているのと同じ理屈。
      let symlink = false;
      try {
        symlink = lstatSync(path).isSymbolicLink();
      } catch {
        // Absent, or gone between the two calls: `releaseWorktree` answers
        // both.
        //
        // 日本語
        // 存在しない、または 2 回の呼び出しの間に消えた:
        // どちらも `releaseWorktree` が処理する。
      }
      if (symlink) {
        try {
          rmSync(path, { force: true });
          // The registration outlives the link. `releaseWorktree` prunes after
          // its own unlink for this exact reason — "a registration whose tree
          // once stood at this path must not wedge the next `worktree add` or
          // hold the branch checked out" — and this branch returns before ever
          // reaching it, so the family paths were unlinked and reported swept
          // while their admin entries stayed behind. It is the only prune in
          // this function, and a no-op when nothing is stale.
          //
          // 日本語
          // 登録はリンクより長く残る。`releaseWorktree` は自身の unlink の後でまさにこの理由で prune する
          // （「かつてこのパスにツリーがあった登録が、次の `worktree add` を詰まらせたり、ブランチを
          // チェックアウト中のままにしてはならない」）。この分岐はそこに到達する前に return するので、
          // 系統のパスは unlink されて掃除済みと報告されながら、管理エントリは残ったままだった。
          // これはこの関数内で唯一の prune で、古いものがなければ何もしない。
          const refusal = pruneWorktrees();
          writeStdoutLine(`Removed ${label} link: ${path}`);
          removedAny = true;
          if (refusal !== null) {
            // The link IS gone, so the announcement above is true — but the
            // registration it left behind is not, and a prune git never ran is
            // not the swallowed best-effort case this function documents.
            //
            // 日本語
            // リンクは確かに消えたので上の告知は正しい。しかし残された登録は消えておらず、git が実行すら
            // されなかった prune は、この関数が述べる「握りつぶしてよいベストエフォート」のケースではない。
            writeStderrLine(
              `Failed to prune after removing ${label} link ${path}: git ` +
                `could not run from this directory — ${refusal}`,
            );
            failedAny = true;
            failedDestruction = true;
          }
        } catch (err) {
          // `force` suppresses ENOENT, not EACCES/EBUSY — and a link left at a
          // family path still wedges the next review's `worktree add`, which is
          // the same "something that should be gone is still there" the three
          // sibling branches hold the lease for.
          //
          // 日本語
          // `force` が抑止するのは ENOENT で、EACCES や EBUSY ではない。系統のパスに残ったリンクは次の
          // レビューの `worktree add` を詰まらせる。これは 3 つの兄弟分岐がリースを保持する理由である
          // 「消えるべきものがまだ残っている」と同じ状況。
          failedDestruction = true;
          writeStderrLine(
            `Failed to remove ${label} link ${path}: ${(err as Error).message}`,
          );
          failedAny = true;
        }
        return;
      }
      const { existed, freed, reason } = releaseWorktree(path);
      if (freed) {
        writeStdoutLine(`Removed ${label}: ${path}`);
        removedAny = true;
      } else if (existed) {
        writeStderrLine(`Failed to remove ${label} ${path}: ${reason}`);
        failedAny = true;
        failedDestruction = true;
      }
    };

    const wt = worktreePath(prNumber);
    // Prunes a registration left behind by a hand-deleted directory, which is
    // also what unblocks the `git branch -D` below.
    //
    // 日本語
    // 手動で削除されたディレクトリが残した登録を prune する。
    // これが下の `git branch -D` を可能にするものでもある。
    report('worktree', wt);

    // The test-efficacy probe runs in a disposable sibling worktree and removes
    // it itself; sweep one a crashed probe left behind so it does not block the
    // next run's `git worktree add` (see #6832 / test-efficacy.ts). Shares the
    // path helper with the probe so the suffix cannot drift between the two.
    //
    // 日本語
    // テスト有効性のプローブは使い捨ての兄弟ワークツリーで実行され、自分で削除する。クラッシュした
    // プローブが残したものを掃除し、次の実行の `git worktree add` を妨げないようにする
    // （#6832 / test-efficacy.ts 参照）。プローブとパスのヘルパーを共有し、接尾辞が両者で食い違わないようにする。
    report('probe worktree', probeWorktreePath(wt));

    // The A/B base tree is the same story: `base-tree` leaves it standing for
    // the rest of the review (a verifier may run against it at any point, and a
    // base that failed to build is kept deliberately, as evidence), so this is
    // its only removal — not just a crash sweep. Same shared path helper, same
    // reason: the suffix must not drift between creator and sweeper.
    //
    // 日本語
    // A/B 比較のベースツリーも同じ事情: `base-tree` はレビューの残りの間それを残しておく（検証者がいつでも
    // それに対して実行しうるし、ビルドに失敗したベースは証拠として意図的に保持される）ので、ここが唯一の
    // 削除箇所であり、単なるクラッシュ後の掃除ではない。同じ共有パスヘルパー、同じ理由: 接尾辞が
    // 作成側と掃除側で食い違ってはならない。
    report('base worktree', baseWorktreePath(wt));

    // The Step 4 verifiers' scratch trees (#9207). One per verifier shard, and
    // the count is not knowable here — the label half is the shard's record key
    // — so this is the one sibling family swept by PREFIX rather than by name.
    // Listing the parent directory is what makes that safe: a glob over
    // `<wt>-scratch-*` is matched against real entries, never expanded into a
    // path that does not exist, and nothing outside the review's own temp dir
    // can match the prefix.
    //
    // 日本語
    // ステップ 4 の検証者のスクラッチツリー（#9207）。検証者のシャードごとに 1 つで、ここでは数が分からない
    // （ラベル部分はシャードの記録キー）。そのため、これは名前ではなく「接頭辞」で掃除する唯一の兄弟系統である。
    // 親ディレクトリを一覧することがそれを安全にしている: `<wt>-scratch-*` の glob は実在の項目に対して照合され、
    // 存在しないパスに展開されることはなく、レビュー自身の一時ディレクトリの外にあるものは接頭辞に一致しえない。
    const scratch = scratchWorktreesOf(wt, repositoryRoot);
    if (scratch.failed) {
      failedAny = true;
      // A family that could not even be LISTED means whole checkouts may still
      // stand, registered — the same class as a worktree that would not free,
      // so the lease stays held rather than releasing over an unswept review.
      //
      // 日本語
      // 「一覧すら」できなかった系統は、登録済みの完全なチェックアウトが丸ごと残っている可能性を意味する。
      // 解放できなかったワークツリーと同じ種類の問題なので、掃除されていないレビューの上でリースを
      // 解放せず保持したままにする。
      failedDestruction = true;
    }
    for (const path of scratch.paths) {
      report('scratch worktree', path);
    }
    // The base-tree build lock's LEGACY location, beside the tree. The lock now
    // lives host-side beside the base-tree trust file — here, inside the mounted
    // directory, the reviewed code could backdate or delete it. A builder from
    // before the move, killed mid-build, can still have left one at this path
    // (a plain directory, which `releaseWorktree` above does not touch), so it
    // is swept here too. Best effort only: nothing reads this path any more, so
    // a lock that will not delete is clutter, never a wrong verdict, and it
    // does not fail the cleanup.
    //
    // 日本語
    // ベースツリーのビルドロックの「旧」位置（ツリーの隣）。ロックは現在、ホスト側のベースツリー信頼ファイルの
    // 隣にある。ここ（マウントされたディレクトリ内）ではレビュー対象のコードがロックの日付を戻したり削除したり
    // できるため。移動前のビルダーがビルド途中で kill されると、このパスにロックを残していることがある
    // （普通のディレクトリで、上の `releaseWorktree` は触れない）ので、ここでも掃除する。ベストエフォートのみ:
    // このパスはもう誰も読まないので、削除できないロックはただの散らかりで誤った判定にはならず、cleanup を
    // 失敗させない。
    try {
      rmSync(`${baseWorktreePath(wt)}.lock`, { recursive: true, force: true });
    } catch (err) {
      writeStderrLine(
        `note: could not remove base lock ${baseWorktreePath(wt)}.lock: ${(err as Error).message}`,
      );
    }
    // The lock's host-side location, released here — keyed on the tree it
    // guards being GONE, where the lease-release reclaim skips it (a
    // finalizer removes the review worktree, not the base tree, and can run
    // while a builder it started is still mid-install). While the tree
    // stands, a builder killed with its client can still be writing into it
    // from its container, and removing the lock lets the next review build
    // over it at once — so a tree that would not delete keeps its lock. Once
    // the tree is gone the lock guards nothing, and keeping it wedges the
    // next review of this PR for the whole staleness window: every ask
    // computes this same path, takes EEXIST from `mkdirSync`, and reports
    // "another probe is building — the fast path will then reuse it" over a
    // tree this command just removed, so the recovery the note names cannot
    // happen. Same best-effort terms as the legacy sweep.
    //
    // 日本語
    // ロックのホスト側の位置をここで解放する。条件は、ロックが守るツリーが「消えている」こと。リース解放時の
    // 回収処理はこれを飛ばす（終了処理はベースツリーではなくレビューのワークツリーを削除し、自分が起動した
    // ビルダーがまだインストール途中の間に実行されうるため）。ツリーが残っている間は、クライアントと一緒に
    // kill されたビルダーがコンテナ内からまだ書き込んでいる可能性があり、ロックを消すと次のレビューが即座に
    // その上にビルドしてしまう。そのため削除できなかったツリーはロックを保持する。ツリーが消えればロックは
    // 何も守っておらず、残すとこの PR の次のレビューを期限切れまでずっと詰まらせる: 毎回の問い合わせが同じ
    // パスを計算し、`mkdirSync` で EEXIST を受け取り、このコマンドが今削除したばかりのツリーについて
    // 「別のプローブがビルド中 — 高速経路がそれを再利用する」と報告するので、注記が示す回復が起こりえない。
    // 旧位置の掃除と同じベストエフォートの扱い。
    if (!existsSync(baseWorktreePath(wt))) {
      try {
        releaseBaseTreeLock(wt);
      } catch (err) {
        writeStderrLine(
          `note: could not remove base lock ${baseTreeLockPath(wt)}: ${(err as Error).message}`,
        );
      }
    }

    const branch = reviewBranch(prNumber);
    // The probe, not `refExists`: a launch-dir refusal answers "no such
    // branch" there, so this leg was skipped silently, the lease was released
    // over a surviving branch, and the run still printed "Nothing to clean" —
    // a success report over a destruction that never ran.
    //
    // 日本語
    // `refExists` ではなくプローブを使う: 起動ディレクトリでの拒否はそこでは「そのブランチはない」と答えるため、
    // この分岐が黙って飛ばされ、残ったブランチの上でリースが解放され、それでも実行は「Nothing to clean」と
    // 出力していた。実行されなかった破棄に対する成功報告である。
    const branchProbe = gitProbe('rev-parse', '--verify', '--quiet', branch);
    if (branchProbe.refusal !== null) {
      writeStderrLine(
        `Failed to delete branch ${branch}: git could not run from this ` +
          `directory — ${branchProbe.refusal}`,
      );
      failedAny = true;
      failedDestruction = true;
    } else if (branchProbe.status === 0) {
      try {
        // The throwing wrapper, not a direct spawn: `branch -D` is a
        // reference-transaction hook channel and finds its repository from
        // `process.cwd()`, so an ungated delete from a poisoned launch
        // directory executes the plant's hooks. A pointer rewritten between
        // the probe and this call lands in the catch below as a failed
        // destruction — the branch survives and the lease stays held.
        //
        // 日本語
        // 直接 spawn ではなく例外を投げるラッパーを使う: `branch -D` は reference-transaction フックの経路で、
        // `process.cwd()` からリポジトリを見つけるので、汚染された起動ディレクトリからゲートなしで削除すると
        // 仕込まれたフックが実行される。プローブとこの呼び出しの間に参照先が書き換えられた場合は、下の catch に
        // 破棄の失敗として入る。ブランチは残り、リースは保持される。
        git('branch', '-D', branch);
        writeStdoutLine(`Deleted ref: ${branch}`);
        removedAny = true;
      } catch (err) {
        writeStderrLine(
          `Failed to delete branch ${branch}: ${(err as Error).message}`,
        );
        failedAny = true;
        failedDestruction = true;
      }
    } else if (branchProbe.status !== 1) {
      // With `--verify --quiet`, exit 1 is the ONLY genuine absence — and it
      // stays silent, per the idempotency contract at the top of this file.
      // Every other non-answer — the probe's null status ("the command could
      // not be run at all": spawn ENOENT, the timeout kill), a 128 fatal
      // from a corrupt .git — used to fall through this chain exactly like
      // the exit-1 case: the delete was silently skipped, the lease released,
      // and "Nothing to clean" printed over a surviving branch. Name the
      // non-answer and hold the lease, the same as a refused probe.
      //
      // 日本語
      // `--verify --quiet` では、終了コード 1 だけが本当の「存在しない」であり、このファイル冒頭の冪等性の
      // 約束どおり黙って扱う。それ以外の非回答（プローブの null の status =「コマンドをまったく実行できなかった」:
      // spawn の ENOENT、タイムアウトによる kill、壊れた .git による 128 の致命的エラー）は、以前は終了コード 1 と
      // まったく同じようにこの分岐を素通りしていた: 削除は黙って飛ばされ、リースは解放され、残ったブランチの上で
      // 「Nothing to clean」が出力された。非回答であることを示し、拒否されたプローブと同じくリースを保持する。
      writeStderrLine(
        `Failed to delete branch ${branch}: git could not answer whether ` +
          `it exists (exit ${branchProbe.status})`,
      );
      failedAny = true;
      failedDestruction = true;
    }
  }

  // --- Per-target side files (under .qwen/tmp/) -------------------------
  // --- 対象ごとの付随ファイル（.qwen/tmp/ 配下）---
  const prefix = tmpPrefix(target);
  let tmpEntries: string[] = [];
  try {
    tmpEntries = existsSync(REVIEW_TMP_DIR) ? readdirSync(REVIEW_TMP_DIR) : [];
  } catch (err) {
    writeStderrLine(
      `Failed to read ${REVIEW_TMP_DIR}: ${(err as Error).message}`,
    );
  }

  // #9206: a prompt-record directory whose loop STOPPED WITHOUT CONVERGING
  // is the only certification history there is — the evidence a
  // never-retiring reverse-audit loop needs to diagnose itself, which the
  // sweep would otherwise destroy unread. Two signals name such a stop,
  // and neither implies the other:
  //
  // - A stop MARKER on disk, from ANY run. The loop writes one inside the
  //   record directory when a round is refused (round-cap or budget), and
  //   a clean convergence clears only its OWN run's marker — so a marker
  //   that is still there is a stop that never converged. Retention reads
  //   it WITHOUT the run-epoch fence the verdict consumers read through:
  //   that fence keeps a previous run's stop from capping THIS run's
  //   verdict, but here a previous run's marker is exactly the evidence
  //   to keep — the CI retry re-captures the plan at the same path, and
  //   fencing the marker out would re-create the loss #9206 reports.
  // - Records this run cannot have written: a loop KILLED or crashed
  //   mid-round stops without converging and leaves NO marker (only
  //   refusals write one), but its records predate the retry's fresh plan
  //   capture — nothing clears the record dir between runs. A file older
  //   than the plan's own mtime is a previous run's.
  // - A record directory whose plan file is GONE — the shape the signals
  //   above leave behind. A previous cleanup kept the directory and swept
  //   the plan beside it (retention preserves only the -prompts entry), so
  //   the mtime comparison can no longer run — an unstatable plan reads
  //   epoch -Infinity and no record is older than it. A directory that
  //   survived one cleanup on this evidence must survive the next; the
  //   Kept line's manual-removal instruction is the exit (#9213 on #9206).
  //
  // The decision is made BEFORE the sweep runs: the plan file the epoch
  // reads is itself one of the swept entries.
  //
  // 日本語
  // #9206: ループが「収束せずに停止した」プロンプト記録ディレクトリは、唯一の認証の履歴である。退役しない
  // 逆監査ループが自己診断に必要とする証拠で、掃除しなければ読まれないまま破棄されてしまう。そうした停止を
  // 示す信号は 2 つあり、どちらも他方を含意しない:
  //
  // - ディスク上の停止「マーカー」（どの実行のものでも）。ラウンドが拒否された（ラウンド上限または予算）とき、
  //   ループは記録ディレクトリ内にマーカーを書き、正常な収束は「自分の」実行のマーカーだけを消す。したがって
  //   残っているマーカーは収束しなかった停止である。保持の判定では、判定結果の利用側が使う実行エポックの
  //   境界（fence）を通さずにマーカーを読む: その境界は前回の停止が「今回の」実行の判定に上限をかけないために
  //   あるが、ここでは前回のマーカーこそ保持すべき証拠である。CI の再試行は同じパスに計画を取り直すので、
  //   マーカーを境界で除外すると #9206 が報告した喪失が再発する。
  // - この実行が書いたはずのない記録。ラウンド途中で kill またはクラッシュしたループは収束せずに停止し、
  //   マーカーを残さない（マーカーを書くのは拒否だけ）。しかしその記録は再試行での新しい計画取得より古い。
  //   実行の間に記録ディレクトリを消すものはないので、計画自身の mtime より古いファイルは前回の実行のもの。
  // - 計画ファイルが「消えた」記録ディレクトリ。上の信号が後に残す形である。前回の cleanup がディレクトリを
  //   残し、その隣の計画は掃除した（保持されるのは -prompts の項目だけ）ため、mtime の比較はもうできない。
  //   stat できない計画はエポック -Infinity として読まれ、それより古い記録はない。この証拠で一度 cleanup を
  //   生き延びたディレクトリは次も生き延びねばならない。Kept 行の手動削除の指示が出口である（#9206 に対する #9213）。
  //
  // 判定は掃除の「前」に行う。エポックを読む計画ファイル自体が掃除対象の項目の 1 つだからである。
  const preserved = new Set<string>();
  for (const file of tmpEntries) {
    if (!file.startsWith(prefix) || !file.endsWith('-prompts')) continue;
    const planCandidate = join(
      REVIEW_TMP_DIR,
      `${file.slice(0, -'-prompts'.length)}.json`,
    );
    if (
      readBudgetStopUnfenced(planCandidate) !== null ||
      hasPreviousRunRecords(planCandidate) ||
      !existsSync(planCandidate)
    ) {
      preserved.add(file);
    }
  }

  for (const file of tmpEntries) {
    // The lease doubles as the review's lock (#9205), so live PR leases must
    // not be swept. Skip only the real lease shape (…-pr-<n>.json), not the
    // bare prefix: a file-review target named "lease" flattens to this same
    // prefix, and its OWN side files still need removal — nothing else removes
    // them. Lease removal itself belongs to clearReviewWorktreeLease below.
    //
    // 日本語
    // リースはレビューのロックも兼ねる（#9205）ので、稼働中の PR のリースを掃除してはならない。飛ばすのは
    // 本物のリースの形（…-pr-<n>.json）だけで、素の接頭辞ではない: 「lease」という名前のファイルレビュー対象は
    // 同じ接頭辞に平坦化され、その「自分の」付随ファイルは削除が必要で、他に削除するものはない。
    // リース自体の削除は下の clearReviewWorktreeLease の役割。
    if (isReviewLeaseFile(file)) {
      continue;
    }
    if (!file.startsWith(prefix)) continue;
    // THIS run's stop sidecar outlives its own cleanup: the PR stop path
    // writes the sidecar and runs cleanup in the same breath, and the
    // parent's first poll is up to 250 ms away — swept here, neither the
    // in-run snapshot nor the post-close fallback could ever observe the
    // decision, and an already-decided up-to-date/empty-diff round exited 1
    // "Review did not complete" (human review on #9659). The sidecar is
    // kept only when its runId matches the environment the parent stamped —
    // a foreign or unstamped one is residue and sweeps as before; the NEXT
    // run's cleanup (different nonce) collects this one.
    //
    // 日本語
    // 「この」実行の停止サイドカー（stop sidecar）は自身の cleanup より長く残す: PR の停止経路はサイドカーを
    // 書いてすぐに cleanup を実行し、親プロセスの最初のポーリングは最大 250 ms 後である。ここで掃除すると、
    // 実行中のスナップショットもクローズ後の代替処理も判定を観測できず、既に判定済みの「最新／差分なし」の
    // ラウンドが終了コード 1 の「Review did not complete」で終わっていた（#9659 での人間のレビュー）。
    // サイドカーを保持するのは、その runId が親の刻んだ環境変数と一致する場合だけ。他の実行のもの・刻印のない
    // ものは残骸として従来どおり掃除し、「次の」実行の cleanup（別のノンス）がこれを回収する。
    if (file === `${prefix}stop.json`) {
      const envRunId = process.env['QWEN_REVIEW_RUN_ID'];
      if (envRunId) {
        try {
          const sidecar = JSON.parse(
            readFileSync(join(REVIEW_TMP_DIR, file), 'utf8'),
          ) as { runId?: unknown };
          if (sidecar.runId === envRunId) {
            writeStdoutLine(
              `Kept ${join(REVIEW_TMP_DIR, file)}: this run's stop verdict — ` +
                `the parent reads it after the child exits; the next run's ` +
                `cleanup collects it.`,
            );
            continue;
          }
        } catch {
          // Unreadable or malformed: residue, swept below.
          // 読めない、または形式が不正: 残骸なので下で掃除する。
        }
      }
    }
    const full = join(REVIEW_TMP_DIR, file);
    if (preserved.has(file)) {
      writeStdoutLine(
        `Kept ${full}: a review run stopped here without converging — ` +
          `the record directory is the evidence for diagnosing it; remove ` +
          `it manually once done.`,
      );
      continue;
    }
    try {
      // Not every side file is a file. `agent-prompt` records what it handed each
      // agent in `<plan>-prompts/`, a directory under this same prefix, and
      // `unlinkSync` on a directory is an EISDIR — which this loop would have
      // reported as a cleanup failure on every single review.
      //
      // 日本語
      // 付随ファイルがすべてファイルとは限らない。`agent-prompt` は各エージェントに渡した内容を
      // 同じ接頭辞の下のディレクトリ `<plan>-prompts/` に記録しており、ディレクトリへの `unlinkSync` は
      // EISDIR になる。このループはそれを毎回のレビューで cleanup の失敗として報告していたはずである。
      rmSync(full, { recursive: true, force: true });
      writeStdoutLine(`Removed temp file: ${full}`);
      removedAny = true;
    } catch (err) {
      writeStderrLine(`Failed to remove ${full}: ${(err as Error).message}`);
      failedAny = true;
    }
  }

  if (!failedDestruction) {
    clearReviewWorktreeLease(repositoryRoot, target);
  }

  // "Nothing to clean" is a claim about the tree, not about this run's luck. It
  // is only true when there was nothing there — not when there was and we could
  // not get rid of it, not when an entry was deliberately kept, and not when
  // a base could not be scanned at all — an unreadable directory can be
  // hiding exactly the thing this claim denies.
  //
  // 日本語
  // 「Nothing to clean」はツリーについての主張であり、この実行の運についての主張ではない。本当に何もなかった
  // ときだけ真である。あったのに取り除けなかったとき、項目を意図的に保持したとき、基点をまったく走査
  // できなかったときは偽である。読めないディレクトリは、この主張が否定するものをまさに隠している可能性がある。
  if (!removedAny && !failedAny && !sweepFailed && preserved.size === 0) {
    writeStdoutLine(`Nothing to clean for target "${target}".`);
  }
}

/**
 * Whether the plan's record directory holds files older than the plan's
 * own capture — records a PREVIOUS run wrote. Every run rewrites the plan
 * at its Step 1 capture and nothing clears the record dir, so a file this
 * run wrote is always newer than the plan; anything older belongs to a
 * run that stopped and never cleaned up (#9206). Unreadable directory or
 * plan → false: the sweep proceeds as it always did. One unreadable
 * ENTRY is skipped instead: the check is existential — ANY file older
 * than the plan — and a single unstatable entry (a vanished file, a
 * broken symlink planted in the record dir) must not veto the older
 * evidence beside it (#9213).
 *
 * 日本語
 * 計画の記録ディレクトリに、計画自身の取得時刻より古いファイル、つまり「前回の」実行が書いた記録が
 * あるかどうか。各実行はステップ 1 の取得で計画を書き直し、記録ディレクトリを消すものはないので、
 * 今回の実行が書いたファイルは常に計画より新しい。それより古いものは、停止して片付けなかった実行の
 * ものである（#9206）。ディレクトリや計画が読めなければ false で、掃除は従来どおり進む。読めない
 * 「項目」1 つは飛ばす: この検査は存在判定（計画より古いファイルが「1 つでも」あるか）であり、stat
 * できない項目 1 つ（消えたファイル、記録ディレクトリに仕込まれた壊れたリンク）が、隣にある古い証拠を
 * 打ち消してはならない（#9213）。
 */
function hasPreviousRunRecords(planPath: string): boolean {
  try {
    const epoch = runEpochMs(planPath);
    const dir = promptRecordDir(planPath);
    return readdirSync(dir).some((name) => {
      try {
        return statSync(join(dir, name)).mtimeMs < epoch;
      } catch {
        return false;
      }
    });
  } catch {
    return false;
  }
}

export const cleanupCommand: CommandModule = {
  command: 'cleanup <target>',
  describe:
    'Post-review cleanup: remove worktree, branch ref, and per-target temp files',
  builder: (yargs) =>
    yargs.positional('target', {
      type: 'string',
      demandOption: true,
      describe:
        'Review target — "pr-<n>" for a PR review, "local" for an uncommitted review, or a filename for a file review',
    }),
  // 【補足】yargs の argv を CleanupArgs に二段階キャスト（unknown 経由）して runCleanup() に渡すだけ。
  // TypeScript のキャストは実行時に検査されない点が Java と異なる（target は demandOption で必須化済み）。
  handler: (argv) => {
    runCleanup((argv as unknown as CleanupArgs).target);
  },
};
