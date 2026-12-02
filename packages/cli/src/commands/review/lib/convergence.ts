/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// Is this review loop converging, and if not, why?
//
// A push-triggered review plus an agent addressing its findings is a feedback
// loop, and the loop's gain can exceed 1: every accepted fix widens the diff,
// the next round reviews more code, and more findings come back. Measured on
// this repository, PRs have carried hundreds of open threads and still not
// settled — one closed unmerged at ~500.
//
// The damper the pipeline already has is the round-adaptive posting floor, but
// nothing tells the humans WHY a particular loop is not settling. This module
// answers that from facts the round already holds, and it answers only that:
// it states what it measured and what the shapes usually mean, and it makes no
// decision. Whether to keep fixing, restructure, split or land is the author's
// and the operator's call — the skill holds advisory power, never decision
// power, so nothing here withholds a finding, caps a verdict, or changes what
// the round posts.
//
// Every trigger is a comparison between THIS pull request's own rounds. There
// is no threshold, no "too many comments" number: a volume bar is somebody's
// policy, and a policy the tool owns is a policy the tool would have to defend
// on repositories it knows nothing about. A PR diverging at 40 comments
// deserves the reading that a threshold of 100 would have delayed, and a large
// review whose findings are shrinking deserves no interruption at all.
//
// 日本語
// このレビューループは収束しつつあるか。そうでないなら、なぜか。
//
// push をトリガーとするレビューと、その指摘に対応するエージェントの組はフィードバックループであり、
// ループゲインは 1 を超え得る: 受け入れた修正ごとに差分が広がり、次のラウンドはより多くのコードを
// レビューし、より多くの指摘が返ってくる。このリポジトリで実測すると、数百の未解決スレッドを抱えても
// 落ち着かない PR があり、1 件は約 500 でマージされずに閉じられた。
//
// パイプラインが既に持つダンパー（減衰器）はラウンド適応型の投稿下限（posting floor）だが、特定のループが
// なぜ落ち着かないのかを人間に伝えるものは無かった。このモジュールはラウンドが既に持つ事実からそれに
// 答え、それ「だけ」に答える: 何を測定したか、その形が通常何を意味するかを述べ、何も決定しない。修正を
// 続けるか、再構成するか、分割するか、マージするかは作者とオペレーターが決めること — スキルが持つのは
// 助言の権限であって決定の権限ではないので、ここには指摘を差し止めたり、判定に上限を掛けたり、ラウンドが
// 投稿する内容を変えたりするものは何も無い。
//
// すべてのトリガーは「この PR 自身のラウンド同士」の比較である。しきい値も「コメントが多すぎる」という
// 数値も無い: 量の基準は誰かのポリシーであり、ツールが持つポリシーは、ツールが何も知らないリポジトリで
// 擁護しなければならないポリシーになる。40 コメントで発散している PR には、しきい値 100 なら遅らせて
// しまった読みがふさわしく、指摘が減りつつある大規模レビューには一切の割り込みが不要である。

// 【補足】このファイルの役割: `/review` の複数ラウンドにわたる「収束診断」を行う純粋関数群。
// - diagnoseConvergence() / renderConvergenceDiagnosis() / recommendationsFor():
//   前ラウンドの台帳（ledger）と今ラウンドの下書きコメントを比べ、再発クラスター・後継チェーン・
//   新規指摘数の非減少を検出して、英中 2 言語の観察文と推奨コードを作る。
// - renderMechanismHealth(): パイプライン自体の不調（投稿下限が効いていない、増分アンカーの連鎖切れ）を開示する。
// - convergenceAssessment() / convergenceAdvisory(): 「Critical が残り続けるループ」を検出し、
//   `land-with-residual-risk`（残余リスクを受け入れてマージ）を助言する（#9410）。
// 主な呼び出し元は compose-review.ts（レビュー本文の組み立て）で、save-artifact.ts も参照する。
// いずれも助言のみで、投稿内容を差し止めたりマージを止めたりはしない。

import {
  LEDGER_ID_TOKEN,
  LEDGER_MAX_FILE,
  LEDGER_MAX_ROUND,
  LEDGER_MAX_TITLE,
  claimLocator,
  isStandInName,
  type LedgerClosure,
  type LedgerFinding,
} from './ledger.js';
import { mdField } from './md-field.js';

/** The id grammar, anchored so a cross-reference in prose cannot match. （ID の文法。文章中の相互参照に一致しないよう先頭に固定する。） */
const ID_HEAD = new RegExp(`^(${LEDGER_ID_TOKEN})`);

/** The round an id was minted in, or undefined when the id is not one. （ID が採番されたラウンド。ID でなければ undefined。） */
// 【補足】台帳 ID は `R<round>-<n>`（例: `R3-2` はラウンド 3 で採番された 2 番目の指摘）。
// `m[1].slice(1)` で先頭の `R` を落とし、`-` の前をラウンド番号として取り出す。
function birthRound(id: unknown): number | undefined {
  if (typeof id !== 'string') return undefined;
  const m = ID_HEAD.exec(id.trim());
  if (!m) return undefined;
  const round = Number(m[1].slice(1).split('-')[0]);
  return Number.isInteger(round) && round > 0 ? round : undefined;
}

/** A file this round and earlier rounds both produced findings in. （今ラウンドと以前のラウンドの両方で指摘が出たファイル（再発クラスター）。） */
export interface RecurrenceCluster {
  file: string;
  /**
   * Rounds that already reported a finding here, ascending — read off the
   * carried ledger ids (`R<round>-<n>`), which is why they are the rounds the
   * REPORT used rather than a count this module invents.
   *
   * 日本語
   * ここで既に指摘を報告したラウンド（昇順）。引き継がれた台帳 ID（`R<round>-<n>`）から読み取るので、
   * このモジュールが作り出した数ではなく、レポートが実際に使ったラウンドである。
   */
  priorRounds: number[];
  /** How many of this round's drafted comments land in this file. （今ラウンドの下書きコメントのうち、このファイルに付く件数。） */
  thisRound: number;
}

/**
 * One of this round's drafted comments, as far as the diagnosis needs it.
 *
 * The carried id is what separates NEW activity from a still-standing finding
 * the round re-posts. Step 6 re-posts every unfixed ledger Critical under its
 * ORIGINAL id, so a single Critical nobody has fixed yet arrives in
 * `drafts` every round: counted as activity it fires both signals forever —
 * a cluster that gains "1 more now" with no new finding ever appearing, and a
 * flat volume trend — which is the steady state, not divergence.
 *
 * 日本語
 * 今ラウンドの下書きコメントの 1 件（診断に必要な範囲）。
 *
 * 引き継がれた ID が、新しい活動と、ラウンドが再投稿する「まだ有効な」指摘とを分ける。Step 6 は未修正の
 * 台帳上の Critical をすべて「元の」ID で再投稿するので、誰もまだ修正していない Critical 1 件は毎ラウンド
 * `drafts` に現れる: それを活動として数えると両方のシグナルが永遠に発火する — 新しい指摘が一度も
 * 現れないのに「今 1 件増えた」クラスターと、横ばいの量の傾向 — が、それは定常状態であって発散ではない。
 */
export interface DraftedFinding {
  /** The path this comment anchors to; empty when it has none. （このコメントが付くパス。無ければ空文字列。） */
  file: string;
  /**
   * The ledger id the body carries when it re-posts an earlier round's
   * finding, as the shared readback extracted it. Absent on a fresh finding,
   * which has no id until this round's ledger is built.
   *
   * 日本語
   * 以前のラウンドの指摘を再投稿するときに本文が持つ台帳 ID（共通の読み戻し処理が抽出したもの）。
   * 新規の指摘には無い（今ラウンドの台帳が構築されるまで ID を持たない）。
   */
  carriedId?: string;
  /**
   * The carried id fronts a NEW defect — one the fix for that entry
   * introduced — rather than a re-assertion of the entry's own claim.
   *
   * A carried id means two things since the fix-induced disposition shipped,
   * and only one of them is a re-post. Without this the trend counted both,
   * so a round that newly identified six defects, four of them re-reported
   * under the ids whose fixes produced them, recorded a first-time count of
   * two — the baseline falling on exactly the churning pull requests where
   * new work was not falling at all. Read off the comment body beside the id,
   * so a marking the reader cannot see is one the count does not get either.
   *
   * 日本語
   * 引き継がれた ID が「新しい」欠陥 — その項目への修正が持ち込んだもの — の先頭に付いており、項目自身の
   * 主張の再主張ではないことを示す。
   *
   * 修正起因（fix-induced）の扱いが導入されて以来、引き継がれた ID は 2 つの意味を持ち、再投稿はその片方
   * だけである。これが無いと傾向は両方を数えるので、6 件の欠陥を新たに特定し、うち 4 件をそれを生んだ修正の
   * ID で再報告したラウンドは初出数を 2 と記録していた — まさに新しい作業が全く減っていない、かき回されて
   * いる PR でベースラインが下がっていた。ID の横のコメント本文から読み取るので、読み手に見えない印は
   * 件数にも反映されない。
   */
  fixInduced?: boolean;
}

/**
 * One subsystem whose Criticals keep regrowing (#9905): a file that closed
 * Critical(s) in the previous round and again this round — the previous
 * marker's minted closures (`r === round - 1`) and this round's
 * (`r === round`) — while posting a fresh Critical on it now. That is the
 * patch-and-regress shape: each fix grew the next Critical in the same
 * mechanism, which is a claim about the MECHANISM, not about any one
 * finding.
 *
 * 日本語
 * Critical が再生し続けるサブシステム 1 つ（#9905）: 前ラウンドと今ラウンドの両方で Critical を閉じた
 * （前マーカーが採番したクローズ `r === round - 1` と今ラウンドのもの `r === round`）うえで、今そこに新たな
 * Critical を投稿しているファイル。これは「パッチを当てては退行する」形である: 各修正が同じ仕組みの中に
 * 次の Critical を育てた。これは個々の指摘ではなく「仕組み（MECHANISM）」についての主張である。
 */
export interface SuccessorChain {
  /** The subsystem, named by the file every generation landed on. （サブシステム。全世代が着地したファイル名で表す。） */
  file: string;
  /**
   * The closure ids of each of the two rounds, oldest first —
   * `[round N-1's, round N's]`. `newIds` is the chain's final generation
   * but is NOT in this array; the renderer appends it.
   *
   * 日本語
   * 2 ラウンドそれぞれのクローズ ID（古い順）— `[ラウンド N-1 のもの, ラウンド N のもの]`。`newIds` は
   * チェーンの最終世代だがこの配列には「含まれない」。描画側が末尾に付け足す。
   */
  generations: string[][];
  /** The fresh Critical ids this round posts on the file. （今ラウンドがこのファイルに投稿する新規 Critical の ID。） */
  newIds: string[];
}

/** What the previous round left behind, and how far it can be trusted. （前ラウンドが残したものと、それをどこまで信頼できるか。） */
// 【補足】compose-review.ts がレビューマーカー（PR に投稿された前回のレビュー本文内の機械可読データ）から
// 復元して組み立てる。各フラグは証拠の信頼度を表し、診断文の注記（caveat）に反映される。
export interface PrevRound {
  /** Inline comments the previous round posted, when it recorded the number. （前ラウンドが投稿したインラインコメント数（記録されていれば）。） */
  posted?: number;
  /** Its work list, as the side file recovered it. （サイドファイルから復元した前ラウンドの作業リスト。） */
  findings: readonly LedgerFinding[];
  /**
   * Its marker shed findings to fit the ledger's byte budget, so the list is
   * known-incomplete. Measured at up to 35 shed per round on the worst PRs
   * this feature targets — exactly the loops the diagnosis speaks to, so the
   * undercount is disclosed rather than presented as a full count.
   *
   * 日本語
   * マーカーが台帳のバイト予算に収めるため指摘を削った（shed）ので、一覧は不完全と分かっている。この機能が
   * 対象とする最悪の PR では 1 ラウンドあたり最大 35 件が削られたと測定されており、まさに診断が語る
   * ループなので、数え不足は完全な数として示さず開示する。
   */
  truncated?: boolean;
  /**
   * The marker it came from was not posted by this account. Recovery adopts
   * the highest-round marker whoever posted it, so the round numbers a
   * cluster cites can name rounds this account never ran. Disclosed rather
   * than dropped: the citation is still the best evidence available, and a
   * reader who knows where it came from can check it.
   *
   * 日本語
   * 由来のマーカーをこのアカウントが投稿していない。復元処理は投稿者にかかわらず最大ラウンドのマーカーを
   * 採用するので、クラスターが引用するラウンド番号はこのアカウントが実行していないラウンドを指し得る。
   * 捨てずに開示する: 引用は依然として入手可能な最良の証拠であり、出所を知る読み手なら確認できる。
   */
  foreign?: boolean;
  /**
   * The work list is WHOLE — nothing was shed by the marker's byte budget,
   * nothing was refused by the admission test, and it really was recovered.
   * Absence of an id from an incomplete list proves nothing.
   *
   * 日本語
   * 作業リストが「完全」— マーカーのバイト予算で削られたものも、受理テストで拒否されたものも無く、実際に
   * 復元できた。不完全な一覧に ID が無いことは何も証明しない。
   */
  complete?: boolean;
  /**
   * That foreign marker was MERGED over this account's own findings, which
   * survive the union under their own ids. It changes what the disclosure
   * can honestly claim: "may not be this account's own" over a work list
   * that is predominantly this account's own certified entries overstates
   * by exactly the part the union protected.
   *
   * 日本語
   * その他アカウントのマーカーが、このアカウント自身の指摘の上に「マージ」された（自身の指摘は自身の ID で
   * 和集合の中に残る）。これは開示が正直に主張できる内容を変える: 大部分がこのアカウント自身の認証済み
   * 項目である作業リストに「このアカウント自身のものではないかもしれない」と言うと、和集合が守った部分の
   * ぶんだけ誇張になる。
   */
  merged?: boolean;
  /**
   * Its findings were adopted by an ANONYMOUS whole-write — recovery ran
   * with no identity to vouch them (`pr-context` stamps the record). Not
   * `foreign` to the disclosure caveat — an unknown identity is not a
   * foreign author — but the absence-based inferences read the list like a
   * pure-foreign one: a vanished id may sit in a list no identity vouched,
   * so the closure mint and the `land-and-defer` gate both withhold.
   *
   * 日本語
   * 指摘が「匿名の」全体書き込みで採用された — 保証する ID 情報（identity）無しで復元が走った
   * （`pr-context` が記録に刻印する）。開示の注記にとっては `foreign` ではない（不明な identity は他者の
   * 作者ではない）が、不在に基づく推論はこの一覧を純粋な他者のものと同様に扱う: 消えた ID は誰も保証して
   * いない一覧にあるかもしれないので、クローズの採番と `land-and-defer` ゲートはどちらも控える。
   */
  anonymousAdoption?: boolean;
  /**
   * The posting floor it ran under, when its marker recorded one. A round
   * that posted under a different floor is not a comparable point on this
   * loop's volume trend — the posture changed, not the loop.
   *
   * 日本語
   * 前ラウンドが従った投稿下限（マーカーに記録されていれば）。異なる下限で投稿したラウンドは、このループの
   * 量の傾向上で比較可能な点ではない — 変わったのは姿勢であってループではない。
   * 【補足】'c' = critical 下限に解決された、'o' = open（critical に解決されなかった）。
   * compose-review.ts がマーカー作成時に `floorKind === undefined ? 'o' : 'c'` で書き込む。
   */
  floor?: 'c' | 'o';
  /**
   * How many of its comments were findings reported for the FIRST time.
   * The number the trend is about — see `fresh` on the diagnosis.
   *
   * 日本語
   * コメントのうち「初めて」報告された指摘の件数。傾向が対象とする数値 — 診断の `fresh` を参照。
   */
  fresh?: number;
  /** Its own round number; 0 when nothing was recovered. （前ラウンド自身の番号。何も復元できなければ 0。） */
  round?: number;
  /**
   * Whether it carried an incremental anchor THIS round can use — a grafted
   * one whose certifier mismatches, or whose re-run this round's fetch
   * refused or resolved to the head, does not count (Step 1 cannot scope to
   * it, so the chain is still broken). Read only by the mechanism-health
   * check: two consecutive withholds mean every later round re-reads the
   * whole diff until a round's marker carries an anchor again or a graft
   * lands that the round running it can use — which a clean close does not
   * guarantee, because the marker also withholds on a missing fetched sha
   * and on a model-identity drift.
   *
   * 日本語
   * 前ラウンドが「今ラウンドが使える」増分アンカー（incremental anchor）を持っていたか — 認証者が一致しない
   * 接ぎ木（graft）アンカーや、今ラウンドの fetch が再実行を拒否した・head に解決されたアンカーは数えない
   * （Step 1 がそこに範囲を限定できず、連鎖は切れたまま）。仕組みの健全性チェックだけが読む: 連続 2 回の
   * 差し控えは、あるラウンドのマーカーが再びアンカーを持つか、実行ラウンドが使える接ぎ木が着地するまで、
   * 以降の全ラウンドが差分全体を読み直すことを意味する — きれいにラウンドを閉じてもそれは保証されない。
   * マーカーは取得済み sha の欠落やモデル identity のずれでも差し控えるからである。
   */
  anchored?: boolean;
  /**
   * The Criticals that round closed — the closures its marker minted (each
   * carries `r === round`). Absent on every marker written before the field
   * existed, which reads as "no closures recorded" and silences the
   * successor-chain signal: thin history stays silent rather than guesses.
   *
   * 日本語
   * 前ラウンドが閉じた Critical — そのマーカーが採番したクローズ（各々 `r === round` を持つ）。この
   * フィールド導入前に書かれたマーカーには無く、「クローズの記録なし」と読まれて後継チェーンのシグナルを
   * 黙らせる: 薄い履歴では推測せず沈黙する。
   */
  closed?: readonly LedgerClosure[];
}

