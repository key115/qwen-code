/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// 【補足】このファイルの役割: `/review` の計画（plan）に「どの差分テキストを、どの区画（chunk）に分けたか」
// の識別情報（SelectionIdentity: 2 つの SHA-256 ダイジェスト）を記録・照合する。
// - 書き込み: lib/report.ts の buildPlanReport() が buildSelectionIdentity() で plan の `selection` に記録する。
// - 照合: lib/coverage.ts（check-coverage の確認範囲検査）が selectionDrift() で、現在の差分ファイルと比較する。
// 不一致は例外ではなく説明文字列として返し、呼び出し側がレポートに開示する（後述の設計意図を参照）。

// The identity of a review's selected scope — the denominator, bound to the
// bytes it was computed from.
//
// A plan's `chunks[]` are line ranges **into the diff file**, and coverage is
// checked by re-reading the plan from its path long after the agents ran. The
// only thing tying the plan the agents were dispatched from to the plan the
// check reads is the plan file's mtime (`runEpochMs`), which fences the prompt
// records but says nothing about the DIFF: rewrite the diff after planning —
// a re-capture, a concurrent session, a `git diff` re-run in the worktree —
// and every chunk id still matches while the lines behind it have moved. The
// review then certifies chunk 7 as read, and the agent read a different
// chunk 7.
//
// So the plan records what it was computed from. `sourceArtifactSha256` is the
// diff text's digest; `selectionSha256` is the digest of the chunk boundaries
// themselves, which catches a plan re-chunked in place at the same size.
//
// NOT a duplicate of `fetch-pr`'s `diffSha256`, though both digest "the diff".
// Three differences, each load-bearing:
//
//   - **Who writes it.** `diffSha256` is written by `fetch-pr` alone. A
//     local-diff or file-path review goes through `capture-local` or
//     `plan-diff` and has never had a content identity at all — which is
//     exactly the population this check is for, since those are the plans
//     whose diff file sits in a working tree that keeps changing.
//   - **Who reads it.** `diffSha256` is read by `assessResume`, to decide
//     whether a `--resume` may credit the previous attempt. Nothing consults
//     it at coverage time, so a diff that changed *within* one run is
//     invisible to it.
//   - **What it digests.** `diffSha256` is over the raw BYTES git produced,
//     deliberately, so a latin1 or binary-adjacent diff still names what was
//     written. This digests the decoded TEXT — because the text is what
//     `buildDiffPlan` chunked, and the question here is whether the chunk
//     boundaries still describe their input. For a UTF-8 diff the two agree;
//     where they diverge, each is right about its own question.
// レビューに選んだ範囲、すなわち確認率の分母を、それを求めた差分に結び付けて識別する。
// 計画の `chunks[]` は差分ファイル内の行範囲であり、エージェントの実行後に計画を読み直して確認範囲を検査する。
// 従来、起動時と確認時の計画を結んでいたのは計画ファイルの mtime（`runEpochMs`）だけで、プロンプト記録を区切ることはできても差分の中身は分からなかった。
// 再取得、並行セッション、作業ツリーでの `git diff` 再実行などで差分が変われば、区画 ID は同じでも行の内容が移動し、実際に読んだ区画7とは別の区画7を確認済みとする恐れがある。
// そこで `sourceArtifactSha256` に差分テキストのダイジェスト、`selectionSha256` に区画の境界のダイジェストを記録する。
// 後者は総量が変わらず区画を分割し直した場合も識別する。
// fetch-pr の `diffSha256` との違いは三つある。
// まず、そちらを書くのは fetch-pr だけだが、変化し続ける作業ツリーに差分を置くローカルやファイル指定のレビューは capture-local や plan-diff を通るため、従来は内容を識別する値がなかった。
// 次に、そちらを読むのは --resume で前回の結果を採用できるか決める assessResume であり、同一実行中の変化を確認範囲の検査では検出しない。
// 最後に、diffSha256 は latin1 やバイナリに近い差分も識別するために Git の生のバイトを対象とするが、ここでは buildDiffPlan が分割したデコード済みテキストと境界の対応を確かめる。
// UTF-8 の差分なら一致し、異なる場合もそれぞれが確かめたいものを適切に表す。

