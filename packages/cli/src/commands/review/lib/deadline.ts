/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// The reverse-audit loop's clock.
//
// The iterative reverse audit (Step 5) is the one stage of a review whose cost
// is open-ended: each round is a fan-out (one auditor per chunk on a 3B plan),
// each round's findings go back through verification, and the loop runs until
// two consecutive dry rounds or the plan's round cap (one value per topology:
// 10 on a 3A diff, 5 on a 3B one, and 3 when huge — but only under an EXPLICIT
// clock, CI's epoch or `--deadline`, since that reduction answers a ceiling;
// 5 when huge under the plan's default wall). On a PR where every round
// finds something, that is the whole budget. Measured on a real CI run
// (#8368, +1699 lines): the audit loop ran to the 5-round cap, consumed 3.5 of
// the job's 4 budgeted hours, and the outer GNU-timeout kill arrived while
// round 5's findings were still being verified — the review died holding
// every confirmed finding it had, and nothing reached the pull request.
//
// So a time-budgeted run tells the CLI its deadline, and the round *builder*
// refuses to start a round that no longer fits. Two quantities have to fit,
// not one: the tail (the last verification, compose-review, submission — the
// reserve) AND the round being admitted, whose cost the gate now measures
// instead of guessing — the loop's terminal round is by construction the one
// that starts closest to the boundary, so a gate that admits a round on the
// reserve alone re-creates the killed-mid-verification failure one round wide.
// Each admission is stamped on disk; the next admission reads the previous
// stamp and uses the observed round cost, falling back to a conservative
// constant for round 1 (which starts with the most headroom).
//
// The refusal is deterministic twice over: the builder exits 4 with no prompt
// built (there is no round to launch without it), and a `budget-stop.json`
// marker is written beside the prompt records so `compose-review` synthesizes
// the verdict-capping disclosure itself — the orchestrator's copy of the
// entry is a courtesy to the terminal reader, not the mechanism.
//
// Where the deadline comes from, in order: the environment's epoch when CI
// exports one; else the wall the plan recorded at capture — a `--deadline
// <minutes>`, or the topology's own default (8h/12h/16h by tier) — added to
// the CURRENT attempt's start, so a `--resume` that starts a new attempt (a
// fresh session) renews it; else nothing, when
// the capture was told `--deadline none`. So a local run now has a wall too,
// and it is a LIVENESS bound: sized above what a healthy run at the round
// cap spends, so it bites only a loop that has stopped converging. The huge
// tier's round reduction keys on an EXPLICIT clock (env or flag), never on
// the default — see `hasReviewDeadline`.
// A malformed value fails OPEN at its own level: a broken environment
// variable falls through to the plan's wall, a broken plan field to no wall
// (the gate stays silent; the outer kill still bounds the run) — never a
// wedge of every budgeted review at round 1.
//
// 日本語
// 逆監査（reverse-audit）ループの時計。
//
// 反復型の逆監査（Step 5）は、レビューの中でコストの上限が決まっていない唯一の段階である。
// 各ラウンドはファンアウト（3B 計画ならチャンクごとに 1 体の監査役）で、各ラウンドの指摘は
// 再び検証に回り、ループは「何も見つからないラウンドが 2 回連続」か計画のラウンド上限まで
// 続く（上限は構成ごとに 1 つ: 3A の差分で 10、3B で 5、巨大な差分で 3。ただし 3 になるのは
// CI のエポックか `--deadline` という*明示的な*時計があるときだけで、その削減は上限に
// 応えるためのもの。計画の既定の壁時計の下では巨大でも 5）。どのラウンドでも何か見つかる
// PR では、それが予算のすべてになる。実際の CI 実行（#8368、+1699 行）での計測では、
// 監査ループが 5 ラウンドの上限まで走り、ジョブの予算 4 時間のうち 3.5 時間を使い、
// ラウンド 5 の指摘をまだ検証している最中に外側の GNU timeout による強制終了が来た。
// レビューは確認済みの指摘をすべて抱えたまま死に、PR には何も届かなかった。
//
// そこで時間予算のある実行は CLI に締め切りを伝え、ラウンドの*ビルダー*はもう収まらない
// ラウンドの開始を拒否する。収まるべき量は 1 つではなく 2 つある。末尾処理（最後の検証、
// compose-review、投稿 — これが予備時間 reserve）*と*、受け入れようとしているラウンドそのもの
// である。後者のコストはゲートが推測でなく計測する。ループの最終ラウンドは構造上、境界に
// 最も近いところで始まるので、予備時間だけでラウンドを受け入れるゲートは「検証中に強制終了」
// の失敗をラウンド 1 つ分の幅で再現してしまう。受け入れのたびにディスクへスタンプを記録し、
// 次の受け入れでは前回のスタンプを読んで観測したラウンドコストを使う。ラウンド 1（最も
// 余裕がある）では保守的な定数にフォールバックする。
//
// 拒否は二重に決定的である。ビルダーはプロンプトを作らずに終了コード 4 で終わり（プロンプト
// がなければ起動するラウンドもない）、プロンプト記録の隣に `budget-stop.json` マーカーを
// 書くので、`compose-review` が判定に上限をかける開示文を自分で合成する。オーケストレーター
// 側に残す記述は端末の読み手への配慮であって、仕組みそのものではない。
//
// 締め切りの出所は次の優先順: CI がエポックをエクスポートしていれば環境変数のエポック。
// なければ、計画が取得時に記録した壁時計（`--deadline <分>`、または構成の既定値: 段階に
// 応じて 8h/12h/16h）を*現在の*試行の開始時刻に足したもの。したがって新しい試行（新しい
// セッション）を始める `--resume` では更新される。取得時に `--deadline none` と指定されて
// いれば締め切りなし。こうしてローカル実行にも壁時計ができたが、それは生存性（liveness）の
// 上限である。上限ラウンド数まで走る健全な実行が使う時間より上に設定しているので、効くのは
// 収束しなくなったループだけ。巨大段階でのラウンド削減は*明示的な*時計（環境変数か
// フラグ）だけを条件にし、既定値では発動しない — `hasReviewDeadline` を参照。
// 不正な値はその段階で「開いた側に倒れる（fail open）」。壊れた環境変数は計画の壁時計へ、
// 壊れた計画フィールドは壁時計なしへ（ゲートは何もせず、外側の強制終了が引き続き実行を
// 制限する）フォールバックする。予算付きのすべてのレビューがラウンド 1 で詰まることはない。

// 【補足】このファイルの役割: /review の逆監査ループに時間予算（締め切り）を適用する。
// - 締め切りの解決: 環境変数 QWEN_REVIEW_DEADLINE_EPOCH → 計画の壁時計 → なし。
// - ラウンド受け入れの判定: 残り時間が「予備時間 + 推定ラウンドコスト」に足りるか。
// - スタンプ（budget-rounds.json）と停止マーカー（budget-stop.json）の読み書き。
// - 検証の打ち切り（compose 床 COMPOSE_FLOOR）と、ツール並列度を考慮した収束ペアの値付け。
// 主な利用側: packages/cli/src/commands/review/ 配下のプロンプトビルダー（agent-prompt.ts）、
// compose-review.ts、fetch-pr.ts / capture-local.ts / plan-diff.ts（取得時の壁時計の記録）、
// run.ts、lib/coverage.ts など。関連: lib/prompt-record.ts（記録ディレクトリと実行エポック）、
// lib/run-ledger.ts（試行単位のセッション）、lib/budget.ts（差分サイズの段階）。

