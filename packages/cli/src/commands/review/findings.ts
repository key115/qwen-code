/**
 * @license
 * Copyright 2026 Qwen Team
 * SPDX-License-Identifier: Apache-2.0
 */

// `qwen review findings`: the review's findings as data, and the per-finding
// outcome ledger `--fix` writes back into it.
//
// Everything else in this pipeline that matters is already a computed artifact —
// the diff plan, the coverage report, the resolved anchors, the verdict — and the
// findings were the conspicuous exception: prose in a terminal, re-typed into the
// saved report, re-typed again into the review JSON. Three transcriptions of the
// same list, and this skill's own history is a catalogue of what transcription
// does (a Critical that changed severity between two sections of one review; an
// aggregate that lost its per-location anchors on the way to `resolve-anchors`
// and took the whole batch down with it).
//
// Two jobs, and the second is the reason the first exists:
//
//  1. **Canonicalize.** One id per finding, one ordering, one severity spelling,
//     a `shortSummary` short enough for a list UI, counts nobody recomputes by
//     hand. Downstream reads the artifact instead of the prose.
//
//  2. **Account for every finding after `--fix`.** When the fixer has run, every
//     finding must come back carrying an outcome — `fixed`, `skipped`, or
//     `no_change_needed` — and this command **refuses an outcome set that does
//     not cover all of them**. That refusal is the whole point. A fixer that
//     applies six of nine findings and reports six has not lied about any one of
//     them; it has silently shortened the list, and the reader has no way to see
//     the three that fell off. Partial coverage is the failure mode, so partial
//     coverage is the error.
//
// 日本語
// `qwen review findings`: レビューの指摘（findings）をデータとして扱い、`--fix` が書き戻す指摘ごとの結果台帳（outcome ledger）を管理する。
//
// このパイプラインで重要な他のものはすべてすでに計算された成果物である（差分プラン、カバレッジレポート、解決済みアンカー、判定）。
// 指摘だけが目立つ例外で、端末上の文章として出され、保存レポートに打ち直され、レビュー JSON に再度打ち直されていた。
// 同じリストを 3 回書き写していたわけで、このスキル自身の歴史は書き写しが何をもたらすかの目録である（1 つのレビューの 2 つの
// セクションで重大度が変わった Critical、`resolve-anchors` に渡る途中で場所ごとのアンカーを失いバッチ全体を巻き添えにした集約指摘）。
//
// 仕事は 2 つあり、2 つ目が 1 つ目の存在理由である:
//
//  1. **正規化（Canonicalize）。** 指摘ごとに 1 つの ID、1 つの並び順、1 つの重大度表記、リスト UI に十分短い `shortSummary`、
//     誰も手で再計算しない件数。下流は文章ではなくこの成果物を読む。
//
//  2. **`--fix` 後にすべての指摘を説明する。** 修正担当（fixer）が実行された後、すべての指摘は結果（`fixed`、`skipped`、
//     `no_change_needed`）を持って戻らなければならず、このコマンドは**すべてを網羅しない結果の集合を拒否する**。
//     その拒否こそが要点である。9 件中 6 件を適用して 6 件を報告する修正担当は、どの 1 件についても嘘はついていないが、
//     黙ってリストを短くしており、読み手には抜け落ちた 3 件を見る手段がない。部分的な網羅こそが失敗のかたちなので、
//     部分的な網羅をエラーにする。
//
// 【補足】このファイルの役割: 指摘 JSON の検証（validateFindings）・並べ替え（sortFindings）・件数集計（buildReport）・
// 修正結果の適用（validateOutcomes / applyOutcomes）・アンカー要求の生成（anchorRequestsFor）を提供し、
// `qwen review findings` サブコマンド（findingsCommand、packages/cli/src/commands/review.ts で登録）として公開する。
// 型と検証関数は compose-review.ts、save-artifact.ts、agent-prompt.ts、publish-assets.ts からも import される。
// 列挙値の定義本体は packages/core/src/tools/report-findings.ts（report_findings ツールの契約）にある。

import type { CommandModule } from 'yargs';
import {
  existsSync,
  readFileSync,
  writeFileSync,
  mkdirSync,
  lstatSync,
  realpathSync,
} from 'node:fs';
import type { Stats } from 'node:fs';
import { dirname, resolve, sep } from 'node:path';
import {
  FINDING_SEVERITIES,
  FINDING_CONFIDENCES,
  FINDING_OUTCOMES,
  FINDING_SOURCES,
  FINDING_DIRECTIONS,
  FINDING_BASELINES,
  compressFindingSummary,
} from '@qwen-code/qwen-code-core';
import { writeStdoutLine, writeStderrLine } from '../../utils/stdioHelpers.js';
import type { AnchorRequest } from './lib/anchors.js';
import { isSameFile } from './lib/same-file.js';

// These four lists are DEFINED in core (`core/src/tools/report-findings.ts`,
// the `report_findings` tool's contract) and re-exported here under this
// module's historical names. They still have one further deliberate consumer:
// the Web Shell review renderer
// (packages/web-shell/client/components/artifacts/CodeReviewArtifactDetail.tsx)
// is a browser bundle that cannot import Node-side packages, keeps its own
// copy, and fails closed on any value it does not know — so a value added in
// core breaks rendering of every saved artifact that carries one. Update the
// renderer copy in the same change.
//
// 日本語
// これら 4 つのリストは core（`core/src/tools/report-findings.ts`、`report_findings` ツールの契約）で「定義」され、
// ここではこのモジュールの歴史的な名前で再 export している。意図的な消費者がもう 1 つある: Web Shell のレビュー描画処理
// （packages/web-shell/client/components/artifacts/CodeReviewArtifactDetail.tsx）はブラウザ向けバンドルで Node 側の
// パッケージを import できないので自前のコピーを持ち、知らない値はフェイルクローズする。そのため core に値を追加すると、
// その値を持つ保存済み成果物の描画がすべて壊れる。描画側のコピーも同じ変更で更新すること。
/** The severity ladder, most severe first — this array IS the sort order. （重大度の段階。最も重いものが先頭で、この配列の順序がそのままソート順） */
// 【補足】`(typeof SEVERITIES)[number]` は配列の要素型を取り出す書き方。core 側が `as const` の読み取り専用タプルなので、
// 結果は 'Critical' | 'Suggestion' | ... のような文字列リテラルのユニオン型になる（Java の enum に相当する使い方）。
export const SEVERITIES = FINDING_SEVERITIES;
export type Severity = (typeof SEVERITIES)[number];

export const CONFIDENCES = FINDING_CONFIDENCES;
export type Confidence = (typeof CONFIDENCES)[number];

/**
 * What happened to a finding once the fixer ran.
 *
 * `no_change_needed` is not a synonym for `skipped`, and collapsing the two is
 * how a review quietly retracts a finding: `skipped` says "real, not applied"
 * and stays on the reader's plate; `no_change_needed` says "this was wrong, or
 * already handled" and takes it off. They are different claims about the code,
 * so they are different words, and the fixer has to pick one.
 *
 * 日本語
 * 修正担当が実行された後、指摘がどうなったか。
 *
 * `no_change_needed` は `skipped` の同義語ではなく、両者をまとめることはレビューが指摘を黙って撤回する手口になる。
 * `skipped` は「本物だが適用していない」で読み手の手元に残り、`no_change_needed` は「誤りだった、または対応済み」で
 * 手元から外れる。コードについての主張が異なるので語も異なり、修正担当はどちらかを選ばなければならない。
 */
export const OUTCOMES = FINDING_OUTCOMES;
export type Outcome = (typeof OUTCOMES)[number];

/** Where a finding came from — the tag that decides whether it was verified. （指摘の出どころ。検証済みかどうかを決めるタグ） */
export const SOURCES = FINDING_SOURCES;
export type Source = (typeof SOURCES)[number];

/**
 * A Critical's two decision axes (#10291) — defined in core beside the
 * other lists. The convergence posture reads them: at a resolved `critical`
 * floor a Critical that is `fails-closed` AND `new-surface` is recorded
 * rather than requested, exactly like a Suggestion; every other Critical
 * posts. The renderer keeps no copy — it ignores the fields — so neither
 * list is in the vocabulary snapshot the four above are.
 *
 * 日本語
 * Critical の 2 つの判断軸（#10291）。他のリストと並んで core で定義される。収束姿勢（convergence posture）がこれを読む:
 * `critical` の下限が決まっているとき、`fails-closed` かつ `new-surface` の Critical は Suggestion と同様に
 * 変更要求ではなく記録にとどめ、それ以外の Critical は投稿する。描画処理はコピーを持たない（これらのフィールドを無視する）ので、
 * どちらのリストも上の 4 つのような語彙スナップショットには含まれない。
 */
export const DIRECTIONS = FINDING_DIRECTIONS;
export type Direction = (typeof DIRECTIONS)[number];
export const BASELINES = FINDING_BASELINES;
export type Baseline = (typeof BASELINES)[number];

/** One location a finding applies to. A pattern aggregate carries several. （指摘が当てはまる 1 つの場所。パターン集約の指摘は複数持つ） */
export interface FindingLocation {
  file: string;
  line?: number;
  /** The verbatim snippet `resolve-anchors` turns into a line number. （`resolve-anchors` が行番号に変換する逐語のコード片） */
  anchor?: string;
}