import { createHash } from 'node:crypto';
import type { DiffChunk } from './diff-plan.js';

/**
 * The three fields a selection is made of. Narrower than `DiffChunk` on
 * purpose: the coverage reader holds the plan as parsed JSON, not as the
 * planner's type, and the digest reads nothing else.
 */
// 選択した区画を表す三つのフィールド。
// 【補足】`Pick<T, K>` は型 T からプロパティ K だけを抜き出した新しい型を作るユーティリティ型
// （Java には直接の対応がなく、DTO を手で別定義するのに近い）。
// 確認範囲を読む側が扱うのは計画作成側の型ではなく解析済みの JSON で、ダイジェストにも他の値は不要なので、意図的に `DiffChunk` より狭く定義する。
export type SelectionChunk = Pick<DiffChunk, 'id' | 'startLine' | 'endLine'>;

/** Bumped when a field's meaning changes, so a reader can refuse what it cannot read. */
// フィールドの意味が変わったらバージョンを上げ、解釈できない読み取り側が拒否できるようにする。
export const SELECTION_SCHEMA_VERSION = 'qwen.review-selection/v1';

export interface SelectionIdentity {
  // 【補足】`typeof 定数` は値ではなく型の位置で使うと、その定数のリテラル型（ここでは文字列
  // 'qwen.review-selection/v1' そのもの）になる。他のバージョン文字列は型エラーになる。
  schemaVersion: typeof SELECTION_SCHEMA_VERSION;
  /** sha256 of the diff text the chunk line-ranges index into. */
  // 区画の行範囲が指す差分テキストの SHA-256。
  sourceArtifactSha256: string;
  /**
   * sha256 over the canonical `[id, startLine, endLine]` triples, in id order
   * — see `selectionDigest`.
   *
   * The only statement of the chunk list the identity carries, on purpose. A
   * recorded chunk count cannot disagree once this matches — the canonical
   * form is injective, so equal digests mean an identical triple list, hence
   * an identical length — and a recorded line count would duplicate the
   * plan's own `diffLines` without anything checking it. A field nothing
   * reads is a field that can only ever be wrong.
   */
  // ID 順に正規化した `[id, startLine, endLine]` の組の SHA-256（`selectionDigest` 参照）。
  // 識別情報が持つ区画一覧の情報はこれだけ。
  // 正規形式では異なる組の一覧が同じ表現にならないため、一致すれば一覧も件数も等しく、区画数の別記録は不要。
  // 行数も計画の `diffLines` と重複し、誰も検査しない値を増やすと不整合の原因になる。
  selectionSha256: string;
}

/** What `sha256` below writes: 64 lower-case hex digits, and nothing else. */
// 以下の `sha256` が出力する形式。
// 小文字の16進数64桁のみ。
// 【補足】戻り値型 `v is string` は型ガード（type guard）。true を返した後の分岐では、
// コンパイラが v を string 型として扱う（Java の instanceof パターンマッチに近い）。
const isSha256 = (v: unknown): v is string =>
  typeof v === 'string' && /^[0-9a-f]{64}$/.test(v);

const sha256 = (s: string): string =>
  createHash('sha256').update(s, 'utf8').digest('hex');

/**
 * The digest of a chunk list.
 *
 * Sorted by id, so two plans that differ only in the ORDER their chunks were
 * emitted hash the same — the selection is a set of ranges, not a sequence —
 * while any change to a boundary, an id, or the count changes the digest.
 *
 * The canonical form is JSON, not a hand-joined string: hand-joined, a field
 * that is not a number could carry the separator and fold two chunks into
 * one spelling. Over what callers actually pass it is injective — the
 * writers pass the planner's integers, and `selectionDrift` refuses a parsed
 * plan whose boundaries are not finite numbers before it digests one (ids
 * are `readPlan`'s to vouch for: it refuses any that is not a unique
 * integer).
 *
 * Changing this form changes every digest, and a plan an older build wrote
 * would then read as "edited after it was written" — so it is pinned by a
 * golden vector in the test, and a change to it owes a new
 * `SELECTION_SCHEMA_VERSION`.
 */