import {
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { resolveReviewWorkflowConcurrency } from '@qwen-code/qwen-code-core';
import { promptRecordDir, runEpochMs } from './prompt-record.js';
import { currentSessionEntry } from './run-ledger.js';
import { sizeTier, type DiffSize, type SizeTier } from './budget.js';

/**
 * Unix seconds at which the review process will be killed. Set by CI. Wins
 * over the wall a plan records, because it is the one that is enforced from
 * outside.
 *
 * 日本語
 * レビュープロセスが強制終了される時刻（Unix 秒）。CI が設定する。外部から強制される
 * 締め切りなので、計画が記録した壁時計より優先する。
 */
export const DEADLINE_ENV = 'QWEN_REVIEW_DEADLINE_EPOCH';

/**
 * The default wall a capture records when told nothing, by topology tier, in
 * seconds. A LIVENESS bound, not a cost calibration: cost is the round cap's
 * business, so this must sit ABOVE what a healthy run at that cap spends and
 * bite only a loop that has stopped converging. Sized from the repository's
 * own CI review runs (83 runs of ten minutes or more on 2026-09-09 and 09-11
 * that the Actions API tied to a PR, every attempt under the workflow's
 * gate — 3h for a PR of ≤ 300 changed lines, 6h above, halved to a
 * 90-minute floor for micro and docs-only PRs):
 *
 *   3A    un-gated runs (6h budget) posted at 106–293 min; the 3h budget
 *         stopped runs "before round 3" at 142–196 min, so it is below a
 *         healthy 3A run, and 6h is a thin margin over 293. 8h admits
 *         rounds until ~6.2h elapsed (the reserve plus the 30-minute
 *         round-1 estimate must still remain at admission).
 *   3B    every POSTED run past ~4.5h was gate-stopped between rounds 3
 *         and 5 (270–337 min), two more were killed at the 6h wall with
 *         nothing posted, and the two that ran the cap of 5 out posted at
 *         328 and 333 min — a healthy 3B run is 5.5–8h. 12h admits rounds
 *         until ~9.2h elapsed at a 90-minute round.
 *   huge  two of the four posted runs were stopped "before round 3" at
 *         the 6h wall, the others posted at 345 and 354 min; without an
 *         explicit clock the cap is 5 and a round is ~90 min, so a healthy
 *         run is ~10h or more. 16h admits rounds until ~13.2h elapsed.
 *
 * — 1.5–2× the longest healthy run: measured for 3A (293 min), PROJECTED
 * for 3B and huge from runs the CI wall itself cut (5.5–8h and ~10h are
 * inferences from where the gate stopped them, not observed finishes), in
 * whole hours a reader can hold in their head. The figure that bites is
 * not the wall but the last admission — wall minus the reserve (a third,
 * capped at 4800 s: 80 min on all three) minus the round estimate — and
 * each of those sits above its tier's longest healthy run too. 3A has no
 * single CI budget: its PRs straddle the 300-line band. Calibrated
 * against the wall, not the round: the gate prices rounds itself (#9243 is
 * the size-aware first-round estimate that is still open). An operator who
 * knows better passes `--deadline`.
 *
 * 日本語
 * 何も指定されなかったときに取得処理が記録する既定の壁時計（秒）を、構成の段階ごとに
 * 定める。これは生存性の上限であってコストの較正ではない。コストはラウンド上限の役目
 * なので、この値はその上限まで走る健全な実行の所要時間より*上*にあり、収束しなくなった
 * ループにだけ効くようにする。値はこのリポジトリ自身の CI レビュー実行から決めた
 * （2026-09-09 と 09-11 の 10 分以上の実行のうち Actions API が PR に結び付けた 83 件。
 * どの試行もワークフローのゲート下にあり、変更 300 行以下の PR は 3h、それ以上は 6h、
 * 極小およびドキュメントのみの PR は半分にして最低 90 分）:
 *
 *   3A    ゲートなし（6h 予算）の実行は 106〜293 分で投稿した。3h 予算では 142〜196 分で
 *         「ラウンド 3 の前」に止まっており、健全な 3A 実行には足りない。6h も 293 分に
 *         対して余裕が薄い。8h なら経過 ~6.2h までラウンドを受け入れる（受け入れ時点で
 *         予備時間と 30 分のラウンド 1 見積もりが残っている必要がある）。
 *   3B    ~4.5h を超えて投稿した実行はすべてラウンド 3〜5 の間（270〜337 分）でゲートに
 *         止められ、さらに 2 件は 6h の壁で何も投稿せずに終了させられた。上限 5 ラウンドを
 *         走り切った 2 件は 328 分と 333 分で投稿した — 健全な 3B 実行は 5.5〜8h。12h なら
 *         90 分のラウンドで経過 ~9.2h まで受け入れる。
 *   huge  投稿した 4 件のうち 2 件は 6h の壁で「ラウンド 3 の前」に止まり、残りは 345 分と
 *         354 分で投稿した。明示的な時計がなければ上限は 5 でラウンドは ~90 分なので、
 *         健全な実行は ~10h 以上。16h なら経過 ~13.2h まで受け入れる。
 *
 * — 最長の健全な実行の 1.5〜2 倍。3A は計測値（293 分）、3B と huge は CI の壁で切られた
 * 実行からの*推定*（5.5〜8h と ~10h はゲートが止めた位置からの推測で、完走の観測では
 * ない）で、読み手が覚えやすい整数時間にしている。実際に効くのは壁時計ではなく最後の
 * 受け入れ時刻 — 壁時計から予備時間（3 分の 1、上限 4800 秒: 3 段階とも 80 分）と
 * ラウンド見積もりを引いたもの — で、それぞれ各段階の最長の健全な実行より上にある。
 * 3A には単一の CI 予算がない（PR が 300 行の境界をまたぐため）。較正の対象はラウンドでなく
 * 壁時計である。ラウンドの値付けはゲート自身が行う（#9243 はサイズを考慮した初回ラウンド
 * 見積もりで、まだ未解決）。事情を知る運用者は `--deadline` を渡す。
 * 【補足】`Readonly<Record<SizeTier, number>>` は「SizeTier の各値をキーに持つ読み取り専用の
 * オブジェクト」。Java の EnumMap を不変にしたものに近い。
 */
export const DEFAULT_DEADLINE_SECONDS: Readonly<Record<SizeTier, number>> = {
  small: 8 * 3600,
  large: 12 * 3600,
  huge: 16 * 3600,
};

/**
 * The reserve a finite review wall implies — the rule the review workflow
 * applies to the budget it exports (`attempt_timeout / 3`, capped at 4800),
 * so a wall the plan carries and one the environment carries price their
 * tails alike. The floor differs on purpose: the workflow floors at 600, but
 * `verifyBudgetExhausted` rests on the compose floor never exceeding the
 * reserve, so a plan wall floors at the EFFECTIVE compose floor — the
 * `COMPOSE_FLOOR_ENV` override when it raises the floor, else the 1200
 * default (a disabled or lowered floor never shrinks the reserve below
 * 1200). Equal at the floor, inside above it; the round gate still fires
 * first either way, because it prices the round on top of the reserve.
 * Used for plan-sourced deadlines and explicit `review run` budgets. The
 * latter exports the result as `RESERVE_ENV`; other environment deadlines
 * keep `RESERVE_ENV` / `DEFAULT_RESERVE_SECONDS`, which CI already scales.
 * Without `env` the default floor applies — the up-front
 * `--deadline` check prices that way, so a capture's ruling does not move
 * with the shell it happens to run in.
 *
 * 日本語
 * 有限のレビュー壁時計から導かれる予備時間。レビューワークフローがエクスポートする予算に
 * 適用するのと同じ規則（`attempt_timeout / 3`、上限 4800）で、計画が持つ壁時計と環境が
 * 持つ壁時計で末尾処理の値付けをそろえる。下限はあえて異なる。ワークフローの下限は 600
 * だが、`verifyBudgetExhausted` は compose 床が予備時間を決して超えないことを前提にして
 * いるので、計画の壁時計では*実効的な* compose 床を下限にする — `COMPOSE_FLOOR_ENV` の
 * 上書きが床を引き上げるならその値、そうでなければ既定の 1200（無効化や引き下げで予備時間が
 * 1200 未満になることはない）。床の位置では両者は等しく、それより上では予備時間の方が
 * 内側に収まる。いずれにせよラウンドのゲートが先に発動する。ラウンドの値付けは予備時間の
 * 上に積むからである。計画由来の締め切りと、明示的な `review run` の予算に使う。後者は結果を
 * `RESERVE_ENV` としてエクスポートする。それ以外の環境変数由来の締め切りは
 * `RESERVE_ENV` / `DEFAULT_RESERVE_SECONDS` を使い続け、CI がすでに予算に合わせて調整している。
 * `env` がなければ既定の床を使う — 事前の `--deadline` 検査がそのように値付けするので、
 * 取得時の判定が実行するシェルによって変わらない。
 * 【補足】計算式: max(床, min(4800, max(1200, floor(締め切り秒 / 3))))。
 * ここで床 = max(1200, `COMPOSE_FLOOR_ENV` の値（未設定・不正なら 1200）)。
 */
export function planReserveSeconds(
  deadlineSeconds: number,
  env: NodeJS.ProcessEnv = {},
): number {
  const floor = Math.max(
    DEFAULT_COMPOSE_FLOOR_SECONDS,
    readNonNegativeSeconds(
      env,
      COMPOSE_FLOOR_ENV,
      DEFAULT_COMPOSE_FLOOR_SECONDS,
    ),
  );
  return Math.max(
    floor,
    Math.min(
      DEFAULT_RESERVE_SECONDS,
      Math.max(DEFAULT_COMPOSE_FLOOR_SECONDS, Math.floor(deadlineSeconds / 3)),
    ),
  );
}

/** Override for the tail reserve, in seconds. （末尾の予備時間を上書きする環境変数名。単位は秒。） */
export const RESERVE_ENV = 'QWEN_REVIEW_DEADLINE_RESERVE_SECONDS';

/**
 * What must still fit after the last reverse-audit round completes: the
 * verification of that round's findings, compose-review, anchor resolution
 * and the submission itself.
 *
 * Under the pipelined loop (SKILL.md Step 5), a round's verification
 * launches WITH the next round's auditors instead of sitting between
 * admissions — so the admission-to-admission span the gate measures
 * contains no verification pass, and the terminal round's verification has
 * exactly one cover: this reserve. That makes the reserve's sizing the
 * whole margin, not a top-up on an overlap the measurement already
 * carried — so the estimate refuses to be optimistic too: it prices the
 * round from the COSTLIEST span the run has measured (see
 * `expectedRoundSeconds`), because round costs do not climb smoothly —
 * each round re-reads the diff against a longer findings list, and a
 * repair relaunch lands mid-loop and makes one round the expensive one —
 * and the newest span alone under-predicts the next in exactly the runs
 * that end near the boundary. Over-reserving ends the loop at most one
 * round early, disclosed as a budget stop; under-reserving is #8368 —
 * killed mid-verification, holding every confirmed finding.
 *
 * Sized from the only tail measurement the record holds (#8368, +1699
 * lines): the loop ended with half an hour left and the outer kill found
 * round 5's verification STILL RUNNING — the tail had consumed more than 30
 * minutes and was nowhere through (compose, anchor resolution and
 * submission never started). No upper bound was ever measured, so the size
 * is insurance, not arithmetic: pipelining made this reserve the terminal
 * round's ONLY cover, and until pipelined runs measure their tails, the
 * reserve buys the unknown, not the known. Over-reserving ends the loop at
 * most one round early, disclosed as a budget stop; under-reserving is
 * #8368.
 *
 * This is only the fallback: the budget itself is
 * chosen outside the CLI (a repository variable, a workflow input, a
 * `/review --timeout=N` comment), so the review workflow passes a reserve
 * scaled to the budget it resolved rather than trusting this constant to fit
 * an arbitrary one. The workflow caps that scaled reserve at this same
 * number (`.github/workflows/qwen-code-pr-review.yml`) — keep the two in
 * sync. A wall the PLAN carries gets the same scaling in-process
 * (`planReserveSeconds`), so a local run's default wall prices its tail the
 * way a CI budget of the same length would.
 *
 * 日本語
 * 最後の逆監査ラウンドが終わった後にまだ収まらなければならないもの: そのラウンドの
 * 指摘の検証、compose-review、アンカー解決、そして投稿そのもの。
 *
 * パイプライン化したループ（SKILL.md Step 5）では、あるラウンドの検証は受け入れと
 * 受け入れの間に挟まるのではなく、次のラウンドの監査役と*一緒に*起動する。そのため
 * ゲートが計測する受け入れ間の時間には検証が含まれず、最終ラウンドの検証を守るものは
 * この予備時間ただ 1 つである。だから予備時間の大きさが余裕のすべてであり、計測がすでに
 * 含んでいる重なりへの上乗せではない。それゆえ見積もりも楽観を拒む。ラウンドの値付けは
 * その実行で計測した*最もコストの高い*区間で行う（`expectedRoundSeconds` を参照）。
 * ラウンドのコストはなめらかには上がらないからである — 各ラウンドはより長い指摘一覧に
 * 対して差分を読み直し、修復のための再起動がループ途中に入って 1 つのラウンドを高くする。
 * 最新の区間だけでは、まさに境界近くで終わる実行で次のラウンドを過小に予測してしまう。
 * 予備を取りすぎてもループが最大 1 ラウンド早く終わるだけで、予算停止として開示される。
 * 足りないと #8368 になる — 検証中に強制終了され、確認済みの指摘をすべて失う。
 *
 * 値は記録にある唯一の末尾計測（#8368、+1699 行）から決めた。ループは残り 30 分で終わり、
 * 外側の強制終了が来たときラウンド 5 の検証は*まだ実行中*だった。末尾処理は 30 分以上を
 * 使ってもまだ途中だった（compose、アンカー解決、投稿は始まってもいない）。上限は一度も
 * 計測されていないので、この大きさは計算ではなく保険である。パイプライン化でこの予備時間が
 * 最終ラウンドの*唯一の*守りになったので、パイプライン化した実行が末尾処理を計測するまでは、
 * 予備時間は既知でなく未知に対して払う。予備を取りすぎてもループが最大 1 ラウンド早く
 * 終わるだけで予算停止として開示され、足りないと #8368 になる。
 *
 * これはフォールバックにすぎない。予算そのものは CLI の外（リポジトリ変数、ワークフロー
 * 入力、`/review --timeout=N` コメント）で決まるので、レビューワークフローはこの定数が任意の
 * 予算に合うと信じるのではなく、解決した予算に合わせて調整した予備時間を渡す。ワークフローは
 * その調整後の予備時間をこれと同じ値で頭打ちにしている（`.github/workflows/qwen-code-pr-review.yml`）
 * — 両者を同期させること。*計画*が持つ壁時計にもプロセス内で同じ調整をかける
 * （`planReserveSeconds`）ので、ローカル実行の既定の壁時計は、同じ長さの CI 予算と同じように
 * 末尾処理を値付けする。
 */
export const DEFAULT_RESERVE_SECONDS = 4800;

/**
 * The slice of the tail that composing and submitting a review need on
 * their own, with no verification in it. The reserve above covers the
 * terminal round's verification PLUS this; a review that stops verifying at
 * this boundary still composes and posts everything it has proved.
 *
 * A distinct, smaller floor exists because the two costs fail differently.
 * A round's verification scales with its finding count and — on a security
 * PR whose findings are shell/git bypasses re-checked with real filesystem
 * E2E — with the per-finding cost, without bound; compose-review is one CLI
 * call and the submission a handful of `gh` calls, both bounded. So the
 * verification is what a wall runs into, and the fix is to gate the
 * VERIFIER on this floor: below it, no verify shard is built, the
 * findings in hand keep their `— [unverified]` tag (compose-review caps the
 * verdict on it), and compose still runs. Measured: PR #8687, a 4 269-line
 * cross-worktree git guard, ran the audit to a correct budget stop with
 * ~110 minutes left, then a single hand-rolled re-verification agent
 * re-running a 15-family bypass battery with real bash+git consumed all of
 * it — the wall hit mid-verification, compose never ran, and ~20
 * E2E-confirmed Critical bypasses were never posted. Twenty minutes is
 * insurance sized like the reserve, not arithmetic: compose + anchor
 * resolution + submit has no measured upper bound, and over-reserving only
 * ends verification a shard early, disclosed as an unverified tag.
 *
 * 日本語
 * 末尾処理のうち、検証を含まずにレビューの作成（compose）と投稿だけに必要な部分。上の
 * 予備時間は最終ラウンドの検証*と*これを合わせて守る。この境界で検証をやめたレビューでも、
 * 証明済みのものはすべて作成して投稿できる。
 *
 * 別の、より小さな床があるのは、2 つのコストの失敗の仕方が違うからである。ラウンドの検証は
 * 指摘の件数に比例し、さらに — 指摘が実ファイルシステムでの E2E で再確認するシェル/git の
 * 迂回であるようなセキュリティ PR では — 1 件あたりのコストにも比例して、上限がない。
 * compose-review は CLI 呼び出し 1 回、投稿は `gh` 呼び出し数回で、どちらも上限がある。
 * だから壁にぶつかるのは検証であり、対策は*検証役*をこの床でゲートすることである。床を
 * 下回れば検証シャードを作らず、手元の指摘は `— [unverified]` タグのまま残し（compose-review
 * はそれを理由に判定を頭打ちにする）、compose は引き続き実行する。計測: PR #8687（4 269 行の
 * ワークツリー横断 git ガード）は残り ~110 分で正しく予算停止まで監査したが、その後、手作りの
 * 再検証エージェント 1 体が実際の bash+git で 15 系統の迂回テスト群を再実行して残り時間を
 * すべて使い切った。検証中に壁に達して compose は走らず、E2E で確認された ~20 件の Critical な
 * 迂回が投稿されなかった。20 分は予備時間と同じく保険であって計算ではない。compose +
 * アンカー解決 + 投稿には計測された上限がなく、取りすぎても検証がシャード 1 つ分早く終わる
 * だけで、unverified タグとして開示される。
 */
export const DEFAULT_COMPOSE_FLOOR_SECONDS = 1200;

/** Override for the compose floor, in seconds. （compose 床を上書きする環境変数名。単位は秒。） */
export const COMPOSE_FLOOR_ENV = 'QWEN_REVIEW_DEADLINE_COMPOSE_FLOOR_SECONDS';

/**
 * The admission estimate for a round nothing has measured yet — round 1, or
 * a record dir that lost its stamps. Thirty minutes covers a measured
 * small-PR round (~17 min, #8456) with margin; a large PR's first round may
 * exceed it, but round 1 starts with the most headroom, and every later
 * admission uses the previous round's observed cost instead of this.
 *
 * 日本語
 * まだ何も計測していないラウンド（ラウンド 1、またはスタンプを失った記録ディレクトリ）の
 * 受け入れ見積もり。30 分あれば計測済みの小さな PR のラウンド（~17 分、#8456）を余裕を
 * 持って覆える。大きな PR の初回ラウンドはこれを超え得るが、ラウンド 1 は最も余裕がある
 * 状態で始まり、以降の受け入れはこの値ではなく前ラウンドの観測コストを使う。
 */
export const DEFAULT_ROUND_SECONDS = 1800;

/** Floor for an observed round cost — a quick same-round rebuild is not a round. （観測したラウンドコストの下限。同じラウンドの素早い再ビルドはラウンドとみなさない。） */
const MIN_OBSERVED_ROUND_SECONDS = 600;

// 【補足】ラウンド受け入れのスタンプ。round はラウンド番号（不明なら null）、atMs は受け入れ時刻（エポックミリ秒）。
interface RoundStamp {
  round: number | null;
  atMs: number;
}

// 【補足】プロンプト記録ディレクトリ（promptRecordDir）に置くファイル名。
// STAMPS_FILE はスタンプの配列、STOP_FILE は予算停止マーカー。
const STAMPS_FILE = 'budget-rounds.json';
const STOP_FILE = 'budget-stop.json';

/**
 * Claim the retirement-degradation NOTE's slot for `round`, this run:
 * `true` at most once per round per run, across PROCESSES — Step 3B
 * builds each chunk in its own CLI process, and the claim file's atomic
 * `wx` create is the inter-process exclusion a read-modify-write sidecar
 * does not have (#9272: 24 concurrent builds all claimed one slot, and
 * the JSON tore). One claim file per round, fenced to the run by its
 * mtime against the plan's epoch — a previous run's claim must not
 * silence this run's channel; the stale-claim remove-then-create window
 * can double-print, which is the verbose side and accepted. Every other
 * failure fails toward PRINTING: the note is the diagnostic, and silence
 * is the only wrong answer here (#9206).
 *
 * 日本語
 * この実行で、`round` の退役劣化（retirement-degradation）NOTE を出力する枠を確保する。
 * `true` を返すのは、プロセスをまたいで 1 実行・1 ラウンドにつき最大 1 回。Step 3B は
 * 各チャンクを別々の CLI プロセスでビルドするので、確保ファイルのアトミックな `wx` 作成が
 * プロセス間の排他になる。読み込み→変更→書き込み型の付随ファイルにはこの排他がない
 * （#9272: 24 個の並行ビルドが全員 1 つの枠を確保し、JSON も壊れた）。確保ファイルは
 * ラウンドごとに 1 つで、計画のエポックとの比較によりその実行に限定する — 前回の実行の
 * 確保がこの実行の通知を黙らせてはならない。古い確保の「削除してから作成」の隙間で二重に
 * 出力されることはあるが、それは冗長な側なので許容する。それ以外の失敗はすべて*出力する*
 * 側に倒す。NOTE は診断情報であり、ここで唯一誤っているのは沈黙である（#9206）。
 * 【補足】`flag: 'wx'` は「存在しなければ作成、存在すれば EEXIST で失敗」というアトミックな
 * 作成で、プロセス間の簡易ロックとして使っている。
 */
export function claimRetirementDegradeNote(
  planPath: string,
  round: number | undefined,
): boolean {
  const dir = promptRecordDir(planPath);
  const file = join(dir, `retirement-degrade-note-round-${round ?? 'x'}.json`);
  try {
    mkdirSync(dir, { recursive: true });
  } catch {
    // An uncreatable record dir is not a claim — the note must still
    // print. A recursive mkdir throws EEXIST when the path exists but is
    // NOT a directory, and the create's catch below reads only the `wx`
    // EEXIST as "claimed already"; conflating the two silenced the note
    // on every round of a run whose record path was a regular file
    // (#9272).
    // 作成できない記録ディレクトリは確保ではない — NOTE は出力しなければならない。
    // 再帰的な mkdir は、パスが存在するがディレクトリで*ない*場合に EEXIST を投げる。
    // 一方、下の作成処理の catch は `wx` の EEXIST だけを「確保済み」と読む。両者を
    // 混同した結果、記録パスが通常ファイルだった実行ではすべてのラウンドで NOTE が
    // 黙っていた（#9272）。
    return true;
  }
  // A previous-run claim must be reclaimed. Fence it by SHAPE and by its
  // own `atMs` vs the strict plan epoch (#9272 — file mtimes are not
  // reliable across runners, so the fence reads the claim's CONTENT).
  // `recursive` so a directory occupant clears. A non-file, an
  // unreadable/corrupt claim, and a readable claim older than the epoch
  // are all NOT this run's claim and are removed; the absence case (no
  // occupant) needs no removal.
  // 前回の実行の確保は取り戻さなければならない。*形*と、確保自身の `atMs` を厳密な計画の
  // エポックと比べて区別する（#9272 — ファイルの mtime はランナー間で信頼できないので、
  // 確保の*内容*を読む）。ディレクトリが居座っていても消せるよう `recursive` を付ける。
  // ファイルでないもの、読めない/壊れた確保、エポックより古い読める確保はいずれもこの
  // 実行の確保ではないので削除する。何もない場合は削除不要。
  try {
    const st = statSync(file);
    let stale: boolean;
    if (!st.isFile()) {
      stale = true;
    } else {
      try {
        stale =
          JSON.parse(readFileSync(file, 'utf8')).atMs <
          statSync(planPath).mtimeMs;
      } catch {
        // Corrupt/unreadable content is not a claim — a torn concurrent
        // write would otherwise sit at the path and EEXIST-silence the
        // note forever (#9272).
        // 壊れた/読めない内容は確保ではない。そうしないと並行書き込みで壊れたファイルが
        // パスに居座り、EEXIST で NOTE を永久に黙らせてしまう（#9272）。
        stale = true;
      }
    }
    if (stale) {
      rmSync(file, { force: true, recursive: true });
    }
  } catch {
    // Absent occupant — the create below is the claimant.
    // 何もない — 下の作成処理が確保する側になる。
  }
  try {
    writeFileSync(
      file,
      JSON.stringify({ round: round ?? null, atMs: Date.now() }),
      { flag: 'wx' },
    );
    return true;
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'EEXIST') return true;
    // EEXIST: claimed already this run — but only when the occupant is
    // the claim FILE. A directory or other non-file at the claim path
    // holds no claim, and treating it as one silences the NOTE forever —
    // the only wrong answer here (#9272).
    // EEXIST: この実行ですでに確保済み — ただし居座っているのが確保*ファイル*の場合に限る。
    // 確保パスにあるディレクトリやその他のファイルでないものは確保ではなく、それを確保と
    // みなすと NOTE を永久に黙らせる — ここで唯一の誤りである（#9272）。
    try {
      return !statSync(file).isFile();
    } catch {
      return true;
    }
  }
}

