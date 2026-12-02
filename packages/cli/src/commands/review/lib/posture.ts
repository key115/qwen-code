/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// The plan-time reading of the round's posting posture (#10104).
//
// The posting floor itself resolves at compose time, where the previous
// posted round's number is in hand (`floorResolvesCritical`). But by then
// the round's SHAPE is spent: a re-review that was always going to post
// Criticals only has already run the full territory fan-out and the
// full-width reverse-audit waves over territory whose sub-Critical yield the
// floor defers wholesale. Measured on one long-lived PR, that shape cost a
// 3h13m round whose entire finder fan-out contributed nothing postable.
//
// So the capture command predicts the resolution from the same facts compose
// will read — the CLI-recorded invocation floor and the side file
// `pr-context` persisted — and predicts ONLY off the monotone arms, so the
// prediction cannot outrun the resolution:
//
// - an explicit/configured `critical` floor resolves `critical` at compose
//   unconditionally;
// - the round arm (`thisRound >= CRITICAL_FLOOR_ROUND`) reads the side
//   file's round, which is what compose's `prevRound` reads, and rounds
//   only grow — except that this reader also refuses a round the file
//   records as unattributed (see `resolveCriticalPosture`), where compose's
//   floor still engages on it: the prediction may under-claim, never
//   outrun;
// - the flat-trend arm reads the recorded streak: at or past
//   `FLAT_STREAK_TO_ENGAGE` compose's latch holds engagement on the recorded
//   value alone ("the pin is the latch"), so a streak at the bar today is a
//   floor resolved `critical` at compose.
//
// What it deliberately does NOT predict: a streak one measurement short of
// the bar (compose may advance it this round — this prediction stays
// conservative and the round keeps the full shape), and this round's own
// explicit `--severity-floor suggestion`, which reaches this reading through
// the same recorded invocation and turns the posture off. Every doubt state
// — no side file, an unreadable one, a round it cannot place — reads as "no
// posture", which is the ordinary full round.
//
// The alignment is closed from the other side too: the plan record this
// prediction produces is itself an arm of compose's floor resolution
// (`floorResolvesCritical`'s fix-audit arm), so even where compose cannot
// re-derive the arms this read predicted from — a context-unavailable
// round, a side file rewritten in between — the posting bar follows the
// shape the round already ran, and an explicit `suggestion` floor at
// compose still wins.
// 計画時に、そのラウンドでどの重大度の指摘を投稿するかを予測する（#10104）。
// 投稿の下限は、前回投稿のラウンド番号が分かる作成時に floorResolvesCritical が確定する。
// しかしそこまで待つと、Critical だけを投稿する再レビューでも、全領域の担当者と全幅の逆方向監査はすでに作業を終えている。
// ある長期間継続した PR では、3 時間 13 分かかったラウンドで、指摘を探した担当者全体から投稿可能なものが一つも出なかった。
// 取得時には作成時と同じ資料（CLI が記録した起動時の下限と pr-context の補助ファイル）を読み、確定結果を先取りしすぎないよう、後で覆らない条件だけで予測する。
// ① 明示指定や設定の critical は作成時も無条件に critical。
// ② thisRound が CRITICAL_FLOOR_ROUND 以上かは作成時の prevRound と同じファイルを読み、ラウンド数は増える一方である。
// ただし取得時は補助ファイルが出所不明と記録したラウンドを採用しない（作成時の下限はそれでも適用する）ため、予測は控えめになりうるが、先取りすることはない。
// ③ flatRounds が FLAT_STREAK_TO_ENGAGE に達していれば、作成時も記録済みの値だけで基準を維持する。
// あと 1 回なら今回の測定で達する可能性があっても予測せず、通常どおり全範囲をレビューする。
// 明示的な --severity-floor suggestion は起動記録を通じてこの方針を解除する。
// 補助ファイルがない、読めない、ラウンドを特定できないなど不確かな場合も通常の全範囲とする。
// 反対に作成時も計画の予測結果を floorResolvesCritical の fix-audit 分岐で参照する。
// 途中で補助ファイルが書き換わるなど根拠を再現できなくても、実際に実行した体制に投稿下限を合わせられる。
// 作成時の suggestion の明示指定は引き続き優先する。
//
// 【補足】このファイルの役割: レビューの「ラウンド（同じ PR への繰り返しレビュー回）」ごとに、
// Critical（重大）な指摘だけに絞って投稿する体制にするかを、計画段階（fetch-pr 実行時）に予測する。
// - resolveCriticalPosture() は commands/review/fetch-pr.ts から呼ばれ、結果は計画（plan）に記録される。
// - CRITICAL_FLOOR_ROUND / FLAT_STREAK_TO_ENGAGE は commands/review/compose-review.ts（投稿内容の作成時の確定判定）でも共有される。
// 用語: 「下限（floor）」= 投稿する指摘の最低重大度、「台帳（ledger）」= PR に埋め込まれた機械可読な前回までの記録。