// 【補足】1 件の指摘を表すデータ構造。validateFindings() が生の JSON からこの形に正規化する。
// `?:` 付きのプロパティは省略可能（undefined になりうる）で、Java の null 許容フィールドに近い。
export interface Finding {
  id: string;
  severity: Severity;
  confidence: Confidence;
  source: Source;
  /** One sentence stating the defect. （欠陥を述べる 1 文） */
  summary: string;
  /** `summary` compressed to <= 60 characters, for a list UI. （リスト UI 用に 60 文字以下に縮めた `summary`） */
  shortSummary: string;
  /** The concrete trigger and wrong outcome — the finding's evidence. （具体的な発生条件と誤った結果。指摘の証拠） */
  failureScenario: string;
  /**
   * The executed evidence that settled the verdict (a probe's two sides, an
   * A/B's quoted pair, a sweep count) — or the verifier's
   * `not run — <reason>` line. Carried as data so the report and the comment
   * bodies quote one recorded string instead of transcribing it twice more.
   *
   * 日本語
   * 判定を確定させた実行済みの証拠（プローブの両側、A/B 比較で引用したペア、走査の件数）、または検証者の
   * `not run — <reason>` 行。データとして持つので、レポートとコメント本文は記録された 1 つの文字列を引用し、さらに 2 回書き写さずに済む。
   */
  witness?: string;
  suggestedFix?: string;
  /**
   * The test that must go red if the fix is removed — the file and the
   * behaviour it pins, or `N/A` when the fix adds no guard, branch or
   * behaviour a test can pin.
   *
   * `witness` is the reviewer's evidence that the defect is real; this is the
   * ACCEPTANCE CRITERION handed to whoever fixes it, and the two are not
   * interchangeable. It exists because the fix round is the review loop's
   * largest source of its own next round: measured across six multi-round
   * pull requests, roughly a third of every post-first-round finding was
   * introduced by the fix immediately preceding it, and the dominant shape
   * was a guard or branch added with no test of its own. Carried as data for
   * the same reason `witness` is — the report and the comment body quote one
   * recorded string instead of transcribing it twice more.
   *
   * 日本語
   * 修正を取り除いたら失敗（red）しなければならないテスト。ファイルとそれが固定する振る舞い、または修正がテストで固定できる
   * ガード・分岐・振る舞いを追加しない場合は `N/A`。
   *
   * `witness` は欠陥が本物であることのレビュアーの証拠で、こちらは修正する人に渡す「受け入れ基準」であり、両者は交換できない。
   * これが存在するのは、修正ラウンドがレビューループの次のラウンドの最大の発生源だからである。複数ラウンドの 6 つの PR で計測すると、
   * 初回以降のラウンドの指摘のおよそ 3 分の 1 は直前の修正が持ち込んだもので、主な形は自身のテストのないガードや分岐の追加だった。
   * `witness` と同じ理由でデータとして持つ（レポートとコメント本文は記録された 1 つの文字列を引用する）。
   */
  fixWitness?: string;
  /**
   * An existing fact the fix must not violate, with its source — the quoted
   * constant or a `file:line`: a configured limit any new bound must stay
   * within, a second site that reads the field a shape change touches, a
   * uniqueness a newly shared resource's key currently guarantees.
   *
   * `fixWitness` pins the fix's CLAIM — does it do what it says. This pins
   * the fix's PREMISES — do the assumptions it newly introduces hold. Those
   * are a different defect class and pass a witnessed test cleanly: two
   * Criticals on one merged fix each had the test that reds without the
   * guard, and were still wrong — a hand-picked lineage cap below the
   * user-configurable `MAX_SUBAGENT_DEPTH_LIMIT`, and a shared registry that
   * broke a `callId` uniqueness relied on elsewhere (#10153).
   *
   * Absence is the whole signal: there is no `N/A` form, because an empty
   * constraint carries no information and would lengthen every comment, so
   * the validator drops a literal `N/A` rather than carrying it.
   *
   * 日本語
   * 修正が破ってはならない既存の事実と、その出典（引用した定数または `file:line`）。例: 新しい上限が収まるべき設定済みの制限、
   * 形の変更が触れるフィールドを読む別の箇所、新たに共有するリソースのキーが現在保証している一意性。
   *
   * `fixWitness` は修正の「主張」（言うとおりに動くか）を固定し、こちらは修正の「前提」（新たに持ち込む仮定が成り立つか）を固定する。
   * これらは別種の欠陥で、証拠付きのテストを難なく通過してしまう。マージされた 1 つの修正に対する 2 件の Critical は、どちらも
   * ガードなしで失敗するテストを持っていたのに誤っていた（利用者が設定できる `MAX_SUBAGENT_DEPTH_LIMIT` より低く手で選んだ
   * 系譜の上限と、他所が依存していた `callId` の一意性を壊した共有レジストリ。#10153）。
   *
   * 「ないこと」自体が唯一の信号である。`N/A` 形は存在しない。空の制約は情報を持たず、すべてのコメントを長くするだけなので、
   * 検証処理は文字どおりの `N/A` を保持せずに捨てる。
   */
  fixConstraint?: string;
  /** Free-form kebab-case tag (`correctness`, `security`, `test-coverage`, …). （自由形式の kebab-case のタグ） */
  category?: string;
  /**
   * Which way a Critical fails, stated by the verifier off its witness:
   * `certifies-falsely` (a wrong result presented as correct) or
   * `fails-closed` (refuses, wedges or degrades without one). Absent when
   * the witness could not settle it — and absence never classifies.
   *
   * 日本語
   * Critical がどちらの向きに失敗するか。検証者が証拠から述べる: `certifies-falsely`（誤った結果を正しいとして示す）または
   * `fails-closed`（誤った結果は出さずに、拒否・停止・劣化する）。証拠で決められなければ存在せず、ない場合に分類されることはない。
   */
  direction?: Direction;
  /**
   * What a Critical is measured against, off the same evidence:
   * `regression` (the merge base handled the trigger) or `new-surface` (the
   * failing path does not exist at the merge base). Absent like `direction`.
   *
   * 日本語
   * Critical を何と比べて測るか（同じ証拠から）: `regression`（merge base ではその発生条件を扱えていた）または
   * `new-surface`（失敗する経路が merge base には存在しない）。`direction` と同様に、決められなければ存在しない。
   */
  baseline?: Baseline;
  /** Every location, in report order. A standalone finding has exactly one. （レポート順のすべての場所。単独の指摘はちょうど 1 つ持つ） */
  locations: FindingLocation[];
  /**
   * Local evidence-image paths attached by the review (screenshots, rendered
   * output). Published to the designated assets repo by `publish-assets`,
   * which weaves the resulting URLs into `assets`.
   *
   * 日本語
   * レビューが添付したローカルの証拠画像のパス（スクリーンショット、描画結果）。`publish-assets` が指定のアセット用リポジトリに
   * 公開し、得られた URL を `assets` に織り込む。
   */
  assetFiles?: string[];
  /** Commit-pinned URLs of published evidence images (see `publish-assets`). （公開済み証拠画像の、コミットを固定した URL） */
  assets?: string[];
  /** Set only after the fixer ran. （修正担当の実行後にだけ設定される） */
  outcome?: Outcome;
  /** The fixer's reason, carried from the ledger — mainly for `skipped`. （台帳から引き継いだ修正担当の理由。主に `skipped` 用） */
  outcomeNote?: string;
  /**
   * Set when `--test-delta` lowered this finding's severity: the test file the
   * measurement matched. Structured, not prose only — the sibling command makes
   * the same argument about its own budget skips, and for the same reason. A
   * later round reads the artifact, not the paragraph, so a hold discoverable
   * only by substring-matching `failureScenario` is a hold the round ledger
   * cannot see, and it re-files the finding at whatever severity it likes.
   *
   * 日本語
   * `--test-delta` がこの指摘の重大度を下げたときに設定される（計測が一致したテストファイル）。文章だけでなく構造化して持つ。
   * 兄弟コマンドも自身の予算によるスキップについて同じ理由で同じ主張をしている。後のラウンドは段落ではなく成果物を読むので、
   * `failureScenario` の部分文字列一致でしか見つからない保留は、ラウンド台帳から見えない保留であり、
   * 後のラウンドは好きな重大度でその指摘を再提出してしまう。
   */
  heldByMeasurement?: { file: string };
}

// 【補足】`findings` コマンドの出力（および save-artifact などが扱う）レポートの形。件数は buildReport() が計算する。
// `Record<K, V>` はキー K から値 V への辞書型（Java の Map<K, V> に近いが、実体は普通のオブジェクト）。
export interface FindingsReport {
  findings: Finding[];
  counts: {
    total: number;
    bySeverity: Record<Severity, number>;
    byConfidence: Record<Confidence, number>;
    /** Present only once outcomes have been recorded. （結果が記録された後にだけ存在する） */
    byOutcome?: Record<Outcome, number>;
    /** How many findings a measurement lowered. Counted, not inferred from
     *  prose, so a later round can act on it.
     *  （計測によって重大度が下がった指摘の数。後のラウンドが利用できるよう、文章から推測せずに数える） */
    held: number;
  };
  /** True once every finding carries an outcome. （すべての指摘が結果を持つと true） */
  outcomesRecorded: boolean;
}

/** `shortSummary`, when the caller did not supply one. Defined in core. （呼び出し側が `shortSummary` を指定しなかったときに使う短縮関数。core で定義） */
export const compressSummary = compressFindingSummary;

// 【補足】検証エラーを指摘のインデックス付きで投げる。戻り値型 `never` は「決して正常に戻らない」ことを表し、
// 呼び出し後のコードで TypeScript が型の絞り込み（例: その後 file は undefined でない）を行えるようにする。
function fail(index: number, message: string): never {
  throw new Error(`Finding at index ${index}: ${message}`);
}

// 【補足】オブジェクトの key が空白だけでない文字列ならそれを返し、そうでなければ undefined（= 省略扱い）。
function asString(o: Record<string, unknown>, key: string): string | undefined {
  const v = o[key];
  return typeof v === 'string' && v.trim() !== '' ? v : undefined;
}

/** `N/A`, `n/a`, `NA`, `none`, `none observed`, `no constraints observed` —
 * the placeholders a field with no `N/A` form must not carry; the two long
 * ones are the exact omission literals the pipeline itself names, so the
 * finder told to omit the line is the one the drop catches. Kept narrow on
 * purpose: a real constraint quotes a constant or a `file:line`, and none
 * of those collapse to one of these words.
 * （`N/A`、`n/a`、`NA`、`none`、`none observed`、`no constraints observed`: `N/A` 形を持たないフィールドが
 * 持ってはならないプレースホルダー。長い 2 つはパイプライン自身が名指しする省略の定型句そのものなので、「その行を省け」と
 * 指示された指摘者がうっかり書いたものをここで捨てられる。意図的に狭くしている。本物の制約は定数や `file:line` を引用し、
 * それらがこれらの語のいずれかに縮むことはない。） */
function isNotApplicable(v: string): boolean {
  return /^(none observed|no constraints observed|n\/?a|none)\.?$/i.test(
    v.trim(),
  );
}

/** A non-empty array of non-empty strings, or undefined; anything else fails
 * with the finding's index so a typo'd shape is named rather than dropped.
 * （空でない文字列の空でない配列、または undefined。それ以外は指摘のインデックス付きで失敗させ、
 * 打ち間違えた形を黙って捨てずに名指しする） */
function stringArray(
  o: Record<string, unknown>,
  key: string,
  index: number,
): string[] | undefined {
  const v = o[key];
  // `== null` covers null too: every sibling optional-field parser (asString)
  // treats null as absent, and an artifact author who renders "no assets" as
  // null must not crash the whole canonicalization.
  // 日本語: `== null` は null も対象にする（undefined と null の両方に一致する緩い比較）。兄弟の省略可能フィールドの解析処理
  // （asString）はすべて null を「なし」とみなしており、「アセットなし」を null で表す成果物作成者が正規化全体を落としてはならない。
  if (v == null) return undefined;
  // trim(), matching the sibling asString: a whitespace-only evidence path is
  // as nameless as an empty one.
  // 日本語: 兄弟の asString に合わせて trim() する。空白だけの証拠パスは空のパスと同じく名前を持たない。
  if (
    !Array.isArray(v) ||
    v.some((x) => typeof x !== 'string' || x.trim() === '')
  ) {
    fail(
      index,
      `"${key}" must be an array of non-empty strings, got ${JSON.stringify(v)}.`,
    );
  }
  return v.length > 0 ? (v as string[]) : undefined;
}

// 【補足】value が allowed に含まれる文字列なら T 型として返し、そうでなければ undefined。
// ジェネリクス `<T extends string>` で、許可リストのリテラル型ユニオンをそのまま戻り値の型にできる。
function oneOf<T extends string>(
  value: unknown,
  allowed: readonly T[],
): T | undefined {
  return typeof value === 'string' &&
    (allowed as readonly string[]).includes(value)
    ? (value as T)
    : undefined;
}

/**
 * The finding format the agents write mandates the bracketed tag —
 * `Source: [review]`, `Source: [probe]` — and a finding copied forward with
 * the tag it was born with used to die at this gate, because the artifact
 * schema names the bare enum. Strip the brackets and validate what is inside;
 * anything else (including an unknown word, bracketed or not) still fails.
 *
 * 日本語
 * エージェントが書く指摘の形式は角括弧付きのタグ（`Source: [review]`、`Source: [probe]`）を義務付けており、生まれたときの
 * タグのまま引き継がれた指摘は以前このゲートで落ちていた（成果物のスキーマは素の列挙値を指定するため）。角括弧を外して中身を
 * 検証する。それ以外（角括弧の有無にかかわらず未知の語を含む）は引き続き失敗する。
 */
function normalizeSource(value: unknown): unknown {
  if (typeof value !== 'string') return value;
  const trimmed = value.trim();
  const bracketed = /^\[(.*)\]$/.exec(trimmed);
  return (bracketed ? bracketed[1] : trimmed).trim();
}