// 【補足】diagnoseConvergence() の戻り値。renderConvergenceDiagnosis() と recommendationsFor() の入力になる。
export interface ConvergenceDiagnosis {
  /** The round being composed. （組み立て中のラウンド番号。） */
  round: number;
  /** Inline comments this round posts, and the previous round's when known. （今ラウンドが投稿するインラインコメント数と、分かれば前ラウンドの数。） */
  posted: number;
  prevPosted?: number;
  /**
   * How many of those were reported for the FIRST time, this round and the
   * previous one. The trend runs on these, not on the totals: Step 6
   * re-posts every unfixed ledger Critical under its original id, so the
   * re-post floor only ever rises and a loop whose new findings collapsed
   * from five to one still posts more comments than the round before.
   *
   * 日本語
   * そのうち「初めて」報告されたものの数（今ラウンドと前ラウンド）。傾向は合計ではなくこれで判定する:
   * Step 6 は未修正の台帳 Critical をすべて元の ID で再投稿するので、再投稿の下限は増える一方であり、
   * 新しい指摘が 5 件から 1 件に激減したループでも前ラウンドより多くのコメントを投稿する。
   */
  fresh: number;
  prevFresh?: number;
  /** Files that carried findings before and carry more now. （以前に指摘があり、今また指摘があるファイル。） */
  clusters: RecurrenceCluster[];
  /**
   * Subsystems whose Criticals keep regrowing (#9905) — the sharper form of
   * a recurrence cluster: not "the file sees findings again" but "the last
   * two rounds each CLOSED a Critical here and this round posts another",
   * the patch-and-regress chain where each fix grows the next Critical.
   *
   * 日本語
   * Critical が再生し続けるサブシステム（#9905）— 再発クラスターのより鋭い形: 「ファイルにまた指摘が出た」
   * ではなく「直近 2 ラウンドがそれぞれここで Critical を閉じ、今ラウンドがまた 1 つ投稿する」という、
   * 各修正が次の Critical を育てるパッチと退行の連鎖。
   */
  successorChains: SuccessorChain[];
  /** True when this round's volume did not fall below the previous round's. （今ラウンドの量が前ラウンドを下回らなかったとき true。） */
  volumeNotShrinking: boolean;
  /** Carried through from `PrevRound` so the rendering can disclose them. （描画時に開示できるよう `PrevRound` から引き継ぐ。） */
  truncatedEvidence: boolean;
  foreignEvidence: boolean;
  mergedEvidence: boolean;
  /**
   * HOW this round's floor resolved to `critical`, or null if it did not.
   *
   * The kind, not a boolean, because the advice quotes it back: `auto` is the
   * default configuration, and wording an auto-resolved floor as an explicit
   * `--severity-floor critical` setting claims a flag nobody passed — beside
   * a floor-enforcement note in the same body that describes it accurately as
   * the RESOLVED floor. Auto also fails open the moment context becomes
   * unavailable, which an unconditional-sounding claim would misstate.
   *
   * 日本語
   * 今ラウンドの下限が「どのように」`critical` に解決されたか。解決されなければ null。
   *
   * 真偽値ではなく種別にするのは、助言がそれを引用し返すから: `auto` は既定の設定であり、自動解決された
   * 下限を明示的な `--severity-floor critical` 設定と書くと、誰も渡していないフラグを主張することになる —
   * しかも同じ本文中の下限強制の注記はそれを正確に「解決された」下限と記述している。また auto は
   * コンテキストが取得できなくなった瞬間にフェイルオープンするので、無条件に聞こえる主張は事実を誤って伝える。
   * 【注意: 実装との差異】英語コメントは「解決されなければ null」と書くが、型は省略可能プロパティ（`?:`）で
   * あり、実際には null ではなくプロパティ自体が存在しない（undefined）。
   */
  criticalFloorKind?: CriticalFloorKind;
  /**
   * Blockers THIS round posts — inline plus body. A fact about the round
   * being composed, not about the recovered list: a Critical in the previous
   * work list this round does not re-post was fixed.
   *
   * 日本語
   * 今ラウンドが投稿するブロッカー数（インライン + 本文）。復元した一覧ではなく、組み立て中のラウンドに
   * ついての事実: 前の作業リストにある Critical で今ラウンドが再投稿しないものは修正済みである。
   */
  openCriticals?: number;
}

/** How a round's posting floor came to be `critical`. （ラウンドの投稿下限が `critical` になった経緯。） */
// 【補足】'explicit' = `--severity-floor critical` を明示指定、'auto-resolved' = `auto` 設定がラウンド 6 以降などで
// critical に解決、'auto-signaled' = 下記のとおり傾向シグナルにより予定より早く critical に切り替わった。
export type CriticalFloorKind =
  | 'explicit'
  | 'auto-resolved'
  /**
   * `auto` engaged EARLY, before the round-6 schedule, because the
   * first-time-finding rate had not fallen for the streak's bar of
   * consecutive rounds (#9903) — the trigger acting on the `stem-surface`
   * advice this module already prints instead of only printing it. A kind
   * of its own, not folded into `auto-resolved`, because the round owes its
   * reader the reason the posture changed ahead of schedule: the deferral
   * header and the "already" wording below name the trigger off it.
   *
   * 日本語
   * 初出指摘の割合が連続ラウンドの基準回数にわたって下がらなかったため（#9903）、`auto` がラウンド 6 の
   * 予定より「早く」発動した — このモジュールが既に出力している `stem-surface` 助言を、出力するだけでなく
   * 実行に移したトリガー。`auto-resolved` に畳み込まず独立した種別にするのは、姿勢が予定より早く変わった
   * 理由をラウンドが読み手に説明する義務があるから: 保留ヘッダーと下の「already」文言はこれを見て
   * トリガーを名指す。
   */
  | 'auto-signaled';

/**
 * The closed set of handling recommendations this module can match.
 *
 * Closed on purpose: a caller wires actions to these codes without parsing
 * prose, so the vocabulary is a contract. Matching is measurement → advice,
 * with zero constants and zero decisions — every entry carries the factual
 * basis it was matched from, and none of them is a claim about how the code
 * should be restructured.
 *
 * The design's menu is larger than this. The codes NOT emitted here are the
 * ones whose evidence this round does not hold, and each is absent for a
 * stated reason rather than forgotten:
 *
 * - `split` needs the diff-topology test (a separate work item); this module
 *   can see that a cluster recurs, not that its hunks are separable.
 * - `reset-drift` / `rescope` need `srcDelta`, which is gated on the anchor
 *   write-side work.
 * - `fix-pipeline` needs marker content-hash dedup to tell a repost storm
 *   from real volume.
 * - `reduce-cadence` is matched to "many rounds, small per-round increments",
 *   and both halves are thresholds — the one thing this module does not own.
 *   Its threshold-free reading ("healthy but oversampled") is also a round
 *   that produces no diagnosis at all, so there is no paragraph to carry it.
 * - `re-anchor` was matched to an anchorless chain on the premise that agent
 *   budget caps dominate it. Measured on this repository the dominant causes
 *   were a non-converged reverse audit and skipped integration tests, which
 *   one raised-budget round does not clear — so the chain is DISCLOSED below
 *   as mechanism health and prescribes nothing.
 * - `human-triage` is matched to "any shape" in the design, which makes it
 *   advice no measurement selected. Emitting it on every diagnosis would
 *   spend the code set's only real property — that a code means a fact was
 *   observed — on a constant.
 *
 * That is the whole menu: twelve codes in the design, five emitted here
 * (`successor-chain` joined the four existing codes with #9905 — its
 * measurement is the closure lineage the marker now records), seven named
 * above.
 *
 * 日本語
 * このモジュールが一致させ得る対処推奨の閉じた集合。
 *
 * 意図的に閉じている: 呼び出し側は文章を解析せずにこれらのコードへアクションを結び付けるので、語彙は契約
 * である。一致は「測定 → 助言」であり、定数もゼロ、決定もゼロ — 各項目は一致の根拠となった事実を持ち、
 * どれもコードをどう再構成すべきかについての主張ではない。
 *
 * 設計上のメニューはこれより大きい。ここで出力「しない」コードは、今ラウンドがその証拠を持たないもので
 * あり、それぞれ忘れたのではなく理由があって欠けている:
 *
 * - `split` は差分トポロジーのテスト（別の作業項目）を要する。このモジュールにはクラスターが再発することは
 *   見えても、そのハンクが分離可能かは見えない。
 * - `reset-drift` / `rescope` は `srcDelta` を要し、それはアンカーの書き込み側の作業待ちである。
 * - `fix-pipeline` は、再投稿の嵐と実際の量を区別するためにマーカーのコンテンツハッシュによる重複排除を要する。
 * - `reduce-cadence` は「多数のラウンド、ラウンドごとの増分は小さい」に一致させるもので、両方の半分が
 *   しきい値 — このモジュールが持たない唯一のもの — である。しきい値なしの読み（「健全だがサンプリング
 *   過多」）は診断を一切生まないラウンドでもあるので、それを載せる段落が無い。
 * - `re-anchor` は、エージェントの予算上限が支配的だという前提で、アンカーの無い連鎖に一致させていた。
 *   このリポジトリで測ると支配的な原因は非収束の逆監査とスキップされた統合テストで、予算を上げた 1 ラウンド
 *   では解消しない — そのため連鎖は下で仕組みの健全性として「開示」し、何も処方しない。
 * - `human-triage` は設計上「どんな形にも」一致するので、どの測定にも選ばれていない助言になる。全診断で
 *   出力すると、コード集合の唯一の本当の性質 — コードは事実が観測されたことを意味する — を定数に費やして
 *   しまう。
 *
 * これでメニューのすべて: 設計上 12 コード、ここで出力するのは 5（`successor-chain` が #9905 で既存の 4 つに
 * 加わった — その測定はマーカーが今記録するクローズの系譜）、上で名指した 7 つ。
 */
// 【補足】`as const` を付けると配列は readonly のタプル型になり、要素型が string ではなく
// 'root-cause-triage' などのリテラル型として保持される。下の RecommendationCode 型の導出に必要。
export const RECOMMENDATION_CODES = [
  'root-cause-triage',
  'successor-chain',
  'land-and-defer',
  'batch-fixes',
  'stem-surface',
] as const;

/**
 * Derived from the runtime list above, not declared beside it: a validator
 * needs the membership check and a caller needs the type, and two hand-kept
 * copies of a closed vocabulary drift the moment one gains a code.
 *
 * 日本語
 * 上の実行時リストから導出し、横に別途宣言はしない: 検証側は所属チェックを、呼び出し側は型を必要とし、
 * 閉じた語彙の手作業のコピーが 2 つあると、片方にコードが増えた瞬間にずれる。
 * 【補足】`(typeof X)[number]` は「配列 X の要素型」を取り出す型演算。結果は 5 つの文字列リテラルのユニオン型。
 */
export type RecommendationCode = (typeof RECOMMENDATION_CODES)[number];

/** One matched recommendation and the measurement that matched it. （一致した推奨 1 件と、一致の根拠となった測定。） */
export interface Recommendation {
  code: RecommendationCode;
  /** The deterministic fact this was matched from — never a judgement. （一致の元になった決定的な事実 — 判断ではない。） */
  basis: string;
}

/**
 * What the round can say about the MECHANISM, as opposed to about the loop.
 *
 * A pipeline that has stopped working is indistinguishable from one with
 * nothing to do: both are silent. These are the shapes where the round can
 * see its own machinery failing, and they are stated as facts with no
 * prescription attached.
 *
 * 日本語
 * ループについてではなく「仕組み（MECHANISM）」についてラウンドが言えること。
 *
 * 動かなくなったパイプラインは、やることが無いパイプラインと見分けがつかない: どちらも沈黙する。これらは
 * ラウンドが自身の機構の故障を見て取れる形であり、処方を付けずに事実として述べる。
 */
export interface MechanismHealth {
  /**
   * The floor resolved to `critical`, and findings it would have deferred —
   * Suggestions, or an axes-pair Critical (#10291) — posted inline anyway.
   * The posture is nominally engaged and mechanically is not.
   *
   * 日本語
   * 下限は `critical` に解決されたのに、それが保留するはずの指摘 — Suggestion や軸ペアの Critical（#10291）—
   * がインラインで投稿された。姿勢は名目上は有効だが、機構上は有効になっていない。
   */
  postureNotEngaging: boolean;
  /**
   * This round did not close cleanly — unproven scope, a dimension gap that
   * is not depth-only, or any verdict cap other than an unreviewable
   * dimension — which withholds the incremental anchor, and the round it
   * recovered carried none this round could use. Two consecutive withholds
   * mean the next round re-reads the whole diff, and the round after that,
   * until something clears it: the closed loop measured at 119 minutes and
   * 34M tokens on a PR whose code had not changed a line.
   *
   * A stated limit: those are the only withholding legs visible from here.
   * The marker also withholds when the plan carries no fetched sha, when it
   * cannot be read, and when the round's model identity drifted — those are
   * decided where the marker is built, with the plan in hand, and a round
   * withheld only by one of them is a chain this check does not see. It
   * under-reports rather than over-reports, and the wording claims only what
   * it measured.
   *
   * 日本語
   * 今ラウンドはきれいに閉じなかった — 範囲が未証明、深さだけではない観点の欠落、または観点のレビュー不能
   * 以外の判定上限 — ため増分アンカーを差し控え、しかも復元した前ラウンドも今ラウンドが使えるアンカーを
   * 持っていなかった。連続 2 回の差し控えは、次のラウンドが差分全体を読み直し、その次も、何かが解消する
   * まで続くことを意味する: コードが 1 行も変わっていない PR で 119 分・3,400 万トークンと測定された閉ループ。
   *
   * 明示した限界: ここから見える差し控えの経路はこれらだけである。マーカーは、プランが取得済み sha を
   * 持たないとき、読めないとき、ラウンドのモデル identity がずれたときにも差し控える — それらはプランを手に
   * マーカーを構築する場所で決まるので、それらのどれかだけで差し控えたラウンドの連鎖はこのチェックには
   * 見えない。過大報告ではなく過少報告の側であり、文言は測定したことだけを主張する。
   */
  anchorChainBroken: boolean;
}