import { streakOf } from './ledger.js';

/**
 * The `auto` floor's round schedule: from this round on it resolves
 * `critical`. One constant shared by compose's resolution and the capture
 * command's prediction, so the two cannot disagree about the schedule.
 */
// auto の下限を扱うラウンド規則。
// このラウンド以降は critical とする。
// 作成時の決定と取得時の予測で同じ定数を共有し、切り替え時点を一致させる。
export const CRITICAL_FLOOR_ROUND = 6;

/**
 * How many consecutive rounds of a not-falling first-time-finding rate
 * engage the severity floor ahead of the round-6 schedule (#9903).
 *
 * Two: one flat round is a step, two is the shortest window in which "the
 * rate is not falling" is an observation rather than a single step. The bar
 * is read off the ledger's `flatRounds` streak, which a round advances when
 * its OWN measured trend fires and resets when it falls — so reaching it
 * always takes two measured firing rounds; a carried or pinned streak never
 * adds. (Moved here from `compose-review` so the plan-time prediction and
 * the compose-time latch read one bar.)
 */
// 初出の指摘の割合が下がらない状態が何ラウンド続けば、第 6 ラウンドを待たずに重大度の下限を適用するか（#9903）。
// 横ばいが 1 回だけでは単一の変化なので、「下がっていない」と観測できる最短の 2 回を採る。
// 台帳の flatRounds は、各ラウンド自身の計測で条件を満たしたときだけ増え、割合が下がるとリセットされる。
// 引き継いだ値やその場で固定した値では回数を増やさない。
// 計画時と作成時に同じ基準を使うため compose-review から移した。
export const FLAT_STREAK_TO_ENGAGE = 2;

/** Why the capture resolved the critical posture, for the plan's record. */
// 取得時に Critical のみを対象とする方針を選んだ理由。
// 計画に記録する。
export type CriticalPostureCause = 'explicit' | 'round' | 'flat-trend';

/**
 * Resolve the round's posture at capture time, or null for the full shape.
 *
 * `recordedFloor` is the invocation's floor as `recordedSeverityFloor`
 * recovered it from the CLI-written args record — `undefined` when nothing
 * was recorded (the `auto` default). `sideLedger` is the parsed side file
 * `pr-context` wrote (`qwen-review-pr-<n>-prev-ledger.json`), `null` when
 * absent or unreadable; it is the same untrusted shape compose's own
 * recovery reads, so the round and streak take the same clamps.
 */