// 【補足】指摘の場所を解析する。2 つの入力形を受け付ける:
//   - 集約形: `locations: [{file, line?, anchor?}, ...]`
//   - 単独形: トップレベルの `file`（+ 任意の `line`/`anchor`）
// どちらも FindingLocation の配列に正規化して返す。validateFindings() から呼ばれる。
function parseLocations(
  o: Record<string, unknown>,
  index: number,
): FindingLocation[] {
  const raw = o['locations'];
  // The aggregate form. Step 4's pattern aggregation merges N findings into one
  // and Step 7 expands it back into one comment per location, so the locations
  // must survive as a list — an aggregate that arrived with a single merged
  // location is an aggregate whose other anchors were dropped, which is exactly
  // the failure that once took a whole `resolve-anchors` batch down.
  //
  // 日本語
  // 集約形。Step 4 のパターン集約は N 件の指摘を 1 件にまとめ、Step 7 はそれを場所ごとに 1 コメントへ展開し直すので、
  // 場所はリストのまま残らなければならない。場所が 1 つにまとめられて届いた集約は、他のアンカーを落とした集約であり、
  // それこそがかつて `resolve-anchors` のバッチ全体を落とした失敗である。
  if (raw !== undefined) {
    if (!Array.isArray(raw) || raw.length === 0) {
      fail(index, '"locations" must be a non-empty array when present.');
    }
    return raw.map((l, j) => {
      if (l === null || typeof l !== 'object' || Array.isArray(l)) {
        fail(index, `location ${j} is ${JSON.stringify(l)}, not an object.`);
      }
      const lo = l as Record<string, unknown>;
      const file = asString(lo, 'file');
      if (!file) fail(index, `location ${j} is missing a non-empty "file".`);
      if (
        lo['line'] !== undefined &&
        (typeof lo['line'] !== 'number' ||
          !Number.isSafeInteger(lo['line']) ||
          lo['line'] <= 0)
      ) {
        fail(index, `location ${j} has an invalid "line".`);
      }
      return {
        file,
        ...(typeof lo['line'] === 'number' ? { line: lo['line'] } : {}),
        ...(asString(lo, 'anchor') ? { anchor: asString(lo, 'anchor')! } : {}),
      };
    });
  }
  // The standalone form: `file` (+ optional `line`/`anchor`) at the top level.
  // 日本語: 単独形。トップレベルの `file`（+ 任意の `line`/`anchor`）。
  const file = asString(o, 'file');
  if (!file) {
    fail(
      index,
      'needs a non-empty "file" (or a "locations" array for a pattern aggregate).',
    );
  }
  if (
    o['line'] !== undefined &&
    (typeof o['line'] !== 'number' ||
      !Number.isSafeInteger(o['line']) ||
      o['line'] <= 0)
  ) {
    fail(index, 'has an invalid "line".');
  }
  return [
    {
      file,
      ...(typeof o['line'] === 'number' ? { line: o['line'] } : {}),
      ...(asString(o, 'anchor') ? { anchor: asString(o, 'anchor')! } : {}),
    },
  ];
}

/**
 * Validate and canonicalize the orchestrator's findings list.
 *
 * Strict about the fields that carry evidence and lenient about the rest, for
 * the reason the finding format gives: a finding with no failure scenario is not
 * a finding, so an entry that omits one is a malformed entry rather than a
 * finding with a blank field. `shortSummary` and `category` are conveniences and
 * are derived or dropped, never demanded.
 *
 * 日本語
 * オーケストレーターの指摘リストを検証し、正規化する。
 *
 * 証拠を運ぶフィールドには厳格に、それ以外には寛容にする。理由は指摘の形式が述べるとおりで、失敗シナリオのない指摘は指摘ではないので、
 * それを省いた項目は「空欄のある指摘」ではなく「不正な項目」である。`shortSummary` と `category` は便宜的なもので、
 * 導出するか捨てるかであり、要求はしない。
 * 【補足】snake_case（`failure_scenario` など）の別名も受け付ける。呼び出し元: このファイルの findingsCommand、
 * agent-prompt.ts、publish-assets.ts など。戻り値は正規化済みの Finding[]（入力順のまま。並べ替えは sortFindings）。
 */
export function validateFindings(raw: unknown): Finding[] {
  // Step 9 cleanup deletes the side files `--input` normally receives, but
  // not the saved artifact (Step 8, under .qwen/reviews/) nor a surviving
  // `--out` report — and both wrap the findings array. Accept the wrapper,
  // so a later outcome path can recover from the state that survives the
  // cleanup instead of dying on a missing findings-in.json.
  //
  // 日本語
  // Step 9 の cleanup は `--input` が通常受け取る補助ファイルを削除するが、保存された成果物（Step 8、.qwen/reviews/ 配下）や
  // 残っている `--out` のレポートは削除しない。どちらも指摘の配列を包んでいる。その包みを受け入れることで、後の結果記録の経路は
  // findings-in.json がないことで死なずに、cleanup 後に残る状態から復旧できる。
  if (
    !Array.isArray(raw) &&
    raw !== null &&
    typeof raw === 'object' &&
    Array.isArray((raw as { findings?: unknown }).findings)
  ) {
    raw = (raw as { findings: unknown }).findings;
  }
  if (!Array.isArray(raw)) {
    throw new Error(
      'Input must be a JSON array of findings, or a saved review artifact/report object carrying one as "findings".',
    );
  }
  const findings = raw.map((r, i) => {
    if (r === null || typeof r !== 'object' || Array.isArray(r)) {
      fail(i, `is ${JSON.stringify(r)}, not an object.`);
    }
    const o = r as Record<string, unknown>;

    const id = asString(o, 'id');
    if (!id) fail(i, 'is missing a non-empty string "id".');

    const severity = oneOf(o['severity'], SEVERITIES);
    if (!severity) {
      fail(
        i,
        `has severity ${JSON.stringify(o['severity'])}; expected one of ${SEVERITIES.map((s) => JSON.stringify(s)).join(', ')}.`,
      );
    }

    // Confidence defaults to `high`: the finding format asks for `low` only when
    // the agent could not pin the trigger down, so an omitted field means the
    // ordinary case. Defaulting the other way would sweep every finding into the
    // terminal-only bucket and silently empty the posted review.
    // 日本語: confidence の既定値は `high`。指摘の形式は、エージェントが発生条件を特定できなかったときだけ `low` を求めるので、
    // 省略は通常のケースを意味する。逆に既定値を low にすると、すべての指摘が端末表示のみの区分に入り、投稿するレビューが黙って空になる。
    const confidence =
      o['confidence'] === undefined
        ? ('high' as Confidence)
        : oneOf(o['confidence'], CONFIDENCES);
    if (!confidence) {
      fail(
        i,
        `has confidence ${JSON.stringify(o['confidence'])}; expected "high" or "low".`,
      );
    }

    const source =
      o['source'] === undefined
        ? ('review' as Source)
        : oneOf(normalizeSource(o['source']), SOURCES);
    if (!source) {
      fail(
        i,
        `has source ${JSON.stringify(o['source'])}; expected one of ${SOURCES.map((s) => JSON.stringify(s)).join(', ')}.`,
      );
    }

    const summary = asString(o, 'summary');
    if (!summary) fail(i, 'is missing a non-empty string "summary".');

    const failureScenario =
      asString(o, 'failureScenario') ?? asString(o, 'failure_scenario');
    if (!failureScenario) {
      fail(
        i,
        'is missing a non-empty "failureScenario" — a finding that cannot name ' +
          'its concrete trigger and wrong outcome (or, for a quality finding, its ' +
          'concrete cost) is not a finding.',
      );
    }

    const outcome =
      o['outcome'] === undefined ? undefined : oneOf(o['outcome'], OUTCOMES);
    if (o['outcome'] !== undefined && !outcome) {
      fail(
        i,
        `has outcome ${JSON.stringify(o['outcome'])}; expected one of ${OUTCOMES.map((s) => JSON.stringify(s)).join(', ')}.`,
      );
    }

    const assetFiles =
      stringArray(o, 'assetFiles', i) ?? stringArray(o, 'asset_files', i);
    const assets = stringArray(o, 'assets', i);

    // `outcomeNote` is accepted on input so the canonical artifact round-trips:
    // `validateFindings` already accepts `outcome`, and an artifact fed back
    // through `--input` that kept its outcomes but silently dropped their
    // reasons would strip exactly the field a `skipped` finding owes the reader.
    // 日本語: 正規化された成果物が往復（round-trip）できるよう、入力でも `outcomeNote` を受け付ける。`validateFindings` はすでに
    // `outcome` を受け付けており、`--input` で戻された成果物が結果は保ったまま理由を黙って捨てると、`skipped` の指摘が読み手に
    // 示すべきまさにそのフィールドを剥ぎ取ってしまう。
    const outcomeNote =
      asString(o, 'outcomeNote') ?? asString(o, 'outcome_note');

    // And `heldByMeasurement`, for the same reason and with more riding on it:
    // the field exists so a later round can see that a measurement lowered this
    // finding, and a round reads the artifact by feeding it back through
    // `--input`. Dropped here, the hold survives exactly one command.
    // 日本語: `heldByMeasurement` も同じ理由で、しかもより重要な理由で受け付ける。このフィールドは計測がこの指摘を下げたことを
    // 後のラウンドが知るためにあり、ラウンドは成果物を `--input` に戻して読む。ここで捨てると、保留はちょうど 1 コマンド分しか生き残らない。
    const heldRaw = (o as { heldByMeasurement?: unknown }).heldByMeasurement;
    const heldFile =
      heldRaw && typeof heldRaw === 'object'
        ? asString(heldRaw as Record<string, unknown>, 'file')
        : undefined;

    const shortSummary =
      asString(o, 'shortSummary') ?? asString(o, 'short_summary');

    // `witness` round-trips for the same reason `outcomeNote` does: the Step 4
    // witness rule attaches it once, and the report and the comment bodies read
    // it back out of the artifact instead of transcribing the evidence again.
    // 日本語: `witness` も `outcomeNote` と同じ理由で往復させる。Step 4 の witness ルールがそれを一度付け、レポートとコメント本文は
    // 証拠を再度書き写さずに成果物から読み出す。
    const witness = asString(o, 'witness');

    // And `fixWitness` round-trips beside it: the acceptance criterion is
    // written once, at the finding, and read back by the comment body and by
    // a later round comparing what it asked for against what landed.
    // 日本語: `fixWitness` も並んで往復する。受け入れ基準は指摘のところで一度書かれ、コメント本文と、要求したものと実際に入ったものを
    // 比べる後のラウンドが読み戻す。
    const fixWitness = asString(o, 'fixWitness') ?? asString(o, 'fix_witness');

    // And `fixConstraint` beside it — the existing fact the fix must not
    // violate. Unlike `fixWitness` it has no `N/A` form: absence is the whole
    // signal, and a finder that copies the sibling field's habit and writes
    // `N/A` here would otherwise hand Step 7 a "constraint" to post. The
    // literal is normalised to absence so the comment body can key on
    // presence alone.
    // 日本語: `fixConstraint` も並べて扱う（修正が破ってはならない既存の事実）。`fixWitness` と違い `N/A` 形はない。
    // 「ないこと」自体が信号であり、兄弟フィールドの癖を真似てここに `N/A` と書く指摘者がいると、Step 7 に投稿すべき「制約」を
    // 渡してしまう。その定型句は「なし」に正規化するので、コメント本文は存在の有無だけを見ればよい。
    const fixConstraintRaw =
      asString(o, 'fixConstraint') ?? asString(o, 'fix_constraint');
    const fixConstraint =
      fixConstraintRaw && !isNotApplicable(fixConstraintRaw)
        ? fixConstraintRaw
        : undefined;

    // The two axes are enums like `confidence`: a present value outside the
    // list is a typo'd classification and fails with the index, because a
    // value that silently dropped would turn a deferrable Critical into one
    // that posts (fail-open) without anyone seeing the drop.
    // 日本語: 2 つの軸は `confidence` と同様の列挙値である。リスト外の値が存在するなら分類の打ち間違いであり、インデックス付きで
    // 失敗させる。黙って捨てると、保留できる Critical が投稿される Critical に変わり（フェイルオープン）、誰もその脱落に気づかないからである。
    const direction =
      o['direction'] === undefined
        ? undefined
        : oneOf(o['direction'], DIRECTIONS);
    if (o['direction'] !== undefined && !direction) {
      fail(
        i,
        `has direction ${JSON.stringify(o['direction'])}; expected one of ${DIRECTIONS.map((s) => JSON.stringify(s)).join(', ')}.`,
      );
    }
    const baseline =
      o['baseline'] === undefined ? undefined : oneOf(o['baseline'], BASELINES);
    if (o['baseline'] !== undefined && !baseline) {
      fail(
        i,
        `has baseline ${JSON.stringify(o['baseline'])}; expected one of ${BASELINES.map((s) => JSON.stringify(s)).join(', ')}.`,
      );
    }

    return {
      id,
      severity,
      confidence,
      source,
      summary,
      shortSummary: shortSummary
        ? compressSummary(shortSummary)
        : compressSummary(summary),
      failureScenario,
      ...(witness ? { witness } : {}),
      ...(fixWitness ? { fixWitness } : {}),
      ...(fixConstraint ? { fixConstraint } : {}),
      ...(asString(o, 'suggestedFix') || asString(o, 'suggested_fix')
        ? {
            suggestedFix: (asString(o, 'suggestedFix') ??
              asString(o, 'suggested_fix'))!,
          }
        : {}),
      ...(asString(o, 'category')
        ? { category: asString(o, 'category')! }
        : {}),
      ...(direction ? { direction } : {}),
      ...(baseline ? { baseline } : {}),
      locations: parseLocations(o, i),
      ...(assetFiles ? { assetFiles } : {}),
      ...(assets ? { assets } : {}),
      ...(heldFile ? { heldByMeasurement: { file: heldFile } } : {}),
      ...(outcome ? { outcome } : {}),
      ...(outcome && outcomeNote ? { outcomeNote } : {}),
      // 【補足】`satisfies Finding` はオブジェクトが Finding 型を満たすかをコンパイル時に検査しつつ、
      // 推論された具体的な型はそのまま保つ（`as Finding` のような強制キャストとは異なり、誤りを見逃さない）。
    } satisfies Finding;
  });

  // Ids join outcomes back to findings, and Step 7 joins resolved anchors back
  // the same way. A duplicate id makes both joins ambiguous, and an ambiguous
  // join lands a fix report — or a PR comment — on the wrong finding.
  // 日本語: ID は結果を指摘に結びつけ、Step 7 も解決済みアンカーを同じ方法で結びつける。ID が重複すると両方の結合が曖昧になり、
  // 曖昧な結合は修正報告や PR コメントを誤った指摘に付けてしまう。
  const seen = new Set<string>();
  for (const f of findings) {
    if (seen.has(f.id)) {
      throw new Error(
        `Duplicate finding id ${JSON.stringify(f.id)}. Ids join outcomes and ` +
          'resolved anchors back to their findings; they must be unique.',
      );
    }
    seen.add(f.id);
  }
  return findings;
}

