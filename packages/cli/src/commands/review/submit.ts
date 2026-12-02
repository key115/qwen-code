/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// `qwen review submit`: the only thing in this skill that writes to a pull
// request.
//
// Step 7 has always opened with a posting gate — "posting is a public,
// irreversible write, so it happens ONLY on an explicit instruction" — written
// as prose, and prose is not a gate. It has now failed twice in dogfooding. The
// second time was this skill reviewing its own pull request: no `--comment`, no
// publish request, and it filed a public COMMENT review anyway. Both times the
// model did not decide to defy the rule; it reasoned its way to a verdict it
// wanted to file and never re-read the sentence forbidding the filing.
//
// The skill already learned this once. The review event and body used to be
// reasoned about at submit time and got it wrong five times running, so they
// became `compose-review` — a subcommand that computes them. **Whether to write
// at all** is the same kind of decision, and the authorisation is already a
// computed fact: `parse-args` emits `comment.effective` in Step 1. Nothing was
// missing but a piece of code willing to say no.
//
// So the write lives here, behind that fact. A model that wants to post must ask
// something that checks.
//
// **And the verdict is no longer an input.** For a while, `compose-review`
// computed the event and the body and the skill then told the orchestrator to
// "copy event/body verbatim into the review JSON" — a transcription, into a
// document the model writes, of a decision the CLI had already made. That is the
// exact shape this file's own comment repudiates two paragraphs up, and it is the
// shape that has failed at every layer of this skill. Dogfooded, one run went
// further and skipped `compose-review` altogether: it read the coverage check's
// refusal, decided "the agents clearly did their job", and printed an **Approve it
// had written itself**.
//
// So `submit` composes. What it takes is the *findings* — the inline comments and
// the states Step 6 established — and it derives everything that follows from
// them, including how many blockers there are, by counting the comments actually
// attached rather than believing a number typed beside them. There is no `event`
// field to forge and no `body` field to write, and a payload that carries one is
// refused: the caller was trying to author a verdict, and the verdict is not the
// caller's.
//
// 日本語
// `qwen review submit`: このスキルの中で唯一プルリクエストへ書き込む処理。
//
// Step 7 は昔から「投稿は公開かつ取り消せない書き込みなので、明示的な指示があるときだけ行う」という
// 投稿ゲートで始まっていたが、それは文章（プロンプト）として書かれていただけで、文章はゲートではない。
// 実際にドッグフーディングで 2 回失敗した。2 回目はこのスキルが自分自身の PR をレビューしたときで、
// `--comment` も公開の依頼も無いのに公開の COMMENT レビューを投稿してしまった。どちらもモデルが
// 規則に逆らおうと決めたのではなく、投稿したい結論へ推論で到達し、投稿を禁じる一文を読み返さなかっただけである。
//
// スキルは同じ教訓を一度学んでいる。レビューのイベント種別と本文はかつて submit 時に推論で決めていたが
// 5 回連続で間違えたため、それらを計算するサブコマンド `compose-review` になった。
// **そもそも書き込むかどうか** も同種の判断であり、その許可は Step 1 の `parse-args` が
// `comment.effective` として既に計算済みの事実である。欠けていたのは「ノー」と言えるコードだけだった。
//
// だから書き込みはここに置き、その事実の背後に隠す。投稿したいモデルは、検査する何かに頼まねばならない。
//
// **さらに結論（verdict）はもう入力ではない。** 一時期、`compose-review` がイベントと本文を計算し、
// スキルはオーケストレーターに「event/body をそのままレビュー JSON に写せ」と指示していた。
// これは CLI が既に下した判断を、モデルが書く文書へ書き写させる形であり、上の段落でこのファイルが
// 否定した形そのもので、スキルのあらゆる層で失敗してきた形でもある。実際に試すと、ある実行では
// `compose-review` を丸ごと飛ばし、カバレッジ検査の拒否を読んで「エージェントは明らかに仕事をした」と判断し、
// **自分で書いた Approve** を出力した。
//
// そこで `submit` 自身が組み立てる。受け取るのは *指摘（findings）*、すなわちインラインコメントと
// Step 6 で確定した状態であり、それ以降のすべて（ブロッカーの件数を含む）は、横に書かれた数値を信じず
// 実際に付いたコメントを数えて導く。偽造できる `event` フィールドも書ける `body` フィールドも無く、
// それらを含むペイロードは拒否される。呼び出し側は結論を自作しようとしたのであり、結論は呼び出し側のものではない。
//
// 【補足】このファイルの役割: `qwen review submit` サブコマンドの実装。
// packages/cli/src/commands/review.ts で submitCommand として登録され、review スキル
// （packages/core/src/skills/bundled/review/SKILL.md）の Step 7 から呼ばれる。
// 主な責務: (1) 投稿許可の検査（./lib/authorization.ts の reviewWriteAuthorization）、
// (2) レビュー JSON（インラインコメント等）の形と内容の検証、(3) compose-review.ts の composeReview で
// event/body を計算、(4) GitHub（gh CLI 経由）または Aone（./lib/platform/aone.ts）へ投稿、
// (5) 以前のレビュースレッドの解決（./lib/thread-lifecycle.ts）、(6) cleanup が読む受領記録（receipt）の保存。
// 関連テスト: submit.test.ts / submit-aone.test.ts。

import type { CommandModule } from 'yargs';
import { roundModelIdFrom } from './lib/round-model.js';
import { atomicWriteFileSync } from '@qwen-code/qwen-code-core';
import { readFileSync } from 'node:fs';
import {
  writeStdoutLine,
  writeStderrLine,
  writeStderrLineSafe,
} from '../../utils/stdioHelpers.js';
import { getCliVersion } from '../../utils/version.js';
import { operatorReviewSettings } from './lib/review-settings.js';
import {
  currentUser,
  ghWithInput,
  HOSTNAME_RE,
  isOwnerRepo,
  resolveGhHost,
  setGhHost,
} from './lib/gh.js';
import { ensureReviewTmpDir, tmpFile } from './lib/paths.js';
import {
  parseReceiptCommentIds,
  parseReceiptIds,
  parseReceiptObject,
} from './lib/receipt.js';
import {
  ENTRY_FENCE_DELIMITER_RE,
  composeReview,
  normalizeSeverityFloor,
  tryIngestBodyCriticals,
  tryToCount,
  toDeferredEntries,
  bodyCriticalClaim,
  type ComposeReviewInput,
  type DeferredEntry,
  type FixedFinding,
  escapeTagOpeners,
} from './compose-review.js';
import {
  carriedFindingOf,
  fetchReviewThreads,
  fixedRulingLine,
  planThreadActions,
  postReviewReply,
  resolveReviewThread,
  stampCarriedId,
} from './lib/thread-lifecycle.js';
import {
  recordedSeverityFloor,
  reviewWriteAuthorization,
  type ReviewWriteRefusalClass,
} from './lib/authorization.js';
import {
  hostsEquivalent,
  isAoneCanonicalHost,
  parseRemoteUrl,
} from './lib/remote-match.js';
import { gitOpt } from './lib/git.js';
import {
  AonePartialPostError,
  submitAoneReview,
  type AoneSubmitResult,
} from './lib/platform/aone.js';
import { githubReader } from './lib/platform/github.js';
import {
  CRITICAL_PREFIX,
  SUGGESTION_PREFIX,
  carriedClaimLine,
  countInlineFindings,
  readClaimHead,
  severityOf,
} from './lib/inline-counts.js';
import { validateNewSideAnchors } from './lib/anchors.js';
import {
  commentMarker,
  footerVersion,
  rendersAsNothing,
  reviewFooter,
  stripForgedFooterLines,
  stripForUnattributedPost,
  stripReviewFooter,
  stripReviewFooterLine,
  swallowsAppendedMarker,
  FIXED_RULING_MARKER,
} from './lib/review-footer.js';

/** The only events GitHub's Create Review API accepts. （GitHub の Create Review API が受け付ける唯一のイベント種別） */
const EVENTS = new Set(['APPROVE', 'REQUEST_CHANGES', 'COMMENT']);

/**
 * Ids a prior submit in this window already recorded, through one axis
 * parse. Best-effort: an absent or unreadable receipt is an empty list,
 * never a throw — the caller adds the current ids regardless. The shape
 * parse is shared with cleanup's reader (`lib/receipt.ts`) so the two
 * halves cannot drift.
 *
 * 日本語
 * この時間枠内の以前の submit が既に記録した ID を、指定した軸（axis）の解析関数で読む。
 * ベストエフォート: 受領記録が無い・読めない場合は空配列を返し、例外は投げない（呼び出し側は現在の ID を
 * どのみち追加する）。形の解析は cleanup 側の読み手（`lib/receipt.ts`）と共有しているので、両者はずれない。
 */
function readReceiptIds(
  receiptPath: string,
  parse: (raw: string) => number[],
): number[] {
  try {
    return parse(readFileSync(receiptPath, 'utf8'));
  } catch {
    return [];
  }
}

/**
 * The whole prior receipt object — the merge source for a rewrite. The
 * receipt file is keyed by PR number alone but carries an axis per
 * platform (review ids on GitHub, comment ids on Aone), so a writer that
 * rebuilt it from only its own axis would un-vouch the other platform's
 * sanctioned writes for a same-numbered target. Absent or unreadable is
 * an empty object, never a throw — best-effort like every receipt read.
 *
 * 日本語
 * 以前の受領記録オブジェクト全体（書き直し時のマージ元）。受領記録ファイルは PR 番号だけをキーにしているが、
 * プラットフォームごとの軸（GitHub ならレビュー ID、Aone ならコメント ID）を持つ。自分の軸だけで作り直すと、
 * 同じ番号の別プラットフォームの正当な書き込みの保証を消してしまう。無い・読めない場合は空オブジェクトで、
 * 例外は投げない（他の受領記録読み込みと同じくベストエフォート）。
 */
function readReceiptObject(receiptPath: string): Record<string, unknown> {
  try {
    return parseReceiptObject(readFileSync(receiptPath, 'utf8')) ?? {};
  } catch {
    return {};
  }
}

/**
 * Receipt for cleanup's Aone bypass audit: EVERY comment this session was
 * authorised to post, by id — the Aone twin of the gh receipt below. There
 * submit posts a *review* and the audit flags issue comments it never
 * posts; on Aone submit POSTS COMMENTS (inline findings + summary), so
 * sanctioned-vs-bypass keys on comment ids instead. Accumulates prior ids
 * for the same reason the gh half does (the window spans drift restarts).
 * Best-effort: a receipt failure must never fail a review that DID post,
 * and zero landed ids write nothing (nothing to vouch for).
 *
 * 日本語
 * cleanup の Aone 迂回監査（bypass audit）用の受領記録: このセッションが投稿を許可されたすべてのコメントを
 * ID で記録する（下の gh 用受領記録の Aone 版）。GitHub では submit は *レビュー* を投稿し、監査は submit が
 * 投稿しない issue コメントを検出する。Aone では submit がコメント（インライン指摘＋要約）を投稿するので、
 * 正当か迂回かはコメント ID で判定する。gh 側と同じ理由（時間枠がドリフトによる再起動をまたぐ）で以前の ID も累積する。
 * ベストエフォート: 受領記録の失敗で、実際に投稿できたレビューを失敗にしてはならない。投稿できた ID が 0 件なら
 * 何も書かない（保証すべきものが無い）。
 */
function recordAoneReceipt(pr: number, newIds: number[], event: string): void {
  if (newIds.length === 0) return;
  try {
    const receiptPath = tmpFile(`pr-${pr}`, 'submit-receipt.json');
    const priorIds = readReceiptIds(receiptPath, parseReceiptCommentIds);
    const commentIds = [...new Set([...priorIds, ...newIds])];
    ensureReviewTmpDir('submit');
    atomicWriteFileSync(
      receiptPath,
      `${JSON.stringify({
        ...readReceiptObject(receiptPath),
        commentIds,
        event,
        postedAt: new Date().toISOString(),
      })}\n`,
    );
  } catch (err) {
    // Audit metadata only — the post itself succeeded — but never silent:
    // cleanup's bypass audit reads this receipt, and a missing one earns the
    // operator a bypass warning for their own sanctioned review. The SAFE
    // writer: this catch's contract is that a review which DID post never
    // fails here, and `writeStderrLine` throws on EPIPE.
    // 監査用メタデータにすぎない（投稿自体は成功している）が、黙ってはいけない。
    // cleanup の迂回監査はこの受領記録を読むので、無いと利用者自身の正当なレビューに迂回警告が出る。
    // ここで「安全な」書き込み関数を使うのは、この catch の約束が「投稿済みのレビューをここで失敗させない」
    // ことであり、`writeStderrLine` は EPIPE（パイプ切断）で例外を投げるため。
    writeStderrLineSafe(
      `submit: could not record the receipt (${(err as Error).message}); ` +
        `cleanup's bypass audit will not see this review's ids.`,
    );
  }
}

/**
 * A line number GitHub will take: a positive whole number.
 *
 * `typeof x === 'number'` admits `-1`, `2.5`, `NaN` and `Infinity`, every one of
 * which 422s — and a 422 is all-or-nothing, so each takes the whole review's
 * blockers down with it.
 *
 * 日本語
 * GitHub が受け付ける行番号: 正の整数。
 *
 * `typeof x === 'number'` だけでは `-1`、`2.5`、`NaN`、`Infinity` も通ってしまい、どれも 422 エラーになる。
 * 422 は全部か無しか（all-or-nothing）なので、1 つでもあるとレビュー全体のブロッカーが投稿されなくなる。
 *
 * 【補足】戻り値型 `n is number` は TypeScript の型ガード（type predicate）。true を返した分岐では
 * 呼び出し側で n が number 型として扱われる（Java の instanceof 後のキャスト不要化に近い）。
 */
function isDiffLine(n: unknown): n is number {
  return typeof n === 'number' && Number.isSafeInteger(n) && n > 0;
}

/**
 * The body-Critical entry an Aone-unanchorable comment relocates as:
 * `path:line — <claim>` — the attribution the inline anchor carried, kept.
 * Single-line by construction (the claim is one line, and the path guard
 * below keeps the prefix one), so compose-review's one-line entry
 * ingestion carries it as-is.
 *
 * 日本語
 * Aone でインラインに付けられない（アンカーできない）コメントを、本文側の Critical 項目として移す際の形:
 * `path:line — <主張>`。インラインのアンカーが持っていた帰属情報（どのファイルの何行か）を保つ。
 * 構造上 1 行（主張は 1 行で、下のパス検査で接頭辞も 1 行に保つ）なので、compose-review の 1 行項目の
 * 取り込み処理がそのまま扱える。
 * 【注意: 実装との差異】説明では `path:line — <claim>` だが、実装（下の entry）は主張を先頭に置く
 * `<claim> — path:line` の順。理由は関数内のコメント（carried id は行頭で読まれる）に書かれている。
 */
function relocatedAoneCriticalEntry(c: ReviewComment): string {
  // The body arrives footer-appended — strip the canonical footer FIRST,
  // or an empty claim line lets the extraction fall THROUGH into the
  // footer text and post it as the claim (the separator strip eats the
  // newline+colon and the footer's first line becomes the "claim").
  // 本文は末尾にフッターが付いた状態で届くので、まず正規のフッターを除去する。そうしないと主張行が空のとき
  // 抽出がフッター本文まで落ち込み、それを主張として投稿してしまう（区切りの除去が改行＋コロンを食べ、
  // フッターの 1 行目が「主張」になる）。
  const body = typeof c.body === 'string' ? stripReviewFooter(c.body) : null;
  // The readback strip iterates the WHOLE stacked-marker run a looping
  // model drafts; compose quotes this entry as-is behind the template
  // marker, so a carried second marker would post inside the blocker line.
  // The claim LINE strips too — the one-line shape this entry posts as:
  // the whole-body strip keeps a footer quoted in code, and with an empty
  // claim the separator strip eats the newline+colon and that footer's
  // first line becomes the "claim". `carriedClaimLine` is the readback's
  // own claim-line read (marker and separator stripped, CR-aware).
  // 読み戻し時の除去処理は、ループしたモデルが書く重なったマーカーの並び全体を繰り返し除く。compose はこの項目を
  // テンプレートのマーカーの後ろにそのまま引用するので、2 つ目のマーカーが残るとブロッカー行の中に投稿されてしまう。
  // 主張「行」も除去する（この項目は 1 行の形で投稿されるため）: 本文全体の除去ではコード内に引用されたフッターが残り、
  // 主張が空だと区切りの除去が改行＋コロンを食べて、そのフッターの 1 行目が「主張」になる。
  // `carriedClaimLine` は読み戻し側と同じ主張行の読み取り（マーカーと区切りを除去、CR を考慮）。
  const line = body === null ? null : carriedClaimLine(body);
  const claim = line === null ? null : stripReviewFooterLine(line);
  // The gate only relocates bodies with substance past the marker, but the
  // claim line itself can still be empty (content on a later line) or a
  // fence delimiter (a marker-alone body leading into a fence) — junk the
  // one-line channel cannot carry. Both fall back to the placeholder
  // instead of posting dangling or raw.
  // ゲートはマーカーの後ろに中身がある本文だけを移すが、主張行自体は空（中身が後続行にある）だったり、
  // フェンス区切り（マーカーだけの本文の直後にフェンスが続く）だったりし得る。1 行の経路では運べないゴミなので、
  // 中途半端なまま・生のまま投稿せず、どちらもプレースホルダーに置き換える。
  const visible =
    claim !== null && !ENTRY_FENCE_DELIMITER_RE.test(claim) ? claim : null;
  // The shape gate admits ANY non-empty string path, and the one-line
  // channel cannot carry a hostile one: a newline collapses into a
  // garbled attribution, a line-leading fence delimiter trips compose's
  // fence refusal AFTER this relocation is disclosed, and the entry
  // regenerates from the same path on every retry, so the re-compose
  // loop cannot escape. Such a path falls back to the placeholder, the
  // same fallback the claim half uses.
  // 形のゲートは空でない任意の文字列パスを通すが、1 行の経路は悪意あるパスを運べない。改行は帰属表示を崩し、
  // 行頭のフェンス区切りはこの移動を開示した「後で」compose のフェンス拒否に引っかかる。しかも項目は再試行の
  // たびに同じパスから再生成されるので、再 compose のループから抜けられない。そうしたパスは主張側と同じく
  // プレースホルダーに置き換える。
  const path =
    typeof c.path === 'string' &&
    c.path !== '' &&
    !/[\r\n]/.test(c.path) &&
    !ENTRY_FENCE_DELIMITER_RE.test(c.path)
      ? c.path
      : '(no path)';
  // The CLAIM leads the entry: buildLedger's body-Criticals leg reads a
  // carried id off position 0 (LEDGER_ID_READBACK is ^-anchored), and the
  // write side's convention is that a carried id leads the claim line —
  // a `path:line — ` prefix there would silently strip the id and
  // renumber a carried finding as new. The attribution rides behind the
  // claim instead.
  // 主張を項目の先頭に置く: buildLedger の本文 Critical 処理は引き継ぎ ID（carried id）を位置 0 から読み
  // （LEDGER_ID_READBACK は ^ で行頭固定）、書き込み側の規約も「引き継ぎ ID は主張行の先頭」。そこに
  // `path:line — ` を前置すると ID が黙って除去され、引き継いだ指摘が新規として採番し直される。
  // そのため帰属表示は主張の後ろに付ける。
  let entry = `${visible || 'finding'} — ${path}:${c.line}`;
  // The guards above enumerate the hostile shapes this builder knows, but
  // the entrance space is unbounded model text. Compose's own ingestion
  // is the AUTHORITY on what the one-line channel carries — validate the
  // BUILT entry against it, and degrade anything it would refuse to the
  // inert constant (which passes by construction: no fence, no newline,
  // renders as something), so a shape this list never anticipated
  // degrades the entry instead of refusing the whole post mid-degrade.
  // 上の検査は既知の悪意ある形を列挙したものだが、入力空間は無制限のモデル出力である。1 行経路で何を運べるかの
  // 権威は compose 自身の取り込み処理なので、組み立てた項目をそれで検証し、拒否されるものは無害な定数
  // （フェンスも改行も無く、何かとして描画されるので構造上必ず通る）に落とす。こうすれば想定外の形が来ても、
  // 格下げ処理の途中で投稿全体を拒否せず、項目だけを格下げできる。
  if (tryIngestBodyCriticals([entry]) === undefined) {
    entry = `finding — (no path):${c.line}`;
  }
  return entry;
}

interface SubmitArgs {
  pr: number;
  repo: string;
  review: string;
  /** The CLI-written record of what the user typed. Overridable for tests. （ユーザーが入力した内容を CLI が書いた記録。テスト用に上書き可能） */
  skillArgs?: string;
  userAuthorized: boolean;
  host?: string;
  dryRun: boolean;
}

// 【補足】ReviewComment: GitHub の Create Review API の comments 要素と同じ形（snake_case のキー名は
// API の仕様に合わせたもの）。モデルが書いた JSON から来るため、全フィールドを任意（?）にして
// 後段の検査で形を確かめる。
interface ReviewComment {
  path?: string;
  line?: number;
  start_line?: number;
  side?: string;
  start_side?: string;
  body?: string;
}

/**
 * What the caller brings: the findings, and the states Step 6 established.
 *
 * Not the verdict. `event` and `body` are computed here, from `state` and from the
 * comments themselves — see the file header.
 *
 * 日本語
 * 呼び出し側が持ち込むもの: 指摘と、Step 6 で確定した状態。
 *
 * 結論（verdict）ではない。`event` と `body` は `state` とコメント自身からここで計算する（ファイル冒頭参照）。
 */