// 取得時にラウンドの方針を決め、通常の全範囲を使う場合は null を返す。
// recordedFloor は recordedSeverityFloor が CLI の引数記録から復元した起動時の下限で、記録がなければ undefined（既定の auto）。
// sideLedger は pr-context が書いた qwen-review-pr-<n>-prev-ledger.json の解析結果で、欠落または読み取り不能なら null。
// 作成側と同じ未検証の形式なので、ラウンド数と連続回数にも同じ制限を適用する。
// 【補足】判定の順序（戻り値は理由、null は通常の全範囲レビュー）:
//   1. 起動時の下限が 'suggestion' → null（体制を無効化）。'critical' → 'explicit'。
//   2. 補助ファイル（前回の台帳）がオブジェクトでなければ null。
//   3. 番号の出所が自分でない（foreign / 匿名の引き継ぎ）なら null。
//   4. 今回のラウンド（前回 round + 1）が CRITICAL_FLOOR_ROUND 以上 → 'round'。
//   5. 横ばいの連続回数（上限で丸めた値）が FLAT_STREAK_TO_ENGAGE 以上 → 'flat-trend'、それ以外 → null。
// 引数 `input: { ... }` は名前付き引数風に使うためのインラインのオブジェクト型（Java なら引数用クラスを作るところ）。
// sideLedger は unknown 型で受け取り、typeof 検査とアサーションで安全に読み出している（ファイル由来の未検証データのため）。
export function resolveCriticalPosture(input: {
  recordedFloor?: string;
  sideLedger: unknown;
}): CriticalPostureCause | null {
  if (input.recordedFloor === 'suggestion') return null;
  if (input.recordedFloor === 'critical') return 'explicit';
  // 【補足】ここから先は補助ファイル（前回の台帳）に基づく予測。外部ファイル由来なので形式を一つずつ検査する。
  const prev = input.sideLedger;
  if (typeof prev !== 'object' || prev === null) return null;
  const rec = prev as {
    round?: unknown;
    flatRounds?: unknown;
    foreign?: unknown;
    anonymousAdoption?: unknown;
    roundAdoptedAnonymously?: unknown;
  };
  // The counter is a SHARED id space (`pr-context`: "the round counter is a
  // shared id space, and the anchor was already stripped at the seam for a
  // foreign winner"), so a round number can be another account's — or one
  // an anonymous walk adopted because it could not ask whose it was. The
  // file records both. Before the fix-audit shape (#10104) such a counter
  // moved only the posting FLOOR; with the shape, the same counter buys
  // less review WORK — the territory fan-out forced on, the round-cap tier
  // flipped, and a non-delta chunk leaving the wave after one dry launch
  // with no cold check and no return path.
  //
  // So the two arms that read the counter refuse it where its provenance
  // is not this account's. The `explicit` arm above is unconditioned: it
  // reads the operator's own CLI-written invocation record, not this file.
  // Same direction as the flat arm's clamp below — a number nobody can
  // attribute engages nothing.
  //
  // Three flags, because the file records two different adoptions. An
  // anonymous WHOLE write adopts the list and its counter together
  // (`anonymousAdoption`); an anonymous counter-ADVANCE keeps this account's
  // own list and adopts only the counter (`roundAdoptedAnonymously`,
  // #10136 R24-1). Reading the list flag alone let the second shape engage
  // the posture on a round number nobody vouched.
  // ラウンド番号は共通の番号空間を使うため、他のアカウントが得た番号や、匿名の探索が出所を確かめられずに採用した番号の場合がある。
  // 補助ファイルにはその両方を記録する。
  // fix-audit の体制を導入する前（#10104）は番号が投稿下限にしか影響しなかったが、現在は領域別の分担を強制し、ラウンド上限の段階を変え、差分外のチャンクでは 1 回の空振りで再確認も復帰もなく監査から外すなど、作業量も減る。
  // そこでカウンターを使う 2 つの分岐は、番号の出所が自分のアカウントでない場合には採用しない。
  // 上の explicit 分岐は利用者自身の CLI 起動記録を読むため無条件。
  // 下の横ばい判定と同じく、出所を確かめられない値を根拠にしない。
  // フラグが 3 個あるのは引き継ぎが 2 種類あるためで、匿名で全体を記録した場合は一覧とカウンターをともに引き継ぐ（anonymousAdoption）。
  // 匿名でカウンターだけを進めた場合は自分の一覧を維持してカウンターのみ引き継ぐ（roundAdoptedAnonymously、#10136 R24-1）。
  // 一覧のフラグだけを見ると後者で出所不明の番号が使われてしまう。
  if (
    rec.foreign === true ||
    rec.anonymousAdoption === true ||
    rec.roundAdoptedAnonymously === true
  ) {
    return null;
  }
  // 【補足】round は正の整数のときだけ採用し、それ以外は 0（＝不明）として扱う。
  // 判定は「今回のラウンド = 前回の round + 1」で行うため、下の比較は `round + 1` になっている。
  const round =
    typeof rec.round === 'number' &&
    Number.isInteger(rec.round) &&
    rec.round > 0
      ? rec.round
      : 0;
  if (round === 0) return null;
  if (round + 1 >= CRITICAL_FLOOR_ROUND) return 'round';
  // Clamped to the honest maximum exactly as compose's read is: the signal
  // that advances the streak gates on round >= 3, so at round N no honest
  // run carries more than N - 2, and a planted file claiming more would
  // engage the posture off rounds the signal never measured.
  // 作成側と同じく、実際に成立しうる最大値に制限する。
  // 連続回数を増やす条件を評価するのは第 3 ラウンド以降なので、第 N ラウンドで正規の値は N − 2 を超えない。
  // それ以上を受け入れると、計測していないラウンドで方針を切り替えてしまう。
  // 【補足】streakOf（ledger.ts）は非負整数なら上限付きで返し、それ以外は undefined。`?? 0` で 0 にそろえる。
  const flat = Math.min(streakOf(rec.flatRounds) ?? 0, Math.max(round - 2, 0));
  return flat >= FLAT_STREAK_TO_ENGAGE ? 'flat-trend' : null;
}