/**
 * Does `text` name `probe`? Both are repo-relative by the time this runs —
 * `sharedFailingFilesOf` qualifies what `test-delta` reported. Match on a name
 * boundary so `src/a.test.ts` is satisfied by neither `vendor/other-src/a.test.ts`
 * nor `src/a.test.tsx`.
 *
 * 日本語
 * `text` は `probe` を名指ししているか。これが走る時点でどちらもリポジトリ相対である（`sharedFailingFilesOf` が `test-delta` の
 * 報告を修飾する）。名前の境界で一致させるので、`src/a.test.ts` は `vendor/other-src/a.test.ts` にも `src/a.test.tsx` にも一致しない。
 */
function namesPath(text: string, probe: string): boolean {
  const isNameChar = (c: string | undefined) =>
    c !== undefined && /[A-Za-z0-9._-]/.test(c);
  // `/` is NOT a leading boundary. Probes reach here repo-relative, so a `/`
  // in front means the match sits under some other root —
  // `third_party/packages/cli/src/a.test.ts` is a vendored copy, not this
  // file, and treating the slash as a boundary demoted a Critical about the
  // real one. The trailing side already required both ends; this is the same
  // rule on the side that was left open.
  // 日本語: `/` は先頭側の境界では「ない」。probe はリポジトリ相対でここに来るので、前に `/` があるのは別のルート配下での一致を意味する
  // （`third_party/packages/cli/src/a.test.ts` は同梱されたコピーでこのファイルではない）。スラッシュを境界として扱うと、本物について
  // の Critical を下げてしまっていた。末尾側はすでに両端を要求しており、これは開いたままだった側にも同じ規則を適用するものである。
  const isBoundary = (c: string | undefined) =>
    c === undefined || (!isNameChar(c) && c !== '/');
  let from = 0;
  for (;;) {
    const at = text.indexOf(probe, from);
    if (at < 0) return false;
    const after = text[at + probe.length];
    // A trailing `.` is the end of a sentence far more often than the start of
    // another extension — findings are prose, and "…in src/a.test.ts." is the
    // ordinary way to write it. So a dot only extends the name when something
    // alphanumeric follows it (`.snap`), and never at the end of the text.
    // 日本語: 末尾の `.` は別の拡張子の始まりよりも文の終わりであることがはるかに多い（指摘は文章で、「…in src/a.test.ts.」が普通の
    // 書き方である）。そのため `.` は後ろに英数字が続くとき（`.snap`）だけ名前を延長し、テキストの末尾では決して延長しない。
    const extendsName =
      after !== undefined &&
      (/[A-Za-z0-9_-]/.test(after) ||
        (after === '.' &&
          /[A-Za-z0-9]/.test(text[at + probe.length + 1] ?? '')));
    // Both ends: the leading check alone cannot see a probe matching inside a
    // longer name, where `src/a.test.ts` is satisfied by `src/a.test.tsx`.
    // 日本語: 両端を確認する。先頭側だけでは、より長い名前の中での一致（`src/a.test.ts` が `src/a.test.tsx` に一致する）を検出できない。
    if (isBoundary(at === 0 ? undefined : text[at - 1]) && !extendsName) {
      return true;
    }
    from = at + 1;
  }
}

/**
 * Hold a Critical that blames the PR for a test failure the base tree already
 * had — the one contradiction this pipeline measures and then used to ignore.
 *
 * `test-delta` reruns the PR side's failed test commands on the merge base and
 * splits the failures into `netNew` (the PR's own) and `shared` (failing on both
 * sides, whatever files the diff touches). A Critical naming a `shared` test file
 * is asserting a breakage against a file that was already red without the PR.
 *
 * Measured on #8368: `AuthDialog.test.tsx` was `shared` in two independent runs,
 * and the base tree fails the very same test — `drives API key provider steps
 * from endpoint options metadata` — at merge-base `e967cc90`. A Critical reading
 * "height-based pagination breaks the pre-existing test" was carried across four
 * rounds and into the composed review anyway, because nothing reconciled the two
 * artifacts. The path rule this replaced was closed off in `test-delta` itself;
 * the round ledger reopened it from the other side.
 *
 * Downgrade, never drop. The measurement contradicts the SEVERITY — the PR is
 * not breaking a passing test — but the finding may still describe something
 * real about a test that is red for two reasons. A Suggestion stays in front of
 * a human, carrying the measurement that demoted it; a deletion would not. Only
 * Critical is touched, and nothing is ever raised.
 *
 * 日本語
 * ベースのツリーですでに起きていたテスト失敗を PR のせいにする Critical を保留する（このパイプラインが計測しておきながら
 * 以前は無視していた唯一の矛盾）。
 *
 * `test-delta` は PR 側で失敗したテストコマンドを merge base で再実行し、失敗を `netNew`（PR 自身によるもの）と `shared`
 * （差分がどのファイルに触れるかにかかわらず両側で失敗）に分ける。`shared` のテストファイルを名指しする Critical は、
 * PR がなくてもすでに失敗していたファイルに対して破壊を主張していることになる。
 *
 * #8368 での計測: `AuthDialog.test.tsx` は独立した 2 回の実行で `shared` であり、ベースのツリーも merge-base `e967cc90` で
 * まさに同じテスト（`drives API key provider steps from endpoint options metadata`）が失敗していた。それでも
 * 「高さベースのページングが既存のテストを壊す」という Critical は 4 ラウンドにわたって持ち越され、組み立てたレビューにまで入った。
 * 2 つの成果物を突き合わせるものがなかったからである。これが置き換えたパスの規則は `test-delta` 自身では塞がれたが、
 * ラウンド台帳が反対側から再び開けてしまった。
 *
 * 削除せず格下げする。計測が否定するのは「重大度」（PR は合格していたテストを壊していない）だが、指摘は 2 つの理由で失敗している
 * テストについて本物の何かを述べているかもしれない。Suggestion なら格下げした計測を伴って人の目の前に残るが、削除では残らない。
 * 触るのは Critical だけで、引き上げることは決してない。
 * 【補足】戻り値: findings（格下げ反映後の全指摘）、held（今回保留した ID とファイル）、readjudicated（保留済みなのに再び
 * Critical にされたため触らなかったもの）。呼び出し元はこのファイルの findingsCommand（--test-delta 指定時）。
 */
export function holdCriticalsFailingOnBase(
  findings: readonly Finding[],
  sharedFailingFiles: readonly string[],
): {
  findings: Finding[];
  held: Array<{ id: string; file: string }>;
  readjudicated: Array<{ id: string; file: string }>;
} {
  const held: Array<{ id: string; file: string }> = [];
  const readjudicated: Array<{ id: string; file: string }> = [];
  const out = findings.map((f) => {
    if (f.severity !== 'Critical') return f;
    // `summary` and `failureScenario` only — the two fields where a finding
    // states its claim.
    //
    // `suggestedFix` is where it proposes work ("add a case in src/x.test.ts"),
    // and `locations[].file` is its subject. Both name a test file routinely
    // without asserting anything about that file being red, and the second is
    // the sharper trap: for a finding ABOUT a test's content — "this new
    // assertion checks the wrong thing" — the location IS the test file, and a
    // PR touching an already-red test is exactly when such a finding gets
    // written. Demoting it would use the measurement against a claim the
    // measurement says nothing about.
    //
    // 日本語
    // `summary` と `failureScenario` だけを見る。指摘が主張を述べる 2 つのフィールドだからである。
    //
    // `suggestedFix` は作業を提案する場所（「src/x.test.ts にケースを追加」）、`locations[].file` は対象である。どちらもそのファイルが
    // 失敗していることを何も主張せずにテストファイルを日常的に名指しし、後者の方がより鋭い罠である。テストの「内容について」の指摘
    // （「この新しいアサーションは誤ったものを検査している」）では場所がまさにテストファイルであり、すでに失敗しているテストに触れる PR
    // こそそういう指摘が書かれるときである。それを格下げすると、計測が何も語っていない主張に計測を使うことになる。
    const haystack = [f.summary, f.failureScenario].join('\n');
    const hit = sharedFailingFiles.find((p) => p && namesPath(haystack, p));
    if (!hit) return f;
    // Already held for this file, and back at Critical anyway. The ledger
    // carries a held finding forward as the Suggestion it became, so Critical
    // plus this marker takes a deliberate act: someone read the measurement and
    // raised it again. Re-applying the same measurement to the same finding
    // adds nothing and silently overrides that decision — and the escape the
    // report offers ("say which test fails for a NEW reason") names the test
    // file, which is the match condition, so without this the door the
    // documentation promises cannot be opened at all.
    //
    // 日本語
    // このファイルについてすでに保留されたのに、それでも Critical に戻っている。台帳は保留した指摘を格下げ後の Suggestion として
    // 持ち越すので、Critical かつこのマーカーという状態は意図的な行為の結果である（誰かが計測を読んだうえで再び引き上げた）。
    // 同じ指摘に同じ計測を再適用しても何も加わらず、その判断を黙って覆すだけである。しかもレポートが示す逃げ道（「どのテストが
    // 「新しい」理由で失敗するかを述べよ」）はテストファイルを名指しすることになり、それがまさに一致条件なので、これがなければ
    // ドキュメントが約束する扉はまったく開けられない。
    if (f.heldByMeasurement?.file === hit) {
      readjudicated.push({ id: f.id, file: hit });
      return f;
    }
    held.push({ id: f.id, file: hit });
    return {
      ...f,
      severity: 'Suggestion' as Severity,
      heldByMeasurement: { file: hit },
      failureScenario: `${f.failureScenario}\n\nHeld back from Critical by measurement: \`test-delta\` reran the failing test command on the merge base and ${hit} failed there too, so this is not a passing test the PR turns red. If the PR makes an already-red test fail for a NEW reason, say which test, quote both sides, and file it at Critical again: a finding that already carries this measurement and is raised anyway is left where you put it.`,
    };
  });
  return { findings: out, held, readjudicated };
}