// 区画一覧のダイジェスト。
// 対象は範囲の集合なので ID 順に並べてハッシュを取り、同じ区画の出力順だけが違う計画は一致する。
// 境界、ID、件数を変えれば結果も変わる。
// 手作業で区切りを付けた文字列では数値でない項目に区切りを入れて二つの区画を一つの表記にできるので、正規形式は JSON を使う。
// 実際の入力に対して対応は一意。
// 書き込み側は計画の整数を渡し、読み取り側の `selectionDrift` は有限な数ではない境界をハッシュ前に拒否する。
// ID は `readPlan` が重複のない整数であることを確かめる。
// この形式を変えると古い計画が「記録後に編集された」と扱われるため、テストに既知の入力・出力を固定し、変更するなら `SELECTION_SCHEMA_VERSION` も更新する。
export function selectionDigest(chunks: readonly SelectionChunk[]): string {
  const canonical = JSON.stringify(
    [...chunks]
      .sort((a, b) => a.id - b.id)
      .map((c) => [c.id, c.startLine, c.endLine]),
  );
  return sha256(canonical);
}

// 【補足】差分テキストと区画一覧から SelectionIdentity を作る。
// 呼び出し元: lib/report.ts の buildPlanReport()（plan JSON の `selection` フィールドになる）。
export function buildSelectionIdentity(
  diffText: string,
  chunks: readonly SelectionChunk[],
): SelectionIdentity {
  return {
    schemaVersion: SELECTION_SCHEMA_VERSION,
    sourceArtifactSha256: sha256(diffText),
    selectionSha256: selectionDigest(chunks),
  };
}

/**
 * What a reader found when it checked a plan's identity against reality, or
 * `null` when everything matched.
 *
 * A string rather than a thrown error **on purpose, for now**. The failure this
 * detects has never been measured in a real run — it is derived from how the
 * pieces fit, not from an incident — and a check that has never fired is a
 * check whose false-positive rate is unknown. Turning an unmeasured predicate
 * into a hard refusal is how a review pipeline acquires a way to fail on
 * correct input. So this reports, callers disclose, nothing caps, and the
 * decision to make it fatal waits on runs that show how often it fires.
 *
 * The reasons are worded for an operator, because the repair is an operator's:
 * re-capture the diff and re-plan. Nothing an agent does can fix it.
 */
// 計画の識別情報と実物を照合した結果を説明する文字列。
// 一致なら `null`。
// 現段階では例外にしない。
// この不一致は構造上起き得ると判断したもので、実運用で観測したものではなく、誤検知率が分からない。
// すぐ強制停止にすると正しい入力でもレビューが失敗しかねないため、検出を報告して呼び出し元が開示するだけとし、判定を制限しない。
// 強制停止にするかは実際の頻度を見て決める。
// 修復は運用者が差分を再取得して計画を作り直す必要があり、エージェントには直せないので、メッセージも運用者向けに書く。
export type SelectionDrift = string | null;

/**
 * Check a plan's recorded identity against the diff on disk now.
 *
 * `identity` absent is not drift: a plan written by a CLI that predates this
 * field is old, not wrong, and a review must not narrate a defect at every
 * reader on every pre-existing plan. An identity present but from an unknown
 * schema IS reported — a reader that cannot interpret a field must say so
 * rather than skip it silently: silently ignoring a future schema is how a
 * check stops running without anyone noticing it stopped.
 */