/**
 * Is this draft a finding reported for the FIRST time?
 *
 * The ONE statement of freshness. Step 6 re-posts every still-standing
 * ledger entry under its ORIGINAL id, so an id minted in an earlier round
 * marks a re-post — the loop holding its position, not the loop generating
 * work. Exported because the marker records the count for the next round's
 * trend, and a second restatement there would let the number the trend reads
 * disagree with the drafts the trend is about.
 *
 * Strict below the round cap. AT the cap the id space collides — consecutive
 * rounds both stamp `R<cap>-*` — so the rule fails toward "carried", because
 * the two errors do not cost the same: calling a re-post fresh narrates
 * divergence at the steady state every round forever, while calling a fresh
 * finding carried costs one round of silence.
 *
 * 日本語
 * この下書きは「初めて」報告された指摘か。
 *
 * 新規性の「唯一の」定義。Step 6 はまだ有効な台帳項目をすべて「元の」ID で再投稿するので、以前のラウンドで
 * 採番された ID は再投稿を示す — ループが位置を保っているのであって、作業を生み出しているのではない。
 * export しているのは、マーカーが次ラウンドの傾向用にこの件数を記録するためで、そちらで別に言い直すと、
 * 傾向が読む数値と傾向が対象とする下書きが食い違い得る。
 *
 * ラウンド上限未満では厳密。上限「ちょうど」では ID 空間が衝突する — 連続するラウンドが両方とも
 * `R<cap>-*` を刻印する — ので、規則は「引き継ぎ」の側に倒す。2 つの誤りのコストが等しくないからである:
 * 再投稿を新規と呼ぶと定常状態で毎ラウンド永遠に発散を語り、新規の指摘を引き継ぎと呼んでも 1 ラウンドの
 * 沈黙で済む。
 */
// 【補足】判定順序: (1) ID が無い/不正 → 新規、(2) fixInduced → 新規、(3) 完全な作業リストに無い ID → 新規
// （モデルが勝手に付けた迷子 ID）、(4) 上限ラウンドでの衝突 → 引き継ぎ、(5) 採番ラウンド ≧ 今ラウンド → 新規。
// 既定引数 EVERY_ID は「何でも含む」集合で、(3) を実質無効にする（テスト等、作業リストを持たない呼び出し用）。
export function isFreshDraft(
  d: DraftedFinding,
  round: number,
  carried: ReadonlySet<string> = EVERY_ID,
  carriedComplete = true,
): boolean {
  const minted = birthRound(d?.carriedId);
  if (minted === undefined) return true;
  // A fix-induced re-report is first-time work wearing an earlier id. The id
  // is bookkeeping — it keeps one churning site on one thread instead of
  // opening a new one every round — and reading it as a re-post is what made
  // this count understate new work precisely where the loop was creating the
  // most of it. Placed before every arm below on purpose: the membership test
  // exists to stop a STRAY id from hiding real work and this id is not stray,
  // and the round-cap arm is the one place the counter stops advancing, which
  // must not also be the place this stops counting.
  //
  // It is the one input here that can only come from the model asserting
  // something, so weigh it the way the caller's own asymmetry note does. An
  // OMITTED marking degrades to the reading every round had before it
  // existed — a re-post, one round of silence. A marking wrongly added to a
  // still-stands would narrate divergence at the steady state, which is the
  // expensive error, and that is why the skill restricts the token to a
  // re-report that genuinely is fix-induced rather than offering it as a way
  // to flag any carried finding as interesting.
  //
  // 日本語
  // 修正起因の再報告は、以前の ID をまとった初出の作業である。ID は帳簿付けのためのもの — かき回されている
  // 1 か所を毎ラウンド新スレッドにせず 1 スレッドに保つ — であり、それを再投稿と読んだことが、ループが最も
  // 新しい作業を生んでいる場所でまさにこの件数を過少にしていた。意図的に下のどの分岐よりも前に置く:
  // 所属テストは「迷子の」ID が本物の作業を隠すのを止めるためにあり、この ID は迷子ではない。また上限
  // ラウンドの分岐はカウンターが進まなくなる唯一の場所であり、そこがこの判定が数えるのをやめる場所にも
  // なってはならない。
  //
  // これはモデルが何かを主張することでしか得られない唯一の入力なので、呼び出し側自身の非対称性の注記と
  // 同じように重み付けする。印が「省略」された場合は、これが存在する前に全ラウンドが持っていた読み —
  // 再投稿、1 ラウンドの沈黙 — に劣化する。まだ有効な指摘に誤って印が付くと定常状態で発散を語ることになり、
  // それが高くつく誤りなので、スキルはこのトークンを、引き継いだ指摘を何でも「興味深い」と印付ける手段と
  // してではなく、本当に修正起因である再報告に限定している。
  if (d?.fixInduced === true) return true;
  // The id must NAME an entry in the work list it claims to carry forward.
  // Step 6 teaches the model to lead a re-post with `R1-2: <the claim>`, and
  // models emit stray ids at the head of a claim line — so a genuinely new
  // finding written in that shape would otherwise vanish from both signals:
  // out of its file's cluster, and out of the activity guard, leaving a
  // round of real new work reading as the steady state.
  //
  // Only over a list known to be WHOLE, and for the same reason `buildLedger`
  // keeps such an id over a shortened one: a non-member there may be an entry
  // the byte budget shed, which Step 6 re-voices under its original id. Read
  // as first-time work it would post "the rate of new findings is not
  // falling" every round on a loop doing no new work — and one marker would
  // say two things about the same comment, since the work list keeps the id
  // the fresh count calls new.
  //
  // 日本語
  // ID は、それが引き継ぐと主張する作業リスト内の項目を「名指して」いなければならない。Step 6 はモデルに
  // 再投稿を `R1-2: <主張>` で始めるよう教えており、モデルは主張行の先頭に迷子の ID を出力する — そのため
  // その形で書かれた本当に新しい指摘は両方のシグナルから消えてしまう: ファイルのクラスターからも、活動
  // ガードからも外れ、本物の新しい作業のラウンドが定常状態と読まれる。
  //
  // これは一覧が「完全」と分かっている場合に限る。`buildLedger` が短縮された一覧に対してそうした ID を
  // 保持するのと同じ理由である: そこでの非メンバーはバイト予算が削った項目かもしれず、Step 6 はそれを元の
  // ID で再投稿する。初出の作業と読むと、新しい作業をしていないループで毎ラウンド「新しい指摘の割合が
  // 下がっていない」と投稿し、しかも作業リストは新規数が「新規」と呼ぶ ID を保持するので、1 つのマーカーが
  // 同じコメントについて 2 つのことを言うことになる。
  if (
    carriedComplete &&
    d.carriedId !== undefined &&
    !carried.has(d.carriedId)
  ) {
    return true;
  }
  if (round >= LEDGER_MAX_ROUND && minted >= LEDGER_MAX_ROUND) return false;
  return minted >= round;
}

/**
 * The default for a caller with no work list to check against — the id's own
 * round is then all there is.
 *
 * Every production caller HAS one and must pass it: the marker's fresh count
 * and the posted paragraph's are the same number about the same round, and
 * two different carried-sets made one body state two volumes — with the
 * marker's undercount persisting as the next round's `prev.fresh`, where the
 * trend's own guard reads it.
 *
 * 日本語
 * 照合する作業リストを持たない呼び出し側のための既定値 — そのときは ID 自身のラウンドがすべてである。
 *
 * 本番の呼び出し側はすべて作業リストを「持っており」、渡さなければならない: マーカーの新規数と投稿される
 * 段落の新規数は同じラウンドについての同じ数値であり、異なる引き継ぎ集合を使うと 1 つの本文が 2 つの量を
 * 述べた — しかもマーカー側の過少数は次ラウンドの `prev.fresh` として残り、傾向自身のガードがそれを読む。
 */
// 【補足】`has()` が常に true を返すだけの偽の Set。`as unknown as ReadonlySet<string>` は、
// Set の他のメソッドを実装していないオブジェクトを型システム上 Set として扱うための二段キャスト。
const EVERY_ID: ReadonlySet<string> = {
  has: () => true,
} as unknown as ReadonlySet<string>;

/**
 * The diagnosis for this round, or null when the loop looks healthy.
 *
 * Two signals, either of which fires it, and both are self-comparisons:
 *
 * - **Recurrence.** A file that carried a finding in an earlier round and
 *   carries a NEW one now. Joined by FILE, deterministically — no model
 *   judgement, no similarity scoring. Title similarity was considered and
 *   dropped: the titles are model-written and capped at 80 characters, which
 *   makes them noise at exactly the length where a match would matter. A
 *   cluster that keeps regenerating siblings usually means the fixes are
 *   treating instances of a shared root cause, and that sentence is the whole
 *   value here.
 * - **Volume not shrinking.** From round 3, this round producing at least as
 *   many NEW findings as the previous one. Round 3 because two rounds give
 *   one step and a step is not a trend; "not shrinking" rather than
 *   "growing" because a loop holding steady is not converging either; and
 *   NEW findings rather than the comment total because Step 6 re-posts every
 *   unfixed entry, so the total only ever rises.
 *
 * Both signals read FRESH drafts only. A re-posted still-standing finding is
 * the loop holding its position, not the loop generating work, and counting
 * it as activity fires both signals on the calmest shape there is (see
 * `DraftedFinding`).
 *
 * Returns null — not an empty diagnosis — when neither fires, so a caller
 * cannot accidentally render a section that says nothing. Absent inputs make
 * a signal impossible to evaluate rather than true: a round with no recovered
 * predecessor has no volume to compare against, and one with no previous work
 * list has no recurrence to find.
 *
 * 日本語
 * 今ラウンドの診断。ループが健全に見えるときは null。
 *
 * 2 つのシグナルのどちらかで発火し、どちらも自己比較である:
 *
 * - **再発（Recurrence）。** 以前のラウンドで指摘があり、今また「新しい」指摘があるファイル。ファイル単位で
 *   決定的に結合する — モデルの判断も類似度スコアも使わない。タイトルの類似度は検討して捨てた: タイトルは
 *   モデルが書き 80 文字で切られるので、一致が重要になるまさにその長さでノイズになる。兄弟を生み続ける
 *   クラスターは通常、修正が共通の根本原因の個々の事例を扱っていることを意味し、その一文がここでの価値の
 *   すべてである。
 * - **量が減っていない（Volume not shrinking）。** ラウンド 3 以降で、今ラウンドが前ラウンド以上の「新しい」
 *   指摘を生んだ。ラウンド 3 からなのは、2 ラウンドでは 1 ステップしか無く、1 ステップは傾向ではないから。
 *   「増えている」ではなく「減っていない」なのは、横ばいのループも収束していないから。コメント総数ではなく
 *   「新しい」指摘なのは、Step 6 が未修正の項目をすべて再投稿するので総数は増える一方だから。
 *
 * どちらのシグナルも「新規」の下書きだけを読む。再投稿されたまだ有効な指摘はループが位置を保っている
 * のであって作業を生んでいるのではなく、それを活動として数えると最も穏やかな形で両シグナルが発火する
 * （`DraftedFinding` 参照）。
 *
 * どちらも発火しないときは空の診断ではなく null を返すので、呼び出し側が誤って何も言わない節を描画する
 * ことは無い。入力の欠落はシグナルを「真」にするのではなく評価不能にする: 復元された前ラウンドが無い
 * ラウンドには比較対象の量が無く、前の作業リストが無いラウンドには見つけるべき再発が無い。
 */