// The run-epoch fence is shared with every other per-run artifact (the
// prompt records, the transcripts, the session ledger) — one definition in
// `prompt-record.ts`, so a change to it cannot apply to some readers and not
// others. The stamps and the stop marker key on the plan path, which is
// stable per PR; its mtime dates the run.
//
// 日本語
// 実行エポックによる区切りは、他のすべての実行単位の成果物（プロンプト記録、トランスクリプト、
// セッション台帳）と共通で、定義は `prompt-record.ts` の 1 か所にある。変更が一部の読み手にだけ
// 適用されることはない。スタンプと停止マーカーは PR ごとに安定した計画パスをキーにし、その
// mtime が実行の日時を表す。

/**
 * The admission stamps written so far THIS RUN, oldest first. Unreadable →
 * empty; a stamp older than the plan's own capture belonged to a previous
 * run of the same PR and is dropped (see `runEpochMs`).
 *
 * 日本語
 * *この実行で*これまでに書かれた受け入れスタンプ（古い順）。読めなければ空。計画自身の
 * 取得より古いスタンプは同じ PR の前回の実行のものなので捨てる（`runEpochMs` を参照）。
 * 【補足】`(e): e is RoundStamp =>` は型ガード（type guard）で、filter の結果の型を
 * RoundStamp[] に絞り込む。Java にはない、TypeScript 独自の構文。
 */
export function readRoundStamps(planPath: string): RoundStamp[] {
  try {
    const raw = readFileSync(
      join(promptRecordDir(planPath), STAMPS_FILE),
      'utf8',
    );
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    const epoch = runEpochMs(planPath);
    return parsed.filter(
      (e): e is RoundStamp =>
        typeof e === 'object' &&
        e !== null &&
        typeof (e as RoundStamp).atMs === 'number' &&
        (e as RoundStamp).atMs >= epoch,
    );
  } catch {
    return [];
  }
}

/**
 * Record an admission. One stamp per round PER ATTEMPT: a per-chunk rebuild
 * of a round already admitted must not shrink the observed cost of the
 * round before it, while a dead attempt's stamp for the round (kept across
 * a round-cap resume) must not hide this attempt's admission of it.
 * Write errors are swallowed for the same reason `recordPrompt` swallows
 * them — a read-only tmp dir must not stop a review being built.
 *
 * 日本語
 * 受け入れを記録する。スタンプはラウンドごと・*試行ごと*に 1 つ。すでに受け入れたラウンドの
 * チャンク単位の再ビルドで、その前のラウンドの観測コストを縮めてはならない。一方、死んだ
 * 試行のそのラウンドのスタンプ（ラウンド上限での再開をまたいで残る）が、この試行での同じ
 * ラウンドの受け入れを隠してもならない。書き込みエラーは `recordPrompt` と同じ理由で握り
 * つぶす — 読み取り専用の tmp ディレクトリがレビューのビルドを止めてはならない。
 */
export function stampRound(
  planPath: string,
  round: number | undefined,
  nowMs: number = Date.now(),
  env: NodeJS.ProcessEnv = {},
): void {
  try {
    const stamps = readRoundStamps(planPath);
    // One per round PER ATTEMPT: a dead attempt's stamp for this round (kept
    // across a round-cap resume) must not stop this attempt's admission of
    // the same round from being measured — the pricers read only this
    // attempt's stamps, and an unmeasured round prices at the constant.
    // ラウンドごと・*試行ごと*に 1 つ: 死んだ試行のこのラウンドのスタンプ（ラウンド上限での
    // 再開をまたいで残る）で、この試行の同じラウンドの受け入れが計測されなくなっては困る。
    // 値付けはこの試行のスタンプだけを読み、計測されていないラウンドは定数で値付けされる。
    if (
      round !== undefined &&
      attemptStamps(planPath, env).some((s) => s.round === round)
    ) {
      return;
    }
    stamps.push({ round: round ?? null, atMs: nowMs });
    const dir = promptRecordDir(planPath);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, STAMPS_FILE), JSON.stringify(stamps));
  } catch {
    // Informational bookkeeping; the gate falls back to its constant.
    // 情報としての記録にすぎない。失敗してもゲートは定数にフォールバックする。
  }
}

/**
 * The costliest of `stamps`' admission-to-admission spans — each span ends
 * at the next stamp, the last at `endMs` — floored at the observation
 * floor; `null` when there are no stamps.
 *
 * 日本語
 * `stamps` の受け入れ間の区間のうち最もコストの高いもの（秒）。各区間は次のスタンプで、
 * 最後の区間は `endMs` で終わる。観測の下限で底上げする。スタンプがなければ `null`。
 */
function costliestSpanSeconds(
  stamps: RoundStamp[],
  endMs: number,
): number | null {
  if (stamps.length === 0) return null;
  let maxSeconds = 0;
  for (let i = 0; i < stamps.length; i++) {
    const end = i + 1 < stamps.length ? stamps[i + 1].atMs : endMs;
    maxSeconds = Math.max(
      maxSeconds,
      Math.round((end - stamps[i].atMs) / 1000),
    );
  }
  return Math.max(MIN_OBSERVED_ROUND_SECONDS, maxSeconds);
}

/**
 * What the round about to be admitted is expected to cost, in seconds: the
 * COSTLIEST round the run has measured (admission-to-admission — its audit
 * fan-out and the orchestration around it; under the pipelined loop a
 * round's verification overlaps the NEXT round instead of sitting between
 * admissions, so it is not in this measure, and the terminal round's
 * verification is exactly what the deadline's reserve covers) when a stamp
 * exists, else the conservative constant. The costliest, not the newest:
 * the reserve is the terminal round's only cover, and the run's own worst
 * span is the evidence of what a round can cost — a newest-only estimate
 * nets a mid-loop repair relaunch away the round after it lands, in
 * exactly the runs that end near the boundary. A stamp of the SAME round
 * is ignored — that is a rebuild, and measuring it would report a round
 * as cheap because its prompts were built twice quickly.
 *
 * 日本語
 * これから受け入れるラウンドの予想コスト（秒）。スタンプがあれば、その実行で計測した
 * *最もコストの高い*ラウンド（受け入れから次の受け入れまで — 監査のファンアウトとその
 * 周辺のオーケストレーション。パイプライン化したループではラウンドの検証は受け入れの間に
 * 挟まらず*次の*ラウンドと重なるのでこの計測には含まれず、最終ラウンドの検証はまさに
 * 締め切りの予備時間が守る）。スタンプがなければ保守的な定数。最新ではなく最高値を使う。
 * 予備時間は最終ラウンドの唯一の守りであり、その実行自身の最悪の区間こそがラウンドの
 * コストの証拠である。最新値だけの見積もりでは、ループ途中の修復再起動のコストが次の
 * ラウンドで消えてしまい、それはまさに境界近くで終わる実行で起きる。*同じ*ラウンドの
 * スタンプは無視する — それは再ビルドであり、計測すると「プロンプトを素早く 2 回作った」
 * ことでラウンドが安いと報告してしまう。
 */
export function expectedRoundSeconds(
  planPath: string,
  round: number | undefined,
  nowMs: number = Date.now(),
  env: NodeJS.ProcessEnv = {},
): number {
  const stamps = attemptStamps(planPath, env).filter(
    (s) => round === undefined || s.round !== round,
  );
  return costliestSpanSeconds(stamps, nowMs) ?? DEFAULT_ROUND_SECONDS;
}

/**
 * The stamps that price THIS attempt's rounds: those at or after the
 * attempt's start. A `--resume` from a new session keeps the stamps when a
 * round-cap marker stands (they are the CLI's own record that the rounds
 * were admitted, and `--chunk` rebuilds read them), but the span from the
 * dead attempt's last admission to now crosses the death gap and would
 * price a round at hours — refusing a rebuild on a wall the resume has
 * just renewed. The wall restarts from the session's ledger entry; so does
 * the pricing. Without an entry (the first attempt, or a same-session
 * resume, whose pause the docs charge to the wall) every stamp counts.
 *
 * 日本語
 * *この試行の*ラウンドを値付けするスタンプ: 試行の開始時刻以降のもの。ラウンド上限の
 * マーカーがある場合、新しいセッションからの `--resume` はスタンプを残す（ラウンドを
 * 受け入れたという CLI 自身の記録であり、`--chunk` の再ビルドが読む）。しかし死んだ試行の
 * 最後の受け入れから現在までの区間は停止期間をまたぐので、ラウンドを数時間と値付けして
 * しまい、再開で更新したばかりの壁時計の下で再ビルドを拒否してしまう。壁時計はセッションの
 * 台帳エントリから再スタートし、値付けも同様にする。エントリがなければ（初回の試行、または
 * 同一セッションでの再開 — その一時停止は文書上、壁時計に計上される）すべてのスタンプを数える。
 */
function attemptStamps(planPath: string, env: NodeJS.ProcessEnv): RoundStamp[] {
  const stamps = readRoundStamps(planPath);
  const session = currentSessionEntry(planPath, env);
  if (session === null) return stamps;
  const start = Math.round(session.atMs);
  return stamps.filter((s) => s.atMs >= start);
}

/**
 * What the ADMISSION itself commits, in seconds — `expectedRoundSeconds`,
 * except when the round being admitted launches while its predecessor is
 * still in flight: the convergence pair's second member, built in the same
 * response as the first. The predecessor's stamp is fresher than the
 * observation floor — nothing has measured the round yet, and no elapsed
 * time has paid for it — so the admission must cover BOTH members' wall,
 * not just its own. That wall is the pair's two fan-outs sharing the
 * tool-concurrency pool: ceil(2C/N) waves against one round's ceil(C/N),
 * for C auditors on a pool of N, and the first never exceeds twice the
 * second — so the price is the single-round estimate scaled by exactly
 * those waves: one round's price when the pool holds both members at once
 * (the 3A shape, and a 3B pair whose chunks fit), more as the pool
 * serializes them, and never beyond the two-round bound whatever the pool.
 * Pricing the second member off the just-written first stamp instead — a
 * seconds-old span clamped to the floor — committed the pair at one
 * round's price for up to two rounds' wall, and near the deadline the
 * pair consumed the reserve and hit the outer timeout before posting.
 *
 * The price deliberately covers the pair's AUDITOR fan-outs only: the pair
 * launches in the same response as the Step 4 verifier shards, which share
 * the same pool waves, and if they stretch the batch past the priced waves
 * the extra wall is bounded by the verifier batch's own wave count — one
 * wave for any normal finding set — which the reserve the gate holds ahead
 * of every admission is there to carry.
 *
 * One ledger shape the price does not correct: the pair stamps rounds 1
 * and 2 seconds apart, so after the pair returns, the span from round 2's
 * stamp to the next admission covers the pair's whole wall, and every solo
 * round after it prices at up to twice its true cost. Accepted
 * conservatism: an over-priced gate refuses a round near the deadline that
 * would have fit — a capped verdict that still posts — never the
 * killed-before-compose shape the gate exists to prevent.
 *
 * 日本語
 * *受け入れ*そのものが確約する時間（秒）— 基本は `expectedRoundSeconds` だが、受け入れる
 * ラウンドが前のラウンドの実行中に起動する場合は例外である。それは収束ペア（convergence
 * pair）の 2 番目で、1 番目と同じ応答の中でビルドされる。前のラウンドのスタンプは観測の
 * 下限より新しく、まだ何もそのラウンドを計測しておらず、経過時間も支払っていない。だから
 * 受け入れは自分の分だけでなく*両方*の壁時計を覆わなければならない。その壁時計は、2 つの
 * ファンアウトがツールの並列プールを共有する時間である。プールの大きさ N で監査役が C 体なら
 * ceil(2C/N) 波に対して 1 ラウンドは ceil(C/N) 波で、前者は後者の 2 倍を超えない。そこで
 * 価格は単一ラウンドの見積もりをちょうどその波数の比で拡大したものになる。プールが両方を
 * 同時に収められるなら（3A の形や、チャンクが収まる 3B のペア）1 ラウンド分、プールが
 * 直列化するほど増え、プールがどうであれ 2 ラウンド分を超えない。以前は 2 番目を書いた
 * ばかりの 1 番目のスタンプから値付けしており — 数秒の区間が下限に丸められ — 最大 2 ラウンド
 * 分の壁時計に 1 ラウンド分の価格しか確約せず、締め切り近くではペアが予備時間を食い尽くし、
 * 投稿前に外側のタイムアウトに達していた。
 *
 * 価格はあえてペアの*監査役*ファンアウトだけを覆う。ペアは Step 4 の検証シャードと同じ応答で
 * 起動し、同じプールの波を共有する。それによってバッチが値付けした波数を超えて伸びても、
 * 余分な壁時計は検証バッチ自身の波数 — 普通の指摘数なら 1 波 — で上限があり、ゲートがすべての
 * 受け入れの前に確保する予備時間がそれを担う。
 *
 * 価格が補正しない台帳の形が 1 つある。ペアはラウンド 1 と 2 を数秒差でスタンプするので、
 * ペアが戻った後、ラウンド 2 のスタンプから次の受け入れまでの区間がペアの壁時計全体を覆い、
 * その後の単独ラウンドはすべて真のコストの最大 2 倍で値付けされる。これは許容する保守性
 * である。高すぎる値付けのゲートは締め切り近くで本来収まったラウンドを拒否するだけで —
 * 頭打ちの判定でも投稿はされる — ゲートが防ぐべき「compose 前に強制終了」の形にはならない。
 * 【補足】計算例: プール N=4、監査役 C=3 なら pairWaves=ceil(6/4)=2、roundWaves=ceil(3/4)=1 で
 * 価格は単一ラウンドの 2 倍。C=2 なら pairWaves=1、roundWaves=1 で 1 倍。
 */