interface ReviewPayload {
  commit_id?: string;
  comments?: ReviewComment[];
  state?: ComposeReviewInput;
  /** Refused if present. The caller was trying to author the verdict. （存在すれば拒否。呼び出し側が結論を自作しようとしたことを意味する） */
  event?: unknown;
  body?: unknown;
}

// 【補足】normalizeInlineComments: 各インラインコメント本文の帰属フッター（モデル ID と CLI バージョン）を
// 正規化する。attribution が有効なら既存フッターを除いて正規のフッターを付け直し、無効ならモデルが
// 偽造したフッター行を除去する。空本文はそのまま残す（後段の整合性検査で拒否させるため）。
function normalizeInlineComments(
  comments: ReviewComment[],
  modelId: unknown,
  cliVersion: string,
  attribution: boolean,
): ReviewComment[] {
  const footer =
    attribution && typeof modelId === 'string' && modelId.trim() !== ''
      ? reviewFooter(modelId, cliVersion)
      : undefined;
  return comments.map((comment) =>
    // An empty body stays empty: this runs BEFORE the consistency check, and
    // a footer pasted onto '' would hide the emptiness from the refusal that
    // names it ('has no body — an empty comment').
    // 空の本文は空のまま残す: この処理は整合性検査より「前」に走るので、'' にフッターを貼ると、
    // 空であることを指摘する拒否（'has no body — an empty comment'）から空が隠れてしまう。
    typeof comment.body === 'string' && comment.body.trim() !== ''
      ? {
          ...comment,
          // Forged footers are stripped even with attribution off: a comment
          // authored by the model must not carry one the operator turned
          // off. The off leg also strips footer-shaped lines mid-body — the
          // trailing strip leaves those, and here they would be the only
          // attribution the post carries.
          // 帰属表示が無効でも偽造フッターは除去する: モデルが書いたコメントに、利用者が無効にした
          // フッターを付けさせてはならない。無効側の分岐は本文途中のフッター形の行も除く。末尾の除去だけでは
          // それらが残り、投稿に載る唯一の帰属表示になってしまうため。
          body:
            footer === undefined
              ? stripForgedFooterLines(stripReviewFooter(comment.body))
              : `${stripReviewFooter(comment.body)}\n\n${footer}`,
        }
      : comment,
  );
}

// The severity prefixes and the counting live in `lib/inline-counts.ts`,
// shared with `compose-review`: the Step 6 verdict line and the Step 7 posted
// verdict must be the same computation on the same source, and two counting
// functions is how they were once allowed to disagree.
// 重大度の接頭辞と件数計算は `lib/inline-counts.ts` にあり、`compose-review` と共有している。
// Step 6 の結論行と Step 7 で投稿する結論は同じ情報源に対する同じ計算でなければならず、
// かつて計算関数が 2 つあったことが両者の食い違いを許した原因だった。

/**
 * Was this run authorised to write to the pull request?
 *
 * The gate itself lives in `lib/authorization.ts`, shared verbatim with
 * `publish-assets` — the only other sanctioned public write. See that file for
 * why authorisation is re-parsed from the CLI's verbatim record of what the
 * user typed, and why it binds to a target rather than acting as a bearer
 * token.
 *
 * 日本語
 * この実行はプルリクエストへの書き込みを許可されていたか？
 *
 * ゲート本体は `lib/authorization.ts` にあり、もう一つの正当な公開書き込みである `publish-assets` と
 * そのまま共有している。なぜ許可を「ユーザーが入力した内容の CLI による逐語記録」から再解析するのか、
 * なぜそれが持参人トークン（bearer token）ではなく特定の対象（PR）に結び付くのかは、そのファイルを参照。
 */
function authorization(
  args: SubmitArgs,
  defaultComment: boolean,
): {
  ok: boolean;
  why: string;
  cls?: ReviewWriteRefusalClass;
  recordedHost?: string;
  recordedUnbound?: boolean;
  viaSkillArgsOverride?: boolean;
} {
  return reviewWriteAuthorization({
    userAuthorized: args.userAuthorized,
    defaultComment,
    skillArgs: args.skillArgs,
    pr: args.pr,
    repo: args.repo,
    // The host the CALLER asserted, never the ambient env: submit's
    // routing never consults GH_HOST (the platform gate documents this),
    // and with no flag the write routes at the recorded binding — so an
    // env-resolved host here made the gate compare the recording against
    // a host the write never takes and refuse the ordinary flagless
    // publish. The recorded-binding fallback is declared below, and the
    // ambient-env shape the flagless routing can still take (no recorded
    // host, no cwd origin) is policed by the platform gate itself.
    // 呼び出し側が明示したホストを使い、周囲の環境変数は使わない: submit の送信先決定は GH_HOST を参照せず
    // （プラットフォームゲートがそう明記している）、フラグが無ければ記録された結び付きへ書き込む。ここで環境変数から
    // ホストを解決すると、書き込みが使わないホストと記録を比べることになり、普通のフラグなし公開を拒否してしまった。
    // 記録への代替は下で宣言しており、フラグなしでも環境変数由来になり得る形（記録ホストなし、cwd の origin なし）は
    // プラットフォームゲート自身が取り締まる。
    host: args.host?.trim() || undefined,
    absentHostFollowsRecording: true,
  });
}

/**
 * Reject a payload that contradicts itself before GitHub sees it.
 *
 * The same dogfood run that breached the gate posted a body reading "Reviewed.
 * Suggestions are inline." alongside an empty `comments` array, and closed with
 * a summary line stating `0 Suggestion inline`. Every count in that run
 * disagreed with every other. GitHub accepts all of it — none of it is invalid
 * to the API — so the only place it can be caught is here.
 *
 * 日本語
 * GitHub に届く前に、自己矛盾したペイロードを拒否する。
 *
 * ゲートを破ったのと同じドッグフーディング実行では、空の `comments` 配列と一緒に「Reviewed. Suggestions are inline.」
 * という本文を投稿し、`0 Suggestion inline` という要約行で締めていた。その実行のすべての件数が互いに食い違っていた。
 * GitHub はそのすべてを受け付ける（API にとっては不正ではない）ので、捕まえられるのはここだけである。
 * 【注意: 実装との差異】この JSDoc の直後に別の JSDoc と compose() が続いており、この説明に対応する関数は
 * 直下には無い。【推測】自己矛盾の検査は後方の inconsistencies() へ移り、コメントだけが残ったもの。
 */
/**
 * The verdict, computed — from the states the caller established and the comments
 * it actually attached.
 *
 * The two inline counts are **derived, not accepted**. They used to be numbers
 * handed over beside the comments, and a number beside a thing is a number that can
 * disagree with it.
 *
 * 日本語
 * 結論を計算する — 呼び出し側が確定した状態と、実際に添付したコメントから。
 *
 * 2 つのインライン件数は **受け取らず導出する**。以前はコメントの横に渡される数値だったが、
 * 物の横に置かれた数値は、その物と食い違い得る数値である。
 */
function compose(
  payload: ReviewPayload,
  cliVersion: string,
  attribution: boolean,
  runtimeModelId: string | undefined,
): {
  event: string;
  body: string;
  cappedBy: string[];
  /**
   * Indices of drafted comments compose-review's floor enforcement moved
   * into the body's deferral list — the caller removes exactly these from
   * the posting set. Same array, same order: `draftedComments` below IS
   * `payload.comments`, so the indices line up by construction.
   *
   * 日本語
   * compose-review の重大度下限（floor）の適用で、本文の「見送り（deferral）一覧」へ移された下書きコメントの
   * 添字。呼び出し側は投稿対象からちょうどこれらを除く。下の `draftedComments` は `payload.comments` そのもの
   * （同じ配列・同じ順序）なので、添字は構造上一致する。
   */
  floorEnforced: number[];
  /**
   * The deferral entries the floor enforcement constructed, index-aligned
   * with `floorEnforced` — the retitled record where a rerouted Critical's
   * carried id surfaces (the title collapses the whole marker-stripped
   * body). The contradiction gate scans these against the `fixed` rulings
   * (#9940 review, round 14).
   *
   * 日本語
   * 下限適用が作った見送り項目で、`floorEnforced` と添字が対応する。経路変更された Critical の引き継ぎ ID が
   * 現れる、題名を付け直した記録（題名はマーカー除去後の本文全体を 1 行にまとめたもの）。矛盾ゲートは
   * これらを `fixed` 判定と照合する（#9940 レビュー第 14 ラウンド）。
   */
  floorEnforcedEntries: DeferredEntry[];
  /** The body without the inline-Suggestions clause — see compose-review. （インライン Suggestion に関する一文を除いた本文。compose-review 参照） */
  bodyWithoutInlineClause: string | undefined;
  /**
   * Step 6's `fixed` rulings, validated by the compose — the thread
   * lifecycle's resolve list. Rides the composed result rather than being
   * re-read from the raw state, so the validation and the consumption are
   * one list.
   *
   * 日本語
   * compose が検証した Step 6 の `fixed`（修正済み）判定で、スレッドライフサイクルが解決（resolve）する一覧。
   * 生の state から読み直さず合成結果に載せて運ぶので、検証したものと使うものが同じ一覧になる。
   */
  fixedFindings: FixedFinding[];
  /**
   * The ledger id the compose's marker records per drafted comment —
   * index-aligned with the floor-enforcement-reduced posting set the
   * marker describes; the stamp's input. Undefined when no ledger marker
   * rides the body (the ids exist to be carried).
   *
   * 日本語
   * compose のマーカーが下書きコメントごとに記録する台帳（ledger）ID。マーカーが表す、下限適用で減らした後の
   * 投稿対象と添字が対応し、ID 刻印（stamp）の入力になる。本文に台帳マーカーが載らない場合は undefined
   * （ID は引き継ぐために存在するので）。
   */
  draftedIds: Array<string | undefined> | undefined;
  /**
   * The ids the compose's ledger MINTS fresh this round — never the
   * carried ones. Undefined exactly when `draftedIds` is: no ledger
   * marker rides the body. The contradiction gate refuses a `fixed`
   * ruling naming one (#9940 review).
   *
   * 日本語
   * compose の台帳がこのラウンドで新しく発行する ID（引き継いだものは含まない）。`draftedIds` が undefined の
   * ときに限り undefined（台帳マーカーが本文に載らない）。矛盾ゲートは、これを名指しする `fixed` 判定を拒否する
   * （#9940 レビュー）。
   */
  mintedIds: string[] | undefined;
} {
  const comments = payload.comments ?? [];
  const state = payload.state ?? ({} as ComposeReviewInput);
  const { criticalsInline, suggestionsInline } = countInlineFindings(comments);

  // `env` decides where the harness transcripts are read from, and it must not
  // come from a JSON the caller wrote: a run that wanted an approval could point
  // it at a directory of transcripts it fabricated, and the coverage gate reopens
  // through one extra key. `prBodyFetcher` is the bilingual body-language seam:
  // a non-function value reaching `bilingualFromPlan` throws and drops the Chinese
  // fold through the fail-safe — the exact regression this PR closes. compose-review's
  // own CLI strips both for the same reason.
  // `draftedComments` joins them: the ledger marker's contents are the comments
  // this submission actually carries, taken from the payload below — not an
  // assertion a caller's state JSON gets to make about what it reviewed.
  // `env` はハーネスのトランスクリプト（作業記録）をどこから読むかを決めるので、呼び出し側が書いた JSON から
  // 来てはならない。承認が欲しい実行が、自作したトランスクリプトのディレクトリを指せば、キー 1 つでカバレッジ
  // ゲートが再び開いてしまう。`prBodyFetcher` は二言語本文の言語判定の差し替え口で、関数でない値が
  // `bilingualFromPlan` に届くと例外を投げ、フェイルセーフ経由で中国語の折りたたみが落ちる（この PR が塞ぐ退行そのもの）。
  // compose-review 自身の CLI も同じ理由で両方を除去する。
  // `draftedComments` も除去対象: 台帳マーカーの内容は、この投稿が実際に運ぶコメント（下でペイロードから取る）であり、
  // 呼び出し側の state JSON が「何をレビューしたか」を主張してよいものではない。
  // 【補足】分割代入（destructuring）で不要なキーを取り出し、残り（...rest）だけを使う書き方。
  // `void _dropped;` は値を「使った」ことにする慣用句。【推測】未使用変数の警告（TypeScript の
  // noUnusedLocals 等）を確実に避けるため。
  const {
    env: _dropped,
    prBodyFetcher: _droppedFetcher,
    draftedComments: _droppedDrafted,
    ...rest
  } = state;
  void _dropped;
  void _droppedFetcher;
  void _droppedDrafted;

  const r = composeReview(
    {
      ...rest,
      // The state's own claim stands on BOTH platforms and is handed
      // through RAW: compose-review's boundary deliberately refuses a
      // malformed non-boolean here, and coercing the claim to a boolean
      // first would silently drop the context-unavailable cap a
      // stringified "true" was asking for. The Aone write path forced this
      // true while its context reads were unbacked; pr-context is backed
      // now, so an Aone run's claim carries the same meaning as GitHub's —
      // "I did (or did not) read the target's existing discussion" — and
      // the same forgery posture GitHub accepts.
      // state 自身の主張（既存の議論を読んだかどうか）は両プラットフォームで有効で、「生のまま」渡す。
      // compose-review の境界は不正な非真偽値を意図的に拒否しており、先に真偽値へ変換すると、文字列化された
      // "true" が求めていた「コンテキスト取得不可」の上限（cap）が黙って失われる。Aone の書き込み経路は、
      // コンテキスト読み取りが未実装だった間これを true に強制していたが、今は pr-context が実装されたので、
      // Aone 実行の主張も GitHub と同じ意味（「対象の既存の議論を読んだ／読まなかった」）と、GitHub が許容するのと
      // 同じ偽造への姿勢を持つ。
      criticalsInline,
      suggestionsInline,
      draftedComments: comments,
    },
    cliVersion,
    attribution,
    runtimeModelId,
  );
  return {
    event: r.event,
    body: r.body,
    cappedBy: r.cappedBy,
    floorEnforced: r.floorEnforced,
    floorEnforcedEntries: r.floorEnforcedEntries ?? [],
    bodyWithoutInlineClause: r.bodyWithoutInlineClause,
    fixedFindings: r.fixedFindings,
    draftedIds: r.draftedIds,
    mintedIds: r.mintedIds,
  };
}

/** What the caller may not bring. Checked before the verdict is computed from it. （呼び出し側が持ち込んではならないもの。結論を計算する前に検査する） */
// 【補足】戻り値は問題点の文字列配列で、空なら構造上の問題なし。submit() が投稿許可と投稿先ホストの
// 検査の後、compose より前にこれを呼び、問題があれば refuse() で投稿前に終了する。
function structuralProblems(payload: ReviewPayload): string[] {
  const problems: string[] = [];

  if (!payload.commit_id) problems.push('`commit_id` is missing');

  // The review JSON is a document the model writes, and `comments` reaches
  // `.map` in the normalisation below — OUTSIDE `compose`'s try/catch. Any
  // other shape is refused here as the structured refusal the re-compose
  // loop parses, not a bare TypeError.
  // レビュー JSON はモデルが書く文書で、`comments` は下の正規化処理の `.map` に届く（`compose` の try/catch の外）。
  // 配列以外の形はここで、再 compose ループが解析できる構造化された拒否として弾き、素の TypeError にはしない。
  if (payload.comments !== undefined && !Array.isArray(payload.comments)) {
    problems.push(
      '`comments` is not an array — it is the list of findings this post ' +
        'carries; any other shape is not a list of findings.',
    );
  }
  if (
    Array.isArray(payload.comments) &&
    (payload.comments as unknown[]).some(
      (c) => c === null || typeof c !== 'object',
    )
  ) {
    problems.push(
      '`comments` entries must each be an object — a finding is a path, ' +
        'a line and a body; any other shape is not a finding.',
    );
  }

  // The verdict is not the caller's to write. Refusing is deliberate: silently
  // ignoring a hand-written `event` would let a run believe it had posted the
  // verdict it typed, and go on saying so in the terminal.
  // 結論は呼び出し側が書くものではない。拒否は意図的: 手書きの `event` を黙って無視すると、実行は自分が入力した
  // 結論を投稿したと信じ込み、ターミナルでもそう言い続けてしまう。
  if (payload.event !== undefined || payload.body !== undefined) {
    problems.push(
      'the payload carries `event`/`body`. Those are computed here, from ' +
        '`state` and from the comments you attached — they are not inputs. ' +
        'Remove them. (A run that skipped `compose-review` and typed its own ' +
        'Approve is exactly what this refuses.)',
    );
  }
  // `== null`, not `=== undefined`. A payload with `"state": null` cleared the
  // strict check, and `compose`'s `?? {}` then collapsed it to an empty state —
  // which composes into a review whose footer names no model and whose caps come
  // from nowhere. The verdict would still have been posted.
  // `=== undefined` ではなく `== null` を使う。`"state": null` のペイロードは厳密比較を通過し、`compose` の
  // `?? {}` で空の state に潰れていた。それはフッターにモデル名が無く、上限の根拠も無いレビューになるが、
  // それでも結論は投稿されてしまっていた。
  // 【補足】JS の `== null` は null と undefined の両方に一致する（Java には無い緩い等価比較の定番用法）。
  if (payload.state == null) {
    problems.push(
      '`state` is missing — the verdict is computed from it. It is the same ' +
        'object `compose-review` takes: the body Criticals, the discarded ' +
        'suggestions, the cannot-tell blockers, the unreviewed dimensions, the ' +
        '`planPath`, the presubmit flags and the model id.',
    );
  }
  if (
    payload.state?.criticalsInline !== undefined ||
    payload.state?.suggestionsInline !== undefined
  ) {
    problems.push(
      '`state.criticalsInline` / `state.suggestionsInline` are counted from the ' +
        '`comments` you attached, not taken from you. Remove them.',
    );
  }
  return problems;
}

/**
 * The carried ledger id of a DRAFTED comment as the CONTRADICTION GATE
 * reads it: the union of both projections — as authored, and as the
 * attribution-off post strips it (`stripForUnattributedPost` removes the
 * severity marker and a forged footer, which can EXPOSE an id the drafted
 * body hides behind a hard break).
 *
 * A SUPERSET of what the rest of the pipeline acts on, deliberately, and
 * that direction is the invariant: the ledger builder and `stampCarriedId`
 * both read the drafted projection, so a strip-only id is fresh work to
 * them — minted a new id, stamped, posted inline — while the POSTED body
 * still visibly leads with the old one. A pass that also ruled that old id
 * fixed would resolve its thread beside a comment publicly re-asserting
 * it, which is exactly the self-contradiction `refuse` exists to stop. The
 * gate therefore refuses on either projection; nothing downstream may see
 * an id this read cannot (#9940 review, round 30).
 *
 * 日本語
 * 矛盾ゲートが読む、「下書き」コメントの引き継ぎ台帳 ID: 2 つの射影（projection）の和集合 —
 * 書かれたままのものと、帰属表示なし投稿で除去した後のもの（`stripForUnattributedPost` は重大度マーカーと
 * 偽造フッターを除くので、下書き本文が強制改行の後ろに隠した ID が「露出」し得る）。
 *
 * 意図的にパイプラインの他の部分が扱うものの「上位集合（superset）」であり、この向きが不変条件である:
 * 台帳の構築処理も `stampCarriedId` も下書き側の射影を読むので、除去後にだけ現れる ID はそれらにとって新規の仕事
 * （新しい ID を発行し、刻印し、インラインに投稿）になる。一方で「投稿された」本文は見た目上まだ古い ID で始まる。
 * 同じ処理でその古い ID を修正済みとも判定すると、それを公に再主張するコメントの横でスレッドを解決してしまう。
 * これはまさに `refuse` が止めるべき自己矛盾である。したがってゲートはどちらの射影でも拒否し、下流がこの読み取りで
 * 見えない ID を見ることはない（#9940 レビュー第 30 ラウンド）。
 */
function carriedInEitherProjection(
  body: string | undefined,
): { id: string; fixInduced: boolean } | null {
  const drafted = body ?? '';
  return (
    carriedFindingOf(drafted) ??
    carriedFindingOf(stripReviewFooter(stripForUnattributedPost(drafted)))
  );
}

/**
 * The per-comment shape checks the consistency gate refuses. One statement,
 * two readers: `inconsistencies` reports them as the loud refusal, and the
 * Aone anchor gate consults them to decide a comment is too malformed to
 * anchor and must be LEFT to that refusal instead of relocated/discarded.
 * Both boundaries must agree on what is too malformed to anchor, or a shape
 * the gate disposes is a refusal the operator never hears — so the list is
 * written once here and any future shape rule lands in both places at once.
 *
 * 日本語
 * 整合性ゲートが拒否する、コメントごとの形の検査。1 つの定義を 2 つの読み手が使う: `inconsistencies` はそれらを
 * 目立つ拒否として報告し、Aone のアンカーゲートは、コメントがアンカーするには不正すぎるので移動・破棄せず
 * その拒否に「任せる」べきかを判断するのに参照する。両方の境界が「アンカーするには不正すぎる」の定義で一致しないと、
 * ゲートが処分した形が利用者に届かない拒否になってしまう。だからここに一度だけ書き、今後の形の規則は両方に同時に入る。
 */