// 【補足】処理の流れ:
//   1. 前ラウンドの作業リストから「ファイル → 指摘が採番されたラウンド集合」の表（priorByFile）を作る。
//   2. isFreshDraft() で今ラウンドの新規下書きを抽出し、ファイルごとに件数を数える（thisByFile）。
//   3. ラウンド 3 以降なら両者を突き合わせて再発クラスターを作り、決定的な順序で並べる。
//   4. Critical のクローズ履歴から後継チェーン（#9905）を作る。
//   5. 新規件数の比較で volumeNotShrinking を判定し、どれも該当しなければ null を返す。
export function diagnoseConvergence(input: {
  round: number;
  posted: number;
  prev: PrevRound;
  /** This round's drafted comments. （今ラウンドの下書きコメント。） */
  drafts: readonly DraftedFinding[];
  /**
   * The floor THIS round resolved to, for comparison against the previous —
   * absent when the state named no floor this module recognises. An unknown
   * posture is not a posture that matches, and it is not one that differs:
   * it makes the comparison unavailable, which leaves the trend evaluated as
   * it was before floors were recorded at all.
   *
   * 日本語
   * 今ラウンドが解決した下限（前ラウンドとの比較用）。状態がこのモジュールの認識する下限を名指して
   * いなければ省略。不明な姿勢は一致する姿勢でも異なる姿勢でもない: 比較を不能にし、傾向は下限が記録される
   * 前と同じように評価される。
   */
  floor?: 'c' | 'o';
  criticalFloorKind?: CriticalFloorKind;
  /**
   * Blockers THIS round posts — inline plus body. The one fact
   * `land-and-defer` turns on, and it is a fact about the round being
   * composed rather than about the recovered list: a Critical in the
   * previous work list this round does not re-post was fixed.
   *
   * 日本語
   * 今ラウンドが投稿するブロッカー数（インライン + 本文）。`land-and-defer` が依存する唯一の事実であり、
   * 復元した一覧ではなく組み立て中のラウンドについての事実: 前の作業リストにある Critical で今ラウンドが
   * 再投稿しないものは修正済みである。
   */
  openCriticals?: number;
  /**
   * The closures THIS round mints — the previous work list's Criticals this
   * round does not re-post — computed by the caller from the same built
   * ledger the marker stamps, so the marker's `closed` field and this
   * signal can never disagree about what closed when. Empty whenever the
   * previous work list is incomplete: a vanished id in a truncated list
   * may be the budget, not a ruling, so a partial list mints nothing.
   *
   * 日本語
   * 今ラウンドが採番するクローズ — 前の作業リストの Critical で今ラウンドが再投稿しないもの。呼び出し側が
   * マーカーが刻印するのと同じ構築済み台帳から計算するので、マーカーの `closed` フィールドとこのシグナルが
   * 「いつ何が閉じたか」で食い違うことは無い。前の作業リストが不完全なときは常に空: 切り詰められた一覧から
   * 消えた ID は判定ではなく予算のせいかもしれないので、部分的な一覧からは何も採番しない。
   */
  closuresThisRound?: readonly LedgerClosure[];
  /**
   * This round's findings AS THE BUILT LEDGER stamps them. The successor
   * chain reads its new side from here — the built ids, post readback and
   * admission — rather than from the drafts, so the note's `R<round>-<n>`
   * references are the ones the posted review and the next round's work
   * list actually use.
   *
   * 日本語
   * 構築済み台帳が刻印したとおりの今ラウンドの指摘。後継チェーンは新しい側を下書きからではなくここ —
   * 読み戻しと受理を経た構築済み ID — から読むので、注記の `R<round>-<n>` 参照は投稿されたレビューと次
   * ラウンドの作業リストが実際に使うものになる。
   */
  thisRoundFindings?: readonly LedgerFinding[];
}): ConvergenceDiagnosis | null {
  const priorByFile = new Map<string, Set<number>>();
  for (const f of input.prev.findings) {
    if (typeof f?.file !== 'string' || f.file.trim() === '') continue;
    // A body-only Critical, or a comment that arrived without a path, names
    // no file and cannot cluster. Git permits both stand-in spellings as
    // real filenames, so the ledger flags the EXCEPTION — `k` marks a
    // literal path that happens to be spelled like one — and the rule reads
    // the same for a marker written before that flag existed, whose
    // stand-ins carry no flag because they are stand-ins.
    //
    // 日本語
    // 本文のみの Critical やパス無しで届いたコメントはファイルを名指さないのでクラスターにできない。Git は
    // どちらの代用名の綴りも実在のファイル名として許すので、台帳は「例外」の方に印を付ける — `k` は代用名と
    // 同じ綴りの実在パスを示す — そしてこの規則は、その印が導入される前に書かれたマーカー（代用名は代用名
    // なので印を持たない）に対しても同じように読める。
    if (isStandInName(f.file) && f.k !== 1) continue;
    const round = birthRound(f.id);
    if (round === undefined) continue;
    const set = priorByFile.get(f.file) ?? new Set<number>();
    set.add(round);
    priorByFile.set(f.file, set);
  }

  // Fresh: not a re-post of a finding minted in an earlier round. An id this
  // round would mint is not "earlier", so the comparison is strict — except
  // AT the round cap, where the id space collides: consecutive rounds at
  // `LEDGER_MAX_ROUND` both stamp `R<cap>-*`, so a re-post of an unfixed
  // Critical is indistinguishable from a fresh finding by its id alone.
  // There the rule fails toward "carried", because the cost of the two
  // errors is not symmetric: calling a re-post fresh narrates divergence at
  // the steady state every round forever, while calling a fresh finding
  // carried costs one round of silence.
  //
  // 日本語
  // 新規: 以前のラウンドで採番された指摘の再投稿ではないもの。今ラウンドが採番する ID は「以前」ではないので
  // 比較は厳密 — ただしラウンド上限「ちょうど」では ID 空間が衝突する: `LEDGER_MAX_ROUND` での連続ラウンドは
  // 両方とも `R<cap>-*` を刻印するので、未修正 Critical の再投稿は ID だけでは新規の指摘と区別できない。
  // そこでは規則を「引き継ぎ」の側に倒す。2 つの誤りのコストが非対称だからである: 再投稿を新規と呼ぶと
  // 定常状態で毎ラウンド永遠に発散を語り、新規の指摘を引き継ぎと呼んでも 1 ラウンドの沈黙で済む。
  const carriedIds = new Set(
    input.prev.findings
      .map((f) => f?.id)
      .filter((id): id is string => typeof id === 'string'),
  );
  const fresh = input.drafts.filter((d) =>
    isFreshDraft(d, input.round, carriedIds, input.prev.complete === true),
  );

  // Keyed by the REAL path, never by a truncated one. The ledger caps `file`
  // at `LEDGER_MAX_FILE`, so the join has to reach across that cap — but
  // truncating the drafted side to meet it does not prevent prefix
  // collisions, it creates them: two distinct files sharing a 200-character
  // prefix collapse to one key, their counts sum as though they were one
  // file, and the paragraph then posts a 200-character prefix as a path that
  // exists in no repository (with a lone surrogate at the cut, for a
  // non-ASCII path). Matching a truncated LEDGER entry by prefix instead
  // keeps every displayed path real; two files behind one truncated entry
  // become two clusters citing the same prior rounds, which over-attributes
  // history rather than inventing a filename.
  //
  // 日本語
  // キーは「実際の」パスで、切り詰めたパスは決して使わない。台帳は `file` を `LEDGER_MAX_FILE` で切るので、
  // 結合はその上限をまたいで届く必要がある — しかし下書き側を切り詰めて合わせても接頭辞の衝突は防げず、
  // むしろ生み出す: 200 文字の接頭辞を共有する別々の 2 ファイルが 1 つのキーに潰れ、件数が 1 ファイルの
  // ように合算され、段落はどのリポジトリにも存在しない 200 文字の接頭辞をパスとして投稿する（非 ASCII の
  // パスなら切れ目に孤立サロゲートも付く）。代わりに切り詰められた「台帳」項目を接頭辞で照合すれば、表示
  // されるパスはすべて実在のものになる。切り詰めた 1 項目の背後にある 2 ファイルは同じ過去ラウンドを引用する
  // 2 つのクラスターになり、ファイル名を捏造するのではなく履歴を過剰に帰属させる側になる。
  const thisByFile = new Map<string, number>();
  for (const d of fresh) {
    const p = d?.file;
    if (typeof p !== 'string' || p.trim() === '') continue;
    thisByFile.set(p, (thisByFile.get(p) ?? 0) + 1);
  }
  const priorFor = (file: string): Set<number> | undefined =>
    priorByFile.get(file) ??
    (file.length > LEDGER_MAX_FILE
      ? priorByFile.get(file.slice(0, LEDGER_MAX_FILE))
      : undefined);

  // Held to round 3 for the same reason the volume signal is: one step is
  // not a trend. A round-1 finding fixed and one new finding landing in the
  // same file is the ordinary healthy re-review — and on a single-file PR
  // the "split it into its own pull request" advice has no referent at all.
  //
  // 日本語
  // 量のシグナルと同じ理由でラウンド 3 まで待つ: 1 ステップは傾向ではない。ラウンド 1 の指摘が修正され、
  // 同じファイルに新しい指摘が 1 件出るのは普通の健全な再レビューであり、1 ファイルの PR では「独立した PR に
  // 分割せよ」という助言は指す対象がまったく無い。
  const clusters: RecurrenceCluster[] = [];
  if (input.round >= 3) {
    for (const [file, count] of thisByFile) {
      const prior = priorFor(file);
      if (!prior || prior.size === 0) continue;
      clusters.push({
        file,
        priorRounds: [...prior].sort((a, b) => a - b),
        thisRound: count,
      });
    }
  }
  // Deterministic order: the file producing the most NEW work now first,
  // then the number of earlier rounds, then the path.
  //
  // This round's count leads, not the prior-round depth, because the depth
  // measures the wrong thing for the sentence it ranks. The previous round's
  // ledger is that round's POSTING SET: a finding the author fixed is not
  // re-posted and its round leaves the list, while a finding nobody fixed is
  // re-posted under its original id and contributes its mint round forever.
  // So depth grows exactly where nothing is being fixed — and the advice it
  // ranked reads "a cluster that keeps producing siblings", about a file
  // where no fix happened. Depth is also the key a stranger can set: one
  // marker holding fifty legal ids on one file put a fabricated cluster in
  // the top slot and evicted a genuine one from the rendered three.
  //
  // The path tie-break compares CODE UNITS, not `localeCompare`: collation
  // follows the runtime locale, and the clustered paths belong to whatever
  // repository is under review, so a locale change between the CI bot's
  // round and a maintainer's round would otherwise reorder tied non-ASCII
  // paths and break the invariant this sort states.
  //
  // The depth key is DROPPED entirely when the work list came from another
  // account's marker. Leading with this round's count takes the top slot
  // back from a fabricated cluster, but depth still decides every tie — and
  // ties are the ordinary shape, one fresh finding per file — so fifty
  // planted ids on one file still evicted a genuine cluster from the
  // rendered three. Provenance is disclosed for the ROUNDS; the ordering
  // cannot disclose anything, so on a foreign list it simply does not use a
  // number a stranger set.
  //
  // 日本語
  // 決定的な順序: 今最も多くの「新しい」作業を生んでいるファイルを先頭に、次に以前のラウンド数、最後にパス。
  //
  // 先頭キーが過去ラウンドの深さではなく今ラウンドの件数なのは、深さがその並べ替える文に対して誤ったものを
  // 測るからである。前ラウンドの台帳はそのラウンドの「投稿集合」である: 作者が修正した指摘は再投稿されず
  // そのラウンドは一覧から消えるが、誰も修正しなかった指摘は元の ID で再投稿され、採番ラウンドを永遠に
  // 寄与し続ける。つまり深さはまさに何も修正されていない場所で増え — それで並べた助言は「兄弟を生み続ける
  // クラスター」と、修正が起きていないファイルについて語ってしまう。また深さは部外者が設定できるキーでも
  // ある: 1 ファイルに正当な ID を 50 個持つマーカー 1 つが、捏造したクラスターを先頭に置き、本物を描画される
  // 3 件から追い出した。
  //
  // パスのタイブレークは `localeCompare` ではなく「コード単位」で比較する: 照合順序は実行時ロケールに従い、
  // クラスターのパスはレビュー対象のどんなリポジトリのものでもあり得るので、CI ボットのラウンドと
  // メンテナーのラウンドの間でロケールが変わると、同順位の非 ASCII パスが並べ替わり、このソートが示す不変条件を
  // 壊してしまう。
  //
  // 作業リストが他アカウントのマーカー由来のときは、深さのキーを完全に「外す」。今ラウンドの件数を先頭に
  // することで捏造クラスターから先頭枠を取り戻せるが、深さは依然としてすべての同順位を決める — そして同順位は
  // 普通の形（1 ファイルにつき新規 1 件）なので — 1 ファイルに仕込んだ 50 個の ID は依然として本物の
  // クラスターを描画される 3 件から追い出していた。出所はラウンドについては開示されるが、順序は何も開示
  // できないので、他者の一覧では部外者が設定した数値を単に使わない。
  // 【補足】下の sort の比較関数は `a || b || c` の形で、前のキーが 0（同順位）のときだけ次のキーを使う。
  const trustDepth = input.prev.foreign !== true;
  clusters.sort(
    (a, b) =>
      b.thisRound - a.thisRound ||
      (trustDepth ? b.priorRounds.length - a.priorRounds.length : 0) ||
      (a.file < b.file ? -1 : a.file > b.file ? 1 : 0),
  );

  // The successor chain (#9905): a file that CLOSED a Critical in each of
  // the last two rounds — this round's minted set (`r === round`) and the
  // previous marker's (`r === round - 1`) — while this round posts a FRESH
  // Critical on it. The cluster signal above says "the file sees findings
  // again"; this says "the fix closed one and the mechanism grew another",
  // twice in a row — the #9659 rebound shape, where every finding was
  // individually correct and the subsystem was diverging. Joined by file,
  // deterministically, like the cluster.
  //
  // 日本語
  // 後継チェーン（#9905）: 直近 2 ラウンドのそれぞれ — 今ラウンドの採番集合（`r === round`）と前マーカーの
  // もの（`r === round - 1`）— で Critical を「閉じ」、かつ今ラウンドがそこに「新規の」Critical を投稿する
  // ファイル。上のクラスターシグナルは「ファイルにまた指摘が出た」と言い、これは「修正が 1 つを閉じ、仕組みが
  // 別の 1 つを育てた」が 2 回連続したと言う — #9659 のリバウンドの形で、どの指摘も個別には正しかったのに
  // サブシステムが発散していた。クラスターと同様、ファイル単位で決定的に結合する。
  const successorChains: SuccessorChain[] = [];
  const closedNow = input.closuresThisRound ?? [];
  const closedPrev = input.prev.closed ?? [];
  const thisRoundFindings = input.thisRoundFindings ?? [];
  // The fresh side's claim-identity defense — the mint's mirror. A re-post
  // whose readback lost the carried id is stamped with a FRESH id in the
  // build (see `idFor`), so `birthRound === round` alone counts a
  // still-standing claim as the chain's new generation — the note firing
  // over a claim the same round's work list says never left. Join on the
  // locator projection the mint uses, over the recovered previous list:
  // PRESENT in it is evidence regardless of its completeness, and its
  // titles are already write-capped, so the built side caps before
  // projecting the way the serializer would.
  //
  // 日本語
  // 新規側の「主張の同一性」防御 — 採番側の鏡像。読み戻しで引き継ぎ ID を失った再投稿は、構築時に「新規」ID を
  // 刻印される（`idFor` 参照）ので、`birthRound === round` だけでは、まだ有効な主張をチェーンの新しい世代と
  // して数えてしまう — 同じラウンドの作業リストが一度も消えていないと言う主張の上で注記が発火する。採番が
  // 使うのと同じ位置特定子（locator）の射影で、復元した前の一覧に対して結合する: そこに「存在する」ことは
  // 一覧の完全性にかかわらず証拠であり、そのタイトルは既に書き込み時に切り詰められているので、構築側も
  // シリアライザーと同じように切り詰めてから射影する。
  if (
    input.round >= 2 &&
    closedNow.length > 0 &&
    closedPrev.length > 0 &&
    thisRoundFindings.length > 0
  ) {
    const standingPrevClaims = new Set(
      input.prev.findings
        .map((g) => claimLocator(g.title))
        .filter((k) => k !== ''),
    );
    const freshCriticalsByFile = new Map<string, string[]>();
    for (const f of thisRoundFindings) {
      if (f.sev !== 'C') continue;
      // The stand-in rule the cluster join applies: a pathless or body-only
      // Critical names no subsystem. `k` is respected the same way — the
      // built ledger flags a REAL path that happens to spell like one.
      // 日本語: クラスター結合と同じ代用名の規則: パス無し・本文のみの Critical はサブシステムを名指さない。
      // `k` も同様に尊重する — 構築済み台帳は代用名と同じ綴りの実在パスに印を付ける。
      if (isStandInName(f.file) && f.k !== 1) continue;
      // The built id's round IS the first-reported round: a fresh finding
      // was stamped this round, a carried one keeps its original id.
      // 日本語: 構築済み ID のラウンドが初出ラウンドそのもの: 新規の指摘は今ラウンドで刻印され、引き継いだ
      // 指摘は元の ID を保つ。
      if (birthRound(f.id) !== input.round) continue;
      // A re-mint of a claim still standing in the previous list is a
      // re-post, not a new generation — see `standingPrevClaims` above.
      // 日本語: 前の一覧でまだ有効な主張の再採番は再投稿であって新しい世代ではない — 上の `standingPrevClaims` 参照。
      const locator = claimLocator(f.title.slice(0, LEDGER_MAX_TITLE));
      if (locator !== '' && standingPrevClaims.has(locator)) continue;
      const ids = freshCriticalsByFile.get(f.file);
      if (ids) ids.push(f.id);
      else freshCriticalsByFile.set(f.file, [f.id]);
    }
    // 【補足】各ファイルについて、前ラウンド（round-1）と今ラウンド（round）の両方にクローズがあるかを順に
    // 調べる。どちらか一方でも 0 件なら generations を空にして break し、そのファイルはチェーンにしない。
    // `[...] as const` はタプル型として推論させ、分割代入 `[closures, r]` の各要素の型を保つため。
    for (const [file, newIds] of freshCriticalsByFile) {
      const generations: string[][] = [];
      for (const [closures, r] of [
        [closedPrev, input.round - 1],
        [closedNow, input.round],
      ] as const) {
        const idsAt = closures
          .filter(
            (c) =>
              c.r === r &&
              // Stand-in-named closures never join: `LedgerClosure` carries
              // no `k`, so a body-only closure is indistinguishable from a
              // closure on a REAL file spelled like the stand-in. Joining
              // them would post a lineage over a mechanism the closures
              // never anchored on — silence, never a guess.
              // 日本語: 代用名のクローズは決して結合しない: `LedgerClosure` は `k` を持たないので、本文のみの
              // クローズと代用名と同じ綴りの実在ファイルのクローズを区別できない。結合すると、クローズが
              // 一度も紐付かなかった仕組みについて系譜を投稿してしまう — 推測せず沈黙する。
              !isStandInName(c.f) &&
              // Closures are capped at LEDGER_MAX_FILE on every route while
              // this side keys on the RAW built path, so an exact join is
              // permanently silent past the cap — mirror `priorFor`'s slice
              // fallback, or the advisory disarms on exactly the deep
              // subsystems it exists for.
              // 日本語: クローズはどの経路でも LEDGER_MAX_FILE で切られる一方、こちらは構築済みの「生の」パスを
              // キーにするので、完全一致の結合は上限を超えると永遠に沈黙する — `priorFor` の slice による
              // フォールバックを鏡写しにしないと、この助言はまさにそれが対象とする深い階層のサブシステムで
              // 無効化されてしまう。
              (c.f === file ||
                (file.length > LEDGER_MAX_FILE &&
                  c.f === file.slice(0, LEDGER_MAX_FILE))),
          )
          .map((c) => c.id);
        if (idsAt.length === 0) {
          generations.length = 0;
          break;
        }
        generations.push(idsAt);
      }
      if (generations.length === 0) continue;
      successorChains.push({ file, generations, newIds });
    }
    // Sorted, like the cluster above, so WHICH diverging subsystems the two
    // `.slice(0, MAX_RENDERED_CLUSTERS)` consumers name is a measured
    // property, never the map's insertion order: the most new work first,
    // closure volume second, the code-unit path the tie-break.
    // 日本語: 上のクラスターと同様に並べるので、2 つの `.slice(0, MAX_RENDERED_CLUSTERS)` 利用側が「どの」
    // 発散サブシステムを名指すかは測定された性質になり、Map の挿入順にはならない: 新しい作業が最も多いものが
    // 先、次にクローズ件数、タイブレークはコード単位のパス比較。
    successorChains.sort(
      (a, b) =>
        b.newIds.length - a.newIds.length ||
        b.generations.flat().length - a.generations.flat().length ||
        (a.file < b.file ? -1 : a.file > b.file ? 1 : 0),
    );
  }

  // A round that produced NO fresh finding is the observation a convergence
  // trend most wants, not a symptom: zero new work is where a settling loop
  // lands, and `0 >= 0` would otherwise narrate "the volume is not falling"
  // at exactly the moment it has finished falling. The guard subsumes the
  // zero-posting case — a round with no drafts has no fresh drafts either —
  // and additionally covers the round whose whole output is carried re-posts.
  //
  // `prev.fresh > 0` for the mirror reason on the other end: a trend measured
  // against a zero predecessor is `N >= 0`, true for every N, so restarting
  // from a settled round would fire on the healthiest shape there is (fix
  // everything, settle at zero, push again, get new findings).
  //
  // And the two rounds must have posted under the SAME floor. A posture
  // change is not loop behaviour: an operator who takes this module's own
  // advice, sets `--severity-floor critical`, and later restores it produces
  // a volume jump the trend would read as a loop that will not settle — and
  // the advice would then recommend re-tightening the floor just
  // deliberately loosened. One transient `contextUnavailable` round under
  // `auto` produces the same spike with no operator action at all. A
  // previous floor that was never recorded is not a floor that differs, so a
  // pre-field marker evaluates exactly as it did before.
  //
  // 日本語
  // 新規の指摘を 1 件も生まなかったラウンドは、収束の傾向が最も望む観察であって症状ではない: 新しい作業
  // ゼロは落ち着きつつあるループの着地点であり、そうしないと `0 >= 0` が、減り終えたまさにその瞬間に「量が
  // 減っていない」と語ってしまう。このガードは投稿ゼロのケースを包含し（下書きの無いラウンドには新規の
  // 下書きも無い）、さらに出力全体が引き継いだ再投稿であるラウンドもカバーする。
  //
  // 反対側の鏡写しの理由で `prev.fresh > 0` も要求する: ゼロの前ラウンドに対して測った傾向は `N >= 0` で、
  // どの N でも真になるので、落ち着いたラウンドから再開すると最も健全な形（全部直して、ゼロに落ち着き、
  // また push して、新しい指摘を得る）で発火してしまう。
  //
  // そして 2 つのラウンドは「同じ」下限で投稿していなければならない。姿勢の変化はループの振る舞いではない:
  // このモジュール自身の助言に従って `--severity-floor critical` を設定し、後で元に戻したオペレーターは
  // 量の急増を生み、傾向はそれを落ち着かないループと読み — そして助言は、意図的に緩めたばかりの下限を
  // 再び締めるよう勧めてしまう。`auto` 下での一時的な `contextUnavailable` ラウンド 1 回も、オペレーターの
  // 操作なしに同じ急増を生む。一度も記録されなかった前の下限は「異なる」下限ではないので、フィールド導入前の
  // マーカーは以前とまったく同じように評価される。
  const floorChanged =
    input.prev.floor !== undefined &&
    input.floor !== undefined &&
    input.prev.floor !== input.floor;
  //
  // Measured on FRESH findings, not on the round's whole output. Step 6
  // re-posts every unfixed ledger Critical under its original id, so the
  // re-post floor is monotonically non-decreasing: a loop whose new findings
  // collapsed from five to one still posts more comments than the round
  // before, and a trend on the totals would call that convergence
  // "not falling" — forever. A predecessor that recorded no fresh count
  // leaves the trend unevaluable rather than measured on the wrong number.
  //
  // 日本語
  // ラウンドの出力全体ではなく「新規」の指摘で測る。Step 6 は未修正の台帳 Critical をすべて元の ID で
  // 再投稿するので、再投稿の下限は単調非減少である: 新しい指摘が 5 件から 1 件に激減したループでも前ラウンド
  // より多くのコメントを投稿し、総数での傾向はその収束を永遠に「減っていない」と呼んでしまう。新規数を
  // 記録しなかった前ラウンドは、誤った数値で測るのではなく傾向を評価不能のままにする。
  const volumeNotShrinking =
    input.round >= 3 &&
    input.prev.fresh !== undefined &&
    input.prev.fresh > 0 &&
    !floorChanged &&
    fresh.length > 0 &&
    fresh.length >= input.prev.fresh;

  if (
    clusters.length === 0 &&
    !volumeNotShrinking &&
    successorChains.length === 0
  )
    return null;

  // 【補足】`...(cond ? {} : { key: value })` は、値が undefined のときプロパティ自体を作らないための
  // 条件付きスプレッド。結果に `key: undefined` を残さず「キーが無い」状態にするため（`in` 演算子や
  // Object.keys、テストの toStrictEqual では両者が区別される）【推測】。
  return {
    ...(input.openCriticals === undefined
      ? {}
      : { openCriticals: input.openCriticals }),
    round: input.round,
    posted: input.posted,
    fresh: fresh.length,
    ...(input.prev.posted === undefined
      ? {}
      : { prevPosted: input.prev.posted }),
    ...(input.prev.fresh === undefined ? {} : { prevFresh: input.prev.fresh }),
    clusters,
    successorChains,
    volumeNotShrinking,
    truncatedEvidence: input.prev.truncated === true,
    foreignEvidence: input.prev.foreign === true,
    mergedEvidence: input.prev.merged === true,
    ...(input.criticalFloorKind === undefined
      ? {}
      : { criticalFloorKind: input.criticalFloorKind }),
  };
}