export function expectedAdmissionSeconds(
  planPath: string,
  round: number | undefined,
  fanOutWidth: number,
  env: NodeJS.ProcessEnv,
  nowMs: number = Date.now(),
): number {
  const stamps = attemptStamps(planPath, env).filter(
    (s) => round === undefined || s.round !== round,
  );
  const last = stamps.length > 0 ? stamps[stamps.length - 1] : undefined;
  const predecessorInFlight =
    last !== undefined && nowMs - last.atMs < MIN_OBSERVED_ROUND_SECONDS * 1000;
  if (!predecessorInFlight) {
    return expectedRoundSeconds(planPath, round, nowMs, env);
  }
  const single =
    costliestSpanSeconds(stamps.slice(0, -1), last.atMs) ??
    DEFAULT_ROUND_SECONDS;
  const pool = resolveReviewWorkflowConcurrency(env);
  const width = Math.max(1, Math.floor(fanOutWidth));
  const pairWaves = Math.ceil((2 * width) / pool);
  const roundWaves = Math.ceil(width / pool);
  return Math.ceil((single * pairWaves) / roundWaves);
}

/**
 * The least a build the caller cannot name the round of could be priced
 * at. `compose-review` waives a FIX that says `--round <k>` when the gate
 * would refuse it, but k is the orchestrator's to fill in, and the estimate
 * turns on it: `--round k` excludes round k's own stamps (a same-round
 * rebuild's admission is no predecessor), which can raise the price
 * (merging two spans), lower it (dropping the only measured span, or the
 * in-flight state a narrow pool doubles) or leave it at the constant. No
 * shortcut orders these — the stamps are in write order, a repair round
 * appends a small round number after larger ones, and round-less stamps
 * are priced but never named — so every k is priced: each stamped round,
 * and "no exclusion" for every k without a stamp. The least is what the
 * waiver may assume: it then fires only when the gate would refuse the
 * rebuild whichever round it names, erring toward keeping the FIX.
 *
 * 日本語
 * 呼び出し側がラウンドを特定できないビルドについて、あり得る最小の値付け。`compose-review` は
 * ゲートが拒否しそうなとき `--round <k>` と書かれた FIX を免除するが、k を埋めるのは
 * オーケストレーターで、見積もりは k に左右される。`--round k` はラウンド k 自身のスタンプを
 * 除外する（同一ラウンドの再ビルドの受け入れは前任ではない）ので、価格が上がる（2 区間が
 * 結合）ことも、下がる（唯一の計測区間や、狭いプールが倍にする実行中状態が消える）ことも、
 * 定数のままのこともある。これらを順序付ける近道はない — スタンプは書き込み順で、修復ラウンドは
 * 大きい番号の後に小さいラウンド番号を追記し、ラウンド番号のないスタンプは値付けされるが
 * 名指しされない — ので、すべての k を値付けする。スタンプのある各ラウンドと、スタンプの
 * ない k すべてに相当する「除外なし」である。免除が前提にしてよいのはその最小値で、それにより
 * 免除は、どのラウンドを名指ししてもゲートが再ビルドを拒否する場合にだけ発動し、FIX を
 * 残す側に倒れる。
 */
export function cheapestRebuildAdmissionSeconds(
  planPath: string,
  fanOutWidth: number,
  env: NodeJS.ProcessEnv,
  nowMs: number = Date.now(),
): number {
  const candidates = new Set<number | undefined>([undefined]);
  for (const s of attemptStamps(planPath, env)) {
    if (s.round !== null) candidates.add(s.round);
  }
  let least = Number.POSITIVE_INFINITY;
  for (const round of candidates) {
    least = Math.min(
      least,
      expectedAdmissionSeconds(planPath, round, fanOutWidth, env, nowMs),
    );
  }
  return least;
}

// 【補足】ラウンドの受け入れを拒否したときの内訳。reverseAuditBudgetExhausted() が返し、
// 停止マーカーや stderr のメッセージに使われる。
export interface BudgetExhausted {
  /** Whole seconds until the deadline; can be negative when already past. （締め切りまでの残り秒数（整数）。すでに過ぎていれば負になり得る。） */
  remainingSeconds: number;
  /** The tail reserve the remaining time failed to clear. （残り時間が満たせなかった末尾の予備時間。） */
  reserveSeconds: number;
  /** The admission estimate for the refused round itself. （拒否したラウンド自体の受け入れ見積もり。） */
  expectedRoundSeconds: number;
}

/** What `--deadline` parsed to: minutes as seconds, no wall, or the tier's. （`--deadline` の解析結果: 分を秒に換算した値、壁時計なし、または段階の既定値。） */
// 【補足】オブジェクト型と文字列リテラル型のユニオン型。`typeof x === 'string'` や
// `x === 'none'` で分岐すると TypeScript が残りの型を自動で絞り込む（narrowing）。
export type DeadlineOption = { seconds: number } | 'none' | 'default';

/**
 * Parse the `--deadline` option: a whole, positive number of minutes, or
 * `none`; omitted means the tier's default. Anything else is a usage error
 * — a wall that silently became the default because a value did not parse
 * is a wall the operator does not know they have.
 *
 * 日本語
 * `--deadline` オプションを解析する: 正の整数の分、または `none`。省略時は段階の既定値。
 * それ以外は使い方の誤り（usage error）とする — 値が解析できなかったせいで黙って既定値に
 * なった壁時計は、運用者が持っていると知らない壁時計である。
 */
export function parseDeadlineOption(
  raw: unknown,
  env: NodeJS.ProcessEnv = {},
): DeadlineOption {
  if (raw === undefined) return 'default';
  // Echo the value back bounded: a 310-digit "number" — or the array a
  // repeated flag arrives as — is a usage error, not a message to
  // reproduce in full. A string is counted in code points, so the count
  // is what the operator typed.
  // 値は長さを制限して表示し返す。310 桁の「数値」— あるいはフラグを繰り返したときに届く
  // 配列 — は使い方の誤りであって、全文を再現すべきメッセージではない。文字列はコード
  // ポイント単位で数えるので、件数は運用者が入力した文字数になる。
  const shown = (() => {
    if (typeof raw === 'string') {
      const points = Array.from(raw);
      return points.length > 40
        ? `${JSON.stringify(points.slice(0, 40).join(''))}… (${points.length} characters)`
        : JSON.stringify(raw);
    }
    let serialized: string;
    try {
      serialized = String(JSON.stringify(raw));
    } catch {
      try {
        serialized = String(raw);
      } catch {
        serialized = Object.prototype.toString.call(raw);
      }
    }
    const points = Array.from(serialized);
    return points.length > 40 ? `${points.slice(0, 40).join('')}…` : serialized;
  })();
  const usage = () =>
    new TypeError(
      `--deadline must be a whole number of minutes or \`none\`, got ${shown}`,
    );
  // yargs hands `--no-deadline` over as `false`: a usage error, not a crash
  // on `.trim`. A blank value is one too — `--deadline "$UNSET"` in a script
  // must not quietly take the default it was trying to override.
  // yargs は `--no-deadline` を `false` として渡す。`.trim` でクラッシュするのではなく
  // 使い方の誤りにする。空の値も同様 — スクリプト内の `--deadline "$UNSET"` が、上書き
  // しようとした既定値を黙って採用してはならない。
  if (typeof raw !== 'string') throw usage();
  const text = raw.trim();
  if (text === '') throw usage();
  if (text.toLowerCase() === 'none') return 'none';
  // Digits only, and a SAFE integer: a 310-digit "number" parses to
  // Infinity, which would record as JSON `null` (no wall) after the capture
  // had already priced the tier as explicitly clocked.
  // 数字のみで、かつ*安全な*整数であること。310 桁の「数値」は Infinity に解析され、
  // 取得処理がすでにその段階を明示的な時計ありとして値付けした後で、JSON の `null`
  // （壁時計なし）として記録されてしまう。
  const minutes = /^\d+$/.test(text) ? Number(text) : Number.NaN;
  if (!Number.isSafeInteger(minutes) || minutes <= 0) throw usage();
  const seconds = minutes * 60;
  // A wall that provably cannot hold a convergence is refused here, not
  // discovered after the capture has spent the fan-out: the loop's shortest
  // finish is two consecutive dry rounds, and the gate admits a round only
  // while the round's estimate plus the reserve still remain — STRICTLY
  // more than the sum, since the wall is spent from the moment of capture.
  // The RULING is priced from the default reserve rule, so it is the same
  // in every shell; `env` reaches only the message, whose "shortest wall"
  // figure must be one `validateDeadlineFlag` accepts under THIS shell.
  // 収束を収められないことが証明できる壁時計は、取得処理がファンアウトを使った後で
  // 発覚させるのではなく、ここで拒否する。ループの最短の終わり方は何も見つからない
  // ラウンドが 2 回連続することで、ゲートはラウンドの見積もりと予備時間がまだ残っている
  // 間だけラウンドを受け入れる — 壁時計は取得の瞬間から消費されるので、合計より*厳密に*
  // 多く必要である。*判定*は既定の予備時間規則で値付けするので、どのシェルでも同じになる。
  // `env` が影響するのはメッセージだけで、その「最短の壁時計」の数値は*この*シェルで
  // `validateDeadlineFlag` が受け入れるものでなければならない。
  const floor = minimumDeadlineSeconds(seconds);
  if (seconds <= floor) {
    throw new TypeError(deadlineTooShort(minutes, floor, 'default', env));
  }
  return { seconds };
}

/**
 * The capture-time validation of `--deadline`, both bars in one place: the
 * grammar and the env-free convergence floor (`parseDeadlineOption`), then
 * — unless `shellPriced` is false — the same floor priced the way the GATE
 * will price this wall in the shell at hand: the `RESERVE_ENV` override
 * when set, else the plan's reserve floored at the effective compose floor
 * (`effectiveMinimumDeadlineSeconds`, the expression
 * `reverseAuditBudgetExhausted` evaluates). The shell bar is skipped when
 * the environment exports an epoch: the flag is inert at every gate while
 * that epoch stands, and the shell a later env-less continuation runs in is
 * not this one — a wall recorded that way can be refused at round 1 there
 * if THAT shell raises the reserve or the floor. Pure given `env`, so the
 * capture commands run it up front, before any fetch, lease or planning
 * work, and `captureDeadline` runs it again at the plan write. A
 * `fetch-pr --resume` passes `shellPriced: false` up front: the flag is
 * ignored on a resumed plan, so only the grammar and the default rule are
 * owed there; a resume that falls through to a fresh capture meets the
 * shell bar the moment the fallthrough is ruled, before the stale worktree
 * is destroyed.
 *
 * 日本語
 * 取得時の `--deadline` 検証で、2 つの基準を 1 か所にまとめたもの。まず文法と環境に依存しない
 * 収束の下限（`parseDeadlineOption`）。次に — `shellPriced` が false でない限り — 同じ下限を、
 * 現在のシェルで*ゲート*がこの壁時計を値付けするのと同じ方法で値付けする: `RESERVE_ENV` の
 * 上書きがあればそれ、なければ計画の予備時間を実効的な compose 床で底上げしたもの
 * （`effectiveMinimumDeadlineSeconds`、`reverseAuditBudgetExhausted` が評価する式）。環境が
 * エポックをエクスポートしている場合はシェルの基準を飛ばす。そのエポックがある間、フラグは
 * どのゲートでも効かず、後で環境変数なしに続行するシェルはこのシェルではない — そこで*その*
 * シェルが予備時間や床を引き上げると、そうして記録した壁時計はラウンド 1 で拒否され得る。
 * `env` が与えられれば純粋関数なので、取得コマンドはフェッチ・リース・計画作業の前にこれを
 * 実行し、`captureDeadline` は計画を書く時点で再度実行する。`fetch-pr --resume` は最初に
 * `shellPriced: false` を渡す。再開した計画ではフラグは無視されるので、そこで必要なのは
 * 文法と既定の規則だけである。再開が新規取得に切り替わる場合は、その切り替えが決まった
 * 時点で、古いワークツリーを破棄する前にシェルの基準を満たす必要がある。
 */
export function validateDeadlineFlag(
  env: NodeJS.ProcessEnv,
  raw: unknown,
  opts: { shellPriced?: boolean } = {},
): DeadlineOption {
  // With the shell bar off, the message's "shortest wall" figure must be
  // the default rule's too — the bars the caller is actually held to.
  // シェルの基準が無効なら、メッセージの「最短の壁時計」の数値も既定の規則のもので
  // なければならない — 呼び出し側が実際に課される基準に合わせる。
  const option = parseDeadlineOption(
    raw,
    opts.shellPriced === false ? {} : env,
  );
  if (option === 'none' || option === 'default') return option;
  if (opts.shellPriced === false) return option;
  if (readEnvDeadlineSeconds(env) !== null) return option;
  const floor = effectiveMinimumDeadlineSeconds(env, option.seconds);
  if (option.seconds <= floor) {
    throw new TypeError(
      deadlineTooShort(option.seconds / 60, floor, 'shell', env),
    );
  }
  return option;
}