/**
 * A `witness` that opens with `not run` and carries no reason after the dash
 * is the escape hatch used without paying its toll: Step 4's rule is that the
 * line names why no run could settle the claim, and an empty reason names
 * nothing — so downstream it counts as no witness at all.
 *
 * "No reason" is detected as "no letter or digit after `not run`" (Unicode
 * classes, not `\w`), NOT as an enumeration of dash glyphs: the first draft
 * listed three dashes and any other dash-like character (U+2015, U+2212,
 * U+FF0D) slipped through as a "reason" — while the obvious tightening,
 * `\W*$`, fails the other way, reading a perfectly good CJK reason as empty
 * because JavaScript's `\w` is ASCII-only. A reason in any script contributes
 * a letter or a number; punctuation alone contributes neither.
 *
 * 日本語
 * `not run` で始まりダッシュの後に理由がない `witness` は、代償を払わずに使った逃げ道である。Step 4 の規則は「その行は、なぜ実行で
 * 主張を確定できなかったかを述べる」であり、空の理由は何も述べていないので、下流では witness がまったくないものとして数える。
 *
 * 「理由なし」は、ダッシュの字形を列挙するのではなく「`not run` の後に文字も数字もない」（`\w` ではなく Unicode の文字クラス）で
 * 判定する。最初の草案は 3 種類のダッシュを列挙していたので、他のダッシュ風の文字（U+2015、U+2212、U+FF0D）が「理由」として
 * すり抜けた。一方で素直に締めた `\W*$` は逆向きに失敗し、JavaScript の `\w` は ASCII 専用なので、まったく正当な CJK の理由を
 * 空と読んでしまう。どの文字体系の理由も文字か数字を含み、句読点だけではどちらも含まない。
 */
export function isEmptyNotRunWitness(witness: string): boolean {
  // The phrase's own word-continuation is consumed before the remainder is
  // tested: `not runnable` and `not running —` are the brief's reason-less
  // forms too, and counting their `nable`/`ning` letters as reason content
  // was the same fail-open one suffix over.
  // 日本語: 残りを検査する前に、語句自体の語の続きを消費する。`not runnable` や `not running —` も指示の理由なし形であり、
  // その `nable`/`ning` の文字を理由の内容として数えるのは、接尾辞 1 つ分ずれた同じフェイルオープンだった。
  // 【補足】正規表現の `u` フラグで `\p{L}`（任意の文字）・`\p{N}`（任意の数字）が使え、`(?<rest>...)` は名前付きキャプチャ。
  const m = /^\s*(?:witness:\s*)?not run[\p{L}\p{N}]*(?<rest>[\s\S]*)$/iu.exec(
    witness,
  );
  if (!m) return false;
  return !/[\p{L}\p{N}]/u.test(m.groups!['rest']!);
}

/**
 * The witness rule's machine half. Step 4 demands that a confirmed finding
 * carry its executed evidence — the `witness` field, holding either the
 * observed output or the verifier's `not run — <reason>` line — and promises
 * the demotion is mechanical. This is the mechanism, in the same place the
 * test-delta holdback lives: a high-confidence Critical or Suggestion from
 * the one non-deterministic source that arrives with no witness is filed at
 * low confidence — terminal-only, never posted. Both postable severities,
 * not just Critical: a Suggestion posts to the PR on the same terms
 * (DESIGN.md — Why Suggestion-level findings are posted as inline comments,
 * like Critical), so an unexecuted claim rides onto the author's screen
 * through the Suggestion door exactly as it would have through the Critical
 * one. `Nice to have` is exempt — it is terminal-only by construction, so
 * there is nothing for the rule to hold back. Only `source: 'review'` is
 * judged: a `[build]`/`[test]`/`[lint]`/`[probe]` finding IS a run's output,
 * so its witness is constitutive, not an attachment. A `not run` line with
 * an EMPTY reason counts as absent — the escape hatch is the reason, not the
 * phrase. Nothing is deleted and nothing is raised; the appended sentence
 * names the rule that moved it and the way back (attach the witness, or say
 * why none could run). Idempotent by construction — a demoted finding re-fed
 * through `--input` is already low confidence and is not touched again.
 *
 * 日本語
 * witness ルールの機械的な半分。Step 4 は、確認済みの指摘が実行済みの証拠（観測した出力、または検証者の `not run — <reason>` 行を
 * 持つ `witness` フィールド）を伴うことを要求し、格下げは機械的に行うと約束している。これがその仕組みで、test-delta による保留と
 * 同じ場所に置く: 唯一の非決定的な出どころ（review）からの high confidence の Critical または Suggestion が witness なしで届いたら、
 * low confidence として記録する（端末表示のみで投稿しない）。Critical だけでなく投稿されうる両方の重大度が対象である。
 * Suggestion も同じ条件で PR に投稿される（DESIGN.md「Suggestion レベルの指摘を Critical と同様にインラインコメントとして投稿する理由」）
 * ので、実行されていない主張は Critical の扉と同じように Suggestion の扉を通って作者の画面に乗ってしまうからである。
 * `Nice to have` は対象外（もともと端末表示のみなので、規則が引き止めるものがない）。判定するのは `source: 'review'` だけである。
 * `[build]`/`[test]`/`[lint]`/`[probe]` の指摘は実行の出力そのものなので、その witness は添付物ではなく指摘の本体である。
 * 理由が「空」の `not run` 行はないものとして数える（逃げ道は語句ではなく理由そのもの）。何も削除せず何も引き上げない。
 * 追記する文は、それを動かした規則と戻し方（witness を付ける、または実行できなかった理由を述べる）を示す。構造上冪等で、
 * 格下げされた指摘を `--input` で戻しても、すでに low confidence なので再び触れられることはない。
 */
export function holdUnwitnessedFindings(findings: readonly Finding[]): {
  findings: Finding[];
  unwitnessed: string[];
} {
  const unwitnessed: string[] = [];
  const out = findings.map((f) => {
    if (
      (f.severity !== 'Critical' && f.severity !== 'Suggestion') ||
      f.confidence !== 'high' ||
      f.source !== 'review' ||
      // A measurement-held SUGGESTION is exempt, deliberately: test-delta
      // just demoted it Critical→Suggestion on the promise that it STAYS in
      // front of a human as a posted Suggestion whose note says how to
      // re-raise it. Judging it here would compose the two holds into a
      // silent drop to terminal-only, and it is not the unexecuted claim
      // this rule exists to stop — the measurement that moved it IS a run's
      // output, riding as `heldByMeasurement`. Scoped to Suggestion on
      // purpose: a finding re-raised to Critical through the note's own
      // "file it at Critical again" door still carries the marker, and it
      // must face the witness rule like any other unexecuted Critical.
      // 日本語: 計測で保留された SUGGESTION は意図的に対象外。test-delta は、それが「再び引き上げる方法を注記した投稿済み Suggestion
      // として人の目の前に残る」という約束で Critical→Suggestion に格下げしたばかりである。ここで判定すると 2 つの保留が合成され、
      // 黙って端末表示のみに落ちてしまう。しかもそれはこの規則が止めたい「実行されていない主張」ではない（それを動かした計測こそが
      // 実行の出力で、`heldByMeasurement` として乗っている）。対象を意図的に Suggestion に限る。注記自身の「再び Critical として
      // 提出せよ」の扉から Critical に引き上げられた指摘はまだマーカーを持っているが、他の実行されていない Critical と同様に
      // witness ルールに向き合わなければならない。
      (f.heldByMeasurement !== undefined && f.severity === 'Suggestion') ||
      (f.witness !== undefined && !isEmptyNotRunWitness(f.witness))
    ) {
      return f;
    }
    unwitnessed.push(f.id);
    return {
      ...f,
      confidence: 'low' as Confidence,
      failureScenario: `${f.failureScenario}\n\nFiled at low confidence by the witness rule: this confirmed ${f.severity} arrived with neither a witness (the executed evidence that settled the verdict) nor a \`not run — <reason>\` line naming why no run could settle it. Attach either and it stands at high confidence again.`,
    };
  });
  return { findings: out, unwitnessed };
}

// 【補足】test-delta の各エントリのコマンド文字列から `--workspace="<dir>"` を抜き出す正規表現（キャプチャ 1 がディレクトリ）。
const WORKSPACE_IN_COMMAND_RE = /--workspace="([^"]+)"/;

/**
 * One `test-delta` path as a finding would write it: repo-relative, unkeyed.
 *
 * Two things are stripped away. `failingFilesOf` keys a file by its vitest
 * project when the runner prints one (`@qwen-code/qwen-code::src/x.test.ts`) —
 * a finding never writes that prefix, so a keyed entry could never match and the
 * guard no-opped silently on the one shape a real projects run emits. And a
 * per-workspace command prints paths relative to that workspace, so
 * `src/utils/errors.test.ts` from the `packages/cli` command is qualified back
 * to `packages/cli/src/utils/errors.test.ts`.
 *
 * The qualification is the part that matters. Five test paths in this repo exist
 * under BOTH `packages/cli/src` and `packages/core/src` (`utils/errors.test.ts`
 * among them), so a bare suffix cannot tell them apart: a Critical about core's
 * copy would be held by cli's copy being red — demoting a real finding on a
 * measurement that was never about it. `failingFilesOf` keeps the project token
 * in its identity for exactly this reason; discarding it here would reopen from
 * the consumer side what the producer closed.
 *
 * 日本語
 * `test-delta` のパス 1 つを、指摘が書くであろう形（リポジトリ相対、キーなし）にする。
 *
 * 2 つのものを取り除く／補う。`failingFilesOf` は、テストランナーが vitest のプロジェクト名を出力する場合にファイルをそれで
 * キー付けする（`@qwen-code/qwen-code::src/x.test.ts`）。指摘はその接頭辞を決して書かないので、キー付きのエントリは一致しえず、
 * 実際のプロジェクト実行が出す唯一の形でガードが黙って何もしなくなっていた。また、ワークスペースごとのコマンドはそのワークスペース
 * 相対のパスを出力するので、`packages/cli` のコマンドからの `src/utils/errors.test.ts` を `packages/cli/src/utils/errors.test.ts`
 * に修飾し直す。
 *
 * 重要なのは修飾の方である。このリポジトリには `packages/cli/src` と `packages/core/src` の「両方」に存在するテストパスが 5 つあり
 * （`utils/errors.test.ts` もその 1 つ）、素の接尾辞では区別できない。core 側のコピーについての Critical が cli 側のコピーの失敗で
 * 保留されてしまう（まったく無関係な計測で本物の指摘を格下げする）。`failingFilesOf` はまさにこの理由でプロジェクトのトークンを
 * 識別子に残しており、ここでそれを捨てると、生成側が塞いだものを消費側から再び開けることになる。
 * 【補足】戻り値 undefined は「識別できない」を意味し、呼び出し側（sharedFailingFilesOf）が unidentifiable として報告する。
 */
function repoRelative(
  path: string,
  workspace: string | undefined,
): string | undefined {
  const at = path.indexOf('::');
  const bare = at < 0 ? path : path.slice(at + 2);
  // A key with no workspace to put back cannot be re-qualified, and the bare
  // remainder is project-relative: `namesPath` would then match it as a suffix
  // of ANY directory, which is the cross-project collapse this whole function
  // exists to prevent. The two shapes are mutually exclusive in practice — a
  // project tag comes from a runner printing one, and a `--workspace=` command
  // in this repo never does — so the qualifying half was never covering for the
  // stripping half. Refuse: a measurement whose subject cannot be identified
  // licenses nothing, and a missed hold costs less than a demoted Critical.
  //
  // 日本語
  // 補うべきワークスペースのないキーは修飾し直せず、素の残りはプロジェクト相対である。すると `namesPath` はそれを「任意の」
  // ディレクトリの接尾辞として一致させてしまい、それこそがこの関数全体が防ぐためにあるプロジェクト間の取り違えである。
  // 2 つの形は実際には排他的で（プロジェクトタグはそれを出力するランナーから来るが、このリポジトリの `--workspace=` コマンドは
  // 決して出力しない）、修飾する半分が取り除く半分を補っていたことは一度もない。拒否する。対象を識別できない計測は何も許可せず、
  // 保留を見逃す方が Critical を誤って格下げするより損失が小さい。
  if (at >= 0 && !workspace) return undefined;
  if (!workspace || bare.startsWith(`${workspace}/`)) return bare;
  return `${workspace}/${bare}`;
}