/**
 * The per-generation id bound for a rendered chain, so a round that closed
 * a whole family on the file cannot grow the paragraph unboundedly.
 *
 * 日本語
 * 描画するチェーンの世代ごとの ID 数の上限。ファイル上の一族をまとめて閉じたラウンドが、段落を際限なく
 * 伸ばせないようにする。
 */
const MAX_CHAIN_IDS_PER_GENERATION = 6;

/**
 * The chain as the paragraph and the recommendation's basis render it —
 * `R9-1 → R10-2/R10-3 → R11-4`, oldest generation first, the new ids last.
 * ONE renderer for both, so the prose and the machine-readable half cannot
 * disagree about the lineage they name.
 *
 * 日本語
 * 段落と推奨の根拠（basis）が描画するチェーンの文字列 — `R9-1 → R10-2/R10-3 → R11-4`、古い世代が先で
 * 新しい ID が最後。両方で「1 つの」描画関数を使うので、文章と機械可読の半分が名指す系譜で食い違わない。
 */
// 【補足】1 世代に 6 件を超える ID があると、先頭 6 件の後に `… (+残り件数)` を付けて省略する。
export function renderSuccessorChain(c: SuccessorChain): string {
  const renderGeneration = (ids: string[]): string => {
    const shown = ids.slice(0, MAX_CHAIN_IDS_PER_GENERATION).join('/');
    return ids.length > MAX_CHAIN_IDS_PER_GENERATION
      ? `${shown} … (+${ids.length - MAX_CHAIN_IDS_PER_GENERATION})`
      : shown;
  };
  return [...c.generations, c.newIds].map(renderGeneration).join(' → ');
}

/**
 * The handling recommendations this diagnosis matches — measurement to
 * advice, with zero constants and zero decisions.
 *
 * DERIVED from the diagnosis rather than stored on it. Carried as a field,
 * the same round would have two representations of one thing, and a caller
 * (or a test) could hold a diagnosis whose codes and whose facts describe
 * different rounds. Derived, the paragraph a human reads and the codes a
 * caller wires cannot disagree, because there is only one of them.
 *
 * 日本語
 * この診断に一致する対処推奨 — 測定から助言へ。定数もゼロ、決定もゼロ。
 *
 * 診断に保存するのではなく診断から「導出」する。フィールドとして持つと同じラウンドが 1 つのものについて
 * 2 つの表現を持ち、呼び出し側（やテスト）がコードと事実が別のラウンドを記述する診断を持ち得る。導出なら、
 * 人間が読む段落と呼び出し側が結び付けるコードは、1 つしか無いので食い違えない。
 */
// 【補足】対応関係: clusters → root-cause-triage、successorChains → successor-chain、
// volumeNotShrinking → batch-fixes（+ 下限が critical でなければ stem-surface）、openCriticals === 0 → land-and-defer。
export function recommendationsFor(d: ConvergenceDiagnosis): Recommendation[] {
  const out: Recommendation[] = [];
  if (d.clusters.length > 0) {
    const shown = d.clusters.slice(0, MAX_RENDERED_CLUSTERS).map((c) => c.file);
    out.push({
      code: 'root-cause-triage',
      basis: `${d.clusters.length} file(s) carried findings in earlier rounds and carry new ones now: ${shown.join(', ')}${d.clusters.length > shown.length ? ', …' : ''}`,
    });
  }
  if (d.successorChains.length > 0) {
    const shown = d.successorChains
      .slice(0, MAX_RENDERED_CLUSTERS)
      .map((c) => `${c.file} (${renderSuccessorChain(c)})`);
    out.push({
      code: 'successor-chain',
      basis:
        `${d.successorChains.length} subsystem(s) closed Critical(s) in the previous round and again this round, and post a new one now: ` +
        `${shown.join(', ')}${d.successorChains.length > shown.length ? ', …' : ''}`,
    });
  }
  if (d.volumeNotShrinking) {
    out.push({
      code: 'batch-fixes',
      basis: `round ${d.round} produced ${d.fresh} first-time finding(s); the previous round produced ${d.prevFresh}`,
    });
    // The floor rung is offered only where there is a rung left to take.
    // 日本語: 下限の段（rung）は、まだ上る段が残っている場合にだけ提示する。
    if (d.criticalFloorKind === undefined) {
      out.push({
        code: 'stem-surface',
        basis: `the posting floor for this round did not resolve to critical`,
      });
    }
  }
  // Decidable, and decidable ONLY from this round: a loop whose blockers are
  // all fixed can end by merging, and a merged pull request cannot diverge
  // further. Absent `openCriticals` is not zero — an unrecorded count is not
  // a count of none.
  // 日本語: 決定可能であり、しかも今ラウンドからだけ決定可能: ブロッカーがすべて修正されたループはマージで
  // 終われ、マージされた PR はそれ以上発散できない。`openCriticals` の欠落はゼロではない — 記録されて
  // いない件数は「無し」の件数ではない。
  if (d.openCriticals === 0) {
    out.push({
      code: 'land-and-defer',
      basis: `this round posts no Critical finding(s)`,
    });
  }
  return out;
}

/**
 * The mechanism-health disclosure, or null when nothing is wrong with the
 * machinery itself.
 *
 * Separate from the loop reading on purpose. A diverging loop is a fact
 * about the WORK; these are facts about the pipeline, and they are the
 * shapes where a failure is otherwise indistinguishable from having nothing
 * to do — both are silent. Stated, never prescribed: what to do about a
 * posture that is not engaging, or an anchor chain that has stopped, is the
 * operator's call, and the one prescription the design once carried here
 * (`re-anchor`) was matched to a cause the measurements did not bear out.
 *
 * 日本語
 * 仕組みの健全性の開示。機構そのものに問題が無ければ null。
 *
 * 意図的にループの読みとは分けている。発散するループは「作業」についての事実であり、これらはパイプライン
 * についての事実で、故障が「やることが無い」状態と見分けられない形である — どちらも沈黙する。述べるだけで
 * 処方しない: 効いていない姿勢や止まったアンカー連鎖にどう対処するかはオペレーターが決めることであり、
 * 設計がかつてここに持っていた唯一の処方（`re-anchor`）は、測定が裏付けなかった原因に一致させていた。
 */
// 【補足】戻り値は英語版（en）と中国語版（zh）の 2 言語の文で、compose-review.ts がレビュー本文の
// 仕組みの健全性の節に組み込む。下の文字列リテラル（中国語を含む）は実行時に投稿される本文なので変更しない。
export function renderMechanismHealth(
  h: MechanismHealth,
): { en: string; zh: string } | null {
  const en: string[] = [];
  const zh: string[] = [];
  if (h.postureNotEngaging) {
    en.push(
      `the posting floor for this round resolved to critical, and findings the floor would have deferred posted inline anyway — the posture is engaged in name and not in effect`,
    );
    zh.push(
      `本轮的发布下限解析为 critical，但仍有本应被下限延后的发现以行内评论发布——该姿态名义上生效、实际未生效`,
    );
  }
  if (h.anchorChainBroken) {
    en.push(
      `this round did not close cleanly, so it withholds the incremental anchor — and the round it recovered had no anchor this round could use either — none at all, one with no certifier, one certified by an identity other than the one this round runs under, or one this round's fetch refused or resolved to the head — so the next review re-reads the whole diff unless recovery grafts an earlier own anchor that the round running it can use onto the complete work list this round leaves behind, and keeps doing so until a round's marker carries an anchor again or a graft lands that the round running it can use`,
    );
    zh.push(
      `本轮未能干净收尾，因而扣留了增量锚点，而它恢复到的那一轮也没有留下本轮可用的锚点——要么完全没有、要么没有认证者、要么由本轮运行身份之外的身份认证、要么被本轮的获取拒绝或解析为头提交——因此下一次评审将重读整个 diff，除非恢复流程把本轮能使用的更早自有锚点嫁接到本轮留下的完整工作清单上；并会一直如此，直到某一轮的标记重新带上锚点，或落地的嫁接能被运行该轮的评审使用`,
    );
  }
  if (en.length === 0) return null;
  return {
    en: `Mechanism health: ${en.join('; ')}. (Stated, not acted on — this changes nothing about what the round posts.)`,
    zh: `机制健康：${zh.join('；')}。（仅陈述，不据此行动——这不改变本轮发布的任何内容。）`,
  };
}

/** How many clusters the rendered paragraph names before summarising. （描画する段落が要約に切り替える前に名指すクラスター数。） */
export const MAX_RENDERED_CLUSTERS = 3;

/**
 * The diagnosis as the two sentences a human reads: what was measured, and
 * what that shape usually means.
 *
 * Facts first and separately, because the facts are certain and the reading
 * is not. Where the evidence itself is qualified — a truncated work list, one
 * recovered from another account's marker — the qualification is stated in
 * the same paragraph rather than left for the reader to discover, matching
 * the PARTIAL disclosure `pr-context` already renders for the same data.
 *
 * The recommendations are process-level on purpose — triage the cluster,
 * split it out, stem the posting surface, batch the fixes — and never a
 * code-architecture prescription: this module cannot verify a claim about how
 * the code should be restructured, and an unverifiable claim is exactly what
 * the rest of this pipeline refuses to post.
 *
 * 日本語
 * 人間が読む 2 文としての診断: 何を測定したか、その形が通常何を意味するか。
 *
 * 事実を先に、しかも分けて書く。事実は確かだが読みはそうではないからである。証拠自体に留保がある場合 —
 * 切り詰められた作業リスト、他アカウントのマーカーから復元したもの — は、読み手に発見を委ねず同じ段落で
 * 留保を述べる。これは `pr-context` が同じデータについて既に描画している PARTIAL 開示に合わせている。
 *
 * 推奨は意図的にプロセスレベル — クラスターをトリアージする、分割する、投稿面を絞る、修正をまとめる — で
 * あり、コード構造についての処方では決してない: このモジュールはコードをどう再構成すべきかの主張を検証
 * できず、検証できない主張こそ、このパイプラインの他の部分が投稿を拒否するものだからである。
 */