/** Minutes for a message, floored to one decimal so sums never overshoot. （メッセージ用の分表記。合計が実際を超えないよう小数 1 桁に切り捨てる。） */
export function minutesText(seconds: number): string {
  const tenths = Math.floor(seconds / 6);
  return tenths % 10 === 0 ? String(tenths / 10) : (tenths / 10).toFixed(1);
}

/** `minutesText` with its noun: "1 minute", "1.5 minutes", "80 minutes". （`minutesText` に名詞を付けたもの。単数・複数を出し分ける。） */
export function minutesPhrase(seconds: number): string {
  const n = minutesText(seconds);
  return `${n} minute${n === '1' ? '' : 's'}`;
}

/**
 * How much of the wall is left, or how long ago it ran out — one phrase
 * for every stderr line that says it (the withheld-FIX notes, the resume
 * note), so the boundary reads the same everywhere: under a minute is
 * "under a minute", not "0 minutes", and the first minute past the wall is
 * "just ran out".
 *
 * 日本語
 * 壁時計がどれだけ残っているか、またはどれだけ前に尽きたかを表す句。それを述べる stderr の
 * すべての行（保留した FIX の注記、再開の注記）で共通に使い、境界の表現をそろえる。
 * 1 分未満は "0 minutes" でなく "under a minute"、壁時計を過ぎた最初の 1 分は "just ran out"。
 */
export function wallLeftText(remainingSeconds: number): string {
  if (remainingSeconds >= 60) {
    return `${minutesPhrase(remainingSeconds)} of the wall left`;
  }
  if (remainingSeconds > 0) return 'under a minute of the wall left';
  if (remainingSeconds > -60) return 'the wall just ran out';
  return `the wall ran out ${minutesPhrase(-remainingSeconds)} ago`;
}

/**
 * The refusal for a wall that cannot hold a convergence, from whichever bar
 * refused it: the default rule, or this shell's pricing. Two numbers, both
 * true: what THIS wall would need under that bar (its own reserve grows
 * with it, so that figure is not an instruction) and the shortest wall
 * `validateDeadlineFlag` admits under BOTH bars in `env` — the number to
 * reach for, or the statement that no wall under a day can, when an
 * override has put every wall out of reach.
 *
 * 日本語
 * 収束を収められない壁時計に対する拒否メッセージ。拒否した基準（既定の規則か、このシェルの
 * 値付けか）ごとに作る。数値は 2 つで、どちらも正しい。1 つは*この*壁時計がその基準の下で
 * 必要とする量（予備時間が壁時計とともに増えるので、この数値は指示ではない）。もう 1 つは
 * `env` の下で `validateDeadlineFlag` が*両方の*基準で受け入れる最短の壁時計 — 目指すべき
 * 数値、または上書きによりどの壁時計も届かない場合は「1 日未満では不可能」という記述。
 */
function deadlineTooShort(
  minutes: number,
  floor: number,
  bar: 'default' | 'shell',
  env: NodeJS.ProcessEnv,
): string {
  const reserve = floor - 2 * DEFAULT_ROUND_SECONDS;
  const shortest = shortestDeadlineMinutes(env);
  // The "need more than N" figure is this wall's own; it moves with the
  // wall only where the reserve does — a third of the wall — not in the
  // floor band nor under a flat `RESERVE_ENV` override, so say so only
  // when it is true.
  // 「N 分より多く必要」という数値はこの壁時計自身のもの。壁時計に応じて動くのは予備時間が
  // 動く範囲 — 壁時計の 3 分の 1 — だけで、床の帯域や一定値の `RESERVE_ENV` 上書きの下では
  // 動かない。だから正しい場合にだけそう述べる。
  const reserveFor = (wallSeconds: number): number =>
    bar === 'default'
      ? planReserveSeconds(wallSeconds)
      : readNonNegativeSeconds(
          env,
          RESERVE_ENV,
          planReserveSeconds(wallSeconds, env),
        );
  const grows = reserveFor(minutes * 60 + 60) > reserveFor(minutes * 60);
  return (
    `--deadline ${minutes} cannot hold a convergence: two rounds at the ` +
    `${DEFAULT_ROUND_SECONDS / 60}-minute estimate plus the ` +
    `${minutesText(reserve)}-minute reserve this wall would keep ` +
    (bar === 'default'
      ? 'under the default rule '
      : "under this shell's reserve / compose-floor overrides ") +
    `need more than ${Math.floor(floor / 60)} minutes` +
    (grows ? ' (a longer wall keeps a larger reserve)' : '') +
    '; ' +
    (shortest === null
      ? "no wall under 24 hours can hold one under this shell's reserve / " +
        'compose-floor overrides'
      : `the shortest wall that can hold one here is ${shortest} minutes`) +
    ` — and the fan-out before round 1 spends any wall too`
  );
}

/**
 * The shortest `--deadline` that `validateDeadlineFlag` admits under `env`,
 * in whole minutes — BOTH bars: the default rule always, and the shell's
 * pricing unless an epoch makes the flag inert. The reserve a wall implies
 * grows with the wall, so this is a fixed point, found by scanning rather
 * than solved, so it follows the pricing instead of a constant that can
 * drift. 91 under the default rule; `null` when no wall under a day
 * qualifies (a reserve override near or past the scan's end).
 *
 * 日本語
 * `env` の下で `validateDeadlineFlag` が受け入れる最短の `--deadline`（整数の分）。*両方*の
 * 基準を満たすもの: 既定の規則は常に、シェルの値付けはエポックでフラグが無効になっていない
 * 限り。壁時計が示す予備時間は壁時計とともに増えるので、これは不動点（fixed point）であり、
 * 方程式を解くのではなく走査で見つける。そうすることで、ずれ得る定数ではなく値付けそのものに
 * 追従する。既定の規則では 91。1 日未満の壁時計がどれも該当しない（予備時間の上書きが走査の
 * 終端付近かそれ以上）場合は `null`。
 */
export function shortestDeadlineMinutes(
  env: NodeJS.ProcessEnv = {},
): number | null {
  const shellBar = readEnvDeadlineSeconds(env) === null;
  for (let m = 1; m <= 24 * 60; m++) {
    const s = m * 60;
    if (s <= minimumDeadlineSeconds(s)) continue;
    if (shellBar && s <= effectiveMinimumDeadlineSeconds(env, s)) continue;
    return m;
  }
  return null;
}

/**
 * `minimumDeadlineSeconds` priced the way the GATE will price this wall in
 * the shell at hand: the `RESERVE_ENV` override when set, else the plan's
 * reserve floored at the effective compose floor — the same expression
 * `reverseAuditBudgetExhausted` evaluates for its reserve. What
 * `validateDeadlineFlag` refuses on, so a wall this shell's pricing cannot
 * hold a convergence under is not recorded. (Not "the gate refuses at zero
 * elapsed": the gate needs one round plus the reserve; the bar is two.)
 *
 * 日本語
 * `minimumDeadlineSeconds` を、現在のシェルで*ゲート*がこの壁時計を値付けするのと同じ方法で
 * 値付けしたもの: `RESERVE_ENV` の上書きがあればそれ、なければ計画の予備時間を実効的な
 * compose 床で底上げしたもの — `reverseAuditBudgetExhausted` が予備時間として評価するのと
 * 同じ式。`validateDeadlineFlag` はこれを基準に拒否するので、このシェルの値付けで収束を
 * 収められない壁時計は記録されない。（「経過 0 でゲートが拒否する」という意味ではない。
 * ゲートが必要とするのは 1 ラウンドと予備時間で、この基準は 2 ラウンド分である。）
 */
export function effectiveMinimumDeadlineSeconds(
  env: NodeJS.ProcessEnv,
  wallSeconds: number,
): number {
  return (
    readNonNegativeSeconds(
      env,
      RESERVE_ENV,
      planReserveSeconds(wallSeconds, env),
    ) +
    2 * DEFAULT_ROUND_SECONDS
  );
}

/**
 * The wall a `--deadline` must strictly exceed under the DEFAULT pricing:
 * two rounds at the round estimate (a convergence needs two consecutive dry
 * rounds, and the convergence pair's second member can be priced at both)
 * plus the reserve the wall implies. Deliberately env-free — see
 * `parseDeadlineOption`. Not a promise of admission: the fan-out and
 * verification before round 1 spend the wall as well, and the gate prices
 * rounds from what it measures.
 *
 * 日本語
 * *既定の*値付けの下で `--deadline` が厳密に超えなければならない壁時計: ラウンド見積もりで
 * 2 ラウンド分（収束には何も見つからないラウンドが 2 回連続必要で、収束ペアの 2 番目は
 * 両方の分で値付けされ得る）に、壁時計が示す予備時間を足したもの。意図的に環境に依存しない
 * — `parseDeadlineOption` を参照。受け入れの約束ではない。ラウンド 1 の前のファンアウトと
 * 検証も壁時計を消費し、ゲートは計測した値でラウンドを値付けする。
 * 【補足】既定値の例: 壁時計 91 分なら予備時間 max(1200, min(4800, 1820)) = 1820 秒、
 * 下限は 1820 + 3600 = 5420 秒（約 90.3 分）で、91 分（5460 秒）はこれを超える。
 */
export function minimumDeadlineSeconds(wallSeconds: number): number {
  return planReserveSeconds(wallSeconds) + 2 * DEFAULT_ROUND_SECONDS;
}

/** The plan fields a capture writes for its wall — empty for `none`. （取得処理が壁時計について計画に書くフィールド。`none` なら空。） */
// 【補足】`Record<string, never>` は「プロパティを 1 つも持たないオブジェクト」を表す型。
export type PlanDeadlineFields =
  | { deadlineSeconds: number; deadlineSource: 'flag' | 'default' }
  | Record<string, never>;

/**
 * What a capture command records about the wall, in one place for the three
 * commands that write a plan: the fields to spread into the report, and
 * whether this run has an EXPLICIT clock for the round tier's purposes
 * (`hasReviewDeadline`, which the tier reads at capture time BEFORE the plan
 * exists — this is the same answer computed from the same inputs).
 *
 * A default wall is written even when the environment carries a deadline:
 * the environment's wins at read time, but a plan that outlives its
 * environment (a `--resume` in a shell that no longer exports it) still has
 * a bound to fall back on.
 *
 * 日本語
 * 取得コマンドが壁時計について記録する内容。計画を書く 3 つのコマンド（fetch-pr.ts、
 * capture-local.ts、plan-diff.ts）のために 1 か所にまとめている: レポートに展開する
 * フィールドと、ラウンド段階の判断上この実行に*明示的な*時計があるかどうか
 * （`hasReviewDeadline` — 段階は計画が存在する*前*の取得時点でこれを読む。ここでは同じ入力から
 * 同じ答えを計算する）。
 *
 * 環境が締め切りを持っていても既定の壁時計は書く。読み取り時には環境の値が優先されるが、
 * 環境より長く生き残った計画（それをもうエクスポートしないシェルでの `--resume`）にも
 * フォールバックできる上限が残る。
 */
export function captureDeadline(
  env: NodeJS.ProcessEnv,
  raw: string | undefined,
  size: DiffSize,
): { fields: PlanDeadlineFields; explicit: boolean } {
  const option = validateDeadlineFlag(env, raw);
  const envExplicit = readEnvDeadlineSeconds(env) !== null;
  if (option === 'none') return { fields: {}, explicit: envExplicit };
  if (option === 'default') {
    return {
      fields: {
        deadlineSeconds: DEFAULT_DEADLINE_SECONDS[sizeTier(size)],
        deadlineSource: 'default',
      },
      explicit: envExplicit,
    };
  }
  // Both bars already ruled inside `validateDeadlineFlag`.
  // 両方の基準は `validateDeadlineFlag` の中ですでに判定済み。
  return {
    fields: { deadlineSeconds: option.seconds, deadlineSource: 'flag' },
    explicit: true,
  };
}

/**
 * What a `--resume` inherits: the plan's recorded wall, dated from THIS
 * session's first attempt (the ledger entry, else the plan's mtime), with
 * what is left of it — or that it has run out, in which case the round
 * builder will refuse round 1 and the caller should know before the fan-out
 * is spent. Null when there is nothing to say: no wall recorded, the
 * environment's epoch in force (it bounds the run instead), or no attempt
 * start resolvable.
 *
 * 日本語
 * `--resume` が引き継ぐもの: 計画に記録された壁時計を、*この*セッションの最初の試行
 * （台帳エントリ、なければ計画の mtime）から数えたもので、その残り時間 — または尽きている
 * こと。尽きている場合ラウンドのビルダーはラウンド 1 を拒否するので、呼び出し側はファンアウトを
 * 使う前にそれを知るべきである。言うことがなければ null: 壁時計が記録されていない、環境の
 * エポックが有効（代わりにそれが実行を制限する）、または試行の開始時刻が解決できない。
 */