/**
 * Every file `test-delta` measured as failing on BOTH sides, repo-relative.
 *
 * Read from `entries` only, because only an entry carries the `--workspace=`
 * its paths are relative to. The top-level `shared` is the union of the same
 * files with that context already lost, so it is never honoured — an artifact
 * with no entries measured nothing this can safely act on, and a bare
 * workspace-relative path matches inside any package.
 *
 * A file measured `netNew` anywhere in the run is dropped even if some other
 * command called it `shared`: the two claims cannot both license a hold, and the
 * direction that suppresses a real finding is the worse one to get wrong.
 *
 * A shape it does not recognise yields none: an unreadable measurement must not
 * silently hold a Critical back, and must not throw either — the review has
 * findings to report whether or not this file parsed.
 *
 * 日本語
 * `test-delta` が「両側」で失敗と計測したすべてのファイル（リポジトリ相対）。
 *
 * `entries` からだけ読む。パスの基準となる `--workspace=` を持つのはエントリだけだからである。トップレベルの `shared` は
 * 同じファイルの和集合だがその文脈がすでに失われているので、決して採用しない。エントリのない成果物は、これが安全に利用できる
 * ものを何も計測しておらず、素のワークスペース相対パスはどのパッケージの中でも一致してしまう。
 *
 * 実行中のどこかで `netNew` と計測されたファイルは、別のコマンドが `shared` と呼んでいても除外する。2 つの主張が両方とも保留を
 * 許可することはできず、本物の指摘を抑え込む方向の誤りの方が悪いからである。
 *
 * 認識できない形からは何も得られない。読めない計測が黙って Critical を保留してはならず、例外を投げてもならない
 * （このファイルが解析できたかどうかにかかわらず、レビューには報告すべき指摘がある）。
 */
export function sharedFailingFilesOf(raw: unknown): {
  shared: string[];
  unidentifiable: string[];
} {
  if (!raw || typeof raw !== 'object')
    return { shared: [], unidentifiable: [] };
  const shared = new Set<string>();
  const netNew = new Set<string>();
  const unidentifiable = new Set<string>();
  const take = (
    into: Set<string>,
    v: unknown,
    workspace: string | undefined,
  ) => {
    if (!Array.isArray(v)) return;
    for (const e of v) {
      if (typeof e !== 'string' || !e) continue;
      const qualified = repoRelative(e, workspace);
      // Reported only for `shared`: a `netNew` path was never eligible to hold
      // anything back, so nothing was set aside by dropping it, and saying
      // otherwise would make the disclosure noise on the very shape (a plain
      // `npm test` with vitest projects) that produces most of these keys.
      // 日本語: 報告するのは `shared` のときだけ。`netNew` のパスはもともと何かを保留する資格がなかったので、除外しても何も脇に
      // 置かれておらず、そう言うと、これらのキーの大半を生む形（vitest プロジェクト付きの素の `npm test`）で開示が雑音になる。
      if (qualified === undefined) {
        if (into === shared) unidentifiable.add(e);
      } else into.add(qualified);
    }
  };

  const entries = (raw as { entries?: unknown }).entries;
  const rows = Array.isArray(entries) ? entries : [];
  if (rows.length > 0) {
    for (const e of rows) {
      if (!e || typeof e !== 'object') continue;
      const command = (e as { command?: unknown }).command;
      const workspace =
        typeof command === 'string'
          ? (WORKSPACE_IN_COMMAND_RE.exec(command)?.[1] ?? undefined)
          : undefined;
      take(shared, (e as { shared?: unknown }).shared, workspace);
      take(netNew, (e as { netNew?: unknown }).netNew, workspace);
    }
  }
  // No `entries` and therefore no `--workspace=` to qualify against. The
  // top-level list is the union of the entries with that context already lost,
  // so honouring it would put back the bare workspace-relative path that
  // matches inside ANY package — the collapse `repoRelative` exists to stop,
  // through the one door left open. A real artifact always has entries;
  // anything else measured nothing this can safely act on.
  // 日本語: `entries` がなければ修飾の基準となる `--workspace=` もない。トップレベルのリストはその文脈がすでに失われたエントリの
  // 和集合なので、それを採用すると「どの」パッケージの中でも一致する素のワークスペース相対パスを戻してしまう（`repoRelative` が
  // 防ぐための取り違えを、開いたまま残った唯一の扉から通すことになる）。本物の成果物は常にエントリを持ち、それ以外は安全に
  // 利用できるものを何も計測していない。
  return {
    shared: [...shared].filter((f) => !netNew.has(f)),
    unidentifiable: [...unidentifiable],
  };
}