// 【補足】組み立て手順: (1) 事実文 factsEn/Zh、(2) 読み reasonsEn/Zh（チェーン → クラスター → 量の順）、
// (3) 証拠の注記 caveatsEn/Zh（切り詰め・他アカウント由来・チェーンの同一性の隙間）、
// (4) recommendationsFor() の一致結果から生成する助言 adviceEn/Zh。最後に 1 段落に連結して返す。
export function renderConvergenceDiagnosis(d: ConvergenceDiagnosis): {
  en: string;
  zh: string;
} {
  const shown = d.clusters.slice(0, MAX_RENDERED_CLUSTERS);
  const more = d.clusters.length - shown.length;
  // Every path here is PR-controlled and goes out in a body this bot posts
  // under its own identity — `mdField`, never hand-spelled backticks.
  // 日本語: ここのパスはすべて PR 側が制御するもので、このボットが自身の identity で投稿する本文に出るので、
  // 手書きのバッククォートではなく必ず `mdField` を使う。
  // 【補足】mdField（lib/md-field.ts）は値からバッククォートと改行を取り除いたうえでインラインコードスパンに
  // 包むヘルパー。悪意あるファイル名がコードスパンを抜け出して Markdown/HTML/`@` メンションとして効くのを防ぐ。
  const clusterEn = shown
    .map(
      (c) =>
        `${mdField(c.file)} (findings in round${c.priorRounds.length > 1 ? 's' : ''} ${c.priorRounds.join(', ')}; ${c.thisRound} more now)`,
    )
    .join('; ');
  const clusterZh = shown
    .map(
      (c) =>
        `${mdField(c.file)}（第 ${c.priorRounds.join('、')} 轮已出过发现，本轮又有 ${c.thisRound} 条）`,
    )
    .join('；');

  const factsEn = [
    `round ${d.round} posted ${d.posted} inline comment(s), ${d.fresh} of them reported for the first time`,
    d.prevPosted === undefined
      ? null
      : `the previous round posted ${d.prevPosted}${d.prevFresh === undefined ? '' : ` (${d.prevFresh} new)`}`,
  ]
    .filter(Boolean)
    .join('; ');
  const factsZh = [
    `第 ${d.round} 轮发布了 ${d.posted} 条行内评论，其中 ${d.fresh} 条是首次提出`,
    d.prevPosted === undefined
      ? null
      : `上一轮发布了 ${d.prevPosted} 条${d.prevFresh === undefined ? '' : `（其中 ${d.prevFresh} 条首次提出）`}`,
  ]
    .filter(Boolean)
    .join('；');

  // Both readings are reported when both fired. Discriminating on the
  // clusters alone made the volume sentence — and with it the entire floor
  // recommendation — unreachable on the shape this feature exists for:
  // recurrence and a flat trend together.
  // 日本語: 両方が発火したときは両方の読みを報告する。クラスターだけで分岐していたときは、量の文 — それとともに
  // 下限の推奨全体 — が、この機能が対象とする形（再発と横ばいの傾向の同時発生）で到達不能になっていた。
  const reasonsEn: string[] = [];
  const reasonsZh: string[] = [];
  if (d.successorChains.length > 0) {
    // The sharpest shape, named first: not "the file sees findings again"
    // but "the last two rounds each CLOSED a Critical here and this round
    // posts another" — the chain is named in full because the ids are the
    // evidence the author acts on. `mdField` on every segment: the file is
    // PR-controlled and the ids arrive over the marker.
    // 日本語: 最も鋭い形なので最初に名指す: 「ファイルにまた指摘が出た」ではなく「直近 2 ラウンドがそれぞれ
    // ここで Critical を閉じ、今ラウンドがまた 1 つ投稿する」— ID は作者が行動の根拠にする証拠なので
    // チェーンを省略せずに名指す。全セグメントに `mdField`: ファイルは PR 側が制御し、ID はマーカー経由で届く。
    const shown = d.successorChains.slice(0, MAX_RENDERED_CLUSTERS);
    const more = d.successorChains.length - shown.length;
    const chainsEn = shown
      .map((c) => `${mdField(c.file)} (${mdField(renderSuccessorChain(c))})`)
      .join('; ');
    const chainsZh = shown
      .map((c) => `${mdField(c.file)}(${mdField(renderSuccessorChain(c))})`)
      .join('；');
    reasonsEn.push(
      `⚠️ Divergence: the same subsystem closed Critical(s) in the previous round and again this round, and posts a new one now — ${chainsEn}${more > 0 ? `; and ${more} more` : ''}.`,
    );
    reasonsZh.push(
      `⚠️ 发散：同一子系统在上一轮和本轮各关闭了至少一个 Critical，本轮又出现了新的 Critical——${chainsZh}${more > 0 ? `；另有 ${more} 个` : ''}。`,
    );
  }
  if (d.clusters.length > 0) {
    reasonsEn.push(
      `Findings keep coming back to the same files: ${clusterEn}${more > 0 ? `, and ${more} more file(s)` : ''}.`,
    );
    reasonsZh.push(
      `发现反复回到同一批文件：${clusterZh}${more > 0 ? `，另有 ${more} 个文件` : ''}。`,
    );
  }
  if (d.volumeNotShrinking) {
    reasonsEn.push(`The rate of new findings is not falling.`);
    reasonsZh.push(`新发现的产出速度没有下降。`);
  }
  const reasonEn = reasonsEn.join(' ');
  const reasonZh = reasonsZh.join('');

  // A caveat attaches to the reading it actually bears on. Truncation
  // affects only the WORK LIST, so it qualifies the recurrence reading
  // alone. Provenance is broader: a foreign marker carries the previous
  // round's VOLUME too, and the volume reading cites that number as this
  // loop's own baseline — and its MINTED CLOSURES too, which the chain
  // cites as this loop's own lineage. Gated on clusters, the disclosure
  // never reached exactly the branches an attacker-supplied count or
  // closure list controls.
  //
  // 日本語
  // 注記は実際に関係する読みに付ける。切り詰めは「作業リスト」にだけ影響するので、再発の読みだけを修飾する。
  // 出所はより広い: 他アカウントのマーカーは前ラウンドの「量」も運び、量の読みはその数をこのループ自身の
  // ベースラインとして引用する — そして「採番されたクローズ」も運び、チェーンはそれをこのループ自身の系譜と
  // して引用する。クラスターを条件にしていたときは、攻撃者が提供した件数やクローズ一覧が制御するまさにその
  // 分岐に開示が届かなかった。
  const citesWorkList = d.clusters.length > 0;
  const citesPrevVolume =
    d.prevPosted !== undefined || d.prevFresh !== undefined;
  const citesClosures = d.successorChains.length > 0;
  const caveatsEn: string[] = [];
  const caveatsZh: string[] = [];
  // Truncation qualifies BOTH readings, not only the recurrence one: the
  // work list IS the carried-id set that defines freshness. The direction it
  // moves the count is UNDER, not over — the stray-id rescue is gated on the
  // list being whole, so over a shortened one a genuinely new finding the
  // model prefixed with an earlier round's id cannot be rescued and is read
  // as a re-post. (A re-post of a SHED entry is read as carried too, which
  // is correct: it is one.)
  //
  // 日本語
  // 切り詰めは再発の読みだけでなく「両方の」読みを修飾する: 作業リストは新規性を定義する引き継ぎ ID の集合
  // そのものだからである。件数が動く方向は「過少」であって過大ではない — 迷子 ID の救済は一覧が完全である
  // ことを条件にしているので、短縮された一覧では、モデルが以前のラウンドの ID を前置した本当に新しい指摘は
  // 救済されず再投稿と読まれる。（削られた項目の再投稿も引き継ぎと読まれるが、それは正しい: 実際にそうだから。）
  if (d.truncatedEvidence) {
    // The count clause is unconditional, because the facts clause cites this
    // round's fresh count unconditionally. Only the rounds half depends on
    // rounds being named.
    // 日本語: 件数の節は無条件。事実の節が今ラウンドの新規数を無条件に引用するからである。ラウンドの半分だけが
    // ラウンドが名指されているかに依存する。
    const understated = {
      en: `a new finding written under an earlier round's id cannot be told from a re-post over a partial list, so the new-finding count may be understated`,
      zh: `在不完整的清单上，冠以早先轮次 id 的新发现无法与重发区分，首次提出的条数可能少计`,
    };
    const what = citesWorkList
      ? {
          en: `the rounds named above may be an undercount, and ${understated.en}`,
          zh: `上述轮次可能少计；${understated.zh}`,
        }
      : understated;
    caveatsEn.push(
      `the previous round's work list was truncated to fit the marker, so ${what.en}`,
    );
    caveatsZh.push(`上一轮的工作清单为放进标记而被截断，${what.zh}`);
  }
  if (
    d.foreignEvidence &&
    (citesWorkList || citesPrevVolume || citesClosures)
  ) {
    const partsEn: string[] = [];
    const partsZh: string[] = [];
    if (citesWorkList) {
      partsEn.push(`those rounds`);
      partsZh.push(`上述轮次`);
    }
    if (citesPrevVolume) {
      partsEn.push(citesWorkList ? `its counts` : `those counts`);
      partsZh.push(citesWorkList ? `其计数` : `该计数`);
    }
    if (citesClosures) {
      partsEn.push(`the closure lineage named above`);
      partsZh.push(`上述闭包血缘`);
    }
    const what = { en: partsEn.join(` and `), zh: partsZh.join(`与`) };
    caveatsEn.push(
      d.mergedEvidence
        ? `the previous round was recovered from a marker this account did not post and merged over this account's own entries, so some of ${what.en} may not be this account's own`
        : `the previous round was recovered from a marker this account did not post, so ${what.en} may not be this account's own`,
    );
    caveatsZh.push(
      d.mergedEvidence
        ? `上一轮的数据来自并非本账号发布的标记，并与本账号自己的条目合并，${what.zh}中的部分可能不属于本账号`
        : `上一轮的数据来自并非本账号发布的标记，${what.zh}可能不属于本账号`,
    );
  }
  // The chain's newest generation is fresh-stamped BY CONSTRUCTION — the
  // fresh scan admits no carried id — and a re-voice of a still-open claim
  // whose readback lost its id is textually indistinguishable from a new
  // Critical. Blanket suppression cannot separate that shape from the
  // legitimate rebound the signal exists for, so the note discloses the
  // identity gap instead of asserting the generation is new.
  //
  // 日本語
  // チェーンの最新世代は「構造上」新規刻印である — 新規の走査は引き継ぎ ID を受け入れない — そして読み戻しで
  // ID を失ったまだ未解決の主張の言い直しは、新しい Critical とテキスト上区別できない。一律に抑制すると、その形と
  // シグナルが本来対象とする正当なリバウンドを分けられないので、世代が新しいと断言する代わりに同一性の隙間を
  // 開示する。
  if (d.successorChains.length > 0) {
    caveatsEn.push(
      `the chain's newest generation carries ids stamped this round — a still-open claim re-voiced without its carried id reads the same there as a new Critical`,
    );
    caveatsZh.push(
      `链条最新一代携带的 id 由本轮铸造——一个未解决断言若在不携带原 id 的情况下被重新表述，在那里与新的 Critical 无法区分`,
    );
  }
  const caveatEn =
    caveatsEn.length > 0 ? ` (Evidence: ${caveatsEn.join('; ')}.)` : '';
  const caveatZh =
    caveatsZh.length > 0 ? `（证据说明：${caveatsZh.join('；')}。）` : '';

  // The floor recommendation is dropped once the floor already resolves to
  // `critical`: advising a posture the round is running under, inside the
  // very body whose floor-enforcement note says so, reads as advice nobody
  // checked. And it names the posture the way that round actually got it —
  // `auto` is the DEFAULT, so wording an auto-resolved floor as an explicit
  // setting claims a flag nobody passed.
  //
  // 日本語
  // 下限が既に `critical` に解決されているときは下限の推奨を落とす: ラウンドが従っている姿勢を、その下限強制の
  // 注記がそう述べているまさにその本文の中で勧めるのは、誰も確認していない助言に読める。また、そのラウンドが
  // 実際にその姿勢になった経緯どおりに名指す — `auto` は既定値なので、自動解決された下限を明示的な設定と書くと
  // 誰も渡していないフラグを主張することになる。
  // 【補足】`Record<CriticalFloorKind, string>` は「キーが CriticalFloorKind の全メンバー、値が string」の
  // オブジェクト型（Java の EnumMap に近い）。キーの書き漏れはコンパイルエラーになる。
  const matched = recommendationsFor(d);
  const has = (code: RecommendationCode): boolean =>
    matched.some((r) => r.code === code);
  const batchEn = `Batching the remaining fixes and verifying them before the next push`;
  const batchZh = `把剩余修复攒成一批、验证后再推送`;
  const alreadyEn: Record<CriticalFloorKind, string> = {
    explicit: `this PR's reviews are already at \`--severity-floor critical\``,
    'auto-resolved': `this PR's reviews already resolve to a critical posting floor`,
    'auto-signaled': `this PR's reviews already engage the critical posting floor — it resolved early, ahead of the round-6 schedule, because the first-time-finding rate has not fallen for consecutive rounds`,
  };
  const alreadyZh: Record<CriticalFloorKind, string> = {
    explicit: `本 PR 的评审已处于 \`--severity-floor critical\``,
    'auto-resolved': `本 PR 的评审已解析为 critical 发布下限`,
    'auto-signaled': `本 PR 的评审已处于 critical 发布下限——因首次发现速率连续多轮未下降，已先于第 6 轮的既定计划提前生效`,
  };
  // The floor rung rides the batching sentence when it was MATCHED — the
  // same condition, read off the set rather than re-derived from the flag.
  // 日本語: 下限の段は、それが「一致した」ときにまとめ修正の文に相乗りする — 同じ条件を、フラグから導出し直す
  // のではなく一致集合から読む。
  const stem = has('stem-surface');
  const floorEn = stem
    ? `${batchEn}, or dropping this PR's reviews to \`--severity-floor critical\`, keeps the loop from re-deriving the same set.`
    : `${batchEn} keeps the loop from re-deriving the same set${
        d.criticalFloorKind === undefined
          ? ''
          : `; ${alreadyEn[d.criticalFloorKind]}`
      }.`;
  const floorZh = stem
    ? `${batchZh}，或将本 PR 的评审降到 \`--severity-floor critical\`，可以避免循环反复推导同一组发现。`
    : `${batchZh}，可以避免循环反复推导同一组发现${
        d.criticalFloorKind === undefined
          ? ''
          : `；${alreadyZh[d.criticalFloorKind]}`
      }。`;

  const clusterAdviceEn = `A cluster that keeps producing siblings usually means the fixes are treating instances of a shared root cause — triaging that cause before the next round, or splitting an independent cluster into its own pull request, tends to end the loop faster than fixing them one at a time.`;
  const clusterAdviceZh = `一个不断再生兄弟发现的簇，通常意味着逐条修复只在处理同一根因的实例——先定位并处理该根因，或把独立的簇拆成单独的 PR，通常比逐条修复更快结束循环。`;
  const chainAdviceEn = `A mechanism whose fix grows the next Critical is diverging, not converging — raising the pattern with the mechanism's owner before the next round tends to end the loop faster than patching it again.`;
  const chainAdviceZh = `每次修复都长出下一个 Critical 的机制是在发散而非收敛——先把这一模式提给该机制的负责人，通常比继续打补丁更快结束循环。`;
  const landEn = `No Critical finding is open on this round, so merging and moving the remaining Suggestion threads to a follow-up issue is available as an ending — a merged pull request cannot diverge further.`;
  const landZh = `本轮没有未决的 Critical，因此"合入后把剩余 Suggestion 线程转到后续 issue"是一个可选的结束方式——已合入的 PR 不会继续发散。`;

  // The prose is generated FROM the matched set, not beside it. Two lists
  // would let the paragraph a human reads and the codes a caller wires
  // describe different rounds — and this module's whole claim is that its
  // advice is matched to what it measured.
  // 日本語: 文章は一致集合の「横で」ではなく一致集合「から」生成する。一覧が 2 つあると、人間が読む段落と
  // 呼び出し側が結び付けるコードが別のラウンドを記述し得る — そしてこのモジュールの主張のすべては、その助言が
  // 測定したものに一致させてあるという点にある。
  const adviceEn = [
    has('successor-chain') ? chainAdviceEn : null,
    has('root-cause-triage') ? clusterAdviceEn : null,
    has('batch-fixes') ? floorEn : null,
    has('land-and-defer') ? landEn : null,
  ]
    .filter(Boolean)
    .join(' ');
  const adviceZh = [
    has('successor-chain') ? chainAdviceZh : null,
    has('root-cause-triage') ? clusterAdviceZh : null,
    has('batch-fixes') ? floorZh : null,
    has('land-and-defer') ? landZh : null,
  ]
    .filter(Boolean)
    .join('');

  // The closing claim is scoped to THIS observation, not to the review: the
  // same body can carry a floor-enforcement note, a deferral list, or a
  // discarded-Suggestion count — all of them things withheld from this
  // round's posting surface. An absolute "nothing was withheld" beside those
  // is a sentence the body itself refutes.
  // 日本語: 結びの主張はレビュー全体ではなく「この観察」に範囲を限定する: 同じ本文には下限強制の注記、保留
  // 一覧、破棄した Suggestion 数 — いずれも今ラウンドの投稿面から差し控えたもの — が載り得る。それらの横で
  // 絶対的な「何も差し控えていない」と言うのは、本文自身が反証する文になる。
  return {
    en: `Convergence: ${factsEn}. ${reasonEn}${caveatEn} ${adviceEn} (Observation only — nothing was withheld from this review because of this observation.)`,
    zh: `收敛情况：${factsZh}。${reasonZh}${caveatZh}${adviceZh}（仅为观察——本轮评审未因此扣留任何内容。）`,
  };
}