export function describeResumedWall(
  env: NodeJS.ProcessEnv,
  planPath: string,
  nowMs: number = Date.now(),
): string | null {
  const recorded = readPlanDeadline(planPath, undefined);
  if (recorded === null || envDeadlineInForce(env)) return null;
  const resolved = resolveReviewDeadline(env, planPath);
  if (resolved === null) return null;
  const remaining = Math.floor(resolved.epochSeconds - nowMs / 1000);
  const wall =
    `the plan's ${minutesText(recorded.seconds)}-minute wall ` +
    (recorded.source === 'flag' ? '(its --deadline)' : '(the tier default)');
  // Dated the way `attemptStartMs` dates it: this session's ledger entry
  // when there is one, else the plan's capture.
  // `attemptStartMs` と同じ方法で起点を決める: このセッションの台帳エントリがあればそれ、
  // なければ計画の取得時刻。
  const dated =
    currentSessionEntry(planPath, env) !== null
      ? "dated from this session's first attempt"
      : "dated from the plan's capture";
  // What the gates will do — each asked its own question, so the note
  // never claims a refusal a gate would not make (a zero compose floor
  // disables the verify gate entirely, past the wall included) — and
  // nothing about what to do instead. In a skill-driven run this line is
  // read by the orchestrator, which SKILL.md forbids to add `--deadline` or
  // to drop `--resume` (the fresh review it falls through to destroys the
  // worktree the resume just saved); the operator's remedies live in the
  // user docs.
  // ゲートが何をするか — 各ゲートにそれぞれの問いを尋ねるので、注記がゲートのしない拒否を
  // 主張することはない（compose 床が 0 なら、壁時計を過ぎていても検証ゲートは完全に無効）
  // — を述べ、代わりに何をすべきかは述べない。スキル駆動の実行ではこの行をオーケストレーター
  // が読むが、SKILL.md はオーケストレーターが `--deadline` を付けたり `--resume` を外したり
  // することを禁じている（切り替わった先の新規レビューは、再開が保存したばかりのワーク
  // ツリーを破棄する）。運用者向けの対処法はユーザードキュメントにある。
  const verifyRefusedToo = verifyBudgetExhausted(env, nowMs, planPath) !== null;
  const verifyRefused = verifyRefusedToo
    ? ' and the verify builder every shard'
    : '';
  if (remaining <= 0) {
    const ago =
      -remaining < 60
        ? 'just ran out'
        : `ran out ${minutesPhrase(-remaining)} ago`;
    return (
      `${wall} ${ago}, ${dated}: the round builder will refuse every ` +
      `further reverse-audit round${verifyRefused}.`
    );
  }
  // Left, but not enough: the same question the round builder asks for the
  // next build, asked now so the fan-out is not spent on it. Priced like
  // the compose-time waiver — the least any round could cost.
  // 残ってはいるが足りない場合: ラウンドのビルダーが次のビルドで尋ねるのと同じ問いを、
  // ファンアウトを無駄にしないよう今尋ねる。値付けは compose 時の免除と同じく、
  // どのラウンドでもあり得る最小コストで行う。
  const refused =
    reverseAuditBudgetExhausted(
      env,
      cheapestRebuildAdmissionSeconds(planPath, 1, env, nowMs),
      nowMs,
      planPath,
    ) !== null;
  return (
    `${wall} has ${minutesPhrase(remaining)} left, ${dated}` +
    (refused
      ? ', which is under the reserve plus the round estimate: the round ' +
        `builder will refuse the next reverse-audit round${verifyRefused}.`
      : verifyRefusedToo
        ? // A reserve override below the compose floor: rounds admitted,
          // shards refused — the one gate that would fire is named.
          // 予備時間の上書きが compose 床より小さい場合: ラウンドは受け入れ、
          // シャードは拒否する — 発動する唯一のゲートを名指しする。
          '; the verify builder will refuse every shard.'
        : '.')
  );
}

/**
 * Whether the environment's epoch is a clock the gates will honour: a
 * finite, positive `DEADLINE_ENV`. The one predicate for "the env wins",
 * so a note and a gate cannot disagree about a malformed value.
 *
 * 日本語
 * 環境変数のエポックが、ゲートが従う時計かどうか: 有限で正の `DEADLINE_ENV`。「環境変数が
 * 優先される」ことを判定する唯一の述語なので、不正な値について注記とゲートの判断が
 * 食い違うことはない。
 */
export function envDeadlineInForce(env: NodeJS.ProcessEnv): boolean {
  return readEnvDeadlineSeconds(env) !== null;
}

/** The environment's epoch, well-formed, or null. （環境変数のエポック（正しい形式のもの）。なければ null。） */
function readEnvDeadlineSeconds(env: NodeJS.ProcessEnv): number | null {
  const raw = env[DEADLINE_ENV];
  if (raw === undefined || raw.trim() === '') return null;
  const deadline = Number(raw);
  if (!Number.isFinite(deadline) || deadline <= 0) return null;
  return deadline;
}

/**
 * The wall the plan itself recorded, if any — what a capture wrote, read
 * back without the environment and without an attempt start. For messages
 * about the plan's own state (the resume note); the gates use
 * `resolveReviewDeadline`.
 *
 * 日本語
 * 計画自身が記録した壁時計（あれば）— 取得処理が書いたものを、環境変数も試行の開始時刻も
 * 使わずに読み返す。計画自身の状態についてのメッセージ（再開の注記）用。ゲートは
 * `resolveReviewDeadline` を使う。
 */
export function recordedPlanDeadline(
  planPath: string,
): { seconds: number; source: 'flag' | 'default' } | null {
  return readPlanDeadline(planPath, undefined);
}

/** The plan's recorded wall, well-formed, or null — read fail-open. （計画に記録された壁時計（正しい形式のもの）。なければ null。読み取りは開いた側に倒す。） */
// 【補足】plan が渡されていればそれを、なければ planPath の JSON を読む。deadlineSource が
// 'flag' 以外の値なら 'default' とみなす。
function readPlanDeadline(
  planPath: string | undefined,
  plan: unknown,
): { seconds: number; source: 'flag' | 'default' } | null {
  let report = plan;
  if (report === undefined && planPath !== undefined) {
    try {
      report = JSON.parse(readFileSync(planPath, 'utf8')) as unknown;
    } catch {
      return null;
    }
  }
  if (typeof report !== 'object' || report === null) return null;
  const { deadlineSeconds, deadlineSource } = report as {
    deadlineSeconds?: unknown;
    deadlineSource?: unknown;
  };
  if (
    typeof deadlineSeconds !== 'number' ||
    !Number.isFinite(deadlineSeconds) ||
    deadlineSeconds <= 0
  ) {
    return null;
  }
  return {
    seconds: deadlineSeconds,
    source: deadlineSource === 'flag' ? 'flag' : 'default',
  };
}

/**
 * When the CURRENT attempt started, in ms: the run-session ledger's entry
 * for this session — `fetch-pr` appends one at capture and again on a
 * `--resume` from a new session (a killed terminal, a fresh CLI), which is
 * what makes a plan-recorded wall renew for a continuation — else the plan's
 * own mtime, the run epoch every fence keys on. A resume from the SAME
 * session keeps its first entry (the ledger records a session once), so its
 * wall is the first attempt's; sized as the defaults are, that only matters
 * to a run that had already spent it, and the refusal it then meets says so.
 * Null when neither is readable, which reads as "no wall" (fail open).
 *
 * 日本語
 * *現在の*試行が始まった時刻（ミリ秒）: このセッションの実行セッション台帳のエントリ —
 * `fetch-pr` は取得時と、新しいセッション（強制終了された端末、新しい CLI）からの `--resume`
 * 時にエントリを追記し、これにより計画に記録された壁時計が続行時に更新される — なければ
 * 計画自身の mtime（すべての区切りが基準にする実行エポック）。*同じ*セッションからの再開は
 * 最初のエントリを保つ（台帳はセッションを 1 回だけ記録する）ので、その壁時計は最初の試行の
 * ものになる。既定値の大きさからすると、それが問題になるのはすでに使い切った実行だけで、
 * そのとき受ける拒否メッセージがそう伝える。どちらも読めなければ null で、「壁時計なし」と
 * みなす（fail open）。
 */
function attemptStartMs(
  planPath: string,
  env: NodeJS.ProcessEnv,
): number | null {
  // Whole milliseconds: `mtimeMs` is a float rendering of a nanosecond
  // stamp, and a microsecond short of the intended instant would floor a
  // whole second off the remaining time exactly at the admission boundary.
  // ミリ秒の整数にする: `mtimeMs` はナノ秒のスタンプを浮動小数で表したもので、意図した
  // 時刻より 1 マイクロ秒でも短いと、まさに受け入れの境界で残り時間から丸 1 秒が切り
  // 捨てられてしまう。
  const session = currentSessionEntry(planPath, env);
  if (session !== null) return Math.round(session.atMs);
  try {
    return Math.round(statSync(planPath).mtimeMs);
  } catch {
    return null;
  }
}

/** Where a resolved deadline came from. （解決した締め切りとその出所。） */
export interface ResolvedDeadline {
  /** Unix seconds at which the wall stands. （壁時計の時刻（Unix 秒）。） */
  epochSeconds: number;
  /** The wall's length, when the plan recorded it; absent for an env epoch. （計画が記録した場合の壁時計の長さ。環境変数のエポックなら存在しない。） */
  deadlineSeconds?: number;
}

/**
 * The deadline every gate and the round tier read, or null when there is
 * none — the ONE resolver, so the gates, the tier and the capture commands
 * cannot drift on where the wall comes from. Precedence: the environment's
 * epoch (CI's kill, enforced from outside); else the plan's recorded wall
 * added to the current attempt's start; else nothing. Each source fails
 * OPEN on a malformed value, exactly as the env-only read always did.
 *
 * `plan` is the already-parsed report when the caller holds one (the
 * `agent-prompt` builders do); given only `planPath` the plan is read here.
 *
 * 日本語
 * すべてのゲートとラウンド段階が読む締め切り。なければ null。*唯一の*解決関数なので、
 * ゲート・段階・取得コマンドの間で壁時計の出所が食い違うことはない。優先順位: 環境変数の
 * エポック（CI の強制終了、外部から強制される）。なければ計画に記録された壁時計を現在の
 * 試行の開始時刻に足したもの。なければなし。各出所は不正な値に対して開いた側に倒れる
 * （環境変数だけを読んでいた頃と同じ）。
 *
 * 呼び出し側がすでに解析済みのレポートを持っていれば `plan` に渡す（`agent-prompt` の
 * ビルダーはそうしている）。`planPath` だけなら、ここで計画を読む。
 */
export function resolveReviewDeadline(
  env: NodeJS.ProcessEnv,
  planPath?: string,
  plan?: unknown,
): ResolvedDeadline | null {
  const fromEnv = readEnvDeadlineSeconds(env);
  if (fromEnv !== null) {
    return { epochSeconds: fromEnv };
  }
  if (planPath === undefined && plan === undefined) return null;
  const recorded = readPlanDeadline(planPath, plan);
  if (recorded === null) return null;
  const start = planPath === undefined ? null : attemptStartMs(planPath, env);
  if (start === null) return null;
  return {
    epochSeconds: start / 1000 + recorded.seconds,
    deadlineSeconds: recorded.seconds,
  };
}

/**
 * The deadline epoch both gates read, or null — `resolveReviewDeadline`'s
 * epoch, kept as the name the gates always used.
 *
 * 日本語
 * 両方のゲートが読む締め切りのエポック。なければ null。`resolveReviewDeadline` のエポックで、
 * ゲートが以前から使っていた名前のまま残している。
 */
function readDeadlineSeconds(
  env: NodeJS.ProcessEnv,
  planPath?: string,
  plan?: unknown,
): number | null {
  return resolveReviewDeadline(env, planPath, plan)?.epochSeconds ?? null;
}

/**
 * Does this run have an EXPLICIT clock?
 *
 * The budget's huge-diff round reduction is a *finishability* ruling — five
 * ~90-minute rounds do not fit a six-hour CI ceiling — and a ruling about
 * fitting inside a wall is meaningless where there is no wall. This is how
 * the `agent-prompt` readers ask (the capture commands ask `captureDeadline`,
 * which knows the flag before the plan exists), and it reads the environment
 * and the plan through the same two readers the gates resolve from, so "has
 * a deadline" and "the gate will enforce a deadline" cannot come apart on a
 * malformed value. It does not need the attempt's start: whether the clock
 * is explicit is a property of where it came from, not of when.
 *
 * The DEFAULT wall answers no here, on purpose. It is a liveness bound the
 * round gate enforces from inside, sized above a healthy run's spend; the
 * reduction was sized against a kill from outside that costs the whole
 * review. Letting the default flip the tier would cut every local huge run
 * from five rounds to three at plan time — the one place recall matters
 * most — to fit a wall that only a wedged run reaches. An explicit clock
 * (the environment's, or `--deadline <minutes>`) flips it as before.
 *
 * The env, not `process.env`, for the reason every other function in this
 * file takes it: a test must be able to ask the question without editing
 * the process it runs in.
 *
 * 日本語
 * この実行に*明示的な*時計があるか。
 *
 * 予算による巨大差分のラウンド削減は*完走可能性*の判定である — 約 90 分のラウンド 5 回は
 * 6 時間の CI 上限に収まらない — そして壁時計の中に収まるかという判定は、壁時計がなければ
 * 意味がない。これは `agent-prompt` 側の読み手が尋ねる方法で（取得コマンドは計画が存在する
 * 前にフラグを知っている `captureDeadline` に尋ねる）、ゲートが解決に使うのと同じ 2 つの
 * 読み取り関数で環境変数と計画を読む。だから「締め切りがある」と「ゲートが締め切りを強制
 * する」が不正な値で食い違うことはない。試行の開始時刻は不要である。時計が明示的かどうかは
 * いつ始まったかではなく、どこから来たかの性質だからである。
 *
 * *既定の*壁時計はここでは意図的に「いいえ」と答える。それは健全な実行の所要時間より上に
 * 設定した、ラウンドゲートが内側から強制する生存性の上限である。削減のほうは、レビュー全体を
 * 失う外部からの強制終了に対して決めたものである。既定値で段階を切り替えると、計画時点で
 * ローカルの巨大な実行すべてを 5 ラウンドから 3 ラウンドに減らしてしまう — 再現率（recall）が
 * 最も重要な場面で — しかも詰まった実行しか到達しない壁時計に合わせるためにである。明示的な
 * 時計（環境変数、または `--deadline <分>`）は従来どおり切り替える。
 *
 * `process.env` ではなく `env` を受け取るのは、このファイルの他の関数と同じ理由である。
 * テストが、自分が動いているプロセスを書き換えずにこの問いを尋ねられるようにするため。
 */
export function hasReviewDeadline(
  env: NodeJS.ProcessEnv,
  planPath?: string,
  plan?: unknown,
): boolean {
  if (readEnvDeadlineSeconds(env) !== null) return true;
  if (planPath === undefined && plan === undefined) return false;
  return readPlanDeadline(planPath, plan)?.source === 'flag';
}

/**
 * A non-negative seconds override from `env[key]`, or `fallback`. `>= 0`
 * (not `> 0`) is deliberate: 0 is a documented escape hatch on both gates.
 * A missing or malformed value falls back — never a silent zero.
 *
 * 日本語
 * `env[key]` から読む非負の秒数の上書き値。なければ `fallback`。`> 0` ではなく `>= 0` に
 * しているのは意図的で、0 は両方のゲートで文書化された抜け道（escape hatch）である。
 * 値がない・不正な場合はフォールバックし、黙って 0 になることはない。
 */
function readNonNegativeSeconds(
  env: NodeJS.ProcessEnv,
  key: string,
  fallback: number,
): number {
  const raw = env[key];
  if (raw !== undefined && raw.trim() !== '') {
    const v = Number(raw);
    if (Number.isFinite(v) && v >= 0) return v;
  }
  return fallback;
}

/**
 * Decide whether another reverse-audit round still fits the review's time
 * budget: the remaining time must cover the round being admitted AND the
 * tail after it. Returns `null` when it does — or when no (well-formed)
 * deadline resolves at all: no epoch in the environment and no wall in the
 * plan (a capture told `--deadline none`, or a plan older than the field).
 *
 * 日本語
 * 逆監査ラウンドをもう 1 回レビューの時間予算に収められるかを判定する: 残り時間が、受け
 * 入れるラウンド*と*その後の末尾処理の両方を覆わなければならない。収まるなら `null` を返す
 * — また、（正しい形式の）締め切りがまったく解決できない場合（環境変数にエポックがなく、
 * 計画にも壁時計がない: `--deadline none` で取得した場合や、このフィールドより古い計画）も
 * `null`。
 */