function commentShapeProblems(
  c: ReviewComment,
  i: number,
  attribution: boolean,
): string[] {
  const problems: string[] = [];
  const at = `comments[${i}]`;
  // `path` must be a non-empty STRING — a truthy non-string (a number, an
  // object) is not a path the write seam can post, and `!c.path` alone lets
  // it through to the platform.
  // `path` は空でない「文字列」でなければならない。真値の非文字列（数値やオブジェクト）は書き込み処理が投稿できる
  // パスではなく、`!c.path` だけではそれがプラットフォームまで通ってしまう。
  if (typeof c.path !== 'string' || c.path === '') {
    problems.push(`${at} has no \`path\``);
  }
  if (!c.body) problems.push(`${at} has no \`body\` — an empty comment`);

  // The verdict above was counted from these markers, so a body carrying
  // neither weighed nothing in it. Step 6 already refuses unmarked drafts,
  // but the skill's own re-compose instruction expects the comment set to
  // churn after Step 6 — and a marker lost in that churn reaches exactly
  // this boundary, the one that posts. A blocker that weighs nothing
  // approves the review it should block.
  // 上の結論はこれらのマーカーから数えたので、どちらも持たない本文は結論に何の重みも持たない。Step 6 は既に
  // マーカーなしの下書きを拒否するが、スキル自身の再 compose 指示は Step 6 の後にコメント集合が変わることを前提に
  // しており、その変動で失われたマーカーはまさにこの境界（投稿する境界）に届く。重みを持たないブロッカーは、
  // 本来ブロックすべきレビューを承認させてしまう。
  if (c.body && severityOf(c) === null) {
    problems.push(
      `${at} opens with neither ${CRITICAL_PREFIX} nor ` +
        `${SUGGESTION_PREFIX} — the verdict counts comments by their ` +
        `severity marker, and an unmarked one weighs nothing in it`,
    );
  }

  // A body that renders as nothing is the empty case wearing scaffolding.
  // The check runs the FULL post-transform chain (plus the canonical
  // footer that normalize may have appended) and projects through
  // rendersAsNothing: whitespace-only, Cf-only, HTML-comment-only, and
  // hollowed-fence residue all render as nothing on GitHub, and a
  // scaffolded-but-invisible comment that posts counts toward the verdict
  // and re-promotes as an unanswerable blocker.
  // 何も描画されない本文は、足場（マーカー等）をまとった空の場合と同じ。検査は投稿前の変換チェーン全体
  // （normalize が付けた正規フッターも含む）を通して rendersAsNothing で判定する: 空白のみ、Cf（書式制御文字）のみ、
  // HTML コメントのみ、中身の抜けたフェンスの残骸は、どれも GitHub 上で何も表示されない。足場だけで不可視のコメントが
  // 投稿されると結論の件数に入り、答えようのないブロッカーとして再昇格してしまう。
  if (c.body && severityOf(c) !== null) {
    const stripped = stripReviewFooter(stripForUnattributedPost(c.body));
    if (rendersAsNothing(stripped)) {
      problems.push(
        `${at} renders as nothing (marker-only, empty comment, or ` +
          `otherwise invisible) — redraft it with the finding's description`,
      );
    } else if (!attribution && swallowsAppendedMarker(stripped)) {
      // The prefix strip can move a fence delimiter to line-leading
      // position on a draft whose delimiter sat mid-line; the unclosed
      // fence then swallows the appended invisible marker as visible
      // code and the claim into its info string. The exposure is
      // created by the strip, so the check runs on the post-strip
      // shape, mirroring the fence refusal the body lists apply.
      // 接頭辞の除去によって、行の途中にあったフェンス区切りが行頭に移ることがある。すると閉じていないフェンスが、
      // 末尾に付けた不可視マーカーを可視のコードとして、主張を info 文字列として飲み込む。この露出は除去で生じるので、
      // 本文一覧に適用するフェンス拒否と同様に、除去後の形で検査する。
      problems.push(
        `${at} leaves a code fence open in its posted shape — the ` +
          `invisible marker this mode appends would post inside it as ` +
          `visible code. Redraft it quoting the code inline or ` +
          `indented instead`,
      );
    }
  }

  if (!isDiffLine(c.line)) {
    problems.push(
      `${at} has no usable \`line\` (${JSON.stringify(c.line)}) — a line is a ` +
        `positive whole number; resolve its anchor first`,
    );
  }

  // A multi-line comment without both side fields is a 422 that takes the
  // whole review with it. `start_line` must also *be* a line, and must come
  // before the line it ends on.
  // 両方の side フィールドが無い複数行コメントは 422 となり、レビュー全体を道連れにする。`start_line` も行番号で
  // なければならず、終了行より前でなければならない。
  if (c.start_line !== undefined) {
    if (!isDiffLine(c.start_line)) {
      problems.push(
        `${at} has a \`start_line\` of ${JSON.stringify(c.start_line)}, ` +
          `which is not a positive whole number`,
      );
    } else if (isDiffLine(c.line) && c.start_line > c.line) {
      problems.push(
        `${at} starts at ${c.start_line} and ends at ${c.line} — a range ` +
          `cannot end before it begins`,
      );
    }
    if (c.side !== 'RIGHT' || c.start_side !== 'RIGHT') {
      problems.push(
        `${at} sets \`start_line\` without \`side\` and ` +
          `\`start_side\` — GitHub 422s the entire review`,
      );
    }
  }
  return problems;
}

// 【補足】inconsistencies: 投稿直前の最終ゲート。(1) `fixed` 判定と再報告の矛盾（同じ ID を「修正済み」かつ
// 「まだ残っている」と同時に主張していないか）、(2) 計算した event の妥当性、(3) 各コメントの形（GitHub が 422 に
// するもの）を検査し、問題の一覧を返す。submit() から呼ばれ、空でなければ refuse() で投稿を止める。
function inconsistencies(
  payload: ReviewPayload,
  event: string,
  attribution: boolean,
  /**
   * The model-authored index of each comment, once a removal ahead of
   * this gate has renumbered the array — the refusal cites the authored
   * index, the one that names the culprit in the model's own payload
   * JSON, not its post-removal position.
   *
   * 日本語
   * このゲートより前の除去で配列の番号が振り直された後の、各コメントのモデルが書いた時点の添字。拒否メッセージは
   * 除去後の位置ではなく、モデル自身のペイロード JSON で原因を指す「書かれた時点の添字」を示す。
   */
  authoredIndices?: number[],
  /**
   * Step 6's `fixed` rulings (validated by the compose), beside the payload
   * AS THE MODEL AUTHORED IT. A ruling retires a finding; a re-report under
   * the same id re-asserts it as standing; one payload doing both has ruled
   * one finding two ways. Posted, the pair would reply "fixed" into the
   * very thread its re-report just revived (an Aone-relocated Critical
   * would carry the id into the ledger beside the closed thread); left
   * unposted by a reroute or a discard, it is still the model's own state
   * contradicting itself, and the re-compose loop is told which comment to
   * settle. The gate refuses exactly the RE-REPORTS: the channels
   * whose ids the ledger builder carries, read through the same
   * readback it applies — a drafted comment's claim line
   * (`**[Critical]** R1-2: …`, `carriedFindingOf`), a body Critical
   * leading with its id (`bodyCriticalClaim`), and a deferred
   * Critical's title, which the relocation leg carries into the body
   * renumbered — plus a ruling naming an id this same pass MINTS,
   * the round-off-by-one. It reads the comments the
   * model authored rather than the posting set, so a comment the Aone
   * anchor gate degraded or the floor enforcement rerouted still counts
   * as the assertion it is, and the refusal cites the index in the model's
   * own payload JSON — the one the re-compose loop fixes against.
   *
   * Nothing else is a channel. A retired id MENTIONED in prose — a
   * cannot-tell about the fix, a duplicate-drop note, a Suggestion
   * deferral's title or path (a Critical deferral is the relocation
   * channel above), a downgrade reason, a budget-gap line, a `by`
   * clause naming a sibling — is a cross-reference, not a re-report:
   * the ledger does not carry it, the next round rules on nothing
   * under it, and the thread it names is legitimately closed. A
   * token scan over such text refused self-consistent payloads over
   * prose no re-compose could redraft (a transcript-derived gap line)
   * and over text the body never rendered (#9940 review, round 6);
   * prose stays the model's responsibility — the ruling section of
   * SKILL.md — and fails open here.
   *
   * 日本語
   * compose が検証した Step 6 の `fixed` 判定と、モデルが「書いたままの」ペイロード。判定は指摘を引退させ、
   * 同じ ID での再報告はそれをまだ有効だと再主張する。両方を行う 1 つのペイロードは、1 つの指摘を 2 通りに判定している。
   * 投稿すれば、再報告が復活させたまさにそのスレッドに「修正済み」と返信することになる（Aone で移動した Critical なら、
   * 閉じたスレッドの横で ID を台帳へ運ぶ）。経路変更や破棄で投稿されなくても、モデル自身の状態が自己矛盾していることに
   * 変わりはなく、再 compose ループにはどのコメントを決着させるべきかを伝える。ゲートが拒否するのはまさに「再報告」:
   * 台帳構築処理が ID を運ぶ経路を、同じ読み戻し処理で読む — 下書きコメントの主張行（`**[Critical]** R1-2: …`、
   * `carriedFindingOf`）、ID で始まる本文 Critical（`bodyCriticalClaim`）、移動処理が番号を振り直して本文へ運ぶ
   * 見送り Critical の題名 — に加え、同じ処理が「新規発行」する ID を名指しする判定（ラウンドの 1 つずれ）も拒否する。
   * 投稿対象ではなくモデルが書いたコメントを読むので、Aone アンカーゲートが格下げしたり下限適用が経路変更したりした
   * コメントも、本来の主張として数えられ、拒否は再 compose ループが修正の基準にするモデル自身の JSON の添字を示す。
   *
   * それ以外は経路ではない。散文で「言及」された引退済み ID — 修正についての判断不能項目、重複除去の注記、
   * Suggestion の見送り題名やパス（Critical の見送りは上の移動経路）、格下げ理由、予算不足の行、兄弟を名指す
   * `by` 句 — は相互参照であって再報告ではない。台帳はそれを運ばず、次のラウンドもその下で何も判定せず、
   * 名指されたスレッドは正当に閉じている。そうした文章をトークン走査すると、再 compose で書き直せない散文
   * （トランスクリプト由来の不足行）や本文に描画されない文章のせいで、自己整合したペイロードを拒否してしまった
   * （#9940 レビュー第 6 ラウンド）。散文はモデルの責任（SKILL.md の判定の節）であり、ここでは素通し（fail open）にする。
   */
  fixedFindings: FixedFinding[] = [],
  authored?: { comments: ReviewComment[]; bodyCriticals: unknown },
  /**
   * The ids this pass MINTS fresh — the ledger's own account, never the
   * carried ones. A fixed ruling retires an EARLIER finding, so one naming
   * a minted id is the round-off-by-one this gate polices (#9940 review).
   *
   * 日本語
   * この処理が新規に発行する ID（台帳自身の記録で、引き継いだものは含まない）。修正済み判定は「以前の」指摘を
   * 引退させるものなので、新規発行 ID を名指しする判定は、このゲートが取り締まるラウンドの 1 つずれである（#9940 レビュー）。
   */
  mintedIds: readonly string[] = [],
  /**
   * The floor enforcement's rerouted entries, each beside the authored
   * index of the drafted comment it records. The RETITLED record is
   * scanned, not the drafted body: the reroute collapses the whole
   * marker-stripped body into the title, so a carried id the claim line
   * hid on a later line (`**[Critical]** [fails-closed] [new-surface]\n
   * R1-2: …`) leads the record — the shape the comment leg's claim-line
   * read cannot see (#9940 review, round 14).
   *
   * 日本語
   * 下限適用が経路変更した項目と、それが記録する下書きコメントの書かれた時点の添字の組。走査するのは下書き本文ではなく
   * 「題名を付け直した記録」: 経路変更はマーカー除去後の本文全体を題名にまとめるので、主張行の後の行に隠れていた
   * 引き継ぎ ID（`**[Critical]** [fails-closed] [new-surface]\n R1-2: …`）が記録の先頭に来る。これはコメント側の
   * 主張行の読み取りでは見えない形である（#9940 レビュー第 14 ラウンド）。
   */
  floorRerouted: ReadonlyArray<{ entry: DeferredEntry; at: number }> = [],
): string[] {
  const problems: string[] = [];
  const comments = payload.comments ?? [];

  if (fixedFindings.length > 0) {
    const fixedIds = new Set(fixedFindings.map((f) => f.id));
    const contradiction = (at: string, id: string): string =>
      `${at} re-posts ${id}, which \`state.fixedFindings\` rules fixed — ` +
      `a finding is either still standing (re-reported under its id) or ` +
      `fixed (retired); rule it one way`;
    // A fixed ruling retires a PREVIOUS round's entry. An id this same
    // pass mints for a fresh finding — inline or body-Critical — cannot
    // be one: the ruling would resolve nothing on the PR while this pass
    // opens the id's thread as a standing defect, and the next round
    // rules on it as a live defect nobody fixed (#9940 review).
    // 修正済み判定は「前の」ラウンドの項目を引退させる。同じ処理が新しい指摘（インラインまたは本文 Critical）のために
    // 発行する ID はそれに該当し得ない: 判定は PR 上で何も解決せず、この処理はその ID のスレッドを有効な欠陥として開き、
    // 次のラウンドは誰も直していない有効な欠陥として判定することになる（#9940 レビュー）。
    for (const id of mintedIds) {
      if (fixedIds.has(id)) {
        problems.push(
          `state.fixedFindings rules ${id} fixed, but this same pass ` +
            `mints ${id} for a fresh finding — a fixed ruling retires a ` +
            `previous round's entry; rule the new finding itself`,
        );
      }
    }
    // The drafted comments as authored: every one the model wrote, at
    // its authored index. Without the authored set (a caller that ran
    // no removal) the posting set IS the authored set.
    // 書かれたままの下書きコメント: モデルが書いたすべてを、書かれた時点の添字で。書かれた集合が渡されない場合
    // （除去を行わない呼び出し側）は、投稿対象がそのまま書かれた集合である。
    const drafted = authored?.comments ?? comments;
    drafted.forEach((c, i) => {
      const carried = carriedInEitherProjection(c.body);
      if (carried !== null && fixedIds.has(carried.id)) {
        problems.push(
          contradiction(
            `comments[${authored ? i : (authoredIndices?.[i] ?? i)}]`,
            carried.id,
          ),
        );
      }
    });
    // The still-standing re-post's other channel — Step 6's rule for an
    // UNANCHORABLE carried finding sends it to the body with its id, and
    // buildLedger carries it from there. The same read the builder
    // performs: the entries pass through compose's ingestion first — the
    // collapsed one-line shape whose rejoined forged footer span strips,
    // where the raw multi-line entry can hide the id behind a hard break
    // (#9940 review) — and the id LEADS the entry, or the entry carries
    // none. Ingestion is index-preserving, so the refusal cites the
    // authored position; a field compose itself refuses carries nothing
    // this gate could contradict.
    // まだ有効な再投稿のもう一つの経路 — Step 6 の規則では、アンカーできない引き継ぎ指摘は ID 付きで本文へ送られ、
    // buildLedger がそこから運ぶ。構築処理と同じ読み取りを行う: 項目はまず compose の取り込み処理を通る（複数行の生の
    // 項目は強制改行の後ろに ID を隠せるが、取り込み後の 1 行形では連結された偽造フッター部分が除去される、#9940 レビュー）。
    // そして ID が項目の先頭に来るか、さもなければ ID を持たない。取り込みは添字を保つので拒否は書かれた位置を示し、
    // compose 自身が拒否するフィールドは、このゲートが矛盾と判定できるものを何も運ばない。
    const ingestedCriticals = tryIngestBodyCriticals(
      authored ? authored.bodyCriticals : payload.state?.bodyCriticals,
    );
    ingestedCriticals?.forEach((entry, i) => {
      const { id } = bodyCriticalClaim(entry);
      if (id !== undefined && fixedIds.has(id)) {
        problems.push(contradiction(`state.bodyCriticals[${i}]`, id));
      }
    });
    // The deferral channel — EVERY entry, whatever its severity. A
    // deferred Critical is RELOCATED into the composed body's Criticals,
    // and the relocation's `path:line — [source]` prefix strips the
    // carried id from position 0 — buildLedger carries the claim
    // renumbered, and no scan above sees the id. A deferred Suggestion
    // is not relocated, but it is still a finding channel: the body's
    // deferral list publishes its title as a standing (deferred) claim,
    // `deferredCount` counts it as a finding, and the closure mint reads
    // its id-bearing title as a re-post of the entry it names — severity,
    // path and wording are irrelevant to that readback. So the gate reads
    // the same population the mint reads, or one pass could resolve the
    // thread as fixed while the body re-voices the claim deferred and the
    // mint carries its lineage (#9940 review, rounds 12 and 21). An
    // id-less title still names nothing and posts.
    // 見送り（deferral）経路 — 重大度に関係なく「すべての」項目。見送られた Critical は合成本文の Critical 一覧へ
    // 「移動」され、その `path:line — [source]` 接頭辞が位置 0 の引き継ぎ ID を剥ぎ取る。buildLedger は主張を
    // 振り直した番号で運び、上のどの走査も ID を見ない。見送られた Suggestion は移動されないが、それでも指摘の経路である:
    // 本文の見送り一覧はその題名を有効な（見送り中の）主張として公開し、`deferredCount` は指摘として数え、閉鎖時の
    // 発行処理は ID を含む題名を、それが名指す項目の再投稿として読む（重大度・パス・文言はその読み戻しに無関係）。
    // だからゲートは発行処理と同じ集合を読む。さもなければ 1 回の処理で、スレッドを修正済みとして解決しつつ本文では
    // 見送り中の主張として再表明し、発行処理がその系譜を運ぶことになる（#9940 レビュー第 12・21 ラウンド）。
    // ID の無い題名は何も名指さないので、そのまま投稿される。
    toDeferredEntries(payload.state?.deferredSuggestions).forEach((e, i) => {
      // Through the head-slot tokeniser's own id read — the same read the
      // closure mint applies: a title leading with its axis tags still
      // names the claim it re-posts (#10291), and so does one leading
      // with a SOURCE tag (`[probe] R1-1: …`) — the anchored read over
      // `.stripped` kept the source tag at position 0 and missed exactly
      // that shape (#9940 review, rounds 12 and 15).
      // 先頭スロットのトークナイザー自身の ID 読み取り（閉鎖時の発行処理と同じ読み取り）を通す: 軸タグで始まる題名も
      // 再投稿する主張を名指しており（#10291）、ソースタグ（`[probe] R1-1: …`）で始まる題名も同様。`.stripped` に対する
      // 行頭固定の読み取りでは、ソースタグが位置 0 に残り、まさにその形を見逃していた（#9940 レビュー第 12・15 ラウンド）。
      const id = readClaimHead(e.title).id;
      if (id !== undefined && fixedIds.has(id)) {
        problems.push(contradiction(`state.deferredSuggestions[${i}]`, id));
      }
    });
    // The floor reroute's leg — the CLI's own deferrals, beside the
    // model-written channel above, and every entry of it for the same
    // reason: a rerouted comment leaves the posting set but still lands
    // in the body's deferral list as a standing assertion the closure
    // mint reads as a re-post; a rerouted Critical's record title is
    // where a below-the-claim-line carried id surfaces. Same head-slot
    // id read as the legs above, refusing with the authored comment
    // index the comment leg cites (#9940 review, rounds 14 and 21).
    // 下限による経路変更の経路 — 上のモデルが書いた経路と並ぶ CLI 自身の見送りで、同じ理由ですべての項目を読む:
    // 経路変更されたコメントは投稿対象から外れるが、本文の見送り一覧に有効な主張として載り、閉鎖時の発行処理は
    // それを再投稿として読む。経路変更された Critical の記録題名は、主張行より下にあった引き継ぎ ID が現れる場所である。
    // 上と同じ先頭スロットの ID 読み取りを使い、コメント側が示すのと同じ書かれた時点の添字で拒否する
    // （#9940 レビュー第 14・21 ラウンド）。
    for (const { entry, at } of floorRerouted) {
      if (entry === undefined) continue;
      const id = readClaimHead(entry.title).id;
      // A rerouted comment whose id already LEADS its claim line was named
      // by the comment leg above with the identical text — one refusal
      // line per contradiction (#9940 review, audit).
      // ID が既に主張行の先頭にある経路変更コメントは、上のコメント側で同一の文面で指摘済み。
      // 矛盾 1 件につき拒否行は 1 行にする（#9940 レビュー、監査）。
      const line = contradiction(`comments[${at}]`, id ?? '');
      if (id !== undefined && fixedIds.has(id) && !problems.includes(line)) {
        problems.push(line);
      }
    }
  }

  if (!EVENTS.has(event)) {
    // Unreachable through `composeReview`, which returns one of the three. Kept
    // because "unreachable" is a claim about today's code, and this is the last
    // thing standing between a bad payload and a public write.
    // 3 種のいずれかを返す `composeReview` 経由では到達しない。それでも残すのは、「到達しない」は今日のコードに
    // ついての主張にすぎず、これが不正なペイロードと公開書き込みの間に立つ最後の砦だから。
    problems.push(
      `computed \`event\` is ${JSON.stringify(event)}; GitHub accepts only ` +
        `${[...EVENTS].join(', ')}`,
    );
  }

  // Everything below is a shape GitHub 422s — and a 422 is all-or-nothing, so
  // each of these discards every blocker in the review along with itself. The
  // API is the wrong place to find out.
  // 以下はすべて GitHub が 422 にする形。422 は全部か無しかなので、どれか 1 つでもあるとレビューのブロッカーが
  // すべて一緒に捨てられる。API で初めて気付くのでは遅い。
  comments.forEach((c, i) => {
    problems.push(
      ...commentShapeProblems(c, authoredIndices?.[i] ?? i, attribution),
    );
  });
  return problems;
}