// ---------------------------------------------------------------------------
// The convergence EXIT, past the diagnosis above.
//
// Everything above answers "is this loop settling, and if not, why", and its
// handling advice ends at a posture the operator can still change — including
// dropping the round to a Critical-only floor. What follows picks up where
// that advice has already been taken and the loop STILL does not settle: the
// floor is engaged, the Suggestions are gone, and the volume has flatlined on
// Criticals that never clear. The diagnosis names the shape; this names the
// way out of it (#9410).
//
// 日本語
// 上の診断の先にある収束の「出口」。
//
// ここまでのすべては「このループは落ち着きつつあるか、そうでないならなぜか」に答え、その対処助言は
// オペレーターがまだ変えられる姿勢 — ラウンドを Critical のみの下限に落とすことを含む — で終わる。以下は、
// その助言が既に実行されたのにループが「なお」落ち着かない場合を引き受ける: 下限は有効で、Suggestion は
// 消え、量は決して解消しない Critical の数で横ばいになっている。診断はその形を名指し、これはそこからの
// 出口を名指す（#9410）。
// ---------------------------------------------------------------------------

// Persistently-critical loop detection — the convergence exit the severity
// floor cannot provide (#9410).
//
// The floor (round 6 onward, or an explicit `critical` floor) removes
// Suggestions from posting, so a healthy loop's posting volume shrinks to its
// Criticals and then to zero as those Criticals get fixed. But a loop whose
// Criticals never clear — the security-sensitive PR under adversarial review
// that PR 9226 ran for twelve rounds — posts Criticals every round forever:
// the floor engages, the Suggestions stop, and the volume flatlines at the
// Critical count instead of falling. The floor has done its job and the loop
// STILL does not converge, and nothing before this module said so.
//
// This module names that shape. It is DATA the operator rules on, never
// authority: it computes one fact from the carried telemetry (Criticals in
// the previous round's work-list AND this round, the severity floor
// engaged, and the two-round posting window not shrinking) and, when it
// fires, surfaces the ONE recommendation
// that fits — `land-with-residual-risk`, merge and accept the residual risk.
// It decides nothing: it cannot block a post, cannot merge, cannot close, and
// holds no numeric threshold (the "two-round window" is the shortest one the
// ledger's own `posted`/`prevPosted` pair can express, not a tuned constant).
// Every input degrades OPEN — a missing volume or an unrecovered previous
// round costs a missed advisory, never a false one and never a changed post.
//
// 日本語
// Critical が残り続けるループの検出 — 重大度下限（severity floor）では提供できない収束の出口（#9410）。
//
// 下限（ラウンド 6 以降、または明示的な `critical` 下限）は Suggestion を投稿から除くので、健全なループの
// 投稿量はその Critical の数まで減り、それらが修正されるにつれてゼロになる。しかし Critical が決して解消
// しないループ — 敵対的レビュー下のセキュリティ上センシティブな PR で、PR 9226 が 12 ラウンド走ったもの —
// は毎ラウンド永遠に Critical を投稿する: 下限が有効になり、Suggestion は止まり、量は減らずに Critical 数で
// 横ばいになる。下限は役目を果たしたのにループは「なお」収束せず、このモジュール以前にそれを言うものは
// 無かった。
//
// このモジュールはその形を名指す。それはオペレーターが判断するための「データ」であって権限ではない:
// 引き継がれたテレメトリーから 1 つの事実（前ラウンドの作業リスト「かつ」今ラウンドに Critical があり、
// 重大度下限が有効で、2 ラウンドの投稿ウィンドウが縮んでいない）を計算し、発火したときは当てはまる「唯一の」
// 推奨 — `land-with-residual-risk`、残余リスクを受け入れてマージする — を示す。何も決定しない: 投稿を
// ブロックできず、マージできず、クローズできず、数値しきい値も持たない（「2 ラウンドのウィンドウ」は台帳
// 自身の `posted`/`prevPosted` の組で表せる最短のものであって、調整された定数ではない）。すべての入力は
// 「開く」側に劣化する — 量の欠落や前ラウンドの未復元は、助言の見逃しで済み、誤った助言にも投稿の変更にも
// ならない。

/**
 * The facts the signal reads, all carried by the compose boundary — nothing
 * here reads a file or asks the model.
 *
 * `prevHadCritical` is `undefined` (not `false`) when no previous round was
 * recovered: "no prior work-list" is not "the previous round had no
 * Criticals". Both `false` and `undefined` suppress the signal (the guard
 * is `!== true`); `undefined` marks "no previous round recovered" for
 * readability, and production only ever yields `true | undefined`.
 *
 * 日本語
 * シグナルが読む事実。すべて compose 境界が運んでくるもので、ここではファイルを読むこともモデルに問うことも
 * しない。
 *
 * 前ラウンドが復元されなかったとき `prevHadCritical` は（`false` ではなく）`undefined`: 「前の作業リストが
 * 無い」は「前ラウンドに Critical が無かった」ではない。`false` も `undefined` もシグナルを抑制する（ガードは
 * `!== true`）。`undefined` は読みやすさのため「前ラウンド未復元」を示し、本番では `true | undefined` しか
 * 生じない。
 */
// 【補足】compose-review.ts がレビュー本文の組み立て時にこれを作り convergenceAssessment() に渡す。
// `boolean | undefined` のように undefined を明示した型は、「値が無い」ことを事実として区別して扱うため。
export interface ConvergenceFacts {
  /** Did the PREVIOUS round's carried work-list hold a Critical? （前ラウンドの引き継ぎ作業リストに Critical があったか。） */
  prevHadCritical: boolean | undefined;
  /**
   * Critical findings THIS round posts — inline, body-only, and relocated
   * (deferred Critical markers restored to the posting set).
   *
   * 日本語
   * 今ラウンドが投稿する Critical の件数 — インライン、本文のみ、および再配置されたもの（保留されていた
   * Critical マーカーを投稿集合に戻したもの）。
   */
  thisCriticals: number;
  /**
   * How many of THIS round's comments report a finding for the FIRST time.
   *
   * The FRESH count, not the posting total, and for the reason the sibling
   * diagnosis above measures its own trend on the same number: Step 6
   * re-posts every still-standing ledger Critical under its ORIGINAL id, so
   * the re-post floor only ever rises. Measured on totals, a loop whose new
   * findings collapsed from five to one still posts more comments than the
   * round before — and this signal would read that as "not shrinking" and
   * recommend landing with residual risk over a loop that is converging.
   *
   * 日本語
   * 今ラウンドのコメントのうち、指摘を「初めて」報告するものの件数。
   *
   * 投稿総数ではなく新規数であり、理由は上の兄弟の診断が自身の傾向を同じ数値で測るのと同じ: Step 6 は
   * まだ有効な台帳 Critical をすべて「元の」ID で再投稿するので、再投稿の下限は増える一方である。総数で測ると、
   * 新しい指摘が 5 件から 1 件に激減したループでも前ラウンドより多くのコメントを投稿し — このシグナルはそれを
   * 「縮んでいない」と読み、収束しつつあるループに対して残余リスクを抱えたマージを勧めてしまう。
   */
  fresh: number | undefined;
  /** The PREVIOUS round's fresh count (the ledger's two-round window). （前ラウンドの新規数（台帳の 2 ラウンドウィンドウ）。） */
  prevFresh: number | undefined;
  /**
   * How many Criticals stood in the PREVIOUS round's carried work-list, when
   * that can be counted.
   *
   * The backlog, and it is here because the fresh window alone cannot see
   * it. A loop whose reviewer finds nothing new for two rounds while the
   * author clears blockers — the healthiest state a still-Critical PR can be
   * in — has fresh 0 on both sides, which "not shrinking" reads as stuck.
   * The standing count is what tells the two apart.
   *
   * A veto, not a requirement: it suppresses on OBSERVED shrinkage and
   * abstains otherwise. That is what keeps it sound over a work-list the
   * marker's byte budget shortened — an undercounted predecessor can only
   * make the shrinkage harder to observe, never invent one.
   *
   * 日本語
   * 前ラウンドの引き継ぎ作業リストにあった Critical の件数（数えられる場合）。
   *
   * 積み残し（backlog）であり、新規のウィンドウだけでは見えないのでここにある。作者がブロッカーを解消して
   * いる間にレビュアーが 2 ラウンド何も新しく見つけないループ — Critical がまだある PR として最も健全な状態 —
   * は両側で新規 0 であり、「縮んでいない」はそれを停滞と読む。両者を見分けるのが、残存件数である。
   *
   * 要件ではなく拒否権（veto）: 縮小を「観測した」ときに抑制し、それ以外は棄権する。これにより、マーカーの
   * バイト予算が短縮した作業リストに対しても健全さが保たれる — 過少に数えた前ラウンドは縮小を観測しにくく
   * するだけで、縮小を捏造することは無い。
   */
  prevCriticals: number | undefined;
  /**
   * Was the previous round's work-list known to be INCOMPLETE — shed by the
   * marker's byte budget, or refused by the admission test?
   *
   * It changes nothing about whether the signal fires, and that is
   * deliberate: requiring a whole list would silence the advisory on the
   * deep-work-list rounds it exists for, which are precisely the rounds the
   * budget shortens (measured at up to 35 shed per round). What it changes
   * is what the advisory may CLAIM. Two of the facts read off that list —
   * "no Suggestion, so the floor was enforcing" and "the backlog is not
   * shrinking" — are read off ABSENCE, and absence in a shortened list is
   * not evidence. Both therefore lean toward FIRING here, against the
   * fail-open direction every other input has, so the rendered paragraph
   * discloses it rather than publishing an unqualified reading. The sibling
   * diagnosis in this file qualifies its own recurrence reading on the same
   * fact, for the same reason.
   *
   * 日本語
   * 前ラウンドの作業リストが「不完全」と分かっていたか — マーカーのバイト予算で削られた、または受理テストで
   * 拒否された。
   *
   * シグナルが発火するかどうかは何も変えない。それは意図的である: 完全な一覧を要求すると、この助言が対象と
   * する深い作業リストのラウンド — まさに予算が短縮するラウンド（1 ラウンド最大 35 件削られたと測定）— で
   * 助言が沈黙してしまう。変わるのは助言が「主張」してよい内容である。その一覧から読む事実のうち 2 つ —
   * 「Suggestion が無いので下限は強制されていた」と「積み残しは縮んでいない」— は「不在」から読むもので、
   * 短縮された一覧での不在は証拠にならない。したがって両方とも、他のすべての入力が持つフェイルオープンの
   * 方向に反して「発火」側に傾くので、描画される段落は留保の無い読みを公開せずにそれを開示する。このファイルの
   * 兄弟の診断も同じ理由で、同じ事実について自身の再発の読みを修飾している。
   */
  prevTruncated: boolean | undefined;
  /**
   * Is the severity floor ENGAGED this round — an explicit `critical`
   * floor, or `auto` from round 6 with the round knowable? The advisory
   * claims the floor "will not converge" the loop; that claim is provable
   * only where the floor is actually running, so a disengaged floor (early
   * `auto` rounds, an explicit `suggestion`, an unknowable round)
   * suppresses the signal — fail open, like every other conjunct.
   *
   * 日本語
   * 今ラウンドで重大度下限が「有効」か — 明示的な `critical` 下限、またはラウンド番号が分かっていて
   * ラウンド 6 以降の `auto`。助言は下限ではループが「収束しない」と主張するが、その主張は下限が実際に
   * 働いている場合にのみ証明できるので、無効な下限（初期の `auto` ラウンド、明示的な `suggestion`、番号不明の
   * ラウンド）はシグナルを抑制する — 他のすべての連言項と同様にフェイルオープン。
   */
  floorEngaged: boolean | undefined;
  /**
   * The posting floor the PREVIOUS round ran under, when its marker
   * recorded one. The volume window is a two-round comparison, and two
   * rounds that posted under different postures are not two points on one
   * loop's trend: the round the floor engages on drops its Suggestions, so
   * its volume falls against a predecessor that still posted them, and the
   * round after an operator loosens the floor rises for the same reason.
   * Neither movement is the loop.
   *
   * Read the way the sibling diagnosis in this file reads it — a floor that
   * was never recorded is not a floor that DIFFERS, so a pre-field marker
   * evaluates exactly as it did before this conjunct existed.
   *
   * 日本語
   * 前ラウンドが従った投稿下限（マーカーに記録されていれば）。量のウィンドウは 2 ラウンドの比較であり、
   * 異なる姿勢で投稿した 2 ラウンドは 1 つのループの傾向上の 2 点ではない: 下限が有効になるラウンドは
   * Suggestion を落とすので、まだそれを投稿していた前ラウンドに対して量が下がり、オペレーターが下限を緩めた
   * 次のラウンドは同じ理由で量が上がる。どちらの動きもループのものではない。
   *
   * このファイルの兄弟の診断と同じように読む — 一度も記録されなかった下限は「異なる」下限ではないので、
   * フィールド導入前のマーカーは、この連言項が存在する前とまったく同じように評価される。
   */
  prevFloor: 'c' | 'o' | undefined;
  /**
   * Did the PREVIOUS round's work-list still carry a Suggestion?
   *
   * The direct evidence that the floor was NOT enforcing there, and it is
   * needed because the recorded `prevFloor` above cannot supply it. That
   * stamp is written from the REPORTING reading, which folds an absent
   * `severityFloor` into `auto` and so stamps `c` on any round >= 6 whose
   * state named no floor at all — while the strict enforcement reading
   * moved nothing and Suggestions posted normally. Pairing that stamp
   * against this round's enforcement reading let a genuinely un-enforced
   * predecessor pass as an engaged one, and the advisory then published
   * "the severity floor will not converge it" against a window whose far
   * end still included Suggestions (#9526).
   *
   * The work-list settles it without either reading: enforcement moves
   * drafted Suggestions out of the posting set before the marker is built,
   * so an engaged round's list is Critical-only and an un-enforced one is
   * not. Suppresses on the POSITIVE observation, so the two ways it can be
   * wrong land on opposite sides and only one of them fires: a shortened
   * list that shed its Suggestion reads as engaged (bounded by the same
   * truncation caveat the backlog veto carries), while a pathless
   * Suggestion that an engaged round left inline reads as un-enforced and
   * costs one round of silence.
   *
   * 日本語
   * 前ラウンドの作業リストにまだ Suggestion が含まれていたか。
   *
   * そこで下限が強制されて「いなかった」ことの直接の証拠であり、上の記録済み `prevFloor` ではそれを提供
   * できないので必要になる。その刻印は「報告側」の読みから書かれ、報告側は欠落した `severityFloor` を `auto`
   * に畳み込むので、状態が下限を一切名指さなかったラウンド 6 以降のどのラウンドにも `c` を刻印する — 一方で
   * 厳密な強制側の読みは何も動かさず、Suggestion は普通に投稿された。その刻印を今ラウンドの強制側の読みと
   * 対にしたせいで、本当は強制されていなかった前ラウンドが有効な前ラウンドとして通り、助言は遠い端にまだ
   * Suggestion を含むウィンドウに対して「重大度下限ではこれは収束しない」と公開した（#9526）。
   *
   * 作業リストは、どちらの読みにも頼らずにこれを決着させる: 強制はマーカーが構築される前に下書きの
   * Suggestion を投稿集合から移すので、有効なラウンドの一覧は Critical のみで、強制されていないラウンドの
   * 一覧はそうではない。「肯定的な」観測で抑制するので、誤り得る 2 つの方向は反対側に落ち、発火するのは
   * 片方だけ: Suggestion を削られた短縮一覧は有効と読まれ（積み残しの拒否権と同じ切り詰めの注記で制限される）、
   * 有効なラウンドがインラインに残したパス無しの Suggestion は強制されていないと読まれて 1 ラウンドの沈黙で済む。
   */
  prevPostedSuggestion: boolean | undefined;
}