// The round price handed in is `expectedAdmissionSeconds`', whose last
// span is open-ended (measured admission-to-now): a round genuinely in flight
// for that long costs that long, and so does an idle gap inside a live
// attempt — a paused session, a provider stall — which is charged as work.
// Deliberate worst-case pricing (see `costliestSpanSeconds`); now that every
// local run has a wall it is the local run's exposure too, and the refusal
// message names the priced round so a reader can see when that is the cause.
// 渡されるラウンド価格は `expectedAdmissionSeconds` のもので、その最後の区間は終わりが
// 開いている（受け入れから現在までを計測）。本当にそれだけ実行中のラウンドはそれだけの
// コストがかかり、生きている試行の中のアイドル時間 — 一時停止したセッション、プロバイダーの
// 停滞 — も作業として計上される。意図的な最悪ケースの値付けである（`costliestSpanSeconds` を
// 参照）。すべてのローカル実行が壁時計を持つようになった今、これはローカル実行にも影響するが、
// 拒否メッセージは値付けしたラウンドを示すので、それが原因のときは読み手に分かる。
export function reverseAuditBudgetExhausted(
  env: NodeJS.ProcessEnv,
  roundCostSeconds: number,
  nowMs: number = Date.now(),
  planPath?: string,
  plan?: unknown,
): BudgetExhausted | null {
  const resolved = resolveReviewDeadline(env, planPath, plan);
  if (resolved === null) return null;
  const deadline = resolved.epochSeconds;
  // 0 is the escape hatch that shrinks the requirement to the round estimate
  // alone, keeping only the refusal of a round that cannot finish at all.
  // A plan-recorded wall prices its tail from its own length, the way the
  // workflow scales the reserve for the budget it exports; the env override
  // still wins, and an env deadline keeps the constant the workflow scaled.
  // 0 は抜け道で、要件をラウンドの見積もりだけに縮め、まったく完了できないラウンドの
  // 拒否だけを残す。計画に記録された壁時計は、ワークフローがエクスポートする予算に合わせて
  // 予備時間を調整するのと同じように、自身の長さから末尾処理を値付けする。環境変数の上書きは
  // 引き続き優先し、環境変数の締め切りはワークフローが調整した定数を使い続ける。
  const reserve = readNonNegativeSeconds(
    env,
    RESERVE_ENV,
    resolved.deadlineSeconds === undefined
      ? DEFAULT_RESERVE_SECONDS
      : planReserveSeconds(resolved.deadlineSeconds, env),
  );

  const remainingSeconds = Math.floor(deadline - nowMs / 1000);
  if (remainingSeconds >= reserve + roundCostSeconds) return null;
  return {
    remainingSeconds,
    reserveSeconds: reserve,
    expectedRoundSeconds: roundCostSeconds,
  };
}

// 【補足】検証ゲート（verifyBudgetExhausted）が拒否したときの内訳。
export interface ComposeFloorExhausted {
  /** Whole seconds until the deadline; can be negative when already past. （締め切りまでの残り秒数（整数）。すでに過ぎていれば負になり得る。） */
  remainingSeconds: number;
  /** The compose floor the remaining time failed to clear. （残り時間が満たせなかった compose 床。） */
  composeFloorSeconds: number;
}

/**
 * Decide whether a verification shard still fits before the compose floor:
 * the deterministic backstop that keeps the terminal round's verification
 * from consuming the time compose-review and submission need. Returns
 * `null` when a verify build may proceed — or when no deadline resolves
 * (neither environment nor plan), so the gate is inert exactly where the
 * reverse-audit gate is.
 *
 * This fires only when the reserve has already been spent down into the
 * compose floor — the reverse-audit gate keeps `reserve` (which includes
 * this floor) ahead of the last round, so a healthy run never reaches it.
 * It is the cover for the one span the reserve cannot bound: a terminal
 * verification whose cost the finding set made larger than the reserve
 * planned for.
 *
 * 日本語
 * 検証シャードがまだ compose 床より前に収まるかを判定する: 最終ラウンドの検証が
 * compose-review と投稿に必要な時間を食いつぶさないようにする、決定的な最後の防壁
 * （backstop）。検証のビルドを進めてよいなら `null` を返す — 締め切りが解決できない
 * （環境変数にも計画にもない）場合も `null` なので、このゲートは逆監査ゲートとまったく
 * 同じ場面で無効になる。
 *
 * これが発動するのは、予備時間がすでに compose 床まで使い込まれた場合だけである — 逆監査
 * ゲートは最後のラウンドの前に `reserve`（この床を含む）を確保するので、健全な実行は
 * ここに到達しない。予備時間が制限できない唯一の区間、つまり指摘の集合のせいで予備時間の
 * 想定より大きくなった最終検証を守るためのものである。
 */
export function verifyBudgetExhausted(
  env: NodeJS.ProcessEnv,
  nowMs: number = Date.now(),
  planPath?: string,
  plan?: unknown,
): ComposeFloorExhausted | null {
  const deadline = readDeadlineSeconds(env, planPath, plan);
  if (deadline === null) return null;
  const floor = readNonNegativeSeconds(
    env,
    COMPOSE_FLOOR_ENV,
    DEFAULT_COMPOSE_FLOOR_SECONDS,
  );

  // A zero floor disables the gate ENTIRELY — the documented escape hatch.
  // Return before the comparison below: past the deadline `remainingSeconds`
  // is negative, and a comparison-only check would fire the "disabled" gate
  // exactly when it was asked to stand down.
  // 床が 0 ならゲートを*完全に*無効にする — 文書化された抜け道。下の比較より前に返す。
  // 締め切りを過ぎると `remainingSeconds` は負になるので、比較だけの判定では、まさに
  // 退くよう指示された「無効化された」ゲートが発動してしまう。
  if (floor <= 0) return null;

  const remainingSeconds = Math.floor(deadline - nowMs / 1000);
  // STRICTLY greater: the floor is the bare time compose and submit need,
  // with nothing to spare. At exactly the floor, admitting a verifier and
  // letting it do any work crosses below it — so equality refuses, unlike
  // the reverse-audit reserve (which carries its own margin and admits at
  // exact cover).
  // *厳密に*大きいこと: 床は compose と投稿に必要なぎりぎりの時間で、余裕はない。ちょうど
  // 床の時点で検証役を受け入れて何か作業させれば床を下回る — だから等しい場合は拒否する。
  // 逆監査の予備時間（自身の余裕を持ち、ちょうど覆える場合は受け入れる）とは異なる。
  if (remainingSeconds > floor) return null;
  return { remainingSeconds, composeFloorSeconds: floor };
}

/**
 * The stderr line the verify gate prints on refusal — a termination rule
 * for the verification pass, not an error, spelled so the orchestrator
 * composes now rather than re-attempting the build.
 *
 * 日本語
 * 検証ゲートが拒否時に出力する stderr の行 — エラーではなく検証段階の終了規則であり、
 * オーケストレーターがビルドを再試行せずにすぐ compose するような文面にしている。
 * 【補足】この文字列は LLM（オーケストレーター役のエージェント）が読む指示文でもある。
 */
export function verifyBudgetMessage(spent: ComposeFloorExhausted): string {
  const minutesLeft = Math.max(0, Math.floor(spent.remainingSeconds / 60));
  const floorMinutes = Math.round(spent.composeFloorSeconds / 60);
  return (
    `VERIFY BUDGET: ${minutesLeft} minute(s) remain before this review's ` +
    `deadline — at or below the ${floorMinutes}-minute floor compose-review and ` +
    `submission need, so no verification shard will be built. This is a ` +
    `termination rule, not an error: do not rebuild the verifier. Proceed ` +
    `to Step 6 NOW and compose. Findings still carrying \`— [unverified]\` ` +
    `keep that tag: compose-review caps the verdict on it and never treats ` +
    `an unverified finding as a confirmed blocker — everything earlier ` +
    `rounds confirmed still posts. A review that stops verifying here ` +
    `reports what it proved; one that keeps verifying past this floor is ` +
    `killed before it posts anything.`
  );
}

// 【補足】budget-stop.json の内容。writeBudgetStop()/writeRoundCapStop() が書き、
// readBudgetStop() 経由で compose-review.ts が読んで判定の上限と開示文を決める
// （ほかに lib/coverage.ts、fetch-pr.ts、recover-findings.ts も readBudgetStop() で読む）。
export interface BudgetStop {
  /**
   * Which termination wrote this marker: the time budget (the reverse-audit
   * loop ran out of clock) or the round cap (it ran its full allotted
   * rounds without converging). `compose-review` picks the disclosure text
   * by this; an absent value reads as `time-budget` for back-compat.
   *
   * 日本語
   * どの終了がこのマーカーを書いたか: 時間予算（逆監査ループの時間切れ）か、ラウンド上限
   * （割り当てられたラウンドをすべて走っても収束しなかった）か。`compose-review` はこれで
   * 開示文を選ぶ。後方互換のため、値がなければ `time-budget` とみなす。
   */
  cause?: 'time-budget' | 'round-cap';
  /** The round cap, when `cause` is `round-cap` — what `compose-review`
   * re-derives the disclosure from, the way it uses `round` for a time stop.
   * （`cause` が `round-cap` のときのラウンド上限。時間による停止で `round` を使うのと同様に、
   * `compose-review` が開示文を導き直すのに使う。） */
  cap?: number;
  /** The exact `unreviewedDimensions` entry, composed here so the text that
   * caps the verdict is this module's in both channels.
   * （`unreviewedDimensions` に入れるエントリそのもの。判定に上限をかける文面を両方の経路で
   * このモジュールのものにするため、ここで組み立てる。） */
  entry: string;
  /** The Chinese pair of `entry` — the posted body is bilingual. （`entry` の中国語版。投稿本文は 2 言語で書かれる。） */
  entryZh: string;
  round: number | null;
  remainingSeconds: number;
  reserveSeconds: number;
  atMs: number;
}

/**
 * The phrase the budget-stop entry is spelled with — interpolated into the
 * disclosure below, so a reword changes every rendering in one place.
 *
 * NOT a dedup key: `compose-review` once spliced relayed copies by this
 * substring, and the phrase alone also matched genuine free-form
 * line-coverage disclosures that merely mention the budget — those were
 * silently dropped from the posted body. The splice now keys on the FULL
 * canonical entry text (`budgetStopEntry`/`budgetStopEntryZh`), so a
 * phrase-only relay is no longer deduped: it renders beside the structural
 * stop line, which is the honest outcome for text the machinery did not
 * mint.
 *
 * 日本語
 * 予算停止のエントリで使う語句 — 下の開示文に埋め込むので、言い換えれば 1 か所ですべての
 * 表示が変わる。
 *
 * 重複排除のキーでは*ない*。以前 `compose-review` はこの部分文字列で中継されたコピーを
 * 継ぎ合わせて（splice）いたが、この語句だけだと、予算に触れているだけの本物の自由記述の
 * 行カバレッジ開示にも一致し、それらが投稿本文から黙って消えていた。現在の継ぎ合わせは
 * 正規のエントリ文の*全体*（`budgetStopEntry`/`budgetStopEntryZh`）をキーにするので、語句
 * だけの中継はもう重複排除されない。それは構造的な停止行の横に表示され、仕組みが生成した
 * のではない文面としては正直な結果である。
 */
export const BUDGET_STOP_PHRASE = 'review time budget';
/** The Chinese pair, spelled into `budgetStopEntryZh`. Same non-dedup-key
 *  status as the English phrase above: the splice reads the full canonical
 *  entry in BOTH languages (a relayed Chinese entry checked against only
 *  the English text once survived and double-rendered), never the bare
 *  phrase.
 *  （中国語版の語句で、`budgetStopEntryZh` に埋め込む。上の英語の語句と同じく重複排除のキー
 *  ではない。継ぎ合わせは*両方の*言語で正規のエントリ全体を読み、語句単体は読まない
 *  （英語の文面とだけ照合していた頃は、中継された中国語エントリが残って二重に表示された）。） */
export const BUDGET_STOP_PHRASE_ZH = '评审时间预算';

/**
 * The disclosure as structural parts, both languages: compose-review renders
 * it through the same bilingual coverage path as every other structural gap.
 * The entry texts below are these parts joined, never the other way around.
 *
 * 日本語
 * 開示文を構造化した部品（2 言語）。compose-review は他のすべての構造的な欠落と同じ
 * 2 言語のカバレッジ経路でこれを表示する。下のエントリ文はこれらの部品を連結したもので、
 * 逆方向に作ることはない。
 */
export function budgetStopDisclosure(round: number | undefined): {
  subject: string;
  reason: string;
  subjectZh: string;
  reasonZh: string;
} {
  const which = round !== undefined ? `round ${round}` : 'the next round';
  const whichZh = round !== undefined ? `第 ${round} 轮` : '下一轮';
  return {
    subject: 'reverse audit',
    reason: `stopped before ${which} by the ${BUDGET_STOP_PHRASE}`,
    subjectZh: '反向审计',
    reasonZh: `${BUDGET_STOP_PHRASE_ZH}不足，未能开始${whichZh}`,
  };
}

/** The disclosure entry, spelled once for the marker AND the stderr message. （開示エントリ。マーカーと stderr メッセージの両方のために 1 か所で組み立てる。） */
export function budgetStopEntry(round: number | undefined): string {
  const d = budgetStopDisclosure(round);
  return `${d.subject} — ${d.reason}`;
}

/** The Chinese pair of `budgetStopEntry` — the marker carries both. （`budgetStopEntry` の中国語版。マーカーは両方を持つ。） */
export function budgetStopEntryZh(round: number | undefined): string {
  const d = budgetStopDisclosure(round);
  return `${d.subjectZh}——${d.reasonZh}`;
}

/**
 * The phrase the round-cap entry is spelled with — the cap analogue of
 * `BUDGET_STOP_PHRASE`, and like it NOT a dedup key: `compose-review`
 * splices relays by the full canonical entry text, never this substring.
 *
 * 日本語
 * ラウンド上限のエントリで使う語句 — `BUDGET_STOP_PHRASE` の上限版で、同じく重複排除の
 * キーでは*ない*。`compose-review` は中継を正規のエントリ文全体で継ぎ合わせ、この部分
 * 文字列は使わない。
 */
export const ROUND_CAP_PHRASE = 'reverse-audit round cap';
/** The Chinese pair, spelled into the zh entry — same non-dedup-key status. （中国語版の語句で、中国語エントリに埋め込む。同じく重複排除のキーではない。） */
export const ROUND_CAP_PHRASE_ZH = '反审轮数上限';