// 【補足】SubmitRunOptions: 利用者の設定（settings.json の review.*）から来る値。CLI の handler で
// operatorReviewSettings() から読み、runSubmit() に渡す。
interface SubmitRunOptions {
  /** Append the model/version attribution footer (the `review.attribution` setting). （モデル/バージョンの帰属フッターを付けるか。`review.attribution` 設定） */
  attribution?: boolean;
  /** The standing `review.comment` setting, for the authorization gate. （常設の `review.comment` 設定。許可ゲートで使う） */
  defaultComment?: boolean;
  /**
   * The standing `review.severityFloor` setting, raw — handed to the
   * authorization gate's args re-parse so the floor enforcement below can
   * prefer the OPERATOR'S recorded floor over the state's transcription.
   *
   * 日本語
   * 常設の `review.severityFloor` 設定（生の値）。許可ゲートの引数再解析に渡し、下の下限適用が state に
   * 書き写された値より「利用者が記録した」下限を優先できるようにする。
   */
  defaultSeverityFloor?: string;
}

/**
 * A refusal, made terminal: `refuse` never returns, so a gate that has
 * said no cannot fall through toward the write. The exit-3 helper used
 * to return and rely on every call site adding its own `return;` —
 * leaving the guarantee to convention, the thing this file exists to
 * stop believing.
 *
 * 日本語
 * 拒否を終端化したもの: `refuse` は決して戻らないので、「ノー」と言ったゲートが書き込みへ素通りすることはない。
 * かつての exit-3 ヘルパーは戻り値を返し、各呼び出し箇所が自分で `return;` を書くことに頼っていた。
 * 保証を慣習に委ねることこそ、このファイルが信じるのをやめるために存在するものだった。
 * 【補足】`refuse` の戻り値型 `never` は「正常に戻らない」ことを表す TypeScript の型。例外で抜けるので、
 * 呼び出し後のコードは型上も到達不能として扱われる。例外は runSubmit() の catch で受け取る。
 */
class SubmitRefusal extends Error {
  constructor(
    message: string,
    readonly reason: string,
  ) {
    super(message);
    this.name = 'SubmitRefusal';
  }
}

function refuse(message: string, reason: string): never {
  throw new SubmitRefusal(message, reason);
}

// 【補足】runSubmit: 公開エントリポイント。submitCommand.handler と submit.test.ts / submit-aone.test.ts から呼ばれる。
// 内部の submit() を実行し、SubmitRefusal（意図的な拒否）だけを捕まえて統一形式で出力する。
// それ以外の例外（入力不正や API 失敗など）はそのまま上へ投げる。
export function runSubmit(
  args: SubmitArgs,
  cliVersion = 'unknown',
  opts: SubmitRunOptions = {},
): void {
  try {
    submit(args, cliVersion, opts);
  } catch (err) {
    if (!(err instanceof SubmitRefusal)) throw err;
    // Every refusal in this command speaks one shape: a stderr line, the
    // `{"posted": false}` JSON on stdout, exit 3. Written ONCE here for
    // every gate — Step 7 treats it as a complete, correct outcome; a
    // refusal escaping as a thrown failure would surface as a failed
    // command an agent might retry or route around.
    // このコマンドのすべての拒否は 1 つの形で表す: 標準エラーに 1 行、標準出力に `{"posted": false}` の JSON、
    // 終了コード 3。すべてのゲート分をここで「一度だけ」書く。Step 7 はこれを完全で正しい結果として扱う。
    // 拒否が例外として漏れると失敗したコマンドとして見え、エージェントが再試行したり回避策を探したりしかねない。
    writeStderrLine(err.message);
    writeStdoutLine(
      JSON.stringify({ posted: false, reason: err.reason }, null, 2),
    );
    process.exitCode = 3;
  }
}