/** The one shape this module detects. （このモジュールが検出する唯一の形。） */
export type ConvergenceShape = 'persistently-critical';

/**
 * The one recommendation that fits a persistently-critical loop. Spelled as
 * a stable code because the operator's tooling keys on it: it names the exit
 * (land — merge — with the residual risk accepted), never an action the tool
 * takes itself.
 *
 * 日本語
 * Critical が残り続けるループに当てはまる唯一の推奨。オペレーターのツールがこれをキーにするので安定した
 * コードとして綴る: 出口（残余リスクを受け入れて land = マージする）を名指すもので、ツール自身が取る
 * アクションでは決してない。
 */
export const LAND_WITH_RESIDUAL_RISK = 'land-with-residual-risk';

/** The fired assessment, all fields pure facts about the loop. （発火した評価。全フィールドがループについての純粋な事実。） */
export interface ConvergenceAssessment {
  shape: ConvergenceShape;
  // 【補足】`typeof LAND_WITH_RESIDUAL_RISK` は const で宣言した文字列のリテラル型
  // （'land-with-residual-risk' という 1 つの値だけを許す型）。
  recommendation: typeof LAND_WITH_RESIDUAL_RISK;
  /** Critical findings this round posts — what the residual inventory covers. （今ラウンドが投稿する Critical 件数 — 残余リスク一覧が対象とするもの。） */
  criticals: number;
  /** Findings this round reported for the first time. （今ラウンドで初めて報告された指摘の件数。） */
  fresh: number;
  /** The previous round's, the other end of the window. （前ラウンドの新規数 — ウィンドウのもう一方の端。） */
  prevFresh: number;
  /**
   * The predecessor's work-list was known-incomplete, so the two readings
   * taken off its ABSENCES are weaker than the rest. Carried onto the
   * assessment because the paragraph has to disclose it — see the field of
   * the same name on `ConvergenceFacts`.
   *
   * 日本語
   * 前ラウンドの作業リストが不完全と分かっていたので、その「不在」から得た 2 つの読みは他より弱い。段落で
   * 開示する必要があるので評価に持ち込む — `ConvergenceFacts` の同名フィールドを参照。
   */
  prevTruncated: boolean;
}

/**
 * Detect the persistently-critical shape, or return null when the loop is not
 * (provably) in it.
 *
 * Fires only on the conjunction, and every conjunct degrades open:
 *  - the previous round's work-list held a Critical (`prevHadCritical ===
 *    true` — an UNrecovered previous round is `undefined` and suppresses the
 *    signal, so a second round introducing its first Critical cannot read as
 *    "persistent");
 *  - this round posts at least one Critical;
 *  - the severity floor is ENGAGED this round (`floorEngaged === true`) —
 *    the advisory's "the floor will not converge it" claim is provable only
 *    where the floor is actually running; before engagement the loop may
 *    still converge once it does, so a disengaged floor suppresses the
 *    signal;
 *  - the previous round posted under the SAME engaged floor. Two facts say
 *    so and both must hold: its recorded floor is not `o`, and its
 *    work-list carried no Suggestion. The stamp alone is not enough — it is
 *    written from the reporting reading, which folds an absent floor into
 *    `auto` and stamps `c` on a round enforcement never touched. The round
 *    the floor engages on compares a Critical-only window against a
 *    predecessor that still posted Suggestions, and "the floor will not
 *    converge it" is not a claim one round of the floor can support;
 *  - the two-round FRESH window is present and NOT shrinking — both counts
 *    recorded, and this round's at least the previous round's. A falling
 *    rate of new findings is a converging loop even with Criticals present,
 *    and a missing count says nothing, so both fail open. Fresh rather than
 *    total, because Step 6 re-posts every standing Critical and the total
 *    therefore only ever rises;
 *  - and the standing Critical backlog is not observably shrinking. The
 *    fresh window cannot see this one: a loop finding nothing new while the
 *    author clears blockers sits at fresh 0 on both sides, which "not
 *    shrinking" reads as stuck. This conjunct vetoes on observed shrinkage
 *    and abstains when the predecessor's count is unknown.
 *
 * No threshold anywhere: "not shrinking" is `fresh >= prevFresh` over the
 * shortest window the ledger carries, the backlog veto is a plain `<`, and
 * "persistent" is two consecutive rounds with Criticals — the minimum
 * evidence for each claim, derived from the carried telemetry, never tuned.
 *
 * One deliberate difference from the sibling diagnosis above, which also
 * runs on fresh counts: it additionally requires `prev.fresh > 0`, because
 * it is about a loop GENERATING work. This one must fire at fresh 0 on both
 * sides — Criticals standing round after round with nothing new is not a
 * quiet loop, it is the persistently-critical shape itself, and the backlog
 * veto is what separates it from a backlog being cleared.
 *
 * 日本語
 * Critical が残り続ける（persistently-critical）形を検出する。ループが（証明可能な形で）そこに無ければ null。
 *
 * 連言（すべて成立）のときにだけ発火し、各連言項は開く側に劣化する:
 *  - 前ラウンドの作業リストに Critical があった（`prevHadCritical === true` — 復元されなかった前ラウンドは
 *    `undefined` でシグナルを抑制するので、初めての Critical を持ち込んだ 2 ラウンド目が「残り続ける」と
 *    読まれることは無い）。
 *  - 今ラウンドが少なくとも 1 件の Critical を投稿する。
 *  - 今ラウンドで重大度下限が「有効」（`floorEngaged === true`）— 助言の「下限では収束しない」という主張は
 *    下限が実際に働いている場合にのみ証明でき、有効になる前のループは有効になれば収束するかもしれないので、
 *    無効な下限はシグナルを抑制する。
 *  - 前ラウンドが「同じ」有効な下限で投稿した。2 つの事実がそれを示し、両方が成立しなければならない: 記録
 *    された下限が `o` でないこと、作業リストに Suggestion が無いこと。刻印だけでは不十分 — それは報告側の
 *    読みから書かれ、欠落した下限を `auto` に畳み込んで、強制が一度も触れなかったラウンドに `c` を刻印する。
 *    下限が有効になったラウンドは、Critical のみのウィンドウをまだ Suggestion を投稿していた前ラウンドと
 *    比べることになり、「下限では収束しない」は下限 1 ラウンドでは裏付けられない主張である。
 *  - 2 ラウンドの「新規」ウィンドウが存在し、縮んで「いない」— 両方の件数が記録され、今ラウンドが前ラウンド
 *    以上。新しい指摘の割合が下がっていれば Critical があっても収束しつつあるループであり、件数の欠落は何も
 *    言わないので、どちらも開く側に倒す。総数ではなく新規なのは、Step 6 が残存 Critical をすべて再投稿し、
 *    総数は増える一方だから。
 *  - そして残存 Critical の積み残しが目に見えて縮んでいない。新規のウィンドウにはこれが見えない: 作者が
 *    ブロッカーを解消している間に何も新しく見つけないループは両側で新規 0 であり、「縮んでいない」はそれを
 *    停滞と読む。この連言項は縮小を観測したときに拒否し、前ラウンドの件数が不明なら棄権する。
 *
 * しきい値はどこにも無い: 「縮んでいない」は台帳が運ぶ最短ウィンドウでの `fresh >= prevFresh`、積み残しの
 * 拒否権はただの `<`、「残り続ける」は Critical のある連続 2 ラウンド — それぞれの主張に必要な最小限の証拠で、
 * 引き継がれたテレメトリーから導出し、調整はしない。
 *
 * やはり新規数で動く上の兄弟の診断との意図的な違い 1 つ: あちらはループが作業を「生み出している」ことに
 * ついてなので、さらに `prev.fresh > 0` を要求する。こちらは両側で新規 0 でも発火しなければならない —
 * 新しいものが何も無いまま Critical がラウンドごとに残り続けるのは静かなループではなく、まさに
 * persistently-critical の形そのものであり、それを積み残しが解消されつつある状態と分けるのが積み残しの
 * 拒否権である。
 */
// 【補足】compose-review.ts から呼ばれ、結果が null でなければ convergenceAdvisory() で文章化して
// レビュー本文とターミナル出力（RESIDUAL-RISK 行）に載せる。下の各 `if (...) return null;` が上記の
// 連言項に対応する（「同じ下限」と「新規ウィンドウ」はそれぞれ 2 つの if に分かれる）。早期 return なので、
// どれか 1 つでも不成立なら発火しない。
export function convergenceAssessment(
  facts: ConvergenceFacts,
): ConvergenceAssessment | null {
  const {
    prevHadCritical,
    thisCriticals,
    fresh,
    prevFresh,
    floorEngaged,
    prevFloor,
    prevPostedSuggestion,
    prevCriticals,
    prevTruncated,
  } = facts;
  if (prevHadCritical !== true) return null;
  if (thisCriticals <= 0) return null;
  if (floorEngaged !== true) return null;
  // This round is `c` by the line above, so a RECORDED `o` predecessor is a
  // posture change and its window is not a comparable point. Unrecorded
  // stays evaluable, like the sibling diagnosis above.
  // 日本語: 上の行により今ラウンドは `c` なので、「記録された」`o` の前ラウンドは姿勢の変化であり、その
  // ウィンドウは比較可能な点ではない。記録が無ければ、上の兄弟の診断と同様に評価可能のまま。
  if (prevFloor !== undefined && prevFloor !== 'c') return null;
  // And a `c` STAMP is not proof the floor enforced: the stamp comes from
  // the reporting fold. A Suggestion in the predecessor's work-list is the
  // proof, and it says the floor did not.
  // 日本語: そして `c` の「刻印」は下限が強制された証明ではない: 刻印は報告側の畳み込みから来る。前ラウンドの
  // 作業リストにある Suggestion が証明であり、それは下限が強制されなかったと言っている。
  if (prevPostedSuggestion === true) return null;
  if (fresh === undefined || prevFresh === undefined) return null;
  if (fresh < prevFresh) return null;
  // The backlog veto. Positive evidence only: an unknown predecessor count
  // abstains rather than suppressing, and a shortened work-list can only
  // hide shrinkage, never manufacture it.
  // 日本語: 積み残しの拒否権。肯定的な証拠のみ: 前ラウンドの件数が不明なら抑制せず棄権し、短縮された作業
  // リストは縮小を隠すことしかできず、捏造はできない。
  if (prevCriticals !== undefined && thisCriticals < prevCriticals) {
    return null;
  }
  return {
    shape: 'persistently-critical',
    recommendation: LAND_WITH_RESIDUAL_RISK,
    criticals: thisCriticals,
    fresh,
    prevFresh,
    prevTruncated: prevTruncated === true,
  };
}

/**
 * The advisory sentence, bilingual — one rendering shared by the body clause
 * and the terminal line so the two surfaces cannot drift. Pure facts plus the
 * recommendation code; it names the exit, then disclaims itself: advisory
 * only, blocks nothing. The residual-risk inventory is scaffolded as a blank
 * three-column table (attack surface · attacker-dependency · blast radius)
 * for the maintainer to complete — the tool cannot judge those dimensions,
 * and a scaffold it pre-filled would be a verdict it has no authority to
 * make. Bounded by construction: fixed prose plus a count, no model text.
 *
 * Led by "Residual risk", not by "Convergence": the loop-settling
 * observation above already opens its paragraph that way, both can render
 * into the SAME body, and two paragraphs with one opening word is a body
 * whose reader cannot tell which one is speaking. The lead-in matches the
 * recommendation it carries and the terminal label it prints under.
 *
 * 日本語
 * 2 言語の助言文 — 本文の節とターミナル行で共有する 1 つの描画なので、2 つの表示面がずれない。純粋な事実と
 * 推奨コードのみ: 出口を名指し、それから自らを限定する（助言のみ、何もブロックしない）。残余リスク一覧は、
 * メンテナーが記入する空の 3 列表（攻撃面 · 攻撃者依存性 · 影響範囲）の雛形として用意する — ツールはそれらの
 * 観点を判断できず、ツールが事前に埋めた雛形は、下す権限の無い判定になってしまう。構造上有界: 固定の文章と
 * 件数だけで、モデルが書いたテキストは含まない。
 *
 * 書き出しは「Convergence」ではなく「Residual risk」: 上の「ループが落ち着くか」の観察が既にその語で段落を
 * 始めており、両方が「同じ」本文に描画され得る。同じ書き出し語の段落が 2 つある本文では、読み手はどちらが
 * 話しているのか分からない。書き出しは、運ぶ推奨と、ターミナルで表示されるラベルに合わせている。
 */
// 【補足】中国語版（zh）は Markdown 表ではなく 3 列の内容を文章で説明する形になっており、英語版と構造が
// 完全には一致しない（どちらも実行時に投稿される文字列なので変更しない）。
// 【注意: 実装との差異】JSDoc は「3 列の表」と書くが、英語版の表は先頭に行ラベル列（standing Critical）を
// 持つ 4 列で、判定用の空欄が 3 列ある。
export function convergenceAdvisory(a: ConvergenceAssessment): {
  en: string;
  zh: string;
} {
  const en =
    `Residual risk: this loop is persistently critical — Criticals stood in ` +
    `the previous round's work-list and stand again this round (${a.criticals} ` +
    `Critical(s)), the rate of first-time findings is not falling (this ` +
    `round ${a.fresh}, previous ${a.prevFresh}), and the standing Critical ` +
    `backlog is not shrinking${
      a.prevTruncated
        ? ` — though the previous round's work list was truncated to fit the ` +
          `marker, so "the backlog is not shrinking" and "the floor was ` +
          `enforcing" are both read off a list known to be incomplete`
        : ''
    }. The severity floor will not ` +
    `converge it. Recommendation: \`${a.recommendation}\` — the exit is a ` +
    `maintainer risk-acceptance decision (merge, carrying the residual risk), ` +
    `not another review round. Residual-risk inventory for that decision ` +
    `(maintainer to complete):\n\n` +
    `| standing Critical | attack surface | attacker-dependency | blast radius |\n` +
    `| --- | --- | --- | --- |\n` +
    `| (each standing Critical) | … | … | … |\n\n` +
    `Advisory only — it does not block this review.`;
  const zh =
    `残余风险：本循环处于 persistently-critical 形态——上一轮工作清单中的 Critical ` +
    `本轮依然存在（本轮 ${a.criticals} 条 Critical），首次发现的速率没有下降（本轮 ` +
    `${a.fresh}，上一轮 ${a.prevFresh}），且未决 Critical 积压没有减少${
      a.prevTruncated
        ? `——但上一轮的工作清单为适配 marker 被截断，因此「积压没有减少」与` +
          `「floor 已在执法」都是从一份已知不完整的清单上读出的`
        : ''
    }。severity floor 无法使其收敛。` +
    `建议：\`${a.recommendation}\`——出口是 maintainer 的风险接受决定（合入并` +
    `承担残余风险），而非再开一轮评审。供该决定使用的残余风险清单（maintainer 填写）：` +
    `按每条未决 Critical 列出「攻击面 · 攻击者依赖性 · 影响范围」三栏。` +
    `仅为建议——不阻断本次评审。`;
  return { en, zh };
}