/** Most severe first, then high-confidence before low, then file and line. （重大度の高い順、次に high を low より先、次にファイルと行の順） */
// 【補足】`[...findings]` で配列をコピーしてからソートする（Array.prototype.sort は破壊的なので、readonly の入力を変更しないため）。
export function sortFindings(findings: readonly Finding[]): Finding[] {
  return [...findings].sort((a, b) => {
    const bySeverity =
      SEVERITIES.indexOf(a.severity) - SEVERITIES.indexOf(b.severity);
    if (bySeverity !== 0) return bySeverity;
    const byConfidence =
      CONFIDENCES.indexOf(a.confidence) - CONFIDENCES.indexOf(b.confidence);
    if (byConfidence !== 0) return byConfidence;
    const af = a.locations[0]?.file ?? '';
    const bf = b.locations[0]?.file ?? '';
    if (af !== bf) return af < bf ? -1 : 1;
    const al = a.locations[0]?.line ?? 0;
    const bl = b.locations[0]?.line ?? 0;
    if (al !== bl) return al - bl;
    // Ids break the last tie so the ordering is total: two findings on one line
    // must not swap places between runs, or a diff of two reports is noise.
    // 日本語: 最後の同点は ID で決め、順序を全順序にする。同じ行の 2 つの指摘が実行ごとに入れ替わってはならず、
    // そうなると 2 つのレポートの差分が雑音になる。
    return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
}

/** The outcome ledger, as the fixer hands it back. （修正担当が返す結果台帳の 1 エントリ） */
export interface OutcomeEntry {
  id: string;
  outcome: Outcome;
  /** Why, for `skipped` — the reader is owed a reason for work not done. （`skipped` の理由。行わなかった作業について読み手は理由を知る権利がある） */
  note?: string;
}

// 【補足】修正担当から返された結果台帳（JSON 配列）を検証し OutcomeEntry[] にする。
// skipped なのに note がないものはエラー。findingsCommand の --outcomes 処理から呼ばれ、結果は applyOutcomes() に渡る。
export function validateOutcomes(raw: unknown): OutcomeEntry[] {
  if (!Array.isArray(raw)) {
    throw new Error('Outcomes must be a JSON array of {id, outcome} entries.');
  }
  return raw.map((r, i) => {
    if (r === null || typeof r !== 'object' || Array.isArray(r)) {
      throw new Error(
        `Outcome at index ${i} is ${JSON.stringify(r)}, not an object.`,
      );
    }
    const o = r as Record<string, unknown>;
    const id = asString(o, 'id');
    if (!id) throw new Error(`Outcome at index ${i} is missing a string "id".`);
    const outcome = oneOf(o['outcome'], OUTCOMES);
    if (!outcome) {
      throw new Error(
        `Outcome for ${JSON.stringify(id)} is ${JSON.stringify(o['outcome'])}; ` +
          `expected one of ${OUTCOMES.map((s) => JSON.stringify(s)).join(', ')}.`,
      );
    }
    // The report_findings contract refuses a skipped outcome the reader
    // cannot inspect; the ledger feeding it must not accept one either.
    // 日本語: report_findings の契約は読み手が確認できない skipped の結果を拒否するので、そこに渡す台帳も受け入れてはならない。
    if (outcome === 'skipped' && !asString(o, 'note')) {
      throw new Error(
        `Outcome for ${JSON.stringify(id)} is "skipped" with no note — the reader is owed the reason for work not done.`,
      );
    }
    return {
      id,
      outcome,
      ...(asString(o, 'note') ? { note: asString(o, 'note')! } : {}),
    };
  });
}

/**
 * Merge the ledger into the findings — and refuse anything less than full
 * coverage.
 *
 * Both directions are errors, and neither is pedantry. An **unaccounted**
 * finding is one the fixer walked past: the reader sees a shorter list and has
 * no way to learn what fell off it. An **unknown** id is a report about a
 * finding this review never made, which means the ledger was built against some
 * other list — and merging it would attach outcomes to the wrong rows.
 *
 * 日本語
 * 台帳を指摘にマージする。完全な網羅に満たないものはすべて拒否する。
 *
 * どちらの方向もエラーであり、どちらも杓子定規ではない。**説明されていない**指摘は修正担当が素通りしたもので、読み手は短くなった
 * リストを見るだけで、何が抜け落ちたかを知る手段がない。**未知の** ID はこのレビューが出していない指摘についての報告であり、
 * 台帳が別のリストに対して作られたことを意味する。それをマージすると誤った行に結果が付いてしまう。
 * 【補足】検査順: 台帳を走査しながら重複 ID を見つけた時点で即エラー → 走査後に未知 ID をまとめてエラー → 欠落した指摘をエラー。
 * すべて通過したら各指摘に outcome（と note があれば outcomeNote）を付けて返す。
 */
export function applyOutcomes(
  findings: readonly Finding[],
  outcomes: readonly OutcomeEntry[],
): Finding[] {
  const byId = new Map(findings.map((f) => [f.id, f]));
  const seen = new Set<string>();
  const unknown: string[] = [];
  for (const o of outcomes) {
    if (!byId.has(o.id)) {
      unknown.push(o.id);
      continue;
    }
    if (seen.has(o.id)) {
      throw new Error(
        `Outcome for ${JSON.stringify(o.id)} appears twice. One outcome per finding.`,
      );
    }
    seen.add(o.id);
  }
  if (unknown.length > 0) {
    throw new Error(
      `Outcome(s) for unknown finding id(s): ${unknown.map((u) => JSON.stringify(u)).join(', ')}. ` +
        "The ledger does not match this review's findings.",
    );
  }
  const missing = findings.filter((f) => !seen.has(f.id)).map((f) => f.id);
  if (missing.length > 0) {
    throw new Error(
      `No outcome recorded for ${missing.length} finding(s): ` +
        `${missing.map((m) => JSON.stringify(m)).join(', ')}. ` +
        'Every finding needs one of ' +
        `${OUTCOMES.map((s) => JSON.stringify(s)).join(', ')} — a finding left out ` +
        'of the ledger is one the reader cannot tell was considered.',
    );
  }
  const noteById = new Map(
    outcomes.filter((o) => o.note).map((o) => [o.id, o.note as string]),
  );
  const outcomeById = new Map(outcomes.map((o) => [o.id, o.outcome]));
  return findings.map((f) => ({
    ...f,
    outcome: outcomeById.get(f.id)!,
    ...(noteById.has(f.id) ? { outcomeNote: noteById.get(f.id)! } : {}),
  }));
}

// 【補足】指摘を並べ替え、重大度別・確信度別・（全件に結果があれば）結果別の件数と保留件数を集計して FindingsReport を作る。
// `Object.fromEntries([[k, v], ...])` はキーと値のペア配列からオブジェクトを作る（Java の Collectors.toMap に相当）。
// 呼び出し元: findingsCommand、publish-assets.ts、save-artifact.ts など。
export function buildReport(findings: readonly Finding[]): FindingsReport {
  const sorted = sortFindings(findings);
  const bySeverity = Object.fromEntries(
    SEVERITIES.map((s) => [s, sorted.filter((f) => f.severity === s).length]),
  ) as Record<Severity, number>;
  const byConfidence = Object.fromEntries(
    CONFIDENCES.map((c) => [
      c,
      sorted.filter((f) => f.confidence === c).length,
    ]),
  ) as Record<Confidence, number>;
  const outcomesRecorded =
    sorted.length > 0 && sorted.every((f) => f.outcome !== undefined);
  const byOutcome = outcomesRecorded
    ? (Object.fromEntries(
        OUTCOMES.map((o) => [o, sorted.filter((f) => f.outcome === o).length]),
      ) as Record<Outcome, number>)
    : undefined;
  return {
    findings: sorted,
    counts: {
      total: sorted.length,
      bySeverity,
      byConfidence,
      held: sorted.filter((f) => f.heldByMeasurement !== undefined).length,
      ...(byOutcome ? { byOutcome } : {}),
    },
    outcomesRecorded,
  };
}

/**
 * Headed for the `comments` array — the projection set. The projection and
 * its skip disclosure must agree on exactly this set, so both read one
 * predicate.
 *
 * 日本語
 * `comments` 配列（投影の対象集合）に向かうものか。投影とそのスキップの開示はまさにこの集合について一致しなければならないので、
 * どちらも 1 つの述語を読む。
 * 【補足】条件は「high confidence かつ Critical または Suggestion」。
 */
function isPostable(f: Finding): boolean {
  return (
    f.confidence === 'high' &&
    (f.severity === 'Critical' || f.severity === 'Suggestion')
  );
}

/**
 * The Step 7 resolver input, projected from the canonical findings.
 *
 * `resolve-anchors` wants flat `{id, path, anchor, line?}` entries — one per
 * location — while the artifact stores `locations[]` arrays under a different
 * key name (`file`, not `path`). Hand-writing that projection once produced
 * all-null anchors and a redo; this is the mechanical version. Only the
 * findings headed for the `comments` array are projected — high-confidence
 * Criticals and Suggestions; a standalone finding keeps its own id, and an
 * aggregate's locations carry `<id>-1`, `<id>-2`, …, the suffix scheme Step 7
 * joins each resolution back to its finding on. Locations without an anchor
 * are skipped: there is nothing to resolve, and the skip disclosure below
 * names them. Their disposition follows Step 7's partial-resolution rule —
 * while the finding still projects anchored locations, the anchorless ones
 * add no comment and no body copy; a finding that projects nothing is the
 * ordinary unanchorable one (body Critical, discarded Suggestion).
 *
 * 日本語
 * 正規化済みの指摘から投影した、Step 7 の解決処理（resolver）への入力。
 *
 * `resolve-anchors` は場所ごとに 1 つの平坦な `{id, path, anchor, line?}` エントリを求めるが、成果物は別のキー名（`path` ではなく
 * `file`）の `locations[]` 配列で保持している。その投影を手書きしたところ、かつてすべてのアンカーが null になりやり直しになった。
 * これはその機械的な版である。投影するのは `comments` 配列に向かう指摘（high confidence の Critical と Suggestion）だけで、
 * 単独の指摘は自身の ID を保ち、集約の場所は `<id>-1`、`<id>-2`、… を持つ（Step 7 が各解決結果を指摘に結びつけ直す接尾辞の規則）。
 * アンカーのない場所はスキップする（解決するものがなく、下のスキップの開示が名指しする）。その扱いは Step 7 の部分解決の規則に従う:
 * 指摘がまだアンカー付きの場所を投影している間は、アンカーなしの場所はコメントも本文の写しも追加しない。何も投影しない指摘は
 * 通常のアンカー付け不能な指摘（Critical は本文へ、Suggestion は破棄）になる。
 */
export function anchorRequestsFor(
  findings: readonly Finding[],
): AnchorRequest[] {
  const requests: AnchorRequest[] = [];
  // Seed with EVERY finding's own id, not just the postable ones: Step 7
  // joins each resolution back to the artifact by id, so a minted `<id>-N`
  // equal to any finding's id attaches the comment to the wrong body,
  // whether or not that finding projects a request of its own.
  // 日本語: 投稿対象のものだけでなく「すべての」指摘自身の ID で初期化する。Step 7 は各解決結果を ID で成果物に結びつけ直すので、
  // 生成した `<id>-N` がいずれかの指摘の ID と等しいと、その指摘が自身の要求を投影するかどうかにかかわらず、コメントが誤った本文に付く。
  const seen = new Map<string, string>(findings.map((f) => [f.id, f.id]));
  for (const f of findings) {
    if (!isPostable(f)) continue;
    const postable = f.locations.filter((l) => l.anchor !== undefined);
    const multi = postable.length > 1;
    for (const [i, l] of postable.entries()) {
      const id = multi ? `${f.id}-${i + 1}` : f.id;
      // Finding ids are unique, but an EXPANDED id can equal another finding's
      // own id (`p1`'s first location mints `p1-1`; a standalone finding may
      // be named `p1-1`). Resolutions join back on this id, so the collision
      // must fail here: the emitted ids are unique, so no later gate sees it,
      // and Step 7's join would attach the comment to the wrong finding's
      // body. A finding matching its own id is the standalone shape, not a
      // collision.
      // 日本語: 指摘の ID は一意だが、「展開した」ID が別の指摘自身の ID と等しくなることはある（`p1` の最初の場所は `p1-1` を
      // 生成し、単独の指摘が `p1-1` という名前のこともある）。解決結果はこの ID で結びつけ直されるので、衝突はここで失敗させなければ
      // ならない。出力される ID は一意なので後のゲートは気づかず、Step 7 の結合はコメントを誤った指摘の本文に付けてしまう。
      // 自分自身の ID と一致するのは単独形であって衝突ではない。
      const other = seen.get(id);
      if (other !== undefined && other !== f.id) {
        throw new Error(
          `findings: anchor request id "${id}" is produced twice — findings ` +
            `"${other}" and "${f.id}" both claim it; rename one of the findings`,
        );
      }
      seen.set(id, f.id);
      requests.push({
        id,
        path: l.file,
        anchor: l.anchor as string,
        ...(l.line !== undefined ? { line: l.line } : {}),
      });
    }
  }
  return requests;
}

/**
 * The locations the projection skips: a postable finding carrying a location
 * with no anchor. Nothing downstream cross-checks the artifact's postable
 * findings against the resolver input, so the command discloses them — and
 * the disclosure splits on what the finding still projects: while anchored
 * locations project, the anchorless ones add no comment and no body copy;
 * only a finding that projects nothing is disposed of as unanchorable (a
 * Critical moves to the body, a Suggestion is discarded).
 *
 * 日本語
 * 投影がスキップする場所: アンカーのない場所を持つ投稿対象の指摘。下流には成果物の投稿対象の指摘を解決処理の入力と照合するものが
 * ないので、コマンドがそれを開示する。開示は指摘がまだ何を投影するかで分かれる: アンカー付きの場所を投影している間は、アンカーなしの
 * 場所はコメントも本文の写しも追加しない。何も投影しない指摘だけがアンカー付け不能として処理される（Critical は本文へ移り、
 * Suggestion は破棄される）。
 */
function anchorlessLocationsFor(
  findings: readonly Finding[],
): Array<{ id: string; count: number; anchored: number }> {
  const skipped: Array<{ id: string; count: number; anchored: number }> = [];
  for (const f of findings) {
    if (!isPostable(f)) continue;
    const count = f.locations.filter((l) => l.anchor === undefined).length;
    if (count > 0) {
      skipped.push({
        id: f.id,
        count,
        anchored: f.locations.length - count,
      });
    }
  }
  return skipped;
}

/** One line per finding, for a terminal that will not render the JSON. （JSON を描画しない端末向けに、指摘ごとに 1 行） */
// 【補足】出力例: `Critical [fails-closed] — src/a.ts:12 (+1 more) — 要約 [low confidence] [fixed]`。--print 指定時に使われる。
export function renderFindings(report: FindingsReport): string[] {
  return report.findings.map((f) => {
    const loc = f.locations[0];
    const where = loc
      ? `${loc.file}${loc.line !== undefined ? `:${loc.line}` : ''}`
      : '(no location)';
    const more =
      f.locations.length > 1 ? ` (+${f.locations.length - 1} more)` : '';
    const confidence = f.confidence === 'low' ? ' [low confidence]' : '';
    // The axes render as the same bracket tags the posted claim line carries.
    // 日本語: 2 つの軸は、投稿される主張行が持つのと同じ角括弧タグとして描画する。
    const axes = [f.direction, f.baseline]
      .filter((a) => a !== undefined)
      .map((a) => ` [${a}]`)
      .join('');
    const outcome = f.outcome ? ` [${f.outcome}]` : '';
    return `${f.severity}${axes} — ${where}${more} — ${f.shortSummary}${confidence}${outcome}`;
  });
}

// 【補足】yargs が解析した `findings` コマンドの引数（`--test-delta` などは camelCase に変換された名前で入る）。
interface FindingsArgs {
  input: string;
  out: string;
  outcomes: string | undefined;
  print: boolean | undefined;
  testDelta: string | undefined;
  toAnchors: string | undefined;
}

// 【補足】ファイルを読んで JSON として解析する。読み込み失敗と JSON 不正を区別したメッセージで例外を投げる（what はメッセージ用の名前）。
function readJson(path: string, what: string): unknown {
  let text: string;
  try {
    text = readFileSync(resolve(path), 'utf8');
  } catch (err) {
    throw new Error(
      `Could not read the ${what} file at ${JSON.stringify(path)}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new Error(
      `The ${what} file at ${JSON.stringify(path)} is not valid JSON: ${
        err instanceof Error ? err.message : String(err)
      }`,
    );
  }
}

// 【補足】`qwen review findings` の yargs コマンド定義。packages/cli/src/commands/review.ts の `.command(findingsCommand)` で登録される。
// handler の処理順:
//   1. --to-anchors が他の入出力ファイルと衝突しないか検査（シンボリックリンク・同一ファイル・入れ子）
//   2. --input を validateFindings で正規化、--outcomes があれば applyOutcomes で全件網羅を強制
//   3. --test-delta があれば holdCriticalsFailingOnBase、常に holdUnwitnessedFindings で格下げ
//   4. buildReport で集計 → anchors.json（任意）→ findings の成果物（--out）の順に書き出し、stderr に開示
export const findingsCommand: CommandModule = {
  command: 'findings',
  describe:
    "Validate and canonicalize the review's findings into a JSON artifact, and — with --outcomes — record what happened to each one after --fix (refusing any ledger that does not account for every finding)",
  builder: (yargs) =>
    yargs
      .option('input', {
        type: 'string',
        demandOption: true,
        describe:
          'JSON array of findings written by the review (or a saved review artifact/report object carrying the array as "findings")',
      })
      .option('out', {
        type: 'string',
        demandOption: true,
        describe: 'Where to write the canonical findings artifact',
      })
      .option('outcomes', {
        type: 'string',
        describe:
          'JSON array of {id, outcome, note?} recording what --fix did to each finding. Must cover every finding.',
      })
      .option('test-delta', {
        type: 'string',
        describe:
          'The test-delta artifact. A Critical naming a test file that also failed on the merge base is held back to Suggestion, carrying the measurement that demoted it.',
      })
      .option('to-anchors', {
        type: 'string',
        describe:
          'Also write the Step 7 resolver input: one {id, path, anchor, line?} ' +
          'per anchored location of every high-confidence Critical and ' +
          'Suggestion, ready for resolve-anchors.',
      })
      .option('print', {
        type: 'boolean',
        describe: 'Also print one line per finding to stdout',
      }),
  handler: (argv) => {
    const { input, out, outcomes, print, testDelta, toAnchors } =
      argv as unknown as FindingsArgs;

    // The resolver input must not share a file with anything this command
    // reads or writes: a --to-anchors that lands on one of them destroys its
    // counterpart while stderr reports every write as successful, and Step 7
    // joins the pair by id — a silently destroyed member poisons the join.
    // Identity is filesystem identity — dev/ino where a side exists, the
    // canonicalised deepest ancestor where it does not: path strings miss
    // hard links, case-variant spellings, and symlinked directory
    // components. A link realpath cannot see through is refused where it can
    // still alias — the anchor side outright, a sibling side when it dangles.
    // Nesting is a collision too: the write sequence creates the prefix path
    // as a directory, the paired write dies at EISDIR, and the stray
    // directory survives every rerun.
    //
    // 日本語
    // 解決処理の入力は、このコマンドが読み書きする他のどのファイルともファイルを共有してはならない。--to-anchors がそのいずれかに
    // 重なると、stderr はすべての書き込みを成功と報告しながら相手を破壊し、Step 7 はそのペアを ID で結合するので、黙って破壊された
    // 片方が結合を汚染する。同一性はファイルシステム上の同一性で判定する（存在する側は dev/ino、存在しない側は正規化した最も深い祖先）。
    // パス文字列ではハードリンク、大文字小文字違いの表記、シンボリックリンクのディレクトリ要素を見逃すからである。realpath で
    // 見通せないリンクは、まだ別名になりうる箇所で拒否する（アンカー側は無条件に、兄弟側はリンク切れのとき）。
    // 入れ子も衝突である。書き込み順序が接頭辞のパスをディレクトリとして作成し、対の書き込みが EISDIR で失敗し、残ったディレクトリは
    // 再実行のたびに生き残ってしまう。
    if (toAnchors !== undefined) {
      const anchorTarget = resolve(toAnchors);
      let anchorStat: Stats | undefined;
      try {
        anchorStat = lstatSync(anchorTarget);
      } catch {
        // Not there yet — the run creates it; spelling is all it has.
        // 日本語: まだ存在しない（この実行が作成する）。手がかりはパスの表記だけである。
      }
      if (anchorStat?.isSymbolicLink()) {
        throw new Error(
          `findings: --to-anchors must not be a symlink (${toAnchors}); ` +
            'a link can alias a file this command also reads or writes, and no path compare would see the collision',
        );
      }
      if (anchorStat?.isDirectory()) {
        throw new Error(
          `findings: --to-anchors must not be a directory (${toAnchors}); the anchor artifact is written as a file`,
        );
      }
      const others: Array<[string, string | undefined]> = [
        ['--input', input],
        ['--out', out],
        ['--outcomes', outcomes],
        ['--test-delta', testDelta],
      ];
      for (const [flag, p] of others) {
        if (p === undefined) continue;
        const sibling = resolve(p);
        try {
          realpathSync(sibling);
        } catch {
          // realpath failed — distinguish a dangling link (which can still
          // alias the resolver input) from a truly absent file.
          // 日本語: realpath が失敗した。リンク切れのシンボリックリンク（まだ解決処理の入力の別名になりうる）と、本当に存在しないファイルを区別する。
          let siblingStat: Stats | undefined;
          try {
            siblingStat = lstatSync(sibling);
          } catch {
            // Absent file — spelling is all it has.
            // 日本語: 存在しないファイル。手がかりはパスの表記だけである。
          }
          if (siblingStat?.isSymbolicLink()) {
            throw new Error(
              `findings: ${flag} must not be a dangling symlink (${p}); ` +
                'it could alias the resolver input, and no path compare would see the collision',
            );
          }
        }
        if (isSameFile(anchorTarget, sibling)) {
          throw new Error(
            `findings: --to-anchors points at the same file as ${flag} (${p}); the resolver input would overwrite it`,
          );
        }
        if (
          sibling.startsWith(anchorTarget + sep) ||
          anchorTarget.startsWith(sibling + sep)
        ) {
          throw new Error(
            `findings: --to-anchors must not nest inside ${flag} (${p}) or contain it; ` +
              'one path would be created as a directory where the other needs a file',
          );
        }
      }
    }

    let findings = validateFindings(readJson(input, 'findings'));
    if (outcomes !== undefined) {
      findings = applyOutcomes(
        findings,
        validateOutcomes(readJson(outcomes, 'outcomes')),
      );
    }
    let held: Array<{ id: string; file: string }> = [];
    let readjudicated: Array<{ id: string; file: string }> = [];
    if (testDelta !== undefined) {
      // A measurement that will not read is a measurement, absent — and an
      // absent measurement holds nothing back. It must not take the review
      // down with it either: the findings are the deliverable, this is a
      // cross-check on them. `readJson` throws on a missing file and on
      // invalid JSON, so the loud-but-fatal path is caught here and the
      // shape-level tolerance in `sharedFailingFilesOf` covers the rest.
      // Never silent, though — a hold that did not happen because the file was
      // unreadable is exactly what a reader needs told.
      // A file that is not there and a file that will not parse are different
      // facts, and only the second is worth alarming about. `test-delta` runs
      // only when a test command failed AND a base tree was available, so on
      // the ordinary review — tests green — the artifact does not exist, and a
      // loud line there would report the normal path as a failure on every run.
      //
      // 日本語
      // 読めない計測は「ない」計測であり、ない計測は何も保留しない。またレビューを道連れにしてもならない（成果物は指摘であり、
      // これはそれに対する照合にすぎない）。`readJson` はファイルがないときと JSON が不正なときに例外を投げるので、目立つが致命的な
      // 経路はここで捕まえ、残りは `sharedFailingFilesOf` の形レベルの寛容さがカバーする。
      // ただし黙ってはいけない。ファイルが読めなかったために起きなかった保留は、まさに読み手に伝えるべきことである。
      // ファイルが存在しないこととファイルが解析できないことは別の事実で、警告に値するのは後者だけである。`test-delta` は
      // テストコマンドが失敗し「かつ」ベースのツリーが利用できたときだけ実行されるので、通常のレビュー（テストが成功）では成果物が
      // 存在せず、そこで目立つ行を出すと毎回通常の経路を失敗として報告してしまう。
      let measurement: unknown;
      if (existsSync(resolve(testDelta))) {
        try {
          measurement = readJson(testDelta, 'test-delta');
        } catch (err) {
          writeStderrLine(
            `findings: no holds applied — ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
      const { shared, unidentifiable } = sharedFailingFilesOf(measurement);
      // Never a silent drop: a measured file this could not place is coverage
      // the command chose not to use, and saying so is the difference between
      // "nothing matched" and "something was set aside".
      // 日本語: 黙って捨てない。配置できなかった計測済みファイルは、コマンドが使わないことを選んだカバー範囲であり、それを伝えることが
      // 「何も一致しなかった」と「何かを脇に置いた」の違いになる。
      for (const f of unidentifiable) {
        writeStderrLine(
          `findings: ignored the measured file ${f} — it carries a vitest project key and no workspace to resolve it against, so which project it names cannot be established`,
        );
      }
      ({ findings, held, readjudicated } = holdCriticalsFailingOnBase(
        findings,
        shared,
      ));
    }
    const witnessHold = holdUnwitnessedFindings(findings);
    findings = witnessHold.findings;
    const report = buildReport(findings);

    // Project the resolver input from the SAME findings the artifact carries —
    // after the holds above, so a Critical lowered to Suggestion (or a
    // confidence lowered to terminal-only) projects as the holds intend — and
    // BEFORE anything is written: a projection the collision guard refuses
    // must leave the previous run's consistent pair on disk, not a rewritten
    // findings.json beside a stale anchors.json.
    // 日本語: 解決処理の入力は、成果物が持つのと「同じ」指摘から投影する。上の保留の後に行うので、Suggestion に下げた Critical
    // （または端末表示のみに下げた confidence）は保留の意図どおりに投影される。そして何かを書く「前」に行う。衝突ガードが拒否する
    // 投影は、古い anchors.json の横に書き直した findings.json を残すのではなく、前回の実行の整合したペアをディスクに残さなければならない。
    const anchorRequests =
      toAnchors !== undefined ? anchorRequestsFor(report.findings) : undefined;

    const target = resolve(out);
    mkdirSync(dirname(target), { recursive: true });

    // The anchors file goes down BEFORE the artifact: Step 7 joins the pair
    // by id, so a failure between the two writes can only leave this run's
    // anchors.json beside the previous run's findings.json — never a
    // rewritten findings.json beside a stale anchors.json. A failure of the
    // FIRST write leaves the previous run's consistent pair untouched, and
    // the anchors path is the realistic failure — a parent that cannot be
    // created, a read-only directory — while the artifact's is the path the
    // previous run already wrote.
    //
    // 日本語
    // anchors ファイルは成果物より「先に」書く。Step 7 はペアを ID で結合するので、2 つの書き込みの間で失敗しても残りうるのは
    // 「この実行の anchors.json と前回の実行の findings.json」だけで、「書き直した findings.json と古い anchors.json」には決してならない。
    // 最初の書き込みが失敗すれば前回の実行の整合したペアは手つかずのまま残る。そして現実に失敗しやすいのは anchors のパス
    // （作成できない親ディレクトリ、読み取り専用ディレクトリ）の方で、成果物のパスは前回の実行がすでに書けたパスである。
    if (toAnchors !== undefined && anchorRequests !== undefined) {
      const anchorTarget = resolve(toAnchors);
      mkdirSync(dirname(anchorTarget), { recursive: true });
      writeFileSync(
        anchorTarget,
        `${JSON.stringify(anchorRequests, null, 2)}\n`,
        'utf8',
      );
      writeStderrLine(
        `findings: wrote ${anchorRequests.length} anchor request(s) for Step 7 to ${anchorTarget}`,
      );
      for (const { id, count, anchored } of anchorlessLocationsFor(
        report.findings,
      )) {
        writeStderrLine(
          `findings: ${id} carries ${count} location(s) without an anchor — ` +
            'absent from the resolver input; ' +
            (anchored > 0
              ? `the finding still projects ${anchored} anchored location(s), ` +
                'and the anchorless ones add no comment and no body copy'
              : 'dispose as unanchorable'),
        );
      }
    }

    writeFileSync(target, `${JSON.stringify(report, null, 2)}\n`, 'utf8');

    const { bySeverity, byConfidence } = report.counts;
    writeStderrLine(
      `findings: ${report.counts.total} total — ` +
        `${bySeverity['Critical']} Critical, ${bySeverity['Suggestion']} Suggestion, ` +
        `${bySeverity['Nice to have']} Nice to have; ` +
        `${byConfidence['low']} low-confidence. Wrote ${target}`,
    );
    // Never silent: a severity this command lowered is a change to what the
    // review says, and the reader has to be told which finding and on what
    // evidence — otherwise the demotion reads as the reviewer's own judgement.
    // 日本語: 黙らない。このコマンドが下げた重大度はレビューの内容の変更であり、どの指摘をどの証拠で下げたかを読み手に伝えなければ
    // ならない。そうしないと格下げがレビュアー自身の判断のように読めてしまう。
    for (const h of held) {
      writeStderrLine(
        `findings: ${h.id} held back from Critical — test-delta measured ${h.file} as failing on the merge base too`,
      );
    }
    // The witness rule's demotions get the same disclosure: a confidence this
    // command lowered must name the finding and the rule, or the demotion
    // reads as the reviewer's own judgement.
    // 日本語: witness ルールによる格下げも同じく開示する。このコマンドが下げた confidence は指摘と規則を名指ししなければならず、
    // そうしないと格下げがレビュアー自身の判断のように読めてしまう。
    for (const id of witnessHold.unwitnessed) {
      writeStderrLine(
        `findings: ${id} filed at low confidence — a confirmed finding carried neither a witness nor a 'not run' reason (Step 4's witness rule)`,
      );
    }
    // A hold that was weighed and reversed is a decision, and a decision this
    // command declined to overrule is exactly as reportable as one it made.
    // 日本語: 検討されたうえで覆された保留は 1 つの判断であり、このコマンドが覆すことを控えた判断は、自ら下した判断とまったく同じく報告に値する。
    for (const r of readjudicated) {
      writeStderrLine(
        `findings: ${r.id} left at Critical — it already carries the ${r.file} measurement and was raised again anyway`,
      );
    }
    if (report.counts.byOutcome) {
      const o = report.counts.byOutcome;
      writeStderrLine(
        `outcomes: ${o['fixed']} fixed, ${o['skipped']} skipped, ` +
          `${o['no_change_needed']} no change needed`,
      );
    }
    if (print) {
      for (const line of renderFindings(report)) writeStdoutLine(line);
    }
  },
};