// 記録済みの計画の識別情報を、現在のディスク上の差分と比較する。
// `identity` がなければ、このフィールドを持たない古い CLI の計画かもしれず、そのたびに不具合として報告しない。
// 値があってスキーマを認識できない場合は必ず知らせる。
// 将来のスキーマを無視して検査自体が黙って行われなくなるのを防ぐため。
export function selectionDrift(
  identity: unknown,
  actualDiffText: string,
  actualChunks: readonly SelectionChunk[],
): SelectionDrift {
  // 【補足】判定の順序: 1) 識別情報なし→問題なし 2) オブジェクトでない 3) スキーマ不明
  // 4) ダイジェストの形式不正 5) 区画境界が数値でない 6) 差分テキストの変化 7) 区画境界の変化。
  // 「読めない」系（2〜5）を先に判定し、差分変化（6）と誤報告しないようにしている。
  // 呼び出し元: lib/coverage.ts（差分ファイルを読み直した後に呼ぶ）。
  if (identity === undefined || identity === null) return null;
  if (typeof identity !== 'object' || Array.isArray(identity)) {
    return (
      'the plan carries a `selection` field that is not an object, so this ' +
      'build cannot read it — re-plan'
    );
  }
  // 【補足】`as` は型アサーション（実行時の検査なしでコンパイラに型を伝えるだけ。Java のキャストと違い
  // ClassCastException は起きない）。`Partial<T>` は全プロパティを省略可能にした型で、以下で各値を検査する。
  const id = identity as Partial<SelectionIdentity>;
  if (id.schemaVersion !== SELECTION_SCHEMA_VERSION) {
    // The value found is not echoed: it is plan JSON — a file anything can
    // write — and this string is printed to a terminal and relayed by an
    // orchestrator. `JSON.stringify` would stop a newline, not a bidi
    // override or five megabytes.
    // 読み取った値はそのまま出力しない。
    // 任意の内容を書ける計画の JSON が出所で、文字列は端末に表示され、オーケストレーターにも伝わる。
    // JSON.stringify で改行はエスケープできても、双方向制御文字や5メガバイトの出力までは防げない。
    return (
      'the plan\u2019s selection identity is of a schema this build cannot ' +
      `read (it knows ${SELECTION_SCHEMA_VERSION}) — re-plan with this build`
    );
  }
  if (!isSha256(id.sourceArtifactSha256) || !isSha256(id.selectionSha256)) {
    // Named for what it is, not read as drift: a digest that is missing, not
    // a string, or not a sha256 — empty, truncated, re-cased — is an identity
    // this build cannot read — hand-edited or
    // half-written — and comparing `undefined` against the actual hash
    // reported it as "the diff file has changed", sending the operator to
    // re-capture a diff that never moved.
    // ダイジェストが欠落、文字列以外、または SHA-256 の形式でない場合（空、途中まで、大小文字違いなど）は、このビルドで識別情報を読めないと報告する。
    // 手編集や書き込み途中の値であり、差分の変化を示すものではない。
    // 従来は undefined と実ハッシュを比較して、変わっていない差分を再取得するよう促していた。
    return (
      'the plan\u2019s selection identity is missing its digests or carries ' +
      'one that is not a sha256, so this ' +
      'build cannot read it — re-plan'
    );
  }
  // The reader hands over chunks it PARSED, and only their ids have been
  // checked by then. A boundary that is not a finite number has no digest
  // worth comparing — JSON folds a missing one, `null` and `Infinity`
  // together, and a deeply nested object overflows the serialiser — so it is
  // named as what it is rather than digested.
  // 読み取り側が渡すのは解析した区画で、この時点で確認済みなのは ID だけ。
  // 境界が有限な数でなければ比較すべきダイジェストはない。
  // JSON は欠落、null、Infinity を区別できず、深く入り組んだオブジェクトならシリアライズも失敗し得るため、ハッシュを取らず境界の異常をそのまま報告する。
  if (
    !actualChunks.every(
      (c) => Number.isFinite(c.startLine) && Number.isFinite(c.endLine),
    )
  ) {
    return (
      'the plan carries a chunk whose line range is not a pair of numbers, ' +
      'so its boundaries cannot be checked against the recorded identity — ' +
      're-plan'
    );
  }
  const actualSource = sha256(actualDiffText);
  if (id.sourceArtifactSha256 !== actualSource) {
    return (
      'the diff file has changed since the plan was written, so the chunk ' +
      'line-ranges no longer point at the lines they were planned over — ' +
      're-capture the diff and re-plan'
    );
  }
  const actualSelection = selectionDigest(actualChunks);
  if (id.selectionSha256 !== actualSelection) {
    return (
      'the plan’s chunk boundaries do not match the identity recorded ' +
      'beside them, so the plan was edited after it was written — re-plan'
    );
  }
  return null;
}