// 【補足】submit: 投稿処理の本体（同期）。大まかな流れ:
//   1. --repo / --pr の形を検査し、レビュー JSON を読む。
//   2. 投稿許可（authorization）を検査し、拒否なら refuse()。
//   3. 投稿先プラットフォーム（GitHub か Aone か）とホストを、明示フラグ → 記録 → cwd の origin の順で決める。
//   4. ペイロードの構造検査（structuralProblems）、コメントの正規化、compose による event/body 計算、
//      重大度下限の適用、矛盾・形の検査（inconsistencies）を行う。
//   5. dry-run でなければ GitHub（gh api）または Aone へ投稿し、スレッド解決と受領記録の保存を行う。
function submit(
  args: SubmitArgs,
  cliVersion: string,
  opts: SubmitRunOptions,
): void {
  const { attribution = true, defaultComment = false } = opts;

  // The repo goes straight into the API path. A malformed value does not fail
  // safely — it fails as a confusing 404 from a URL nobody meant to build.
  // repo はそのまま API のパスに入る。不正な値は安全に失敗せず、誰も意図しない URL からの紛らわしい 404 として失敗する。
  if (!isOwnerRepo(args.repo)) {
    throw new Error(
      `--repo ${JSON.stringify(args.repo)} is not <owner>/<repo>.`,
    );
  }
  // yargs' `type: 'number'` hands through NaN, 0, -1, 3.5 and Infinity, each of
  // which builds a URL nobody meant and comes back as a puzzling 404.
  // yargs の `type: 'number'` は NaN、0、-1、3.5、Infinity をそのまま通し、どれも意図しない URL を作って不可解な 404 になる。
  // 【補足】PR 番号も「正の整数」なので、行番号用の isDiffLine を流用している。
  if (!isDiffLine(args.pr)) {
    throw new Error(
      `--pr ${JSON.stringify(args.pr)} is not a pull request number.`,
    );
  }

  let payload: ReviewPayload;
  try {
    payload = JSON.parse(readFileSync(args.review, 'utf8'));
  } catch (err) {
    throw new Error(
      `Cannot read review JSON ${args.review}: ${(err as Error).message}`,
    );
  }

  const auth = authorization(args, defaultComment);
  if (!auth.ok) {
    // Not an error the caller can retry around — a refusal it must accept. The
    // findings are not lost: they are in the terminal output and the saved
    // report, and the user can ask for them to be posted.
    // The advice must match the refusal class, or it misdirects the retry —
    // and it branches on the gate's structural `cls`, never on the refusal
    // text: `why` embeds the operator's verbatim recorded arguments, and any
    // marker string can itself appear inside that quoted record. A
    // `--topology minimal` refusal is its own class: the record bound this
    // target on every axis, so the binding arm's "Nothing recorded…"
    // preamble and "a review invoked naming it" remedy are both wrong on it
    // — the remedy re-refuses while the topology stands — and its other
    // remedy, `--user-authorized`, mechanically posts what the topology
    // bars. The topology arm restates the refusal's own remedy and names the
    // comment source a re-run still needs — the canonical minimal record
    // carries none, and the bare re-run re-refuses without it. The gate
    // otherwise refuses either because comment was never requested, or
    // because nothing recorded authorises this target — a binding miss, or
    // no recorded arguments at all. The last arm's preamble stays neutral
    // ("Nothing recorded…") because a setting-driven missing-args refusal
    // lands here too, and "The recorded arguments do not bind" would
    // contradict its `why` ("no review arguments were recorded").
    // `--comment` cannot fix that class — the flag stands in for nothing a
    // target binding needs, and the `review.comment` setting already stood
    // in for the flag on exactly those refusals — so advising it there buys
    // the futile retry loop authorization.ts's refusal wording exists to
    // prevent.
    // 呼び出し側が回避して再試行できるエラーではなく、受け入れるべき拒否である。指摘は失われない: ターミナル出力と
    // 保存済みレポートにあり、ユーザーは投稿を依頼できる。
    // 助言は拒否の分類に合っていなければならず、さもなければ再試行を誤った方向へ導く。分岐はゲートの構造化された `cls`
    // で行い、拒否の文面では決して行わない: `why` は利用者が記録した引数を逐語で埋め込むので、どんな目印の文字列も
    // その引用された記録の中に現れ得る。`--topology minimal` による拒否は独自の分類である: 記録はあらゆる軸でこの対象に
    // 結び付いているので、結び付き分岐の「Nothing recorded…」という前置きも「対象を名指してレビューを起動せよ」という
    // 対処も誤り（topology が有効な限り再拒否される）で、もう一つの対処 `--user-authorized` は topology が禁じる投稿を
    // 機械的に行ってしまう。topology 分岐は拒否自身の対処を言い直し、再実行に必要なコメント元を示す（正規の minimal 記録は
    // それを持たず、素の再実行はそれ無しでは再拒否される）。それ以外でゲートが拒否するのは、コメントが要求されなかったか、
    // 記録のどれもこの対象を許可していないか（結び付きの不一致、または記録された引数がまったく無い）のどちらか。
    // 最後の分岐の前置きを中立（「Nothing recorded…」）に保つのは、設定起因の引数欠落の拒否もここに来るからで、
    // 「記録された引数が結び付かない」と書くと、その `why`（「レビュー引数が記録されていない」）と矛盾する。
    // `--comment` ではその分類を直せない（フラグは対象の結び付きに必要なものを何も代替せず、`review.comment` 設定が
    // まさにその拒否で既にフラグを代替していた）。そこで勧めると、authorization.ts の拒否文言が防ごうとしている
    // 無益な再試行ループを招く。
    const advice =
      auth.cls === 'topology'
        ? `This is the correct outcome of a review run under ` +
          `\`--topology minimal\` — the arm posts nothing at any effort. ` +
          `Report the findings in the terminal and stop. Re-run the review ` +
          `without \`--topology minimal\` — with posting requested ` +
          `(\`--comment\` or the \`review.comment\` setting) — to make ` +
          `posting available.`
        : auth.cls === 'comment-not-requested'
          ? `This is the correct outcome of a review the user did not ask ` +
            `to publish — report the findings in the terminal and stop. ` +
            `Re-run with \`--comment\`, or pass --user-authorized only ` +
            `after the user has asked, in a message they typed, for this ` +
            `review to be published.`
          : `Nothing recorded authorises binding this target — report the ` +
            `findings in the terminal and stop. Posting to this pull ` +
            `request needs a review invoked naming it, or --user-authorized ` +
            `after the user has asked, in a message they typed, for this ` +
            `review to be published.`;
    refuse(
      `REFUSED to post to ${args.repo}#${args.pr}: ${auth.why}.\n` +
        `Posting is a public, irreversible write, and this run has no ` +
        `authorisation for one. ${advice}`,
      auth.why,
    );
  }

  // Which PLATFORM this write lands on. Evidence precedence mirrors the
  // registry's documented detection order — an EXPLICIT host flag, else
  // the recorded binding, else the cwd probe — with four write-specific
  // disciplines:
  //  - The predicate is the CANONICAL Aone pair, not the family wildcard:
  //    `*.alibaba-inc.com` also names GitHub Enterprise instances (an
  //    org's `ghe.alibaba-inc.com`), and an irreversible write must not
  //    take the a1 path on a family resemblance.
  //  - The ambient GH_HOST export is NEVER consulted here. It is a
  //    GitHub-ROUTING variable; a read would never detect Aone from it
  //    (detectPlatformKind does not read it), and a write that did could
  //    READ from one platform and WRITE to another.
  //  - The FAST path with no host evidence at all — a recording that
  //    names no host (a bare-MR-number recording without `--host`), or NO
  //    recording found (writeSkillArgs never throws, recordings are
  //    cwd-relative — a publish invoked from another directory finds
  //    nothing) — fails CLOSED and names the remedy (`--host`), which
  //    this gate honours: an explicit flag on the re-run is platform
  //    proof, so it lifts the refusal instead of meeting it again. The
  //    cwd probe may still decide a SLOW-path publish — that path reads
  //    the current session's own recording, so it is same-session by
  //    construction and the cwd names the clone the review ran in. The
  //    ONE slow-path shape that is not — a session-less caller reading a
  //    `--skill-args` override, another cwd's record — fails closed on
  //    its hostless form too: the probe names submit's clone there, not
  //    the review's.
  //  - An explicit `--host` and a recorded host are ONE evidence chain
  //    about where the reviewed target lives: the flag FILLS the gap
  //    when the recording names no host (the remedy above), it does not
  //    override the recording's answer. Two hosts that are not the same
  //    platform (through hostsEquivalent, so the Aone web/git alias
  //    passes) name a contradiction — the review ran on one, and the
  //    write would land on the other's same-named repo — so the gate
  //    refuses instead of choosing. The recorded host is the user's own
  //    keystrokes; a caller-typed flag is not entitled to retarget it.
  // The recorded host is the operator's VERBATIM keystrokes, but every
  // discriminating read below assumes the trimmed spelling — trim ONCE
  // here so a padded canonical host is still recognised as Aone and a
  // trim-equivalent flag cannot conflict with its own recording. An
  // all-whitespace host stays intact so it reaches the HOSTNAME_RE check
  // and refuses as invalid-host instead of collapsing to an absent host.
  // この書き込みがどの「プラットフォーム」に届くか。根拠の優先順位はレジストリが文書化した検出順と同じ — 明示的な
  // ホストフラグ、なければ記録された結び付き、なければ cwd の調査 — で、書き込み特有の 4 つの規律がある:
  //  - 判定は Aone の「正規の」ホストの組で行い、ファミリーのワイルドカードは使わない: `*.alibaba-inc.com` は
  //    GitHub Enterprise のインスタンス（組織の `ghe.alibaba-inc.com`）も指すので、取り消せない書き込みが
  //    ファミリーの類似だけで a1（Aone）経路を取ってはならない。
  //  - 周囲の GH_HOST 環境変数はここでは決して参照しない。それは GitHub の「送信先」変数であり、読み取りは
  //    そこから Aone を検出しない（detectPlatformKind はそれを読まない）。書き込みが参照すると、あるプラットフォーム
  //    から「読み」、別のプラットフォームへ「書く」ことになり得る。
  //  - ホストの根拠がまったく無い FAST 経路 — ホストを示さない記録（`--host` なしの MR 番号だけの記録）や、
  //    記録が見つからない場合（writeSkillArgs は例外を投げず、記録は cwd 相対なので、別ディレクトリから公開すると
  //    何も見つからない）— は「閉じる側に失敗（fail closed）」し、このゲートが受け入れる対処（`--host`）を示す。
  //    再実行時の明示フラグはプラットフォームの証拠なので、拒否を再び受けるのではなく解除する。cwd の調査は SLOW 経路の
  //    公開ではなお判断に使える — その経路は現在のセッション自身の記録を読むので構造上同一セッションであり、cwd は
  //    レビューを実行したクローンを指す。そうでない唯一の SLOW 経路の形 — セッションを持たない呼び出し側が
  //    `--skill-args` の上書き（別 cwd の記録）を読む場合 — も、ホストなしの形では閉じる側に失敗する。そこでは調査が
  //    レビューのクローンではなく submit のクローンを指すため。
  //  - 明示的な `--host` と記録されたホストは、レビュー対象がどこにあるかについての「1 本の」根拠の連鎖である:
  //    記録がホストを示さないときフラグがその穴を「埋める」（上の対処）のであり、記録の答えを上書きはしない。
  //    同じプラットフォームでない 2 つのホスト（hostsEquivalent を通すので Aone の web/git の別名は通る）は矛盾を
  //    示す — レビューは一方で実行され、書き込みはもう一方の同名リポジトリに届く — ので、ゲートは選ばずに拒否する。
  //    記録されたホストはユーザー自身の打鍵であり、呼び出し側が入力したフラグにそれを付け替える資格は無い。
  // 記録されたホストは利用者の打鍵そのもの（逐語）だが、以下の判別処理はすべてトリム済みの綴りを前提とする。ここで
  // 「一度だけ」トリムし、前後に空白のある正規ホストも Aone と認識され、トリムすれば同じになるフラグが自分の記録と
  // 衝突しないようにする。空白だけのホストはそのまま残し、ホスト無しに潰れるのではなく HOSTNAME_RE の検査に届いて
  // 無効ホストとして拒否されるようにする。
  const rawRecordedHost = auth.recordedHost;
  const recordedHost =
    rawRecordedHost !== undefined && rawRecordedHost.trim() !== ''
      ? rawRecordedHost.trim()
      : rawRecordedHost;
  const explicitHost = args.host?.trim() || undefined;
  // A SHAPED-BUT-EMPTY flag is not an absent one. The host value rides
  // shell interpolation in agent-built commands (`--host "$REVIEW_HOST"`
  // with the variable unset), and collapsing it to "no flag" would fire
  // the very refusal the flag was the remedy for — byte-identically —
  // sending the re-runner into a futile retry loop. Refuse it DISTINCTLY
  // so the two failure states are tellable apart.
  // 「形はあるが空」のフラグは、フラグが無いのとは違う。ホスト値はエージェントが組み立てるコマンドでシェル展開を経る
  // （変数が未設定の `--host "$REVIEW_HOST"`）。それを「フラグなし」に潰すと、フラグが対処だったはずの拒否が
  // バイト単位で同じ文面で出て、再実行者を無益な再試行ループに送り込む。2 つの失敗状態を見分けられるよう、別の拒否にする。
  if (args.host !== undefined && explicitHost === undefined) {
    refuse(
      `REFUSED to post to ${args.repo}#${args.pr}: \`--host\` was ` +
        `passed but is EMPTY — an empty flag is not platform proof. ` +
        `Re-run with \`--host <host>\` naming the host the target lives ` +
        `on (or drop the flag entirely when the recorded review names ` +
        `the host). The findings are in the terminal output and the ` +
        `saved report.`,
      'host-flag-empty',
    );
  }
  if (
    explicitHost !== undefined &&
    recordedHost !== undefined &&
    !hostsEquivalent(explicitHost, recordedHost)
  ) {
    refuse(
      `REFUSED to post to ${args.repo}#${args.pr}: the explicit ` +
        `\`--host ${explicitHost}\` contradicts the host the recorded ` +
        `review names (\`${recordedHost}\`) — the two are not the same ` +
        `platform, and a public write must not be retargeted from the ` +
        `platform its review ran on to another platform's same-named ` +
        `repo. Re-run without \`--host\` to post where the recorded ` +
        `review ran, or re-run the review for ${explicitHost} first. ` +
        `The findings are in the terminal output and the saved report.`,
      'target-platform-conflict',
    );
  }
  const overrideHostless =
    !args.userAuthorized &&
    auth.viaSkillArgsOverride === true &&
    recordedHost === undefined;
  const fastPathHostless =
    auth.recordedUnbound === true ||
    (args.userAuthorized && recordedHost === undefined);
  if ((fastPathHostless || overrideHostless) && explicitHost === undefined) {
    // Same exit-3 shape as an unauthorised refusal — Step 7 treats it as
    // a complete, correct outcome; a throw would surface as a failed
    // command an agent might retry or route around.
    // 無許可の拒否と同じ exit-3 の形。Step 7 はそれを完全で正しい結果として扱う。例外にすると失敗したコマンドとして
    // 見え、エージェントが再試行や回避をしかねない。
    refuse(
      `REFUSED to post to ${args.repo}#${args.pr}: nothing this gate ` +
        `can read names the platform the target lives on — ` +
        (auth.recordedUnbound === true
          ? `the recorded review is a bare PR number with no \`--host\``
          : overrideHostless
            ? `the authorising recording came from the \`--skill-args\` ` +
              `override — another cwd's record that names no host — and ` +
              `the submission cwd's platform must not stand in for it`
            : `no recorded review names this target at all`) +
        ` — and a public write must not guess between GitHub and Aone ` +
        `Code. Re-run with \`--host <host>\` naming the host the target ` +
        `lives on. The findings are in the terminal output and the saved ` +
        `report.`,
      'target-platform-unbound',
    );
  }
  // The cwd arm probes the origin's host through the SAME canonical
  // predicate — it must not delegate to the registry's detection, which
  // matches the `*.alibaba-inc.com` FAMILY wildcard: safe for reads, not
  // for writes — an origin on an org GHE family host (ghe.alibaba-inc.com)
  // would take the a1 path with nothing proving a canonical Aone target.
  // A family-only resemblance falls through to the gh path.
  // cwd 分岐は origin のホストを「同じ」正規の判定で調べる。レジストリの検出に委ねてはならない。そちらは
  // `*.alibaba-inc.com` のファミリーのワイルドカードに一致し、読み取りには安全でも書き込みには安全でない — 組織の
  // GHE ファミリーホスト（ghe.alibaba-inc.com）上の origin が、正規の Aone 対象である証拠も無く a1 経路を取ってしまう。
  // ファミリーに似ているだけのものは gh 経路へ流れる。
  const cwdOriginUrl = gitOpt('remote', 'get-url', 'origin');
  const cwdOriginHost = cwdOriginUrl
    ? parseRemoteUrl(cwdOriginUrl)?.host
    : undefined;
  const aoneWrite =
    isAoneCanonicalHost(explicitHost ?? recordedHost) ||
    (auth.viaSkillArgsOverride !== true &&
      explicitHost === undefined &&
      recordedHost === undefined &&
      isAoneCanonicalHost(cwdOriginHost));
  // The gh write binds its routing host to the SAME evidence that selected
  // it: an explicit flag, else the recorded binding, else the cwd origin
  // the selection arm ran on. Without the rebind a recorded non-Aone host
  // (e.g. a GHE instance) posted wherever the ambient env pointed —
  // github.com's same-named repo — instead of where the review actually
  // ran; and a cwd-selected post restored ambient env inheritance, routing
  // the write past the very clone that chose the platform. a1 writes never
  // touch the gh host state.
  // gh の書き込みは、その経路を選んだのと「同じ」根拠に送信先ホストを結び付ける: 明示フラグ、なければ記録された
  // 結び付き、なければ選択分岐が使った cwd の origin。結び直しが無いと、記録された非 Aone ホスト（例: GHE
  // インスタンス）でも周囲の環境変数が指す先（github.com の同名リポジトリ）へ投稿され、レビューを実際に実行した場所に
  // 届かなかった。また cwd で選んだ投稿が環境変数の継承に戻り、プラットフォームを選んだクローンそのものを迂回して
  // 書き込むことになった。a1 の書き込みは gh のホスト状態に一切触れない。
  if (!aoneWrite) {
    const boundHost = explicitHost ?? recordedHost ?? cwdOriginHost;
    // Validate BEFORE setGhHost: a recorded host is recorded VERBATIM
    // (parse-args does not validate --host), and an invalid one — scheme,
    // underscore — used to throw setGhHost's TypeError straight out of
    // runSubmit: a failed command with a stack trace instead of the
    // exit-3 refusal shape Step 7 treats as a complete, correct outcome.
    // Same answer, structured shape, naming the offender and its origin.
    // Test the TRIMMED value: setGhHost trims internally before its own
    // check, and a padded host is a known-good input class that must
    // post, not refuse.
    // setGhHost の「前」に検証する: 記録されたホストは逐語で記録され（parse-args は --host を検証しない）、無効なもの
    // （スキームやアンダースコアを含む）は setGhHost の TypeError を runSubmit からそのまま投げていた。Step 7 が完全で
    // 正しい結果として扱う exit-3 の拒否形ではなく、スタックトレース付きの失敗コマンドになっていた。同じ答えを、問題の値と
    // その出所を示す構造化された形で返す。検査は「トリム済み」の値で行う: setGhHost は自分の検査の前に内部でトリムし、
    // 前後に空白のあるホストは投稿すべき既知の正常入力であって、拒否すべきではない。
    if (boundHost !== undefined && !HOSTNAME_RE.test(boundHost.trim())) {
      // A recorded offender gets NO flag remedy: any valid flag
      // contradicts the recorded host (hostsEquivalent cannot match a
      // value that fails HOSTNAME_RE), and a flag equivalent to it
      // fails HOSTNAME_RE itself — the contradiction refusal's remedy
      // points back here, so re-recording is the only escape. The
      // flag and origin arms ARE fixable by a re-run with a valid
      // flag.
      // 記録された問題値にはフラグによる対処が無い: 有効なフラグはどれも記録ホストと矛盾し（hostsEquivalent は
      // HOSTNAME_RE に通らない値と一致できない）、それと同等なフラグは自身が HOSTNAME_RE に通らない。矛盾拒否の対処は
      // ここを指し返すので、記録し直すのが唯一の出口である。フラグ由来・origin 由来の場合は、有効なフラグで再実行すれば直せる。
      const remedy =
        recordedHost !== undefined
          ? `An explicit \`--host\` cannot override the recorded one ` +
            `— re-record the review with a valid \`--host\`.`
          : `Re-run with a valid \`--host\`.`;
      refuse(
        `REFUSED to post to ${args.repo}#${args.pr}: the host this ` +
          `write would route at (${JSON.stringify(boundHost)}, from ` +
          (explicitHost !== undefined
            ? `the \`--host\` flag`
            : recordedHost !== undefined
              ? `the recorded review's \`--host\``
              : `this clone's origin remote`) +
          `) is not a hostname (optionally :port). ${remedy} The ` +
          `findings are in the terminal output and the saved report.`,
        'invalid-host',
      );
    }
    setGhHost(boundHost);
    // Nothing bound means the gh child INHERITS the ambient env — and an
    // operator-exported GH_HOST pointing at a canonical Aone host (the
    // org intranet export pattern) then routes the write at a host gh
    // cannot post to, failing opaquely after validation and compose ran.
    // Pre-PR this shape refused actionably; refuse actionably again.
    // 何も結び付いていなければ gh の子プロセスは周囲の環境変数を「継承」する。利用者がエクスポートした GH_HOST が
    // 正規の Aone ホストを指していると（組織イントラネットでのエクスポートの典型）、書き込みは gh が投稿できない
    // ホストへ向かい、検証と compose が済んだ後で分かりにくく失敗する。この PR 以前はこの形を対処可能な形で拒否していたので、
    // 再び対処可能な形で拒否する。
    if (
      boundHost === undefined &&
      isAoneCanonicalHost(resolveGhHost(args.host))
    ) {
      refuse(
        `REFUSED to post to ${args.repo}#${args.pr}: nothing names the ` +
          `host this write should route at, and the ambient \`GH_HOST\` ` +
          `environment variable points at Aone Code ` +
          `(${resolveGhHost(args.host)}) — gh cannot post there. Unset ` +
          `GH_HOST for this command (posts at github.com), or re-run ` +
          `with \`--host <host>\` naming the host the target lives on. ` +
          `The findings are in the terminal output and the saved report.`,
        'ambient-gh-host-aone',
      );
    }
  }

  // What the caller may not bring, checked before anything is computed from it: a
  // verdict of its own, or no state to compute one from. "Your state does not
  // compose" is a poor way to say "you gave me no state".
  // 呼び出し側が持ち込んではならないもの（自前の結論、または結論の計算元となる state が無いこと）を、何かを計算する前に
  // 検査する。「state が合成できない」というのは「state をもらっていない」の下手な言い方だから。
  const structural = structuralProblems(payload);
  if (structural.length > 0) {
    refuse(
      `The review payload contradicts itself; refusing to post it:\n` +
        structural.map((p) => `  - ${p}`).join('\n'),
      'payload-contradicts-itself',
    );
  }

  payload = {
    ...payload,
    comments: normalizeInlineComments(
      payload.comments ?? [],
      payload.state?.modelId,
      cliVersion,
      attribution,
    ),
  };
  // The payload as the model authored it — normalized like everything the
  // gates read, captured BEFORE the Aone anchor gate and the floor
  // enforcement rewrite the posting set. The fixed-vs-re-post gate reads
  // this: a degraded or rerouted comment is still the assertion the model
  // made, and a refusal must cite the index of the model's own JSON, which
  // no reduced array carries (#9940 review).
  // モデルが書いたままのペイロード（ゲートが読むすべてと同じく正規化済み）を、Aone アンカーゲートと下限適用が投稿対象を
  // 書き換える「前」に取っておく。修正済み対再投稿のゲートはこれを読む: 格下げ・経路変更されたコメントもモデルが行った主張で
  // あり、拒否はモデル自身の JSON の添字を示さねばならず、それは縮小後のどの配列も持っていない（#9940 レビュー）。
  const authored = {
    comments: payload.comments ?? [],
    bodyCriticals: payload.state?.bodyCriticals,
  };

  // The Aone anchor gate. GitHub validates every anchor server-side and
  // 422s the whole review — the skill's recovery loop then relocates the
  // failing Criticals into the body and discards the failing Suggestions.
  // Aone Code performs NO anchor validation (probed 2026-08-21 on a
  // scratch CR: any positive integer posts; an old-side number silently
  // becomes the same-numbered new-side line — the silent-wrong-line class
  // GitHub refuses), so the check and the relocate run HERE, in code,
  // before anything posts: every MARKED comment's anchor must sit inside
  // a new-side hunk of the captured diff, exactly the rule the GitHub
  // recovery re-derives by hand. Unmarked comments are left alone — the
  // consistency gate below refuses them, unchanged. The verdict is then
  // composed over the corrected set, so `C`/`S`, the event and the body
  // stay one computation. (docs/design/2026-08-21-review-aone-removed-line-anchoring.md)
  // Aone のアンカーゲート。GitHub はすべてのアンカーをサーバー側で検証してレビュー全体を 422 にし、スキルの回復ループが
  // 失敗した Critical を本文へ移し、失敗した Suggestion を破棄する。Aone Code はアンカー検証を一切しない（2026-08-21 に
  // 試験用 CR で確認: 正の整数なら何でも投稿でき、旧側の行番号は黙って同じ番号の新側の行になる — GitHub が拒否する
  // 「黙って違う行に付く」類の誤り）。そこで検査と移動を、何かを投稿する前にここでコードとして行う: マーカー付きの
  // コメントのアンカーは、取得済み差分の新側ハンク内になければならない（GitHub の回復処理が手作業で導く規則と同じ）。
  // マーカーなしのコメントは触らず、下の整合性ゲートがそのまま拒否する。結論はその後、修正済みの集合に対して合成されるので、
  // `C`/`S`、event、本文は 1 つの計算のまま保たれる。（docs/design/2026-08-21-review-aone-removed-line-anchoring.md）
  let anchorsRelocated = 0;
  let anchorsDiscarded = 0;
  // True only on a dry run whose gate could not run (the captured diff is
  // missing): the preview composes but reports it would NOT post.
  // ゲートを実行できなかった dry run（取得済み差分が無い）のときだけ true。プレビューは合成するが「投稿しない」と報告する。
  let anchorsUnchecked = false;
  // The model-authored indices of payload.comments, kept once a removal
  // ahead of the consistency gate renumbers the array — the refusal text
  // cites these, so the re-compose loop fixes the comment the index names
  // in the model's own payload JSON. Undefined while no removal has run
  // (the identity).
  // payload.comments のモデルが書いた時点の添字。整合性ゲートより前の除去で配列の番号が振り直されたときに保持する。
  // 拒否文はこれを引用するので、再 compose ループはモデル自身のペイロード JSON でその添字が指すコメントを直せる。
  // 除去が行われていない間は undefined（恒等写像）。
  let authoredIndices: number[] | undefined;
  if (aoneWrite) {
    // The captured diff is the ONLY view of the MR this boundary can
    // validate against — the platform's own read-back cannot tell a
    // misanchored comment from an anchored one (`outdated` stays false
    // for every in-EOF line). Its absence therefore refuses the WHOLE
    // post: an irreversible write the boundary cannot vouch for is the
    // one thing it must not perform. (GitHub needs no such condition —
    // its server holds the diff.) A dry run is the exception: it writes
    // nothing, so the rationale cannot apply — it skips the gate with a
    // disclosure and reports that the real post would refuse.
    // 取得済み差分は、この境界が MR を検証できる唯一の材料である — プラットフォーム自身の読み戻しは誤ったアンカーの
    // コメントと正しいものを区別できない（EOF 内のどの行でも `outdated` は false のまま）。したがって差分が無ければ投稿
    // 「全体」を拒否する: 境界が保証できない取り消し不能の書き込みこそ、決して行ってはならないもの。（GitHub はサーバーが
    // 差分を持つのでこの条件は不要。）dry run は例外: 何も書かないのでこの理由は当てはまらず、開示した上でゲートを飛ばし、
    // 本番の投稿なら拒否されると報告する。
    // 【補足】この拒否だけは refuse() を使わず、同じ形式（stderr・posted:false・exit 3）をその場で出力して return している。
    const diffRel = tmpFile(`pr-${args.pr}`, 'diff.txt');
    let diffText: string | undefined;
    try {
      diffText = readFileSync(diffRel, 'utf8');
    } catch {
      if (!args.dryRun) {
        writeStderrLine(
          `REFUSED to post the review to ${args.repo}#${args.pr} on ` +
            `Aone Code: the Aone platform validates no inline anchor, so ` +
            `this write path validates every one against the review's ` +
            `captured diff — and ${diffRel} does not exist or cannot be ` +
            `read. Re-run the review so the diff is captured. Nothing was ` +
            `written; the findings are in the terminal output and the ` +
            `saved report.`,
        );
        writeStdoutLine(
          JSON.stringify(
            { posted: false, reason: 'aone-post-refused' },
            null,
            2,
          ),
        );
        process.exitCode = 3;
        return;
      }
      anchorsUnchecked = true;
      writeStderrLine(
        `Aone anchor check: SKIPPED — ${diffRel} does not exist or ` +
          `cannot be read, and the gate validates anchors against that ` +
          `captured diff. --dry-run writes nothing, so the preview ` +
          `composes the payload AS AUTHORED (anchors unchecked); the ` +
          `real post refuses until the review is re-run and the diff ` +
          `is captured.`,
      );
    }
    if (diffText !== undefined) {
      // A diff that parses to no files (corrupt capture) validates nothing:
      // every anchor then fails as "file is not in the diff" and the degrade
      // below discloses each one — safe, and visibly anomalous, without a
      // second refusal shape.
      // ファイルを 1 つも解析できない差分（壊れた取得結果）は何も検証できない: すべてのアンカーが「ファイルが差分に無い」で
      // 失敗し、下の格下げ処理がそれぞれを開示する — 安全で、異常が目に見え、2 つ目の拒否形も要らない。
      const comments = payload.comments ?? [];
      const verdicts = validateNewSideAnchors(
        diffText,
        comments.map((c) => ({
          path: c.path ?? '',
          line: c.line ?? 0,
          startLine: c.start_line,
          side: c.side,
          startSide: c.start_side,
        })),
      );
      const kept: ReviewComment[] = [];
      const keptIndices: number[] = [];
      const relocated: string[] = [];
      const disclosures: string[] = [];
      comments.forEach((c, i) => {
        const sev = severityOf(c);
        // Comments too malformed to anchor are not the gate's to dispose — the
        // consistency gate below owns those refusals, unchanged, and the gate
        // reads the SAME shape list (commentShapeProblems) that gate reports,
        // so the two cannot drift: whatever the consistency gate would loudly
        // refuse, the gate leaves to it. The gate rules only WELL-FORMED
        // anchors. A single-line comment on a declared non-RIGHT side is
        // well-formed but unanchorable on Aone — relocating it is the point.
        // アンカーするには不正すぎるコメントはゲートが処分するものではない — 下の整合性ゲートがそのまま拒否を担当し、
        // ゲートはその拒否が報告するのと「同じ」形の一覧（commentShapeProblems）を読むので両者はずれない。整合性ゲートが
        // 目立つ形で拒否するものは、ゲートはそちらに任せる。ゲートが判定するのは「形の正しい」アンカーだけ。
        // RIGHT 以外の side を宣言した単一行コメントは形は正しいが Aone ではアンカーできないので、移動するのが狙い。
        // 【補足】結果: 有効または形が不正 → kept（そのまま）、無効な Critical → 本文へ移動、無効な Suggestion → 破棄。
        if (
          commentShapeProblems(c, i, attribution).length > 0 ||
          verdicts[i]?.valid === true
        ) {
          kept.push(c);
          keptIndices.push(i);
          return;
        }
        const at = `${c.path}:${c.line}`;
        if (sev === 'critical') {
          relocated.push(relocatedAoneCriticalEntry(c));
          disclosures.push(
            `  relocated into the summary body: ${at} — ` +
              `${verdicts[i]?.reason ?? 'unanchorable'}`,
          );
        } else {
          anchorsDiscarded++;
          disclosures.push(
            `  discarded: ${at} — ${verdicts[i]?.reason ?? 'unanchorable'}`,
          );
        }
      });
      anchorsRelocated = relocated.length;
      const state = payload.state ?? ({} as ComposeReviewInput);
      const bc = state.bodyCriticals;
      // The stand-down: ANY degrade that touches the payload must not run
      // over a field compose owns when compose would REFUSE that field.
      // Relocating into a refused `bodyCriticals` shatters a string into
      // per-character junk entries — each counted toward `C` and posted —
      // or pollutes compose's pinned refusal with the gate's own entry;
      // discarding ahead of an uncountable `suggestionsDiscarded`
      // announces a degrade that compose's refusal then unpublishes.
      // Either way the terminal would name a degrade that did not
      // survive, over a payload compose never saw unchanged. Stand the
      // WHOLE gate down instead: the payload reaches compose unchanged
      // and dies the pinned death; nothing posts either way, and the
      // findings stay in the saved report. "Refused" reads compose's OWN
      // total acceptance, not a mirror: for `bodyCriticals` the CONTENT
      // gates too (the fence refusal, the renders-nothing refusal), a
      // string array passing shape while compose refuses its entries;
      // tryIngestBodyCriticals and tryToCount ARE those tables, so the
      // two reads of each field can never drift.
      // 撤退（stand-down）: compose がそのフィールドを「拒否する」場合、ペイロードに触れる格下げはどれも compose が所有する
      // フィールドの上で走ってはならない。拒否される `bodyCriticals` に移動すると、文字列が 1 文字ずつのゴミ項目に砕けて
      // それぞれが `C` に数えられて投稿されるか、compose の固定された拒否にゲート自身の項目が混ざる。数えられない
      // `suggestionsDiscarded` の前で破棄すると、compose の拒否が後で取り消す格下げを告知してしまう。どちらにせよターミナルは、
      // 生き残らなかった格下げを、compose が変更なしでは見なかったペイロードについて述べることになる。代わりにゲート「全体」を
      // 撤退させる: ペイロードは変更されずに compose に届き、固定された拒否で終わる。どちらにしても何も投稿されず、指摘は
      // 保存済みレポートに残る。「拒否」は compose 自身の完全な受け入れ判定を読むもので、複製ではない: `bodyCriticals` では
      // 内容のゲート（フェンス拒否、何も描画されない拒否）も含み、文字列配列は形を通っても compose が項目を拒否し得る。
      // tryIngestBodyCriticals と tryToCount がまさにその判定表なので、各フィールドの 2 つの読み取りは決してずれない。
      const bcAccepted = tryIngestBodyCriticals(bc);
      const sdCount = tryToCount(state.suggestionsDiscarded);
      const standDown =
        (anchorsRelocated > 0 || anchorsDiscarded > 0) &&
        (bcAccepted === undefined || sdCount === undefined);
      if (standDown) {
        anchorsRelocated = 0;
        anchorsDiscarded = 0;
      } else if (anchorsRelocated > 0 || anchorsDiscarded > 0) {
        // The discard count merges into the state's own — the model may
        // have discarded unanchorable findings upstream (resolve-anchors'
        // unmatched dispose) and the body's sentence names the TOTAL.
        // Absence and `null` both count zero for compose, so both merge
        // from zero here.
        // 破棄件数は state 自身の件数に合算する — モデルが上流でアンカーできない指摘を破棄している可能性があり
        // （resolve-anchors の未一致の処分）、本文の文は「合計」を述べる。未指定と `null` はどちらも compose では 0 と
        // 数えるので、ここではどちらも 0 から合算する。
        const mergedDiscarded =
          anchorsDiscarded === 0
            ? undefined
            : (sdCount ?? 0) + anchorsDiscarded;
        payload = {
          ...payload,
          comments: kept,
          state: {
            ...state,
            ...(anchorsRelocated > 0
              ? {
                  bodyCriticals: [
                    ...(Array.isArray(bc) ? bc : []),
                    ...relocated,
                  ],
                }
              : {}),
            ...(mergedDiscarded !== undefined
              ? { suggestionsDiscarded: mergedDiscarded }
              : {}),
          },
        };
        // The removal renumbers the array the consistency gate below
        // reports on; keep the authored indices so the refusal names the
        // comment the re-compose loop must fix.
        // 除去により、下の整合性ゲートが報告する配列の番号が振り直される。拒否が再 compose ループの直すべきコメントを
        // 名指せるよう、書かれた時点の添字を保持する。
        authoredIndices = keptIndices;
        writeStderrLine(
          `Aone anchor check: ${anchorsRelocated + anchorsDiscarded} inline ` +
            `comment(s) cannot be anchored to the MR's new side (Aone Code ` +
            `performs no server-side anchor validation):\n` +
            disclosures.join('\n'),
        );
      }
    }
  }

  // The operator's floor, from the CLI's verbatim record — never only the
  // state's transcription of it. The state field is a model-written copy of
  // the operator's policy, and a copy that can drift must not decide
  // whether enforcement stands down. The recovery is the SHARED helper both
  // posting boundaries call with the SAME identity formula — this command's
  // CLI-typed target first (`--pr`/`--repo`/the effective host, all
  // mandatory-and-validated here), the plan filling only axes the caller
  // did not supply — so the archived compose and this post cannot resolve
  // different floors for one review. Caller-first because the plan's PATH
  // arrives through that same model-written state: plan-first let a
  // parseable-but-wrong plan choose which identity the operator's record
  // was tested against and silently stand the recovery down. The recovered
  // value wins whenever the recovery yields one that differs; when it
  // yields nothing — no record, unreadable, no floor decision in it,
  // another PR's or repo's record — the state's value stands, the same
  // fail-open the enforcement itself applies. The note names the TRUE
  // source (flag vs setting): "the record outranks the state" over a
  // setting-sourced floor sent auditors hunting the record for a flag
  // nobody typed.
  // 利用者の重大度下限は CLI の逐語記録から取り、state に書き写された値だけには頼らない。state のフィールドは利用者の
  // 方針をモデルが書き写したもので、ずれ得る写しに適用を撤退させるかどうかを決めさせてはならない。回復処理は両方の投稿境界が
  // 「同じ」識別式で呼ぶ共有ヘルパーで、このコマンドの CLI で入力された対象（`--pr`/`--repo`/実効ホスト。いずれもここで必須かつ
  // 検証済み）を優先し、呼び出し側が与えなかった軸だけを plan が埋める。こうしてアーカイブ済みの compose とこの投稿が 1 つの
  // レビューで異なる下限を解決することを防ぐ。呼び出し側を優先するのは、plan の「パス」が同じモデル記述の state 経由で
  // 届くからで、plan 優先だと、解析可能だが誤った plan が利用者の記録をどの識別で照合するかを選び、回復を黙って撤退させ得た。
  // 回復値が得られ、それが異なるときは常に回復値が勝つ。何も得られないとき（記録なし、読めない、下限の決定が無い、別の PR や
  // リポジトリの記録）は state の値を使う — 適用処理自身と同じ素通し（fail open）。注記は「本当の」出所（フラグか設定か）を
  // 示す: 設定由来の下限に「記録が state に優先する」と書くと、監査者が誰も入力していないフラグを記録から探す羽目になった。
  const recovered = recordedSeverityFloor({
    planPath:
      typeof payload.state?.planPath === 'string'
        ? payload.state.planPath
        : undefined,
    callerPr: args.pr,
    callerRepo: args.repo,
    // The host axis binds to the host the WRITE actually routes at — the
    // SAME evidence chain the routing bind uses: explicit flag, else the
    // recorded binding, else the cwd origin the selection arm ran on,
    // else the gh fallback. resolveGhHost alone never yields a recorded
    // Aone host, so a flagless Aone post (routed via the recorded
    // binding) would bind the floor to github.com/ambient and silently
    // drop the operator's recorded floor.
    // ホスト軸は書き込みが実際に向かうホストに結び付ける — 送信先の結び付けと「同じ」根拠の連鎖: 明示フラグ、なければ
    // 記録された結び付き、なければ選択分岐が使った cwd の origin、なければ gh の代替。resolveGhHost だけでは記録された
    // Aone ホストを返さないので、フラグなしの Aone 投稿（記録された結び付き経由）では下限が github.com／環境変数側に
    // 結び付き、利用者が記録した下限が黙って失われてしまう。
    callerHost:
      explicitHost ?? recordedHost ?? cwdOriginHost ?? resolveGhHost(args.host),
    defaultSeverityFloor: opts.defaultSeverityFloor,
    skillArgs: args.skillArgs,
  });
  // The guard compares the NORMALISED state floor: a case- or
  // whitespace-drifted transcription of the same floor is agreement, and
  // announcing an override over it would put a false claim on the audit
  // channel.
  // 比較は「正規化した」state の下限で行う: 大文字小文字や空白だけがずれた同じ下限の書き写しは一致とみなす。
  // それに対して上書きを告知すると、監査用の出力に誤った主張を載せることになる。
  if (
    recovered !== undefined &&
    payload.state != null &&
    normalizeSeverityFloor(payload.state.severityFloor) !== recovered.floor
  ) {
    writeStderrLine(
      `Severity floor: using ${JSON.stringify(recovered.floor)} from ` +
        (recovered.source === 'explicit'
          ? 'the recorded `--severity-floor` flag'
          : 'the `review.severityFloor` setting resolved against the recorded invocation') +
        `, over the state's ` +
        `${JSON.stringify(payload.state.severityFloor ?? null)} — the ` +
        `CLI's verbatim record outranks the state JSON.`,
    );
    payload = {
      ...payload,
      state: { ...payload.state, severityFloor: recovered.floor },
    };
  }

  // The verdict, computed here. It was never in the payload.
  // 結論はここで計算する。ペイロードに含まれたことは一度も無い。
  // 【補足】下の `({ event, ... } = compose(...))` は、宣言済みの let 変数へ分割代入する構文。
  // 文頭の `{` がブロックと解釈されないよう、全体を丸括弧で囲む必要がある。
  let event: string;
  let body: string;
  let cappedBy: string[];
  let floorEnforced: number[];
  let floorEnforcedEntries: DeferredEntry[];
  let bodyWithoutInlineClause: string | undefined;
  let fixedFindings: FixedFinding[];
  let draftedIds: Array<string | undefined> | undefined;
  let mintedIds: string[] | undefined;
  try {
    ({
      event,
      body,
      cappedBy,
      floorEnforced,
      floorEnforcedEntries,
      bodyWithoutInlineClause,
      fixedFindings,
      draftedIds,
      mintedIds,
    } = compose(
      payload,
      cliVersion,
      attribution,
      // The anchor's certifying identity is the model the runtime published
      // for this session — Config publishes it per session, the shell tool
      // injects it into this subprocess. It supersedes the typed id, but the
      // launching command can still override the env (and a hijacked
      // orchestrator can forge the marker outright via the API) — the same
      // forgeable posture DESIGN.md records for the cache path.
      // The identity this round runs under — see lib/round-model.ts.
      // アンカーを保証する識別は、ランタイムがこのセッション用に公開したモデル — Config がセッションごとに公開し、
      // シェルツールがこのサブプロセスに注入する。入力された ID より優先されるが、起動コマンドは依然として環境変数を
      // 上書きでき（乗っ取られたオーケストレーターは API 経由でマーカーを直接偽造もできる）、DESIGN.md がキャッシュ経路に
      // ついて記録したのと同じ「偽造可能」な姿勢である。
      // このラウンドが動作する識別 — lib/round-model.ts を参照。
      roundModelIdFrom(process.env),
    ));
  } catch (err) {
    throw new Error(
      `The review state does not compose into a verdict; refusing to post:\n` +
        `  - ${(err as Error).message}`,
    );
  }

  // The floor, enforced: compose-review already described the reduced set —
  // the body's deferral list carries these findings and the ledger work
  // list excludes them — so posting the full array would make the review
  // disagree with its own body. The removal happens BEFORE the consistency
  // gate: a rerouted comment is no longer posting, so it is no longer the
  // gate's business (an unmarked comment is never rerouted and still
  // refuses below).
  // The rerouted entries, each beside the AUTHORED index of the comment it
  // records — mapped through the same base the removal below keeps, so the
  // contradiction gate's refusal cites the position the model authored,
  // exactly as the comment leg does (#9940 review, round 14).
  // 下限の適用: compose-review は既に縮小後の集合を記述している — 本文の見送り一覧がこれらの指摘を運び、台帳の作業一覧は
  // それらを除外する — ので、配列全体を投稿するとレビューが自分の本文と食い違う。除去は整合性ゲートの「前」に行う:
  // 経路変更されたコメントはもう投稿されないので、ゲートの関知するところではない（マーカーなしのコメントは決して経路変更
  // されず、下で拒否される）。
  // 経路変更された項目を、それが記録するコメントの「書かれた時点の」添字と組にする — 下の除去が保持するのと同じ基準で
  // 対応付けるので、矛盾ゲートの拒否はコメント側と全く同じく、モデルが書いた位置を示す（#9940 レビュー第 14 ラウンド）。
  let floorRerouted: Array<{ entry: DeferredEntry; at: number }> = [];
  if (floorEnforced.length > 0) {
    const drop = new Set(floorEnforced);
    const comments = payload.comments ?? [];
    const base = authoredIndices ?? comments.map((_, i) => i);
    floorRerouted = floorEnforced.map((i, k) => ({
      entry: floorEnforcedEntries[k],
      at: base[i] ?? i,
    }));
    payload = {
      ...payload,
      comments: comments.filter((_, i) => !drop.has(i)),
    };
    authoredIndices = base.filter((_, i) => !drop.has(i));
    // By severity: a moved Critical (#10291 — fails-closed on new surface)
    // is the move an operator would not expect from a floor, so the line
    // names it rather than folding it into the Suggestion count.
    // 重大度別に数える: 移された Critical（#10291 — 新しい面での fails-closed）は、利用者が下限から予想しない移動なので、
    // Suggestion の件数にまとめずに明示する。
    const movedCriticals = floorEnforced.filter(
      (i) => severityOf(comments[i] ?? {}) === 'critical',
    ).length;
    const movedSuggestions = floorEnforced.length - movedCriticals;
    const moved = [
      movedSuggestions > 0 ? `${movedSuggestions} Suggestion comment(s)` : '',
      movedCriticals > 0
        ? `${movedCriticals} fails-closed, new-surface Critical comment(s)`
        : '',
    ]
      .filter((s) => s !== '')
      .join(' and ');
    writeStderrLine(
      `Floor enforcement: ${moved} ` +
        `drafted past the resolved critical floor were moved into the ` +
        `body's deferral list and will not post inline.`,
    );
  }

  const problems = inconsistencies(
    payload,
    event,
    attribution,
    authoredIndices,
    fixedFindings,
    authored,
    mintedIds ?? [],
    floorRerouted,
  );
  if (problems.length > 0) {
    refuse(
      `The review payload contradicts itself; refusing to post it:\n` +
        problems.map((p) => `  - ${p}`).join('\n'),
      'payload-contradicts-itself',
    );
  }

  // The thread lifecycle matches threads by the id that LEADS their root
  // comment, and a freshly drafted finding carries none — its id is minted
  // only into the ledger marker at compose time. Stamp each id-less draft
  // with the id the marker records for it (the claim-line shape Step 6
  // writes on carried re-reports), so a thread is reachable from the round
  // it is born: a later `still stands` replies into it, a `fixed` ruling
  // resolves it (#9940 review). GitHub only — the Aone write path has no
  // review-thread graph to reach into. The insertion preserves every
  // property the gate above validated — the severity marker, visibility
  // and fence / HTML-block state all sit behind it, untouched — because
  // a body whose code fence, HTML block, blockquote, heading, list item,
  // thematic break or raw-HTML opener OPENS on the marker's
  // first line takes no stamp at all (stampCarriedId leaves it
  // un-stamped, disclosed below): text before the construct would stop
  // the posted first line leading it, flipping the structure the gate
  // validated (#9940 review).
  // スレッドライフサイクルは、ルートコメントの「先頭」にある ID でスレッドを照合するが、新しく書かれた指摘は ID を持たない —
  // その ID は compose 時に台帳マーカーの中にだけ発行される。ID の無い下書きそれぞれに、マーカーが記録した ID を刻印する
  // （Step 6 が引き継ぎ再報告に書く主張行の形）。こうしてスレッドは生まれたラウンドから到達可能になり、後の `still stands` は
  // そこへ返信し、`fixed` 判定はそれを解決する（#9940 レビュー）。GitHub のみ — Aone の書き込み経路には到達すべき
  // レビュースレッドの構造が無い。挿入は上のゲートが検証したすべての性質を保つ — 重大度マーカー、可視性、フェンス／HTML
  // ブロックの状態はすべてその後ろにあり、触れられない — なぜなら、コードフェンス、HTML ブロック、引用、見出し、リスト項目、
  // 区切り線、生の HTML の開始がマーカーの 1 行目で「始まる」本文には刻印を一切付けない（stampCarriedId は刻印せずに残し、
  // 下で開示する）からである: その構造の前に文字を置くと、投稿される 1 行目がその構造で始まらなくなり、ゲートが検証した
  // 構造がひっくり返る（#9940 レビュー）。
  const stampedFresh = new Set<number>();
  let stampSkippedFence = 0;
  if (!aoneWrite && draftedIds !== undefined) {
    const comments = payload.comments ?? [];
    payload = {
      ...payload,
      // Index space: `draftedIds` aligns with the posting set AFTER the
      // floor-enforcement removal — compose built the ledger off that same
      // reduced set — so the post-removal position IS the lookup, never
      // the authored index.
      // 添字の空間: `draftedIds` は下限適用による除去の「後」の投稿対象と対応する — compose は同じ縮小後の集合から台帳を
      // 作った — ので、除去後の位置がそのまま検索キーであり、書かれた時点の添字ではない。
      comments: comments.map((c, i) => {
        const id = draftedIds[i];
        if (id === undefined || typeof c.body !== 'string') return c;
        const body = stampCarriedId(c.body, id);
        if (body === c.body) {
          // Unchanged although an id was owed: the body carries one
          // already (the model's carry stays verbatim) or it opens a
          // line-leading construct on its first line (or a block that
          // cannot interrupt a paragraph right under the marker) and the stamp
          // was skipped — only the latter is a disclosure (#9940
          // review).
          // ID を付けるべきなのに変化しなかった: 本文が既に ID を持つ（モデルの引き継ぎはそのまま残す）か、1 行目で行頭の
          // 構造（またはマーカー直下で段落を中断できないブロック）を開いていて刻印を飛ばしたかのどちらか。開示するのは後者だけ
          // （#9940 レビュー）。
          if (carriedFindingOf(c.body) === null) stampSkippedFence++;
          return c;
        }
        stampedFresh.add(i);
        return { ...c, body };
      }),
    };
    if (stampSkippedFence > 0) {
      writeStderrLine(
        `Thread lifecycle: ${stampSkippedFence} draft(s) were left ` +
          `un-stamped — inserting the id would have changed the drafted ` +
          `body's block structure on one of the two projections the ` +
          `stamp checks (as drafted, and as the attribution-off post ` +
          `strips it): the first line opens a construct the id cannot ` +
          `join (a code fence, HTML block, blockquote, heading, list ` +
          `item, thematic break, an indented code block or a non-\`1.\` ` +
          `ordered list right under the marker), or the stripped post ` +
          `re-shapes around the inserted paragraph. Their thread roots ` +
          `carry no ledger id, so no later carry or fixed ruling can ` +
          `reach them; resolve such threads by hand.`,
      );
    }
  }

  // What the platform receives: the caller's findings, under the verdict
  // this command computed. `event` and `body` were never in the object the
  // caller wrote. Both posting paths carry the SAME comments — the
  // attribution-off rewrite below is a property of the post, not of GitHub.
  // Attribution-off strips the severity markers from the POSTED bodies —
  // the one place the bracket-prefix template is visible. Everything above
  // (counting, the unmarked gate, the ledger) already ran on the marked
  // payload, so the verdict this post carries is unchanged. The invisible
  // comment marker goes on in the markers' place, carrying the severity
  // the visible prefix carried: presubmit dedups on it, and pr-context
  // re-promotes an unresolved Critical to the re-check section off it.
  // Pre-existing marker strings are stripped first — the shape is public,
  // and a reviewed file can quote it into a comment body; only the
  // canonical trailing marker may survive.
  // プラットフォームが受け取るもの: 呼び出し側の指摘を、このコマンドが計算した結論の下に置いたもの。`event` と `body` は
  // 呼び出し側が書いたオブジェクトには一度も含まれていない。両方の投稿経路は「同じ」コメントを運ぶ — 下の帰属表示なしの
  // 書き換えは投稿の性質であって、GitHub 固有ではない。
  // 帰属表示なしの場合は、「投稿される」本文から重大度マーカーを除く — 角括弧接頭辞のテンプレートが見える唯一の場所だから。
  // 上のすべて（件数計算、マーカーなしゲート、台帳）は既にマーカー付きのペイロードで実行済みなので、この投稿が運ぶ結論は
  // 変わらない。マーカーの代わりに不可視のコメントマーカーを付け、可視の接頭辞が持っていた重大度を運ぶ: presubmit はそれで
  // 重複除去し、pr-context は未解決の Critical をそれを元に再確認の節へ再昇格させる。既存のマーカー文字列は先に除去する —
  // 形は公開されており、レビュー対象のファイルがそれをコメント本文に引用し得るので、正規の末尾マーカーだけが残ってよい。
  const finalComments = attribution
    ? (payload.comments ?? [])
    : (payload.comments ?? []).map((c) => {
        if (typeof c.body !== 'string') return c;
        // The gate above refuses unmarked bodies, so the severity is
        // always known here.
        // 上のゲートがマーカーなしの本文を拒否するので、ここでは重大度は必ず分かる。
        const sev = severityOf(c);
        if (sev === null) return c;
        return {
          ...c,
          // Exactly the body the gate above validated: a forged footer
          // the fixpoint chain exposes at the tail survives the
          // anywhere-strips' caps, and only the trailing strip removes
          // it — posting the gate's view is how the two cannot drift.
          // 上のゲートが検証したのと全く同じ本文: 不動点まで繰り返す除去チェーンが末尾に露出させた偽造フッターは、
          // 任意位置の除去の上限をすり抜け、末尾の除去だけがそれを除く — ゲートの見た形を投稿することで両者がずれない。
          body: `${stripReviewFooter(stripForUnattributedPost(c.body))}\n\n${commentMarker(sev)}`,
        };
      });

  // Same-commit retry tripwire (GitHub only). The Create Review POST is
  // atomic: a receipt recording THIS commit means every inline finding is
  // already on the PR. A re-run is not a no-op — the thread lifecycle below
  // would find this round's OWN roots, read them as carried re-post targets,
  // and reply a second copy of every finding into its own thread (measured;
  // DESIGN.md — The retry that replied to itself (PR #15853)). Refuse before
  // the thread read, in the one refusal shape Step 7 treats as a complete
  // outcome. Failed thread replies are named in the landed submit's output
  // and re-ruled next round by design — a re-submit is not how they finish.
  // The Aone path keeps its own partial-post contract (references/aone.md:
  // `partial: true` is already the do-not-retry signal there).
  // 同一コミットの再試行の検知線（GitHub のみ）。Create Review の POST は原子的（atomic）: 「この」コミットを記録した受領記録が
  // あれば、すべてのインライン指摘は既に PR 上にある。再実行は何もしない操作ではない — 下のスレッドライフサイクルはこのラウンド
  // 「自身の」ルートを見つけ、引き継ぎ再投稿の対象と読み、すべての指摘の 2 つ目の写しを自分のスレッドに返信してしまう
  // （実測; DESIGN.md — The retry that replied to itself (PR #15853)）。スレッドを読む前に、Step 7 が完全な結果として扱う
  // 唯一の拒否形で拒否する。失敗したスレッド返信は投稿済み submit の出力に名前が出ており、設計上次のラウンドで判定し直す —
  // 再 submit で終わらせるものではない。Aone 経路は独自の部分投稿の約束を持つ（references/aone.md: そこでは
  // `partial: true` が既に「再試行するな」の合図）。
  const submitReceiptPath = tmpFile(`pr-${args.pr}`, 'submit-receipt.json');
  const priorReceipt = aoneWrite ? {} : readReceiptObject(submitReceiptPath);
  const alreadyPostedThisCommit =
    !aoneWrite &&
    typeof priorReceipt['lastCommitId'] === 'string' &&
    priorReceipt['lastCommitId'] === payload.commit_id;
  if (alreadyPostedThisCommit && !args.dryRun) {
    const priorIds = Array.isArray(priorReceipt['reviewIds'])
      ? (priorReceipt['reviewIds'] as unknown[]).join(', ')
      : 'unknown';
    refuse(
      `REFUSED to post to ${args.repo}#${args.pr}: a review of commit ` +
        `${payload.commit_id} already posted from this workspace ` +
        `(review ${priorIds}). The Create Review call is atomic — every ` +
        `inline finding is on the PR, and a re-run would reply a second ` +
        `copy of each into its own thread. Thread replies that failed are ` +
        `named in that submit's output and re-ruled next round; they are ` +
        `not finished by a re-submit. A deliberate second review of the ` +
        `same commit is the user's call — run \`qwen review cleanup ` +
        `pr-${args.pr}\` first. Nothing was written.`,
      'already-posted-this-commit',
    );
  }

  // The thread lifecycle (GitHub only — #9906). Two postings this pass
  // makes BEYOND the review itself, both into threads this account opened
  // in earlier rounds:
  //
  //  - A carried finding — Step 6's `still stands`, re-drafted under its
  //    original id — REPLIES into that id's original thread instead of
  //    riding the Create Review `comments[]`: the API opens a NEW thread
  //    per comment, so re-posting multiplied one finding into one
  //    unresolved thread per round it survived (#9659's R1-15 had four).
  //    Only an UNRESOLVED own-account thread qualifies — a resolved or
  //    foreign original leaves the re-post inline, where a still-standing
  //    finding belongs — and a `(fix-induced)` re-report is never
  //    diverted: it is a NEW defect wearing the id (the ledger's fresh
  //    count reads it as first-time work), and new work gets its own
  //    thread.
  //  - A Step 6 `fixed` ruling replies its one line (`R1-2 fixed by
  //    <what>`) into every live own thread under the id and resolves it,
  //    so the unresolved list reads as "still standing" again.
  //
  // The read runs BEFORE the write: a failed thread query aborts the
  // submit (retryable, nothing posted) rather than planning half a pass.
  // First rounds short-circuit — no carried id, no fixed ruling, no
  // extra API call at all.
  // スレッドライフサイクル（GitHub のみ — #9906）。この処理がレビュー本体「以外」に行う 2 種類の投稿で、どちらも以前の
  // ラウンドでこのアカウントが開いたスレッドへのもの:
  //
  //  - 引き継ぎ指摘 — Step 6 の `still stands` で、元の ID の下で書き直されたもの — は、Create Review の `comments[]` に
  //    載せず、その ID の元のスレッドへ「返信」する: API はコメントごとに「新しい」スレッドを開くので、再投稿すると 1 つの指摘が
  //    生き残ったラウンドごとに未解決スレッドを 1 つずつ増やした（#9659 の R1-15 は 4 つあった）。対象は自アカウントの
  //    「未解決」スレッドだけ — 解決済みや他人の元スレッドなら再投稿はインラインのまま（まだ有効な指摘の居場所）— で、
  //    `(fix-induced)` の再報告は決して迂回しない: それは ID をまとった「新しい」欠陥（台帳の新規件数は初出の仕事として読む）で、
  //    新しい仕事には専用のスレッドを与える。
  //  - Step 6 の `fixed` 判定は、その ID のすべての有効な自スレッドに 1 行（`R1-2 fixed by <what>`）を返信して解決する。
  //    これで未解決一覧は再び「まだ有効」の意味で読めるようになる。
  //
  // 読み取りは書き込みの「前」に行う: スレッド照会が失敗すれば、処理の半分だけを計画するのではなく submit を中止する
  // （再試行可能、何も投稿されない）。初回ラウンドは短絡する — 引き継ぎ ID も修正判定も無く、追加の API 呼び出しも一切無い。
  let reviewComments = finalComments;
  let carriedReplies: Array<{ commentId: number; body: string }> = [];
  let fixedResolves: Array<{
    threadId: string;
    commentId: number;
    body: string;
  }> = [];
  if (aoneWrite) {
    if (fixedFindings.length > 0) {
      writeStderrLine(
        `Note: ${fixedFindings.length} fixed ruling(s) name threads to ` +
          `resolve, but the thread lifecycle is GitHub-only — Aone's MR ` +
          `discussions stay as posted.`,
      );
    }
  } else {
    // The DRAFTED bodies, at the same indices `finalComments` maps —
    // the projection the ledger builder and `stampCarriedId` read, so
    // this agrees with the id a comment is actually posted under. Reading
    // the POST here instead let the diversion act on ids the gate could
    // not see (a payload then replied "still stands" AND "fixed by" into
    // one thread and resolved it); the gate now reads a superset of this
    // set, which is the safe direction (`carriedInEitherProjection`).
    // A strip-only id is fresh work to the ledger — minted, stamped, and
    // excluded below — so diverting it here would answer a thread under
    // an id the post no longer claims (#9940 review, round 30).
    // 「下書き」の本文を、`finalComments` が対応付けるのと同じ添字で読む — 台帳構築処理と `stampCarriedId` が読む射影なので、
    // コメントが実際に投稿される ID と一致する。ここで「投稿」側を読んでいた頃は、ゲートが見えない ID で迂回が動いた
    // （その結果あるペイロードは 1 つのスレッドに「still stands」と「fixed by」の両方を返信して解決した）。今はゲートが
    // この集合の上位集合を読み、それが安全な向きである（`carriedInEitherProjection`）。除去後にだけ現れる ID は台帳にとって
    // 新規の仕事 — 発行され、刻印され、下で除外される — なので、ここで迂回させると投稿がもう主張していない ID でスレッドに
    // 返答することになる（#9940 レビュー第 30 ラウンド）。
    const carried = (payload.comments ?? [])
      .map((c, index) => ({
        index,
        finding: carriedFindingOf(c.body ?? ''),
      }))
      // A stamped-fresh id was minted THIS round; no existing thread can
      // carry it, so it is no carry candidate — left in, it would pay the
      // thread read on every round with new findings for a match that
      // cannot exist, and cost a first round its short-circuit.
      // 新規に刻印した ID は「この」ラウンドで発行されたもので、既存スレッドが持つことはないので引き継ぎ候補ではない —
      // 残すと、新しい指摘があるラウンドのたびに存在し得ない一致のためにスレッド読み取りの費用を払い、初回ラウンドの短絡も失う。
      // 【補足】下の 2 つ目の filter の `(x): x is {...}` は型ガード付きのコールバック。filter の結果の型が
      // finding が null でない型へ絞り込まれる（Java の Stream.filter では型は変わらない点が異なる）。
      .filter((x) => !stampedFresh.has(x.index))
      .filter(
        (
          x,
        ): x is {
          index: number;
          finding: { id: string; fixInduced: boolean };
        } => x.finding !== null && !x.finding.fixInduced,
      );
    if (carried.length > 0 || fixedFindings.length > 0) {
      const threads = fetchReviewThreads(args.repo, args.pr);
      const plan = planThreadActions(
        threads,
        currentUser(),
        carried.map(({ index, finding }) => ({ index, id: finding.id })),
        fixedFindings,
      );
      if (plan.replies.length > 0) {
        const diverted = new Set(plan.replies.map((r) => r.index));
        reviewComments = finalComments.filter((_, i) => !diverted.has(i));
        // The opener's "Suggestions are inline." was keyed to the count
        // compose took from the PRE-diversion posting set; when the
        // diversion drains every inline Suggestion into thread replies,
        // the clause would post beside an empty comments array — the
        // count-beside-the-thing collision this file's header describes,
        // reproduced by a transformation that runs after the compose.
        // Reconcile the CLAUSE only: the event stays keyed to the
        // confirmed count, carried findings included — a diverted finding
        // still stands, it just answers in its own thread (#9940 review,
        // round 23). Counted on the MARKED posting set, never on the
        // posted bodies: under attribution off the rewrite above already
        // stripped the visible markers `severityOf` classifies by, so the
        // posted arrays counted zero Suggestions whatever they carried and
        // the guard never fired there — the clause posted over an empty
        // array on exactly the attribution-off runs (#9940 review, round
        // 24). `finalComments` is a 1:1 map over the marked set, so the
        // diverted indices address both.
        // 冒頭文の「Suggestions are inline.」は、compose が迂回「前」の投稿対象から取った件数に結び付いていた。迂回で
        // インラインの Suggestion がすべてスレッド返信に流れると、その一文が空の comments 配列の横に投稿される —
        // このファイル冒頭が述べる「物の横の数値」の衝突が、compose の後で走る変換によって再現される。調整するのは
        // 「一文」だけ: event は引き継ぎ指摘を含む確定件数に結び付いたまま — 迂回した指摘もまだ有効で、自分のスレッドで
        // 答えるだけ（#9940 レビュー第 23 ラウンド）。数えるのは「マーカー付き」の投稿対象で、投稿される本文ではない:
        // 帰属表示なしでは上の書き換えが `severityOf` の分類に使う可視マーカーを既に除いており、投稿配列は何を含んでいても
        // Suggestion を 0 件と数え、ガードが発火しなかった — まさに帰属表示なしの実行で、空の配列の上にその一文が
        // 投稿された（#9940 レビュー第 24 ラウンド）。`finalComments` はマーカー付き集合の 1 対 1 写像なので、迂回した
        // 添字は両方を指せる。
        const marked = payload.comments ?? [];
        if (
          countInlineFindings(marked).suggestionsInline > 0 &&
          countInlineFindings(marked.filter((_, i) => !diverted.has(i)))
            .suggestionsInline === 0
        ) {
          if (bodyWithoutInlineClause !== undefined) {
            body = bodyWithoutInlineClause;
          }
        }
        carriedReplies = plan.replies.map((r) => ({
          commentId: r.commentId,
          // The normalized drafted body, footer and all — the same text
          // the re-post would have carried inline.
          // 正規化済みの下書き本文（フッター込み） — 再投稿していればインラインで運んでいたのと同じ文面。
          body: finalComments[r.index].body ?? '',
        }));
        // A PLAN, like the resolve line below: nothing is written yet.
        // 下の解決の行と同じく「計画」であり、まだ何も書き込んでいない。
        writeStderrLine(
          `Thread lifecycle: ${plan.replies.length} carried finding(s) ` +
            `to reply into their original thread instead of opening a ` +
            `new one (one finding, one thread).`,
        );
      }
      // Threads opened before id-stamping shipped carry no ledger id the
      // matcher can reach — the ONE case a fixed ruling retires an entry
      // while its original thread stays open forever, and nothing else
      // names it. Stated once: every branch a ruling can take must carry
      // it, or the disclosure misfires exactly in the state it exists for
      // (#9940 review).
      // ID 刻印の導入前に開かれたスレッドは、照合処理が到達できる台帳 ID を持たない — 修正済み判定が項目を引退させても
      // 元のスレッドが永久に開いたままになる「唯一の」ケースで、他の何もそれを指摘しない。一度だけ定義する: 判定が取り得る
      // すべての分岐がこれを運ばねばならず、さもなければ開示がまさに必要な状態で働かない（#9940 レビュー）。
      const preStampCaveat =
        'Threads this account opened before id-stamping shipped carry ' +
        'no ledger id and cannot be matched — if such an original is ' +
        'still open, resolve it by hand.';
      if (plan.resolves.length > 0) {
        // The `by` clause is model text posted into a thread, so it takes
        // the SAME two strips an inline comment's body takes: the trailing
        // footer at normalize time, and under attribution off the whole
        // unattributed-post projection (mid-line footer spans included)
        // the posted bodies get — a `by` cannot carry into the thread
        // what the comments may not. A clause that was nothing but a
        // forged footer reads as no clause. The real footer is then
        // appended under attribution exactly as `normalizeInlineComments`
        // appends it to every comment.
        // `by` 句はスレッドに投稿されるモデルの文章なので、インラインコメント本文と「同じ」2 つの除去を受ける: 正規化時の
        // 末尾フッター除去と、帰属表示なしでは投稿本文が受ける帰属なし投稿の射影全体（行途中のフッター部分も含む）。
        // コメントが運べないものを `by` がスレッドへ運んではならない。偽造フッターだけだった句は句が無いものとして読む。
        // その後、帰属表示ありなら `normalizeInlineComments` が全コメントに付けるのと全く同じく本物のフッターを付ける。
        const modelId = payload.state?.modelId;
        fixedResolves = plan.resolves.map((r) => {
          // The strips first, the escape last: an `&lt;` made before the
          // attribution-off strip lengthened a forged footer span past the
          // cap that strip enforces (#9940 review, audit 6).
          // 除去を先に、エスケープを最後に: 帰属表示なしの除去より前に `&lt;` を作ると、偽造フッター部分がその除去の
          // 上限を超えて長くなっていた（#9940 レビュー、監査 6）。
          const by =
            r.by === undefined
              ? ''
              : escapeTagOpeners(
                  stripReviewFooter(
                    attribution ? r.by : stripForUnattributedPost(r.by),
                  ).trim(),
                );
          // The ruling note carries its own invisible marker — the autofix
          // census filters the review bot's inline replies by it, and it is
          // not the posted comment-marker shape presubmit reads ids by.
          // Escaping `by` alone is enough HERE, unlike the downgrade
          // reasons' join: everything put in front of it (`R<id> fixed
          // by `) and after it (the marker, the footer) carries no
          // backtick, so no run can re-pair across the concatenation and
          // free a `<` this read as span-interior (#9940 review, round
          // 30 — measured, not assumed: an escape over the assembled
          // line killed no mutant).
          // 判定の注記は自分専用の不可視マーカーを持つ — autofix の集計はレビューボットのインライン返信をそれで選別し、
          // presubmit が ID を読む投稿用コメントマーカーの形とは別物である。ここでは `by` だけをエスケープすれば十分で、
          // 格下げ理由の連結とは異なる: その前（`R<id> fixed by `）と後（マーカー、フッター）に置くものはどれもバッククォートを
          // 含まないので、連結をまたいでコードスパンが組み直され、この読み取りがスパン内部と見なした `<` が解放されることは
          // ない（#9940 レビュー第 30 ラウンド — 推定ではなく実測: 組み立て後の行全体へのエスケープはどのミュータントも
          // 殺さなかった）。
          const line = `${fixedRulingLine(r.id, by)} ${FIXED_RULING_MARKER}`;
          return {
            threadId: r.threadId,
            commentId: r.commentId,
            body:
              normalizeInlineComments(
                [{ body: line }],
                modelId,
                cliVersion,
                attribution,
              )[0]?.body ?? line,
          };
        });
        // Phrased as a PLAN: the line is written before the dry-run
        // check and before any write, and a resolve mutation can still
        // fail — a past-tense "resolved" here would claim what the
        // bookkeeping below may then deny in the same stream (#9940
        // review).
        // 「計画」として表現する: この行は dry-run の判定より前、いかなる書き込みより前に出力され、解決の変更（mutation）は
        // まだ失敗し得る — ここで過去形の「resolved」と書くと、下の記帳処理が同じ出力の中で否定し得ることを主張してしまう
        // （#9940 レビュー）。
        writeStderrLine(
          `Thread lifecycle: ${plan.resolves.length} thread(s) to resolve ` +
            `for ${fixedFindings.length} fixed ruling(s). ` +
            preStampCaveat,
        );
      }
      for (const id of plan.unmatchedFixed) {
        writeStderrLine(
          `Thread lifecycle: fixed ruling ${id} resolved nothing — no ` +
            `live thread this account opened carries it (already ` +
            `resolved, or never posted), or the one that does is taking ` +
            `this round's still-standing re-post. ${preStampCaveat}`,
        );
      }
    }
  }

  // 【補足】post: GitHub の Create Review API（POST repos/{owner}/{repo}/pulls/{n}/reviews）へ送る本体。
  // event と body はここまでで計算したもので、comments はスレッド返信へ迂回したものを除いた集合。
  const post = {
    commit_id: payload.commit_id,
    event,
    body,
    comments: reviewComments,
  };

  const target = aoneWrite
    ? `a1 repo mr comment create --mr ${args.pr} --repo ${args.repo}` +
      ` (${finalComments.length} inline + summary` +
      (event === 'APPROVE' ? ' + a1 repo mr approve' : '') +
      `)`
    : `repos/${args.repo}/pulls/${args.pr}/reviews`;
  if (args.dryRun) {
    writeStderrLine(
      `Authorised (${auth.why}) and the payload is consistent. ` +
        `--dry-run: not posting.`,
    );
    writeStdoutLine(
      JSON.stringify(
        {
          posted: false,
          // A dry run whose gate could not run (missing capture) composes
          // the preview but reports the real post would refuse — the
          // reason distinguishes it from both a would-post and the
          // real write's exit-3 refusal shape. The same-commit tripwire
          // previews its refusal the same way.
          // ゲートを実行できなかった（取得物が無い）dry run はプレビューを合成するが、本番の投稿なら拒否されると報告する —
          // reason により「投稿するはず」とも、本番書き込みの exit-3 拒否形とも区別できる。同一コミットの検知線も同じ方法で
          // 拒否をプレビューする。
          wouldPost: !anchorsUnchecked && !alreadyPostedThisCommit,
          ...(alreadyPostedThisCommit
            ? { reason: 'already-posted-this-commit' }
            : anchorsUnchecked
              ? { reason: 'aone-diff-missing' }
              : {}),
          target,
          event,
          cappedBy,
          floorEnforced: floorEnforced.length,
          ...(carriedReplies.length > 0
            ? { carriedRepliesPlanned: carriedReplies.length }
            : {}),
          ...(fixedResolves.length > 0
            ? { threadsResolvedPlanned: fixedResolves.length }
            : {}),
          // Aone-only gate counts — the GitHub server performs this
          // validation itself; the fields exist only where the gate ran.
          // Aone 専用のゲート件数 — GitHub はサーバーがこの検証を自ら行うので、フィールドはゲートが実行された場合にだけ存在する。
          // 【補足】`...(cond ? {...} : {})` は条件付きでプロパティを追加する慣用句（オブジェクトのスプレッド構文）。
          ...(aoneWrite && !anchorsUnchecked
            ? { anchorsRelocated, anchorsDiscarded }
            : {}),
        },
        null,
        2,
      ),
    );
    return;
  }

  if (aoneWrite) {
    // The Aone posting path — one `a1 repo mr comment create` per inline
    // finding, the summary last, `a1 repo mr approve` on an APPROVE.
    // GitHub's Create Review is atomic; this is N+1 calls, so the failure
    // shapes differ: the provider throws AonePartialPostError when a write
    // fails mid-batch, and the report below names exactly what landed.
    // Aone の投稿経路 — インライン指摘ごとに `a1 repo mr comment create` を 1 回、要約を最後に、APPROVE なら
    // `a1 repo mr approve`。GitHub の Create Review は原子的だが、こちらは N+1 回の呼び出しなので失敗の形が異なる:
    // 途中で書き込みが失敗するとプロバイダーは AonePartialPostError を投げ、下の報告は実際に届いたものを正確に示す。
    let result: AoneSubmitResult;
    try {
      result = submitAoneReview({
        prNumber: args.pr,
        ownerRepo: args.repo,
        // The structural gate above refused a payload without one.
        // 上の構造ゲートが commit_id の無いペイロードを拒否済み。
        commitId: payload.commit_id as string,
        event: event as 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT',
        body,
        // The consistency gate above refused every comment lacking these;
        // the `??` defaults exist only for the type.
        // 上の整合性ゲートがこれらを欠くコメントをすべて拒否済み。`??` の既定値は型のためだけにある。
        comments: finalComments.map((c) => ({
          path: c.path ?? '',
          line: c.line ?? 0,
          body: c.body ?? '',
        })),
      });
    } catch (err) {
      const partial = err instanceof AonePartialPostError ? err : undefined;
      if (partial === undefined) {
        // Two shapes here. The DELIBERATE pre-write refusals (head drift,
        // oversized message) keep the exit-3 refusal shape: deterministic,
        // nothing landed, named in the skill's refusal-shape list.
        // EVERYTHING else — auth expiry, a DNS blip in the mr view read,
        // the 120 s deadline — is an ordinary command failure with
        // provably nothing landed: RETHROW it, the same shape the gh path
        // gives, so a recoverable blip is retryable instead of reading as
        // "a complete, correct outcome" and losing the authorised review.
        // ここには 2 つの形がある。「意図的な」書き込み前の拒否（head のずれ、メッセージ過大）は exit-3 の拒否形を保つ:
        // 決定的で、何も届いておらず、スキルの拒否形一覧に名前がある。それ以外のすべて — 認証の期限切れ、mr view 読み取り時の
        // DNS の一時障害、120 秒の期限 — は、何も届いていないことが証明できる通常のコマンド失敗なので、gh 経路と同じ形で
        // 再送出する。こうして回復可能な一時障害は「完全で正しい結果」と読まれて許可済みのレビューを失うのではなく、再試行可能になる。
        if (!((err as Error)?.message ?? '').startsWith('refusing to post:')) {
          throw err;
        }
        refuse(
          `REFUSED to post to ${args.repo}#${args.pr} on Aone Code: ` +
            `${(err as Error).message} Nothing was written; ` +
            `the findings are in the terminal output and the saved report.`,
          'aone-post-refused',
        );
      }
      // A mid-batch failure: part of the review IS on the MR. The JSON
      // carries the structured counts AonePartialPostError exists for —
      // `posted: false` alone would let a wrapper that retries on
      // "not posted" double-post everything that landed. `partial: true`
      // is the do-not-retry signal; the ids make "inspect the MR"
      // concrete. `ambiguous` counts as landed: the FAILED write may have
      // reached the server (accepted, then the transport died), so the MR
      // can carry a comment the count never saw — and it rides the stdout
      // JSON too: all-zero counts with a silent ambiguous flag read as a
      // clean total failure, and a user hand-posting the "remainder"
      // double-posts the comment the count never saw.
      // Vouch for the writes that DID land: cleanup still runs after this
      // failure (Step 9), and without the ids the tripwire would flag
      // submit's own partial post as a bypass. The ambiguous write has no
      // id to vouch with — it stays unvouched, and any flag it draws is
      // the "inspect the MR" this report asks for.
      // バッチ途中の失敗: レビューの一部は MR 上に「ある」。JSON は AonePartialPostError が存在する目的である構造化された
      // 件数を運ぶ — `posted: false` だけだと「投稿されていない」なら再試行するラッパーが、届いたものすべてを二重投稿しかねない。
      // `partial: true` が「再試行するな」の合図で、ID が「MR を確認せよ」を具体的にする。`ambiguous` は届いたものとして数える:
      // 「失敗した」書き込みがサーバーに届いている可能性がある（受理された後に通信が切れた）ので、MR には件数が把握していない
      // コメントがあり得る — それも標準出力の JSON に載せる: 件数がすべて 0 で ambiguous が黙っていると、きれいな全体失敗と
      // 読まれ、「残り」を手で投稿するユーザーが件数の知らないコメントを二重投稿してしまう。
      // 「実際に届いた」書き込みは保証しておく: この失敗の後も cleanup は実行され（Step 9）、ID が無いと検知線が submit 自身の
      // 部分投稿を迂回として警告する。曖昧な書き込みには保証に使う ID が無いので未保証のまま残り、それが引き起こす警告は
      // この報告が求める「MR を確認せよ」に当たる。
      recordAoneReceipt(args.pr, partial.inlineCommentIds, event);
      const landed =
        partial.postedInline > 0 || partial.summaryPosted || partial.ambiguous;
      writeStderrLine(
        `FAILED to post the review to ${args.repo}#${args.pr} on Aone ` +
          `Code: ${partial.message}` +
          (landed
            ? ` Part of the review may already be on the MR — do NOT ` +
              `re-run submit (it would post twice); inspect the MR. ` +
              `Posting any remainder is the USER's call to make by hand ` +
              `— it is never an agent action.`
            : ''),
      );
      if (partial.headMovedDuringPost) {
        // The same disclosure the success path prints — adding a write
        // failure must not silently remove it: the landed pins may
        // reference code the author already replaced, and the user
        // hand-posting the remainder must know.
        // 成功経路が出力するのと同じ開示 — 書き込み失敗が加わったからといって黙って消してはならない: 届いたピン（アンカー）は
        // 作者が既に置き換えたコードを指している可能性があり、残りを手で投稿するユーザーはそれを知る必要がある。
        writeStderrLine(
          `WARNING: the MR head MOVED during posting — the comments ` +
            `that landed may reference code the author already replaced.`,
        );
      } else if (partial.headMovedDuringPost === undefined) {
        // The same unknown state the success path discloses — the
        // re-read dies in the same outage that killed the batch, so
        // this is the ordinary partial shape: the user hand-posting
        // the remainder must not read silence as "the landed pins
        // were verified against the live head".
        // 成功経路が開示するのと同じ「不明」状態 — 再読み取りはバッチを止めたのと同じ障害で失敗するので、これはごく普通の
        // 部分投稿の形である: 残りを手で投稿するユーザーが、沈黙を「届いたピンは最新の head に対して検証済み」と読んではならない。
        writeStderrLine(
          `WARNING: could not re-verify the MR head after the failed ` +
            `post — confirm the landed pins still anchor the live head ` +
            `before hand-posting the remainder.`,
        );
      }
      writeStdoutLine(
        JSON.stringify(
          {
            posted: false,
            reason: 'aone-post-failed',
            partial: true,
            postedInline: partial.postedInline,
            postedCommentIds: partial.inlineCommentIds,
            summaryPosted: partial.summaryPosted,
            ambiguous: partial.ambiguous,
          },
          null,
          2,
        ),
      );
      process.exitCode = 3;
      return;
    }
    // URL for the Posted line: the receipt's webUrl is the MR's own
    // detailUrl, captured by submitAoneReview's pre-write drift-gate read.
    // detailUrl is a stable attribute of the MR, so a re-query through the
    // reader's composeUrl cannot return a link that read lacked — it would
    // only pay a blocking a1 call (120 s deadline, transient retries) on
    // exactly the flaky-platform state that lost the field. '' stays '':
    // the skill relays the target's coordinates (and never assembles a
    // link — the nested-group owner/repo collapse could name a different
    // repo).
    // 「Posted」行用の URL: 受領結果の webUrl は MR 自身の detailUrl で、submitAoneReview の書き込み前のずれ検査の読み取りで
    // 取得したもの。detailUrl は MR の安定した属性なので、reader の composeUrl で再照会しても、その読み取りに無かったリンクは
    // 返らない — フィールドを失ったまさにその不安定な状態で、ブロッキングな a1 呼び出し（120 秒の期限、一時的な再試行）の費用を
    // 払うだけになる。'' は '' のまま: スキルは対象の座標を伝え、リンクを組み立てることはしない（入れ子グループの
    // owner/repo の潰れで別のリポジトリを指し得るため）。
    const postedUrl = result.webUrl;
    writeStderrLine(
      `Posted ${event} to ${args.repo}#${args.pr} — ${auth.why}` +
        (cappedBy.length ? ` (capped by ${cappedBy.join(', ')})` : '') +
        '.' +
        (postedUrl ? ` ${postedUrl}` : ''),
    );
    if (event === 'REQUEST_CHANGES') {
      // D6: no native reject exists on Aone — the blocking header and any
      // unresolved inline Critical discussions carry the semantics a GitHub
      // REQUEST_CHANGES event carries natively. But a REQUEST_CHANGES can
      // post with ZERO inline Criticals (they were all body-level), and
      // then nothing mechanically blocks the merge — say which shape this
      // was, counted off the same comments the consistency gate marked.
      // The blocking GATE is named too: a1 cannot mark a comment as an AI
      // comment (probed 2026-08-21 on a scratch CR — no auto-flag for the
      // posting identity, no explicit flag; issue #9614), so the posted
      // comments sit in the generic discussion gate only, and a repo's
      // dedicated ai_comment merge gate never sees them. Until a1 ships a
      // flag, this note is the disclosure.
      // D6: Aone にはネイティブの「却下」が無い — ブロッキングの見出しと未解決のインライン Critical の議論が、GitHub の
      // REQUEST_CHANGES イベントがネイティブに持つ意味を担う。しかし REQUEST_CHANGES はインライン Critical が 0 件でも
      // 投稿され得て（すべて本文レベルだった場合）、そのときマージを機械的にブロックするものは何も無い — 整合性ゲートが
      // マーカーを確認したのと同じコメントから数え、どちらの形だったかを伝える。ブロッキングの「ゲート」も明示する:
      // a1 はコメントを AI コメントとして印付けできない（2026-08-21 に試験用 CR で確認 — 投稿者の自動印付けも明示フラグも
      // 無い; issue #9614）ので、投稿したコメントは汎用の議論ゲートにだけ入り、リポジトリ専用の ai_comment マージゲートには
      // 見えない。a1 がフラグを出すまでは、この注記が開示である。
      const criticalsPosted = (payload.comments ?? []).filter(
        (c) => severityOf(c) === 'critical',
      ).length;
      writeStderrLine(
        criticalsPosted > 0
          ? `Note: Aone Code has no native request-changes state — the ` +
              `summary comment carries the blocking header, and the ` +
              `${criticalsPosted} inline Critical(s) block the merge ` +
              `while their discussions stay unresolved. They are NOT ` +
              `marked as AI comments — \`a1 repo mr comment create\` ` +
              `cannot set the flag — so they join the generic ` +
              `discussion gate only; a repo's dedicated ai_comment ` +
              `merge gate does not track them.`
          : `Note: Aone Code has no native request-changes state — the ` +
              `summary comment carries the blocking header, but this ` +
              `review posted NO inline Critical discussions, so nothing ` +
              `mechanically blocks the merge; the header is advisory.`,
      );
    }
    if (event === 'APPROVE' && !result.approved) {
      // Inline + summary are posted; only the native approval is missing.
      // The post stands — name the one command that completes it, and name
      // the USER as its actor: Step 7 forbids the agent every `a1` write,
      // and "run it by hand" without an actor would hand the agent the
      // exact call the rule exists to prevent.
      // インラインと要約は投稿済みで、欠けているのはネイティブの承認だけ。投稿はそのまま有効 — 完了させる 1 つのコマンドを
      // 示し、その実行者として「ユーザー」を明示する: Step 7 はエージェントにあらゆる `a1` の書き込みを禁じており、実行者を
      // 書かずに「手で実行せよ」と言うと、規則が防ごうとしているまさにその呼び出しをエージェントに渡してしまう。
      writeStderrLine(
        `WARNING: the review is posted but \`a1 repo mr approve ` +
          `${args.pr} --repo ${args.repo}\` failed` +
          (result.approveError ? ` (${result.approveError})` : '') +
          ` — ask the USER to run that command to complete the approval; ` +
          `it is never an agent action.`,
      );
    }
    if (result.headMovedDuringPost) {
      // The drift gate is check-then-post; an AGit-Flow amend pushed
      // DURING the (minutes-long) batch orphans every inline comment. The
      // post stands — disclose that the pins may not.
      // ずれ検査は「確認してから投稿」方式なので、（数分かかる）バッチの「最中」に AGit-Flow の amend が push されると、
      // すべてのインラインコメントが孤立する。投稿はそのまま有効 — ピンはそうでないかもしれないと開示する。
      writeStderrLine(
        `WARNING: the MR head MOVED during posting — the inline comments ` +
          `may reference code the author already replaced. Re-review the ` +
          `new head before relying on the posted pins.`,
      );
    } else if (result.headMovedDuringPost === undefined) {
      // The post-batch re-read FAILED — "could not verify" is not
      // "verified stable", and the success report must not claim the
      // pins held.
      // バッチ後の再読み取りが「失敗」した — 「検証できなかった」は「安定を検証した」ではなく、成功報告がピンは保たれたと
      // 主張してはならない。
      writeStderrLine(
        `WARNING: could not re-verify the MR head after posting — ` +
          `confirm the pins still anchor the live head before relying ` +
          `on them.`,
      );
    }
    // Receipt for cleanup's Aone bypass audit — see recordAoneReceipt. An
    // accepted-but-unreadable comment carries no id (inlineCommentIds holds
    // only the ids a1 reported); it cannot be vouched for and may draw a
    // flag — the same trade-off the gh half makes on an unreadable review
    // id, fail-safe toward over-flagging.
    // cleanup の Aone 迂回監査用の受領記録 — recordAoneReceipt を参照。受理されたが読めないコメントは ID を持たず
    // （inlineCommentIds は a1 が報告した ID だけを持つ）、保証できないので警告を招き得る — gh 側が読めないレビュー ID で
    // 行うのと同じトレードオフで、過剰に警告する側へ倒す安全策。
    recordAoneReceipt(
      args.pr,
      [
        ...result.inlineCommentIds,
        ...(typeof result.summaryCommentId === 'number'
          ? [result.summaryCommentId]
          : []),
      ],
      event,
    );
    writeStdoutLine(
      JSON.stringify(
        {
          posted: true,
          event,
          cappedBy,
          inlineComments: result.postedInline,
          // The ids the success path reads back — the same audit the
          // partial shape surfaces and the gh path's receipt records.
          // Without them a successful run leaves nothing to reconcile
          // "what did this post" against the MR.
          // 成功経路が読み戻した ID — 部分投稿の形が示し、gh 経路の受領記録が残すのと同じ監査情報。これが無いと、成功した実行は
          // 「何を投稿したか」を MR と突き合わせる材料を何も残さない。
          postedCommentIds: result.inlineCommentIds,
          ...(result.summaryCommentId !== undefined
            ? { summaryCommentId: result.summaryCommentId }
            : {}),
          floorEnforced: floorEnforced.length,
          anchorsRelocated,
          anchorsDiscarded,
          summaryPosted: result.summaryPosted,
          ...(event === 'APPROVE' ? { approved: result.approved } : {}),
          ...(postedUrl ? { url: postedUrl } : {}),
        },
        null,
        2,
      ),
    );
    return;
  }

  // Send the bytes we validated, over stdin — not the pathname. `--input <file>`
  // re-opens the file here, so another workspace process (or a symlink swap)
  // could replace or truncate it between the validation above and this call, and
  // GitHub would receive a payload that never passed the gate. `--input -` posts
  // exactly the object we parsed and checked. (Still `--input`, never `-f body=`,
  // so the body's newlines reach GitHub as newlines.)
  // 検証したバイト列そのものを、パス名ではなく標準入力で送る。`--input <file>` だとここでファイルを開き直すので、別の
  // ワークスペースのプロセス（やシンボリックリンクの差し替え）が上の検証とこの呼び出しの間にファイルを置き換えたり切り詰めたり
  // でき、GitHub はゲートを通っていないペイロードを受け取ることになる（TOCTOU 競合）。`--input -` は解析・検査したオブジェクトを
  // そのまま投稿する。（それでも `-f body=` ではなく `--input` を使うので、本文の改行は改行のまま GitHub に届く。）
  const response = ghWithInput(
    JSON.stringify(post),
    'api',
    target,
    '--input',
    '-',
  );
  // GitHub's answer, read best-effort: `id` feeds the bypass-audit receipt
  // below; `html_url` is the deep link to the review just created, surfaced in
  // both output channels so the summary the user reads can carry it — without
  // it, "view what was posted" means hand-assembling a PR URL.
  // GitHub の応答をベストエフォートで読む: `id` は下の迂回監査用の受領記録に使い、`html_url` は作成したばかりのレビューへの
  // 直接リンクで、ユーザーが読む要約に載せられるよう両方の出力に出す — これが無いと「投稿内容を見る」には PR の URL を手で
  // 組み立てる必要がある。
  let reviewId: number | undefined;
  let reviewUrl: string | undefined;
  try {
    const parsed = JSON.parse(response) as { id?: number; html_url?: string };
    if (typeof parsed.id === 'number') reviewId = parsed.id;
    if (typeof parsed.html_url === 'string' && parsed.html_url.trim() !== '') {
      reviewUrl = parsed.html_url;
    }
  } catch {
    /* response metadata only — the post itself succeeded */
    // 応答のメタデータにすぎない — 投稿自体は成功している。
  }
  // No deep link in GitHub's answer (or an unparseable one): the provider
  // COMPOSES the PR-page URL — deterministic grammar, no API call, and the
  // host axis binds to the routing the write just took. This used to be a
  // prose assembly in the skill; the receipt carries it now. A hostless
  // corner fails CLOSED: the compose yields '' and this receipt stays
  // linkless rather than affirming a host the write may not have taken
  // (gh's own hosts.yml default is not visible here).
  // GitHub の応答に直接リンクが無い（または解析できない）場合: プロバイダーが PR ページの URL を「組み立てる」— 決定的な文法で
  // API 呼び出しは無く、ホスト軸は書き込みが今使った送信先に結び付く。以前はスキル側の文章で組み立てていたが、今は受領結果が
  // 運ぶ。ホストの無い端のケースは閉じる側に失敗する: 組み立ては '' を返し、書き込みが使っていないかもしれないホストを
  // 断言するより、リンクなしのままにする（gh 自身の hosts.yml の既定値はここからは見えない）。
  // 【補足】`??=` は「左辺が null/undefined のときだけ代入する」演算子（Null 合体代入）。
  reviewUrl ??= githubReader.composeUrl(args.pr, args.repo);
  // Receipt for cleanup's bypass audit: EVERY review this session was
  // authorised to create, by id. The audit lists reviews by the reviewing
  // account inside the window and flags any the receipt does not vouch for —
  // without the id, a bypass posted through `gh pr review` (a review, not an
  // issue comment) would be indistinguishable from the sanctioned one.
  //
  // The receipt ACCUMULATES ids rather than overwriting: the audit window
  // spans drift restarts (fetch-pr preserves `auditSince`), so two sanctioned
  // submits can fall in one window. A single-id receipt vouched only for the
  // last, and the earlier legitimate review was then flagged as a bypass —
  // a false positive for a write submit itself made. So read the prior ids,
  // add this one, dedupe, write back. Best-effort: a receipt failure must
  // never fail a review that DID post.
  // cleanup の迂回監査用の受領記録: このセッションが作成を許可されたすべてのレビューを ID で記録する。監査は時間枠内に
  // レビュー用アカウントが作ったレビューを列挙し、受領記録が保証しないものを警告する — ID が無いと、`gh pr review` 経由で
  // 投稿された迂回（issue コメントではなくレビュー）と正当なものを区別できない。
  //
  // 受領記録は上書きせず ID を「累積」する: 監査の時間枠はドリフトによる再起動をまたぐ（fetch-pr が `auditSince` を保持する）ので、
  // 正当な submit が 1 つの枠に 2 回入り得る。ID 1 つだけの受領記録は最後のものしか保証せず、以前の正当なレビューが迂回として
  // 警告されていた — submit 自身が行った書き込みに対する誤検知である。そこで以前の ID を読み、今回の ID を足し、重複を除いて
  // 書き戻す。ベストエフォート: 受領記録の失敗で、実際に投稿できたレビューを失敗にしてはならない。
  try {
    if (typeof reviewId === 'number') {
      const receiptPath = tmpFile(`pr-${args.pr}`, 'submit-receipt.json');
      const priorIds = readReceiptIds(receiptPath, parseReceiptIds);
      const reviewIds = [...new Set([...priorIds, reviewId])];
      ensureReviewTmpDir('submit');
      atomicWriteFileSync(
        receiptPath,
        `${JSON.stringify({
          ...readReceiptObject(receiptPath),
          reviewIds,
          event,
          // The commit the landed review posted — the same-commit retry
          // tripwire's key. A re-submit at this commit would reply this
          // round's own roots back to themselves (PR #15853).
          // 投稿されたレビューのコミット — 同一コミット再試行の検知線のキー。このコミットで再 submit すると、このラウンド
          // 自身のルートに向けて返信してしまう（PR #15853）。
          lastCommitId: payload.commit_id,
          postedAt: new Date().toISOString(),
        })}\n`,
      );
    }
  } catch (err) {
    // Audit metadata only — the post itself succeeded — but never silent,
    // and never through the throwing writer (see recordAoneReceipt).
    // 監査用メタデータにすぎない（投稿自体は成功している）が、黙らず、例外を投げる書き込み関数も使わない（recordAoneReceipt 参照）。
    writeStderrLineSafe(
      `submit: could not record the receipt (${(err as Error).message}); ` +
        `cleanup's bypass audit will not see this review's id.`,
    );
  }
  writeStderrLine(
    `Posted ${event} to ${args.repo}#${args.pr} — ${auth.why}` +
      (cappedBy.length ? ` (capped by ${cappedBy.join(', ')})` : '') +
      '.' +
      (reviewUrl ? ` ${reviewUrl}` : ''),
  );
  // The thread bookkeeping, after the atomic verdict landed. Replies and
  // resolves are N independent calls — unlike the review, there is no
  // all-or-nothing — so each failure is named and counted, never silently
  // dropped and never fatal to the review that already posted. A failed
  // carried reply leaves the finding on the ledger marker (the next round
  // re-rules it); a failed fixed REPLY skips that thread's resolve too —
  // resolving without the `fixed by` note would close the thread with no
  // record of why.
  // 原子的な結論が届いた後のスレッドの記帳。返信と解決は N 回の独立した呼び出しで、レビューと違って全部か無しかではない —
  // そこで各失敗は名前を挙げて数え、黙って捨てることも、既に投稿されたレビューを致命的に失敗させることもしない。引き継ぎ返信が
  // 失敗すると指摘は台帳マーカーに残る（次のラウンドで判定し直す）。修正済みの「返信」が失敗した場合はそのスレッドの解決も
  // 飛ばす — `fixed by` の注記なしで解決すると、理由の記録が無いままスレッドが閉じてしまう。
  let carriedRepliesPosted = 0;
  let threadsResolved = 0;
  let threadActionFailures = 0;
  for (const reply of carriedReplies) {
    try {
      postReviewReply(args.repo, args.pr, reply.commentId, reply.body);
      carriedRepliesPosted++;
    } catch (err) {
      threadActionFailures++;
      writeStderrLine(
        `WARNING: carried reply into thread comment ${reply.commentId} ` +
          `failed: ${(err as Error).message} — the finding stays on the ` +
          `ledger and is re-ruled next round.`,
      );
    }
  }
  for (const resolve of fixedResolves) {
    try {
      postReviewReply(args.repo, args.pr, resolve.commentId, resolve.body);
    } catch (err) {
      threadActionFailures++;
      writeStderrLine(
        `WARNING: fixed-ruling reply into thread comment ` +
          `${resolve.commentId} failed: ${(err as Error).message} — the ` +
          `thread is left UNRESOLVED; resolve it by hand — a later round ` +
          `re-rules it only if the blocker re-check re-promotes the ` +
          `thread's root.`,
      );
      continue;
    }
    try {
      resolveReviewThread(resolve.threadId);
      threadsResolved++;
    } catch (err) {
      threadActionFailures++;
      writeStderrLine(
        `WARNING: resolveReviewThread(${resolve.threadId}) failed: ` +
          `${(err as Error).message} — the reply landed; resolve the ` +
          `thread by hand.`,
      );
    }
  }
  writeStdoutLine(
    JSON.stringify(
      {
        posted: true,
        event,
        cappedBy,
        inlineComments: post.comments.length,
        floorEnforced: floorEnforced.length,
        ...(carriedRepliesPosted > 0
          ? { carriedReplies: carriedRepliesPosted }
          : {}),
        ...(threadsResolved > 0 ? { threadsResolved } : {}),
        ...(threadActionFailures > 0 ? { threadActionFailures } : {}),
        ...(reviewUrl ? { url: reviewUrl } : {}),
      },
      null,
      2,
    ),
  );
}