/**
 * The round-cap disclosure as structural parts, both languages — the
 * analogue of `budgetStopDisclosure` for a loop that ran its full allotted
 * rounds without converging.
 *
 * 日本語
 * ラウンド上限の開示文を構造化した部品（2 言語）— 割り当てられたラウンドをすべて走っても
 * 収束しなかったループのための、`budgetStopDisclosure` の類似版。
 */
export function roundCapStopDisclosure(cap: number): {
  subject: string;
  reason: string;
  subjectZh: string;
  reasonZh: string;
} {
  return {
    subject: 'reverse audit',
    reason: `did not converge within the ${ROUND_CAP_PHRASE} of ${cap}`,
    subjectZh: '反向审计',
    reasonZh: `在 ${cap} 轮的${ROUND_CAP_PHRASE_ZH}内未收敛`,
  };
}

/** The round-cap entry, spelled once for the marker AND the stderr message. （ラウンド上限のエントリ。マーカーと stderr メッセージの両方のために 1 か所で組み立てる。） */
export function roundCapStopEntry(cap: number): string {
  const d = roundCapStopDisclosure(cap);
  return `${d.subject} — ${d.reason}`;
}

/** The Chinese pair of `roundCapStopEntry`. （`roundCapStopEntry` の中国語版。） */
export function roundCapStopEntryZh(cap: number): string {
  const d = roundCapStopDisclosure(cap);
  return `${d.subjectZh}——${d.reasonZh}`;
}

/**
 * Persist a round-cap refusal beside the prompt records, so
 * `compose-review` caps the verdict on a loop that ran its full rounds
 * without converging — without depending on the orchestrator to relay the
 * entry. Same marker file and same swallow-on-write-error discipline as
 * `writeBudgetStop`; only one stop fires per run, whichever refusal comes
 * first — the same-run guard below enforces it, so a retry-past-cap after a
 * time-budget stop cannot flip the recorded cause.
 *
 * 日本語
 * ラウンド上限による拒否をプロンプト記録の隣に保存する。これにより、すべてのラウンドを
 * 走っても収束しなかったループの判定に、オーケストレーターがエントリを中継しなくても
 * `compose-review` が上限をかけられる。マーカーファイルも、書き込みエラーを握りつぶす
 * 方針も `writeBudgetStop` と同じ。1 実行で発動する停止は 1 つだけで、先に来た拒否が採用
 * される — 下の同一実行ガードがそれを保証するので、時間予算による停止の後に上限を超えて
 * 再試行しても、記録された原因が入れ替わることはない。
 */
export function writeRoundCapStop(
  planPath: string,
  cap: number,
  round: number | undefined,
  nowMs: number = Date.now(),
): void {
  try {
    // First refusal wins: a same-run marker already on disk (its run-epoch
    // fence in `readBudgetStop` excludes previous runs') is left untouched,
    // so a time-budget stop followed by a retry that the cap then refuses
    // does not post two contradictory stop disclosures.
    // 最初の拒否が優先: 同じ実行のマーカーがすでにディスクにあれば（`readBudgetStop` の
    // 実行エポックによる区切りが前回の実行のものを除外する）触らない。そうすれば時間予算に
    // よる停止の後、上限が拒否した再試行が来ても、矛盾する 2 つの停止開示を投稿しない。
    if (readBudgetStop(planPath) !== null) return;
    const dir = promptRecordDir(planPath);
    mkdirSync(dir, { recursive: true });
    const stop: BudgetStop = {
      cause: 'round-cap',
      cap,
      entry: roundCapStopEntry(cap),
      entryZh: roundCapStopEntryZh(cap),
      round: round ?? null,
      remainingSeconds: 0,
      reserveSeconds: 0,
      atMs: nowMs,
    };
    writeFileSync(join(dir, STOP_FILE), JSON.stringify(stop, null, 2));
  } catch {
    // Refusing is the load-bearing half; the stderr entry still carries it.
    // 重要なのは拒否するほうで、記録に失敗しても stderr のエントリが内容を伝える。
  }
}

/**
 * Persist the refusal beside the prompt records, where `compose-review`
 * reads it back and synthesizes the verdict-capping disclosure without
 * depending on the orchestrator to relay a sentence. Write errors are
 * swallowed: the stderr instruction still carries the entry, and a gate
 * that cannot write must still refuse. First refusal wins here too — a
 * same-run marker already on disk is left untouched.
 *
 * 日本語
 * 拒否をプロンプト記録の隣に保存する。`compose-review` はそれを読み返し、オーケストレーター
 * が文を中継することに頼らず、判定に上限をかける開示文を合成する。書き込みエラーは握り
 * つぶす: stderr の指示がエントリを伝え、書き込めないゲートでも拒否はしなければならない。
 * ここでも最初の拒否が優先 — 同じ実行のマーカーがすでにディスクにあれば触らない。
 */
export function writeBudgetStop(
  planPath: string,
  spent: BudgetExhausted,
  round: number | undefined,
  nowMs: number = Date.now(),
): void {
  try {
    if (readBudgetStop(planPath) !== null) return;
    const dir = promptRecordDir(planPath);
    mkdirSync(dir, { recursive: true });
    const stop: BudgetStop = {
      entry: budgetStopEntry(round),
      entryZh: budgetStopEntryZh(round),
      round: round ?? null,
      remainingSeconds: spent.remainingSeconds,
      reserveSeconds: spent.reserveSeconds,
      atMs: nowMs,
    };
    writeFileSync(join(dir, STOP_FILE), JSON.stringify(stop, null, 2));
  } catch {
    // See above: refusing is the load-bearing half.
    // 上と同じ: 重要なのは拒否するほう。
  }
}

/**
 * The budget-stop marker on disk, whichever run wrote it — shape-checked,
 * never fenced. A marker without a string `entry` and numeric `atMs` cannot
 * prove what it is and reads as none; only this module writes markers, and
 * it always dates them.
 *
 * The verdict consumers read through the fenced `readBudgetStop` below;
 * this unfenced read exists for the one consumer whose purpose is the
 * OPPOSITE of the fence — cleanup's retention, where a previous run's
 * marker is exactly the evidence to keep (#9213 on #9206).
 *
 * 日本語
 * ディスク上の予算停止マーカー（どの実行が書いたかを問わない）— 形は検査するが、実行
 * エポックによる区切りはしない。文字列の `entry` と数値の `atMs` を持たないマーカーは
 * 自分が何であるかを証明できないので、ないものとして読む。マーカーを書くのはこの
 * モジュールだけで、必ず日時を入れる。
 *
 * 判定の利用側は下の区切り付きの `readBudgetStop` を通して読む。この区切りなしの読み取りは、
 * 目的が区切りと*逆*である唯一の利用側のためにある — cleanup の保持処理で、そこでは前回の
 * 実行のマーカーこそ残すべき証拠である（#9206 に対する #9213）。
 * 【補足】呼び出し元: packages/cli/src/commands/review/cleanup.ts。
 */
export function readBudgetStopUnfenced(planPath: string): BudgetStop | null {
  try {
    const raw = readFileSync(
      join(promptRecordDir(planPath), STOP_FILE),
      'utf8',
    );
    const parsed = JSON.parse(raw) as unknown;
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      typeof (parsed as BudgetStop).entry !== 'string' ||
      typeof (parsed as BudgetStop).atMs !== 'number'
    ) {
      return null;
    }
    return parsed as BudgetStop;
  } catch {
    return null;
  }
}

/**
 * The budget-stop marker, if THIS RUN wrote one. Unreadable → null; so is a
 * marker older than the plan's own capture — a previous run's refusal, left
 * behind by a kill before cleanup, must not cap a verdict on a stop that
 * did not happen in this run (see `runEpochMs`).
 *
 * 日本語
 * *この実行が*書いた予算停止マーカー（あれば）。読めなければ null。計画自身の取得より
 * 古いマーカーも null — cleanup 前の強制終了で残った前回の実行の拒否が、この実行で
 * 起きていない停止を理由に判定に上限をかけてはならない（`runEpochMs` を参照）。
 */
export function readBudgetStop(planPath: string): BudgetStop | null {
  const stop = readBudgetStopUnfenced(planPath);
  if (stop === null || stop.atMs < runEpochMs(planPath)) return null;
  return stop;
}

/**
 * Remove THIS RUN's stop marker beside the prompt records. Called when the
 * loop reaches a clean end that outranks an earlier same-run refusal — a
 * CONVERGED exit after an over-cap round was refused: the marker would
 * otherwise survive (nothing else unlinks it) and cap a verdict the audit
 * legitimately converged. A marker a PREVIOUS run wrote is left alone: a
 * converged RE-REVIEW must not unlink the very evidence the next cleanup
 * keys its retention on (#9213 on #9206) — the verdict side is already
 * safe from it (the fenced reader drops it), so keeping it costs nothing.
 * An undateable marker cannot prove it belongs to this run and stays too.
 * Missing file and unlink errors are swallowed — the file was the thing to
 * be rid of.
 *
 * 日本語
 * プロンプト記録の隣にある*この実行の*停止マーカーを削除する。同じ実行の以前の拒否より
 * 優先される正常な終わりにループが到達したとき — 上限超過のラウンドが拒否された後の
 * *収束*による終了 — に呼ばれる。そうしないとマーカーが残り（他に削除するものはない）、
 * 監査が正当に収束した判定に上限をかけてしまう。*前回の*実行が書いたマーカーは触らない。
 * 収束した*再レビュー*が、次の cleanup が保持の判断に使う証拠そのものを削除してはならない
 * （#9206 に対する #9213）— 判定側はすでにそれの影響を受けない（区切り付きの読み取りが
 * 除外する）ので、残しても損はない。日時の分からないマーカーもこの実行のものと証明できない
 * ので残す。ファイルがない場合や削除のエラーは握りつぶす — ファイルはなくすべきものだった。
 */
export function clearBudgetStop(planPath: string): void {
  try {
    const stop = readBudgetStopUnfenced(planPath);
    if (stop === null || stop.atMs < runEpochMs(planPath)) return;
    rmSync(join(promptRecordDir(planPath), STOP_FILE), { force: true });
  } catch {
    // Best-effort: a marker we could not remove still only caps a verdict,
    // never corrupts one, and the converged stderr is the load-bearing half.
    // ベストエフォート: 消せなかったマーカーも判定に上限をかけるだけで判定を壊しはせず、
    // 重要なのは収束を伝える stderr のほうである。
  }
}

/**
 * Remove the admission stamps beside the prompt records. Called by the
 * `--resume` path in `fetch-pr` (unless a round-cap marker stands): on a
 * SAME-session resume the pricers still read the interrupted attempt's
 * stamps (`attemptStamps` scopes by the session's ledger entry, and the
 * session is the same), and the span from its last stamp to the
 * continuation's first admission contains the death gap and the retry
 * backoff, which would price a "round" at hours and refuse the next round;
 * a new session prices from its own stamps regardless, so there the clear
 * is belt-and-braces. Without stamps the gate falls back to its
 * conservative constant — the failure direction is an early stop with a
 * disclosure, never a kill-before-compose. Errors are swallowed like
 * `clearBudgetStop`'s.
 *
 * 日本語
 * プロンプト記録の隣にある受け入れスタンプを削除する。`fetch-pr` の `--resume` 経路から
 * （ラウンド上限のマーカーがない場合に）呼ばれる。*同じ*セッションでの再開では、値付けは
 * 中断した試行のスタンプをまだ読む（`attemptStamps` はセッションの台帳エントリで範囲を
 * 決め、セッションは同じだから）。その最後のスタンプから続行後の最初の受け入れまでの区間は
 * 停止期間と再試行の待ち時間を含むので、「ラウンド」を数時間と値付けして次のラウンドを
 * 拒否してしまう。新しいセッションならいずれにせよ自分のスタンプで値付けするので、そこでの
 * 削除は念のための二重の備えである。スタンプがなければゲートは保守的な定数にフォール
 * バックする — 失敗の方向は開示付きの早期停止であって、compose 前の強制終了ではない。
 * エラーは `clearBudgetStop` と同様に握りつぶす。
 */
export function clearRoundStamps(planPath: string): void {
  try {
    rmSync(join(promptRecordDir(planPath), STAMPS_FILE), { force: true });
  } catch {
    // Best-effort: stale stamps only make the gate MORE conservative.
    // ベストエフォート: 古いスタンプが残ってもゲートが*より*保守的になるだけ。
  }
}

/**
 * The refusal, spelled as the termination rule it is. Printed to stderr by
 * `agent-prompt` alongside exit code 4; the disclosure sentence matches the
 * `budget-stop.json` marker byte for byte, so both channels cap the verdict
 * with one text.
 *
 * 日本語
 * 拒否を、それが実際にそうである終了規則として表した文面。`agent-prompt` が終了コード 4 と
 * ともに stderr に出力する。開示文は `budget-stop.json` マーカーとバイト単位で一致するので、
 * 両方の経路が 1 つの文面で判定に上限をかける。
 * 【補足】この文面はオーケストレーター役の LLM への指示を兼ねており、Step 6 に進むこと、
 * 手作りの再検証をしないことなどを明示している。
 */
export function reverseAuditBudgetMessage(
  spent: BudgetExhausted,
  round: number | undefined,
): string {
  const minutesLeft = Math.max(0, Math.floor(spent.remainingSeconds / 60));
  const reserveMinutes = Math.round(spent.reserveSeconds / 60);
  const roundMinutes = Math.round(spent.expectedRoundSeconds / 60);
  const which = round !== undefined ? `round ${round}` : 'the next round';
  return (
    `BUDGET: ${minutesLeft} minute(s) remain before this review's deadline — ` +
    `not enough for the ~${roundMinutes}-minute round being asked for plus ` +
    `the ${reserveMinutes}-minute reserve kept for its verification, ` +
    `compose-review and submission — so no further reverse-audit round will ` +
    `be built. This is the loop's termination rule, not an error: do not ` +
    `rebuild ${which} and do not relaunch auditors. A budget-stop marker has ` +
    `been recorded and compose-review will disclose it and cap the verdict ` +
    `itself; also add exactly this entry to unreviewedDimensions so the ` +
    `terminal report says it too — ` +
    `\`${budgetStopEntry(round)}\` — ` +
    `and proceed to Step 6. Verify the last round's findings ONLY through ` +
    `\`agent-prompt --role verify\` (never a hand-rolled agent) — it is gated ` +
    `on the compose floor and will refuse once too little time remains, ` +
    `leaving any still-\`[unverified]\` findings tagged for compose-review to ` +
    `cap; when the deadline is within that floor, stop waiting on any ` +
    `verifier batch still out and compose with the tags in hand. Do NOT ` +
    `re-verify findings already confirmed in earlier rounds, and do NOT ` +
    `invent a fresh re-verification pass. Then compose and submit — a ` +
    `review that stops here still reports everything it proved; a review ` +
    `that runs past its deadline is killed holding all of it.`
  );
}