export const submitCommand: CommandModule = {
  command: 'submit',
  describe:
    'Post the review to the pull request — GitHub via gh, Aone Code via a1 — the ONLY write in this skill. Refuses unless the run is authorised to publish.',
  builder: (yargs) =>
    yargs
      .option('pr', {
        type: 'number',
        demandOption: true,
        describe: 'PR number',
      })
      .option('repo', {
        type: 'string',
        demandOption: true,
        describe: '<owner>/<repo> to post to',
      })
      .option('review', {
        type: 'string',
        demandOption: true,
        describe:
          'Path to the review JSON (commit_id / comments / state). event and body are computed here from state and the comments — do not include them.',
      })
      .option('skill-args', {
        type: 'string',
        describe:
          "Path to the CLI-written record of the review's invocation arguments (defaults to .qwen/tmp/qwen-skill-args-review.txt). Its `--comment` — or the standing `review.comment` setting — is what authorises a post. Deliberately NOT the parser's JSON output: that is a document the caller writes, and a caller that wants to post can write anything in it.",
      })
      .option('user-authorized', {
        type: 'boolean',
        default: false,
        describe:
          'Pass ONLY when the user asked, in a message they typed this session, for this review to be published. Never infer it.',
      })
      .option('host', {
        type: 'string',
        describe:
          'The host the target lives on. SELECTS the platform the write lands on: a canonical Aone host (code.alibaba-inc.com or gitlab.alibaba-inc.com) routes the post at a1, anything else at gh (a GitHub Enterprise host routes gh via GH_HOST). It is also the remedy the target-platform-unbound refusal names.',
      })
      .option('dry-run', {
        type: 'boolean',
        default: false,
        describe: 'Check authorisation and payload consistency, then stop.',
      }),
  // 【補足】handler: CLI バージョンと利用者の review 設定（attribution / comment / severityFloor）を取得して
  // runSubmit() に渡す。getCliVersion() が非同期なので handler は async になっている。
  handler: async (argv) => {
    // Do not use CLI_VERSION here: esbuild replaces it with a build-time value.
    // ここで CLI_VERSION を使わない: esbuild がビルド時の値に置き換えてしまうため。
    const cliVersion =
      footerVersion(process.env['QWEN_CODE_STARTUP_VERSION']) ??
      (await getCliVersion());
    const review = operatorReviewSettings();
    runSubmit(argv as unknown as SubmitArgs, cliVersion, {
      attribution: review.attribution,
      defaultComment: review.comment,
      defaultSeverityFloor: review.severityFloor,
    });
  },
};
